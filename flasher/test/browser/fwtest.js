// The real UI: pick the board, Companion Bluetooth, "Enter DFU mode", then "Flash!", answering the
// backup's dialogs as a user would (clicks with user activation).
const { app, BrowserWindow } = require('electron');
const path = require('path');
const SERIAL = process.env.SERIAL, DL = process.env.DL;
let shotN = 0, fileN = 0;
const fs = require('fs');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: { offscreen: true } });
  const ses = win.webContents.session;
  ses.on('select-serial-port', (event, ports, wc, callback) => {
    event.preventDefault();
    const p = ports.find((x) => (x.serialNumber || '').toUpperCase() === SERIAL);
    console.log('[picker] ->', p ? `${p.portName} ${p.productId}` : 'none'); callback(p ? p.portId : '');
  });
  ses.setPermissionCheckHandler(() => true); ses.setDevicePermissionHandler(() => true);
  ses.on('will-download', (e, item) => { const f = path.join(DL, item.getFilename()); item.setSavePath(f); item.once('done', (ev, st) => console.log('[download]', st, f)); });
  win.webContents.on('console-message', (e) => { if (!/Serial blocklist|Sent packet|Found zip|development build/.test(e.message)) console.log('[page]', e.message); });
  await win.loadURL('http://localhost:8790/flash/');
  const dbg = win.webContents.debugger; try { dbg.attach('1.3'); } catch (e) { console.log('[dbg]', e.message); }
  await dbg.sendCommand('Page.enable');
  await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
  dbg.on('message', async (e, method, params) => {
    if (method !== 'Page.fileChooserOpened') return;
    const f = params.mode && process.env.FILES.split('|').shift();
    const want = (process.env.FILES || '').split('|');
    const file = want[fileN++] || want[want.length - 1];
    console.log('[file chooser] ->', file);
    await dbg.sendCommand('DOM.setFileInputFiles', { files: [file], backendNodeId: params.backendNodeId });
  });

  await new Promise((r) => setTimeout(r, 1500));
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    const f = path.join(__dirname, 'shots', String(++shotN).padStart(2, '0') + '-' + name.replace(/[^A-Za-z0-9]+/g, '-') + '.png');
    fs.writeFileSync(f, img.toPNG()); console.log('[shot]', f);
  };
  const click = async (t) => {
    const r = await win.webContents.executeJavaScript(`(() => { const all = [...document.querySelectorAll('button')].filter((e) => e.offsetParent !== null); const el = all.find((e) => e.textContent.trim().replace(/\\s+/g,' ').startsWith(${JSON.stringify(t)})); if (!el) return 'NOT FOUND'; el.click(); return 'clicked'; })()`, true);
    console.log('[click]', t, r); return r;
  };
  await shot('page opens with the STOP popup');
  await click("I've backed up"); await new Promise((r) => setTimeout(r, 400));
  await shot('pairing popup'); await click('Got it'); await new Promise((r) => setTimeout(r, 400));
  await shot('choose board');
  await click('AB Labs XIAO nRF52 LR2021'); await new Promise((r) => setTimeout(r, 500));
  await shot('choose firmware');
  await click('smartphoneCompanion Bluetooth'); await new Promise((r) => setTimeout(r, 500));
  await shot('flash screen');
  if (process.env.STEP === 'restore') {
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.fc-corner a')].find((a) => a.textContent === 'Restore a backup').click()`, true);
  } else {
    if (!process.env.NO_DFU_TOUCH) { await click('codeEnter DFU mode'); await new Promise((r) => setTimeout(r, 6000)); }
    await click('boltFlash!');
  }
  const t0 = Date.now(); let lastBusy = Date.now();
  while (Date.now() - t0 < 300000) {
    const r = await win.webContents.executeJavaScript(`(() => {
      const box = document.querySelector('.fc-backup');
      if (box && !box.hidden) {
        const want = ['Back up, then flash', 'Continue', 'OK', 'Choose the port', 'Choose CURRENT.UF2', 'Put it back'];
        const fw = box.querySelector('#fc-backup-fw'); if (fw && ${process.env.WANT_FW ? 'true' : 'false'} && !fw.checked) fw.checked = true;
        const b = [...box.querySelectorAll('.fc-modal-actions button')].find((x) => want.includes(x.textContent) && !x.dataset.done);
        if (b && !b.dataset.seen) { b.dataset.seen = 1; return 'SHOT ' + box.querySelector('h2').textContent; }
        if (b) { b.dataset.done = 1; const t = 'DIALOG ' + box.querySelector('h2').textContent + ' -> [' + b.textContent + ']'; b.click(); return t; }
      }
      const txt = document.body.innerText;
      if (/Flashing complete|Flashing done|successfully|Done!/i.test(txt)) return 'DONE';
      if (box && !box.hidden && /^Restored$/.test(box.querySelector('h2').textContent)) return null;
      return null;
    })()`, true);
    if (r === 'DONE') { console.log('[result] page says done'); await new Promise((r) => setTimeout(r, 500)); await shot('flashing complete'); break; }
    if (!r && Date.now() - lastBusy > 8000) { lastBusy = Date.now(); await shot('in progress'); }
    if (r && r.startsWith('SHOT ')) {
      await shot(r.slice(5));
      if (r === 'SHOT Choose CURRENT.UF2' && process.env.TAP) { console.log('[tap]', require('child_process').execSync(process.env.TAP).toString().trim()); }
      continue;
    }
    if (r) console.log(r);
    await new Promise((r) => setTimeout(r, 300));
  }
  const tail = await win.webContents.executeJavaScript(`document.body.innerText.split('\\n').filter((l) => /flash|done|error|fail|%/i.test(l)).slice(-8).join(' / ')`);
  console.log('[page text]', tail);
  app.exit(0);
});
