import { spawn } from 'node:child_process';
import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { FileCategory } from '../shared/types';

export const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.wmv',
  '.flv',
  '.m4v',
  '.ts',
  '.mts',
  '.m2ts',
  '.mpg',
  '.mpeg',
  '.3gp',
  '.ogv',
]);

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.gif',
  '.avif',
  '.jxl',
]);

export const AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.flac',
  '.aiff',
  '.aif',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.wma',
]);

export const ARCHIVE_EXTENSIONS = new Set([
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.zst',
]);

export function categorizeFile(filePath: string): FileCategory {
  const ext = extname(filePath).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (ARCHIVE_EXTENSIONS.has(ext)) return 'archive';
  return 'other';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function nullSink(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

export function toForwardSlashes(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

export function escapeFilterPath(filePath: string): string {
  // Escape Windows drive colon and single quotes for FFmpeg filter/option params
  return toForwardSlashes(filePath).replace(/:/g, '\\:').replace(/'/g, "\\'");
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function getFileSize(filePath: string): Promise<number> {
  const s = await stat(filePath);
  return s.size;
}

export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Ignore missing files during cleanup
  }
}

export async function atomicMove(tempPath: string, finalPath: string): Promise<void> {
  await mkdir(dirname(finalPath), { recursive: true });
  try {
    await rename(tempPath, finalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EEXIST') {
      await safeUnlink(finalPath);
      await copyFile(tempPath, finalPath);
      await safeUnlink(tempPath);
    } else {
      throw err;
    }
  }
}

export async function buildOutputPath(
  inputPath: string,
  targetExt: string,
  options: { outputDir?: string | null; outputSuffix?: string },
): Promise<string> {
  const dir = options.outputDir ? options.outputDir : dirname(inputPath);
  await mkdir(dir, { recursive: true });

  const inputExt = extname(inputPath);
  const baseName = basename(inputPath, inputExt);
  const normalizedExt = targetExt.startsWith('.') ? targetExt : `.${targetExt}`;
  const rawSuffix = options.outputSuffix ?? '';

  // Never overwrite source file: default suffix to '_under20mb' if candidate equals inputPath
  let suffix = rawSuffix;
  let candidate = join(dir, `${baseName}${suffix}${normalizedExt}`);
  if (candidate.toLowerCase() === inputPath.toLowerCase()) {
    suffix = rawSuffix || '_under20mb';
    candidate = join(dir, `${baseName}${suffix}${normalizedExt}`);
  }

  // Avoid clobbering existing unrelated files by appending numeric counter if needed
  let counter = 1;
  while (
    candidate.toLowerCase() === inputPath.toLowerCase() ||
    (await fileExists(candidate))
  ) {
    candidate = join(dir, `${baseName}${suffix || '_under20mb'}_${counter}${normalizedExt}`);
    counter += 1;
    if (counter > 999) break;
  }

  return candidate;
}

export function buildTempPath(finalOutputPath: string, tag = 'tmp'): string {
  const dir = dirname(finalOutputPath);
  const ext = extname(finalOutputPath);
  const base = basename(finalOutputPath, ext);
  const rand = Math.random().toString(36).slice(2, 8);
  return join(dir, `.${base}.${tag}.${Date.now()}.${rand}${ext}`);
}

export function buildPassLogPrefix(tempOutputPath: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${tempOutputPath}.pass-${rand}`;
}

export async function cleanupPassLogs(prefix: string): Promise<void> {
  const candidates = [
    prefix,
    `${prefix}-0.log`,
    `${prefix}-0.log.mbtree`,
    `${prefix}-0.log.temp`,
    `${prefix}-0.log.mbtree.temp`,
    `${prefix}.log`,
    `${prefix}.log.cutree`,
    `${prefix}.log.temp`,
    `${prefix}.log.cutree.temp`,
    `${prefix}.stats`,
    `${prefix}.cutree`,
    `${prefix}.mbtree`,
    `${prefix}-0.stat`,
  ];
  await Promise.all(candidates.map((p) => safeUnlink(p)));
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface RunProcessOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  cwd?: string;
}

export function killChildProcess(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  } else {
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 500).unref();
    } catch {
      // ignore
    }
  }
}

export function runProcess(
  cmd: string,
  args: string[],
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: 'Aborted', aborted: true });
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(cmd, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChildProcess(child);
          }, options.timeoutMs)
        : null;

    const onAbort = () => {
      aborted = true;
      killChildProcess(child);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (stdoutBuf && options.onStdoutLine) options.onStdoutLine(stdoutBuf);
      if (stderrBuf && options.onStderrLine) options.onStderrLine(stderrBuf);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (options.onStdoutLine) {
        stdoutBuf += text;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) options.onStdoutLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (options.onStderrLine) {
        stderrBuf += text;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) options.onStderrLine(line);
      }
    });

    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(-1);
    });

    child.on('close', (code) => {
      finish(code ?? -1);
    });
  });
}

export function createAbortError(message = 'Compression cancelled'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function parseFfmpegProgressLine(
  line: string,
): { key: string; value: string } | null {
  const idx = line.indexOf('=');
  if (idx <= 0) return null;
  return {
    key: line.slice(0, idx).trim(),
    value: line.slice(idx + 1).trim(),
  };
}
