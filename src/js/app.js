// app.js — UI controller for STM32Buddy.
import { DfuseDevice, DfuError } from './dfuse.js';
import { FAMILIES, checkVectorTable, sectorsForRange } from './profiles.js';
import { loadFirmwareFile, writeIntelHex, imageBounds, mergeChunks, hex32, fmtSize, FLASH_BASE } from './formats.js';
import { preferredSerialApi, requestSerial, WebSerialTransport, WebUsbCdcTransport } from './serial.js';
import { ApBootloader, padImage } from './apbl.js';
import { rebootToBootloaderPackets } from './mavlink.js';

export const APP_VERSION = '1.1.0';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const state = {
  dfu: null, dfuInfo: null,
  ser: null, serApi: null, bl: null, // bl = identify() result when talking to an ArduPilot bootloader
  fw: null, fwRaw: null,
  busy: false,
};

// ---------------- log ----------------
const logEl = $('log');
const logLines = [];
function log(msg, cls = '') {
  const t = new Date().toTimeString().slice(0, 8);
  logLines.push(`${t}  ${msg}`);
  const line = document.createElement('div');
  line.innerHTML = `<span class="t">${t}</span>  <span class="${cls}">${esc(msg)}</span>`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}
const logErr = (m) => log(m, 'e');
const logWarn = (m) => log(m, 'w');
const logOk = (m) => log(m, 's');

// ---------------- progress ----------------
const progress = {
  total: 1, done: 0,
  start(label, total = 0) {
    this.total = total || 1; this.done = 0;
    $('progressWrap').hidden = false;
    $('progressLabel').textContent = label;
    document.querySelector('.progress').classList.toggle('indeterminate', !total);
    this._paint();
  },
  label(l) { $('progressLabel').textContent = l; },
  add(n) { this.done += n; this._paint(); },
  set(done) { this.done = done; this._paint(); },
  indeterminate(on) { document.querySelector('.progress').classList.toggle('indeterminate', on); },
  _paint() {
    const p = Math.min(100, Math.round((this.done / this.total) * 100));
    $('progressBar').style.width = p + '%';
    $('progressPct').textContent = document.querySelector('.progress').classList.contains('indeterminate') ? '' : p + '%';
  },
  finish(label) { this.indeterminate(false); this.set(this.total); this.label(label); },
};

