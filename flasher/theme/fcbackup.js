// fluxcore flasher: back up a radio before flashing it, and restore a backup.
// The flasher's own Flash button calls window.fcBackup.beforeFlash(port, device) (build.py patches it in)
// with the radio already in its bootloader. We put the maint tool (MeshCore examples/maint_tool) on the
// radio in place of its firmware, copy its data to a file, send it back to the bootloader and hand the
// port back, and the flasher writes the new firmware as usual. Restore writes a backup's data back the
// same way, then the user flashes firmware.
import { Dfu } from '../lib/dfu.js';
import { serialAPI } from './serial.js';
import * as core from './fcmaint-core.js';

const BASE = '/flash';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let maintIndex = null;
let restoredJust = false;   // a restore left the maint tool running: the next flash skips the backup

async function maintZipUrl(device) {
  if (!maintIndex) maintIndex = await fetch(`${BASE}/maint/index.json`, { cache: 'no-cache' }).then((r) => r.ok ? r.json() : {}).catch(() => ({}));
  return maintIndex[device?.name] || null;
}

// ---------------------------------------------------------------- the dialog
const box = document.createElement('div');
box.className = 'fc-modal fc-backup';
box.hidden = true;
box.setAttribute('role', 'dialog');
box.setAttribute('aria-modal', 'true');
box.innerHTML = '<div class="fc-modal-box"><h2></h2><div class="fc-backup-body"></div>' +
  '<progress max="1" value="0" hidden></progress><pre class="fc-backup-log"></pre><div class="fc-modal-actions"></div></div>';
document.body.append(box);
const $ = (sel) => box.querySelector(sel);

function show(title, html, buttons = []) {
  box.hidden = false;
  $('h2').textContent = title;
  $('.fc-backup-body').innerHTML = html;
  const acts = $('.fc-modal-actions');
  acts.innerHTML = '';
  return new Promise((resolve) => {
    for (const [label, value, primary] of buttons) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      if (primary) b.className = 'fc-primary';
      b.addEventListener('click', () => resolve(value));
      acts.append(b);
    }
    acts.querySelector('button')?.focus();
  });
}
let busyTitle = '', busyHtml = '';
function busy(title, html) { busyTitle = title; busyHtml = html; show(title, html); $('.fc-backup-log').textContent = ''; progress(0); }
// back to the busy view after a question, keeping the log
function resume() { show(busyTitle, busyHtml); }
function hide() { box.hidden = true; $('progress').hidden = true; }
function log(text) { const l = $('.fc-backup-log'); l.textContent += text + '\n'; l.scrollTop = l.scrollHeight; }
function progress(f) { const p = $('progress'); p.hidden = !f; p.value = f || 0; }

// ---------------------------------------------------------------- ports
// An open port with the maint protocol on it
async function openMaint(port) {
  await port.open({ baudRate: 115200 });
  const writer = port.writable.getWriter();
  const m = new core.Maint((u8) => writer.write(u8));
  const reader = port.readable.getReader();
  let done = false;
  const pump = (async () => {
    try { for (;;) { const { value, done: d } = await reader.read(); if (d) break; if (value) m.feed(value); } }
    catch (e) { /* the port went away */ }
  })();
  m.close = async () => {
    if (done) return;
    done = true;
    try { await reader.cancel(); } catch (e) { /* gone already */ }
    await pump;
    reader.releaseLock(); writer.releaseLock();
    try { await port.close(); } catch (e) { /* gone already */ }
  };
  return m;
}

// Is the maint tool on this port? (A bootloader ignores the line: it only takes SLIP packets.)
async function probeMaint(port) {
  let m;
  try { m = await openMaint(port); const info = await Promise.race([m.info(), sleep(1500).then(() => null)]); return info; }
  catch (e) { return null; }
  finally { if (m) await m.close(); }
}

// Waits for the radio's port to come back after it restarted as something else: the bootloader
// (same USB ids as the port the user picked) or the backup tool (same maker, but not the bootloader's id).
// Ports the page may already use come back without asking; otherwise the user picks it.
async function waitForPort(like, what, notPort, sameProduct) {
  const fits = (i) => i.usbVendorId === like.usbVendorId && (sameProduct ? i.usbProductId === like.usbProductId : i.usbProductId !== like.usbProductId);
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const ports = (await serialAPI.getPorts()).filter((p) => p !== notPort && !p.readable && fits(p.getInfo()));
    if (ports.length === 1) return ports[0];
    if (ports.length > 1) break;   // more than one radio like it: ask which
    await sleep(500);
  }
  const go = await show('Choose the radio again', `<p>The radio restarted, so the browser needs you to choose it again
(${what}). It may show under a new name.</p>`,
    [['Choose the port', true, true], ['Cancel', false]]);
  if (!go) throw new Error('cancelled');
  const p = await serialAPI.requestPort({ filters: [{ usbVendorId: like.usbVendorId }] });
  resume();
  return p;
}

