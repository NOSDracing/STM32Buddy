// formats.js — firmware image parsing (.hex / .bin / .apj) and Intel HEX writing.
// An "image" is { segments: [{ address, data: Uint8Array }], format, name, meta }.
// Segments are sorted, non-overlapping and contiguous runs of bytes.

export const FLASH_BASE = 0x08000000;

const hexByte = (b) => b.toString(16).toUpperCase().padStart(2, '0');

// ---------- Intel HEX ----------

export function parseIntelHex(text) {
  const lines = text.split(/\r?\n/);
  let upper = 0;          // extended linear (type 04) or segment (type 02) base
  let sawEof = false;
  let startAddress = null;
  const chunks = [];      // [{address, data}] in record order for speed

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line[0] !== ':') throw new Error(`HEX line ${i + 1}: missing ':'`);
    const raw = line.slice(1);
    if (raw.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(raw)) {
      throw new Error(`HEX line ${i + 1}: malformed record`);
    }
    const rec = new Uint8Array(raw.length / 2);
    for (let j = 0; j < rec.length; j++) rec[j] = parseInt(raw.substr(j * 2, 2), 16);
    const len = rec[0];
    if (rec.length !== len + 5) throw new Error(`HEX line ${i + 1}: length mismatch`);
    let sum = 0;
    for (const b of rec) sum = (sum + b) & 0xff;
    if (sum !== 0) throw new Error(`HEX line ${i + 1}: checksum error`);
    const offset = (rec[1] << 8) | rec[2];
    const type = rec[3];
    const data = rec.subarray(4, 4 + len);
    switch (type) {
      case 0x00:
        chunks.push({ address: (upper + offset) >>> 0, data: data.slice() });
        break;
      case 0x01:
        sawEof = true;
        break;
      case 0x02:
        upper = ((data[0] << 8) | data[1]) * 16;
        break;
      case 0x04:
        upper = (((data[0] << 8) | data[1]) << 16) >>> 0;
        break;
      case 0x03:
      case 0x05:
        startAddress = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
        break;
      default:
        throw new Error(`HEX line ${i + 1}: unknown record type ${type}`);
    }
    if (sawEof) break;
  }
  if (!sawEof) throw new Error('HEX file has no end-of-file record (truncated?)');
  if (!chunks.length) throw new Error('HEX file contains no data');
  return { segments: mergeChunks(chunks), startAddress };
}

// Merge possibly unordered / adjacent chunks into contiguous segments.
// Overlapping data is an error (ambiguous image).
export function mergeChunks(chunks) {
  const sorted = chunks.slice().sort((a, b) => a.address - b.address);
  const out = [];
  let cur = null;
  let parts = [];
  let curEnd = 0;
  for (const c of sorted) {
    if (cur !== null && c.address < curEnd) {
      throw new Error(`Overlapping data at 0x${c.address.toString(16)}`);
    }
    if (cur !== null && c.address === curEnd) {
      parts.push(c.data);
      curEnd += c.data.length;
    } else {
      if (cur !== null) out.push({ address: cur, data: concat(parts) });
      cur = c.address;
      parts = [c.data];
      curEnd = c.address + c.data.length;
    }
  }
  if (cur !== null) out.push({ address: cur, data: concat(parts) });
  return out;
}