// ---------------- modal ----------------
function confirmModal({ title, html, okText = 'Confirm' }) {
  return new Promise((resolve) => {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = html;
    $('modalOk').textContent = okText;
    $('modalOk').classList.toggle('btn-solid', true);
    $('modal').hidden = false;
    $('modalOk').focus();
    const done = (v) => {
      $('modal').hidden = true;
      $('modalOk').onclick = $('modalCancel').onclick = $('modalX').onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    document.addEventListener('keydown', onKey);
    $('modalOk').onclick = () => done(true);
    $('modalCancel').onclick = () => done(false);
    $('modalX').onclick = () => done(false);
  });
}
function alertModal(title, html) {
  $('modalCancel').hidden = true;
  return confirmModal({ title, html, okText: 'OK' }).finally(() => { $('modalCancel').hidden = false; });
}

// ---------------- busy guard ----------------
let wakeLock = null;
async function withBusy(label, fn) {
  if (state.busy) return;
  state.busy = true;
  refresh();
  // not awaited: keeps the click's user activation intact for USB/serial pickers
  navigator.wakeLock?.request('screen').then((l) => { wakeLock = l; }).catch(() => {});
  try {
    await fn();
  } catch (e) {
    logErr(`${label} failed: ${e.message || e}`);
    progress.indeterminate(false);
    progress.label(`${label} failed`);
    await alertModal(`${label} failed`, `<p>${esc(e.message || e)}</p>`);
  } finally {
    state.busy = false;
    try { await wakeLock?.release(); } catch { /* ignore */ }
    wakeLock = null;
    refresh();
  }
}
window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

// ---------------- UI state ----------------
function refresh() {
  const b = state.busy;
  const fw = state.fw;
  const isApj = fw?.format === 'apj';
  $('dfuConnect').disabled = b || !DfuseDevice.isSupported();
  $('dfuConnect').hidden = !!state.dfu;
  $('dfuDisconnect').hidden = !state.dfu;
  $('dfuDisconnect').disabled = b;
  $('serConnect').disabled = b || !state.serApi;
  $('serConnect').hidden = !!state.ser;
  $('serDisconnect').hidden = !state.ser;
  $('serDisconnect').disabled = b;
  $('dfuDot').className = 'dot' + (state.dfu ? (b ? ' busy' : ' on') : '');
  $('serDot').className = 'dot' + (state.ser ? (b ? ' busy' : ' on') : '');

  $('dfuOpts').hidden = isApj;
  $('apjOpts').hidden = !isApj;
  $('binBaseField').hidden = fw?.format !== 'bin';

  let canFlash = false;
  let flashLabel = 'Flash';
  if (fw) {
    if (isApj) {
      canFlash = !!state.ser;
      flashLabel = state.ser ? 'Flash over ArduPilot bootloader' : 'Connect serial to flash .apj';
    } else {
      const a = state.dfuInfo ? analyzeDfuImage(fw, state.dfuInfo) : null;
      canFlash = !!state.dfu && a && !a.blocking;
      flashLabel = !state.dfu ? 'Connect DFU to flash' : a?.blocking ? 'Fix the errors above to flash' : 'Flash over DFU';
    }
  } else {
    flashLabel = 'Choose a firmware file';
  }
  $('flashBtn').disabled = b || !canFlash;
  $('flashBtn').textContent = flashLabel;

  $('cloneBtn').disabled = b || !state.dfu;
  $('bootBtn').disabled = b || !state.ser;
  $('identifyBtn').disabled = b || !state.ser;
  $('rebootBlBtn').disabled = b || !state.ser;
  $('leaveDfuBtn').disabled = b || !state.dfu;
  document.querySelectorAll('#cloneRegions input').forEach((i) => { i.disabled = b; });
  $('fileInput').disabled = b;
  $('librarySelect').disabled = b;
}

function kvHtml(pairs) {
  return pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('');
}

function renderDfuInfo() {
  const i = state.dfuInfo;
  if (!i) { $('dfuInfo').innerHTML = kvHtml([['Status', 'Not connected']]); return; }
  const fam = i.family ? esc(i.familyLabel) : `<span class="red">${esc(i.familyLabel)}</span>`;
  const amb = i.ambiguous ? ` <span class="muted">(could also be ${esc(i.ambiguous.filter((x) => x !== i.family).join(', '))})</span>` : '';
  $('dfuInfo').innerHTML = kvHtml([
    ['Chip', fam + amb],
    ['Flash', `${fmtSize(i.flashSize)} · ${i.sectors.length} sectors`],
    ['Range', `<span class="mono">${hex32(i.flashStart)}–${hex32(i.flashEnd - 1)}</span>`],
    ['Serial', esc(i.serial || '—')],
  ]);
}

function renderSerInfo() {
  if (!state.ser) { $('serInfo').innerHTML = kvHtml([['Status', 'Not connected']]); return; }
  const rows = [['Port', esc(state.ser.label())], ['Via', esc(state.ser.kind)]];
  if (state.bl) {
    rows.push(['Mode', '<span style="color:var(--ok)">ArduPilot bootloader</span>']);
    rows.push(['Board ID', `${state.bl.boardId} <span class="muted">rev ${state.bl.boardRev}</span>`]);
    rows.push(['Flash', `${fmtSize(state.bl.flashSize)} <span class="muted">BL v${state.bl.blRev}</span>`]);
    if (state.bl.chipDes) rows.push(['Chip', esc(state.bl.chipDes)]);
  } else {
    rows.push(['Mode', 'No bootloader reply — firmware running?']);
  }
  $('serInfo').innerHTML = kvHtml(rows);
}

// ---------------- compatibility ----------------
function checkCompat() {
  const msgs = [];
  if (!window.isSecureContext) msgs.push('This page must be served over HTTPS (or from localhost) for USB access.');
  if (!DfuseDevice.isSupported()) msgs.push('This browser has no WebUSB, so DFU flashing and cloning are unavailable. Use Chrome or Edge on Windows, macOS, Linux or Android.');
  state.serApi = preferredSerialApi();
  if (!state.serApi) msgs.push('No Web Serial or WebUSB here, so ArduPilot bootloader tools are unavailable.');
  if (msgs.length) { $('compatBanner').hidden = false; $('compatBanner').innerHTML = msgs.map(esc).join('<br>'); }
  log(`STM32Buddy ${APP_VERSION} — WebUSB ${DfuseDevice.isSupported() ? 'yes' : 'no'}, serial via ${state.serApi || 'none'}`);
}

// ================= DFU connection =================
async function connectDfu(device) {
  const dfu = new DfuseDevice(device, log);
  const info = await dfu.open();
  state.dfu = dfu; state.dfuInfo = info;
  logOk(`DFU connected: ${info.familyLabel}, ${fmtSize(info.flashSize)} flash, transfer size ${info.transferSize}`);
  for (const r of info.regions) log(`  region ${r}`);
  if (!info.family) logWarn('Flash layout not recognised — layout checks are limited to the advertised flash range.');
  else if (info.ambiguous) logWarn(`Flash layout matches several chips (${info.ambiguous.join(', ')}); picked ${info.family} from the option-byte address.`);
  renderDfuInfo();
  buildCloneRegions();
  renderFileCard();
}

$('dfuConnect').onclick = () => withBusy('DFU connect', async () => {
  let device;
  try { device = await DfuseDevice.request(); }
  catch (e) {
    if (e.name === 'NotFoundError') {
      log('No DFU device chosen. If the board is in DFU mode but not listed: on Windows install the WinUSB driver (Zadig); on Android check the OTG cable.');
      return;
    }
    throw e;
  }
  try { await connectDfu(device); }
  catch (e) {
    if (/Access denied|SecurityError|Unable to claim/i.test(e.message)) {
      throw new Error(`${e.message}. Another program may be holding the device (close STM32CubeProgrammer, Betaflight, etc.). On Windows the WinUSB driver is required.`);
    }
    throw e;
  }
});

async function dropDfu(reason) {
  if (!state.dfu) return;
  const d = state.dfu;
  state.dfu = null; state.dfuInfo = null;
  if (reason !== 'gone') await d.close();
  log(`DFU ${reason === 'gone' ? 'device disconnected' : 'disconnected'}`);
  renderDfuInfo(); buildCloneRegions(); renderFileCard(); refresh();
}
$('dfuDisconnect').onclick = () => dropDfu('user');

// ================= Serial connection =================
async function probeBootloader(quiet = false) {
  const bl = new ApBootloader(state.ser, log);
  try {
    const info = await bl.identify();
    state.bl = info;
    if (!quiet) logOk(`ArduPilot bootloader: board ID ${info.boardId} rev ${info.boardRev}, BL v${info.blRev}, flash ${fmtSize(info.flashSize)}${info.chipDes ? ', ' + info.chipDes : ''}`);
    return info;
  } catch (e) {
    state.bl = null;
    if (!quiet) logWarn(e.message);
    return null;
  } finally { renderSerInfo(); }
}

$('serConnect').onclick = () => withBusy('Serial connect', async () => {
  let t;
  try { t = await requestSerial(state.serApi); }
  catch (e) { if (e.name === 'NotFoundError') { log('No serial port chosen.'); return; } throw e; }
  await t.open();
  state.ser = t;
  log(`Serial open: ${t.label()} via ${t.kind}`);
  renderSerInfo();
  progress.start('Looking for an ArduPilot bootloader…');
  const info = await probeBootloader(true);
  progress.indeterminate(false);
  $('progressWrap').hidden = true;
  if (info) logOk(`ArduPilot bootloader found: board ID ${info.boardId}, BL v${info.blRev}, flash ${fmtSize(info.flashSize)}`);
  else log('No bootloader reply on this port. If the board is running firmware, use Recover → Reboot to bootloader.');
  renderFileCard();
});

async function dropSerial(reason) {
  if (!state.ser) return;
  const s = state.ser;
  state.ser = null; state.bl = null;
  if (reason !== 'gone') await s.close(); else s.close().catch(() => {});
  log(`Serial ${reason === 'gone' ? 'port disconnected' : 'closed'}`);
  renderSerInfo(); renderFileCard(); refresh();
}
$('serDisconnect').onclick = () => dropSerial('user');

// device unplug / re-enumeration
navigator.usb?.addEventListener('disconnect', (e) => {
  if (state.dfu && e.device === state.dfu.dev) dropDfu('gone');
  if (state.ser instanceof WebUsbCdcTransport && e.device === state.ser.dev) dropSerial('gone');
});
navigator.serial?.addEventListener?.('disconnect', (e) => {
  if (state.ser instanceof WebSerialTransport && e.target === state.ser.port) dropSerial('gone');
});

// ================= Firmware file =================
async function setFirmware(name, buffer) {
  state.fwRaw = { name, buffer };
  state.fw = null;
  try {
    state.fw = await loadFirmwareFile(name, buffer, { binBase: parseAddr($('binBase').value) ?? FLASH_BASE });
    const fw = state.fw;
    if (fw.format === 'apj') {
      log(`Loaded ${name}: .apj, board ID ${fw.apj.boardId}, ${fmtSize(fw.apj.image.length)}${fw.apj.gitIdentity ? ', git ' + fw.apj.gitIdentity : ''}`);
    } else {
      const bnd = imageBounds(fw.segments);
      log(`Loaded ${name}: .${fw.format}, ${fmtSize(bnd.size)} in ${fw.segments.length} segment(s), ${hex32(bnd.start)}–${hex32(bnd.end - 1)}`);
    }
  } catch (e) {
    logErr(`Could not load ${name}: ${e.message}`);
    await alertModal('Could not load file', `<p>${esc(e.message)}</p>`);
  }
  renderFileCard();
  refresh();
}

$('fileInput').onchange = async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  $('librarySelect').value = '';
  await setFirmware(f.name, await f.arrayBuffer());
  e.target.value = '';
};

