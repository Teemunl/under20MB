# under20MB

<p>
  <img src="build/icon.png" alt="under20MB logo" height="240" />
  &nbsp;&nbsp;
  <img src="docs/screenshot-main.png" alt="under20MB v2.0 interface" height="240" />
</p>

<p>
  <img src="https://img.shields.io/badge/Rust-CE422B?style=for-the-badge&logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/Tauri-24C8D8?style=for-the-badge&logo=tauri&logoColor=black" alt="Tauri" />
  <img src="https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/FFmpeg-007808?style=for-the-badge&logo=ffmpeg&logoColor=white" alt="FFmpeg" />
</p>

**Fast, smart video, image, audio, and file compressor targeting Discord upload limits — strictly under 20 MB.**

`under20MB` pairs a **Material 3 Expressive** desktop app (**Tauri v2 + React + TypeScript**) with a native **Rust** compression engine, a standalone CLI (`under20mb-cli`), and hardware-aware **FFmpeg** orchestration. By default, outputs are guaranteed strictly under **`20,000,000` decimal bytes** so files pass both decimal `20 MB` and binary `20 MiB` (`20,971,520` B) upload checks without surprise rejections.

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
  - Caches probe results by hardware + FFmpeg signature (7-day TTL) with 1-click **Re-detect hardware** in the GUI and `--redetect` in the CLI.
  - Explains every automatic encoder choice in plain language (**"Why this encoder?"**).
