# under20MB

<p align="center">
  <img src="src-tauri/icons/icon.png" alt="under20MB logo" width="160" />
</p>

<p align="center">
  <strong>Shrink videos, images, audio, and files strictly under 20 MB for Discord — fast, offline, and automatic.</strong>
</p>

<p align="center">
  <a href="https://github.com/Teemunl/under20MB/releases/latest"><strong>Download Latest Release (Windows .msi)</strong></a>
</p>

---

## Install

1. Download the latest Windows `.msi` installer from [GitHub Releases](https://github.com/Teemunl/under20MB/releases/latest).
2. Run the installer and launch **under20MB**.

**Requirements:** Windows 10 or Windows 11 (64-bit). Everything needed to compress media is bundled inside the installer — no extra downloads or setup required.

> If you already have a newer version of FFmpeg installed on your system `PATH`, under20MB automatically uses it.

---

## How to Use

1. **Add files** — Drag and drop one or more files anywhere onto the window, click **Browse Files**, or press `Ctrl+O`.
2. **Pick your target & mode** — Choose a size limit (**10 MB**, **20 MB** default, **25 MB**, **50 MB**, or **Custom** `1–1000 MB`) and one of the three compression modes below.
3. **Compress** — Click **Compress File** / **Compress All** (or press `Ctrl+Enter`). When finished, click the icons on any card to open the output or show it in its folder.

---

## Compression Modes

| Mode | Best For | Details |
| :--- | :--- | :--- |
| **Discord Embed** *(default)* | Sharing anywhere | Creates universally playable MP4 files that embed inline on Discord desktop, web, iOS, and Android. |
| **Max Quality** | Longer clips & high detail | Uses modern high-efficiency video and audio codecs to pack more detail into the same file size. Older phones may show a download card instead of playing inline. |
| **Fast GPU** | Quick turnaround | Uses your graphics card (NVIDIA, AMD, Intel, Apple Silicon, or Linux VA-API) for faster compression. Automatically falls back to CPU if no compatible GPU encoder is available. |

---

## Supported Files

- **Videos** (`.mp4`, `.mkv`, `.mov`, `.webm`, `.avi`, `.wmv`, `.flv`, `.m4v`, `.ts`, `.mts`, `.m2ts`, `.3gp`, `.ogv`, `.mpg`, `.mpeg`) — Automatically balances bitrate, resolution, and frame rate so long clips stay sharp, and converts HDR clips to SDR when targeting standard 8-bit video.
- **Images & Animated GIFs/WebPs** (`.png`, `.jpg`, `.jpeg`, `.webp`, `.bmp`, `.tiff`, `.tif`, `.gif`, `.avif`, `.jxl`, `.ico`) — Compresses photos and graphics while keeping transparency intact. Animated GIFs and WebPs are converted into Discord-ready MP4 videos.
- **Audio** (`.wav`, `.flac`, `.aiff`, `.aif`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.wma`) — Fits audio cleanly under your chosen size limit with balanced bitrate and stereo/mono selection.
- **Other Files & Archives** (`.zip`, `.7z`, `.rar`, `.tar`, `.gz`, `.bz2`, `.xz`, `.zst`, documents, datasets, etc.) — Packs files into a maximum-compression ZIP archive. If a file is already incompressible and still too large, you'll get a clear warning instead of a broken archive.

---

## Highlights

- **Strictly under the limit:** Uses decimal MB (`20,000,000` bytes for 20 MB) with automatic safety margins and retries so files reliably clear upload checks. Files already under the limit are skipped by default.
- **100% local & private:** Everything runs on your computer — nothing is ever uploaded. Metadata is stripped by default to save space and protect privacy.
- **Batch queue with live progress:** Track overall progress, speed, ETA, and exact byte savings across multiple files, with one-click retry, cancel, open file, and reveal in folder.
- **Customizable look:** Switch between **System**, **Light**, and **Dark** themes and four color palettes (**Blurple Indigo**, **Ocean Teal**, **Terracotta Coral**, **Sage Emerald**).
- **Optional Advanced settings:** Expand the drawer when you want custom output folders, filename suffixes, resolution/FPS/audio caps, image output formats, strict Apple/iOS compatibility, or manual encoder overrides.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+O` | Browse and add files to the queue |
| `Ctrl+Enter` | Start compressing queued files |
| `Esc` | Close the hardware details popover or advanced settings drawer |

---

<details>
<summary><strong>Building from source</strong></summary>

### Prerequisites

- **Node.js 20+**
- **Rust stable toolchain** (`rustc` / `cargo`)
- **Windows:** MSVC Build Tools (C++ workload) and Microsoft Edge WebView2 Runtime (pre-installed on Windows 11)
- **FFmpeg & ffprobe** on `PATH` for local development (automatically bundled inside the `.msi` installer)

### Commands

```bash
git clone https://github.com/Teemunl/under20MB.git
cd under20MB
npm install

npm run desktop     # Run the app in development mode
npm run build       # Build frontend and release desktop binary
npm run dist:msi    # Stage FFmpeg and build the Windows .msi installer
npm run typecheck   # Run TypeScript type checking
```

> **Windows PowerShell tip:** If execution policy blocks `npm.ps1`, use `npm.cmd` instead.

</details>

---

## License

MIT — Copyright © 2026 **Teemunl**
