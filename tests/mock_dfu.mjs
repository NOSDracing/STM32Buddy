// Simulated STM32 system bootloader (DfuSe) behind a WebUSB-shaped object.
// Models: DFU state machine, set-address / erase / write / read, flash that can
// only clear bits (so writing un-erased flash is caught), read protection, and leave.
export function makeMockStm32({ layout = [[16, 128 * 1024]], base = 0x08000000, optionBytes = 0x5200201c, xfer = 2048, rdp = false } = {}) {
  const sectors = [];
  let a = base;
  for (const [n, size] of layout) for (let i = 0; i < n; i++) { sectors.push({ start: a, size }); a += size; }
  const end = a;
  const flash = new Uint8Array(end - base).map(() => (Math.random() * 256) | 0); // not erased at start
  let state = 2, status = 0, ptr = base, pending = null, left = false;
  const log = [];
  const desc = (cnt, sz) => `${String(cnt).padStart(2, '0')}*${String(sz / 1024).padStart(3, '0')}Kg`;
  const grouped = layout.map(([n, s]) => desc(n, s)).join(',');
  const dev = {
    vendorId: 0x0483, productId: 0xdf11, productName: 'STM32  BOOTLOADER', serialNumber: 'MOCK123',
    opened: false, configuration: null, flash, log,
    get left() { return left; },
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async selectConfiguration() {
      this.configuration = { interfaces: [{ interfaceNumber: 0, alternates: [
        { alternateSetting: 0, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceName: `@Internal Flash  /0x${base.toString(16).padStart(8, '0')}/${grouped}` },
        { alternateSetting: 1, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceName: `@Option Bytes  /0x${optionBytes.toString(16)}/01*128 e` },
      ] }] };
    },
    async claimInterface() {}, async releaseInterface() {}, async selectAlternateInterface() {},
    async controlTransferIn(setup, len) {
      if (left) throw new Error('device gone');
      if (setup.requestType === 'standard' && setup.request === 6) {
        const cfg = new Uint8Array([9, 2, 27, 0, 1, 1, 0, 0x80, 50, 9, 4, 0, 0, 0, 0xfe, 1, 2, 4, 9, 0x21, 0x0b, 0xff, 0, xfer & 0xff, xfer >> 8, 0x1a, 0x01]);
        return { status: 'ok', data: new DataView(cfg.buffer, 0, Math.min(len, cfg.length)) };
      }
      if (setup.request === 3) { // GETSTATUS
        if (state === 4) { // finish pending op
          try { pending?.(); state = 5; } catch (e) { status = e.code || 0x0e; state = 10; }
          pending = null;
          const out = new Uint8Array([status, 0, 0, 0, state, 0]);
          return { status: 'ok', data: new DataView(out.buffer) };
        }
        if (state === 6) { left = true; throw new Error('device reset'); }
        const out = new Uint8Array([status, 1, 0, 0, state === 3 ? 4 : state, 0]);
        if (state === 3) state = 4;
        return { status: 'ok', data: new DataView(out.buffer) };
      }
      if (setup.request === 2) { // UPLOAD
        if (state !== 2 && state !== 9) { state = 10; status = 0x0f; return { status: 'stall' }; }
        if (rdp) { state = 10; status = 0x0b; return { status: 'stall' }; }
        const addr = ptr + (setup.value - 2) * xfer;
        if (addr < base || addr + len > end) { state = 10; status = 0x08; return { status: 'stall' }; }
        state = 9;
        const d = flash.slice(addr - base, addr - base + len);
        return { status: 'ok', data: new DataView(d.buffer) };
      }
      throw new Error('unhandled IN ' + setup.request);
    },
    async controlTransferOut(setup, data = new Uint8Array(0)) {
      if (left) throw new Error('device gone');
      const req = setup.request, v = setup.value;
      if (req === 4) { status = 0; state = 2; return { status: 'ok' }; }
      if (req === 6) { state = 2; return { status: 'ok' }; }
      if (req !== 1) throw new Error('unhandled OUT ' + req);
      if (state !== 2 && state !== 5) { state = 10; status = 0x0f; return { status: 'stall' }; }
      const d = new Uint8Array(data);
      if (v === 0) {
        const cmd = d[0];
        const addr = d.length >= 5 ? new DataView(d.buffer, d.byteOffset).getUint32(1, true) : null;
        if (cmd === 0x21) pending = () => { if (addr < base || addr >= end) throw { code: 0x08 }; ptr = addr; log.push(['addr', addr]); };
        else if (cmd === 0x41 && addr === null) pending = () => { if (rdp) throw { code: 0x0b }; flash.fill(0xff); log.push(['mass']); };
        else if (cmd === 0x41) pending = () => {
          const s = sectors.find((x) => x.start === addr); if (!s) throw { code: 0x08 };
          flash.fill(0xff, s.start - base, s.start - base + s.size); log.push(['erase', addr]);
        };
        else pending = () => { throw { code: 0x0e }; };
        state = 3; return { status: 'ok' };
      }
      if (v >= 2) {
        if (d.length === 0) { state = 6; return { status: 'ok' }; } // leave → manifest
        const addr = ptr + (v - 2) * xfer;
        pending = () => {
          if (addr < base || addr + d.length > end) throw { code: 0x08 };
          if (addr % 32 || d.length % 32) throw { code: 0x06 }; // H7-style 32-byte flash word
          for (let i = 0; i < d.length; i++) {
            const o = addr - base + i;
            if ((flash[o] & d[i]) !== d[i]) throw { code: 0x03 }; // writing over non-erased bits
            flash[o] &= d[i];
          }
          log.push(['write', addr, d.length]);
        };
        state = 3; return { status: 'ok' };
      }
      throw new Error('bad block');
    },
  };
  return dev;
}
