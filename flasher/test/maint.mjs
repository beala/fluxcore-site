// Bench test for the flasher's backup: runs flasher/theme/fcmaint-core.js against a radio running the
// maint tool (MeshCore examples/maint_tool) on USB.
//   node maint.mjs <port> info | backup <file.json> | restore <file.json> | boot | wipe (bench only)
import { SerialPort } from 'serialport';
import { readFileSync, writeFileSync } from 'node:fs';
import * as core from '../theme/fcmaint-core.js';

const [port, what, file] = process.argv.slice(2);
const sp = new SerialPort({ path: port, baudRate: 115200 });
await new Promise((r, j) => sp.on('open', r).on('error', j));
const m = new core.Maint((u8) => new Promise((r, j) => sp.write(Buffer.from(u8), (e) => e ? j(e) : sp.drain(r))));
sp.on('data', (d) => m.feed(new Uint8Array(d)));
const log = (s) => console.log('  ' + s);
const t0 = Date.now();
try {
  if (what === 'info') console.log(await m.info());
  else if (what === 'backup') {
    const b = await core.backup(m, log);
    writeFileSync(file, JSON.stringify(b));
    for (const r of b.regions) console.log(`${r.name}: ${Object.keys(r.sectors).length} sectors in use, sha256 ${r.sha256}`);
  } else if (what === 'restore') {
    const w = await core.restore(m, JSON.parse(readFileSync(file, 'utf8')), log);
    for (const x of w) console.log('warning: ' + x);
  } else if (what === 'boot') await m.toBootloader();
  else if (what === 'wipe') {   // bench only: erase every region, to test a restore
    const info = await m.info();
    for (const r of info.regions) for (let o = 0; o < r.len; o += 4096) { try { await m.writeSector(r.s, r.addr + o, new Uint8Array(4096).fill(0xff)); } catch (e) { throw new Error(`${r.name} +${o.toString(16)}: ${e.message}`); } }
    console.log('wiped', info.regions.map((r) => r.name).join(', '));
  }
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (e) { console.log('FAILED:', e.message); process.exitCode = 1; }
await new Promise((r) => setTimeout(r, 200));
sp.close();
