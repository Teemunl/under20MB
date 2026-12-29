import { zip } from 'fflate';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  DEFAULT_ADVANCED_OPTIONS,
  type AdvancedOptions,
  type CompressionProfile,
  type HardwareCapabilities,
  type ImageOutputFormat,
  type MediaProbeInfo,
  type ProgressEvent,
} from '../shared/types';
import {
  atomicMove,
  buildOutputPath,
  buildTempPath,
  createAbortError,
  formatBytes,
  getFileSize,
  runProcess,
  safeUnlink,
} from './utils';
import { compressVideo } from './video';

export interface FileCompressRequest {
  jobId: string;
  inputPath: string;
  media: MediaProbeInfo;
  capabilities: HardwareCapabilities;
  targetBytes: number;
  profile: CompressionProfile;
  advanced?: Partial<AdvancedOptions>;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

export interface FileCompressResult {
  outputPath?: string;
  outputSizeBytes: number;
  underTarget: boolean;
  warningMessage?: string;
  encoderUsed: string;
  encoderReason: string;
  compatibilityNote?: string;
  ffmpegStderr?: string;
}

const IMAGE_QUALITIES = [90, 80, 68, 55, 42, 30] as const;
const IMAGE_SCALED_QUALITIES = [72, 60, 48, 36, 30] as const;
const IMAGE_SCALES = [1.0, 0.85, 0.7, 0.55, 0.4, 0.25] as const;

function resolveImageFormat(preferred: ImageOutputFormat): 'webp' | 'jpeg' | 'png' | 'jxl' {
  if (preferred === 'jpeg' || preferred === 'png' || preferred === 'jxl') return preferred;
  return 'webp';
}

function imageExtension(fmt: 'webp' | 'jpeg' | 'png' | 'jxl'): string {
  return fmt === 'jpeg' ? '.jpg' : `.${fmt}`;
}

function mapQualityToMjpegQ(quality: number): number {
  // quality 90 -> ~2, quality 30 -> ~22
  return Math.max(2, Math.min(28, Math.round(2 + ((95 - quality) / 65) * 20)));
}

function mapQualityToJxlDistance(quality: number): number {
  // quality 90 -> 1.0, quality 30 -> 6.0
  return Number(Math.max(0.5, Math.min(8, 1 + ((90 - quality) / 60) * 5)).toFixed(2));
}

function buildImageArgs(
  inputPath: string,
  tempPath: string,
  fmt: 'webp' | 'jpeg' | 'png' | 'jxl',
  quality: number,
  scale: number,
  hasAlpha: boolean,
  stripMetadata: boolean,
): string[] {
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath];
  if (stripMetadata) {
    args.push('-map_metadata', '-1');
  }

  const filters: string[] = [];
  if (scale < 0.999) {
    filters.push(`scale=trunc(iw*${scale}/2)*2:trunc(ih*${scale}/2)*2:flags=lanczos`);
  }

  if (fmt === 'jpeg' && hasAlpha) {
    // Flatten alpha cleanly onto white background
    const base = filters.length > 0 ? `${filters.join(',')},` : '';
    args.push(
      '-filter_complex',
      `[0:v]${base}format=rgba,split[bg][fg];[bg]drawbox=color=white:t=fill[w];[w][fg]overlay=format=auto[out]`,
      '-map',
      '[out]',
    );
  } else if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }

  args.push('-frames:v', '1');

  if (fmt === 'webp') {
    args.push(
      '-c:v',
      'libwebp',
      '-quality',
      String(quality),
      '-compression_level',
      '6',
      '-pix_fmt',
      hasAlpha ? 'yuva420p' : 'yuv420p',
    );
  } else if (fmt === 'jpeg') {
    args.push('-c:v', 'mjpeg', '-q:v', String(mapQualityToMjpegQ(quality)), '-pix_fmt', 'yuvj420p');
  } else if (fmt === 'png') {
    args.push('-c:v', 'png', '-compression_level', '9');
  } else if (fmt === 'jxl') {
    args.push('-c:v', 'libjxl', '-distance', String(mapQualityToJxlDistance(quality)));
  }

  args.push(tempPath);
  return args;
}