async function dfuMaint(port, device) {
  const url = await maintZipUrl(device);
  if (!url) throw new Error('there is no backup tool for this board yet');
  log('Sending the backup tool to the radio');
  const zipData = await fetch(url).then((r) => { if (!r.ok) throw new Error('couldn\'t download the backup tool'); return r.blob(); });
  const dfu = new Dfu(port);
  await dfu.dfuUpdate(zipData, (pct) => progress(pct / 100));
  progress(0);
  log('Waiting for the backup tool to start');
  await sleep(2500);
  const p = await waitForPort(port.getInfo(), 'it now runs the backup tool', null, false);
  for (let i = 0; i < 10; i++) { if (await probeMaint(p)) return p; await sleep(500); }
  throw new Error('the backup tool didn\'t answer');
}

// The maint tool back to the bootloader, and the bootloader's port
// bootInfo is the update mode's port when the user picked that one (sameProduct), else the backup
// tool's port: the update mode then shows the same maker but another product id
async function toBootloader(m, maintPort, bootInfo, sameProduct) {
  log('Restarting the radio into its update mode');
  await m.toBootloader();
  await m.close();
  await sleep(2500);
  return waitForPort(bootInfo, 'it\'s now in update mode', maintPort, sameProduct);
}

function download(b) {
  const name = `fluxcore-backup-${b.board.replace(/[^A-Za-z0-9]+/g, '_')}-${b.chip_id}-${b.created.slice(0, 19).replace(/[:T]/g, '-')}.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return name;
}

// ---------------------------------------------------------------- backup, from the Flash button
async function beforeFlash(port, device) {
  if (!device || device.type !== 'nrf52' || !(await maintZipUrl(device))) return port;
  const bootInfo = port.getInfo();

  const already = await probeMaint(port);
  // Straight after a restore the radio is waiting in its update mode, and the port picked is it
  if (restoredJust && !already) { restoredJust = false; return port; }
  restoredJust = false;

  if (!already) {
    const choice = await show('Back up first?',
      `<p>The flasher can save this radio's data to a file before flashing: its private key, settings, channels,
contacts and Bluetooth pairings. It doesn't save the firmware itself. If anything goes wrong, <b>Restore a
backup</b> puts the data back.</p>
<p>This takes about a minute. While it runs, a small backup tool temporarily replaces the radio's firmware.</p>`,
      [['Back up, then flash', 'backup', true], ['Flash without a backup', 'skip'], ['Cancel', 'cancel']]);
    if (choice === 'cancel') { hide(); throw new Error('Cancelled before anything was written.'); }
    if (choice === 'skip') { hide(); return port; }
  } else {
    // The backup tool is still on the radio, from a backup that stopped or failed
    const choice = await show('Back up first?',
      `<p>The backup tool is still on this radio, from a backup that didn't finish. Try the backup again, or flash
without one.</p>`,
      [['Back up, then flash', 'backup', true], ['Flash without a backup', 'skip'], ['Cancel', 'cancel']]);
    if (choice === 'cancel') { hide(); throw new Error('Cancelled before anything was written.'); }
    if (choice === 'skip') return leaveMaint(port, bootInfo, false);
  }

  busy('Backing up', '<p>Keep the radio plugged in.</p>');
  let maintPort = port, m;
  try {
    if (!already) maintPort = await dfuMaint(port, device);
    m = await openMaint(maintPort);
    const b = await core.backup(m, log, (done, total) => progress(done / total));
    progress(0);
    const name = download(b);
    log(`Saved ${name}`);
    const bootPort = await toBootloader(m, maintPort, bootInfo, !already);
    m = null;
    await show('Backup saved', `<p>Saved <b>${name}</b> to your downloads.</p>
<p><b>Keep this file private.</b> It contains the radio's private key: anyone who has it can pretend to be this
radio.</p>
<p>Next, the flasher installs the new firmware.</p>`, [['Continue', true, true]]);
    hide();
    return bootPort;
  } catch (e) {
    if (m) await m.close();
    log('Failed: ' + e.message);
    // The backup tool still answers: the radio can go on to be flashed without a backup from here
    const toolUp = m && await probeMaint(maintPort);
    if (toolUp) {
      const skip = await show('Backup failed', `<p>${escapeHtml(e.message)}</p>
<p>The radio's data wasn't changed. You can flash without a backup now, or stop here. If you stop, the backup tool
stays on the radio until you flash it.</p>`, [['Flash without a backup', true], ['Stop', false, true]]);
      if (skip) return leaveMaint(maintPort, bootInfo, !already);
    } else {
      await show('Backup failed', `<p>${escapeHtml(e.message)}</p>
<p>The radio's data wasn't changed. Press the radio's reset button, then try again or flash without a backup. If
the backup tool is still on the radio, flashing replaces it.</p>`, [['OK', true, true]]);
    }
    hide();
    throw new Error('Backup failed: ' + e.message);
  }
}

