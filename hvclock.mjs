// Hypervisor clock for a Windows 11 guest under v86.
//
// This image's HAL picks its clock timer as a "virtual processor performance
// timer" (VPPT): it arms the timer, waits for interrupt vector 0xD1 and bug
// checks with 0x5C/0x110/0x19 when nothing ever sends it. A real hypervisor
// answers that timer, so this module plays the hypervisor's part:
//
//   1. find ntoskrnl in physical RAM (PE header + a prologue check),
//   2. read HalpClockTimer, a pointer to the timer object,
//   3. follow the guest's page tables (CR3) to the object,
//   4. while it is armed and its interrupt flag (+0x40) is still 0, raise
//      vector 0xD1 as a message-signalled interrupt (cpu.apic_msi).
//
// One tick gets the HAL past `HalpTimerInitializeClock`, but it is not enough:
// the HAL then arms the HPET for the clock interrupt, and in this engine the
// HPET never raises one, so guest time stops and the boot freezes on the
// Windows logo. A hypervisor keeps ticking, so this module does too: after the
// first, gated interrupt it sends one every 15.6 ms (the HAL's own 64 Hz clock
// deadline) for as long as the guest runs.
//
//   const clock = startHypervisorClock(emulator, { log });
//   clock.stop();
//
// Guest memory is read with emulator.read_memory: with a CPU worker that is the
// only live view from this thread (cpu.mem8 can be a stale copy), and it is also
// correct when the CPU runs here. Small reads are cheap, so the search checks a
// likely load address first and only then walks RAM in small slices.
export const NT_RVA = {
  HalpClockTimer: 0xfc3730,
  HalpRegisteredTimers: 0xfc3760,
  HalpTimerClockArm: 0x432660,
  KiBugCheckData: 0xf46be0,
};

// Where this disk's ntoskrnl usually lands. Only a hint: a candidate must pass
// the PE and prologue checks below.
const DEFAULT_HINT = 0x7c6ca000;

const BIG = (x) => BigInt(x);