export async function compressImage(req: FileCompressRequest): Promise<FileCompressResult> {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  const isAnimated = Boolean(req.media.isAnimated);

  // Animated GIF/WebP -> Discord-safe H.264 MP4 unless user explicitly pinned webp
  if (isAnimated && advanced.imageFormat !== 'webp') {
    const videoResult = await compressVideo({
      jobId: req.jobId,
      inputPath: req.inputPath,
      media: {
        ...req.media,
        category: 'video',
        durationSec: req.media.durationSec ?? 3,
        fps: req.media.fps ?? 15,
        hasAudio: false,
      },
      capabilities: req.capabilities,
      targetBytes: req.targetBytes,
      profile: 'discord',
      advanced: { ...advanced, maxAudioKbps: 0 },
      signal: req.signal,
      onProgress: req.onProgress,
    });
    return {
      outputPath: videoResult.outputPath,
      outputSizeBytes: videoResult.outputSizeBytes,
      underTarget: videoResult.outputSizeBytes < req.targetBytes,
      encoderUsed: videoResult.encoderUsed,
      encoderReason: 'Animated image converted to Discord-safe H.264 MP4 for smooth inline playback and smaller size.',
      compatibilityNote: videoResult.compatibilityNote,
      ffmpegStderr: videoResult.ffmpegStderr,
    };
  }

  const fmt = resolveImageFormat(advanced.imageFormat);
  const ext = imageExtension(fmt);
  const hasAlpha = Boolean(req.media.hasAlpha);
  const finalOutputPath = await buildOutputPath(req.inputPath, ext, {
    outputDir: advanced.outputDir,
    outputSuffix: advanced.outputSuffix,
  });

  const maxSteps = fmt === 'png' ? IMAGE_SCALES.length : IMAGE_SCALES.length * 6;
  let step = 0;
  let lastStderr = '';
  let bestTemp: string | null = null;
  let bestSize = Number.POSITIVE_INFINITY;

  const tryEncode = async (scale: number, quality: number): Promise<number> => {
    if (req.signal?.aborted) throw createAbortError();
    step += 1;
    req.onProgress?.({
      jobId: req.jobId,
      status: 'compressing',
      percent: Math.min(95, Math.round((step / maxSteps) * 95)),
      phaseLabel:
        fmt === 'png'
          ? `Scaling ${Math.round(scale * 100)}%`
          : `q=${quality} · ${Math.round(scale * 100)}%`,
    });

    const tempPath = buildTempPath(finalOutputPath, `img${step}`);
    const args = buildImageArgs(
      req.inputPath,
      tempPath,
      fmt,
      quality,
      scale,
      hasAlpha,
      advanced.stripMetadata,
    );
    const res = await runProcess(req.capabilities.ffmpegPath, args, {
      signal: req.signal,
      timeoutMs: 30_000,
    });
    lastStderr = res.stderr || lastStderr;
    if (res.aborted) {
      await safeUnlink(tempPath);
      throw createAbortError();
    }
    if (res.code !== 0) {
      await safeUnlink(tempPath);
      throw new Error(`Image encoder (${fmt}) failed with code ${res.code}: ${res.stderr.trim().slice(-400)}`);
    }

    const size = await getFileSize(tempPath);
    if (size > 0 && size < bestSize) {
      if (bestTemp) await safeUnlink(bestTemp);
      bestTemp = tempPath;
      bestSize = size;
    } else {
      await safeUnlink(tempPath);
    }
    return size;
  };

  try {
    for (const scale of IMAGE_SCALES) {
      if (fmt === 'png') {
        const size = await tryEncode(scale, 90);
        if (size > 0 && size < req.targetBytes) {
          if (bestTemp) await atomicMove(bestTemp, finalOutputPath);
          return {
            outputPath: finalOutputPath,
            outputSizeBytes: size,
            underTarget: true,
            encoderUsed: 'png',
            encoderReason: `Lossless PNG (compression level 9${scale < 1 ? `, scaled ${Math.round(scale * 100)}%` : ''}) fit under target.`,
            ffmpegStderr: lastStderr.trim(),
          };
        }
        continue;
      }

      const qualities = scale === 1.0 ? IMAGE_QUALITIES : IMAGE_SCALED_QUALITIES;
      for (const q of qualities) {
        const size = await tryEncode(scale, q);
        if (size > 0 && size < req.targetBytes) {
          if (bestTemp) await atomicMove(bestTemp, finalOutputPath);
          const alphaNote = fmt === 'webp' && hasAlpha ? ' with alpha preserved' : '';
          return {
            outputPath: finalOutputPath,
            outputSizeBytes: size,
            underTarget: true,
            encoderUsed: fmt === 'webp' ? 'libwebp' : fmt === 'jpeg' ? 'mjpeg' : 'libjxl',
            encoderReason: `${fmt.toUpperCase()} q=${q}${scale < 1 ? ` @ ${Math.round(scale * 100)}%` : ''}${alphaNote} fit strictly under target.`,
            compatibilityNote:
              fmt === 'jxl'
                ? 'JPEG XL has limited embed support in older Discord clients; WebP or JPEG is safer.'
                : undefined,
            ffmpegStderr: lastStderr.trim(),
          };
        }
      }
    }

    if (bestTemp) await safeUnlink(bestTemp);
    return {
      outputSizeBytes: Number.isFinite(bestSize) ? bestSize : req.media.sizeBytes,
      underTarget: false,
      warningMessage: `Could not fit image under ${formatBytes(req.targetBytes)} (smallest attempt: ${formatBytes(Number.isFinite(bestSize) ? bestSize : req.media.sizeBytes)}).`,
      encoderUsed: fmt,
      encoderReason: 'Iterative quality and scale search reached minimum rung without fitting under target.',
      ffmpegStderr: lastStderr.trim(),
    };
  } catch (err) {
    if (bestTemp) await safeUnlink(bestTemp);
    throw err;
  }
}

