// profiles.js — STM32 family identification from the DfuSe memory descriptor,
// plus typical ArduPilot flash layouts used by the Clone tab presets.
//
// The ST system bootloader exposes its memory map as a string, e.g.
//   "@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg"   (F405)
//   "@Internal Flash   /0x08000000/16*128Kg"                    (H743)
//   "@Option Bytes  /0x1FFFC000/01*016 e"                      (F4)
// We parse it into sectors and use the flash layout + option-byte address
// to work out which family is attached. No chip register reads are needed.

export function parseDfuseDescriptor(name) {
  // returns { name, start, sectors: [{start, size, readable, erasable, writable}] }
  const m = /^@([^/]+?)\s*\/(0x[0-9A-Fa-f]+)\/(.+)$/.exec(name.trim());
  if (!m) return null;
  const regionName = m[1].trim();
  let address = parseInt(m[2], 16) >>> 0;
  const sectors = [];
  for (const part of m[3].split(',')) {
    const sm = /^\s*(\d+)\*(\d+)\s*([ BKM])\s*([a-g])?/.exec(part);
    if (!sm) continue;
    const count = parseInt(sm[1], 10);
    let size = parseInt(sm[2], 10);
    if (sm[3] === 'K') size *= 1024;
    else if (sm[3] === 'M') size *= 1024 * 1024;
    const props = sm[4] ? sm[4].charCodeAt(0) - 'a'.charCodeAt(0) + 1 : 7;
    for (let i = 0; i < count; i++) {
      sectors.push({
        start: address,
        size,
        readable: !!(props & 1),
        erasable: !!(props & 2),
        writable: !!(props & 4),
      });
      address = (address + size) >>> 0;
    }
  }
  return { name: regionName, start: sectors.length ? sectors[0].start : 0, sectors };
}

const layoutKey = (sectors) => {
  // compact signature e.g. "4x16K,1x64K,7x128K"
  const out = [];
  for (const s of sectors) {
    const k = s.size / 1024 + 'K';
    const last = out[out.length - 1];
    if (last && last.k === k) last.n++;
    else out.push({ k, n: 1 });
  }
  return out.map((o) => `${o.n}x${o.k}`).join(',');
};

// RAM windows used to sanity-check a vector table's initial stack pointer.
const RAM_F4 = [[0x20000000, 0x20030000], [0x10000000, 0x10010000]];
const RAM_F7 = [[0x20000000, 0x20080000]];
const RAM_H7 = [[0x20000000, 0x20020000], [0x24000000, 0x24080000], [0x30000000, 0x30048000], [0x38000000, 0x38010000]];

// layouts: ArduPilot defaults (FLASH_RESERVE_START_KB / STORAGE_FLASH_PAGE).
// They are *typical* — a custom hwdef can differ, so the UI lets you edit them.
export const FAMILIES = {
  H743: {
    label: 'STM32H743 / H753 (2 MB)',
    layout: '16x128K', optionBytes: [0x5200201c],
    ram: RAM_H7, writeAlign: 32,
    ardupilot: { bootloader: [0x08000000, 0x08020000], params: [0x081c0000, 0x08200000], appStart: 0x08020000 },
  },
  H750: {
    label: 'STM32H750 (128 KB)',
    layout: '1x128K', optionBytes: [0x5200201c],
    ram: RAM_H7, writeAlign: 32,
    ardupilot: null,
  },
  F405: {
    label: 'STM32F405 / F407 (1 MB)',
    layout: '4x16K,1x64K,7x128K', optionBytes: [0x1fffc000],
    ram: RAM_F4, writeAlign: 4,
    ardupilot: { bootloader: [0x08000000, 0x08004000], params: [0x08004000, 0x0800c000], appStart: 0x08010000 },
  },
  F4_512: {
    label: 'STM32F411 / F446 (512 KB)',
    layout: '4x16K,1x64K,3x128K', optionBytes: [0x1fffc000],
    ram: RAM_F4, writeAlign: 4,
    ardupilot: { bootloader: [0x08000000, 0x08004000], params: [0x08004000, 0x0800c000], appStart: 0x08010000 },
  },
  F722: {
    label: 'STM32F722 / F732 (512 KB)',
    layout: '4x16K,1x64K,3x128K', optionBytes: [0x1fff0000],
    ram: RAM_F7, writeAlign: 4,
    ardupilot: { bootloader: [0x08000000, 0x08004000], params: [0x08004000, 0x0800c000], appStart: 0x08010000 },
  },
  F745: {
    label: 'STM32F745 / F746 (1 MB)',
    layout: '4x32K,1x128K,3x256K', optionBytes: [0x1fff0000],
    ram: RAM_F7, writeAlign: 4,
    ardupilot: { bootloader: [0x08000000, 0x08008000], params: [0x08008000, 0x08018000], appStart: 0x08018000 },
  },
  F765: {
    label: 'STM32F765 / F767 (2 MB)',
    layout: '4x32K,1x128K,7x256K', optionBytes: [0x1fff0000],
    ram: RAM_F7, writeAlign: 4,
    ardupilot: { bootloader: [0x08000000, 0x08008000], params: [0x08008000, 0x08018000], appStart: 0x08018000 },
  },
};

// The three families this tool is primarily built and tested for.
export const PRIMARY_FAMILIES = ['H743', 'F405', 'F722'];

export function identifyFamily(flashSectors, optionBytesAddr) {
  const key = layoutKey(flashSectors);
  const matches = Object.entries(FAMILIES).filter(([, f]) => f.layout === key);
  if (!matches.length) return { id: null, key };
  if (matches.length === 1) return { id: matches[0][0], key };
  if (optionBytesAddr != null) {
    const byOb = matches.find(([, f]) => f.optionBytes.includes(optionBytesAddr >>> 0));
    if (byOb) return { id: byOb[0], key };
  }
  // ambiguous: report the first but flag it
  return { id: matches[0][0], key, ambiguous: matches.map(([id]) => id) };
}

// Check the Cortex-M vector table at the start of an image that begins at the
// base of flash: word0 = initial SP (must be in RAM), word1 = reset handler
// (must be in flash and have the Thumb bit set).
export function checkVectorTable(data, family, flashStart, flashEnd) {
  if (data.length < 8) return { ok: false, reason: 'image too small to hold a vector table' };
  const dv = new DataView(data.buffer, data.byteOffset, 8);
  const sp = dv.getUint32(0, true);
  const reset = dv.getUint32(4, true);
  const ramList = family ? FAMILIES[family].ram : [...RAM_F4, ...RAM_F7, ...RAM_H7];
  const spOk = ramList.some(([a, b]) => sp > a && sp <= b);
  const resetOk = (reset & 1) === 1 && reset >= flashStart && reset < flashEnd;
  if (spOk && resetOk) return { ok: true, sp, reset };
  const reasons = [];
  if (!spOk) reasons.push(`initial stack pointer 0x${sp.toString(16)} is not in this chip's RAM`);
  if (!resetOk) reasons.push(`reset vector 0x${reset.toString(16)} does not point into flash`);
  return { ok: false, sp, reset, reason: reasons.join('; ') };
}

// Sectors that an address range touches.
export function sectorsForRange(sectors, start, end) {
  return sectors.filter((s) => s.start < end && s.start + s.size > start);
}
