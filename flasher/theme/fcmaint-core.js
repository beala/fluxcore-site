// fluxcore flasher: talks to the maint tool (MeshCore examples/maint_tool), a small app the flasher puts
// on an nRF52 radio in place of its firmware, to copy the radio's data to a file and to write it back.
// Raw flash, so it works whatever firmware was on the radio (upstream, older fluxcore, Bluetooth or USB
// builds, repeaters) and the copy is exact: key, settings, channels, contacts, pairings, everything.
// Used by the flasher page (fcbackup.js) and the bench test (test/maint.mjs).

export const FORMAT = 'fluxcore-flash-backup';
export const FORMAT_VERSION = 1;
const SECTOR = 4096;

const enc = new TextEncoder(), dec = new TextDecoder();
const hexOf = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function sha256hex(u8) { return hexOf(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', u8))); }

// A byte stream to the maint tool: write(u8) sends, feed(u8) takes what the port received.
export class Maint {
  constructor(write) { this.write = write; this.rx = new Uint8Array(1 << 16); this.n = 0; this.wake = null; }

  feed(u8) {
    if (this.n + u8.length > this.rx.length) {
      const b = new Uint8Array(Math.max(this.rx.length * 2, this.n + u8.length)); b.set(this.rx.subarray(0, this.n)); this.rx = b;
    }
    this.rx.set(u8, this.n); this.n += u8.length;
    if (this.wake) this.wake();
  }

  // waits until at least k bytes are buffered, then takes them
  async take(k, timeout) {
    const end = Date.now() + timeout;
    while (this.n < k) {
      const left = end - Date.now();
      if (left <= 0) throw new Error('the radio stopped answering');
      await new Promise((r) => { const t = setTimeout(r, left); this.wake = () => { clearTimeout(t); r(); }; });
      this.wake = null;
    }
    const out = this.rx.slice(0, k);
    this.rx.copyWithin(0, k, this.n); this.n -= k;
    return out;
  }

  async line(timeout = 5000) {
    const end = Date.now() + timeout;
    for (;;) {
      const i = this.rx.subarray(0, this.n).indexOf(10);
      if (i >= 0) { const l = dec.decode(await this.take(i + 1, 10)).replace(/\r?\n$/, ''); if (l.startsWith('ERR ')) throw new Error('the maint tool said: ' + l.slice(4)); return l; }
      const left = end - Date.now();
      if (left <= 0) throw new Error('the radio stopped answering');
      await new Promise((r) => { const t = setTimeout(r, left); this.wake = () => { clearTimeout(t); r(); }; });
      this.wake = null;
    }
  }

  async cmd(text) { this.n = 0; await this.write(enc.encode(text + '\n')); }

  async info() {
    await this.cmd('I');
    for (let i = 0; i < 3; i++) {   // a line of leftover output can come first
      const l = await this.line(3000);
      if (l.startsWith('{')) { const j = JSON.parse(l); if (j.maint) return j; }
    }
    throw new Error('this isn\'t the maint tool');
  }

  async read(s, addr, len, progress = () => {}) {
    await this.cmd(`R ${s} ${addr.toString(16)} ${len.toString(16)}`);
    const out = new Uint8Array(len).fill(0xff);
    for (let o = 0; o < len; o += SECTOR) {
      const tag = (await this.take(1, 10000))[0];
      if (tag === 0x44) out.set(await this.take(SECTOR, 10000), o);            // 'D'
      else if (tag !== 0x45) {                                                 // not 'E': an error line
        this.rx.copyWithin(1, 0, this.n); this.rx[0] = tag; this.n++;
        await this.line(2000); throw new Error('unexpected reply from the maint tool');
      }
      progress(o + SECTOR, len);
    }
    if (await this.line(5000) !== 'OK') throw new Error('the read didn\'t finish');
    return out;
  }

  async hash(s, addr, len) {
    await this.cmd(`H ${s} ${addr.toString(16)} ${len.toString(16)}`);
    const l = await this.line(60000);
    if (!/^H [0-9a-f]{64}$/.test(l)) throw new Error('bad hash reply');
    return l.slice(2);
  }

  // Writing a sector is idempotent, so a stalled one is tried once more before giving up
  async writeSector(s, addr, data) {
    const blank = data.every((x) => x === 0xff);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.cmd(`${blank ? 'X' : 'W'} ${s} ${addr.toString(16)}`);
        if (!blank) await this.write(data);
        if (await this.line(10000) !== 'OK') throw new Error('write failed');
        return;
      } catch (e) {
        if (attempt >= 1) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  async toBootloader() { await this.cmd('B'); await this.line(3000).catch(() => {}); }
}

// Reads every region the maint tool reports, checks each against the tool's own hash of the flash,
// and returns the backup (blank 4 KB sectors are left out of the file).
export async function backup(m, log = () => {}, progress = () => {}) {
  const info = await m.info();
  if (info.qspi_expected && !info.regions.some((r) => r.s === 'q')) {
    throw new Error('the external flash chip didn\'t answer, so its contacts and channels can\'t be copied');
  }
  const total = info.regions.reduce((n, r) => n + r.len, 0);
  let base = 0;
  const b = { format: FORMAT, format_version: FORMAT_VERSION, created: new Date().toISOString(),
    board: info.board, chip_id: info.id, app_start: info.app, regions: [] };
  for (const r of info.regions) {
    log(`Reading ${r.name} (${r.len / 1024} KB)`);
    const data = await m.read(r.s, r.addr, r.len, (done) => progress(base + done, total));
    const mine = await sha256hex(data), theirs = await m.hash(r.s, r.addr, r.len);
    if (mine !== theirs) throw new Error(`the copy of ${r.name} doesn't match the radio's flash: check the cable and try again`);
    const sectors = {};
    for (let o = 0; o < r.len; o += SECTOR) {
      const s = data.subarray(o, o + SECTOR);
      if (!s.every((x) => x === 0xff)) sectors[o.toString(16)] = b64(s);
    }
    b.regions.push({ s: r.s, name: r.name, addr: r.addr, len: r.len, sha256: mine, sectors });
    base += r.len;
  }
  log('Backup checked against the radio');
  return b;
}

export function regionData(r) {
  const out = new Uint8Array(r.len).fill(0xff);
  for (const [o, s] of Object.entries(r.sectors)) {
    const off = parseInt(o, 16), d = unb64(s);
    if (!(off >= 0 && off + SECTOR <= r.len && d.length === SECTOR)) throw new Error('the backup file is damaged');
    out.set(d, off);
  }
  return out;
}

// Checks a backup file before anything is written.
export async function checkBackup(b, info) {
  if (!b || b.format !== FORMAT) throw new Error('this isn\'t a fluxcore flash backup');
  if (b.format_version > FORMAT_VERSION) throw new Error('this backup was made by a newer flasher: reload the page');
  const warnings = [];
  if (info && b.chip_id !== info.id) warnings.push(`this backup was made on a different radio (${b.board}, chip ${b.chip_id}): restoring it makes this radio a copy of that one`);
  for (const r of b.regions) {
    if (await sha256hex(regionData(r)) !== r.sha256) throw new Error(`the backup file is damaged (${r.name})`);
    if (info && !info.regions.some((x) => x.s === r.s && x.addr === r.addr && x.len === r.len)) {
      throw new Error(`this radio has no ${r.name} area like the backup's: is it the same kind of board?`);
    }
  }
  if (b.firmware && await sha256hex(regionData(b.firmware)) !== b.firmware.sha256) throw new Error('the backup file is damaged (firmware)');
  return warnings;
}

// Writes a backup back: only sectors that differ, then the tool's hash of each region must match.
export async function restore(m, b, log = () => {}, progress = () => {}) {
  const info = await m.info();
  const warnings = await checkBackup(b, info);
  const total = b.regions.reduce((n, r) => n + r.len, 0);
  let base = 0;
  for (const r of b.regions) {
    log(`Writing ${r.name}`);
    const want = regionData(r);
    const have = await m.read(r.s, r.addr, r.len);
    let written = 0;
    for (let o = 0; o < r.len; o += SECTOR) {
      const w = want.subarray(o, o + SECTOR), h = have.subarray(o, o + SECTOR);
      if (w.some((x, i) => x !== h[i])) { await m.writeSector(r.s, r.addr + o, w); written++; }
      progress(base + o + SECTOR, total);
    }
    if (await m.hash(r.s, r.addr, r.len) !== r.sha256) throw new Error(`${r.name} doesn't match the backup after writing`);
    log(`${r.name}: ${written} of ${r.len / SECTOR} sectors written, checked`);
    base += r.len;
  }
  return warnings;
}

// ---------------------------------------------------------------- the firmware, optionally
// The update mode's USB drive shows the firmware as CURRENT.UF2 (Adafruit bootloader, ghostfat.c).
// The maint tool can't read it itself: going on, it erases the start of the firmware.

// CURRENT.UF2 covers the whole flash from 0x1000 (SoftDevice included) with the board's own family id
// (e.g. 0x28860045 on a XIAO), so the firmware is cut out of it at the app start the tool reports.
const UF2_MAGIC = [0x0A324655, 0x9E5D5157], UF2_END = 0x0AB16F30, UF2_NOT_MAIN = 0x1;
export const APP_END = 0xD0000;   // the data area starts here on every layout the tool knows

// The firmware in a CURRENT.UF2, from appStart up to its last written 4 KB sector
export function uf2Image(u8, appStart) {
  if (!u8.length || u8.length % 512) throw new Error('that isn\'t a UF2 file');
  const parts = [];
  for (let o = 0; o < u8.length; o += 512) {
    const v = new DataView(u8.buffer, u8.byteOffset + o, 512);
    if (v.getUint32(0, true) !== UF2_MAGIC[0] || v.getUint32(4, true) !== UF2_MAGIC[1] || v.getUint32(508, true) !== UF2_END) {
      throw new Error('that isn\'t a UF2 file');
    }
    const flags = v.getUint32(8, true), addr = v.getUint32(12, true), size = v.getUint32(16, true);
    if (flags & UF2_NOT_MAIN) continue;
    if (size > 476) throw new Error('that UF2 file is damaged');
    parts.push([addr, u8.subarray(o + 32, o + 32 + size)]);
  }
  let end = appStart;
  for (const [a, d] of parts) if (a >= appStart && a < APP_END) end = Math.max(end, Math.min(a + d.length, APP_END));
  if (end === appStart) throw new Error('that file has no firmware in it (is it CURRENT.UF2 from this radio\'s drive?)');
  const img = new Uint8Array(end - appStart).fill(0xff);
  for (const [a, d] of parts) {
    if (a < appStart || a >= APP_END) continue;
    img.set(d.subarray(0, Math.min(d.length, APP_END - a)), a - appStart);
  }
  let last = img.length;
  while (last > 0 && img[last - 1] === 0xff) last--;
  const len = Math.ceil(last / SECTOR) * SECTOR;
  const out = new Uint8Array(len).fill(0xff);
  out.set(img.subarray(0, Math.min(len, img.length)));
  return { addr: appStart, img: out };
}

// Stored like a region (sparse sectors), outside b.regions so restore() never writes it with the tool
export async function firmwareRecord(img, addr) {
  const sectors = {};
  for (let o = 0; o < img.length; o += SECTOR) {
    const s = img.subarray(o, o + SECTOR);
    if (!s.every((x) => x === 0xff)) sectors[o.toString(16)] = b64(s);
  }
  return { name: 'firmware', addr, len: img.length, sha256: await sha256hex(img), sectors };
}

// The firmware's start is gone once the tool is on, but the rest is still there: it must match the
// file, which proves the file is this radio's (and read right). Compares from `from` (past the tool).
export async function checkFirmwareOnChip(m, fw, from) {
  const img = regionData(fw);
  const start = Math.ceil(from / SECTOR) * SECTOR;
  if (start >= fw.addr + fw.len) return false;   // nothing left to compare
  const have = await m.read('i', start, fw.addr + fw.len - start);
  const want = img.subarray(start - fw.addr);
  for (let i = 0; i < want.length; i++) if (want[i] !== have[i]) return 'differs';
  return true;
}

// nrfutil's CRC-16 (dfu/crc16.py), for the init packet
export function crc16(u8) {
  let crc = 0xffff;
  for (const x of u8) {
    crc = ((crc >> 8) & 0xff) | ((crc << 8) & 0xff00);
    crc ^= x;
    crc ^= (crc & 0xff) >> 4;
    crc ^= (crc << 12) & 0xffff;
    crc ^= ((crc & 0xff) << 5) & 0xffff;
  }
  return crc;
}

// A legacy-DFU init packet like nrfutil --sd-req 0xFFFE: any SoftDevice (the one on the radio is the
// one this firmware ran on)
export function initPacket(bin) {
  const c = crc16(bin);
  return new Uint8Array([0x52, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0xfe, 0xff, c & 0xff, c >> 8]);
}
export const dfuManifest = () => JSON.stringify({ manifest: { application: { bin_file: 'firmware.bin', dat_file: 'firmware.dat' }, dfu_version: 0.5 } });
