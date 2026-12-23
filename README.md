# Windows 11 in a browser tab

A real x86-64 PC emulated in WebAssembly and running in the page. The CPU is
compiled to wasm while it runs ([v64](https://github.com/speedyHKjournalist/v64),
an x86-64 fork of v86); there is no server-side machine and no video stream.
This repository is the static site, so it can be served from GitHub Pages.

Open the page: the machine boots `bootdisk.img`, a real BIOS boot sector that
proves the emulator, BIOS, VGA and keyboard all work.

## Windows 11

Windows 11 needs four things, and this build provides all four:

| Requirement | Implementation |
| --- | --- |
| UEFI | OVMF (`uefi=1`, q35 machine) |
| TPM 2.0 | libtpms 0.10.2 compiled to wasm, behind the CRB interface |
| `x86-64-v2` CPU | SSSE3, SSE4.1/4.2, XSAVE |
| 4 GB RAM | 2 GB in wasm plus host-backed RAM above 4 GiB |

The guest disk is **not in this repository**. The installed image is 15.4 GB;
GitHub rejects any file over 100 MB and gives a whole site about 1 GB. To boot
Windows, put a disk under `disks/` as content-addressed chunks:

```bash
node make-chunks.mjs win11.vhd disks/win11 45
# then open:  ?hda=./disks/win11.img&uefi=1
```

The emulator reads disks with HTTP Range requests, so only the sectors the
guest actually asks for are downloaded; guest writes stay in an in-memory
overlay. A service worker (`disk-sw.js`) stitches the chunk files back into one
range-addressable file. Chunk URLs are namespaced by a SHA-256 of the whole
image (`disks/win11/v<hash>/part-NNNNN.bin`), so a rebuilt disk can never be
served from a stale cached part; only `manifest.json` changes between builds
and it is fetched with `cache: 'no-store'`.

Container formats (VDI, VHD, VHDX, QCOW2, VMDK) are mapped through their block
tables, so a raw `.vhd` works directly.

## Hosting the disk

The image has to live on a host that sends `Access-Control-Allow-Origin` and
answers HTTP Range requests. Cloudflare R2 is the cheap fit: Standard storage is
$0.015/GB-month with the first 10 GB free and no egress charge, so 15.4 GB costs
about **$0.08/month** (roughly $1/year). Backblaze B2 is comparable (~$0.11/month
before its 10 GB free allowance, free egress up to 3x stored), but its CORS rules
are set on the bucket rather than through the S3 API. Bunny Storage is $0.01/GB
with a $1/month minimum. Wasabi and S3 are more expensive for one object.

1. Create an R2 bucket, enable public access (the `r2.dev` subdomain is fine for
testing, a custom domain for real use), and add this CORS policy:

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

   `Content-Range` must be exposed or the emulator cannot see which bytes each
   206 response carries. `x-accept-encoding` must be allowed: v64 asks for it
   (zstd-compressed disks), and without it every range request fails its
   preflight, which is the first thing this page did when the header was
   missing.

2. Upload the image. `wrangler` refuses objects over 315 MB, so stream it with
   `rclone`:

   ```bash
   rclone config create r2 s3 provider=Cloudflare \
     access_key_id="$R2_ACCESS_KEY_ID" secret_access_key="$R2_SECRET_ACCESS_KEY" \
     endpoint="https://<account-id>.r2.cloudflarestorage.com"
   rclone copy win11.vhd r2:<bucket>/ --s3-chunk-size 64M --progress
   ```

3. Put its public URL in `disks.json` and push. The header then shows
   "Boot Windows 11 (15.4 GB)", which opens
   `?hda=<url>&uefi=1`:

   ```json
   { "windows11": { "label": "Boot Windows 11 (15.4 GB)", "url": "https://pub-<id>.r2.dev/win11.vhd" } }
   ```

   The URL may be tested without editing anything by opening
   `?hda=<url>&uefi=1` directly.

A public bucket means anyone with the URL can download the installed Windows
image; keep it non-public if that matters.

Hosting does not move the boot further. The same image attached locally already
reaches 1,247 disk reads (106 MB) and then sits in the kernel loop with no
further disk or I/O-port traffic, so the transport only changes how fast those
106 MB arrive.

## Status

The v64 runtime in `v64/` boots the installed Windows 11 image to the lock
screen in the Node driver (`oobe.mjs`, run with `MEM_MB=3072`): boot to the
lock picture took 25 min 07 s in the last good run (run Y) and 34 min 23 s in
run W without the trims. No account has reached a desktop yet: the sign-in
stops at "Welcome" and then shows "The specified domain either does not exist
or could not be contacted."

Boot numbers, run logs and the trim before/after table (no trim has a measured
gain yet) are in [win11-vm/README.md](win11-vm/README.md).

**The page and the machine are real; Windows 11 reaches the lock screen but
not a desktop yet.**

## Page options

| Query | Meaning |
| --- | --- |
| `?hda=URL` | attach `URL` as the hard disk (range-read) |
| `?cdrom=URL` | boot from an ISO (range-read) |
| `?uefi=1` | OVMF firmware, q35 machine, TPM 2.0, 4 GB, `x86-64-v2` |
| `?mem=8192` | more guest RAM (above 2 GB is host-backed) |
| `?tpm=0` | no TPM |
| `?cpu=x86-64-v1` | baseline CPU profile |
| `?machine=q35` | q35 with SeaBIOS |
| `?async=0` | download the whole image instead of reading ranges |
| `?chunk=1048576` | range size in bytes (default 64 KB) |

## Local preview

GitHub Pages cannot send `COOP`/`COEP`, so the machine runs single-threaded
there. `server.js` in the main project sends those headers for a local
threaded run and serves byte ranges:

```bash
node server.js          # http://127.0.0.1:8710
```

## Files

| Path | Purpose |
| --- | --- |
| `index.html`, `boot.js` | the page and the machine configuration |
| `v64/` | the v64 runtime: `v86.wasm`, libv86, OVMF, SeaBIOS, TPM plugin |
| `bootdisk.img` | 1.4 MB BIOS boot sector used as the self-test |
| `disk-sw.js` | service worker that presents chunk files as one disk |
| `make-chunks.mjs` | splits a disk image into content-addressed chunks |

The v64 runtime is vendored from
[speedyHKjournalist/v64](https://github.com/speedyHKjournalist/v64).
