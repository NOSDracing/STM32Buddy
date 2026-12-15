// dfuse.js — STM32 system-bootloader DFU (DfuSe 1.1a) over WebUSB.
// Implements the same operations as dfu-util / STM32CubeProgrammer's USB mode:
// set address pointer, sector erase, mass erase, download (write), upload (read)
// and leave (jump to the application).

import { parseDfuseDescriptor, identifyFamily, FAMILIES } from './profiles.js';

export const STM_DFU_FILTER = { vendorId: 0x0483, productId: 0xdf11 };

const REQ = { DETACH: 0, DNLOAD: 1, UPLOAD: 2, GETSTATUS: 3, CLRSTATUS: 4, GETSTATE: 5, ABORT: 6 };
export const STATE = {
  appIDLE: 0, appDETACH: 1, dfuIDLE: 2, dfuDNLOAD_SYNC: 3, dfuDNBUSY: 4, dfuDNLOAD_IDLE: 5,
  dfuMANIFEST_SYNC: 6, dfuMANIFEST: 7, dfuMANIFEST_WAIT_RESET: 8, dfuUPLOAD_IDLE: 9, dfuERROR: 10,
};
const STATUS_TEXT = {
  0x00: 'OK', 0x01: 'errTARGET', 0x02: 'errFILE', 0x03: 'errWRITE', 0x04: 'errERASE',
  0x05: 'errCHECK_ERASED', 0x06: 'errPROG', 0x07: 'errVERIFY', 0x08: 'errADDRESS',
  0x09: 'errNOTDONE', 0x0a: 'errFIRMWARE', 0x0b: 'errVENDOR', 0x0c: 'errUSBR',
  0x0d: 'errPOR', 0x0e: 'errUNKNOWN', 0x0f: 'errSTALLEDPKT',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DfuError extends Error {}

export class DfuseDevice {
  constructor(usbDevice, log = () => {}) {
    this.dev = usbDevice;
    this.log = log;
    this.intf = 0;
    this.alt = 0;
    this.transferSize = 2048;
    this.flash = null;       // parsed descriptor of the Internal Flash alt setting
    this.optionBytes = null; // address of option bytes region if advertised
    this.family = null;
    this.familyInfo = null;
    this.regions = [];
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && 'usb' in navigator;
  }

  static async request() {
    return navigator.usb.requestDevice({ filters: [STM_DFU_FILTER] });
  }

  static async findPaired() {
    const list = await navigator.usb.getDevices();
    return list.filter((d) => d.vendorId === STM_DFU_FILTER.vendorId && d.productId === STM_DFU_FILTER.productId);
  }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);

    // Find the DFU interface (class 0xFE, subclass 0x01) and its alt settings.
    let dfuIntf = null;
    for (const intf of d.configuration.interfaces) {
      for (const alt of intf.alternates) {
        if (alt.interfaceClass === 0xfe && alt.interfaceSubclass === 0x01) { dfuIntf = intf; break; }
      }
      if (dfuIntf) break;
    }
    if (!dfuIntf) throw new DfuError('No DFU interface found on this device');
    this.intf = dfuIntf.interfaceNumber;

    // WebUSB gives us interfaceName for each alternate (the string descriptor).
    this.regions = [];
    for (const alt of dfuIntf.alternates) {
      let name = alt.interfaceName;
      if (!name) name = await this._readInterfaceString(alt).catch(() => null);
      const parsed = name ? parseDfuseDescriptor(name) : null;
      this.regions.push({ alt: alt.alternateSetting, name, parsed });
      if (parsed && /flash/i.test(parsed.name) && !this.flash) {
        this.flash = parsed;
        this.alt = alt.alternateSetting;
      }
      if (parsed && /option/i.test(parsed.name)) this.optionBytes = parsed.start;
    }
    if (!this.flash) throw new DfuError('Device did not advertise an "Internal Flash" region — is it the STM32 system bootloader?');

    await d.claimInterface(this.intf);
    await d.selectAlternateInterface(this.intf, this.alt);

    this.transferSize = await this._readTransferSize().catch(() => 2048);
    if (!this.transferSize || this.transferSize > 4096) this.transferSize = 2048;

    const fam = identifyFamily(this.flash.sectors, this.optionBytes);
    this.family = fam.id;
    this.familyInfo = fam;
    await this.ensureIdle();
    return this.describe();
  }

  describe() {
    const f = this.flash;
    const size = f.sectors.reduce((n, s) => n + s.size, 0);
    return {
      product: this.dev.productName || 'STM32 BOOTLOADER',
      manufacturer: this.dev.manufacturerName || '',
      serial: this.dev.serialNumber || '',
      family: this.family,
      familyLabel: this.family ? FAMILIES[this.family].label : `Unknown (${this.familyInfo.key})`,
      ambiguous: this.familyInfo.ambiguous || null,
      flashStart: f.start,
      flashEnd: f.start + size,
      flashSize: size,
      sectors: f.sectors,
      transferSize: this.transferSize,
      regions: this.regions.map((r) => r.name).filter(Boolean),
    };
  }

  async close() {
    try { await this.dev.releaseInterface(this.intf); } catch { /* ignore */ }
    try { await this.dev.close(); } catch { /* ignore */ }
  }

  // ---- low level ----

  async _readInterfaceString(alt) {
    // fallback for browsers that don't populate interfaceName: GET_DESCRIPTOR(STRING)
    // We need iInterface which WebUSB doesn't expose, so read the config descriptor.
    const cfg = await this._getConfigDescriptor();
    let i = 0;
    while (i < cfg.length) {
      const len = cfg[i], type = cfg[i + 1];
      if (type === 0x04 && cfg[i + 2] === this.intf && cfg[i + 3] === alt.alternateSetting) {
        const idx = cfg[i + 8];
        return this._getString(idx);
      }
      i += len || 1;
    }
    return null;
  }

  async _getConfigDescriptor() {
    const head = await this.dev.controlTransferIn({ requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 }, 9);
    const total = head.data.getUint16(2, true);
    const full = await this.dev.controlTransferIn({ requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 }, total);
    return new Uint8Array(full.data.buffer);
  }

  async _getString(index) {
    if (!index) return null;
    const r = await this.dev.controlTransferIn({ requestType: 'standard', recipient: 'device', request: 6, value: 0x0300 | index, index: 0x0409 }, 255);
    const b = new Uint8Array(r.data.buffer);
    let s = '';
    for (let i = 2; i + 1 < b[0]; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
    return s;
  }

  async _readTransferSize() {
    // DFU functional descriptor (type 0x21): wTransferSize at offset 5
    const cfg = await this._getConfigDescriptor();
    let i = 0;
    while (i < cfg.length) {
      const len = cfg[i];
      if (cfg[i + 1] === 0x21 && len >= 7) return cfg[i + 5] | (cfg[i + 6] << 8);
      i += len || 1;
    }
    return 2048;
  }

  async _out(request, value, data) {
    const r = await this.dev.controlTransferOut({ requestType: 'class', recipient: 'interface', request, value, index: this.intf }, data);
    if (r.status !== 'ok') throw new DfuError(`USB control OUT failed (${r.status})`);
    return r;
  }

  async _in(request, value, length) {
    const r = await this.dev.controlTransferIn({ requestType: 'class', recipient: 'interface', request, value, index: this.intf }, length);
    if (r.status !== 'ok') throw new DfuError(`USB control IN failed (${r.status})`);
    return r.data;
  }

  async getStatus() {
    const d = await this._in(REQ.GETSTATUS, 0, 6);
    return {
      status: d.getUint8(0),
      pollTimeout: d.getUint8(1) | (d.getUint8(2) << 8) | (d.getUint8(3) << 16),
      state: d.getUint8(4),
    };
  }

  async clearStatus() { await this._out(REQ.CLRSTATUS, 0); }
  async abort() { await this._out(REQ.ABORT, 0); }

  // Bring the device to dfuIDLE from whatever state a previous tool left it in.
  async ensureIdle() {
    for (let tries = 0; tries < 4; tries++) {
      const st = await this.getStatus();
      if (st.state === STATE.dfuIDLE) return;
      if (st.state === STATE.dfuERROR) await this.clearStatus();
      else await this.abort();
    }
    const st = await this.getStatus();
    if (st.state !== STATE.dfuIDLE) throw new DfuError(`Device stuck in DFU state ${st.state}`);
  }

  // Poll GETSTATUS after a DNLOAD until the bootloader finishes the operation.
  async _waitDownload(what, timeoutMs = 30000) {
    const t0 = performance.now();
    for (;;) {
      const st = await this.getStatus();
      if (st.status !== 0) {
        await this.clearStatus().catch(() => {});
        throw new DfuError(`${what} failed: ${STATUS_TEXT[st.status] || st.status}`);
      }
      if (st.state === STATE.dfuDNLOAD_IDLE || st.state === STATE.dfuIDLE) return st;
      if (st.state === STATE.dfuMANIFEST || st.state === STATE.dfuMANIFEST_WAIT_RESET) return st;
      if (st.state === STATE.dfuERROR) {
        await this.clearStatus().catch(() => {});
        throw new DfuError(`${what} failed (dfuERROR)`);
      }
      if (performance.now() - t0 > timeoutMs) throw new DfuError(`${what} timed out`);
      if (st.pollTimeout) await sleep(st.pollTimeout); // no fixed floor: each GETSTATUS is already a USB round trip
    }
  }

  async _dfuseCommand(cmd, address, what, timeoutMs) {
    const buf = new Uint8Array(address === null ? 1 : 5);
    buf[0] = cmd;
    if (address !== null) new DataView(buf.buffer).setUint32(1, address >>> 0, true);
    await this._out(REQ.DNLOAD, 0, buf);
    await this._waitDownload(what, timeoutMs);
  }

  setAddress(addr) { return this._dfuseCommand(0x21, addr, `Set address 0x${addr.toString(16)}`); }
  eraseSector(addr) { return this._dfuseCommand(0x41, addr, `Erase sector 0x${addr.toString(16)}`, 30000); }
  massErase() { return this._dfuseCommand(0x41, null, 'Mass erase', 120000); }

  // ---- high level ----

  async erase(sectors, onProgress) {
    await this.ensureIdle();
    for (let i = 0; i < sectors.length; i++) {
      const s = sectors[i];
      if (!s.erasable) throw new DfuError(`Sector at 0x${s.start.toString(16)} is not erasable`);
      await this.eraseSector(s.start);
      onProgress?.(i + 1, sectors.length, s);
    }
  }

  // Write one contiguous block. Caller must have erased the sectors first.
  async write(address, data, onProgress) {
    // One set-address, then sequential block numbers: the bootloader writes
    // block N at pointer + (N-2) * transferSize. Fewer USB round trips than
    // re-setting the address per chunk, which matters a lot on Android.
    // Re-anchor every 0x4000 blocks to stay well inside the 16-bit wBlockNum.
    const xfer = this.transferSize;
    let off = 0;
    let block = 2;
    let anchor = address;
    await this.setAddress(anchor);
    while (off < data.length) {
      if (block >= 0x4000) { anchor = address + off; await this.setAddress(anchor); block = 2; }
      const n = Math.min(xfer, data.length - off);
      await this._out(REQ.DNLOAD, block, data.subarray(off, off + n));
      await this._waitDownload(`Write 0x${(address + off).toString(16)}`);
      off += n;
      block++;
      onProgress?.(n);
    }
  }

  // Read [address, address+length). Throws a DfuError mentioning read
  // protection when the bootloader refuses (RDP level 1).
  async read(address, length, onProgress) {
    const xfer = this.transferSize;
    await this.ensureIdle();
    try {
      await this.setAddress(address);
      await this.abort(); // back to dfuIDLE before UPLOAD
    } catch (e) {
      throw new DfuError(`Could not set read address (${e.message}). The chip may be read-protected.`);
    }
    const out = new Uint8Array(length);
    let off = 0;
    let block = 2;
    while (off < length) {
      const n = Math.min(xfer, length - off);
      let r;
      try {
        r = await this._in(REQ.UPLOAD, block, n);
      } catch (e) {
        await this.clearStatus().catch(() => {});
        throw new DfuError(`Read failed at 0x${(address + off).toString(16)} — the chip is probably read-protected (RDP). ${e.message}`);
      }
      const b = new Uint8Array(r.buffer, r.byteOffset, r.byteLength);
      if (b.length === 0) throw new DfuError('Device returned no data (read-protected?)');
      out.set(b.subarray(0, Math.min(b.length, n)), off);
      off += b.length;
      block++;
      onProgress?.(b.length);
    }
    await this.abort().catch(() => {});
    return out;
  }

  // Leave DFU and start the application at `address` (normally flash base).
  async leave(address) {
    await this.ensureIdle();
    await this.setAddress(address);
    try {
      await this._out(REQ.DNLOAD, 2, new Uint8Array(0));
      await this.getStatus(); // triggers manifestation; device resets and drops off the bus
    } catch {
      // expected: the device disappears mid-request
    }
  }
}
