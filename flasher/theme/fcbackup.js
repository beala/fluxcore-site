// fluxcore flasher: back up a radio before flashing it, and restore a backup.
// The flasher's own Flash button calls window.fcBackup.beforeFlash(port, device) (build.py patches it in)
// with the radio already in its bootloader. We put the maint tool (MeshCore examples/maint_tool) on the
// radio in place of its firmware, copy its data to a file, send it back to the bootloader and hand the
// port back, and the flasher writes the new firmware as usual. Restore writes a backup's data back the
// same way, then the user flashes firmware.
import { Dfu } from '../lib/dfu.js';
import * as zip from '../lib/zip.min.js';
import { serialAPI } from './serial.js';
import * as core from './fcmaint-core.js';

const BASE = '/flash';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let maintIndex = null;
let restoredJust = false;
let fwImage = null;          // the optional firmware copy (CURRENT.UF2's bytes), read before the tool goes on
const MAINT_ROOM = 0x20000;  // the backup tool is ~66 KB; past this the old firmware is untouched   // a restore left the maint tool running: the next flash skips the backup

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
  const go = await show('Pick the radio again', `<p>The radio restarted as ${what}. Choose it in the next window.</p>`,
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
  const p = await waitForPort(port.getInfo(), 'the backup tool', null, false);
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
  return waitForPort(bootInfo, 'its update mode', maintPort, sameProduct);
}

function pickFile(accept) {
  return new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = accept;
    i.addEventListener('change', () => resolve(i.files[0] || null));
    i.addEventListener('cancel', () => resolve(null));
    i.click();
  });
}

// The optional firmware copy: CURRENT.UF2 off the update mode's drive, read before the tool goes on
async function askFirmware() {
  for (;;) {
    const go = await show('Choose CURRENT.UF2',
      `<p>The firmware is a file on the radio's USB drive. <b>Double-tap the radio's reset button</b> (on boards
without one, use the board's own way into its drive) so the drive shows up, then choose the file <b>CURRENT.UF2</b>
on it: it's the firmware the radio is running.</p>
<p>On Linux, open the drive in your file manager first so it gets mounted; in the file window it's under
<code>/run/media/&lt;you&gt;/</code> or <code>/media/&lt;you&gt;/</code>.</p>`,
      [['Choose CURRENT.UF2', true, true], ['Back up without the firmware', false]]);
    if (!go) return null;
    const f = await pickFile('.uf2,.UF2');
    if (!f) continue;
    try { const u8 = new Uint8Array(await f.arrayBuffer()); core.uf2Image(u8, 0x26000); return u8; }   // checked now, cut later
    catch (e) { await show('Can\'t use that file', `<p>${escapeHtml(e.message)}</p>`, [['Try again', true, true]]); }
  }
}