export function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Write Intel HEX. segments: [{address, data}]. Options: { bytesPerLine, skipBlank }
// skipBlank omits lines that are entirely 0xFF (erased flash) to shrink the file.
export function writeIntelHex(segments, { bytesPerLine = 32, skipBlank = false, startAddress = null } = {}) {
  const lines = [];
  let currentUpper = -1;
  const record = (type, addr16, data) => {
    let sum = data.length + ((addr16 >> 8) & 0xff) + (addr16 & 0xff) + type;
    let s = ':' + hexByte(data.length) + hexByte((addr16 >> 8) & 0xff) + hexByte(addr16 & 0xff) + hexByte(type);
    for (const b of data) { s += hexByte(b); sum += b; }
    s += hexByte((-sum) & 0xff);
    lines.push(s);
  };
  for (const seg of segments) {
    let off = 0;
    while (off < seg.data.length) {
      const addr = (seg.address + off) >>> 0;
      const upper = addr >>> 16;
      // never let a line cross a 64 KiB boundary
      const room = 0x10000 - (addr & 0xffff);
      const n = Math.min(bytesPerLine, seg.data.length - off, room);
      const chunk = seg.data.subarray(off, off + n);
      off += n;
      if (skipBlank && chunk.every((b) => b === 0xff)) continue;
      if (upper !== currentUpper) {
        record(0x04, 0, [(upper >> 8) & 0xff, upper & 0xff]);
        currentUpper = upper;
      }
      record(0x00, addr & 0xffff, chunk);
    }
  }
  if (startAddress !== null) {
    record(0x05, 0, [(startAddress >>> 24) & 0xff, (startAddress >>> 16) & 0xff, (startAddress >>> 8) & 0xff, startAddress & 0xff]);
  }
  record(0x01, 0, []);
  return lines.join('\n') + '\n';
}

// ---------- ArduPilot .apj ----------
// JSON with base64(zlib(image)); flashed through the ArduPilot bootloader, which
// places it after itself. board_id must match the bootloader's board id.

export async function parseApj(text) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('.apj is not valid JSON'); }
  if (typeof j.image !== 'string') throw new Error('.apj has no "image" field');
  const compressed = base64ToBytes(j.image);
  const image = await inflateZlib(compressed);
  if (typeof j.image_size === 'number' && j.image_size !== image.length) {
    throw new Error(`.apj image_size ${j.image_size} does not match decoded size ${image.length}`);
  }
  let extf = null;
  if (typeof j.extf_image === 'string' && j.extf_image.length > 0) {
    extf = await inflateZlib(base64ToBytes(j.extf_image));
    if (extf.length === 0) extf = null;
  }
  return {
    image,
    boardId: j.board_id,
    boardRevision: j.board_revision ?? 0,
    summary: j.summary || '',
    description: j.description || '',
    version: j.version || '',
    gitIdentity: j.git_identity || '',
    buildTime: j.build_time || null,
    extfImage: extf,
  };
}

export function base64ToBytes(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function inflateZlib(bytes) {
  // 'deflate' in DecompressionStream is the zlib-wrapped format (RFC 1950)
  const ds = new DecompressionStream('deflate');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

// ---------- Loading any supported file ----------

export async function loadFirmwareFile(name, arrayBuffer, { binBase = FLASH_BASE } = {}) {
  const lower = name.toLowerCase();
  const bytes = new Uint8Array(arrayBuffer);
  if (lower.endsWith('.hex') || lower.endsWith('.ihex')) {
    const text = new TextDecoder().decode(bytes);
    const { segments, startAddress } = parseIntelHex(text);
    return { format: 'hex', name, segments, meta: { startAddress } };
  }
  if (lower.endsWith('.bin')) {
    if (!bytes.length) throw new Error('.bin file is empty');
    return { format: 'bin', name, segments: [{ address: binBase >>> 0, data: bytes }], meta: {} };
  }
  if (lower.endsWith('.apj')) {
    const text = new TextDecoder().decode(bytes);
    const apj = await parseApj(text);
    return { format: 'apj', name, segments: [], apj, meta: {} };
  }
  throw new Error('Unsupported file type — use .hex, .bin or .apj');
}

export function imageBounds(segments) {
  if (!segments.length) return null;
  const start = segments[0].address;
  const last = segments[segments.length - 1];
  return { start, end: last.address + last.data.length, size: segments.reduce((n, s) => n + s.data.length, 0) };
}

// Restrict segments to [start, end) — used by the clone region selector.
export function clipSegments(segments, ranges) {
  const out = [];
  for (const seg of segments) {
    const sEnd = seg.address + seg.data.length;
    for (const r of ranges) {
      const a = Math.max(seg.address, r.start);
      const b = Math.min(sEnd, r.end);
      if (b > a) out.push({ address: a, data: seg.data.slice(a - seg.address, b - seg.address) });
    }
  }
  return mergeChunks(out);
}

export const hex32 = (n) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
export const fmtSize = (n) => n >= 1024 * 1024 ? (n / 1048576).toFixed(2) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
