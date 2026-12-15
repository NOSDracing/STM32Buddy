globalThis.performance ??= { now: () => Date.now() };
import { readFileSync } from 'node:fs';
import { ApBootloader, padImage, crc32 } from '../src/js/apbl.js';
import { parseApj } from '../src/js/formats.js';

// Simulated ArduPilot bootloader speaking the uploader.py protocol
function mockBl({ boardId = 1013, flashSize = 1966080, blRev = 5 }) {
  const flash = new Uint8Array(flashSize).fill(0x00);
  let rx = [], out = [], wp = 0, booted = false;
  const reply = (...b) => out.push(...b);
  const ok = () => reply(0x12, 0x10);
  const u32 = (v) => reply(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
  function process() {
    for (;;) {
      if (!rx.length) return;
      const c = rx[0];
      const need = { 0x21: 2, 0x22: 3, 0x23: 2, 0x29: 2, 0x2e: 2, 0x30: 2 }[c] ?? (c === 0x27 ? (rx.length > 1 ? rx[1] + 3 : Infinity) : 1);
      if (rx.length < need) return;
      const pkt = rx.splice(0, need);
      if (pkt[need - 1] !== 0x20 && need > 1) { reply(0x12, 0x13); continue; }
      switch (c) {
        case 0x21: ok(); break;
        case 0x22: u32({ 1: blRev, 2: boardId, 3: 0, 4: flashSize }[pkt[1]]); ok(); break;
        case 0x23: flash.fill(0xff); wp = 0; ok(); break;
        case 0x27: flash.set(pkt.slice(2, 2 + pkt[1]), wp); wp += pkt[1]; ok(); break;
        case 0x29: { let s = crc32(flash); u32(s); ok(); break; }
        case 0x2e: { const d = new TextEncoder().encode('STM32H743xx'); u32(d.length); reply(...d); ok(); break; }
        case 0x30: booted = true; ok(); break;
        default: rx.length = 0;
      }
    }
  }
  return {
    flash, get booted() { return booted; },
    async write(b) { rx.push(...b); process(); },
    async read(n, timeout) { const t0 = Date.now(); while (out.length < n) { if (Date.now() - t0 > timeout) throw new Error('Serial read timeout'); await new Promise((r) => setTimeout(r, 1)); } return new Uint8Array(out.splice(0, n)); },
    async drain() { out.length = 0; },
  };
}

let fail = 0; const ok = (c, m) => { console.log((c ? '  ok  ' : '  FAIL') + ' ' + m); if (!c) fail++; };
const apj = await parseApj(readFileSync(new URL('./fixture.apj', import.meta.url), 'utf8'));
const t = mockBl({});
const bl = new ApBootloader(t);
const info = await bl.identify();
ok(info.boardId === 1013 && info.blRev === 5 && info.chipDes === 'STM32H743xx', `identify: ${JSON.stringify(info)}`);
const img = padImage(apj.image);
await bl.erase(); await bl.program(img);
const v = await bl.verifyCrc(img, info.flashSize);
ok(v.ok, `CRC verify ${v.got.toString(16)} == ${v.expected.toString(16)}`);
ok(t.flash.subarray(0, apj.image.length).every((b, i) => b === apj.image[i]), 'programmed bytes exact');
await bl.boot();
ok(t.booted, 'BOOT (0x30 0x20) accepted');
process.exit(fail ? 1 : 0);