$('binBase').onchange = () => {
  const a = parseAddr($('binBase').value);
  if (a === null) { logErr('Invalid .bin load address'); return; }
  $('binBase').value = hex32(a);
  if (state.fwRaw && state.fw?.format === 'bin') setFirmware(state.fwRaw.name, state.fwRaw.buffer);
};

function parseAddr(s) {
  const t = String(s).trim();
  if (!/^(0x)?[0-9a-fA-F]{1,8}$/.test(t)) return null;
  return parseInt(t.replace(/^0x/i, ''), 16) >>> 0;
}

// Library: firmware/index.json → { "firmware": [ { "name", "file", "board", "notes" } ] }
async function loadLibrary() {
  try {
    const r = await fetch('firmware/index.json', { cache: 'no-cache' });
    if (!r.ok) return;
    const j = await r.json();
    const list = Array.isArray(j) ? j : j.firmware;
    if (!Array.isArray(list) || !list.length) return;
    const sel = $('librarySelect');
    for (const item of list) {
      if (!item?.file) continue;
      const o = document.createElement('option');
      o.value = item.file;
      o.textContent = [item.name || item.file, item.board ? `(${item.board})` : ''].join(' ').trim();
      sel.appendChild(o);
    }
    sel.hidden = false;
    log(`Firmware library: ${list.length} file(s) available`);
  } catch { /* no library — fine */ }
}
$('librarySelect').onchange = async (e) => {
  const file = e.target.value;
  if (!file) return;
  try {
    const r = await fetch('firmware/' + encodeURIComponent(file).replace(/%2F/g, '/'));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await setFirmware(file.split('/').pop(), await r.arrayBuffer());
  } catch (err) {
    logErr(`Could not fetch firmware/${file}: ${err.message}`);
  }
};