// The saved firmware as an update package, sent through the update mode like any other
async function flashSavedFirmware(port, fw) {
  const bin = core.regionData(fw);
  const w = new zip.ZipWriter(new zip.BlobWriter('application/zip'));
  await w.add('manifest.json', new zip.TextReader(core.dfuManifest()));
  await w.add('firmware.bin', new zip.Uint8ArrayReader(bin));
  await w.add('firmware.dat', new zip.Uint8ArrayReader(core.initPacket(bin)));
  const pkg = await w.close();
  log(`Writing the saved firmware (${fw.len / 1024} KB)`);
  await new Dfu(port).dfuUpdate(pkg, (pct) => progress(pct / 100));
  progress(0);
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
      `<p>Before flashing, the flasher can copy everything on this radio to a file: its key, settings, channels,
contacts and Bluetooth pairings. If anything goes wrong, <b>Restore a backup</b> puts it all back.</p>
<p>It takes about a minute. A small backup tool runs on the radio in place of its firmware while it copies.</p>
<label class="fc-check"><input type="checkbox" id="fc-backup-fw"> Also save the firmware it's running, so a restore
can put back exactly what it had (Meshtastic, a custom build). It needs the radio's USB drive: you'll double-tap its
reset button and pick a file from the drive.</label>`,
      [['Back up, then flash', 'backup', true], ['Flash without a backup', 'skip'], ['Cancel', 'cancel']]);
    const wantFw = $('#fc-backup-fw')?.checked;
    if (choice === 'cancel') { hide(); throw new Error('Cancelled before anything was written.'); }
    if (choice === 'skip') { hide(); return port; }
    if (wantFw) {
      fwImage = await askFirmware();
      // the double-tap restarted the update mode: its port is a new one
      if (fwImage) { busy('Backing up', '<p>Keep the radio plugged in.</p>'); port = await waitForPort(bootInfo, 'its update mode', null, true); }
    }
  }

  busy('Backing up', '<p>Keep the radio plugged in.</p>');
  let maintPort = port, m;
  try {
    if (!already) maintPort = await dfuMaint(port, device);
    m = await openMaint(maintPort);
    const b = await core.backup(m, log, (done, total) => progress(done / total));
    progress(0);
    if (fwImage) {
      // the rest of the old firmware is still past the tool: it has to match the file
      const { addr, img } = core.uf2Image(fwImage, b.app_start);
      const rec = await core.firmwareRecord(img, addr);
      const ok = await core.checkFirmwareOnChip(m, rec, b.app_start + MAINT_ROOM);
      if (ok === 'differs') log('The firmware file isn\'t this radio\'s: left it out of the backup');
      else { b.firmware = rec; log(`Firmware saved (${rec.len / 1024} KB)${ok ? ', checked against the radio' : ''}`); }
      fwImage = null;
    }
    const name = download(b);
    log(`Saved ${name}`);
    const bootPort = await toBootloader(m, maintPort, bootInfo, !already);
    m = null;
    await show('Backup saved', `<p>Saved <b>${name}</b> to your downloads${b.firmware ? ', with the firmware' : ''}.</p>
<p><b>Keep it safe and private:</b> it holds the radio's private key. Anyone with the file can act as this radio.</p>
<p>The radio is back in its update mode. Flashing continues.</p>`, [['Continue', true, true]]);
    hide();
    return bootPort;
  } catch (e) {
    if (m) await m.close();
    log('Failed: ' + e.message);
    await show('Backup failed', `<p>${escapeHtml(e.message)}</p>
<p>Nothing on the radio was changed by the backup. If the backup tool is running on it, flashing firmware replaces it.
Try again, or flash without a backup.</p>`, [['OK', true, true]]);
    hide();
    throw new Error('Backup failed: ' + e.message);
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

  const go = await show('Restore a backup', `<p>Backup of <b>${escapeHtml(b.board)}</b> from ${escapeHtml(b.created.slice(0, 16).replace('T', ' '))} UTC.</p>
<p>This writes the backup's key, settings, channels, contacts and pairings back to the radio. Afterwards, flash firmware as usual:
the radio runs the backup tool until you do.</p>
<p>First put the radio in update mode (<b>Enter DFU mode</b> on this page), then choose its port.</p>`,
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
    if (b.firmware) {
      await sleep(2500);
      const put = await show('Put the firmware back?', `<p>The data is back. This backup also holds the firmware the radio had
(${b.firmware.len / 1024} KB). Put it back now, or flash another firmware yourself.</p>`,
        [['Put it back', true, true], ['I\'ll flash something else', false]]);
      if (put) {
        const bp = await serialAPI.requestPort({ filters: [{ usbVendorId: port.getInfo().usbVendorId }] });
        busy('Restoring', '<p>Keep the radio plugged in.</p>');
        await flashSavedFirmware(bp, b.firmware);
        await show('Restored', '<p>The data and the firmware are back. The radio is starting up.</p>', [['OK', true, true]]);
        hide();
        return;
      }
    }
    restoredJust = true;
    await show('Restored', `<p>The backup is back on the radio, checked against the file.</p>
<p>The radio is now in its update mode. Pick the firmware and press <b>Flash</b>, then choose the radio's port
(it may show under a new name). Until you flash, the radio has no firmware to run.</p>`, [['OK', true, true]]);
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