export function computeAudioTargetKbps(
  targetBytes: number,
  durationSec: number,
  codec: 'aac' | 'libopus' | 'libmp3lame',
): { kbps: number; channels: 1 | 2 } {
  const safeDuration = Math.max(durationSec, 0.1);
  const safeTarget = Math.floor(targetBytes * 0.965);
  const overhead = Math.max(32 * 1024, Math.floor(safeDuration * 1200));
  const rawKbps = Math.floor(((safeTarget - overhead) * 8) / safeDuration / 1000);
  const maxCap = codec === 'libopus' ? 192 : codec === 'aac' ? 256 : 320;
  const kbps = Math.max(16, Math.min(maxCap, rawKbps));
  const channels: 1 | 2 = kbps <= 40 ? 1 : 2;
  return { kbps, channels };
}

export async function compressAudio(req: FileCompressRequest): Promise<FileCompressResult> {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  const durationSec = Math.max(req.media.durationSec ?? 1, 0.1);
  const useOpus = req.profile === 'quality' && !advanced.strictAppleCompat;
  const codec: 'aac' | 'libopus' | 'libmp3lame' = useOpus ? 'libopus' : 'aac';
  const ext = codec === 'libopus' ? '.ogg' : '.m4a';

  const finalOutputPath = await buildOutputPath(req.inputPath, ext, {
    outputDir: advanced.outputDir,
    outputSuffix: advanced.outputSuffix,
  });

  let { kbps, channels } = computeAudioTargetKbps(req.targetBytes, durationSec, codec);
  if (typeof advanced.maxAudioKbps === 'number' && advanced.maxAudioKbps > 0) {
    kbps = Math.min(kbps, advanced.maxAudioKbps);
    if (kbps <= 40) channels = 1;
  }
  if (req.media.audioChannels === 1) {
    channels = 1;
  }

  let lastStderr = '';
  let bestSize = Number.POSITIVE_INFINITY;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (req.signal?.aborted) throw createAbortError();
    req.onProgress?.({
      jobId: req.jobId,
      status: attempt > 1 ? 'retrying' : 'compressing',
      percent: attempt === 1 ? 30 : 70,
      attempt,
      maxAttempts: 2,
      phaseLabel: `${codec} ${kbps}k${channels === 1 ? ' mono' : ''}`,
    });

    const tempPath = buildTempPath(finalOutputPath, `aud${attempt}`);
    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', req.inputPath];
    if (advanced.stripMetadata) {
      args.push('-map_metadata', '-1');
    }
    args.push('-vn', '-c:a', codec, '-b:a', `${kbps}k`, '-ac', String(channels), '-ar', '48000');
    if (codec === 'libopus') {
      args.push('-application', kbps < 32 ? 'voip' : 'audio');
    } else if (codec === 'aac') {
      args.push('-movflags', '+faststart');
    }
    args.push(tempPath);

    try {
      const res = await runProcess(req.capabilities.ffmpegPath, args, {
        signal: req.signal,
        timeoutMs: 120_000,
      });
      lastStderr = res.stderr || lastStderr;
      if (res.aborted) throw createAbortError();
      if (res.code !== 0) {
        throw new Error(`Audio encoder (${codec}) failed with code ${res.code}: ${res.stderr.trim().slice(-400)}`);
      }
      const size = await getFileSize(tempPath);
      if (size < bestSize) bestSize = size;
      if (size > 0 && size < req.targetBytes) {
        await atomicMove(tempPath, finalOutputPath);
        return {
          outputPath: finalOutputPath,
          outputSizeBytes: size,
          underTarget: true,
          encoderUsed: codec,
          encoderReason: `${codec.toUpperCase()} @ ${kbps} kbps (${channels === 1 ? 'mono' : 'stereo'}) fit strictly under target.`,
          ffmpegStderr: lastStderr.trim(),
        };
      }
      await safeUnlink(tempPath);
      const ratio = ((req.targetBytes * 0.95) / Math.max(1, size));
      kbps = Math.max(16, Math.floor(kbps * Math.min(ratio, 0.92)));
      if (kbps <= 40) channels = 1;
    } catch (err) {
      await safeUnlink(tempPath);
      throw err;
    }
  }

  return {
    outputSizeBytes: Number.isFinite(bestSize) ? bestSize : req.media.sizeBytes,
    underTarget: false,
    warningMessage: `Could not fit audio under ${formatBytes(req.targetBytes)} (best: ${formatBytes(Number.isFinite(bestSize) ? bestSize : req.media.sizeBytes)}).`,
    encoderUsed: codec,
    encoderReason: 'Audio reached minimum bitrate without fitting under target.',
    ffmpegStderr: lastStderr.trim(),
  };
}