// ---------------- image analysis (DFU) ----------------
function analyzeDfuImage(fw, dev) {
  const checks = [];
  let blocking = false;
  const bnd = imageBounds(fw.segments);
  const fam = dev?.family ? FAMILIES[dev.family] : null;
  const flashStart = dev ? dev.flashStart : FLASH_BASE;
  const flashEnd = dev ? dev.flashEnd : 0x08200000;

  if (!dev) checks.push({ l: 'info', t: 'Connect a board in DFU mode to check this image against it.' });

  if (dev) {
    if (bnd.start < flashStart || bnd.end > flashEnd) {
      checks.push({ l: 'err', t: `Image spans ${hex32(bnd.start)}–${hex32(bnd.end - 1)}, outside this chip's flash (${hex32(flashStart)}–${hex32(flashEnd - 1)}). Wrong board or wrong file.` });
      blocking = true;
    } else {
      checks.push({ l: 'ok', t: `Fits in flash: ${fmtSize(bnd.size)} of ${fmtSize(dev.flashSize)} (${hex32(bnd.start)}–${hex32(bnd.end - 1)})` });
    }
  }

  // Vector table at the image start
  const first = fw.segments[0];
  if (first.data.length >= 8) {
    const vt = checkVectorTable(first.data, dev?.family || null, flashStart, flashEnd);
    if (vt.ok) checks.push({ l: 'ok', t: `Vector table looks valid (SP ${hex32(vt.sp)}, reset ${hex32(vt.reset)})` });
    else checks.push({ l: 'warn', t: `Start of image doesn't look like ${dev?.family ? 'firmware for ' + dev.family : 'Cortex-M firmware'}: ${vt.reason}` });
  }

  // Bootloader replacement / preservation
  if (bnd.start === flashStart) {
    checks.push({ l: 'warn', t: 'Image starts at the base of flash, so it replaces the bootloader on the board.' });
  } else if (fam?.ardupilot && bnd.start === fam.ardupilot.appStart) {
    checks.push({ l: 'ok', t: `Firmware-only image at the ArduPilot app address (${hex32(bnd.start)}); the existing bootloader is kept.` });
  } else if (dev) {
    checks.push({ l: 'warn', t: `Image starts at ${hex32(bnd.start)}, not at the base of flash. The board only boots if a matching bootloader is already at ${hex32(flashStart)}.` });
  }

  let sectors = [];
  if (dev && !blocking) {
    if ($('optFullErase').checked) {
      sectors = dev.sectors;
      checks.push({ l: 'warn', t: `Whole chip will be erased (${dev.sectors.length} sectors) — parameters and anything not in the image are lost.` });
    } else {
      const set = new Set();
      for (const s of fw.segments) for (const sec of sectorsForRange(dev.sectors, s.address, s.address + s.data.length)) set.add(sec);
      sectors = dev.sectors.filter((s) => set.has(s));
      const kb = sectors.reduce((n, s) => n + s.size, 0);
      checks.push({ l: 'info', t: `Erases ${sectors.length} sector(s), ${fmtSize(kb)}. Sectors outside the image are left as they are.` });
      if (fam?.ardupilot) {
        const [p0, p1] = fam.ardupilot.params;
        if (sectors.some((s) => s.start < p1 && s.start + s.size > p0)) {
          checks.push({ l: 'warn', t: `Overwrites the usual ArduPilot parameter area (${hex32(p0)}–${hex32(p1 - 1)}).` });
        }
      }
    }
  }
  return { checks, blocking, sectors, bounds: bnd };
}

