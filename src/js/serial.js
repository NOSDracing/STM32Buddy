// serial.js — one byte-stream interface over two browser APIs:
//   * Web Serial (desktop Chrome/Edge; Android 17+ Chrome)
//   * WebUSB CDC-ACM driver (Android Chrome before Web Serial for wired USB existed)
// Both expose: open(), write(bytes), read(n, timeoutMs), drain(ms), close().

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ByteQueue {
  constructor() { this.buf = new Uint8Array(0); this.waiters = []; }
  push(chunk) {
    const n = new Uint8Array(this.buf.length + chunk.length);
    n.set(this.buf); n.set(chunk, this.buf.length);
    this.buf = n;
    const w = this.waiters; this.waiters = [];
    w.forEach((f) => f());
  }
  async read(n, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    while (this.buf.length < n) {
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`Serial read timeout (wanted ${n} bytes, got ${this.buf.length})`);
      await new Promise((res) => {
        const t = setTimeout(res, left);
        this.waiters.push(() => { clearTimeout(t); res(); });
      });
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }
  clear() { this.buf = new Uint8Array(0); }
}

// ---------------- Web Serial ----------------

export class WebSerialTransport {
  constructor(port) { this.port = port; this.q = new ByteQueue(); this.reader = null; this.kind = 'Web Serial'; }
  static isSupported() { return typeof navigator !== 'undefined' && 'serial' in navigator; }
  static async request() { return new WebSerialTransport(await navigator.serial.requestPort()); }

  label() {
    const i = this.port.getInfo?.() || {};
    return i.usbVendorId ? `USB ${hex4(i.usbVendorId)}:${hex4(i.usbProductId)}` : 'serial port';
  }

  async open() {
    await this.port.open({ baudRate: 115200, bufferSize: 8192 });
    try { await this.port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch { /* optional */ }
    this.writer = this.port.writable.getWriter();
    this._pump();
  }

  async _pump() {
    this.reading = true;
    while (this.reading && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.q.push(value);
        }
      } catch { /* port lost or cancelled */ }
      finally { try { this.reader.releaseLock(); } catch { /* ignore */ } }
      if (!this.reading) break;
      await sleep(50);
    }
  }

  async write(bytes) { await this.writer.write(bytes); }
  read(n, timeoutMs = 1000) { return this.q.read(n, timeoutMs); }
  async drain(ms = 50) { await sleep(ms); this.q.clear(); }

  async close() {
    this.reading = false;
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    try { await this.port.close(); } catch { /* ignore */ }
  }
}

// ---------------- WebUSB CDC-ACM ----------------
// Claims the CDC data interface directly. Works on Android (no kernel driver
// owns the device). On desktop the OS serial driver owns CDC devices, so
// Web Serial is used there instead.

export class WebUsbCdcTransport {
  constructor(device) { this.dev = device; this.q = new ByteQueue(); this.kind = 'WebUSB CDC'; }
  static isSupported() { return typeof navigator !== 'undefined' && 'usb' in navigator; }
  static async request() {
    // empty filter list = show every USB device; the user picks the flight controller
    return new WebUsbCdcTransport(await navigator.usb.requestDevice({ filters: [] }));
  }

  label() { return `${this.dev.productName || 'USB device'} (${hex4(this.dev.vendorId)}:${hex4(this.dev.productId)})`; }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    let comm = null, data = null;
    for (const intf of d.configuration.interfaces) {
      const a = intf.alternates[0];
      if (a.interfaceClass === 0x02 && a.interfaceSubclass === 0x02 && comm === null) comm = intf;
      if (a.interfaceClass === 0x0a && data === null) data = intf;
    }
    if (!data) throw new Error('This USB device has no CDC serial data interface');
    this.commIntf = comm ? comm.interfaceNumber : null;
    this.dataIntf = data.interfaceNumber;
    const eps = data.alternates[0].endpoints;
    this.epIn = eps.find((e) => e.direction === 'in' && e.type === 'bulk');
    this.epOut = eps.find((e) => e.direction === 'out' && e.type === 'bulk');
    if (!this.epIn || !this.epOut) throw new Error('CDC data interface has no bulk endpoints');

    if (this.commIntf !== null) { try { await d.claimInterface(this.commIntf); } catch { /* optional */ } }
    await d.claimInterface(this.dataIntf);
    if (this.commIntf !== null) {
      // SET_LINE_CODING 115200 8N1, then SET_CONTROL_LINE_STATE DTR|RTS
      const lc = new Uint8Array(7);
      new DataView(lc.buffer).setUint32(0, 115200, true); lc[6] = 8;
      try {
        await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: this.commIntf }, lc);
        await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: 0x03, index: this.commIntf });
      } catch { /* some bootloaders ignore these */ }
    }
    this._pump();
  }

  async _pump() {
    this.reading = true;
    while (this.reading) {
      try {
        const r = await this.dev.transferIn(this.epIn.endpointNumber, this.epIn.packetSize * 8);
        if (r.data && r.data.byteLength) this.q.push(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength).slice());
      } catch {
        if (!this.reading) break;
        await sleep(50);
        if (!this.dev.opened) break;
      }
    }
  }

  async write(bytes) {
    const r = await this.dev.transferOut(this.epOut.endpointNumber, bytes);
    if (r.status !== 'ok') throw new Error(`USB write failed (${r.status})`);
  }
  read(n, timeoutMs = 1000) { return this.q.read(n, timeoutMs); }
  async drain(ms = 50) { await sleep(ms); this.q.clear(); }

  async close() {
    this.reading = false;
    try { await this.dev.releaseInterface(this.dataIntf); } catch { /* ignore */ }
    if (this.commIntf !== null) { try { await this.dev.releaseInterface(this.commIntf); } catch { /* ignore */ } }
    try { await this.dev.close(); } catch { /* ignore */ }
  }
}

// Pick the best available API for this browser/OS.
export function preferredSerialApi() {
  const android = /Android/i.test(navigator.userAgent);
  if (WebSerialTransport.isSupported() && !android) return 'webserial';
  if (android && WebUsbCdcTransport.isSupported()) return 'webusb';
  if (WebSerialTransport.isSupported()) return 'webserial';
  if (WebUsbCdcTransport.isSupported()) return 'webusb';
  return null;
}

export async function requestSerial(api) {
  if (api === 'webserial') return WebSerialTransport.request();
  if (api === 'webusb') return WebUsbCdcTransport.request();
  throw new Error('This browser has no Web Serial or WebUSB support. Use Chrome or Edge.');
}

function hex4(n) { return (n ?? 0).toString(16).padStart(4, '0'); }
