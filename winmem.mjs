// What Windows itself thinks the machine's memory is, and which processes it
// has started.
//
// nt!MmPhysicalMemoryBlock points at the descriptor Windows builds from the
// firmware's memory map: a run count, a page count and a list of runs. Summing
// the runs gives the RAM Windows will report, which is not always the number the
// engine was given (firmware and reserved ranges take their share).
//
// nt!PsInitialSystemProcess is the System EPROCESS; walking
// EPROCESS.ActiveProcessLinks and reading KPROCESS.ImageFileName lists every
// process, which shows whether Windows is in setup, at OOBE, or at a desktop.
//
// Offsets come from the matching ntkrnlmp.pdb (wasm/ktypes.mjs prints struct
// fields; the RVAs below are the symbols' addresses in that build).
const RVA_MmPhysicalMemoryBlock = 0xfc6bc8;
const RVA_PsInitialSystemProcess = 0xfc6af0;
const PROC = { UniqueProcessId: 0x1d0, ActiveProcessLinks: 0x1d8, ImageFileName: 0x338 };
const KVA = 0xffff800000000000n;

function makeReader(emulator) {
  const read = async (pa, len) => {
    try {
      const b = await emulator.read_memory(pa, len);
      return b ? Uint8Array.from(b) : new Uint8Array(0);
    } catch (_) {
      return new Uint8Array(0);
    }
  };
  const rd = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const qw = (b, o) => (BigInt(rd(b, o + 4)) << 32n) | BigInt(rd(b, o));
  const cr3 = () => {
    try { return (emulator.v86.cpu.cr[3] >>> 0) & 0xfffff000; } catch (_) { return 0; }
  };

  async function pte(pa) {
    const b = await read(pa, 8);
    if (b.length < 8) return null;
    const lo = rd(b, 0), hi = rd(b, 4);
    if (!(lo & 1)) return null;
    return { lo, hi, base: (BigInt(hi & 0xfffff) << 32n) | BigInt(lo & 0xfffff000) };
  }

  async function walk(va) {
    const v = typeof va === 'bigint' ? va : BigInt(va);
    const e4 = await pte(cr3() + Number((v >> 39n) & 0x1ffn) * 8);
    if (!e4) return null;
    const e3 = await pte(Number(e4.base) + Number((v >> 30n) & 0x1ffn) * 8);
    if (!e3) return null;
    if (e3.lo & 0x80) {
      const frame = ((BigInt(e3.hi & 0xfffff) << 32n) | BigInt(e3.lo & 0xfffff000)) & 0x000fffffc0000000n;
      return Number(frame | (v & 0x3fffffffn));
    }
    const e2 = await pte(Number(e3.base) + Number((v >> 21n) & 0x1ffn) * 8);
    if (!e2) return null;
    if (e2.lo & 0x80) {
      const frame = ((BigInt(e2.hi & 0xfffff) << 32n) | BigInt(e2.lo & 0xfffff000)) & 0x000fffffffe00000n;
      return Number(frame | (v & 0x1fffffn));
    }
    const e1 = await pte(Number(e2.base) + Number((v >> 12n) & 0x1ffn) * 8);
    if (!e1) return null;
    const frame = ((BigInt(e1.hi & 0xfffff) << 32n) | BigInt(e1.lo & 0xfffff000)) & 0x000ffffffffff000n;
    return Number(frame | (v & 0xfffn));
  }

  // Each 4 KB page translates on its own.
  async function vread(va, len) {
    const out = new Uint8Array(len);
    let got = 0;
    while (got < len) {
      const cur = BigInt(va) + BigInt(got);
      const off = Number(cur & 0xfffn);
      const n = Math.min(0x1000 - off, len - got);
      const pa = await walk(cur);
      if (pa === null) return null;
      const b = await read(pa, n);
      if (b.length < n) return null;
      out.set(b, got);
      got += n;
    }
    return out;
  }

  return { read, rd, qw, vread };
}

export async function physicalMemory(emulator, ntPhys) {
  const { read, rd, qw, vread } = makeReader(emulator);
  const ptr = await read(ntPhys + RVA_MmPhysicalMemoryBlock, 8);
  if (ptr.length < 8) return null;
  const desc = qw(ptr, 0);
  if (desc < KVA) return null;
  const head = await vread(desc, 16);
  if (!head) return null;
  const runs = rd(head, 0);
  if (runs < 1 || runs > 64) return null;
  const list = [];
  let pages = 0n;
  for (let i = 0; i < runs; i++) {
    const b = await vread(desc + 16n + BigInt(i * 16), 16);
    if (!b) break;
    const base = qw(b, 0), count = qw(b, 8);
    pages += count;
    list.push({ base, count });
  }
  if (pages === 0n) return null;
  return { runs, pages, mib: Number((pages * 4096n) / 1048576n), list };
}

export async function processList(emulator, ntPhys) {
  const { read, qw, vread } = makeReader(emulator);
  const p = await read(ntPhys + RVA_PsInitialSystemProcess, 8);
  if (p.length < 8) return null;
  const systemEproc = qw(p, 0);
  if (systemEproc < KVA) return null;
  const head = systemEproc + BigInt(PROC.ActiveProcessLinks);
  const procs = [];
  // Kernel addresses are not mapped while a user process runs with KVA shadow
  // (or the CPU is caught mid-switch), so try a few times before giving up.
  let started = false;
  for (let attempt = 0; attempt < 12 && !started; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 250));
    started = !!(await vread(head, 8));
  }
  if (!started) return procs;
  let cur = head;
  for (let i = 0; i < 400; i++) {
    const link = await vread(cur, 8);
    if (!link) break;
    const next = qw(link, 0);
    if (next <= KVA) break;
    const eproc = cur - BigInt(PROC.ActiveProcessLinks);
    const body = await vread(eproc, PROC.ImageFileName + 16);
    if (!body) break;
    const pid = qw(body, PROC.UniqueProcessId);
    const raw = body.subarray(PROC.ImageFileName, PROC.ImageFileName + 15);
    let name = Buffer.from(raw).toString('latin1').replace(/\0.*$/, '');
    if (!/^[\x20-\x7e]+$/.test(name)) name = '(bad name)';
    procs.push({ pid: pid & 0xffffffffn, name });
    if (next === head) break;
    cur = next;
  }
  return procs;
}
