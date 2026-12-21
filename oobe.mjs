#!/usr/bin/env node
// Boots the installed Windows 11 disk and lets you answer its OOBE pages from
// outside: the guest is never changed, keys are sent to the emulated keyboard
// and screens are read from the VGA linear framebuffer.
//
//   SHOT_DIR=/tmp/w11/oobe SECS=3600 node wasm/oobe.mjs
//
// While it runs, append lines to %TEMP%\w11\keys.txt (one action per line):
//   type vmuser          - type the text
//   press Enter          - press one key
//   press Tab,press Tab  - several actions on one line, comma separated
//   mouse 120 -40        - move the PS/2 mouse by a relative step
//   click 400 300        - move to the top-left, then move and click
//   down / up            - press or release the left button
// The file is read by byte offset, so old lines run once and never again.
//
// Keys: Enter, Tab, Space, Escape, Backspace, Delete, Up, Down, Left, Right,
// F10, shiftf10, win. Text is typed through the engine's own keyboard_send_text,
// so any ASCII character works.
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { startHypervisorClock } from './hvclock.mjs';
import { waitForDisks, saveOverlay, loadOverlay } from './diskoverlay.mjs';
import { physicalMemory, processList } from './winmem.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const build = resolve(here, 'v64/build');
const disk = process.argv[2] ? resolve(process.argv[2]) : resolve(here, '../vbox/offline/win11.vhd');
const secs = Number(process.env.SECS || 3600);
const shotDir = process.env.SHOT_DIR ? resolve(process.env.SHOT_DIR) : join(tmpdir(), 'w11', 'oobe');
const shotEvery = Number(process.env.SHOT_EVERY || 120);
// The key file goes in the system temp folder, where Node and the shell agree on
// one path. A literal "/tmp/..." does not: Node reads it as C:\tmp\... on Windows.
const keyFile = process.env.KEYS ? resolve(process.env.KEYS) : join(tmpdir(), 'w11', 'keys.txt');
const W = Number(process.env.LFB_W || 1280), H = Number(process.env.LFB_H || 800);
// Second disk, for the pagefile. Off by default: it slowed the boot and the
// pagefile does not help speed. Set PAGEFILE_DISK=<path> to attach one.
const pagefileArg = process.env.PAGEFILE_DISK;
const pagefileDisk = pagefileArg && pagefileArg !== 'none' && pagefileArg !== '0'
  ? resolve(pagefileArg) : null;

