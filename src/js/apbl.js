// apbl.js — ArduPilot / PX4 serial bootloader protocol (what Tools/scripts/uploader.py speaks).
// Used to flash .apj files, identify the board, and send the BOOT command (0x30 0x20)
// that makes a bootloader which is waiting on USB jump to the firmware.

export const PROTO = {
  INSYNC: 0x12, EOC: 0x20, OK: 0x10, FAILED: 0x11, INVALID: 0x13, BAD_SILICON_REV: 0x14,
  GET_SYNC: 0x21, GET_DEVICE: 0x22, CHIP_ERASE: 0x23, PROG_MULTI: 0x27, GET_CRC: 0x29,
  GET_SN: 0x2b, GET_CHIP: 0x2c, GET_CHIP_DES: 0x2e, BOOT: 0x30,
};
export const INFO = { BL_REV: 1, BOARD_ID: 2, BOARD_REV: 3, FLASH_SIZE: 4 };
const PROG_MULTI_MAX = 252;

// CRC32 exactly as uploader.py computes it: reflected 0xEDB88320 table,
// initial value 0, no final XOR, image padded with 0xFF to the flash size.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes, state = 0) {
  for (let i = 0; i < bytes.length; i++) state = (CRC_TABLE[(state ^ bytes[i]) & 0xff] ^ (state >>> 8)) >>> 0;
  return state >>> 0;
}
export function apjCrc(image, padLen) {
  let state = crc32(image, 0);
  const pad = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
  for (let i = image.length; i < padLen - 1; i += 4) state = crc32(pad, state);
  return state >>> 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ApBootloader {
  constructor(transport, log = () => {}) { this.t = transport; this.log = log; this.info = null; }

  async _send(bytes) { await this.t.write(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }

  async _getSync(timeoutMs = 1000) {
    const [a] = await this.t.read(1, timeoutMs);
    if (a !== PROTO.INSYNC) throw new Error(`Bootloader: expected INSYNC, got 0x${a.toString(16)}`);
    const [b] = await this.t.read(1, timeoutMs);
    if (b === PROTO.INVALID) throw new Error('Bootloader rejected the command (INVALID)');
    if (b === PROTO.FAILED) throw new Error('Bootloader reported FAILED');
    if (b === PROTO.BAD_SILICON_REV) throw new Error('Bootloader reported BAD_SILICON_REV');
    if (b !== PROTO.OK) throw new Error(`Bootloader: expected OK, got 0x${b.toString(16)}`);
  }

  // Try a few times; the first attempt often eats stale bytes.
  async sync(attempts = 4) {
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        await this.t.drain(30);
        await this._send([PROTO.GET_SYNC, PROTO.EOC]);
        await this._getSync(500);
        return true;
      } catch (e) { last = e; await sleep(100); }
    }
    throw new Error(`No response from an ArduPilot bootloader on this port (${last?.message}). If the flight controller is running firmware, use "Reboot to bootloader" first.`);
  }

  async getInfo(param) {
    await this._send([PROTO.GET_DEVICE, param, PROTO.EOC]);
    const b = await this.t.read(4, 1000);
    await this._getSync();
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
  }

  async identify() {
    await this.sync();
    const blRev = await this.getInfo(INFO.BL_REV);
    const boardId = await this.getInfo(INFO.BOARD_ID);
    const boardRev = await this.getInfo(INFO.BOARD_REV);
    const flashSize = await this.getInfo(INFO.FLASH_SIZE);
    let chipDes = '';
    if (blRev >= 5) {
      try {
        await this._send([PROTO.GET_CHIP_DES, PROTO.EOC]);
        const lenb = await this.t.read(4, 1000);
        const len = new DataView(lenb.buffer, lenb.byteOffset, 4).getUint32(0, true);
        if (len > 0 && len < 256) chipDes = new TextDecoder().decode(await this.t.read(len, 1000));
        await this._getSync();
      } catch { await this.t.drain(100); }
    }
    this.info = { blRev, boardId, boardRev, flashSize, chipDes };
    return this.info;
  }

  async erase(onTick) {
    await this._send([PROTO.CHIP_ERASE, PROTO.EOC]);
    // erase can take a long time (H7: up to ~20 s); poll for INSYNC
    const deadline = performance.now() + 60000;
    for (;;) {
      try { await this._getSync(500); return; }
      catch (e) {
        if (!/timeout/i.test(e.message)) throw e;
        if (performance.now() > deadline) throw new Error('Chip erase timed out');
        onTick?.();
      }
    }
  }

  async program(image, onProgress) {
    for (let off = 0; off < image.length; off += PROG_MULTI_MAX) {
      const chunk = image.subarray(off, Math.min(off + PROG_MULTI_MAX, image.length));
      const pkt = new Uint8Array(chunk.length + 3);
      pkt[0] = PROTO.PROG_MULTI; pkt[1] = chunk.length; pkt.set(chunk, 2); pkt[pkt.length - 1] = PROTO.EOC;
      await this._send(pkt);
      await this._getSync(2000);
      onProgress?.(chunk.length);
    }
  }

  async verifyCrc(image, flashSize) {
    const expected = apjCrc(image, flashSize);
    await this._send([PROTO.GET_CRC, PROTO.EOC]);
    const b = await this.t.read(4, 10000);
    await this._getSync();
    const got = new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
    return { ok: got === expected, expected, got };
  }

  // 0x30 0x20 — jump to the application. The board drops off USB and
  // re-enumerates as the firmware's port(s).
  async boot() {
    await this._send([PROTO.BOOT, PROTO.EOC]);
    try { await this._getSync(300); } catch { /* older bootloaders don't reply */ }
  }
}

// Pad to a multiple of 4 with 0xFF, as uploader.py does.
export function padImage(image) {
  const rem = image.length % 4;
  if (!rem) return image;
  const out = new Uint8Array(image.length + 4 - rem).fill(0xff);
  out.set(image);
  return out;
}
