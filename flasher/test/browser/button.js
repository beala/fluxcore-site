// Same as main.js but through the real UI: board, Companion, "Enter DFU mode", "Flash!". Firmware is
// fetched from _site/flash/fw/<tag>/, so put a test zip there under the released name first.
// The real UI: pick the board, Companion Bluetooth, "Enter DFU mode", then "Flash!", answering the
// backup's dialogs as a user would (clicks with user activation).
const { app, BrowserWindow } = require('electron');
const path = require('path');
const SERIAL = process.env.SERIAL, DL = process.env.DL;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900 });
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
  await new Promise((r) => setTimeout(r, 1500));
  const click = async (t) => {
    const r = await win.webContents.executeJavaScript(`(() => { const all = [...document.querySelectorAll('button')].filter((e) => e.offsetParent !== null); const el = all.find((e) => e.textContent.trim().replace(/\\s+/g,' ').startsWith(${JSON.stringify(t)})); if (!el) return 'NOT FOUND'; el.click(); return 'clicked'; })()`, true);
    console.log('[click]', t, r); return r;
  };
  for (const t of ["I've backed up", 'Got it']) await click(t);
  await click('AB Labs XIAO nRF52 LR2021'); await new Promise((r) => setTimeout(r, 500));
  await click('smartphoneCompanion Bluetooth'); await new Promise((r) => setTimeout(r, 500));
  await click('codeEnter DFU mode'); await new Promise((r) => setTimeout(r, 6000));
  await click('boltFlash!');
  const t0 = Date.now();
  while (Date.now() - t0 < 300000) {
    const r = await win.webContents.executeJavaScript(`(() => {
      const box = document.querySelector('.fc-backup');
      if (box && !box.hidden) {
        const want = ['Back up, then flash', 'Continue', 'OK', 'Choose the port'];
        const b = [...box.querySelectorAll('.fc-modal-actions button')].find((x) => want.includes(x.textContent) && !x.dataset.done);
        if (b) { b.dataset.done = 1; const t = 'DIALOG ' + box.querySelector('h2').textContent + ' -> [' + b.textContent + ']'; b.click(); return t; }
      }
      const txt = document.body.innerText;
      if (/Flashing done|successfully|Done!/i.test(txt)) return 'DONE';
      return null;
    })()`, true);
    if (r === 'DONE') { console.log('[result] page says done'); break; }
    if (r) console.log(r);
    await new Promise((r) => setTimeout(r, 300));
  }
  const tail = await win.webContents.executeJavaScript(`document.body.innerText.split('\\n').filter((l) => /flash|done|error|fail|%/i.test(l)).slice(-8).join(' / ')`);
  console.log('[page text]', tail);
  app.exit(0);
});