// ---- PNG writer (same bytes as boot-win11.mjs) ------------------------------
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function writePng(path, width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  writeFileSync(path, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

// ---- key codes: make/break pairs on the PS/2 keyboard ----------------------
const KEYS = {
  enter: [0x1c, 0x9c], tab: [0x0f, 0x8f], space: [0x39, 0xb9], escape: [0x01, 0x81],
  backspace: [0x0e, 0x8e], delete: [0x53, 0xd3], f10: [0x44, 0xc4],
  // Shift+F10 opens a command prompt during Windows setup.
  shiftf10: [0x2a, 0x44, 0xc4, 0xaa],
  win: [0xe0, 0x5b, 0xe0, 0xdb],
  winr: [0xe0, 0x5b, 0x13, 0x93, 0xe0, 0xdb],
  winu: [0xe0, 0x5b, 0x16, 0x96, 0xe0, 0xdb],
  shift: [0x2a, 0xaa], ctrl: [0x1d, 0x9d], alt: [0x38, 0xb8],
  shiftdown: [0x2a], shiftup: [0xaa],
  ctrlaltdel: [0x1d, 0x38, 0x53, 0xd3, 0xb8, 0x9d],
  ctrlshiftf3: [0x1d, 0x2a, 0x3d, 0xbd, 0xaa, 0x9d],
  up: [0xe0, 0x48, 0xe0, 0xc8], down: [0xe0, 0x50, 0xe0, 0xd0],
  left: [0xe0, 0x4b, 0xe0, 0xcb], right: [0xe0, 0x4d, 0xe0, 0xcd],
};

// v64 keeps at most ~2 GiB in the wasm heap: memory_size above that is clamped
// (with a warning). Extra RAM goes at 4 GiB and up as extended memory, the same
// way boot.js and selftest.mjs give the machine more than 2 GiB.
const memMB = Number(process.env.MEM_MB || 2048);
const wasmMemMB = Math.min(memMB, 2048);
const extMemMB = memMB - wasmMemMB;

const { V86 } = await import(pathToFileURL(resolve(build, 'libv86.mjs')).href);
const emulator = new V86({
  wasm_path: resolve(build, 'v86.wasm'),
  memory_size: wasmMemMB * 1024 * 1024,
  ...(extMemMB > 0 ? { extended_memory_size: extMemMB * 1024 * 1024 } : {}),
  vram_size: 8 * 1024 * 1024,
  graphics_adapter: 'bochs_vga',
  machine_type: 'q35',
  cpu_type: 'x86_64',
  cpu_features: 'x86-64-v2',
  acpi: true,
  hpet: true,
  autostart: false,
  tpm: {
    version: '2.0',
    plugin_path: pathToFileURL(resolve(build, 'v86-tpm.js')).href,
    wasm_path: resolve(build, 'libtpms.wasm'),
  },
  firmware: {
    type: 'uefi',
    code: { url: resolve(here, 'v64/bios/ovmf-code.fd') },
    vars: { url: resolve(here, 'v64/bios/ovmf-vars.fd') },
  },
  hda: { url: disk, async: true, fixed_chunk_size: 65536, format: 'auto' },
  ...(pagefileDisk && existsSync(pagefileDisk)
    ? { hdb: { url: pagefileDisk, async: true, fixed_chunk_size: 65536, format: 'auto' } }
    : {}),
});

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const clock = startHypervisorClock(emulator, {
  log,
  // With extended memory Windows loads ntoskrnl above 4 GiB.
  hints: [0x7c6ca000, ...(extMemMB > 0 ? [0x100400000] : [])],
  // Below 4 GiB the engine places up to ~2 GiB in the wasm heap; extra RAM
  // (extended memory) starts at 4 GiB.
  scanRanges: [
    [0, wasmMemMB * 1024 * 1024 - 0x20000],
    ...(extMemMB > 0 ? [[0x100000000, 0x100000000 + extMemMB * 1024 * 1024]] : []),
  ],
});
log(`disk ${disk}`);
log(`guest memory ${memMB} MiB (${wasmMemMB} wasm + ${extMemMB} extended)`);
log(`pagefile disk ${pagefileDisk && existsSync(pagefileDisk) ? pagefileDisk : 'not attached'}`);

// The engine keeps the guest's disk writes in memory. Save them in a file and
// put them back at the start of the next run, so setup survives a restart.
const overlayPath = process.env.OVERLAY === '' ? null
  : resolve(process.env.OVERLAY || join(tmpdir(), 'w11', 'win11-disk.overlay'));
const saveEvery = Number(process.env.SAVE_EVERY || 300);

await waitForDisks(emulator);
if (overlayPath && existsSync(overlayPath)) {
  try {
    loadOverlay(emulator, overlayPath, log);
  } catch (err) {
    log(`overlay: NOT loaded (${err && err.message}); starting from the plain image`);
  }
} else {
  log('overlay: none yet, starting from the plain image');
}
log(`overlay file: ${overlayPath || 'off'}, save every ${saveEvery} s`);
await emulator.run();

// Report the RAM Windows itself sees, once its kernel is up. The engine's
// memory_size is what the machine is given; this is what the guest makes of it.
let memReported = false;
const memTimer = setInterval(async () => {
  if (memReported || !clock.image) return;
  try {
    const mem = await physicalMemory(emulator, clock.image.phys);
    if (!mem) return;
    memReported = true;
    log(`Windows sees ${mem.mib} MiB in ${mem.runs} run(s): ` +
      mem.list.map((r) => `0x${r.base.toString(16)}+${(Number(r.count) / 256).toFixed(0)} MiB`).join(', '));
    clearInterval(memTimer);
  } catch (err) {
    log('memory report failed', err && err.message);
  }
}, 5000);

// PROBE=1 logs the guest's process list every PROBE_EVERY seconds, to see
// which stage Windows is in (setup, OOBE, desktop).
if (process.env.PROBE === '1') {
  setInterval(async () => {
    if (!clock.image) return;
    try {
      const procs = await processList(emulator, clock.image.phys);
      if (procs) log(`processes (${procs.length}): ` + procs.map((p) => `${p.pid}:${p.name}`).join(', '));
      const ps2 = emulator.v86?.cpu?.devices?.ps2;
      if (ps2) log(`ps2: enable_keyboard_stream=${ps2.enable_keyboard_stream} kbd_buffer=${ps2.kbd_buffer?.length} cmd_reg=0x${(ps2.command_register >>> 0).toString(16)} mouse_use=${ps2.use_mouse} mouse_stream=${ps2.enable_mouse_stream} mouse_buf=${ps2.mouse_buffer?.length}`);
    } catch (err) {
      log('process probe failed', err && err.message);
    }
  }, Number(process.env.PROBE_EVERY || 60) * 1000);
}

mkdirSync(shotDir, { recursive: true });
let shotN = 0;
async function shot() {
  try {
    const b = await emulator.read_memory(0x80000000, W * H * 4);
    if (!b || b.length < W * H * 4) { log('no framebuffer'); return; }
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      rgba[i * 4] = b[i * 4 + 2];
      rgba[i * 4 + 1] = b[i * 4 + 1];
      rgba[i * 4 + 2] = b[i * 4];
      rgba[i * 4 + 3] = 255;
    }
    const path = resolve(shotDir, `shot-${String(++shotN).padStart(3, '0')}.png`);
    writePng(path, W, H, rgba);
    log(`screen -> ${path}`);
  } catch (err) {
    log('screenshot failed', err && err.message);
  }
}

// ---- key input: read new lines from the key file ---------------------------
let keyOffset = 0;
async function press(name) {
  const code = KEYS[name.toLowerCase()];
  if (!code) { log(`unknown key "${name}"`); return; }
  await emulator.keyboard_send_scancodes(code);
  const ps2 = emulator.v86?.cpu?.devices?.ps2;
  if (ps2) {
    log(`key ${name}: ps2 stream=${ps2.enable_keyboard_stream} buffer=${ps2.kbd_buffer?.length}`);
    setTimeout(() => log(`key ${name} +2s: buffer=${ps2.kbd_buffer?.length}`), 2000);
  }
  await new Promise((r) => setTimeout(r, 120));
}
// ---- PS/2 mouse: relative moves and clicks ---------------------------------
// A PS/2 packet carries one signed byte per axis (-256..255), so a move is sent
// in small steps with a short pause between them.
async function mouseMove(dx, dy) {
  const ps2 = emulator.v86?.cpu?.devices?.ps2;
  if (!ps2) { log('mouse: no ps2 device'); return; }
  let x = Math.round(dx), y = Math.round(dy);
  while (x !== 0 || y !== 0) {
    const sx = Math.max(-60, Math.min(60, x));
    const sy = Math.max(-60, Math.min(60, y));
    ps2.mouse_send_delta(sx, sy);
    x -= sx; y -= sy;
    await new Promise((r) => setTimeout(r, 30));
  }
}
async function mouseButton(down) {
  const ps2 = emulator.v86?.cpu?.devices?.ps2;
  if (!ps2) return;
  ps2.mouse_send_click(down ? 1 : 0, 0, 0);
  await new Promise((r) => setTimeout(r, 250));
}
async function runLine(line) {
  for (const part of line.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part.startsWith('mouse ')) {
      const [dx, dy] = part.slice(6).trim().split(/\s+/).map(Number);
      log(`mouse ${dx} ${dy}`);
      await mouseMove(dx, dy);
    } else if (part.startsWith('click ')) {
      const [x, y] = part.slice(6).trim().split(/\s+/).map(Number);
      log(`click ${x} ${y}`);
      await mouseMove(-4000, -4000);
      await new Promise((r) => setTimeout(r, 300));
      await mouseMove(x, y);
      await new Promise((r) => setTimeout(r, 300));
      await mouseButton(true);
      await mouseButton(false);
    } else if (part === 'down') {
      await mouseButton(true);
    } else if (part === 'up') {
      await mouseButton(false);
    } else if (part.startsWith('type ')) {
      const text = part.slice(5);
      log(`type ${JSON.stringify(text)}`);
      await emulator.keyboard_send_text(text, Number(process.env.KEY_MS || 60));
    } else if (part.startsWith('press ')) {
      const name = part.slice(6);
      log(`press ${name}`);
      await press(name);
    } else if (part === 'shot') {
      await shot();
    } else if (part.startsWith('wait ')) {
      const ms = Math.min(120000, Number(part.slice(5)) || 0);
      await new Promise((r) => setTimeout(r, ms));
    } else {
      log(`ignored: ${part}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}
let busy = false;
async function pollKeys() {
  if (busy || !existsSync(keyFile)) return;
  const buf = readFileSync(keyFile);
  if (buf.length <= keyOffset) return;
  const fresh = buf.subarray(keyOffset).toString('utf8');
  const lastNl = fresh.lastIndexOf('\n');
  if (lastNl < 0) return;
  keyOffset += Buffer.byteLength(fresh.slice(0, lastNl + 1), 'utf8');
  const lines = fresh.slice(0, lastNl).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return;
  busy = true;
  try {
    for (const line of lines) await runLine(line);
    if (process.env.SHOT_KEYS) await shot();
  } finally {
    busy = false;
  }
}

setInterval(() => { pollKeys().catch((e) => log('keys failed', e && e.message)); }, 1000);
setInterval(() => { shot().catch(() => {}); }, shotEvery * 1000);

let saving = false;
function saveNow(why) {
  if (!overlayPath || saving) return;
  saving = true;
  try {
    const n = saveOverlay(emulator, overlayPath, log);
    log(`overlay: ${n} blocks saved (${why})`);
  } catch (err) {
    log(`overlay: save failed (${why}): ${err && err.message}`);
  } finally {
    saving = false;
  }
}
if (overlayPath) {
  setInterval(() => saveNow('timer'), saveEvery * 1000);
  const bye = () => {
    saveNow('shutdown');
    clock.stop();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

setTimeout(() => {
  saveNow('end of run');
  clock.stop();
  log(`done after ${secs} s, clock interrupts sent ${clock.ticks}`);
  process.exit(0);
}, secs * 1000);