- **Non-Video File Pipelines:**
  - **Images** (`.png`, `.jpg`, `.webp`, `.bmp`, `.tiff`, `.gif`, `.avif`, `.jxl`) — Alpha-preserving `libwebp` by default (`jpeg`, `png`, `jxl` overrides available) with iterative quality and Lanczos dimension search; animated GIF/WebP converts cleanly to Discord-safe MP4.
  - **Audio** (`.wav`, `.flac`, `.aiff`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`) — Exact bitrate calculation clamped to transparency caps (`aac` `.m4a` `+faststart` or `libopus` `.ogg` with auto-mono at `<= 40 kbps`).
  - **Documents & General Files** — Native Rust maximum-compression ZIP (DEFLATE level 9 via `zip`) with honest incompressible-data warnings (never writes broken/truncated archives).
- **Material 3 Expressive Desktop UI:**
  - Native **Tauri v2** WebView2 shell with native OS drag-and-drop, file/folder pickers, and shell actions (`open_file`, `reveal_in_folder`, `open_folder`).
  - Light & Dark themes (OS-synced or manual) across 4 expressive seed palettes (**Blurple Indigo**, **Ocean Teal**, **Terracotta**, **Sage**).
  - Bundled offline **Plus Jakarta Sans** and **JetBrains Mono** (`tabular-nums`) typography.
  - Drag-and-drop hero zone that compacts when batching, connected target-size button group, hardware capability popover, collapsible advanced settings drawer, live animated wavy linear progress indicators (`prefers-reduced-motion` aware), and floating action toolbar.

---

## Releases

- **`v2.0.0` — Rust / Tauri v2 Release** *(current, recommended)*: Native 9 MB Rust shell + Edge WebView2 + bundled FFmpeg, ~55 MB Windows `.msi` installer (`main` branch / `v2.0.0` tag).
- **`v1.0.0` — Legacy Electron Release**: Original Electron + Node + FFmpeg implementation (`release/v1.0-electron` branch / `v1.0.0` tag).

---

## Binary & Installer Footprint

Migrating from Electron to **Tauri v2 + Rust** drastically cuts shipped binary size while keeping FFmpeg & ffprobe bundled in the Windows `.msi` installer:

| Artifact | Size | Notes |
| :--- | ---: | :--- |
| `under20mb.exe` (Tauri v2 desktop binary) | **9.03 MB** (8.61 MiB / 9,026,048 B) | **95.5% smaller (22.3× reduction)** vs previous 201.2 MB Electron `.exe` |
| `under20mb-cli.exe` (standalone Rust CLI) | **1.37 MB** (1.31 MiB / 1,374,208 B) | Native single-file executable |
| `under20MB_2.0.0_x64_en-US.msi` (Windows installer) | **55.48 MB** (52.91 MiB / 55,476,224 B) | Self-contained; bundles `ffmpeg.exe` (82.80 MB) + `ffprobe.exe` (63.06 MB) |

If a newer system FFmpeg/ffprobe is installed on `PATH`, `under20MB` automatically prefers it and falls back to the bundled sidecars otherwise.

---

## Verified Benchmarks

Measured on **Windows 11 x64 · AMD Ryzen 7 5700X3D (16T) · AMD Radeon RX 7900 XT (driver `32.0.32031.5009`) · FFmpeg `2026-06-30` · `under20mb-cli.exe` (release)**:

| Test Case | Input | Target / Mode | Output | Saved | Encoder / Format | Time | Validation / Quality |
| :--- | ---: | :--- | ---: | ---: | :--- | ---: | :--- |
| High-motion 1080p60 video + stereo | 144.37 MB | 20 MB · `discord` | 18.94 MB (18,935,724 B) | 86.9% | `libx264` (2-pass, 1 att) | 8.52s | `ffprobe` OK (1080p60), SSIM 0.9908 · PSNR 41.38 dB |
| High-motion 1080p60 video + stereo | 144.37 MB | 20 MB · `gpu` | 18.27 MB (18,274,200 B) | 87.3% | `h264_amf` RX 7900 XT (1 att) | 4.77s | `ffprobe` OK (1080p60), SSIM 0.9893 · PSNR 40.86 dB |
| High-motion 1080p60 video + stereo | 144.37 MB | 10 MB · `discord` | 9.57 MB (9,572,764 B) | 93.4% | `libx264` (2-pass, 1 att) | 5.53s | `ffprobe` OK (1080p30), SSIM 0.9466 · PSNR 23.95 dB |
| 4K RGBA image (`.bmp`) | 33.18 MB | 20 MB | 0.25 MB (249,804 B) | 99.2% | `libwebp` | 2.01s | `ffprobe` OK (WebP 3840×2160) |
| Stereo WAV audio (150s) | 28.80 MB | 20 MB | 4.53 MB (4,529,384 B) | 84.3% | `aac` (`.m4a`) | 4.50s | `ffprobe` OK (AAC 48 kHz, 150.0s) |
| JSONL dataset (`.jsonl`) | 28.44 MB | 20 MB | 1.58 MB (1,581,968 B) | 94.4% | Rust `zip` DEFLATE-9 | 1.49s* | Valid ZIP, byte-exact 28,442,812 B CRC check |

*\*1.49 s includes full CLI process launch + hardware cache validation (previous Electron/Node `fflate` ran ~0.96 s in-process).*

---

## Requirements

- **Node.js 20+** (for building the React/Vite frontend and running Tauri CLI)
- **Rust stable toolchain** (`rustc` / `cargo`)
- **Microsoft Edge WebView2 Runtime** (pre-installed on Windows 11; required on Windows 10)
- **Windows build tools** (MSVC Build Tools / C++ workload) when compiling from source on Windows
- **FFmpeg & ffprobe** on `PATH` for local development (bundled automatically inside the `.msi` installer via `npm run dist:msi`)

---

## Getting Started

```bash
git clone https://github.com/Teemunl/under20MB.git
cd under20MB
npm install
```

> **Windows PowerShell tip:** If PowerShell execution policy blocks `npm.ps1` / `npx.ps1`, invoke `npm.cmd` and `npx.cmd` instead.

### Run the Desktop App (Tauri v2)

```bash
npm run desktop
```

Runs `tauri dev` with live Vite frontend reload and the Rust backend.

### Build Release Binaries

```bash
npm run build
```

Builds the production Vite renderer (`dist/`) and release Rust binaries (`src-tauri/target/release/under20mb.exe` and `src-tauri/target/release/under20mb-cli.exe`).

### Windows `.msi` Installer

Build a self-contained Windows installer (`src-tauri/target/release/bundle/msi/under20MB_2.0.0_x64_en-US.msi`) with `ffmpeg.exe` and `ffprobe.exe` staged and bundled automatically:

```bash
npm run dist:msi
```

Tagged releases (`v*`) also build and attach the Windows `.msi` installer automatically via GitHub Actions (`.github/workflows/release.yml`).

### Typecheck & Test

```bash
npm run typecheck   # TypeScript strict check across renderer, shared types & tests
npm test            # Runs Vitest unit tests AND cargo test --manifest-path src-tauri/Cargo.toml
```

---

## CLI Usage

Run via Cargo (`npm run cli -- ...`) or execute the compiled release binary (`src-tauri/target/release/under20mb-cli.exe ...`):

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
├── .github/workflows/
│   └── release.yml              # Windows Tauri v2 MSI build & GitHub Release workflow
├── src-tauri/
│   ├── Cargo.toml               # Rust crate & Tauri v2 dependencies
│   ├── tauri.conf.json          # Window config, bundler settings & sidecar resources
│   ├── build.rs                 # Ensures bin/ resource glob works in clean checkouts
│   ├── capabilities/default.json # Tauri v2 permissions (dialog, opener, events)
│   ├── icons/                   # App icons for window & MSI installer
│   ├── src/
│   │   ├── main.rs              # Windows GUI entry point
│   │   ├── lib.rs               # Tauri v2 app setup, event sink & 18 IPC commands
│   │   ├── bin/under20mb-cli.rs # Standalone Tokio CLI (under20mb-cli)
│   │   ├── binaries.rs          # PATH-first + bundled sidecar FFmpeg/ffprobe lookup
│   │   ├── compression_planner.rs # Bitrate budget, adaptive audio & BPPF ladder planner
│   │   ├── encoder_selector.rs  # Cross-platform encoder auto-selector & rationale
│   │   ├── hardware_detector.rs # OS/GPU discovery, null-muxer probe & signature cache
│   │   ├── probe.rs             # ffprobe media inspection & thumbnail extraction
│   │   ├── video.rs             # 1/2-pass FFmpeg runner, progress parser & retry loop
│   │   ├── files.rs             # Image (WebP/JPEG/PNG/JXL), Audio & Rust ZIP pipelines
│   │   ├── queue.rs             # Async batch queue, cancellation & event emission
│   │   ├── settings.rs          # Persisted user settings store
│   │   ├── types.rs             # Serde IPC & domain contracts matching src/shared/types.ts
│   │   └── utils.rs             # Atomic file moves, safe paths & hidden-window spawning
│   └── tests/
│       └── engine_tests.rs      # Rust integration tests (HW profiles, BPPF, ZIP, x264)
├── src/
│   ├── shared/types.ts          # Shared TypeScript contracts, Tauri channels & helpers
│   └── renderer/
│       ├── App.tsx              # Root shell + native Tauri drag-and-drop wiring
│       ├── api.ts               # Tauri v2 invoke/listen client + browser preview fallback
│       ├── components/          # TopAppBar, DropZone, ControlStrip, HardwarePopover,
│       │                        # QueueCard, WavyProgressBar, FloatingToolbar
│       ├── styles/              # Material 3 Expressive design tokens & global styles
│       └── utils/format.ts      # Formatting helpers
├── scripts/
│   └── stage-ffmpeg.mjs         # Stages ffmpeg.exe & ffprobe.exe into src-tauri/bin/
└── tests/
    ├── scaffold.test.ts         # Vitest unit tests for shared TS types & helpers
    └── fixtures/                # Shared hardware profile fixtures
```

---

## License

MIT — Copyright © 2026 **Teemunl**
