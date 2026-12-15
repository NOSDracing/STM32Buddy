// Drives the real DfuseDevice + flash/verify/read logic against the simulator.
globalThis.performance ??= { now: () => Date.now() };
import { DfuseDevice } from '../src/js/dfuse.js';
import { makeMockStm32 } from './mock_dfu.mjs';
import { sectorsForRange } from '../src/js/profiles.js';
import { writeIntelHex, parseIntelHex } from '../src/js/formats.js';

let fail = 0;
const ok = (c, m) => { console.log((c ? '  ok  ' : '  FAIL') + ' ' + m); if (!c) fail++; };

// same alignment logic as app.js
function alignBlocks(segments, align) {
  const ranges = segments.map((s) => ({ start: Math.floor(s.address / align) * align, end: Math.ceil((s.address + s.data.length) / align) * align })).sort((x, y) => x.start - y.start);
  const merged = [];
  for (const r of ranges) { const l = merged[merged.length - 1]; if (l && r.start <= l.end) l.end = Math.max(l.end, r.end); else merged.push({ ...r }); }
  return merged.map((r) => { const data = new Uint8Array(r.end - r.start).fill(0xff); for (const s of segments) { const a = Math.max(s.address, r.start), b = Math.min(s.address + s.data.length, r.end); if (b > a) data.set(s.data.subarray(a - s.address, b - s.address), a - r.start); } return { address: r.start, data }; });
}

async function flashFlow(dev, dfu, info, segments) {
  const set = new Set();
  for (const s of segments) for (const sec of sectorsForRange(info.sectors, s.address, s.address + s.data.length)) set.add(sec);
  await dfu.erase(info.sectors.filter((s) => set.has(s)));
  const blocks = alignBlocks(segments, 32);
  for (const b of blocks) await dfu.write(b.address, b.data);
  for (const b of blocks) { const back = await dfu.read(b.address, b.data.length); for (let i = 0; i < back.length; i++) if (back[i] !== b.data[i]) throw new Error('verify mismatch @' + (b.address + i).toString(16)); }
  return blocks;
}

for (const [name, cfg] of [
  ['H743', { layout: [[16, 131072]], optionBytes: 0x5200201c }],
  ['F405', { layout: [[4, 16384], [1, 65536], [7, 131072]], optionBytes: 0x1fffc000 }],
  ['F722', { layout: [[4, 16384], [1, 65536], [3, 131072]], optionBytes: 0x1fff0000 }],
]) {
  console.log(name);
  const dev = makeMockStm32(cfg);
  const dfu = new DfuseDevice(dev);
  const info = await dfu.open();
  ok(info.family === name, `identified as ${info.family}`);
  // odd-sized, unaligned image with two segments (bootloader + app)
  const bl = new Uint8Array(12345).map(() => (Math.random() * 256) | 0);
  const appStart = name === 'H743' ? 0x08020000 : 0x08010000;
  const app = new Uint8Array(200001).map(() => (Math.random() * 256) | 0);
  const segs = [{ address: 0x08000000, data: bl }, { address: appStart + 3, data: app }];
  await flashFlow(dev, dfu, info, segs);
  ok(true, 'erase + write + verify through state machine');
  // contents precise, gaps FF
  const f = dev.flash;
  ok(f.subarray(0, bl.length).every((b, i) => b === bl[i]), 'bootloader bytes exact');
  ok(f.subarray(appStart - 0x08000000 + 3, appStart - 0x08000000 + 3 + app.length).every((b, i) => b === app[i]), 'app bytes exact');
  ok(f[appStart - 0x08000000] === 0xff && f[appStart - 0x08000000 + 2] === 0xff, 'alignment padding is 0xFF');
  // full read → hex → parse equals flash
  const whole = await dfu.read(info.flashStart, info.flashSize);
  const hex = writeIntelHex([{ address: info.flashStart, data: whole }], { skipBlank: false });
  const back = parseIntelHex(hex).segments[0].data;
  ok(back.length === f.length && back.every((b, i) => b === f[i]), `full ${info.flashSize / 1024} KB read → .hex round trip`);
  // re-flash same image without erase must fail (proves erase is real)
  let threw = false;
  try { await dfu.write(appStart + 1024, new Uint8Array(64).fill(0x00)); await dfu.write(appStart + 1024, new Uint8Array(64).fill(0x5a)); } catch { threw = true; }
  ok(threw, 'writing un-erased flash reports an error');
  await dfu.ensureIdle();
  ok(true, 'recovers to dfuIDLE after an error');
  await dfu.leave(info.flashStart);
  ok(dev.left, 'leave → device resets');
}

console.log('RDP');
{
  const dev = makeMockStm32({ rdp: true });
  const dfu = new DfuseDevice(dev); await dfu.open();
  let msg = '';
  try { await dfu.read(0x08000000, 4096); } catch (e) { msg = e.message; }
  ok(/read-protected/i.test(msg), 'read on protected chip gives a clear message: ' + msg.slice(0, 80));
}
console.log(fail ? `${fail} FAILED` : 'all simulator checks passed');
process.exit(fail ? 1 : 0);