function analyzeApj(fw) {
  const checks = [];
  let blocking = false;
  const a = fw.apj;
  checks.push({ l: 'info', t: `${a.summary || 'ArduPilot firmware'}${a.version ? ' ' + a.version : ''}, board ID ${a.boardId}` });
  if (a.extfImage) { checks.push({ l: 'err', t: 'This .apj also has an external-flash image, which this tool does not write.' }); blocking = true; }
  if (!state.ser) checks.push({ l: 'info', t: 'Connect serial to the ArduPilot bootloader port to flash.' });
  else if (!state.bl) checks.push({ l: 'warn', t: 'The connected port is not answering as a bootloader. Use Recover → Reboot to bootloader, then reconnect.' });
  else {
    if (state.bl.boardId !== a.boardId) {
      const force = $('optForceBoard').checked;
      checks.push({ l: force ? 'warn' : 'err', t: `Board ID mismatch: bootloader is ${state.bl.boardId}, file is for ${a.boardId}.${force ? ' Override is on.' : ''}` });
      if (!force) blocking = true;
    } else checks.push({ l: 'ok', t: `Board ID ${a.boardId} matches the bootloader` });
    if (a.image.length > state.bl.flashSize) {
      checks.push({ l: 'err', t: `Image (${fmtSize(a.image.length)}) is larger than the bootloader's flash area (${fmtSize(state.bl.flashSize)}).` });
      blocking = true;
    } else checks.push({ l: 'ok', t: `Fits: ${fmtSize(a.image.length)} of ${fmtSize(state.bl.flashSize)}` });
  }
  return { checks, blocking };
}

function renderFileCard() {
  const fw = state.fw;
  const card = $('fileCard');
  if (!fw) { card.hidden = true; refresh(); return; }
  card.hidden = false;
  const a = fw.format === 'apj' ? analyzeApj(fw) : analyzeDfuImage(fw, state.dfuInfo);
  const size = fw.format === 'apj' ? fw.apj.image.length : imageBounds(fw.segments).size;
  card.innerHTML = `
    <div><span class="badge">.${esc(fw.format)}</span><span class="fname">${esc(fw.name)}</span></div>
    <div class="muted" style="font-size:13px">${fmtSize(size)}${fw.format === 'apj' && fw.apj.gitIdentity ? ' · git ' + esc(fw.apj.gitIdentity) : ''}</div>
    <ul class="checks">${a.checks.map((c) => `<li class="${c.l}">${esc(c.t)}</li>`).join('')}</ul>`;
  refresh();
}
['optFullErase', 'optForceBoard'].forEach((id) => { $(id).onchange = renderFileCard; });

// ================= FLASH =================
$('flashBtn').onclick = () => {
  if (!state.fw) return;
  if (state.fw.format === 'apj') flashApj();
  else flashDfu();
};

function alignBlocks(segments, align) {
  const ranges = segments.map((s) => ({
    start: Math.floor(s.address / align) * align,
    end: Math.ceil((s.address + s.data.length) / align) * align,
  })).sort((x, y) => x.start - y.start);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged.map((r) => {
    const data = new Uint8Array(r.end - r.start).fill(0xff);
    for (const s of segments) {
      const a = Math.max(s.address, r.start), b = Math.min(s.address + s.data.length, r.end);
      if (b > a) data.set(s.data.subarray(a - s.address, b - s.address), a - r.start);
    }
    return { address: r.start, data };
  });
}

