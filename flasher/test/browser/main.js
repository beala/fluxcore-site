// Bench test for the backup (fcbackup.js) through the real page. See package.json for how to run it.
// It grants every serial port, so unplug other radios of the same make first: the page picks ports by USB id.
// Runs the real flasher page (served locally) in Electron, which has Chrome's Web Serial, and answers
// the port picker and the page's dialogs. STEP=backup: back up, then flash. STEP=restore: restore the
// saved backup, then flash.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const SERIAL = process.env.SERIAL, STEP = process.env.STEP, SITE = 'http://localhost:8790';
const DL = process.env.DL;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  const ses = win.webContents.session;
  ses.on('select-serial-port', (event, ports, wc, callback) => {
    event.preventDefault();
    const p = ports.find((x) => (x.serialNumber || '').toUpperCase() === SERIAL);
    console.log('[picker]', ports.map((x) => `${x.displayName || x.portName} ${x.vendorId}:${x.productId} ${x.serialNumber}`).join(' | '), '->', p ? p.portName : 'none');
    callback(p ? p.portId : '');
  });
  ses.setPermissionCheckHandler(() => true);
  ses.setDevicePermissionHandler(() => true);
  ses.on('will-download', (e, item) => { const f = path.join(DL, item.getFilename()); item.setSavePath(f); item.once('done', (ev, st) => console.log('[download]', st, f)); });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  await win.loadURL(SITE + '/flash/');
  const js = async (code) => {
    const r = await win.webContents.executeJavaScript(`(async () => { try { return await (${code}); } catch (e) { return 'PAGEERR ' + (e && (e.stack || e.message) || e); } })()`, true);
    if (typeof r === 'string' && r.startsWith('PAGEERR')) throw new Error(r);
    return r;
  };
  await js(`new Promise((r) => { const t = setInterval(() => { if (window.fcBackup) { clearInterval(t); r(); } }, 100); })`);
  // click through the page's dialogs as a user would: executeJavaScript with userGesture=true
  // gives the click the user activation that requestPort needs
  const said = [];
  const clicker = setInterval(async () => {
    try {
      const r = await win.webContents.executeJavaScript(`(() => {
        const box = document.querySelector('.fc-backup');
        if (!box || box.hidden) return null;
        const want = ['Back up, then flash', 'Continue', 'OK', 'Choose the port', 'Restore anyway'];
        const b = [...box.querySelectorAll('.fc-modal-actions button')].find((x) => want.includes(x.textContent) && !x.dataset.done);
        if (!b) return null;
        b.dataset.done = 1;
        const t = box.querySelector('h2').textContent + ': ' + box.querySelector('.fc-backup-body').textContent.replace(/\\s+/g, ' ').trim() + ' -> [' + b.textContent + ']';
        b.click();
        return t;
      })()`, true);
      if (r) { said.push(r); console.log('DIALOG', r); }
    } catch (e) {}
  }, 300);
  const device = `{ name: 'AB Labs XIAO nRF52 LR2021', type: 'nrf52' }`;
  try {
    // like pressing "Enter DFU mode": pick the radio's port, which restarts it into its bootloader
    await js(`(async () => { const { Dfu } = await import('/flash/lib/dfu.js'); window.__Dfu = Dfu;
      const p = await navigator.serial.requestPort({}); await Dfu.forceDfuMode(p); })()`);
    if (STEP === 'backup') {
      // like pressing "Flash": pick the bootloader's port; the backup runs, then the firmware goes on
      await js(`(async () => { window.__port = await navigator.serial.requestPort({}); })()`);
      const r = await js(`(async () => {
        const port = await window.fcBackup.beforeFlash(window.__port, ${device});
        const fw = await fetch('/flash/test/fw.zip').then((r) => r.blob());
        const dfu = new window.__Dfu(port);
        await dfu.dfuUpdate(fw, () => {});
        return 'flashed';
      })()`);
      console.log('[result]', r);
    } else {
      const r = await js(`(async () => {
        const b = await fetch('/flash/test/backup.json').then((r) => r.blob());
        await window.fcBackup.restore(new File([b], 'backup.json'));
        return 'restored';
      })()`);
      console.log('[result]', r);
      // then "Flash", a few seconds later as a person would: the radio is in its update mode
      await new Promise((r) => setTimeout(r, 5000));
      await js(`(async () => { window.__port = await navigator.serial.requestPort({}); })()`);
      const r2 = await js(`(async () => {
        const port = await window.fcBackup.beforeFlash(window.__port, ${device});
        const fw = await fetch('/flash/test/fw.zip').then((r) => r.blob());
        await new window.__Dfu(port).dfuUpdate(fw, () => {});
        return 'flashed';
      })()`);
      console.log('[result]', r2);
    }
  } catch (e) { console.log('[error]', String(e), e && e.stack); }
  await new Promise((r) => setTimeout(r, 1500));
  app.quit();
});
