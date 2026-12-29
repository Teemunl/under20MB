import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { MediaProbeInfo } from '../shared/types';
import { categorizeFile, runProcess } from './utils';

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  bit_rate?: string;
  duration?: string;
  channels?: number;
  sample_rate?: string;
  nb_frames?: string;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface FfprobeFormat {
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
}

interface FfprobeJson {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export function parseFrameRate(rate?: string): number | undefined {
  if (!rate || rate === '0/0') return undefined;
  const parts = rate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(3));
    }
    return undefined;
  }
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(3)) : undefined;
}

export function hasAlphaPixFmt(pixFmt?: string): boolean {
  if (!pixFmt) return false;
  const lower = pixFmt.toLowerCase();
  if (lower === 'pal8' || lower === 'ya8' || lower === 'ya16le' || lower === 'ya16be') return true;
  if (/(^rgba|^bgra|^argb|^abgr|^yuva|^gbrap|a\d*le$|a\d*be$)/i.test(lower)) return true;
  return false;
}

function toNumber(value?: string | number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export async function probeFile(
  inputPath: string,
  options: { ffprobePath?: string } = {},
): Promise<MediaProbeInfo> {
  const ffprobePath = options.ffprobePath ?? 'ffprobe';
  const fileStat = await stat(inputPath);
  const extension = extname(inputPath).toLowerCase();
  const category = categorizeFile(inputPath);

  const base: MediaProbeInfo = {
    path: inputPath,
    fileName: basename(inputPath),
    extension,
    sizeBytes: fileStat.size,
    category,
  };

  if (category === 'archive' || category === 'other') {
    return base;
  }

  const res = await runProcess(
    ffprobePath,
    [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      inputPath,
    ],
    { timeoutMs: 15_000 },
  );

  if (res.code !== 0 || !res.stdout.trim()) {
    return base;
  }

  let parsed: FfprobeJson;
  try {
    parsed = JSON.parse(res.stdout) as FfprobeJson;
  } catch {
    return base;
  }

  const streams = parsed.streams ?? [];
  const format = parsed.format ?? {};
  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && !(s.disposition?.attached_pic === 1),
  );
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const durationSec =
    toNumber(format.duration) ??
    toNumber(videoStream?.duration) ??
    toNumber(audioStream?.duration);
  const totalBitrate = toNumber(format.bit_rate);

  const info: MediaProbeInfo = {
    ...base,
    formatName: format.format_name,
    durationSec,
    bitrateKbps: totalBitrate ? Math.round(totalBitrate / 1000) : undefined,
    hasAudio: Boolean(audioStream),
  };

  if (audioStream) {
    info.audioCodec = audioStream.codec_name;
    const audioBitrate = toNumber(audioStream.bit_rate);
    info.audioBitrateKbps = audioBitrate ? Math.round(audioBitrate / 1000) : undefined;
    info.audioChannels = audioStream.channels;
    info.audioSampleRate = toNumber(audioStream.sample_rate);
  }

  if (videoStream) {
    let width = videoStream.width;
    let height = videoStream.height;
    const rotation =
      Number(videoStream.tags?.rotate ?? 0) ||
      Number(videoStream.side_data_list?.[0]?.rotation ?? 0);
    if (width && height && Math.abs(rotation) % 180 === 90) {
      [width, height] = [height, width];
    }

    info.width = width;
    info.height = height;
    info.videoCodec = videoStream.codec_name;
    info.pixFmt = videoStream.pix_fmt;
    info.hasAlpha = hasAlphaPixFmt(videoStream.pix_fmt);

    if (category === 'video') {
      info.fps =
        parseFrameRate(videoStream.avg_frame_rate) ??
        parseFrameRate(videoStream.r_frame_rate) ??
        30;
    } else if (category === 'image') {
      const nbFrames = toNumber(videoStream.nb_frames);
      info.isAnimated =
        (nbFrames !== undefined && nbFrames > 1) ||
        ((extension === '.gif' || extension === '.webp') &&
          durationSec !== undefined &&
          durationSec > 0.25);
      if (info.isAnimated) {
        info.fps =
          parseFrameRate(videoStream.avg_frame_rate) ??
          parseFrameRate(videoStream.r_frame_rate) ??
          15;
      }
    }
  }

  return info;
}

/**
 * Generates a lightweight JPEG data-URL thumbnail (non-fatal if FFmpeg fails).
 */
export async function generateThumbnailDataUrl(
  inputPath: string,
  category: MediaProbeInfo['category'],
  options: { ffmpegPath?: string; durationSec?: number } = {},
): Promise<string | undefined> {
  if (category !== 'video' && category !== 'image') return undefined;
  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
  const seekSec =
    category === 'video' && options.durationSec && options.durationSec > 2
      ? Math.min(options.durationSec * 0.15, 5).toFixed(2)
      : undefined;

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (seekSec) {
    args.push('-ss', seekSec);
  }
  args.push(
    '-i',
    inputPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=160:160:force_original_aspect_ratio=decrease',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    '-q:v',
    '7',
    'pipe:1',
  );

  try {
    const buffer = await runProcessBinary(ffmpegPath, args, 5000);
    if (!buffer || buffer.length === 0 || buffer.length > 64 * 1024) return undefined;
    return `data:image/jpeg;base64,${buffer.toString('base64')}`;
  } catch {
    return undefined;
  }
}

import { spawn } from 'node:child_process';

function runProcessBinary(cmd: string, args: string[], timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const child = spawn(cmd, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(code === 0 ? Buffer.concat(chunks) : null);
      }
    });
  });
}