// From the backup tool straight to flashing, with no backup: the tool restarts the radio into its
// update mode and the flash goes on with that port
async function leaveMaint(maintPort, bootInfo, sameProduct) {
  busy('Flashing without a backup', '<p>Keep the radio plugged in.</p>');
  try {
    const m = await openMaint(maintPort);
    const bootPort = await toBootloader(m, maintPort, bootInfo, sameProduct);
    hide();
    return bootPort;
  } catch (e) {
    await show('Couldn\'t restart the radio', `<p>${escapeHtml(e.message)}</p>
<p>Press <b>Enter DFU mode</b> on this page, then flash again.</p>`, [['OK', true, true]]);
    hide();
    throw new Error('Flash stopped: ' + e.message);
  }
}

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------------------------------------------------------- restore, from its own button
async function restore(given) {
  const file = given || await new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = '.json,application/json';
    i.addEventListener('change', () => resolve(i.files[0] || null));
    i.click();
  });
  if (!file) return;
  let b;
  try { b = JSON.parse(await file.text()); await core.checkBackup(b, null); }
  catch (e) { await show('Can\'t use this file', `<p>${escapeHtml(e.message)}</p>`, [['OK', true, true]]); hide(); return; }

  const go = await show('Restore a backup', `<p>Backup of a <b>${escapeHtml(b.board)}</b>, made ${escapeHtml(b.created.slice(0, 16).replace('T', ' '))} UTC.</p>
<p>This writes the backup's data to the radio: its key, settings, channels, contacts and pairings.</p>
<p>A backup holds no firmware, so you install firmware afterwards: fluxcore from this page, or the firmware the
radio ran before from that firmware's own flasher.</p>
<p>First press <b>Enter DFU mode</b> on this page, then choose the radio's port.</p>`,
    [['Choose the port', true, true], ['Cancel', false]]);
  if (!go) { hide(); return; }
  let port;
  try { port = await serialAPI.requestPort({}); } catch (e) { hide(); return; }

  busy('Restoring', '<p>Keep the radio plugged in.</p>');
  let m;
  try {
    let maintPort = port;
    if (!(await probeMaint(port))) {
      const dev = await deviceFor(b);
      if (!dev) throw new Error(`the flasher has no backup tool for ${b.board}`);
      maintPort = await dfuMaint(port, dev);
    }
    m = await openMaint(maintPort);
    const info = await m.info();
    const warnings = await core.checkBackup(b, info);
    if (warnings.length) {
      const ok = await show('Different radio', `<p>${warnings.map(escapeHtml).join('</p><p>')}</p>`, [['Restore anyway', true], ['Cancel', false, true]]);
      if (!ok) throw new Error('cancelled');
      busy('Restoring', '<p>Keep the radio plugged in.</p>');
    }
    await core.restore(m, b, log, (done, total) => progress(done / total));
    log('Restarting the radio into its update mode');
    await m.toBootloader();
    await m.close();
    m = null;
    restoredJust = true;
    const other = core.madeByFluxcore(b) ? '' : `<p><b>This backup doesn't seem to be from fluxcore.</b> fluxcore
reads data from upstream MeshCore, but not from Meshtastic or other firmware: for those, install the firmware
the backup came from.</p>`;
    await show('Restored', `<p>The backup was written to the radio and checked.</p>${other}
<p>The radio has its data back but no firmware. Install one now:</p>
<p><b>fluxcore:</b> pick a firmware on this page, press <b>Flash</b> and choose the radio's port. It may show under
a new name.</p>
<p><b>Other firmware</b> (Meshtastic, upstream MeshCore): close this page and use that firmware's own flasher, the
same way you first installed it.</p>`, [['OK', true, true]]);
    hide();
  } catch (e) {
    if (m) await m.close();
    await show('Restore failed', `<p>${escapeHtml(e.message)}</p><p>Try again: a restore can be repeated safely.</p>`, [['OK', true, true]]);
    hide();
  }
}

// The device whose maint tool fits a backup: by the board name the tool reported when it made it
async function deviceFor(b) {
  await maintZipUrl({});
  const name = ((maintIndex && maintIndex._boards) || {})[b.board];
  return name ? { name } : null;
}

window.fcBackup = { beforeFlash, restore };

// "Restore a backup" next to the docs links
const corner = document.querySelector('.fc-corner');
if (corner && serialAPI) {
  const a = document.createElement('a');
  a.href = '#'; a.textContent = 'Restore a backup';
  a.addEventListener('click', (e) => { e.preventDefault(); restore(); });
  corner.prepend(a);
}
