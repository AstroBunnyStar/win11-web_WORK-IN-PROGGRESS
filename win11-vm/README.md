# Windows 11 in a browser tab (real VM, no simulation)

A real x86_64 Windows 11 virtual machine on this PC, shown in a static page
(`index.html` + `console.css` + `console.js`) through noVNC. No frameworks, no
build step, no admin rights, nothing installed system-wide.

There are two engines, and they do different jobs on this machine:

| | browser display | speed here |
| --- | --- | --- |
| **QEMU 11.1** (portable, `run-vm.sh`) | built-in VNC + WebSocket, feeds the page directly | **software CPU only** - see below |
| **VirtualBox 7.2** (`vbox-install.sh`, `run-vbox.sh`) | RDP only, needs a VNC server inside the guest + `vnc-bridge.js` | **native** (Windows Hypervisor Platform / NEM) |

## Why two engines

`Win32_Processor` reports `VMMonitorModeExtensions = False` and
`VirtualizationBasedSecurityStatus = 2` (VBS/HVCI is running): the Hyper-V
hypervisor owns VT-x, so nothing else gets raw hardware virtualization.

- **QEMU + WHPX does not work for Windows guests here.** With
  `-accel whpx,kernel-irqchip=off` the firmware boots and then the guest stalls
  or resets at bootmgr with `WHPX: Failed to set register 00002095,
  hr=c0350005`. Retested with `-cpu host`, `-cpu Haswell` and `-cpu qemu64`:
  the last one never even reaches "Press any key to boot from CD". So QEMU is
  limited to TCG (software CPU) on this host, which is why a Setup file copy
  measured about **2 MB/min** of guest disk writes.
- **VirtualBox works.** It falls back to the same Windows Hypervisor Platform
  through its NEM engine (`HM: HMR3Init: Attempting fall back to NEM`,
  `NEM: WHvCapabilityCodeHypervisorPresent is TRUE`), and the same install
  writes in bursts of **200-370 MB/min** - roughly two orders of magnitude
  faster. That is why the install runs in VirtualBox.

## Install it (unattended - no clicks)

```bash
cd win11-vm
bash vbox-install.sh          # creates the VM, generates the answer file, starts Setup
```

