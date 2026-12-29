import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const binDir = join(rootDir, 'src-tauri', 'bin');
const isWin = process.platform === 'win32';

const resolvedFfmpeg = typeof ffmpegPath === 'string' ? ffmpegPath : null;
const resolvedFfprobe =
  typeof ffprobeStatic === 'object' && ffprobeStatic !== null && typeof ffprobeStatic.path === 'string'
    ? ffprobeStatic.path
    : null;

if (!resolvedFfmpeg || !existsSync(resolvedFfmpeg)) {
  throw new Error(`ffmpeg-static binary not found: ${String(resolvedFfmpeg)}`);
}
if (!resolvedFfprobe || !existsSync(resolvedFfprobe)) {
  throw new Error(`ffprobe-static binary not found: ${String(resolvedFfprobe)}`);
}

mkdirSync(binDir, { recursive: true });

const targets = [
  { name: isWin ? 'ffmpeg.exe' : 'ffmpeg', src: resolvedFfmpeg },
  { name: isWin ? 'ffprobe.exe' : 'ffprobe', src: resolvedFfprobe },
];

for (const { name, src } of targets) {
  const dest = join(binDir, name);
  copyFileSync(src, dest);
  if (!isWin) {
    chmodSync(dest, 0o755);
  }
  const sizeMB = (statSync(dest).size / 1_000_000).toFixed(2);
  console.log(`Staged ${name} (${sizeMB} MB) -> ${dest}`);
}
