# under20MB

**Fast, smart video, image, audio, and file compressor targeting Discord upload limits — strictly under 20 MB.**

`under20MB` pairs a **Material 3 Expressive** desktop app (Electron + React + TypeScript) with a scriptable CLI and a cross-platform hardware-aware FFmpeg engine. By default, outputs are guaranteed strictly under **`20,000,000` decimal bytes** so files pass both decimal `20 MB` and binary `20 MiB` (`20,971,520` B) upload checks without surprise rejections.

---

## Features

- **Strict Target-Size Guarantee:** Defaults to `< 20,000,000` bytes with 1-click presets (**10 MB**, **20 MB** Discord Free (Default), **25 MB**, **50 MB**, and **Custom** `1–1000 MB`). Uses safety margins (`0.965` CPU / `0.94` GPU), container overhead accounting, and up to 4 automatic overshoot-retry passes — never reports success unless `outputBytes < targetBytes`.
- **Three Smart Video Profiles:**
  - **Discord Embed** *(default)* — 2-pass `libx264` (`yuv420p`) + `aac` MP4 with `-movflags +faststart` for universal inline playback across Windows, macOS, Linux, iOS, Android, and Web.
  - **Max Quality** — 2-pass 10-bit `libsvtav1` (`yuv420p10le`, `fast-decode=1`) + `libopus` MP4 for maximum detail per byte on longer clips (with optional strict Apple/iOS AAC compatibility toggle and `libx265` / `libvpx-vp9` overrides).
  - **Fast GPU** — Single-pass hardware acceleration with automatic vendor selection and graceful CPU fallback (`libx264` 2-pass) if no GPU encoder is available.
- **Smart BPPF Resolution & FPS Ladder:** Dynamically calculates Bits-Per-Pixel-Per-Frame (`BPPF`) and steps frame rate (`60 → 30 → 24 fps`) and resolution (`1080p → 720p → 540p → 480p → 360p`, Lanczos scaling, even dimensions, never upscaling) alongside adaptive audio bitrate tiers so long videos stay crisp instead of turning into macroblock soup.
- **Cross-Platform System & Hardware Detector + Auto-Selector:**
  - Introspects OS, CPU threads, RAM, GPU devices, and FFmpeg version, then runs fast parallel 1-frame null-muxer probes (`-f null -`) to verify which hardware encoders actually initialize on the current machine:
    - **NVIDIA NVENC** (`h264_nvenc`, `hevc_nvenc`, `av1_nvenc`)
    - **AMD AMF** (`h264_amf`, `hevc_amf`, `av1_amf`)
    - **Intel QSV** (`h264_qsv`, `hevc_qsv`, `av1_qsv`)
    - **Apple VideoToolbox** (`h264_videotoolbox`, `hevc_videotoolbox`)
    - **Linux VA-API** (`h264_vaapi`, `hevc_vaapi`, `av1_vaapi`)
    - **CPU Software** (`libx264`, `libx265`, `libsvtav1`, `libvpx-vp9`)
  - Caches probe results by SHA-256 hardware + FFmpeg signature (7-day TTL) with 1-click **Re-detect hardware** in the GUI and `--redetect` in the CLI.
  - Explains every automatic encoder choice in plain language (**"Why this encoder?"**).
