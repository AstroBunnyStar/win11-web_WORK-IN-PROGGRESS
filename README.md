# windows 11 in a browser tab

a real x86-64 pc emulated in WebAssembly, running right in the page. the cpu gets compiled to wasm as it runs ([v64](https://github.com/speedyHKjournalist/v64), an x86-64 fork of v86). no server-side machine, no video stream. this repo is the static site, so it happily lives on github pages.

live page: <https://astrobunnystar.github.io/win11-web_WORK-IN-PROGGRESS/>

with no parameters the page boots `bootdisk.img`, a real BIOS boot sector. it's a self-test: if that comes up, the emulator, BIOS, VGA and keyboard all work.

## windows 11

windows 11 checks for four things, and this build gives it all four:

| what windows wants | how it gets it |
| --- | --- |
| UEFI | OVMF (`uefi=1`, q35 machine) |
| TPM 2.0 | libtpms 0.10.2 compiled to wasm, behind the CRB interface |
| `x86-64-v2` CPU | SSSE3, SSE4.1/4.2, XSAVE |
| 4 GB RAM | 2 GB in wasm plus host-backed RAM above 4 GiB |

the guest disk is **not in this repo**. the installed image is 15.4 GB, and github rejects files over 100 MB (a whole pages site gets about 1 GB). to boot windows, put a disk under `disks/` as content-addressed chunks:

```bash
node make-chunks.mjs win11.vhd disks/win11 45
# then open: ?hda=./disks/win11.img&uefi=1
```

the emulator reads disks with http Range requests, so only the sectors the guest asks for get downloaded. guest writes stay in an in-memory overlay. a service worker (`disk-sw.js`) stitches the chunk files back into one range-addressable disk. chunk urls are namespaced by a SHA-256 of the whole image (`disks/win11/v<hash>/part-NNNNN.bin`), so a rebuilt disk can't come from a stale cached part. only `manifest.json` changes between builds, and it gets fetched with `cache: 'no-store'`.

container formats (VDI, VHD, VHDX, QCOW2, VMDK) get mapped through their block tables, so a raw `.vhd` works as is.

## hosting the disk

the image needs a host that sends `Access-Control-Allow-Origin` and answers http Range requests. Cloudflare R2 is the cheap pick (public bucket on `r2.dev` or your own domain).

1. make a bucket, turn on public access, and add this CORS policy:

   ```json
   [
     {
       "AllowedOrigins": ["https://astrobunnystar.github.io"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["Range", "x-accept-encoding"],
       "ExposeHeaders": ["Content-Range", "Accept-Ranges", "Content-Length", "ETag"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```

   `Content-Range` has to be exposed or the emulator can't tell which bytes each 206 response carries. `x-accept-encoding` has to be allowed too: v64 asks for it (for zstd-compressed disks), and without it every range request fails its preflight.

2. upload the image. `wrangler` refuses objects over 315 MB, so stream it with `rclone`:

   ```bash
   rclone config create r2 s3 provider=Cloudflare \
     access_key_id="$R2_ACCESS_KEY_ID" secret_access_key="$R2_SECRET_ACCESS_KEY" \
     endpoint="https://<account-id>.r2.cloudflarestorage.com"
   rclone copy win11.vhd r2:<bucket>/ --s3-chunk-size 64M --progress
   ```

3. put its public url in `disks.json` and push. the header then shows "Boot Windows 11 (15.4 GB)", which opens `?hda=<url>&uefi=1`:

   ```json
   { "windows11": { "label": "Boot Windows 11 (15.4 GB)", "url": "https://pub-<id>.r2.dev/win11.vhd" } }
   ```

   you can test a url without editing anything by opening `?hda=<url>&uefi=1` directly.

a public bucket means anyone with the url can download the whole windows image. keep it private if that matters.

hosting the disk doesn't move the boot further by itself. the same image attached locally already gets through 1,247 disk reads (106 MB) and then sits in the kernel loop with no more disk or i/o-port traffic. faster hosting only changes how fast those 106 MB arrive.

## status

the v64 runtime in `v64/` boots the installed windows 11 image to the lock screen in the node driver (`oobe.mjs`, run with `MEM_MB=3072`). boot to the lock picture took 25 min 07 s in the last good run (run Y) and 34 min 23 s in run W without the trims. no account has reached a desktop yet: sign-in stops at "Welcome" and then shows "The specified domain either does not exist or could not be contacted."

boot numbers, run logs and the trim before/after table are in [win11-vm/README.md](win11-vm/README.md). no trim has a measured gain yet.

**the page and the machine are real. windows 11 reaches the lock screen, but not a desktop yet.**

## page options

| query | what it does |
| --- | --- |
| `?hda=URL` | attach `URL` as the hard disk (range-read) |
| `?cdrom=URL` | boot from an iso (range-read) |
| `?uefi=1` | OVMF firmware, q35 machine, TPM 2.0, 4 GB, `x86-64-v2` |
| `?mem=8192` | more guest RAM (above 2 GB is host-backed) |
| `?tpm=0` | no TPM |
| `?cpu=x86-64-v1` | baseline CPU profile |
| `?machine=q35` | q35 with SeaBIOS |
| `?async=0` | download the whole image instead of reading ranges |
| `?chunk=1048576` | range size in bytes (default 64 KB) |

## local preview

github pages can't send COOP/COEP, so on pages the machine runs single-threaded. `server.js` sends those headers for a local threaded run and serves byte ranges:

```bash
node server.js          # http://127.0.0.1:8710
```

## files

| path | what it's for |
| --- | --- |
| `index.html`, `boot.js` | the page and the machine config |
| `v64/` | the v64 runtime: `v86.wasm`, libv86, OVMF, SeaBIOS, TPM plugin |
| `bootdisk.img` | 1.4 MB BIOS boot sector used as the self-test |
| `disk-sw.js` | service worker that presents chunk files as one disk |
| `make-chunks.mjs` | splits a disk image into content-addressed chunks |

## credits

made by Lunamix_ (AstroBunnyStar). the v64 runtime is vendored from [speedyHKjournalist/v64](https://github.com/speedyHKjournalist/v64), an x86-64 fork of [v86](https://github.com/copy/v86). windows is microsoft's. no windows image lives in this repo.