function zipBufferAsync(fileName: string, data: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    zip(
      { [fileName]: [data, { level: 9 }] },
      { level: 9 },
      (err, out) => {
        if (signal?.aborted) {
          reject(createAbortError());
          return;
        }
        if (err) reject(err);
        else resolve(out);
      },
    );
  });
}

export async function compressGeneralFile(req: FileCompressRequest): Promise<FileCompressResult> {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  req.onProgress?.({
    jobId: req.jobId,
    status: 'compressing',
    percent: 25,
    indeterminate: true,
    phaseLabel: 'ZIP DEFLATE level 9',
  });

  if (req.signal?.aborted) throw createAbortError();
  const data = await readFile(req.inputPath);
  const originalSize = data.byteLength;
  const entryName = basename(req.inputPath);

  const compressed = await zipBufferAsync(entryName, new Uint8Array(data), req.signal);
  const compressedSize = compressed.byteLength;

  // Honest incompressible detection: never emit a broken/truncated archive
  if (compressedSize >= req.targetBytes) {
    const savedPct =
      originalSize > 0 ? Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 100)) : 0;
    return {
      outputSizeBytes: compressedSize,
      underTarget: false,
      encoderUsed: 'fflate-zip-9',
      encoderReason: 'Pure-JS ZIP DEFLATE (level 9) attempted — data is incompressible for this limit.',
      warningMessage: `Incompressible data: ${formatBytes(originalSize)} → ${formatBytes(compressedSize)} (${savedPct}% saved). Cannot fit under ${formatBytes(req.targetBytes)} — try splitting the archive or raising the limit.`,
    };
  }

  const finalOutputPath = await buildOutputPath(req.inputPath, '.zip', {
    outputDir: advanced.outputDir,
    outputSuffix: advanced.outputSuffix,
  });
  const tempPath = buildTempPath(finalOutputPath, 'zip');
  try {
    await writeFile(tempPath, compressed);
    await atomicMove(tempPath, finalOutputPath);
  } catch (err) {
    await safeUnlink(tempPath);
    throw err;
  }

  return {
    outputPath: finalOutputPath,
    outputSizeBytes: compressedSize,
    underTarget: true,
    encoderUsed: 'fflate-zip-9',
    encoderReason: 'Compressed with pure-JS ZIP (DEFLATE level 9) — opens natively on Windows, macOS, and Linux.',
  };
}
