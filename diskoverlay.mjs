// Keep the guest's disk changes in a file, so a setup run survives a restart.
//
// The engine reads win11.vhd as a dynamic VHD and keeps every write in memory.
// It cannot write those changes back into a dynamic VHD: the VHD block table
// would have to grow, and the engine has no VHD writer. A raw copy is also out
// of reach (64 GiB needed, 32 GiB free). So the writes are saved in a file of
// their own and put back at the start of the next boot.
//
// Every disk backend can describe its state with get_state() and take it back
// with set_state(). The shape differs per backend (a VHD container gives
// [tag, version, identity, blocks, chunks], an image in memory gives
// [0, Uint8Array]), so the state is saved as a generic tree:
//   0 = JSON value (null, number, string)   1 = Uint8Array
//   2 = Float64Array                        3 = Array of nodes
import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'node:fs';

const MAGIC = 'W11OVL1\n';

function putU32(buf, v) { buf.writeUInt32LE(v >>> 0); }

function encodeNode(value) {
  if (value instanceof Uint8Array) {
    const head = Buffer.alloc(5);
    head[0] = 1;
    putU32(head.subarray(1), value.length);
    return Buffer.concat([head, Buffer.from(value.buffer, value.byteOffset, value.length)]);
  }
  if (value instanceof Float64Array) {
    const head = Buffer.alloc(5);
    head[0] = 2;
    putU32(head.subarray(1), value.length);
    const data = Buffer.alloc(value.length * 8);
    for (let i = 0; i < value.length; i++) data.writeDoubleLE(value[i], i * 8);
    return Buffer.concat([head, data]);
  }
  if (Array.isArray(value)) {
    const kids = value.map(encodeNode);
    const head = Buffer.alloc(5);
    head[0] = 3;
    putU32(head.subarray(1), kids.length);
    return Buffer.concat([head, ...kids]);
  }
  const text = Buffer.from(JSON.stringify(value === undefined ? null : value), 'utf8');
  const head = Buffer.alloc(5);
  head[0] = 0;
  putU32(head.subarray(1), text.length);
  return Buffer.concat([head, text]);
}

function decodeNode(buf, off) {
  const tag = buf[off];
  const len = buf.readUInt32LE(off + 1);
  let p = off + 5;
  if (tag === 0) return { value: JSON.parse(buf.toString('utf8', p, p + len)), next: p + len };
  if (tag === 1) return { value: new Uint8Array(buf.subarray(p, p + len)), next: p + len };
  if (tag === 2) {
    const out = new Float64Array(len);
    for (let i = 0; i < len; i++) { out[i] = buf.readDoubleLE(p); p += 8; }
    return { value: out, next: p };
  }
  if (tag === 3) {
    const out = [];
    for (let i = 0; i < len; i++) { const r = decodeNode(buf, p); out.push(r.value); p = r.next; }
    return { value: out, next: p };
  }
  throw new Error(`overlay: unknown node tag ${tag}`);
}

// The disk objects load asynchronously; wait until one reports its size.
export async function waitForDisks(emulator, timeoutMs = 60000) {
  const t0 = Date.now();
  for (;;) {
    let list = [];
    try { list = emulator.disk_buffers ? emulator.disk_buffers() : []; } catch { list = []; }
    const ready = list.filter(([, b]) => b && b.byteLength > 0 && typeof b.get_state === 'function');
    if (ready.length) return ready;
    if (Date.now() - t0 > timeoutMs) return ready;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function usableDisks(emulator) {
  const list = emulator && emulator.disk_buffers ? emulator.disk_buffers() : [];
  return list.filter(([, b]) => b && typeof b.get_state === 'function' && b.byteLength > 0);
}

export function saveOverlay(emulator, path, log = () => {}) {
  const disks = usableDisks(emulator);
  if (!disks.length) { log('overlay: no disk to save'); return 0; }
  const parts = [];
  let changed = 0, bytes = 0;
  for (const [name, buffer] of disks) {
    const state = buffer.get_state();
    const node = encodeNode(state);
    const nameBuf = Buffer.from(String(name), 'utf8');
    const head = Buffer.alloc(2);
    head.writeUInt16LE(nameBuf.length, 0);
    parts.push(head, nameBuf, node);
    bytes += node.length;
    // Count the saved 256-byte blocks, for the log line only.
    const count = countBlocks(state);
    changed += count;
    log(`overlay: ${name} -> ${count} blocks (${(node.length / 1048576).toFixed(1)} MiB)`);
  }
  const header = Buffer.alloc(MAGIC.length + 4);
  header.write(MAGIC, 0, 'latin1');
  header.writeUInt32LE(disks.length, MAGIC.length);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, Buffer.concat([header, ...parts]));
  renameSync(tmp, path); // a half-written file never replaces a good one
  log(`overlay: saved ${changed} blocks, ${(statSync(path).size / 1048576).toFixed(1)} MiB in ${path}`);
  return changed;
}

function countBlocks(state) {
  // VHD container: [tag, version, identity, blocks, chunks]. Image: [0, data].
  if (state[0] === 'v86-disk-image') return state[3] instanceof Float64Array ? state[3].length : 0;
  return 0;
}

export function overlayInfo(path) {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  if (buf.length < MAGIC.length || buf.toString('latin1', 0, MAGIC.length) !== MAGIC) {
    throw new Error(`${path} is not an overlay file`);
  }
  const disks = buf.readUInt32LE(MAGIC.length);
  let off = MAGIC.length + 4;
  const out = [];
  for (let d = 0; d < disks; d++) {
    const nameLen = buf.readUInt16LE(off); off += 2;
    const name = buf.toString('utf8', off, off + nameLen); off += nameLen;
    const r = decodeNode(buf, off);
    off = r.next;
    out.push({ name, state: r.value });
  }
  return out;
}

// Put saved writes back into the disks. Returns the block count.
export function loadOverlay(emulator, path, log = () => {}) {
  const saved = overlayInfo(path);
  if (!saved) { log('overlay: none yet'); return 0; }
  const list = usableDisks(emulator);
  let total = 0;
  for (const entry of saved) {
    const found = list.find(([name, b]) => String(name) === entry.name && typeof b.set_state === 'function');
    if (!found) { log(`overlay: no disk "${entry.name}" in this machine, skipped`); continue; }
    found[1].set_state(entry.state);
    const n = countBlocks(entry.state);
    total += n;
    log(`overlay: ${entry.name} <- ${n} blocks`);
  }
  return total;
}
