// Node test runner: node tests/run.mjs (from the project root or tests/)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseIntelHex, writeIntelHex, loadFirmwareFile, clipSegments } from '../src/js/formats.js';
import { parseDfuseDescriptor, identifyFamily, checkVectorTable } from '../src/js/profiles.js';
import { apjCrc, padImage } from '../src/js/apbl.js';
import { commandLongV1 } from '../src/js/mavlink.js';

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log('  ok  ', name); }, (e) => { fail++; console.log('  FAIL', name, '-', e.message); });
const eq = (a, b, m = '') => { if (a !== b) throw new Error(`${m} expected ${b}, got ${a}`); };
const bytesEq = (a, b) => { eq(a.length, b.length, 'length'); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`byte ${i}`); };

await t('HEX round trip across 64K boundaries with gaps', () => {
  const a = new Uint8Array(70000).map((_, i) => (i * 7) & 0xff);
  const b = new Uint8Array(1000).map((_, i) => (i * 3) & 0xff);
  const segs = [{ address: 0x0800f000, data: a }, { address: 0x08100010, data: b }];
  const text = writeIntelHex(segs);
  const back = parseIntelHex(text).segments;
  eq(back.length, 2); eq(back[0].address, 0x0800f000); eq(back[1].address, 0x08100010);
  bytesEq(back[0].data, a); bytesEq(back[1].data, b);
});

await t('HEX skipBlank drops 0xFF lines only', () => {
  const d = new Uint8Array(256).fill(0xff); d.set([1, 2, 3], 100);
  const text = writeIntelHex([{ address: 0x08000000, data: d }], { skipBlank: true, bytesPerLine: 32 });
  const lines = text.trim().split('\n').filter((l) => l.slice(7, 9) === '00');
  eq(lines.length, 1);
  const back = parseIntelHex(text).segments;
  eq(back[0].address, 0x08000060);
});

await t('HEX checksum error is caught', () => {
  let threw = false;
  try { parseIntelHex(':020000040800F2\n:0400000001020304F1\n:00000001FF\n'); } catch { threw = true; }
  eq(threw, true);
});

await t('HEX truncated file (no EOF) is rejected', () => {
  let threw = false;
  try { parseIntelHex(':020000040800F2\n:0400000001020304F2\n'); } catch { threw = true; }
  eq(threw, true);
});

await t('.apj decodes (zlib) and matches source image', async () => {
  const buf = readFileSync(join(here, 'fixture.apj'));
  const fw = await loadFirmwareFile('x.apj', buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const img = readFileSync(join(here, 'fixture_img.bin'));
  eq(fw.apj.boardId, 1013);
  bytesEq(fw.apj.image, new Uint8Array(img));
});

await t('apj CRC matches uploader.py algorithm', async () => {
  const img = new Uint8Array(readFileSync(join(here, 'fixture_img.bin')));
  const want = parseInt(readFileSync(join(here, 'fixture_crc.txt'), 'utf8'), 10);
  eq(apjCrc(padImage(img), 2 * 1024 * 1024 - 128 * 1024), want >>> 0);
});

await t('MAVLink COMMAND_LONG matches pymavlink byte-for-byte', () => {
  const want = readFileSync(join(here, 'fixture_mav.hex'), 'utf8').trim();
  const got = Buffer.from(commandLongV1({ targetSystem: 1, targetComponent: 1, command: 246, params: [3] })).toString('hex');
  eq(got, want);
});

await t('DfuSe descriptors identify H743 / F405 / F722', () => {
  const h7 = parseDfuseDescriptor('@Internal Flash   /0x08000000/16*128Kg');
  eq(identifyFamily(h7.sectors, 0x5200201c).id, 'H743');
  eq(h7.sectors.length, 16); eq(h7.sectors[15].start, 0x081e0000);
  const f4 = parseDfuseDescriptor('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg');
  eq(identifyFamily(f4.sectors, 0x1fffc000).id, 'F405');
  eq(f4.sectors[4].start, 0x08010000); eq(f4.sectors[5].start, 0x08020000);
  const f7 = parseDfuseDescriptor('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,03*128Kg');
  eq(identifyFamily(f7.sectors, 0x1fff0000).id, 'F722');
  eq(identifyFamily(f7.sectors, 0x1fffc000).id, 'F4_512');
  const ob = parseDfuseDescriptor('@Option Bytes  /0x1FFFC000/01*016 e');
  eq(ob.start, 0x1fffc000); eq(ob.sectors[0].size, 16); eq(ob.sectors[0].writable, true);
});

await t('Vector table check', () => {
  const v = new Uint8Array(8); const dv = new DataView(v.buffer);
  dv.setUint32(0, 0x20020000, true); dv.setUint32(4, 0x08020301, true);
  eq(checkVectorTable(v, 'H743', 0x08000000, 0x08200000).ok, true);
  dv.setUint32(0, 0x20040000, true);
  eq(checkVectorTable(v, 'H743', 0x08000000, 0x08200000).ok, false);
  dv.setUint32(0, 0x20020000, true); dv.setUint32(4, 0x08020300, true); // no thumb bit
  eq(checkVectorTable(v, 'H743', 0x08000000, 0x08200000).ok, false);
});

await t('clipSegments picks only requested ranges', () => {
  const d = new Uint8Array(0x100).map((_, i) => i);
  const out = clipSegments([{ address: 0x1000, data: d }], [{ start: 0x1010, end: 0x1020 }, { start: 0x10f0, end: 0x2000 }]);
  eq(out.length, 2); eq(out[0].address, 0x1010); eq(out[0].data[0], 0x10); eq(out[1].data.length, 0x10);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