- **Non-Video File Pipelines:**
  - **Images** (`.png`, `.jpg`, `.webp`, `.bmp`, `.tiff`, `.gif`, `.avif`, `.jxl`) — Alpha-preserving `libwebp` by default (`jpeg`, `png`, `jxl` overrides available) with iterative quality and Lanczos dimension search; animated GIF/WebP converts cleanly to Discord-safe MP4.
  - **Audio** (`.wav`, `.flac`, `.aiff`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`) — Exact bitrate calculation clamped to transparency caps (`aac` `.m4a` `+faststart` or `libopus` `.ogg` with auto-mono at `<= 40 kbps`).
  - **Documents & General Files** — Pure-JS maximum-compression ZIP (`fflate` DEFLATE level 9) with honest incompressible-data warnings (never writes broken/truncated archives).
- **Material 3 Expressive Desktop UI:**
  - Light & Dark themes (OS-synced or manual) across 4 expressive seed palettes (**Blurple Indigo**, **Ocean Teal**, **Terracotta**, **Sage**).
  - Bundled offline **Plus Jakarta Sans** and **JetBrains Mono** (`tabular-nums`) typography.
  - Drag-and-drop hero zone that compacts when batching, connected target-size button group, hardware capability popover, collapsible advanced settings drawer, live animated wavy linear progress indicators (`prefers-reduced-motion` aware), and floating action toolbar.

---

## Verified Benchmarks

Measured on **Windows 11 x64 · AMD Ryzen 7 5700X3D (16T) · AMD Radeon RX 7900 XT · FFmpeg `2026-06-30`**:

| Test Case | Input | Target / Mode | Output | Saved | Encoder / Format | Output Spec | Time | Quality / Verification |
| :--- | ---: | :--- | ---: | ---: | :--- | :--- | ---: | :--- |
| High-motion 1080p60 video | 55.52 MB | 20 MB · `discord` | 19.01 MB (19,011,119 B) | 65.8% | `libx264` 2-pass + AAC (`mp4`) | 1920×1080 @ 60 fps (`yuv420p`, 20s) | 15.34s | SSIM 0.9786 · PSNR 37.37 dB |
| High-motion 1080p60 video | 55.52 MB | 20 MB · `gpu` | 18.28 MB (18,276,248 B) | 67.1% | `h264_amf` (RX 7900 XT) + AAC (`mp4`) | 1920×1080 @ 60 fps (`yuv420p`, 20s) | 4.29s | SSIM 0.9743 · PSNR 37.11 dB |
| High-motion 1080p60 video | 55.52 MB | 20 MB · `quality` | 19.07 MB (19,066,294 B) | 65.7% | `libsvtav1` 2-pass + Opus (`mp4`) | 1920×1080 @ 60 fps (`yuv420p10le`, 20s) | 53.47s | SSIM 0.9838 · PSNR 40.00 dB |
| High-motion 1080p60 video | 55.52 MB | 10 MB · `discord` | 9.38 MB (9,382,826 B) | 83.1% | `libx264` 2-pass + AAC (`mp4`) | 1920×1080 @ 30 fps (`yuv420p`, 20s) | 8.50s | SSIM 0.9747 · PSNR 36.48 dB (30fps-aligned) |
| 4K RGBA image (`.bmp`) | 37.75 MB | 20 MB | 246.2 KB (246,188 B) | 99.3% | `libwebp` (`q=90`, alpha) | 4096×2304 (`webp`) | 1.70s | Valid via `ffprobe` |
| Stereo WAV audio (150s) | 28.80 MB | 20 MB | 4.53 MB (4,529,777 B) | 84.3% | `aac` (`m4a`, `+faststart`) | 48 kHz stereo (150s) | 3.71s | Valid via `ffprobe` |
| JSONL dataset (`.jsonl`) | 28.16 MB | 20 MB | 944.2 KB (944,246 B) | 96.6% | `fflate` ZIP (DEFLATE-9) | 1 entry (`.zip`) | 0.96s | Byte-identical round-trip |

---

## Requirements

- **Node.js 20+** (zero native C++ build tools / MSVC required)
- **FFmpeg & ffprobe** available on `PATH` (for video, image, and audio compression)

---

## Getting Started

```bash
git clone https://github.com/Teemunl/under20MB.git
cd under20MB
npm install
```

> **Windows PowerShell tip:** If PowerShell execution policy blocks `npm.ps1` / `npx.ps1`, invoke `npm.cmd` and `npx.cmd` instead.

### Run the Desktop App (Electron)

```bash
npm run desktop
```

### Windows `.msi` Installer

Build a self-contained per-user Windows installer (`release/under20MB-1.0.0-win-x64.msi`) with `ffmpeg` and `ffprobe` bundled automatically — zero manual FFmpeg setup required on fresh Windows PCs (if a newer system FFmpeg is installed on `PATH`, `under20MB` automatically prefers it and falls back to the bundled binaries otherwise):

```bash
npm run dist:msi
```

Tagged releases (`v*`) also build and attach the Windows `.msi` installer automatically via GitHub Actions (`.github/workflows/release.yml`).

### Run in Browser Dev Mode (Vite + Local HTTP/SSE Bridge)

```bash
npm run dev
```

Starts the local HTTP/SSE compression bridge on `http://127.0.0.1:43120` and the Vite dev server on `http://127.0.0.1:5173`.

### Build, Typecheck & Test

```bash
npm run typecheck   # TypeScript strict check across main, preload, shared, renderer & tests
npm test            # Vitest unit & integration suite
npm run build       # Builds renderer (dist/) and Node/Electron bundles (dist-electron/)
```

---

## CLI Usage

Build once with `npm run build`, then run via `npm run cli -- ...` (or `node dist-electron/cli.js ...`):

```bash
# Default: compress strictly under 20 MB for universal Discord inline playback
npm run cli -- clip.mp4

# Compact 10 MB target
npm run cli -- clip.mp4 --target 10 --mode discord

# Fastest verified GPU encoder (NVENC / AMF / QSV / VideoToolbox / VA-API)
npm run cli -- gameplay.mkv --target 20 --mode gpu --out ./compressed

# Max Quality (2-pass 10-bit SVT-AV1 + Opus)
npm run cli -- montage.mp4 --target 20 --mode quality

# Batch compress mixed media & files with JSON output
npm run cli -- clip.mp4 screenshot.png audio.wav data.jsonl --json

# Inspect detected system & GPU hardware encoders (bypass cache with --redetect)
npm run cli -- --detect
npm run cli -- --redetect --json
```

### CLI Options

| Flag | Description |
| :--- | :--- |
| `-t, --target <MB>` | Target size in decimal MB (default: `20`, i.e., `20,000,000` bytes) |
| `-m, --mode, -p, --profile <name>` | Compression profile: `discord` \| `quality` \| `gpu` (default: `discord`) |
| `-o, --out, --output <dir>` | Output directory (default: same folder as input) |
| `-c, --codec <id>` | Manual encoder or codec family override (e.g. `h264_amf`, `h264_nvenc`, `libsvtav1`, `av1`) |
| `--max-height <px>` | Cap maximum output height (e.g. `720`) |
| `--max-fps <fps>` | Cap maximum output frame rate (e.g. `30`) |
| `--no-skip` | Force re-encode even if input is already under target |
| `--detect` | Detect system & GPU hardware encoders and exit |
| `--redetect` | Bypass probe cache and re-probe all hardware encoders |
| `--json` | Emit machine-readable JSON output |
| `-v, --version` | Print version |
| `-h, --help` | Print CLI help |

---

## Architecture

```text
under20MB/
├── electron/
│   ├── main.ts                  # Electron main process, native dialogs, shell actions, IPC
│   └── preload.ts               # Sandboxed window.under20mb contextBridge API
├── src/
│   ├── shared/
│   │   ├── types.ts             # Shared contracts, IPC channels, defaults & helpers
│   │   ├── encoder-selector.ts  # Pure cross-platform encoder auto-selector & rationale
│   │   └── compression-planner.ts # Pure bitrate budget, adaptive audio & BPPF ladder planner
│   ├── engine/
│   │   ├── hardware-detector.ts # Cross-platform OS/GPU discovery, null-muxer probe & cache
│   │   ├── probe.ts             # ffprobe media inspection & thumbnail extraction
│   │   ├── video.ts             # 1/2-pass FFmpeg runner, -progress parser & retry loop
│   │   ├── files.ts             # Image (WebP/JPEG/PNG/JXL), Audio & fflate ZIP pipelines
│   │   ├── queue.ts             # Sequential batch queue, AbortSignal cancellation & events
│   │   ├── settings.ts          # Persisted user settings store
│   │   └── utils.ts             # Atomic file moves, safe paths & cleanup helpers
│   ├── renderer/                # Material 3 Expressive React 19 UI + dual-runtime API adapter
│   ├── server.ts                # Local HTTP + SSE bridge matching Under20MBApi
│   └── cli.ts                   # Command-line interface
├── scripts/
│   ├── build-main.mjs           # esbuild CJS bundler for main, preload, server & cli
│   └── dev.mjs                  # Launches local bridge + Vite dev server together
└── tests/                       # Vitest unit & integration tests
```

---

## License

MIT — Copyright © 2026 **Teemunl**