`vbox-install.sh` uses `VBoxManage unattended install`, which detects the media
(`Windows 11 Enterprise Evaluation 10.0.26300.9457`, image #1), writes its own
`autounattend.xml` (`vbox/win11/autounattend.xml`) and attaches it as a
synthesized CD. Setup then skips the language pages and goes straight to
"Installing Windows 11". Watch it with:

```bash
VBoxManage controlvm win11 screenshotpng shot.png   # any time, headless
./run-vbox.sh --stop                                # ACPI shutdown
```

Defaults: 4 GB RAM, 4 vCPU, 64 GB VDI, EFI, **no vTPM**.

## Show it in the browser

```bash
node server.js          # the page, 127.0.0.1:8710
./run-vbox.sh           # VM + vnc-bridge.js on ws://127.0.0.1:5700
```

then open <http://127.0.0.1:8710/?url=ws://127.0.0.1:5700>.

VirtualBox's own VRDE cannot feed the page: `list systemproperties` reports
`Remote desktop ExtPack: Built-in-VBoxVRDP` and there are 0 extension packs, so
port 5900/5901 speaks RDP and stays silent to a VNC client (verified: the socket
accepts and sends no `RFB` greeting). Instead the VM forwards
`127.0.0.1:5901 -> guest:5900`, so install TightVNC/UltraVNC in Windows once
("accept connections on 5900"), and `run-vbox.sh` bridges that to the page.
`vnc-bridge.js` is verified: WebSocket upgrade returns `101` with the correct
`Sec-WebSocket-Accept`, and an `RFB 003.008` greeting arrives as a binary frame.

QEMU, when you want the page without any guest-side VNC server:

```bash
./run-vm.sh --iso iso/win11-enterprise-26h2-x64.iso --boot d   # or --disk FILE
```

## Windows in WebAssembly (`/wasm/`)

`node server.js` also serves a console that runs a machine **inside the tab** -
no server-side VM, no streaming:

  <http://127.0.0.1:8710/wasm/>

It uses **v64** (x86/x86-64 JIT to WebAssembly, vendored in `wasm/v64/`): an
emulated PC with SeaBIOS, VGA, PS/2 input and disks in RAW/VDI/VHD/VMDK/QCOW2.
The CPU is compiled to WebAssembly as it runs, in a worker: `build/cpu-worker.js`
is required, and without it the page loads but no guest instruction retires.
(`build/vcpu-worker.js` and `build/v86-parallel.wasm` are only fetched when the
`parallel` option is set, which this page does not do.)

Verified here: SeaBIOS POSTs, loads `wasm/bootdisk.img` (a real boot sector
written by `wasm/make-bootdisk.js`), and the code's `int 10h` output appears on
the canvas - CPU JIT, BIOS, disk and video all exercised. That page is the
harness; it says so on screen.

The page boots **either firmware**, so Windows does not have to be reinstalled
BIOS-style:

* SeaBIOS (default) - BIOS/MBR disks, `i440fx`.
* **OVMF (UEFI)** - `uefi=1`, which switches the machine to `q35` and loads
  `wasm/v64/bios/ovmf-code.fd` + `ovmf-vars.fd`. This is the one that boots a
  normal Windows 11 install, because Setup writes a GPT/UEFI disk.

The install VM used for that is `win11auto` (EFI + TPM 2.0, 4 GB, 4 vCPU, AHCI
with host I/O cache, VM svga), built with VirtualBox's unattended install:

```bash
VBoxManage createvm --name win11auto --ostype Windows11_64 --register
VBoxManage modifyvm win11auto --memory 4096 --cpus 4 --firmware efi \
  --tpm-type=2.0 \
  --graphicscontroller vmsvga --vram 128 --audio none --ioapic on
VBoxManage createmedium disk --filename <abs>/win11auto.vdi --size 65536
VBoxManage storagectl win11auto --name SATA --add sata --controller IntelAhci --hostiocache on
VBoxManage storageattach win11auto --storagectl SATA --port 0 --type hdd --medium win11auto.vdi
VBoxManage unattended install win11auto --iso=iso/win11-enterprise-26h2-x64.iso \
  --user=vmuser --password='Passw0rd!' --locale=en_US --country=US \
  --time-zone=UTC --image-index=1 --start-vm=headless
```

Then attach the ISO as a DVD drive yourself (`unattended install` only attaches
its answer CD, and a `vboxsvga` adapter freezes OVMF during DXE, hence `vmsvga`).

A BIOS/MBR alternative exists for SeaBIOS - `node wasm/make-answer-iso.js` plus
`FIRMWARE=bios ANSWER_VISO=wasm/answer-bios.viso VM_NAME=win11bios bash
vbox-install.sh` - with `wasm/unattend-bios.xml` (MBR layout plus LabConfig
bypasses). It is much slower here: with VT-x unavailable VirtualBox falls back to
NEM, and the BIOS-mode install is dominated by I/O exits, so WinPE crawls.

Status of that install: it writes the image (17.4 GB) and gets through Setup's
file-copy phase, then the installed OS fails at its first-reboot servicing phase
with Setup's "The computer restarted unexpectedly or encountered an unexpected
error" dialog, so `win11auto.vdi` is not yet a bootable Windows 11 disk. This host
has no VT-x (VirtualBox runs it on NEM), so that phase is single-core and slow;
the TPM was added to the VM after the failure and the phase has not yet been made
to pass.

Building the disk offline is faster than running Setup: `vbox/offline/build-vhd.ps1`
(elevated; `launch.ps1` starts it detached and logs to `build.log`) mounts the ISO,
creates a 64 GB GPT VHD with a 260 MB FAT32 ESP and an NTFS volume, applies
`sources/install.wim` index 1 (Windows 11 Enterprise Evaluation) with
`dism /Apply-Image`, then writes the UEFI boot files with `bcdboot /s S: /f UEFI`.
It took about 15 minutes and produced `vbox/offline/win11.vhd`, 14.3 GB. Boot it with
`?hda=../vbox/offline/win11.vhd&uefi=1` (v64 reads dynamic VHD by its block map, so
the 64 GB disk is read in ranges): OVMF's BdsDxe reports `loading Boot0001 "UEFI v86
ATA HD"` and starts `bootmgfw.efi` from the ESP.

Windows 11 asks for four things, and `uefi=1` now provides all of them in the tab:

* **OVMF** (`q35`, GPT/UEFI disks).
* **TPM 2.0** - `libtpms` 0.10.2 compiled to WebAssembly behind the CRB
  interface at `0xFED40000`, as a v64 device plugin (`build/v86-tpm.js` +
  `build/libtpms.wasm`). OVMF starts it and measures the boot through it;
  `?tpm=0` turns it off.
* **x86-64-v2** - SSSE3, SSE4.1/4.2 and XSAVE; Windows 11 24H2 and later refuse
  to run without it (`?cpu=x86-64-v1` for the plain baseline).
* **4 GB of RAM** - 32-bit WebAssembly holds about 2 GB, so v64 keeps 2 GB in the
  wasm heap and puts the rest in host-backed RAM above 4 GiB, which a 64-bit
  guest sees (`?mem=8192` for more).

Verified with this configuration: OVMF's UEFI shell comes up at 1280x800 with the
TPM enabled and lists the GPT partitions of a 64 GB disk, both in the Node harness
(307M instructions in 50 s) and in the page itself (362M instructions between
load and inspection). Windows 11 itself has not been booted in the tab yet: that
needs an installed disk, which the VirtualBox install above has not produced.

### The installed disk: it boots, slowly

`vbox/offline/win11.vhd` (DISM + `bcdboot`, see above) does get Windows started,
just not far enough. Traced headless in Node (`wasm/trace-*.mjs`):

1. OVMF's `BdsDxe` reports `loading Boot0001 "UEFI v86 ATA HD"`, starts
   `bootmgfw.efi`, and that loader runs for real: 1,247 AHCI reads,
   106,554,880 bytes, covering the BCD, `winload.efi`, kernel, HAL, drivers and
   the `SYSTEM` hive. Every request completes; none is left pending.
2. `winload` hands off to the kernel: `CR0` gains `WP|AM` (0x80010033 ->
   0x80050033) and `CR3` changes to the kernel's tables.
3.    The kernel then stops in `HaliHaltSystem` (`ntoskrnl_base + 0x546090`). That
   is the halt path after a bug check, not a boot wait: it spins on
   `KiBugCheckData[0]` with interrupts masked (`IF=0`). `KiBugCheckData`
   (`ntoskrnl_base + 0xF46BE0`) holds `code 0x5C`, `p1 0x110`, `p2 <timer>`, `p3
   0x19`, `p4 0xC0000001` - **HAL_INITIALIZATION_FAILED /
   HAL_TIMER_INITIALIZATION_FAILURE**. There is no further disk I/O, no I/O-port
   traffic, and the screen stays on the firmware text.

   **`p3` is not a tick count.** `HalpTimerSetProblem` (`0x4FA994`) stores its
   problem code in `HalpTimerLastProblem` (`ntoskrnl_base + 0xE10378`), and every
   HAL timer bug check reports that global as `p3`: `movsxd r9,[HalpTimerLastProblem]`
   right before `KeBugCheckEx(0x5C, 0x110, timer, p3, status)`. `0x19` is
   therefore problem code 25, which instrumentation (`wasm/trace-freq.mjs`)
   confirms in the timer record itself: `+0xFC = 0x19`, `+0x100 = 0`,
   `+0x108 = ntoskrnl+0x23EE0`, `+0x110 = 0x113` - exactly the arguments of the
   `HalpTimerSetProblem(timer, 0x19, 0, msg, 0x113)` call at `0x5480BD`.

   The failing routine is `HalpTimerInitializeClock` (`0x547EF4`), not
   `HalpTimerClockArm`. It arms the clock once and then polls for 3 s (300 x
   `KeStallExecutionProcessor(10 ms)`) for the clock interrupt to set
   `timer+0x40`; the flag stays 0, so it tests `timer+0xB8` bit 4 ("clock source
   present", also 0), raises `STATUS_UNSUCCESSFUL` and bug checks at `0x547FE8`.

   Measured values for that first arm (same probe, one boot):

   | value | where it comes from | measured |
   | --- | --- | --- |
   | QPC frequency | `KeQueryPerformanceCounter` loads immediate `0x989680`; clock timer `+0xC0` | 10,000,000 Hz |
   | HPET QPC source | `HalpPerformanceCounter` -> `HalpHpetQueryCounter`, `HalpHpetArmTimer`; `+0xC0` | 14,318,180 Hz |
   | first clock DueTime | `HalpTimerInitializeClock` -> `HalpSetTimer(timer, 2, 0x2625A, 1, &out)` | 156,250 QPC ticks = **15.625 ms** (64 Hz) |
   | `timer+0x10` after scaling | `HalpSetTimer` stores `due*freq/10^7` | 156,250 |
   | `HalpSetTimer` out value | `due*freq/10^7*10^10/freq/10^6` = due/1000 in 100 us units | 156 |
   | clock interrupt flag `+0x40` | set by `HalpTimerClockInterrupt` | 0 (never set) |
   | VPPT state | `HalpVpptRegistered` = 1, `HalpVpptPhysicalTimerTarget` = 0 | registered, never targeted |

   The arm callback the clock timer ends up with is `HalpVpptArmTimer`
   (`0x4B2930`), with `HalpVpptInitialize` (`0x549DA0`) as init: it computes
   `deadline = HalpTimerQueryCycleCounter() + 156250`, stores it at
   `timer+0x20`, links the timer into `HalpVpptQueue` (`0xFC18A0`) and returns
   success. `HalpVpptUpdatePhysicalTimer` is what publishes deadlines to
   `HalpVpptPhysicalTimerTarget` for a hypervisor to pick up, and that pointer
   is 0 here, so nothing ever arms real hardware and `HalpTimerClockInterrupt`
   never runs. v64's own HPET is present and counted (14.31818 MHz) but is only
   used for QPC, not for the clock interrupt.

   Earlier notes here read `p3 0x19` as "25 QPC ticks left" and `0x2625A` as
   150,000; both were wrong (`0x2625A` = 156,250, and 0x19 is a problem code).
   The skew between wall time and emulated CPU throughput is not what fails
   this path - the clock source is simply never armed.

#### Why the HAL picks VPPT, and what the CPUID lever did

`HalpTimerSelectRoles` (`0x53CF80`) calls `HalpVpptTimerRegister`
(`0x549EFC`) for the clock timer at `0x53D158`, which builds a new timer whose
init/arm are the VPPT pair. The trigger is the guest-visible hypervisor flag:
CPUID leaf 1 ECX bit 31. A real-mode CPUID probe (`wasm/cpuid-guest.mjs`, a
hand-assembled boot sector that runs CPUID and leaves the four registers of
each leaf in low RAM) shows it is permanently set in this engine build:

| leaf | result | note |
| --- | --- | --- |
| `0x00000000` | EAX `0x16`, "GenuineIntel" | max basic leaf |
| `0x00000001` | ECX `0xF4D83201` | **bit 31 (hypervisor present) = 1** |
| `0x00000007` | EAX 0, EDX `0x20000000` | subleaf 0 only |
| `0x40000000` | EAX `0x16`, "GenuineIntel" | not implemented: returns the leaf-0 data, so Windows sees no hypervisor vendor |
| `0x80000000` | EAX `0x16`, "GenuineIntel" | extended leaves are also just the leaf-0 answer |

`cpuid_level` cannot hide it: with `cpuid_level: 1` leaf 1 ECX becomes
`0xC0D82201` (feature bits drop) but bit 31 survives, because the value is
assembled inside `v86.wasm` - the JS side only exposes `set_cpuid_level`, and
the feature mask is computed for the wasm, not the result. There is no
`hypervisor`/`hid_hypervisor` config key in this build either, so the only way
to hide the bit is to patch the engine binary.

`wasm/make-nohv-wasm.mjs` does that: `instr_0FA2` (the CPUID handler, function
index 2271) holds the leaf 1 ECX base as a single `i32.const 0xC0800001`, and
every other bit the guest sees is ORed onto it. Changing it to `0x40800001`
clears bit 31, and both values are 5-byte signed LEB128 (`81 80 80 84 7c` ->
`81 80 80 84 04`), so exactly one byte changes (file offset `0x17E5B7`, inside
the body that starts at `0x17E4D3`) and no size, length or offset moves. The copy
lands in `build/v86-nohv.wasm`; `wasm-validate` accepts it and
`WASM=<path> node wasm/cpuid-guest.mjs` shows the effect on the guest side:

```
leaf 0x00000001  eax=00000673 ebx=00010800 ecx=74d83201 edx=0789f9fd
```

ECX went from `0xF4D83201` to `0x74D83201`: bit 31 is clear, everything else is
unchanged. (The first patch attempt at `0xC0D82201` found no bytes - that value
is never stored in the binary, it is `0xC0800001` plus ORed feature bits.)

Booting the disk without the one clock source the HAL does accept
(`HPET=0 node wasm/trace-freq.mjs`, a real boot of `win11.vhd`) reaches the same
bug check even earlier, at 36 s:

```
code 0x5c p1 0x110 p2 0x005250631 p3 0x14 p4 0xffffffffc0000001
HalpVpptRegistered = 0        HalpTimerLastProblem = 0x14 (20)
```

`0x14` is the problem `HalpTimerSelectRoles` records at `0x53D078` when no ideal
clock source was found at all: VPPT is gone (it is never registered), but with
no HPET there is nothing else to make the clock, so the failure just moves from
"armed VPPT that never fires" (0x19) to "no clock source" (0x14).

Booting the same disk with the bit-31-free engine
(`WASM=wasm/v64/build/v86-nohv.wasm node wasm/trace-freq.mjs`, HPET on) changes
nothing in the HAL's choice, at 37 s:

```
engine ...\build\v86-nohv.wasm
code 0x5c p1 0x110 p2 0xfffff7ee8000a990 p3 0x19 p4 0xffffffffc0000001
HalpVpptRegistered = 1        clock timer init/arm = HalpVpptInitialize / HalpVpptArmTimer
clock timer +0x40 = 0         +0xb8 bit4 = 0
```

So the hypervisor-present bit is not what makes the HAL pick VPPT: with the bit
clear it still registers the VPPT clock timer, still never gets a clock
interrupt, and still stops at `0x5C/0x110/0x19`. The disassembly below shows
why: the VPPT call is gated on the clock timer's own flags, and the CPUID bit
only reorders which timer candidate is looked up first.

##### What the `0x53D158` call site really tests

The VPPT call has no CPUID, MSR or ACPI input of its own:

```
0x53d140  mov  rcx,[0FC3730h]   ; HalpClockTimer
0x53d14c  mov  eax,[rcx+0E0h]   ; timer flags2
0x53d152  test al,1
0x53d154  jne  0x53D1AA        ; bit0 set: this timer is already a VPPT one
0x53d156  xor  edx,edx          ; second argument 0
0x53d158  call 549EFCh          ; HalpVpptTimerRegister(clockTimer, 0)
0x53d15d  test eax,eax
0x53d15f  js   0x53D361        ; refusal -> HalpTimerSetProblem(0x14)
0x53d177  call 5483A0h          ; and HalpClockTimer is replaced by the new timer
0x53d17c  mov  [0FC3730h],rax
```

`HalpVpptTimerRegister` adds three more object checks and no external one:
bit0 of `+0xE0` must be clear, `(+0xE0 & 0xB00)` (bits 8..11, the timer's
source class) must be non-zero, and `HalpVpptRegistered` (`0xFC18B0`) must
still be 0. If the clock timer is missing altogether, `HalpTimerSelectRoles`
never gets here: `0x53CFE1 je 0x53D078` sets problem `0x14`.

The clock timer itself is built at `0x53CFD6` by `0x53C0EC`, and that builder is
the only place the hypervisor answer is read: `0x53C100 mov sil,[0FC1511h]`
(`HalpIsHvPresent`) and `0x53C113 cmp [0FC1510h],bl`
(`HalpIsPartitionCpuManager`). `HalpIsHvPresent` (`0x4B2610`) is the cached
CPUID test - leaf 1, `test ecx,ecx; jns` - and it stores the answer at
`0xE0A802`; `HalpMiscGetParameters` copies it to `0xFC1511`. With the flag set
the builder jumps straight to the `id 0xB / flags 0x220` lookup at `0x53C176`;
with it clear it first tries the `id 8 / flags 0x60` lookup at `0x53C153` and
then falls through to that same `0x53C176` lookup. Both runs therefore end on
the same clock timer.

`trace-freq.mjs` now prints the flag and the whole registered timer list, and
the two engines differ only in the flag:

| timer (id `+0xe4`) | `+0xe0` | class bits 8..11 | bit0 | init / arm |
| --- | --- | --- | --- | --- |
| 5 | `0x01006007` | 0 | 1 | `0x5624F0` |
| 1 | `0x00000002` | 0 | 0 | `HalpPmTimerInitialize` |
| 3 | `0x00000170` | 1 | 0 | `HalpHpetInitialize` / `HalpHpetArmTimer` |
| 3 | `0x00000002` | 0 | 0 | `HalpHpetInitialize` (the QPC source) |
| 7 | `0x00006863` | 8 | 1 | `HalpApicTimerInitialize` / `HalpApicTimerArm` |
| 12 | `0x00210131` | 1 | 1 | `HalpVpptInitialize` / `HalpVpptArmTimer` |

```
stock v86.wasm:      HalpIsHvPresent cache 0xE0A802=1 flag 0xFC1511=1
v86-nohv.wasm:       HalpIsHvPresent cache 0xE0A802=0 flag 0xFC1511=0
both:                0x5C p1 0x110 p2 ... p3 0x19, clock timer id 0xC class 1
```

So the signal that selects VPPT is the clock timer coming from an HPET
comparator (class bits 8..11 = 1, bit0 = 0): `HalpVpptTimerRegister` accepts
it and turns it into the VPPT pair. The hypervisor-present bit is a guest-visible
input to `HalpIsHvPresent`, but on this machine it only changes the order of the
candidate lookups, and both orders reach the same HPET timer. That is why
clearing the bit changed nothing, and why `HPET=0` (no clock timer at all)
moves the stop to `0x14` instead.

Conclusion for this lever: **0x5C is not gone.** With the HPET off the stop
moves to `0x14` (no clock source); with the HPET on, and with or without the
hypervisor bit, it stays `0x5C/0x110/0x19` because the VPPT clock is armed and
never fires. A fix has to happen below the guest: have the engine deliver the
VPPT clock interrupt (`HalpVpptUpdatePhysicalTimer` publishes to
`HalpVpptPhysicalTimerTarget`, which is 0 because no hypervisor consumes it), or
make `HalpTimerSelectRoles` prefer a platform timer the engine really drives.

Earlier notes put this loop at RVA `0x1460a2`; that was a file-offset/RVA mix-up
(`.text` has raw pointer `0x17B000` but virtual address `0x200000`). The real
loop is `0x54609c`, its three flags are `KiBugCheckData` (0xF46BE0),
`HalpShutdownContext` (0xFC22A8) and `PmRegisters` (0xF8F480), and the kernel
image is readable through the guest page tables (`trace-bugcheck.mjs` walks CR3).
The symbols above come from `ntkrnlmp.pdb` for build 10.0.26100.9457, downloaded
from the Microsoft symbol server for the `ntoskrnl.exe` in the ISO.

Two engine defects found on the way and fixed (neither removes the crash; both
are table corrections):

- the generated ACPI FADT advertised `PM_TMR_LEN = 0` and never set the 32-bit
  timer flag. `v64/build/libv86.mjs` now emits `[4,2,4,4,...]` and flags 0x8565;
  the untouched bundle is kept as `libv86.mjs.orig`. The guest now sees
  `PM_TMR=0x608`, length 4, `TMR_VAL_EXT=1`.
- the boot config never enabled the emulator's HPET, although v64 implements
  it. With `hpet: true` the HAL gets past `HalpInitializeTimers` and dies later,
  in `HalpTimerInitializeClock` (the clock is armed through `HalpVpptArmTimer`
  and never fires); without it, `HalpTimerSelectRoles` finds no clock source at
  all and the run fails even earlier.

Ruled out along the way: the disk (all reads complete), the TPM (identical wedge
with `TPM=0`), the chipset (same loop on `i440fx`), and 2 vCPUs (`CORES=2` stalls
in firmware before the first disk read). The Hyper-V/VPPT path is the live one:
CPUID leaf 1 ECX bit 31 *is* set (measured above), which is what makes the HAL
register VPPT, and `HalpVpptPhysicalTimerTarget` stays 0 because nothing
consumes the queue. A
`Windows Resume Application` entry pointing at `\hiberfil.sys` also sits in the
BCD; it is not what hangs, but a stale hibernation image would need deleting
before an offline serviced image boots.

Probes kept: `trace-reads2.mjs` (read totals, pending count, read ring),
`trace-rip.mjs` (EIP/HLT/CR), `trace-hang.mjs` (port counts plus frames after
the handoff), `trace-state.mjs` (halt state, RAM base, instruction rate),
`trace-ab.mjs` (TPM/cores/features/RAM A/B with a final frame),
`trace-bugcheck.mjs` (bug check code and parameters, ACPI tables, timer
records), `trace-acpi.mjs` (ACPI tables as the guest sees them),
`trace-freq.mjs` (finds ntoskrnl in physical RAM, derives the KASLR base from
the `HalpRegisteredTimers` list head, samples the emulated TSC and the HAL's
QPC/clock-timer globals during boot, prints the clock timer's init/arm
callbacks - named only when the computed RVA matches a symbol verified from
the PDB, and otherwise saying plainly that the kernel base is unknown or the
pointer is outside the image - and dumps the frequency fields and arm
arithmetic at any bug check, not only the halt loop; `HPET=0` or
`CPUID_LEVEL=<n>` change those config keys), and
`cpuid-guest.mjs` (boot-sector CPUID probe that writes every leaf's four
registers to low RAM; `SECS=12 node wasm/cpuid-guest.mjs`).

#### The fix: answer the clock timer like a hypervisor (`wasm/hvclock.mjs`)

A hypervisor does not patch the guest. It waits for the guest to arm its timer
and then raises the interrupt itself. `wasm/hvclock.mjs` does exactly that, and
it is the only code that touches this failure:

1. Find ntoskrnl in physical RAM: a PE32+ header with a plausible image size,
   plus `HalpTimerClockArm`'s prologue `48 89 5C 24 18` at RVA `0x432660`. The
   search tries the usual load address (`0x7C6CA000`) every 2 s and walks RAM in
   4 MB slices at the same time.
2. Read `HalpClockTimer` (RVA `0xFC3730`), a virtual address, and follow the
   guest page tables from `CR3` to reach the timer object.
3. While the object is armed (`+0x34`) and its interrupt flag (`+0x40`) is still
   0, send interrupt vector `0xD1` with `cpu.apic_msi(0xFEE00000, 0xD1)` - a
   message-signalled interrupt through the local APIC.

One interrupt gets the HAL past `HalpTimerInitializeClock`, and that alone stops
the `0x5C` bug check (before this change the same image bug checked
`0x5C/0x110/0x19` at 33-46 s). It does not finish the boot. After that first
tick the HAL points the clock at the HPET, and in this engine the HPET never
raises an interrupt, so guest time stops and the boot sits on the Windows logo
with a frozen spinner - no bug check, just no progress. So the module keeps
ticking at the HAL's own 64 Hz rate (one interrupt every 15.625 ms) for as long
as the machine runs. With that, the spinner turns and the guest moves on:
measured in the Node harness (`wasm/boot-win11.mjs`), ntoskrnl is found at
19-29 s, the timer is armed and the first tick goes out at 34-43 s, and from
then on the clock runs at about 50-60 ticks/s.

Screenshots in Node come from the VGA linear framebuffer (`0x80000000`, 1280x800
BGRX here), not from the screen adapter: a bare adapter never receives frames
in Node, and the guest's pixels are in the LFB anyway. `SHOT_DIR=/tmp/w11/shots
SHOT_EVERY=60 node wasm/boot-win11.mjs` saves one PNG a minute.
`shot-guest-spinner.png` and `shot-guest-bootlogo.png` are two of those frames,
and `shot-guest-oobe.png` is the screen at 2360 s: **"Getting devices ready
100%"**, drawn by the guest's own Windows 11 code.

**It boots, slowly.** With the pumped clock the guest boots for real: the
Windows boot screen appears, the spinner turns, and the kernel's loaded-module
list (`nt!PsLoadedModuleList`, RVA `0xEF5410`) grows from `ntoskrnl` to 191
entries - through `ACPI.sys`, `pci.sys`, `tpm.sys`, `storport.sys`, `disk.sys`,
`fastfat.SYS` and the crash-dump stack `dump_storport/dump_storahci/dump_dumpfve`.
Removing the TPM makes it worse (bug check `0x5C` again at 50 s), so the TPM stays
on.

Earlier notes here said the boot "stops" after kernel phase 1. It does not: that
was a run cut short at 200-320 s. One 900 s boot, with the process list
(`EPROCESS.ActiveProcessLinks`, `KPROCESS.ImageFileName` from the PDB) sampled
five times, shows the whole start-up sequence on this host:

| time | what the guest has started |
| --- | --- |
| 200 s | `PnPBootDriversInitialized=1`, 187 modules, `smss.exe` (PID 404) |
| 340 s | `setupcl.exe` (PID 516) - the first-boot setup pass |
| 520 s | still `smss.exe` + `setupcl.exe` only |
| 700 s | `csrss.exe`, `wininit.exe`, `winlogon.exe` |
| 880 s | `services.exe`, `lsass.exe`, 6x `svchost.exe`, `dwm.exe`, `windeploy.exe` (OOBE) |
| 1200 s | win32k/`dxgmms2.sys`/`cdd.dll` loaded, `Setup.exe` + `secinit.exe` |
| 2360 s | 209 modules, `TrustedInstall.exe`; the screen shows
  **"Getting devices ready 100%"** over the firmware logo |

That last line is the proof: the screen text is drawn by the guest's own Windows
code, so the real image boots all the way to the end of its device and driver
pass. Nothing bug checks, the clock is correct to 1% and the interrupt rate stays
at 64/s throughout. The cost is CPU speed: this engine runs the first boot of a
freshly applied image, which does the specialize, driver-install and servicing
passes that a normal PC finishes in one to two minutes. A boot that is going to
finish needs about 40 minutes of wall clock, so a 5-minute sample cannot tell a
slow boot from a stuck one.

To watch it:

```bash
SHOT_DIR=/tmp/w11/shots SHOT_EVERY=180 \
  AT=1200,1800,2360 SECS=2400 node wasm/kprobe.mjs
# then open /tmp/w11/shots/shot-t2360.png
```

By this point the guest is past "Starting services" and into "Getting devices
ready", which installs a driver for every emulated device. That pass is the long
one, and its length varies a lot with host load: one run was at 100% after 39
minutes, another was still at 12% after 59 minutes.

#### Answering OOBE from outside (`wasm/oobe.mjs`)

The guest needs input to finish setup, and the engine has no window in Node.
`wasm/oobe.mjs` boots the same machine, saves the screen every `SHOT_EVERY`
seconds, and sends keys that you write to a file:

```bash
SHOT_DIR=/tmp/w11/oobe SHOT_EVERY=300 SECS=14400 node wasm/oobe.mjs
# in another shell, one action per line, comma separated:
printf 'press Enter\n' >> "$TEMP/w11/keys.txt"
printf 'type vmuser,press Tab,type Passw0rd!,press Enter\n' >> "$TEMP/w11/keys.txt"
```

Keys: `Enter`, `Tab`, `Space`, `Escape`, `Backspace`, `Delete`, `F1`-`F10`,
`Up`, `Down`, `Left`, `Right`; `type <text>` sends characters. The file is read
by byte offset, so each line runs once. Its path must be one Node and the shell
agree on (`%TEMP%\w11\keys.txt`): a literal `/tmp/...` is `C:\tmp\...` to Node
on Windows.

#### Keeping the guest's changes

`win11.vhd` is a dynamic VHD (64 GiB virtual, 14.3 GiB on disk). The engine reads
it in ranges and keeps every guest write in memory. It cannot put those writes
into a dynamic VHD: the VHD block table would have to grow, and the engine has no
VHD writer. Writing raw offsets into the file would corrupt it, and a raw copy
needs 64 GiB (32 GiB free).

So `wasm/oobe.mjs` saves the writes in a file of its own and puts them back at
the start of the next run (`wasm/diskoverlay.mjs`). Setup then continues where it
stopped:

```bash
OVERLAY=$TEMP/w11/win11-disk.overlay SAVE_EVERY=300 node wasm/oobe.mjs
```

- The file defaults to `%TEMP%\w11\win11-disk.overlay`; `OVERLAY=` turns it off.
- It holds only the blocks the guest changed (256 bytes each). 150 s of boot gave
  39,564 blocks, about 10 MiB. A long setup run writes more: watch free space.
- It is saved every `SAVE_EVERY` seconds (default 300) and at the end of the run,
  so a stopped run keeps what it did.
- The saved state is checked before it is used. A file that does not match the
  disks of this machine is skipped, and the run starts from the plain image.
- The TPM has its own state, which is not in this file: each run starts with a
  fresh TPM. Local-account setup does not need it. A Microsoft account or
  BitLocker would.

### The pagefile disk

The machine has a second disk for the pagefile. It is a 4 GiB dynamic VHD with
no allocated blocks, so the file is 10 KB and everything the guest writes to it
lives in the disk overlay:

```bash
node wasm/mkvhd.mjs vbox/pagefile/pagefile.vhd 4   # 10240 bytes on disk, 4 GiB virtual
PAGEFILE_DISK=vbox/pagefile/pagefile.vhd node wasm/oobe.mjs   # attaches it as hdb
```

`wasm/oobe.mjs` leaves this disk out by default: it cost about 9-11 s at the
kernel load in the boot test below and the pagefile does not make the boot
faster. Set `PAGEFILE_DISK=<path>` (for example
`PAGEFILE_DISK=vbox/pagefile/pagefile.vhd`) to attach it as `hdb`; the 64 GiB
Windows disk is not changed. With the disk attached, the overlay saved and
loaded `hdb` like the other disks (`hdb -> 0 blocks`, then `hdb <- 0 blocks`).

#### Can a pagefile help this machine? No, not for speed

- The guest has **2 GiB** of RAM by default (`memory_size: 2048 * 1024 * 1024`).
  A pagefile adds commit space; it does not make anything faster. It only stops
  an out-of-memory failure.
- Windows already makes a pagefile on C: by default. Moving it to a second VHD
  gains nothing: both VHDs are files on the same host SSD, and the engine serves
  both through the same reader in 64 KiB chunks. There is no second device to
  take load off the first.
- Swapping here is slow: a page fault becomes an emulated ATA read through the
  VHD block map, and with the overlay on a 256-byte block lookup.
- The fix for "more memory" is RAM, not a pagefile. The second disk is therefore
  off by default and the pagefile scripts in `guest/` are not run; "Guest memory"
  below has the measured 4 GiB and 3072 MiB boots.

#### Guest memory: what Windows sees

`MEM_MB=<n>` sets the guest's RAM (default 2048). One limit matters: the engine
caps `memory_size` for one machine at about 2 GiB (`memory_size of 4096 MB
exceeds the maximum; using 2047 MB`). For more RAM, `wasm/oobe.mjs` puts the
first 2048 MiB in the wasm heap and the rest in `extended_memory_size`, which
lives at 4 GiB and up, the same way `boot.js` and `selftest.mjs` do it. Windows
setup loads `ntoskrnl` above 4 GiB in that case (at `0x100400000`), so
`wasm/hvclock.mjs` checks that address and scans the extended range.

`wasm/winmem.mjs` reads `nt!MmPhysicalMemoryBlock` through the guest page tables
and prints what Windows itself reports (`Windows sees N MiB in R run(s)`):

| `MEM_MB` | engine layout | Windows reports | `ntoskrnl` found |
| --- | --- | --- | --- |
| 2048 | 2047 MiB wasm | 2042 MiB, 6 runs | `0x7c6ca000` |
| 4096 | 2048 wasm + 2048 at 4 GiB | 4090 MiB, 7 runs (last: 2048 MiB at 4 GiB) | `0x100400000` (111.7 s) |
| 3072 | 2048 wasm + 1024 at 4 GiB | 3066 MiB, 7 runs (last: 1024 MiB at 4 GiB) | `0x100400000` (53.3 s) |

The 4 GiB boot works, but this 16 GiB host pages hard with it: the Node process
reached 4.9 GB, free memory fell to 0.5-1.0 GB and the host showed hundreds of
hard page reads per second. Kernel load took 111.7 s instead of 42.9 s at
2 GiB. So the setting used here is **3072 MiB**; `MEM_MB=4096` works but is
slower on this host.

#### Turning it on inside Windows (not applied yet)

Windows has no answer-file setting that names a pagefile volume. The supported
way is a first-boot script; the scripts are in `guest/`:

| File | What it does |
| --- | --- |
| `guest/setup-pagefile.cmd` | Runs `diskpart` on disk 1: GPT, one NTFS volume, letter `P` |
| `guest/pagefile.ps1` | Automatic pagefile off, old entries removed, one 3072 MB pagefile on `P:` |
| `guest/show-pagefile.cmd` | Prints the pagefile settings, the active pagefile and the commit charge |
| `guest/memtest.ps1` | Holds memory in 256 MB steps and times each step; the memory-heavy step with numbers |

The guest cannot see host files: it has no shared folder, and the engine on this
machine has no file copy into the guest. So the run that applies them is the
OOBE run, and it types the same work as two PowerShell lines (the scripts above
are the same commands, ready for a prompt that has them). Send keys with
`wasm/oobe.mjs` through `%TEMP%\w11\keys.txt`; `press shiftf10` opens a command
prompt during setup.

```
powershell -Command "Get-Disk 1 | Clear-Disk -RemoveData -Confirm:$false; Initialize-Disk 1 -PartitionStyle GPT; New-Partition -DiskNumber 1 -UseMaximumSize -DriveLetter P | Format-Volume -FileSystem NTFS -NewFileSystemLabel PAGEFILE -Confirm:$false"
powershell -Command "$c=Get-CimInstance Win32_ComputerSystem; Set-CimInstance $c -Property @{AutomaticManagedPagefile=$false}; Get-CimInstance Win32_PageFileSetting | ForEach-Object { Remove-CimInstance $_ }; New-CimInstance Win32_PageFileSetting -Property @{Name='P:\pagefile.sys'; InitialSize=3072; MaximumSize=3072}"
```

Then restart Windows once, and run the checks in `guest/show-pagefile.cmd`:
`Win32_PageFileUsage` must list `P:\pagefile.sys` with `AllocatedBaseSize 3072`.

Until that runs, the pagefile is where Windows puts it by default: on C:.

#### Baseline setup boot time (before the trim step)

Overlay on, no keys sent, screenshots every 120 s. "Dark screen" is the black
screen after the "Please wait" page with the spinner. Logs and shots are in
`/tmp/w11/` (`baseline.log`, `run-a.log`, `run-b.log`, `run-c.log` and the
matching `*-shots/` folders).

| Point | Old baseline: 2 GiB, pagefile disk | No pagefile disk: 2 GiB | 4 GiB: 2048 wasm + 2048 above 4 GiB | 3072 MiB fallback, no pagefile disk |
| --- | --- | --- | --- | --- |
| engine start -> `ntoskrnl` found | 52.2 s | 42.9 s | 111.7 s | 53.3 s |
| clock timer armed | 72.4 s | 61.2 s | 130.7 s | 69.1 s |
| "Please wait" on screen (first seen) | not reached at 55 min | 843.1 s | 964.6 s | 724.0 s |
| dark screen after it | not reached at 55 min | 1083.2 s | 1084.6 s | 963.9 s |
| memory Windows reports | not logged | not logged (2 GiB: 2042 MiB in a short test) | 4090 MiB | 3066 MiB |

The older run without the second disk reached `ntoskrnl` at 18.6 s and the
clock at 27.6 s, then "Starting services" at 1593 s and "Getting devices ready
100%" at 2360 s. It had a different disk state and host load, so only the two
measured points are comparable.

What the tests show:

- **Second disk off helps a little, not the whole way.** Kernel 52.2 -> 42.9 s,
  clock 72.4 -> 61.2 s (9-11 s faster), but not back near 18.6 s. The pagefile
  disk was a small cost, not the cause of the slow boot; the rest is host load
  and 2 GiB of RAM. The pagefile disk is off by default now.
- **4 GiB does not help on this host.** Windows sees 4090 MiB, but the host
  pages hard (see "Guest memory"), and the four points are later than at 2 GiB
  (kernel 111.7 s, "Please wait" 964.6 s).
- **3072 MiB is the fallback that works here.** Windows sees 3066 MiB, the
  kernel and clock are close to the 2 GiB run (53.3 / 69.1 s), and "Please wait"
  comes at 724.0 s, earlier than 843.1 s at 2 GiB. Use `MEM_MB=3072`.
- The trim step was measured against these numbers after the baseline runs; see
  "Trim step: what was applied and what a real boot did" below.

#### Trim step: what was applied and what a real boot did

**Result:** the boot to the logon screen has no measurable gain; `apply` now sets only the nine service disables that held, and the refused or missing steps are dropped. Runs X and Y later applied the same trims inside Windows as SYSTEM and did one post-trim boot at 3072 MiB; see "Run Y: boot after the trims".

The guest has no shell yet (Administrator password unknown, no OOBE account),
so the trim is written offline into the disk instead of from a PowerShell prompt
inside Windows. `wasm/offline-trim.mjs` reads `win11.vhd` plus the overlay
(`W11OVL1`), walks GPT/NTFS, and changes existing registry values in place in
the SYSTEM and DEFAULT hives (no cell is moved or added, the hives keep their
dirty sequence numbers so the Windows log replay stays enabled):

```bash
node wasm/offline-trim.mjs report           # show the current values
node wasm/offline-trim.mjs apply            # write the trim values into the overlay
OVERLAY=/path/to/file node wasm/offline-trim.mjs report   # work on another overlay
```

The scripts in `guest/` (`trim-visuals.ps1`, `trim-search.ps1`,
`trim-defender.ps1`, `trim-services.ps1`, `trim-all.cmd`, `show-trim.cmd`)
set the same things inside Windows from an elevated prompt once a shell is
available.

What `apply` changed in the overlay, and what the hives on disk held after the
trimmed guest booted to the logon screen (run I2, values read with
`offline-trim.mjs report`):

| Change | Offline edit | After one real boot |
| --- | --- | --- |
| Windows Search `WSearch`, Print Spooler `Spooler`, Bluetooth `bthserv` `BTAGService` `BluetoothUserService`, Windows Update `wuauserv` `UsoSvc`, `SysMain`, `DiagTrack` | `Start` 2 or 3 -> 4 in `ControlSet001\Services` | **Held**: still 4 (Windows wrote SYSTEM back, seq 248/247 -> 257/256) |
| Tablet Input `TabletInputService` | key does not exist in this build | Skipped |
| Defender real-time | `Policies\Microsoft\Windows Defender[\Real-Time Protection]` and `DisableRealtimeMonitoring` do not exist in SOFTWARE, so the stand-in was `WinDefend` `Start` 2 -> 4 | **Refused**: `WinDefend` `Start` is back to 3 after the boot |
| Visual effects | only `Control Panel\Desktop\DragFullWindows` exists in the DEFAULT hive ("1" -> "0"); `VisualFXSetting`, `MenuShowDelay`, `MinAnimate`, `TaskbarAnimations`, `ListviewAlphaSelect`, `ListviewShadow`, `EnableTransparency` do not exist | **Refused**: `DragFullWindows` is "1" again after the boot (DEFAULT stayed dirty 9/8; its log replay wins) |

Marking the hives clean (`CLEAN=1`) to stop the log replay made the guest stall
early in boot (firmware screen, 0 processes at 426 s), so the dirty marks are
left alone. An earlier trimmed run (I) stalled at the firmware screen because
the host PC went to sleep about 70 s after the start; the same overlay booted
normally in run I2.

Boot times, same setting (`MEM_MB=3072`, `PAGEFILE_DISK=none`) and the same
overlay lineage (run H saved `w11-disk.overlay.h-save`; run I2 started from it
plus 1600 trimmed blocks):

| Point | Before trim: run H | After trim: run I2 |
| --- | --- | --- |
| engine start -> `ntoskrnl` found | 23.5 s | 27.7 s |
| clock timer armed | 31.6 s | 39.4 s |
| Windows sees 3066 MiB (7 runs) | 35.6 s | 45.6 s |
| boot spinner on screen | 120.6 s | 182.6 s (after `autochk` ran; see below) |
| black screen after spinner | 241.0 s | 302.5 s |
| "Please wait" first seen | 361.9 s | 362.4 s |
| lock screen | not reached (run stopped at 601 s) | 842.4 s |
| logon screen (`Administrator`) | 901.8 s in run G (untrimmed, earlier overlay state) | 902.9 s |

What the two runs show:

- **The trim did not make this boot faster.** "Please wait" came at 362.4 s
  with the trim and 361.9 s without it; the logon screen came at 902.9 s with
  the trim and 901.8 s without it (run G). The process list at the logon screen
  is the same 21 processes in both cases.
- **The trimmed run started slower for a separate reason.** The stopped run H
  left the NTFS volume dirty, so run I2 ran `autochk` (chkdsk) before Windows
  started: `autochk.exe` was in the process list at 122 s and the boot spinner
  only came at 182.6 s instead of 120.6 s. The kernel/clock points are 4-10 s
  later, which is host-load noise between runs; run G found the kernel at
  15.3 s and run H at 23.5 s.
- **The changes that held do not touch the slow part.** The disabled services
  start at or after logon (or are delayed), so they cannot shorten the kernel,
  driver and session-manager work before the logon screen, which is where the
  time goes.
- **Not measured:** desktop readiness after logon and the in-guest scripts in
  `guest/`. The Administrator password is unknown, so no session was opened.

Screenshot interval was 60 s in runs G and I2 and 120 s in run H, so screen
points are ±60 s. Logs and shots are in `/tmp/w11/` (`run-h.log`, `h-shots/`,
`run-g.log`, `g-shots/`, `run-i2.log`, `i2-shots/`).

#### Guest account and sign-in: runs U, V and W

**Result:** the local account `Lunamix` (password `lunamix123`, Administrators)
exists, but no sign-in reaches a desktop. Windows does not create the user
profile: there is no `C:\Users\Lunamix` folder and no SID key in `ProfileList`.

The account was made from a SYSTEM command prompt, opened with `win+U` at the
lock screen after `utilman.exe` was swapped for `cmd.exe` offline. The prompt is
slow (20-60 s per command).

| Command | Answer |
| --- | --- |
| `net user Lunamix lunamix123` | The command completed successfully. |
| `net localgroup Administrators Lunamix /add` | The command completed successfully. |
| `net user Lunamix` | Account active Yes, Password required Yes, `*Administrators *Users`, Last logon Never |

Sign-in attempts (`wasm/oobe.mjs` mouse and keys, the password typed one
character at a time, 10 dots before Enter):

| Run | Attempt | From Enter to result | What the screen showed |
| --- | --- | --- | --- |
| U | `Lunamix`, 14:23:54 | Welcome 51 s, dialog 171 s | "The specified domain either does not exist or could not be contacted.", then the sign-in screen |
| V | `Lunamix`, 15:29:52 | about 20 s | the "Lunamix" spinner, then the lock clock; no error text, no desktop |
| V | `Administrator` (`win+U`) | about 20 s | spinner, then the lock clock |
| V | `Lunamix`, 16:01:30 | about 70 s | spinner, then the lock clock |

What the SYSTEM prompt showed after the attempts:

- `dir C:\Users`: `All Users`, `Default`, `Default User`, `desktop.ini`,
  `Public`. No `Lunamix` folder.
- `reg query ...\ProfileList`: only `S-1-5-18`, `S-1-5-19`, `S-1-5-20`. No key
  for the user SID.
- `C:\Users\Default` holds the full template (NTUSER.DAT, AppData, Desktop...).
- `C:\Users` ACL: SYSTEM and Administrators full, Users and Everyone read.
- `net start`: 13 services only (CoreMessagingRegistrar, DcomLaunch,
  DeviceInstall, DispBrokerDesktopsvc, FontCache, LSM, NetSetupSvc, PlugPlay,
  Power, ProfSvc, RpcEptMapper, RpcSs, SystemEventsBroker). `UserManager`,
  `EventLog`, `StateRepository`, `Themes`, `Schedule` and `CryptSvc` do not run.
- `net start UserManager`: started successfully. `runas /user:Lunamix cmd`
  then asks for the password and stops with `RUNAS ERROR: ... 5: Access is
  denied.` The password is accepted; the logon is refused.
- `net start EventLog`: "The EventLog service could not be started." (3523) and
  `wevtutil` answers "The RPC server is unavailable." The event log gives no
  cause.

**Guest clock offset:** the guest clock is ahead of the host and runs fast.
`net user` showed 7:26:10 PM at host 14:36 (+4 h 50 min); the lock screen showed
8:28 PM at host 15:30 (+4 h 58 min) and 9:00 PM at host 16:03 (+4 h 57 min).
So it gains about 8 min per hour (about 15 %). The date is the same (Saturday,
December 19).

#### Run W: Administrator, auto-logon, and the same error

Run V ended at 16:44 with a hung logon screen: keys were still read by the
guest, but no key or click changed the screen. Run W started at 16:44:18 from
a copy of the run V overlay (`w11-disk.overlay.ovlW`).

**Services from the SYSTEM prompt** (run W, 17:22-17:41):

| Command | Answer |
| --- | --- |
| `net start UserManager` | started successfully |
| `net start StateRepository` | started successfully |
| `net start CryptSvc` | started successfully |
| `net start LanmanServer` | started successfully |
| `net start LanmanWorkstation` | already started |
| `net start EventLog`, `net start Themes`, `net start Schedule` | could not be started (3523) |
| `net start Netlogon` | could not be started (3534) |

**Built-in Administrator:** `net user Administrator /active:yes` answered "The
command completed successfully."; `net user Administrator` then showed Account
active Yes and `*Administrators`. `net user Administrator Passw0rd123`
answered "The user does not belong to this group." (2237), but the password
was set: the sign-in with `Passw0rd123` went past the password check.

**Sign-in (Administrator, run W):**

| Time (host) | Event |
| --- | --- |
| 17:32:24 | Enter pressed with 11 dots; "Welcome" on screen at 17:32:54 |
| 17:33:2x | dialog "The specified domain either does not exist or could not be contacted." |
| 17:43:34 | second try, after `LanmanServer` started; "Welcome" at 17:43:4x, the same dialog at 17:44:1x |

The error is the same for the built-in Administrator and for `Lunamix`: no
profile folder is made, `explorer.exe` never shows in the process list, and no
desktop comes. The `Lunamix` account was left in place.

**Auto-logon change:** under `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon`
four values were set with `reg add ... /f` (each answered "The operation
completed successfully."): `AutoAdminLogon` = `1`, `DefaultUserName` =
`Administrator`, `DefaultPassword` = `Passw0rd123`, `DefaultDomainName` =
`MINWINPC`. Windows reads these values when the sign-in starts (reboot or log
off); auto-logon was not tested, and the logon it starts fails with the same
dialog.

**Not done in run W:** the trim commands in `guest/` (`show-trim`,
`trim-visuals`, `trim-search`, `trim-services`, `trim-defender`) need an
elevated prompt in an open session; they were run as SYSTEM from the utilman
console in run X (next section). Overlays: `/tmp/w11/w11-disk.overlay.ovlQ`
(end of run U), `w11-disk.overlay.ovlR` (end of run V), `w11-disk.overlay.lunamix`
(run V at 16:12), `w11-disk.overlay.admin-autologon` (run W at 17:47:
Administrator active, its password set, and the auto-logon values set) and
`w11-disk.overlay.trims-by-system` (run X at 19:12, after the trims below).

#### Run X: Path A and Path B, trims as SYSTEM

Run W ended jammed: `explorer.exe` started as SYSTEM showed no desktop, and
new processes hung. Run X started at 18:07:10 from a copy of the run W
overlay (`w11-disk.overlay.ovlX`). The display stayed black (6002-byte shot)
until a Shift press at 18:44:01; the lock screen showed at 18:44:2x, so the
boot took about 37 min.

**Path A: does the guest think it is domain joined?** Queries from the
SYSTEM prompt (run W, before the reboot):

| Query | Answer |
| --- | --- |
| `net config workstation` | System error 1312. A specified logon session does not exist. |
| `nltest /sc_query:MINWINPC` | DNS server not authoritative for zone. |
| `HKLM\...\Winlogon\DefaultDomainName` | `MINWINPC` (set in run W) |
| `HKLM\SYSTEM\CurrentControlSet\Services\Netlogon` | Start = 3 (manual); `Parameters` has only DisablePasswordChange, MaximumPasswordAge, Require*, Seal*, Sign*, Update, ServiceDll - no join values |
| `HKLM\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters` | `Domain` = REG_SZ (empty); no `NV Domain` |

So there is no join state to clear. Run X started from the overlay with the
run W auto-logon values, and the logon was tried again:

| Time (host) | Event |
| --- | --- |
| 18:46:2x | sign-in screen for `Administrator` |
| 18:46:4x - 18:47:1x | auto-logon attempt (no key, no click): spinner under `Administrator`, about 25 s, then the lock screen. No dialog, no desktop |
| 18:49:1x - 18:49:4x | `Passw0rd123` typed into the focused password box: spinner, about 20 s, then the lock screen. No dialog, no desktop |

In run W the two `Administrator` attempts (password + Enter) got as far as
"Welcome" and then the domain dialog; in run X both attempts dropped back
to the lock screen before "Welcome". No profile folder and no `explorer.exe`
in either run. So no interactive account signs in, and Path A did not change
that.

**Path B: trims as SYSTEM (no `explorer.exe`).** At the lock screen 18:50:24:
`left`, then `win+U`; the utilman console (`C:\Windows\System32>` prompt)
showed at 18:52:3x. Commands were typed at the prompt and every answer below
is read from the console screen.

Before and after (`sc qc <svc> | findstr /i START_TYPE` and `reg query`):

| Item | Before | After |
| --- | --- | --- |
| `WSearch` START_TYPE (trim-search) | 4 DISABLED | 4 DISABLED |
| `Spooler` START_TYPE | 4 DISABLED | 4 DISABLED |
| `bthserv` START_TYPE | 4 DISABLED | 4 DISABLED |
| `BTAGService` START_TYPE | 4 DISABLED | 4 DISABLED |
| `BluetoothUserService` START_TYPE | 4 DISABLED | 4 DISABLED |
| `wuauserv` START_TYPE | 4 DISABLED | 4 DISABLED |
| `UsoSvc` START_TYPE | 4 DISABLED | 4 DISABLED |
| `SysMain` START_TYPE | 4 DISABLED | 4 DISABLED |
| `DiagTrack` START_TYPE | 4 DISABLED | 4 DISABLED |
| `WinDefend` START_TYPE | 3 DEMAND_START | 3 DEMAND_START |
| `HKLM\SOFTWARE\Microsoft\Windows Defender\Real-Time Protection` /v DisableRealtimeMonitoring | not found | REG_DWORD 0x1 |
| `HKLM\SOFTWARE\Policies\Microsoft\Windows Defender\Real-Time Protection` /v DisableRealtimeMonitoring | not found | REG_DWORD 0x1 |
| `HKCU\...\Explorer\VisualEffects` /v VisualFXSetting | not queried | REG_DWORD 0x2 |
| `HKCU\Control Panel\Desktop` /v MenuShowDelay | not present | REG_SZ 0 |
| `HKCU\Control Panel\Desktop` /v DragFullWindows | REG_SZ 1 | REG_SZ 0 |
| `HKCU\Control Panel\Desktop\WindowMetrics` /v MinAnimate | not queried | REG_SZ 0 |
| `HKCU\...\Explorer\Advanced` /v TaskbarAnimations | not queried | REG_DWORD 0x0 |
| `HKCU\...\Explorer\Advanced` /v ListviewAlphaSelect | not queried | REG_DWORD 0x0 |
| `HKCU\...\Explorer\Advanced` /v ListviewShadow | not queried | REG_DWORD 0x0 |
| `HKCU\...\Themes\Personalize` /v EnableTransparency | not queried | REG_DWORD 0x0 |

What each trim did:

- **show-trim (before):** the nine services above were already `4 DISABLED`
  from the offline trim and `WinDefend` was `3 DEMAND_START`; both Defender
  `DisableRealtimeMonitoring` values were absent; `DragFullWindows` was `1`
  and `MenuShowDelay` was not in the key.
- **trim-visuals:** the eight HKCU values of `guest/trim-visuals.ps1` were set
  with `reg add ... /f`; each answered "The operation completed
  successfully." `HKCU` here is the SYSTEM profile (`S-1-5-18`), the only
  hive in use from the console: no user profile exists. `HKU\.DEFAULT` was
  not touched.
- **trim-search:** `WSearch` was already disabled; no change.
- **trim-services:** the nine services were already disabled and none runs;
  the `sc config ... start= disabled` loop was not needed. (No stop loop was
  run.)
- **trim-defender:** both `DisableRealtimeMonitoring` values were set to 1
  (the policy key was created); `sc config WinDefend start= disabled`
  answered "[SC] ChangeServiceConfig FAILED 5: Access is denied." - the
  service is protected, as in the offline trim. `Set-MpPreference` and
  `Get-MpComputerStatus` were not run, so the effective Defender state is not
  measured.
- **show-trim (after):** the `sc qc` and `reg query` values in the After
  column above. No PowerShell `show-trim.ps1` was run (the console has no
  PowerShell session).

Final overlay: `/tmp/w11/w11-disk.overlay.trims-by-system` (copy of run X
saved at 19:10:12, before the run was lost at about 19:13; MD5
`1699540a799e3659867ad895f8e10372`, same as `ovlX`).

`wasm/kprobe.mjs` reads the kernel's own bookkeeping during a boot (module list,
guest clock from `KUSER_SHARED_DATA`, and every System thread with the return
addresses on its stack). What it shows at that stall:

* the guest clock is healthy: `TickCount` +98 and `InterruptTime` +1.53 s in
  1.5 s, so the guest runs in real time and the clock helper is not the limit;
* the module list reaches 147 entries by 190 s and 187 by 320 s, and the **last
  entry is a driver that is still being loaded**: base 0, size 0, empty name,
  and no `LDR_DATA_TABLE_ENTRY` strings yet. So a load is in flight, not
  finished. The count is not the same in every run, so a sample at 200 s can
  look like a stop when the boot is only slow;
* kernel phase 1 does end: at 320 s `nt!PnPBootDriversInitialized` is 1 and the
  `Phase1Initialization` thread has left the thread list. That takes about
  320 s, more than the 200 s the earlier runs waited, which is why an earlier
  note called this a stall;
* until then the boot thread is alive and its stack has 116 return addresses. It
  is inside a boot driver image load: `IofCallDriver`, `Ntfs.sys`,
  `FLTMGR.SYS`, `WdFilter.sys`, `fileinfo.sys` and `CI.dll` (image validation)
  frames are on it. In one sample `KTHREAD.State` was 2 (running) with
  `WaitReason` 0x9; in an earlier sample the same thread was in `KiSwapContext`
  -> `KiCommitThreadWait` -> `KeWaitForGate`. So it moves between running and
  waiting, and the load it is in has not finished at the time of the sample;
* the session manager does start (`smss.exe`, PID 404) and so do `csrss`, `wininit`,
  `winlogon`, `services`, `lsass` and `dwm`; the remaining System threads are
  normal workers (ACPI power threads, `ExpWorkerThread`, WDF/`volmgr`, `dxgkrnl`,
  zero-page threads).

The probe now takes every field position from `ntkrnlmp.pdb`:
`wasm/ktypes.mjs _KTHREAD` prints them. The thread list link is
`ETHREAD.ThreadListEntry +0x2F8`, the stack top is `KTHREAD.InitialStack +0x28`
and the saved stack pointer is `KTHREAD.KernelStack +0x58`. Earlier versions
guessed these offsets and kept reading heap pages instead of stack frames.

The boot is therefore not stuck at a call: it keeps moving, one process at a time,
and the screen stays on the boot logo while Windows works through its setup pass.
The probe reads the process list on every report now, so `smss.exe`, `csrss.exe`,
`wininit.exe`, `winlogon.exe`, `services.exe` and `explorer.exe` are checked by
name, and the stack range it reads is printed per thread
(`StackLimit..StackBase`, with `KernelStack` used only as a check).

Guest memory is read with `emulator.read_memory`, not `cpu.mem8`: with the CPU
worker the page thread only sees a stale copy, and during the first seconds of a
boot every read comes back empty, so the module keeps trying and only falls back
to direct memory after 20 s of empty answers. `?hvclock=0` disables it, and
`window.__hvclock.state` in the page shows `phys`, `armed`, `flag`, `ticks` and
`bug`.

#### Run Y: boot after the trims (MEM_MB=3072)

Run Y is the real boot after the run X trims. It started at 13:16:25 (log
0.0 s) from a copy of `w11-disk.overlay.trims-by-system`
(`w11-disk.overlay.ovlY`), `MEM_MB=3072`, `PAGEFILE_DISK=none`, a screenshot
every 20 s and a process probe every 15 s. Trims on at boot: the nine disabled
services (already held from the offline trim) and the run X registry values
(eight visual-effect values in the SYSTEM hive, `DisableRealtimeMonitoring` =
1 in both Defender keys; `WinDefend` is still `3 DEMAND_START`).

| Item | Before trim: run W | After trim: run Y |
| --- | --- | --- |
| `MEM_MB` | 3072 | 3072 |
| Trims on | none | trim-visuals, trim-search, trim-services, trim-defender (as SYSTEM, run X) |
| Overlay at start | copy of the run V overlay | copy of `trims-by-system` |
| Boot: log 0.0 s to first lock-screen picture | 2062.7 s = 34 min 23 s (shot-104, 17:18:40) | 1507.1 s = 25 min 07 s (shot-107, 13:41:32) |
| Logon | `Administrator` + password: "Welcome" about 30 s, then the domain dialog; tries at 17:32:24 and 17:43:34 | not reached: no sign-in screen showed; the screen stayed on the lock picture from 13:41:32 to 14:01:33 |
| Time to a usable desktop | not reached, not measured | not reached, not measured |
| Errors on screen | "The specified domain either does not exist or could not be contacted." | none shown |
| Desktop / `explorer.exe` | no `explorer.exe`, no profile folder | probes at 1703.8 s and 1718.8 s: 23 and 20 processes with `LogonUI.exe` and `dwm.exe`, no `explorer.exe`; probes 2173-2694 s: 20-21 processes, no `explorer.exe` |

**What run Y showed** (`/tmp/w11/run-y.log`, `y-shots/`, `y-mon.log`):

- Boot screen (logo and black, 6-15 kB shots) until 1486.8 s (shot-106,
  11,338 B); the lock picture came at 1507.1 s (shot-107, 714,685 B, clock
  6:40 "Monday, December 21").
- Lock picture (713-715 kB) or a black screen (6002 B) in every shot to the
  end. No sign-in screen, no "Welcome", no dialog, no desktop. One partial
  frame at 13:51:33 (178,110 B) showed the lock picture redrawing.
- The monitor appended `press shift,wait 3000,shot` to `keys-y.txt` each time
  the last shot was 6002 B (20 lines). Five Shift presses start Sticky Keys;
  `sethc.exe` (the `cmd` replacement) was in the process list at 1253.7 s and
  at 2604-2694 s. No console showed on the screen, so no prompt could be used.
- The run ended at 2712.6 s (host about 14:01:40) when the host computer went
  offline. The overlay was saved at 2703.6 s (1339476 blocks, 338.3 MiB) in
  `w11-disk.overlay.ovlY`. `w11-disk.overlay.trims-by-system` is unchanged.

**Comparison and trims kept**

- Boot to the lock picture: 34 min 23 s without the trims (run W) and 25 min
  07 s with them (run Y), 9 min 16 s earlier. Run X (booted without the run X
  registry values, from the run W overlay) stayed black until a Shift press at
  18:44:01 and showed the lock screen at 18:44:2x, 37 min 15 s after its
  start - an upper bound on when the lock screen came.
- This is not a trim measurement: one run per state, two different starting
  overlays, and run W started from the overlay of the jammed run V. No single
  trim shows a measured gain.
- **Trims kept:** none on the strength of a gain. The nine service disables
  (`WSearch`, `Spooler`, `bthserv`, `BTAGService`, `BluetoothUserService`,
  `wuauserv`, `UsoSvc`, `SysMain`, `DiagTrack`) were already in the overlay
  before runs W, X and Y and still hold at `4 DISABLED`; the earlier offline
  trim measured no boot gain from them either.
- **No measured gain:** `trim-search` and `trim-services` (all nine services
  were `4 DISABLED` before and after run X: no change); `trim-defender`
  (`WinDefend` stayed `3 DEMAND_START`, the `sc config` was refused with
  Access denied, and the two `DisableRealtimeMonitoring` = 1 values were
  written but the effective Defender state was not measured because no
  PowerShell prompt could be opened); `trim-visuals` (the eight values were
  written to the SYSTEM profile `S-1-5-18` only; there is no user profile or
  session, so their effect on the desktop could not be measured).
- **Not measured:** time from logon to a usable desktop and the logon time in
  run Y - no account signs in, and run Y did not reach a sign-in screen.
- **Saved overlay:** `w11-disk.overlay.trims-by-system` is the run X end state
  (copy of `ovlX`, MD5 `1699540a799e3659867ad895f8e10372`). It contains the
  run X registry writes; `w11-disk.overlay.admin-autologon` is the run W end
  state from before them.

#### Runs Z, Z2, Z3: finish setup offline, and the 0x7E crash

**Why.** Run W and run U reached "Welcome" and then showed "The specified
domain either does not exist or could not be contacted." No account has
reached a desktop. The guest registry still had the image in its setup state:
`HKLM\SYSTEM\Setup` held `SystemSetupInProgress=1`, `OOBEInProgress=1`,
`SetupPhase=4`, `CmdLine="oobe\windeploy.exe"`,
`Status\SysprepStatus\GeneralizationState=4`, and `SOFTWARE` held
`Setup\State\ImageState="IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE"`. That is an
image that was generalized and never finished its first-boot specialize pass.

**The offline patch** (`/tmp/w11/patch-oobe.mjs`, same hive reader as
`wasm/offline-trim.mjs`) changes only values that already exist, in place:
SystemSetupInProgress 1 -> 0, OOBEInProgress 1 -> 0, SetupPhase 4 -> 0,
CmdLine "oobe\windeploy.exe" -> "", GeneralizationState 4 -> 7,
ImageState -> "IMAGE_STATE_COMPLETE", SkipRearm 0 -> 1. A byte diff of the
hives before and after shows only those bytes changed; the base block
sequence numbers and checksum are the same as before. `State.ini`
(`Windows\Setup\State\State.ini`) is not on the disk, so it was not changed.

| Run | Overlay at start | What the real run showed |
| --- | --- | --- |
| Z | copy of `w11-disk.overlay.trims-by-system` (run X save) + patch | Kernel found at 91 s (host slow). The Windows boot manager never drew its spinner. The screen showed `SYSTEM THREAD EXCEPTION NOT HANDLED (0x7E)` at 188 s (18:55:12, shot-009). After the reset the firmware stuck on the TianoCore "starting Boot0001" screen: 0 new disk blocks and no write for 45 min. Killed at 19:45. |
| Z2 | copy of `w11-disk.overlay.ovlY` (idle lock-screen snapshot, 13:16-14:01) + same patch | Booted normally: TianoCore, boot manager spinner, boot spinner, blue-logo screen. The Node process died at 526 s (19:53:44) with no message (host slow: kernel found at 79.7 s). The overlay save at 505 s (19:51:07) was kept as `ovlZ2`. |
| Z3 | copy of `ovlZ2` | Booted again (kernel found at 46 s). The session came up: 21 processes with `LogonUI.exe` (488) and `dwm.exe` (424) at 1192 s (20:21:45). Screen: boot spinner 1244-1304 s, black (6002 B) from about 20:14. `Shift` at 20:30:20 woke the display; it then showed the arc spinner on black, frames changing, for 14 min. `left` at 20:34:40 and `Ctrl+Alt+Del` at 20:43:02 changed nothing. No lock picture and no sign-in screen in 42 min. Killed at 20:44; the last save is `ovlZ3`. |

The 0x7E crash in run Z was in the kernel start (169-190 s, processes
`System`, `Registry`), before `smss.exe` and before any setup value is read;
the same patch on the `ovlY` snapshot (run Z2) booted past that point. So the
crash points at the run X save (`trims-by-system`, 10,912 more dirty blocks
than the copy run Y started from, saved while run X was still running), not at
the patch values. Run Z3 then showed that the patch state does not by itself
reach the lock screen in the time run Y needed (25 min): it sits at the arc
spinner.

**Overlays saved (all under `/tmp/w11/`):** `w11-disk.overlay.ovlY` (MD5
`3193322ce395e84861a0412978630a95`, run Y end: lock screen up, trims on,
idle; the best base so far), `ovlZ2` (run Z2 at 505 s, `ovlY` + patch),
`ovlZ3` (run Z3 at kill time), `ovlD` (run D, live).

#### Run D: lock screen, sign-in screen, and the Win+U console (from `ovlY`, no setup patch)

Run D started at 20:45:17 from a copy of `ovlY` (no setup patch),
`MEM_MB=3072`, `PAGEFILE_DISK=none`. The host was busy (Discord, a browser
and other apps), so the boot was slower than run Y.

| Time (host) | Event |
| --- | --- |
| 20:45:17 | start |
| 20:48:08 - 21:01:33 | TianoCore and boot manager splash (14.8 kB shots) |
| 21:02:12 - 21:15:13 | arc spinner on black (6.2-6.5 kB shots) |
| 21:15:33 | black screen (6002 B), 19-20 processes, `LogonUI.exe` and `dwm.exe` in the list |
| 21:28:40 | `Shift` pressed; the lock picture showed at 21:29:44 (shot-133, 714,603 B) |
| 21:29:44 - 21:32:25 | `left` four times: lock picture, then the same picture without the clock (709,655 B), then the sign-in screen at 21:32:25 (shot-145, 633,760 B: Administrator tile, password box focused, tiles Administrator and Lunamix) |
| 21:33:24 - 21:34:58 | `Win+U` pressed: the password box goes away (tile-only screen, 629,384 B), then the lock picture returns (714,399 B). No dialog, no desktop. The tile-only screen is the same as the one after a password submit in run X (18:49:14); the Winlogon key has no auto-logon values (see the offline checks below), so the cause is not known |
| 21:35:25 - 21:45:58 | `left` and `Win+U` at the lock screen: sign-in screen, then the tile-only screen for about 5 min, then the lock picture at 21:45:19, then the utilman console window at 21:45:58 (shot-195, 419,417 B, title `C:\Windows\System32\utilman.exe`) |
| 21:45:58 - 21:52 | the console window is black with a cursor at the top left; the `C:\Windows\System32>` prompt is not drawn. `echo ok` + Enter (twice) and `dir` + Enter changed nothing. A mouse click at 21:49:07 put the pointer on the title bar, and at 21:50:58 the window went full screen; the text area stayed black and `echo ok` + Enter again changed nothing |

| 21:53:57 - 21:54:07 | `echo ok > C:\w11ok.txt & wevtutil qe Security /c:5 /rd:true /f:text > C:\w11sec.txt` typed into the console, then Enter |
| 21:54:30, 21:57:29, 22:00:31 | overlay saves: `C:\w11ok.txt`, `C:\w11sec.txt` and `C:\Windows\System32\w11ok.txt` are not on the disk. The commands did not run |
| 21:59:36 - 21:59:38 | `echo ok>w11ok.txt` typed, then Enter: the screen goes black (6002 B) = display sleep; from 22:03:35 it is black with the pointer (6346 B) |
| 22:03:35 - 22:03:59 | `escape` and `shift` pressed: the screen wakes and shows the two console windows with text (see below) |

A copy of the run D overlay at 21:51 is `/tmp/w11/w11-disk.overlay.runD`
(429,891,169 bytes): lock screen reached, sign-in screen shown, three
`Utilman.exe` + `conhost.exe` pairs running, console window on screen. A
second copy at 22:04 is `/tmp/w11/w11-disk.overlay.runD2` (430,039,009 bytes;
black screen with the pointer).

**Console: the screen was asleep, not the console.** The black screen was the
display sleep state. A key press (`escape`, `shift` at 22:03:35) showed, at
22:03:59, two console windows with text: the maximized `utilman.exe - dir`
window with the output of the earlier `dir` command (it scrolled for about
7 min) and a second `utilman.exe` window with the banner and the
`C:\Windows\System32>` prompt. The typed line was held in the buffer and ran
when `dir` ended. So: the click into the window was not needed; the `.\` and
Enter presses plus the key to wake the screen were enough. The display sleeps
after about 5 min without input and a key press wakes it.

Commands and results (read from the 22:12:28 and 22:15:33 overlay saves):

| Command | Result |
| --- | --- |
| `echo ok>w11ok.txt` | `C:\w11ok.txt` = 4 bytes ("ok") |
| `wevtutil qe Security /c:8 /rd:true /f:text > C:\w11sec.txt & echo ok>C:\w11ok.txt` | screen: "Failed to open event query. The RPC server is unavailable."; `C:\w11sec.txt` = 0 bytes. The Windows Event Log service does not run, so the Security event log cannot be read (and the `Logs` folder is empty: 0 entries in the overlay reader) |
| `dir C:\Users > C:\w11usr.txt` | `C:\Users` holds only `Public`: no `Administrator` and no `Lunamix` profile folder |
| `sc query EventLog > C:\w11el.txt`, `net start EventLog > C:\w11el2.txt`, `net user > C:\w11nu.txt` | the three files were made (276, 88 and 286 bytes) but hold zeros only; no answer was read |

**Offline checks of `ovlY` and `ovlD` (registry, SAM, SECURITY, files):**

| Check | Value in `ovlY` and `ovlD` |
| --- | --- |
| `Winlogon` (`SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon`) | `AutoAdminLogon` absent; `DefaultUserName` = ""; `DefaultDomainName` = ""; `CachedLogonsCount` = "10"; `ForceUnlockLogon` = 0. No auto-logon is configured |
| Group Policy keys (`Policies\Microsoft\Windows\System`, `...\NetworkProvider`, `Policies\Microsoft\Windows NT\CurrentVersion\Winlogon`) | present, no values: no policy names a domain. `Microsoft\Windows\CurrentVersion\Policies\System` holds the normal UAC values only |
| `ProfileList` | only `S-1-5-18`, `S-1-5-19`, `S-1-5-20`. No key for `S-1-5-21-641161719-2719571389-1104158424-500` (Administrator) or `-1000` (Lunamix); no `C:\Users\Administrator` and no `C:\Users\Lunamix` folder on the disk |
| `LogonUI` (`Authentication\LogonUI`) | `SelectedUserSID` = `S-1-5-21-641161719-2719571389-1104158424-500` |
| `SECURITY\Cache` | `NL$1` to `NL$10` (168 bytes each) and `NL$Control`: 10 cached domain logon entries |
| `SECURITY\Policy` | `PolAcDmN` = `MINWINPC` (= `ComputerName`); `PolAcDmS` = `S-1-5-21-641161719-2719571389-1104158424`; `PolPrDmN` and `PolPrDmS` absent |
| `SAM\Domains\Account\Users\Names` | local accounts `Administrator` (RID 500), `Lunamix` (1000), `Guest` (501), `DefaultAccount` (503), `WDAGUtilityAccount` (504) |
| `ControlSet001\Control\Lsa` | `LimitBlankPasswordUse` = 1, `NoLmHash` = 1; `MSV1_0`: `NtlmMinClientSec` = `NtlmMinServerSec` = 536870912 (0x20000000) |
| `Services\Netlogon\Parameters` | `RequireSignOrSeal` = 1, `RequireStrongKey` = 1, `DisablePasswordChange` = 0 |

The registry and SAM data do not explain the logon failure ("Welcome" then
"The specified domain either does not exist or could not be contacted."): the
accounts are local SAM accounts, no policy names a domain, and no auto-logon
is configured. The Security event log was not read.

#### Run D, 22:17 - 22:31: service queries, and a guest hang

| Time (host) | Command | Result |
| --- | --- | --- |
| 22:17:33 - 22:21:29 | `(sc query RpcSs & sc query DcomLaunch & sc query EventLog & sc query ProfSvc & sc query UserManager & sc query StateRepository & sc query LanmanWorkstation) > C:\t1.txt 2>&1` | `C:\t1.txt` (1,957 bytes): `RpcSs`, `DcomLaunch`, `EventLog`, `ProfSvc` = `4 RUNNING`; `UserManager` = `1 STOPPED`; `StateRepository` = `1 STOPPED`. The `LanmanWorkstation` query did not finish |

The guest then hung: the clock interrupt count in the emulator log stopped at
22:19:06 (200,000 interrupts), the screen froze at 22:19:18 (47,330 B shot),
and the process list still held two `sc.exe` plus `net.exe` and `net1.exe`.
Eleven minutes of waiting changed nothing. The run was stopped at 22:31 (node
pid 7936); the last overlay save is 22:30:29 (copy:
`/tmp/w11/w11-disk.overlay.ovlD-end`, 430,347,361 bytes).

So at 22:20 `EventLog` was `RUNNING` (the earlier `wevtutil` failure with "The
RPC server is unavailable" was at about 22:08, before `net start EventLog` ran
at about 22:15), `RpcSs` and `ProfSvc` were `RUNNING`, and `UserManager` and
`StateRepository` were `STOPPED`. The results of `net start UserManager` and
`net start StateRepository` were not read (no file before the hang).

**Run D numbers:** boot to lock picture 44 min 27 s (20:45:17 to 21:29:44) at
3072 MiB on a busy host; lock picture to sign-in screen 2 min 41 s; sign-in
screen to tile-only screen 1 min 23 s; tile-only screen to lock picture
1 min 10 s; no account reached a desktop; no error dialog text was shown.

#### Run E: offline auto-logon values (started 22:34)

From a copy of `runD3` (`/tmp/w11/w11-disk.overlay.ovlE`) four REG_SZ values
were added offline to `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon`
with `/tmp/w11/addval.mjs` (new cells from zero-filled free cells;
`DefaultUserName` and `DefaultDomainName` held inline 2-byte empty data and
got new data cells): `AutoAdminLogon` = `1`, `DefaultUserName` = `Lunamix`,
`DefaultPassword` = `lunamix123`, `DefaultDomainName` = `MINWINPC`. All four
read back from the overlay as written (28 values in the key). Run E started at
22:34 with `MEM_MB=3072`, `PAGEFILE_DISK=none`, `SAVE_EVERY=180`, no keys at
first. Log and shots: `/tmp/w11/run-e.log`, `/tmp/w11/e-shots/` (one shot per
20 s).

| Point (emulator log / shot sizes) | Run E |
| --- | --- |
| `ntoskrnl` found / clock timer armed | 59.0 s / 75.4 s |
| firmware splash and boot manager (~14.7-15.0 kB shots) | to about 250 s |
| arc spinner (6.2-6.5 kB shots) | about 260-540 s |
| 20 processes, `LogonUI.exe` 324, `dwm.exe` 8 | from 545.6 s |
| black screen (6002 B shots) | about 560-650 s, then from about 800 s |
| "Please wait" (7.5-8.8 kB shots) | about 660-790 s |

One `Shift` press at 1638.2 s was read by the guest (key buffer 2 -> 0), but
the log stopped at 1652.8 s and the emulator process was gone: the host
computer had disconnected. No lock screen, no sign-in screen and no desktop
were seen. The last overlay save is 23:01:23 (`/tmp/w11/w11-disk.overlay.ovlE`,
434,508,006 bytes). `C:\Users` in that overlay holds only `All Users`,
`Default`, `Default User`, `desktop.ini` and `Public`: auto-logon made no
`Lunamix` profile folder.

#### Run E2: auto-logon gave no desktop; sign-in screen, console, and services

Run E2 started at 11:24:02 on December 23 from a copy of `ovlE`
(`/tmp/w11/w11-disk.overlay.ovlE2`) with the same settings. Keys went to
`/tmp/w11/keys-e2.txt`, shots to `/tmp/w11/e2-shots/`, log to
`/tmp/w11/run-e2.log`.

| Time (host) | Event |
| --- | --- |
| 11:24:02 | start |
| 132.1 s / 164.3 s | `ntoskrnl` found / clock timer armed |
| 11:31:26 - 11:31:57 | `autochk.exe` (PID 436) ran before Windows started |
| 11:41:35 | black screen (shot-052, 6002 B); 20 processes with `LogonUI.exe` 448 and `dwm.exe` 488 from 970.1 s |
| 11:48:18 | `Shift` pressed (1455.9 s) |
| 11:50:02 | lock picture (shot-080, 713,962 B) |
| 11:53:09 | `left` pressed (1747.0 s); lock picture without the clock (shot-092, 709,655 B) at 11:53:44 |
| 11:54:44 | `left` pressed (1841.7 s); sign-in screen (shot-098, 633,760 B) at 11:55:38: `Administrator` selected with the password box, `Lunamix` below |
| 11:56:35 - 12:03:04 | `Win+U` (1972.2 s), then `left` + `Win+U` (2071.1 s, 2074.4 s): tile-only screens (629-632 kB); utilman console window at 12:03:04 (shot-127, 460,205 B; 419,727 B at 12:04:24) |

**Auto-logon gave no desktop.** With `AutoAdminLogon=1` and the four Winlogon
values in the overlay, the boot ended on the lock picture, then the sign-in
screen. No `Welcome` screen, no error dialog and no `explorer.exe` were seen.
The process list at 12:36-12:42 held 26 processes: the 20 from boot plus
`Utilman.exe` 1968 and 964, `conhost.exe` 2004 and 1296, `svchost.exe` 1904
and `notepad.exe` 1804.

**The console.** Two `utilman.exe` (a copy of `cmd.exe`) + `conhost.exe` pairs
were running. Keys typed into the unfocused console window did not arrive (it
stayed on `utilman.exe - C:\u1.txt`); after a mouse click into the other
window, commands worked. Both consoles print at startup: "The system cannot
find message text for message number 0x2350 in the message file for
Application." and "Not enough memory resources are available to process this
command." `ver` printed the same 0x2350 text. Files written with `>` hold text
on screen with `type`, but the overlay reader returns zeros for them, so the
answers below were read from the screen shots.

| Command | Screen answer |
| --- | --- |
| `sc qc UserManager` | `[SC] QueryServiceConfig SUCCESS`: TYPE 20 WIN32_SHARE_PROCESS, START_TYPE 2 AUTO_START, BINARY_PATH `C:\Windows\system32\svchost.exe -k netsvcs -p`, DEPENDENCIES RpcSs, ProfSvc, SERVICE_START_NAME LocalSystem |
| `net start UserManager` | "The requested service has already been started. More help is available by typing NET HELPMSG 2182." |
| `sc query UserManager` | STATE 4 RUNNING (STOPPABLE, NOT_PAUSABLE, IGNORES_SHUTDOWN), WIN32_EXIT_CODE 0 |
| `sc query StateRepository` | STATE 4 RUNNING (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN), WIN32_EXIT_CODE 0 (shot-284) |
| `net config workstation` | "The LanmanWorkstation service is not started." then "Is it OK to start it? (Y/N) [Y]:" |
| next queued line (`whoami /fqdn >> C:\t2.txt`) | read by that prompt: "This is an invalid response."; `n` + Enter cancelled the prompt |
| `nltest /dsgetdc:MINWINPC` | "DNS server not authoritative for zone." |
| `whoami /fqdn`, `echo %USERDOMAIN%`, `runas` | did not run in run E2: `whoami` was read by the service prompt, and the host disconnected at 12:42 |

So in run E2 `UserManager` and `StateRepository` were `RUNNING` (in run D
they were `STOPPED`), yet the auto-logon still gave no desktop. The emulator
log stopped at 4699.3 s (12:42:21) and the emulator process was gone; the
last overlay save is 12:42 (`ovlE2`, 1,657,380 blocks, 418.3 MiB,
438,613,734 bytes), and the next run continues from it.

#### Trim before/after table (no trim has a measured gain yet)

| Trim | What it changes | State after run X (as SYSTEM) | Measured gain |
| --- | --- | --- | --- |
| `trim-visuals` | 8 HKCU visual-effect values | written to the SYSTEM profile hive only (`S-1-5-18`); no user profile exists | none measured |
| `trim-search` | `WSearch` disabled | was `4 DISABLED` before and after (offline trim) | none |
| `trim-services` | 9 background services disabled | all nine were `4 DISABLED` before and after | none measured; boot 34 min 23 s (run W) to 25 min 07 s (run Y) is two different starting overlays, not one trim |
| `trim-defender` | `DisableRealtimeMonitoring = 1` (policy key) | policy key created; `WinDefend` stays `3 DEMAND_START` | none measured; the effective Defender state was not measured |

### GitHub Pages

Pages serves static files only, which changes three things about this page:

* **No `SharedArrayBuffer`.** Pages cannot send `COOP`/`COEP`, so the machine runs
  single-threaded. Verified in a browser against `NO_ISOLATION=1 node server.js`
  (the flag skips those headers): `crossOriginIsolated: false`,
  `typeof SharedArrayBuffer === 'undefined'`, and the machine still reports
  *Machine running* and executes guest code.
* **100 MB per file, about 1 GB per site.** Range requests are supported, so the
  on-demand reader works, but an image cannot be one file and a big one cannot
  fit at all. `wasm/make-chunks.mjs` splits an image into `part-NNNNN.bin` plus
  `manifest.json`, and `wasm/disk-sw.js` (registered by `boot.js` when the disk
  URL is under `/disks/`) stitches them back into one range-addressable file:

  ```bash
  node wasm/make-chunks.mjs ../vbox/offline/win11.vhd wasm/disks/win11 45
  # then: /wasm/?hda=./disks/win11.img
  ```

  Verified with a 3 MiB pattern image split into 1 MiB parts: ranges at 0, across
  the 1 MiB and 2 MiB boundaries and at the tail all returned `206` with byte
  exact data and the right `content-range`, and a real boot sector read through
  the worker executed at `0x7c19` after the BIOS loaded it at `0x7c00`.
* **A rebuilt image cannot be served from a stale copy.** The parts of a chunked
  disk live in a directory named after a SHA-256 of the whole image -
  `/disks/win11/v<hash>/part-00000.bin` - so every part URL is immutable: the
  worker may cache them forever, and different bytes are always a different URL.
  Only `manifest.json` changes between builds; it is fetched with
  `cache: 'no-store'`, and the worker drops what it holds on every navigation, so
  a reload after a rebuild reads the new version. (`boot.js` registers the
  worker with `updateViaCache: 'none'` for the same reason.) Old `v<hash>`
  directories are left behind unreferenced; `make-chunks.mjs` names them.

  Verified by chunking a 3 MiB boot image, booting it, overwriting the same
  source file with a different boot sector, re-chunking into the same directory
  and reloading the page: the guest executed the **new** sector, fetched from the
  new `v<hash>` directory, with nothing in the old one read.
* **Size.** The runtime is 13 MB, so the page itself is small. The disk is not:
  `win11.vhd` is 15.4 GB and the installation ISO 8.2 GB, against a ~1 GB site
  allowance. **Windows 11 cannot be hosted on GitHub Pages at any chunk size.**
  Options are a guest small enough to fit (Windows 95/98 - both boot in v86 -
  at 100-500 MB) or keeping the page on Pages and serving the image from a host
  that allows large files with CORS and Range.

`wasm/selftest.mjs` boots the same machine in Node, where a background tab's
throttling does not apply, and prints retired instructions:

```bash
node wasm/selftest.mjs                                          # harness
UEFI=1 MEM=4096 node wasm/selftest.mjs ../vbox/win11/win11.vdi 30
TPM=1 UEFI=1 MEM=4096 SHOT=uefi.png \
  node wasm/selftest.mjs ../vbox/win11/win11.vdi 50      # Windows 11 set
```

Under Node the TPM plugin must be passed as a `file://` URL; a plain Windows path
is not a URL and the load fails silently, leaving the machine stopped.

`wasm/v64/` is trimmed to the files the page actually requests: `libv86.mjs`,
`v86.wasm`, `cpu-worker.js`, `v86-bochs-vga.js`, `v86-ne2k.js`, `v86-sb16.js`,
`v86-tpm.js` with `libtpms.wasm` (fetched only with `uefi=1`), `bios/seabios.bin`,
`bios/vgabios.bin`, and the OVMF pair `bios/ovmf-code.fd` and `bios/ovmf-vars.fd`
(fetched only with `uefi=1`); 12.1 MB in total, down from 12.4 MB plus OVMF. The VirtIO/VMware-SVGA adapters and the parallel-CPU worker
were removed because nothing on the page loads them; the set is vendored from
one build (https://v64-2ys.pages.dev/build/) so the JS and WASM versions match.

Disks are **not** downloaded whole. With `async: true` (the page's default for
`?hda=`/`?cdrom=`) v64 reads the image from the server in `fixed_chunk_size`
ranges as the guest asks, caches the blocks it touched, and keeps guest writes
in an in-memory overlay; container formats add `format=auto` (inferred from the
extension) so the block map is parsed by range and guest sectors are mapped to
file offsets. Measured against the real 64 GB / 8.4 GB-on-disk VDI,
`/wasm/?hda=../vbox/win11/win11.vdi` fetched 460 KB in five range requests
(size probe, first 64 KB, the block map at the end of the file, then two mapped
data blocks) and the machine reached "running" - so disk size is not the
blocker any more. 32-bit WebAssembly still caps guest RAM near 4 GB.

## Why Setup ignored the old `unattend/autounattend.xml`

Two independent defects, both now fixed in that file and both avoided by the
VirtualBox path:

1. **Delivery.** It was attached as a QEMU `fat:rw:` vvfat folder behind
   `usb-storage`. Setup never read it - proof: the language pages appeared,
   which an answer file specifying `SetupUILanguage` would have skipped. The
   VirtualBox install, with an equivalent answer file on a synthesized CD,
   skipped those pages immediately.
2. **Wrong image name.** The file asked for `/IMAGE/NAME` =
   `Windows 11 Enterprise`, but this ISO only contains
   `Windows 11 Enterprise Evaluation`, so even if it had been read, image
   selection would have failed. It now uses `/IMAGE/INDEX` = `1`, and it also
   sets `BypassCPUCheck` and `BypassStorageCheck`, which 26H2 checks and the old
   file did not cover.

## Gotchas found on this host

- **vTPM 2.0 hangs this VirtualBox build.** With `--tpm-type 2.0`, Windows PE
  never sets a video mode: the VirtualBox splash spins forever with no disk
  writes. With `--tpm-type none` the guest sets 1024x768 within 15 s. Windows 11
  is still installable because the answer file sets the `LabConfig` bypasses.
- **AHCI needs the host I/O cache.** Without `--hostiocache on` the guest's
  commands time out and `VBox.log` shows `AHCI#0: Port 0 reset` with zero bytes
  transferred, while Setup sits at "Installing Windows" doing nothing. The
  script sets it.
- **Host RAM is the real limit.** 16 GB total with the desktop loaded leaves
  about 1 GB free, and the install then alternates fast bursts with long
  crawls. Closing a browser or Discord, or letting the PC idle, is worth more
  than any VM setting. Also: the VM pauses if the PC sleeps.
- **No TPM, no Secure Boot under QEMU.** Shift+F10 in Setup, run the three
  commands in `setup-bypass.txt`, then Back and Next. They live only in the
  running Setup session.
- Booting the ISO shows "Press any key to boot from CD or DVD" for a few
  seconds; miss it and OVMF falls through to PXE. `press-keys.ps1` spams Space
  over the QEMU monitor to answer it.
- QEMU 11 links SDL3 through the sdl2-compat shim: without `qemu/SDL3.dll` it
  dies with "Failed loading SDL3 library" before binding any port, visible only
  in a message box.
- On q35 the SATA buses are `ide.0`...`ide.5`, not `ahci.0`.

## What is still missing

- **A licence**, if you want the VM permanently: the ISO is Microsoft's official
  Windows 11 Enterprise 26H2 **evaluation**, good for 90 days without a key. It
  cannot be turned into a licensed copy; that needs a retail/Enterprise key or
  your own media. A Pro/Home ISO also works - pass it to either installer.
- A completed install: it runs unattended but this host is slow, so it needs the
  machine left alone for a while. The BIOS/MBR VM for the browser (`win11bios`)
  is built but its install has not been run yet.

## Files

| file | role |
| --- | --- |
| `index.html`, `console.css`, `console.js` | the browser console (static) |
| `novnc/` | noVNC 1.6.0 client bundle |
| `server.js` | static server on 127.0.0.1:8710 |
| `vbox-install.sh` | create the VirtualBox VM + unattended install |
| `run-vbox.sh` | start that VM, forward + bridge VNC to the page |
| `vnc-bridge.js` | dependency-free WebSocket <-> TCP bridge for noVNC |
| `wasm/` | WebAssembly console: vendored v64 runtime, `bootdisk.img`, BIOS answer file |
| `run-vm.sh` | QEMU launcher (disk, UEFI vars, ISO, VNC+WebSocket, monitor) |
| `qemu/` | portable QEMU 11.1 + OVMF firmware + `SDL3.dll` |
| `vbox/win11/` | the VirtualBox VM, its disk (`win11.vdi`) and answer file |
| `iso/` | Windows 11 Enterprise evaluation ISO |
| `unattend/autounattend.xml` | corrected answer file (for reference) |
| `setup-bypass.txt` | TPM/Secure Boot bypass commands |
| `press-keys.ps1`, `type-keys.ps1` | send keys / type text over the QEMU monitor |