export function startHypervisorClock(emulator, opts = {}) {
  const log = opts.log || (() => {});
  const vector = opts.vector ?? 0xd1;
  const msiAddr = opts.msiAddr ?? 0xfee00000;
  const maxTicks = opts.maxTicks ?? 200000;
  // The HAL's first clock deadline is 15.625 ms (64 Hz); keep that pace.
  const pumpPeriod = opts.pumpPeriod ?? 15.625;
  const hint = opts.hint === null ? null : (opts.hint ?? DEFAULT_HINT);
  // Addresses checked directly before the RAM walk. With 2 GiB the kernel
  // lands at DEFAULT_HINT; with extended memory (3-4 GiB) it lands above
  // 4 GiB at 0x100400000, so a boot does not wait for a whole RAM scan.
  const hintList = opts.hints && opts.hints.length
    ? opts.hints.map(Number)
    : (hint === null ? [] : [hint]);
  // Scan slices. RAM may have a hole (below 4 GiB plus extended memory at
  // 4 GiB and up), so the search takes a list of [start, end) ranges.
  const chunkSize = opts.chunk ?? 4 * 1024 * 1024;
  const scanRanges = (opts.scanRanges && opts.scanRanges.length
    ? opts.scanRanges : [[0, 0x7ffe0000]]).map(([a, b]) => [Number(a), Number(b)]);

  // ---- guest memory -------------------------------------------------------
  const rpcRead = typeof emulator.read_memory === 'function'
    ? (addr, len) => Promise.resolve(emulator.read_memory(addr, len))
    : null;

  function directMem() {
    try {
      const m = emulator.v86?.cpu?.mem8;
      return m && m.length ? m : null;
    } catch (_) {
      return null;
    }
  }

  const withTimeout = (p, ms) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error('read timeout')), ms)),
  ]);

  let memLen = 0;
  // 'rpc' once read_memory answers with data, 'direct' after it stops
  // answering for a long time. Until then every read tries read_memory first:
  // it is empty during the first moments of a boot, so the answer is not
  // trusted until it carries something.
  let memMode = null;
  let rpcFailures = 0;
  let modeLogged = false;
  const startAt = Date.now();

  async function read(pa, len) {
    if (memMode !== 'direct' && rpcRead) {
      for (const size of [len, Math.min(len, 64 * 1024), 4096]) {
        try {
          const b = await withTimeout(rpcRead(pa, size), 1500);
          if (b && b.length) {
            rpcFailures = 0;
            if (memMode !== 'rpc') {
              memMode = 'rpc';
              if (!modeLogged) { modeLogged = true; log('guest memory: read_memory'); }
            }
            return b;
          }
        } catch (_) { /* try a smaller read */ }
      }
      // read_memory stays empty for the first seconds of a boot, so a fallback
      // needs many failures over real time, not just many failures.
      if (++rpcFailures > 50 && Date.now() - startAt > 20000) {
        memMode = 'direct';
        if (!modeLogged) { modeLogged = true; log('guest memory: cpu.mem8'); }
      }
    }
    const m = directMem();
    if (!m) return new Uint8Array(0);
    return m.subarray(pa, Math.min(m.length, pa + len));
  }

  const rd = (b, off) => (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
  const rd16 = (b, off) => b[off] | (b[off + 1] << 8);

  async function read32(pa) {
    const b = await read(pa, 4);
    return b.length === 4 ? rd(b, 0) : 0;
  }
  async function readQword(pa) {
    const b = await read(pa, 8);
    if (b.length < 8) return null;
    const lo = rd(b, 0), hi = rd(b, 4);
    return { lo, hi, big: (BIG(hi) << 32n) | BIG(lo) };
  }

  // ---- page walk: virtual address -> physical address ---------------------
  async function entry(pa) {
    const b = await read(pa, 8);
    if (b.length < 8) return null;
    const lo = rd(b, 0), hi = rd(b, 4);
    if (!(lo & 1)) return null;
    return { lo, hi, base: (BIG(hi & 0xfffff) << 32n) | BIG(lo & 0xfffff000) };
  }

  async function walk(cr3, va) {
    const v = typeof va === 'bigint' ? va : BIG(va);
    const e4 = await entry(cr3 + Number((v >> 39n) & 0x1ffn) * 8);
    if (!e4) return null;
    const e3 = await entry(Number(e4.base) + Number((v >> 30n) & 0x1ffn) * 8);
    if (!e3) return null;
    if (e3.lo & 0x80) {
      const frame = ((BIG(e3.hi & 0xfffff) << 32n) | BIG(e3.lo & 0xfffff000)) & 0x000fffffc0000000n;
      return Number(frame | (v & 0x3fffffffn));
    }
    const e2 = await entry(Number(e3.base) + Number((v >> 21n) & 0x1ffn) * 8);
    if (!e2) return null;
    if (e2.lo & 0x80) {
      const frame = ((BIG(e2.hi & 0xfffff) << 32n) | BIG(e2.lo & 0xfffff000)) & 0x000fffffffe00000n;
      return Number(frame | (v & 0x1fffffn));
    }
    const e1 = await entry(Number(e2.base) + Number((v >> 12n) & 0x1ffn) * 8);
    if (!e1) return null;
    const frame = ((BIG(e1.hi & 0xfffff) << 32n) | BIG(e1.lo & 0xfffff000)) & 0x000ffffffffff000n;
    return Number(frame | (v & 0xfffn));
  }

  // ---- kernel image -------------------------------------------------------
  // A PE32+ image header with a plausible size, at `off` inside `b`.
  function headerOk(b, off) {
    if (off + 0x200 > b.length) return null;
    if (b[off] !== 0x4d || b[off + 1] !== 0x5a) return null;
    if (b[off + 2] !== 0x90 || b[off + 3] !== 0x00 || b[off + 4] !== 0x03) return null;
    const lfanew = rd(b, off + 0x3c);
    if (lfanew <= 0 || lfanew > 0x400 || off + lfanew + 0x40 > b.length) return null;
    if (b[off + lfanew] !== 0x50 || b[off + lfanew + 1] !== 0x45) return null;
    if (rd16(b, off + lfanew + 4) !== 0x8664) return null;
    const opt = off + lfanew + 24;
    if (rd16(b, opt) !== 0x20b) return null;
    const sizeOfImage = rd(b, opt + 56);
    if (sizeOfImage < 0x800000 || sizeOfImage > 0x4000000) return null;
    return { sizeOfImage };
  }

  // HalpTimerClockArm's prologue: 48 89 5C 24 18. It is what separates
  // ntoskrnl from any other 64-bit PE image in RAM.
  async function prologueOk(phys) {
    const b = await read(phys + NT_RVA.HalpTimerClockArm, 5);
    return b.length === 5 && b[0] === 0x48 && b[1] === 0x89 && b[2] === 0x5c &&
      b[3] === 0x24 && b[4] === 0x18;
  }

  async function checkAt(phys) {
    if (!phys || phys < 0x100000) return null;
    const h = await read(phys, 0x200);
    const head = headerOk(h, 0);
    if (!head) return null;
    if (!(await prologueOk(phys))) return null;
    return { phys, sizeOfImage: head.sizeOfImage };
  }

  let image = null;
  let nextHintAt = 0;
  let lastScanLog = 0;

  function found(img) {
    image = img;
    lastArmed = -1;
    log(`ntoskrnl found at 0x${img.phys.toString(16)}, size 0x${img.sizeOfImage.toString(16)}`);
  }

  // Runs until the kernel is found. The kernel loads late in the boot, so the
  // likely address is checked every 2 s and whole passes are repeated.
  async function scan() {
    while (!image && !stopped) {
      let empty = false;
      for (let r = 0; r < scanRanges.length && !image && !stopped; r++) {
        const [start, end] = scanRanges[r];
        let at = start;
        while (at < end && !image && !stopped) {
          if (hintList.length && Date.now() >= nextHintAt) {
            nextHintAt = Date.now() + 1000;
            for (const h of hintList) {
              const img = await checkAt(h);
              if (img) { found(img); return; }
            }
          }
          if (Date.now() - lastScanLog > 10000) {
            lastScanLog = Date.now();
            log(`ntoskrnl scan: range ${r + 1}/${scanRanges.length} at 0x${at.toString(16)}`);
          }
          const len = Math.min(chunkSize, end - at);
          const b = await read(at, len);
          if (!b.length) { empty = true; break; }
          const base = at;
          at += b.length;
          let p = 0;
          for (;;) {
            const hit = b.indexOf(0x4d, p);
            if (hit < 0) break;
            if (headerOk(b, hit)) {
              const img = await checkAt(base + hit);
              if (img) { found(img); return; }
            }
            p = hit + 1;
          }
          // Leave most of the CPU to the guest while the fallback walk runs.
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      // The kernel may load late: let read_memory have another go in case it
      // only became available after the last pass.
      if (empty) { memMode = null; rpcFailures = 0; }
      await new Promise((r) => setTimeout(r, empty ? 100 : 10));
    }
  }

  // ---- the clock interrupt ------------------------------------------------
  let cr3 = 0;
  let ticks = 0;
  let lastArmed = -1;
  let lastFlag = 0;
  let lastChangeAt = Date.now();
  let bugSeen = false;
  let busy = false;
  let stopped = false;
  // Set by the first gated interrupt; from then on the clock is pumped.
  let pumping = false;
  let lastInjectAt = 0;

  function inject(cpu) {
    if (ticks >= maxTicks || !cpu || typeof cpu.apic_msi !== 'function') return false;
    cpu.apic_msi(msiAddr, vector);
    ticks++;
    lastInjectAt = Date.now();
    if (ticks <= 3 || ticks % 1000 === 0) {
      log(`clock interrupt sent (vector 0x${vector.toString(16)}, ${ticks} total)`);
    }
    return true;
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!memLen) {
        const m = directMem();
        memLen = (m && m.length) || 0;
      }
      if (!image) { await scan(); return; }
      try {
        cr3 = (emulator.v86?.cpu?.cr?.[3] >>> 0) || cr3;
      } catch (_) { /* keep the previous CR3 */ }

      if (!bugSeen) {
        const code = await read32(image.phys + NT_RVA.KiBugCheckData);
        if (code) {
          bugSeen = true;
          log(`bug check 0x${code.toString(16)}`);
        }
      }

      // HalpClockTimer holds the timer object's virtual address directly, so
      // the page walk needs nothing else.
      const va = await readQword(image.phys + NT_RVA.HalpClockTimer);
      if (!va || va.hi < 0xfffff000) return;
      const p = await walk(cr3, va.big);
      if (p === null || p < 0x1000) return;

      const armed = await read32(p + 0x34);
      const flag = await read32(p + 0x40);
      if (armed !== lastArmed) {
        lastArmed = armed;
        log(`clock timer armed=${armed} flag=${flag}`);
      }
      // Once pumping, the fast timer below owns the interrupt; this loop only
      // keeps watching the image and the bug check.
      if (pumping) return;
      if (flag !== lastFlag) {
        lastFlag = flag;
        lastChangeAt = Date.now();
        return;
      }
      if (!armed || flag) return; // not armed, or the handler already ran
      // Armed and nothing ticked for a while: send the first clock interrupt.
      if (Date.now() - lastChangeAt < 250) return;
      lastChangeAt = Date.now();
      if (inject(emulator.v86?.cpu)) pumping = true;
    } catch (err) {
      log('clock error', err && err.message);
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, 100);
  // 64 Hz, the same rate as the HAL's own clock deadline. The interval is
  // shorter than the period so timer coalescing cannot halve the rate.
  const pumpTimer = setInterval(() => {
    if (!pumping || stopped || busy || Date.now() - lastInjectAt < pumpPeriod) return;
    try { inject(emulator.v86?.cpu); } catch (_) { /* next tick tries again */ }
  }, 5);
  return {
    stop() { stopped = true; clearInterval(timer); clearInterval(pumpTimer); },
    get image() { return image; },
    get ticks() { return ticks; },
    get state() {
      return { phys: image ? image.phys : null, scanAt, armed: lastArmed, flag: lastFlag, ticks, pumping, bug: bugSeen };
    },
  };
}