function flashDfu() {
  return withBusy('Flash', async () => {
    const fw = state.fw, dev = state.dfuInfo, dfu = state.dfu;
    const an = analyzeDfuImage(fw, dev);
    if (an.blocking) throw new Error('The image failed a safety check — see the file card.');
    const warns = an.checks.filter((c) => c.l === 'warn');
    const ok = await confirmModal({
      title: 'Flash over DFU?',
      okText: 'Flash',
      html: `<dl class="kv">${kvHtml([
        ['Board', esc(dev.familyLabel)],
        ['File', esc(fw.name)],
        ['Range', `<span class="mono">${hex32(an.bounds.start)}–${hex32(an.bounds.end - 1)}</span>`],
        ['Erase', `${an.sectors.length} sector(s)`],
        ['Verify', $('optVerify').checked ? 'Yes' : '<span class="red">No</span>'],
      ])}</dl>${warns.length ? `<ul class="checks" style="margin-top:14px">${warns.map((w) => `<li class="warn">${esc(w.t)}</li>`).join('')}</ul>` : ''}
      <p class="muted" style="margin-top:14px">Don't unplug the board or close this page until it finishes.</p>`,
    });
    if (!ok) { log('Flash cancelled'); return; }

    const fam = dev.family ? FAMILIES[dev.family] : null;
    const blocks = alignBlocks(fw.segments, fam?.writeAlign || 32);
    const writeBytes = blocks.reduce((n, b) => n + b.data.length, 0);
    const verify = $('optVerify').checked;
    const eraseUnits = an.sectors.reduce((n, s) => n + s.size, 0) / 8; // erase weighted lighter than write
    const total = eraseUnits + writeBytes + (verify ? writeBytes : 0);
    const t0 = performance.now();

    progress.start('Erasing', total);
    log(`Erasing ${an.sectors.length} sector(s)…`);
    await dfu.erase(an.sectors, (i, n, s) => { progress.label(`Erasing ${i}/${n}`); progress.add(s.size / 8); });

    log(`Writing ${fmtSize(writeBytes)} in ${blocks.length} block(s)…`);
    progress.label('Writing');
    for (const b of blocks) await dfu.write(b.address, b.data, (n) => progress.add(n));

    if (verify) {
      log('Verifying…');
      progress.label('Verifying');
      for (const b of blocks) {
        const back = await dfu.read(b.address, b.data.length, (n) => progress.add(n));
        for (let i = 0; i < b.data.length; i++) {
          if (back[i] !== b.data[i]) throw new Error(`Verify failed at ${hex32(b.address + i)}: wrote 0x${b.data[i].toString(16)}, read 0x${back[i].toString(16)}`);
        }
      }
      logOk('Verify OK');
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    progress.finish(`Flashed in ${secs} s`);
    logOk(`Flash complete in ${secs} s`);

    if ($('optLeave').checked) {
      log('Leaving DFU and starting firmware…');
      await dfu.leave(dev.flashStart);
      await sleep(300);
      await dropDfu('gone');
    }
  });
}

async function flashApj() {
  return withBusy('Flash', async () => {
    const fw = state.fw;
    progress.start('Checking bootloader…');
    const info = await probeBootloader();
    if (!info) throw new Error('No ArduPilot bootloader on the connected port. Use Recover → Reboot to bootloader, then reconnect serial.');
    renderFileCard();
    const an = analyzeApj(fw);
    if (an.blocking) throw new Error(an.checks.filter((c) => c.l === 'err').map((c) => c.t).join(' '));
    progress.indeterminate(false); $('progressWrap').hidden = true;

    const ok = await confirmModal({
      title: 'Flash over ArduPilot bootloader?',
      okText: 'Flash',
      html: `<dl class="kv">${kvHtml([
        ['File', esc(fw.name)],
        ['Board ID', `${info.boardId}${info.boardId !== fw.apj.boardId ? ` <span class="red">≠ ${fw.apj.boardId}</span>` : ' ✓'}`],
        ['Size', fmtSize(fw.apj.image.length)],
        ['Bootloader', 'Kept (only the firmware area is erased)'],
      ])}</dl><p class="muted" style="margin-top:14px">Don't unplug the board or close this page until it finishes.</p>`,
    });
    if (!ok) { log('Flash cancelled'); return; }

    const bl = new ApBootloader(state.ser, log);
    const image = padImage(fw.apj.image);
    const t0 = performance.now();
    await bl.sync();
    progress.start('Erasing (can take ~20 s on H7)');
    log('Erasing firmware area…');
    await bl.erase();
    progress.start('Writing', image.length);
    log(`Writing ${fmtSize(image.length)}…`);
    await bl.program(image, (n) => progress.add(n));
    if ($('optApjVerify').checked) {
      if (info.blRev >= 3) {
        progress.label('Verifying CRC');
        const v = await bl.verifyCrc(image, info.flashSize);
        if (!v.ok) throw new Error(`CRC mismatch: board 0x${v.got.toString(16)}, expected 0x${v.expected.toString(16)}`);
        logOk(`CRC OK (0x${v.expected.toString(16)})`);
      } else logWarn(`Bootloader v${info.blRev} can't report a CRC; skipped verify`);
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    progress.finish(`Flashed in ${secs} s`);
    logOk(`Flash complete in ${secs} s`);
    if ($('optApjBoot').checked) {
      log('Sending boot command…');
      await bl.boot();
      await sleep(200);
      await dropSerial('gone');
    }
  });
}

// ================= CLONE =================
function buildCloneRegions() {
  const box = $('cloneRegions');
  const i = state.dfuInfo;
  if (!i) { box.innerHTML = '<p class="hint">Connect a board in DFU mode to see its flash regions.</p>'; refresh(); return; }
  const fam = i.family ? FAMILIES[i.family] : null;
  $('cloneName').value = defaultCloneName();
  if (!fam?.ardupilot) {
    box.innerHTML = `<div class="region"><input type="checkbox" checked disabled id="rgAll" style="display:none">
      <span class="rname">Entire flash</span><div class="rrange"><span class="mono">${hex32(i.flashStart)}–${hex32(i.flashEnd - 1)}</span> · ${fmtSize(i.flashSize)}</div></div>
      <p class="preset-note">No ArduPilot layout preset for this chip, so the whole flash is read.</p>`;
    refresh();
    return;
  }
  const ap = fam.ardupilot;
  box.innerHTML = `
    ${regionRow('rgBl', 'Bootloader', ap.bootloader, true)}
    ${regionRow('rgPar', 'Parameters', ap.params, true)}
    <label class="region check"><input type="checkbox" id="rgFw" checked>
      <span class="rname">Firmware &amp; everything else</span>
      <span class="rrange">All remaining flash</span></label>
    <p class="preset-note">Typical ArduPilot layout for ${esc(i.family)}. Check the addresses against your hwdef (FLASH_RESERVE_START_KB, STORAGE_FLASH_PAGE). <button class="linkbtn" id="rgReset">Reset to preset</button></p>`;
  $('rgReset').onclick = buildCloneRegions;
  refresh();
}
function regionRow(id, name, [a, b], checked) {
  return `<div class="region">
    <label class="check"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}><span class="rname">${name}</span></label>
    <span class="rsize" id="${id}Size">${fmtSize(b - a)}</span>
    <div class="rrange"><input class="input mono" id="${id}Start" value="${hex32(a)}" spellcheck="false"> – <input class="input mono" id="${id}End" value="${hex32(b)}" spellcheck="false"><span>(end exclusive)</span></div>
  </div>`;
}
function defaultCloneName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const fam = state.dfuInfo?.family || 'stm32';
  return `${fam}_clone_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.hex`;
}

// Returns [{start,end}] of flash to read, or throws on bad input.
function cloneRanges() {
  const i = state.dfuInfo;
  if (!$('rgBl')) return [{ start: i.flashStart, end: i.flashEnd }];
  const get = (id) => {
    const s = parseAddr($(id + 'Start').value), e = parseAddr($(id + 'End').value);
    if (s === null || e === null || e <= s) throw new Error(`Bad address range for ${id === 'rgBl' ? 'bootloader' : 'parameters'}`);
    if (s < i.flashStart || e > i.flashEnd) throw new Error(`${id === 'rgBl' ? 'Bootloader' : 'Parameter'} range is outside flash`);
    return { start: s, end: e };
  };
  const bl = get('rgBl'), par = get('rgPar');
  if (bl.start < par.end && par.start < bl.end) throw new Error('Bootloader and parameter ranges overlap');
  const want = [];
  if ($('rgBl').checked) want.push(bl);
  if ($('rgPar').checked) want.push(par);
  if ($('rgFw').checked) {
    // complement of bl ∪ par within flash
    const cuts = [bl, par].sort((x, y) => x.start - y.start);
    let cur = i.flashStart;
    for (const c of cuts) { if (c.start > cur) want.push({ start: cur, end: c.start }); cur = Math.max(cur, c.end); }
    if (cur < i.flashEnd) want.push({ start: cur, end: i.flashEnd });
  }
  if (!want.length) throw new Error('Tick at least one region to save');
  // merge adjacent ranges so reads are contiguous
  want.sort((x, y) => x.start - y.start);
  const out = [];
  for (const r of want) {
    const l = out[out.length - 1];
    if (l && r.start <= l.end) l.end = Math.max(l.end, r.end); else out.push({ ...r });
  }
  return out;
}

document.addEventListener('input', (e) => {
  const m = /^(rgBl|rgPar)(Start|End)$/.exec(e.target.id || '');
  if (!m) return;
  const s = parseAddr($(m[1] + 'Start').value), en = parseAddr($(m[1] + 'End').value);
  $(m[1] + 'Size').textContent = s !== null && en !== null && en > s ? fmtSize(en - s) : '—';
});

$('cloneBtn').onclick = () => withBusy('Clone', async () => {
  const ranges = cloneRanges();
  const total = ranges.reduce((n, r) => n + (r.end - r.start), 0);
  let name = $('cloneName').value.trim() || defaultCloneName();
  if (!/\.hex$/i.test(name)) name += '.hex';
  name = name.replace(/[^\p{L}\p{N} ._-]/gu, '_');
  log(`Reading ${fmtSize(total)} from ${state.dfuInfo.familyLabel}: ${ranges.map((r) => `${hex32(r.start)}–${hex32(r.end - 1)}`).join(', ')}`);
  progress.start('Reading flash', total);
  const t0 = performance.now();
  const segs = [];
  for (const r of ranges) {
    const data = await state.dfu.read(r.start, r.end - r.start, (n) => progress.add(n));
    segs.push({ address: r.start, data });
  }
  const segments = mergeChunks(segs);
  const allBlank = segments.every((s) => s.data.every((b) => b === 0xff));
  if (allBlank) logWarn('Everything read back as 0xFF — the selected area is blank.');
  const text = writeIntelHex(segments, { skipBlank: $('optSkipBlank').checked });
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  progress.finish(`Read ${fmtSize(total)} in ${secs} s`);
  logOk(`Read complete in ${secs} s — ${name}, ${fmtSize(text.length)} .hex`);
  await saveFile(name, text, 'application/octet-stream', { description: 'Intel HEX', ext: '.hex' });
});

async function saveFile(name, content, mime, picker = { description: 'Text', ext: '.txt' }) {
  const blob = new Blob([content], { type: mime });
  if (window.showSaveFilePicker && !/Android/i.test(navigator.userAgent)) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: picker.description, accept: { 'application/octet-stream': [picker.ext] } }] });
      const w = await h.createWritable();
      await w.write(blob); await w.close();
      logOk(`Saved ${h.name}`);
      return;
    } catch (e) {
      if (e.name === 'AbortError') { logWarn('Save cancelled — the data was read but not saved.'); return; }
      // fall through to download
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  logOk(`Downloaded ${name}`);
}

// ================= RECOVER =================
$('bootBtn').onclick = () => withBusy('Boot command', async () => {
  const bl = new ApBootloader(state.ser, log);
  try { await bl.sync(2); logOk('Bootloader answered'); } catch { logWarn('No sync reply — sending boot command anyway'); }
  log('Sending BOOT (0x30 0x20)…');
  await bl.boot();
  logOk('Boot command sent. The board should drop off USB and come back with its firmware port(s).');
  await sleep(300);
  await dropSerial('gone');
});

$('identifyBtn').onclick = () => withBusy('Identify', async () => {
  const info = await probeBootloader();
  if (!info) throw new Error('No ArduPilot bootloader replied on this port.');
  renderFileCard();
});

$('rebootBlBtn').onclick = () => withBusy('Reboot to bootloader', async () => {
  log('Sending MAVLink reboot-to-bootloader…');
  for (const p of rebootToBootloaderPackets()) { await state.ser.write(p); await sleep(50); }
  logOk('Reboot request sent. Click Connect serial again and pick the bootloader port as soon as it appears.');
  await sleep(300);
  await dropSerial('gone');
});

$('leaveDfuBtn').onclick = () => withBusy('Leave DFU', async () => {
  const ok = await confirmModal({ title: 'Leave DFU?', okText: 'Run firmware', html: `<p>The board will start whatever is at ${hex32(state.dfuInfo.flashStart)}. If flash is empty it will just come back in DFU after a power cycle.</p>` });
  if (!ok) return;
  await state.dfu.leave(state.dfuInfo.flashStart);
  logOk('Left DFU');
  await sleep(300);
  await dropDfu('gone');
});

// ================= log buttons =================
$('logClear').onclick = () => { logEl.innerHTML = ''; logLines.length = 0; };
$('logCopy').onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join('\n')); logOk('Log copied'); } catch { logWarn('Clipboard not available'); }
};
$('logSave').onclick = () => {
  const d = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  saveFile(`stm32buddy-log-${d}.txt`, logLines.join('\n') + '\n', 'text/plain');
};

// ================= tabs =================
document.querySelectorAll('.tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach((x) => { x.classList.toggle('active', x === t); x.setAttribute('aria-selected', x === t); });
    for (const id of ['flash', 'clone', 'recover']) $('tab-' + id).hidden = t.dataset.tab !== id;
  };
});

// ================= PWA =================
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('installBtn').hidden = false; });
$('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('installBtn').hidden = true; };
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW registration failed', e));
}

// ================= start =================
$('appVersion').textContent = 'v' + APP_VERSION;
checkCompat();
renderDfuInfo(); renderSerInfo(); buildCloneRegions();
refresh();
loadLibrary();

// Reconnect to an already-permitted DFU device without a prompt (e.g. after a reload)
DfuseDevice.isSupported() && DfuseDevice.findPaired().then(async (list) => {
  if (list.length === 1 && !state.dfu) {
    try { await connectDfu(list[0]); refresh(); } catch (e) { log(`Auto-connect skipped: ${e.message}`); }
  }
}).catch(() => {});
navigator.usb?.addEventListener('connect', async (e) => {
  if (state.dfu || state.busy) return;
  if (e.device.vendorId === 0x0483 && e.device.productId === 0xdf11) {
    log('DFU device plugged in');
    try { await connectDfu(e.device); refresh(); } catch (err) { log(`Auto-connect skipped: ${err.message}`); }
  }
});

export { DfuError };
