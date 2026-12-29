import {
  computeCompressionPlan,
  computeRetryVideoKbps,
} from '../shared/compression-planner';
import { getCodecFamily, getEncoderVendor } from '../shared/encoder-selector';
import {
  DEFAULT_ADVANCED_OPTIONS,
  type AdvancedOptions,
  type AudioEncoderId,
  type CompressionPlan,
  type CompressionProfile,
  type EncoderId,
  type EncoderSelection,
  type HardwareCapabilities,
  type MediaProbeInfo,
  type ProgressEvent,
} from '../shared/types';
import {
  atomicMove,
  buildOutputPath,
  buildPassLogPrefix,
  buildTempPath,
  cleanupPassLogs,
  createAbortError,
  formatBytes,
  getFileSize,
  nullSink,
  parseFfmpegProgressLine,
  runProcess,
  safeUnlink,
  toForwardSlashes,
} from './utils';

export const MAX_VIDEO_ATTEMPTS = 4;

export interface VideoCompressRequest {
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

export interface VideoCompressResult {
  outputPath: string;
  outputSizeBytes: number;
  plan: CompressionPlan;
  attempt: number;
  encoderUsed: EncoderId;
  encoderReason: string;
  compatibilityNote?: string;
  ffmpegStderr: string;
  warnings: string[];
}

export interface VideoEncodeArgOptions {
  inputPath: string;
  outputPath: string;
  plan: CompressionPlan;
  media: MediaProbeInfo;
  advanced: AdvancedOptions;
  pass?: 1 | 2;
  passLogPrefix?: string;
  forceCbr?: boolean;
  vaapiRenderNode?: string;
  cpuThreads?: number;
  useMaxrateCap?: boolean;
}

function buildAudioArgs(
  audioEncoder: AudioEncoderId,
  audioKbps: number,
  audioChannels: 0 | 1 | 2,
): string[] {
  if (audioEncoder === 'none' || audioKbps <= 0 || audioChannels === 0) {
    return ['-an'];
  }
  if (audioEncoder === 'libopus') {
    const app = audioKbps < 32 ? 'voip' : 'audio';
    return [
      '-c:a',
      'libopus',
      '-b:a',
      `${audioKbps}k`,
      '-application',
      app,
      '-ac',
      String(audioChannels),
      '-ar',
      '48000',
    ];
  }
  if (audioEncoder === 'libmp3lame') {
    return ['-c:a', 'libmp3lame', '-b:a', `${audioKbps}k`, '-ac', String(audioChannels), '-ar', '48000'];
  }
  return ['-c:a', 'aac', '-b:a', `${audioKbps}k`, '-ac', String(audioChannels), '-ar', '48000'];
}

function buildVideoFilterChain(plan: CompressionPlan, media: MediaProbeInfo, isVaapi: boolean): string | null {
  const filters: string[] = [];
  if (plan.scaleFilter) {
    filters.push(plan.scaleFilter);
  }
  const srcFps = media.fps ?? 30;
  if (plan.fps > 0 && srcFps > plan.fps + 0.5) {
    filters.push(`fps=${plan.fps}`);
  }
  if (isVaapi) {
    filters.push('format=nv12', 'hwupload');
  }
  return filters.length > 0 ? filters.join(',') : null;
}

/**
 * Pure FFmpeg argument builder honoring every local FFmpeg quirk from #8 & #11:
 * - AMF: named strings ONLY (-usage transcoding -quality quality -rc vbr_peak / cbr), NEVER integer enums, NEVER hqcbr/high_quality.
 * - libsvtav1: FFmpeg -pass 1/-pass 2 -passlogfile <prefix> with -svtav1-params rc=1:fast-decode=1 (NOT native pass=1/2 params).
 * - libx265: forward slashes in -x265-params stats=... and -tag:v hvc1.
 * - Windows null sink NUL on pass 1.
 */
export function buildVideoFfmpegArgs(opts: VideoEncodeArgOptions): string[] {
  const { inputPath, outputPath, plan, media, advanced, pass, passLogPrefix, forceCbr } = opts;
  const enc = plan.encoderSelection.videoEncoder;
  const vendor = getEncoderVendor(enc);
  const family = getCodecFamily(enc);
  const isVaapi = vendor === 'vaapi';
  const vKbps = Math.max(32, Math.floor(plan.videoKbps));
  const durationSec = Math.max(media.durationSec ?? 1, 0.1);
  const threads = Math.max(1, opts.cpuThreads ?? 4);
  const isPass1 = pass === 1;

  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostats',
    '-progress',
    'pipe:1',
  ];

  if (isVaapi) {
    args.push('-vaapi_device', opts.vaapiRenderNode ?? '/dev/dri/renderD128');
  }

  args.push('-i', inputPath);

  // Strip metadata on final pass only
  if (!isPass1 && advanced.stripMetadata) {
    args.push('-map_metadata', '-1');
  }

  const vf = buildVideoFilterChain(plan, media, isVaapi);
  if (vf) {
    args.push('-vf', vf);
  }

  args.push('-c:v', enc);

  if (enc === 'libx264') {
    const level = plan.width * plan.height >= 1920 * 1080 && plan.fps > 30 ? '4.2' : '4.1';
    args.push(
      '-preset',
      plan.encoderSelection.preset ?? 'medium',
      '-profile:v',
      'high',
      '-level:v',
      level,
      '-b:v',
      `${vKbps}k`,
      '-pix_fmt',
      'yuv420p',
    );
    if (opts.useMaxrateCap || durationSec < 10) {
      args.push(
        '-maxrate',
        `${Math.round(vKbps * 1.5)}k`,
        '-bufsize',
        `${Math.round(vKbps * 2)}k`,
      );
    }
    if (pass && passLogPrefix) {
      args.push('-pass', String(pass), '-passlogfile', passLogPrefix);
    }
  } else if (enc === 'libx265') {
    const pools = Math.min(threads, 16);
    const x265Parts = ['log-level=error', `pools=${pools}`];
    if (pass && passLogPrefix) {
      const statsPath = toForwardSlashes(`${passLogPrefix}.log`);
      x265Parts.push(`pass=${pass}`, `stats=${statsPath}`);
    }
    args.push(
      '-preset',
      plan.encoderSelection.preset ?? 'medium',
      '-b:v',
      `${vKbps}k`,
      '-x265-params',
      x265Parts.join(':'),
      '-pix_fmt',
      'yuv420p10le',
      '-tag:v',
      'hvc1',
    );
  } else if (enc === 'libsvtav1') {
    args.push(
      '-preset',
      plan.encoderSelection.preset ?? '6',
      '-b:v',
      `${vKbps}k`,
      '-svtav1-params',
      'rc=1:fast-decode=1',
      '-pix_fmt',
      'yuv420p10le',
    );
    if (pass && passLogPrefix) {
      args.push('-pass', String(pass), '-passlogfile', passLogPrefix);
    }
  } else if (enc === 'libvpx-vp9') {
    args.push(
      '-b:v',
      `${vKbps}k`,
      '-deadline',
      'good',
      '-cpu-used',
      isPass1 ? '4' : '2',
      '-row-mt',
      '1',
      '-pix_fmt',
      'yuv420p',
    );
    if (pass && passLogPrefix) {
      args.push('-pass', String(pass), '-passlogfile', passLogPrefix);
    }
  } else if (vendor === 'amd') {
    // CRITICAL (#8): named strings ONLY, NEVER integer enums, NEVER -usage high_quality -rc hqcbr!
    if (forceCbr) {
      args.push(
        '-usage',
        'transcoding',
        '-quality',
        'quality',
        '-rc',
        'cbr',
        '-b:v',
        `${vKbps}k`,
        '-maxrate',
        `${vKbps}k`,
        '-bufsize',
        `${vKbps}k`,
        '-pix_fmt',
        'yuv420p',
      );
    } else {
      args.push(
        '-usage',
        'transcoding',
        '-quality',
        'quality',
        '-rc',
        'vbr_peak',
        '-b:v',
        `${vKbps}k`,
        '-maxrate',
        `${Math.round(vKbps * 1.2)}k`,
        '-bufsize',
        `${Math.round(vKbps * 2)}k`,
        '-pix_fmt',
        'yuv420p',
      );
    }
    if (family === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  } else if (vendor === 'nvidia') {
    args.push(
      '-preset',
      plan.encoderSelection.preset ?? 'p6',
      '-rc',
      forceCbr ? 'cbr' : 'vbr',
      '-multipass',
      forceCbr ? 'fullres' : 'qres',
      '-b:v',
      `${vKbps}k`,
      '-maxrate',
      `${Math.round(vKbps * (forceCbr ? 1 : 1.25))}k`,
      '-bufsize',
      `${Math.round(vKbps * (forceCbr ? 1 : 2))}k`,
      '-pix_fmt',
      'yuv420p',
    );
    if (family === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  } else if (vendor === 'intel') {
    args.push(
      '-preset',
      plan.encoderSelection.preset ?? 'slow',
      '-b:v',
      `${vKbps}k`,
      '-maxrate',
      `${Math.round(vKbps * (forceCbr ? 1 : 1.25))}k`,
      '-bufsize',
      `${Math.round(vKbps * (forceCbr ? 1 : 2))}k`,
      '-pix_fmt',
      'nv12',
    );
    if (family === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  } else if (vendor === 'apple') {
    args.push(
      '-b:v',
      `${vKbps}k`,
      '-maxrate',
      `${Math.round(vKbps * (forceCbr ? 1 : 1.25))}k`,
      '-allow_sw',
      '0',
      '-realtime',
      '0',
      '-pix_fmt',
      'yuv420p',
    );
    if (family === 'h264') {
      args.push('-profile:v', 'high');
    } else if (family === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  } else if (vendor === 'vaapi') {
    args.push(
      '-rc_mode',
      forceCbr ? 'CBR' : 'VBR',
      '-b:v',
      `${vKbps}k`,
      '-maxrate',
      `${Math.round(vKbps * (forceCbr ? 1 : 1.25))}k`,
      '-bufsize',
      `${Math.round(vKbps * (forceCbr ? 1 : 2))}k`,
    );
    if (family === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  }

  if (isPass1) {
    args.push('-an', '-f', 'null', nullSink());
  } else {
    args.push(...buildAudioArgs(plan.encoderSelection.audioEncoder, plan.audioKbps, plan.audioChannels));
    if (plan.encoderSelection.container === 'mp4') {
      args.push('-movflags', '+faststart');
    }
    args.push(outputPath);
  }

  return args;
}

function makeProgressEmitter(
  jobId: string,
  durationSec: number,
  pass: number,
  totalPasses: number,
  attempt: number,
  maxAttempts: number,
  onProgress?: (event: ProgressEvent) => void,
) {
  let outTimeUs = 0;
  let speed: number | undefined;
  let totalSize: number | undefined;
  let lastEmitMs = 0;

  return (line: string) => {
    if (!onProgress) return;
    const kv = parseFfmpegProgressLine(line);
    if (!kv) return;
    if (kv.key === 'out_time_us') {
      const n = Number(kv.value);
      if (Number.isFinite(n) && n >= 0) outTimeUs = n;
    } else if (kv.key === 'speed') {
      const m = kv.value.match(/([\d.]+)x/i);
      if (m?.[1]) speed = Number(m[1]);
    } else if (kv.key === 'total_size') {
      const n = Number(kv.value);
      if (Number.isFinite(n) && n >= 0) totalSize = n;
    } else if (kv.key === 'progress') {
      const now = Date.now();
      const isEnd = kv.value === 'end';
      if (!isEnd && now - lastEmitMs < 120) return;
      lastEmitMs = now;

      const passFraction = durationSec > 0 ? Math.min(1, outTimeUs / 1_000_000 / durationSec) : 0;
      const overallFraction = (pass - 1 + (isEnd ? 1 : passFraction)) / Math.max(1, totalPasses);
      const percent = Math.min(isEnd && pass === totalPasses ? 99 : 98, Math.round(overallFraction * 100));
      const remainingSec = durationSec * (1 - passFraction) + (totalPasses - pass) * durationSec;
      const etaSec = speed && speed > 0.05 ? Math.max(0, Math.round(remainingSec / speed)) : undefined;

      const phaseLabel =
        attempt > 1
          ? `Retry ${attempt - 1} · Pass ${pass}/${totalPasses}`
          : totalPasses > 1
            ? `Pass ${pass}/${totalPasses}`
            : 'Encoding';

      onProgress({
        jobId,
        status: attempt > 1 ? 'retrying' : 'compressing',
        percent,
        pass,
        totalPasses,
        attempt,
        maxAttempts,
        speed,
        etaSec,
        currentOutBytes: totalSize,
        phaseLabel,
      });
    }
  };
}

function fallbackToX264Selection(media: MediaProbeInfo, prev: EncoderSelection): EncoderSelection {
  return {
    videoEncoder: 'libx264',
    audioEncoder: media.hasAudio === false ? 'none' : 'aac',
    container: 'mp4',
    backend: 'cpu',
    passes: 2,
    preset: 'faster',
    reason: `Switched from ${prev.videoEncoder} to libx264 2-pass after overshoot retry for exact target-size convergence.`,
    fallbackUsed: true,
    hwVendor: 'cpu',
  };
}

export async function compressVideo(req: VideoCompressRequest): Promise<VideoCompressResult> {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  const durationSec = Math.max(req.media.durationSec ?? 1, 0.1);
  const warnings: string[] = [];
  let stderrLog = '';
  let retryVideoKbps: number | undefined;
  let forceX264Fallback = false;
  let lastPlan: CompressionPlan | undefined;
  let bestSizeBytes = Number.POSITIVE_INFINITY;
  let finalOutputPath = '';

  for (let attempt = 1; attempt <= MAX_VIDEO_ATTEMPTS; attempt += 1) {
    if (req.signal?.aborted) {
      throw createAbortError();
    }

    const effectiveProfile: CompressionProfile = forceX264Fallback ? 'discord' : req.profile;
    const effectiveAdvanced: AdvancedOptions = forceX264Fallback
      ? { ...advanced, codecOverride: 'libx264' }
      : advanced;

    const plan = computeCompressionPlan({
      capabilities: req.capabilities,
      media: req.media,
      targetBytes: req.targetBytes,
      profile: effectiveProfile,
      advanced: effectiveAdvanced,
      retryVideoKbps,
    });

    if (forceX264Fallback && lastPlan) {
      plan.encoderSelection = fallbackToX264Selection(req.media, lastPlan.encoderSelection);
    }

    lastPlan = plan;
    if (attempt === 1) {
      warnings.push(...plan.warnings);
    }

    const ext = plan.encoderSelection.container === 'webm' ? '.webm' : '.mp4';
    if (!finalOutputPath || !finalOutputPath.toLowerCase().endsWith(ext)) {
      finalOutputPath = await buildOutputPath(req.inputPath, ext, {
        outputDir: advanced.outputDir,
        outputSuffix: advanced.outputSuffix,
      });
    }

    const tempPath = buildTempPath(finalOutputPath, `a${attempt}`);
    const passLogPrefix = plan.encoderSelection.passes === 2 ? buildPassLogPrefix(tempPath) : undefined;
    const forceCbr = req.profile === 'gpu' && !forceX264Fallback && attempt >= 2;
    const totalPasses = plan.encoderSelection.passes;

    try {
      if (totalPasses === 2) {
        const p1Args = buildVideoFfmpegArgs({
          inputPath: req.inputPath,
          outputPath: tempPath,
          plan,
          media: req.media,
          advanced,
          pass: 1,
          passLogPrefix,
          vaapiRenderNode: req.capabilities.vaapiRenderNode,
          cpuThreads: req.capabilities.cpu.threads,
        });

        const p1Res = await runProcess(req.capabilities.ffmpegPath, p1Args, {
          signal: req.signal,
          onStdoutLine: makeProgressEmitter(
            req.jobId,
            durationSec,
            1,
            2,
            attempt,
            MAX_VIDEO_ATTEMPTS,
            req.onProgress,
          ),
        });
        stderrLog = p1Res.stderr || stderrLog;
        if (p1Res.aborted) throw createAbortError();
        if (p1Res.code !== 0) {
          throw new Error(`FFmpeg pass 1 (${plan.encoderSelection.videoEncoder}) failed with code ${p1Res.code}: ${p1Res.stderr.trim().slice(-500)}`);
        }

        const p2Args = buildVideoFfmpegArgs({
          inputPath: req.inputPath,
          outputPath: tempPath,
          plan,
          media: req.media,
          advanced,
          pass: 2,
          passLogPrefix,
          vaapiRenderNode: req.capabilities.vaapiRenderNode,
          cpuThreads: req.capabilities.cpu.threads,
        });

        const p2Res = await runProcess(req.capabilities.ffmpegPath, p2Args, {
          signal: req.signal,
          onStdoutLine: makeProgressEmitter(
            req.jobId,
            durationSec,
            2,
            2,
            attempt,
            MAX_VIDEO_ATTEMPTS,
            req.onProgress,
          ),
        });
        stderrLog = p2Res.stderr || stderrLog;
        if (p2Res.aborted) throw createAbortError();
        if (p2Res.code !== 0) {
          throw new Error(`FFmpeg pass 2 (${plan.encoderSelection.videoEncoder}) failed with code ${p2Res.code}: ${p2Res.stderr.trim().slice(-500)}`);
        }
      } else {
        const singleArgs = buildVideoFfmpegArgs({
          inputPath: req.inputPath,
          outputPath: tempPath,
          plan,
          media: req.media,
          advanced,
          forceCbr,
          vaapiRenderNode: req.capabilities.vaapiRenderNode,
          cpuThreads: req.capabilities.cpu.threads,
        });

        const res = await runProcess(req.capabilities.ffmpegPath, singleArgs, {
          signal: req.signal,
          onStdoutLine: makeProgressEmitter(
            req.jobId,
            durationSec,
            1,
            1,
            attempt,
            MAX_VIDEO_ATTEMPTS,
            req.onProgress,
          ),
        });
        stderrLog = res.stderr || stderrLog;
        if (res.aborted) throw createAbortError();
        if (res.code !== 0) {
          // If a hardware encoder fails at runtime, fall back to libx264 2-pass once
          if (plan.encoderSelection.backend === 'hardware' && !forceX264Fallback) {
            warnings.push(
              `Hardware encoder ${plan.encoderSelection.videoEncoder} failed at runtime — fell back to libx264 2-pass.`,
            );
            forceX264Fallback = true;
            await safeUnlink(tempPath);
            continue;
          }
          throw new Error(`FFmpeg (${plan.encoderSelection.videoEncoder}) failed with code ${res.code}: ${res.stderr.trim().slice(-500)}`);
        }
      }

      const outSize = await getFileSize(tempPath);
      if (outSize < bestSizeBytes) bestSizeBytes = outSize;

      // Hard guarantee: strictly under targetBytes
      if (outSize > 0 && outSize < req.targetBytes) {
        await atomicMove(tempPath, finalOutputPath);
        return {
          outputPath: finalOutputPath,
          outputSizeBytes: outSize,
          plan,
          attempt,
          encoderUsed: plan.encoderSelection.videoEncoder,
          encoderReason: plan.encoderSelection.reason,
          compatibilityNote: plan.encoderSelection.compatibilityNote,
          ffmpegStderr: stderrLog.trim(),
          warnings,
        };
      }

      // Overshoot — remove temp file and calculate tighter retry bitrate
      await safeUnlink(tempPath);

      if (attempt >= MAX_VIDEO_ATTEMPTS) {
        throw new Error(
          `Could not fit video strictly under ${formatBytes(req.targetBytes)} after ${MAX_VIDEO_ATTEMPTS} attempts (best: ${formatBytes(bestSizeBytes)}). Try trimming the video or raising the size limit.`,
        );
      }

      retryVideoKbps = computeRetryVideoKbps(plan.videoKbps, req.targetBytes, outSize);

      // For fast-gpu, fall back to libx264 2-pass on short clips (< 3s) after first overshoot or on attempt >= 2
      if (
        req.profile === 'gpu' &&
        plan.encoderSelection.backend === 'hardware' &&
        ((durationSec < 3 && attempt >= 1) || attempt >= 2)
      ) {
        forceX264Fallback = true;
      }

      warnings.push(
        `Attempt ${attempt} produced ${formatBytes(outSize)} (target < ${formatBytes(req.targetBytes)}); retrying at ${retryVideoKbps} kbps.`,
      );
      req.onProgress?.({
        jobId: req.jobId,
        status: 'retrying',
        percent: 5,
        attempt: attempt + 1,
        maxAttempts: MAX_VIDEO_ATTEMPTS,
        currentOutBytes: outSize,
        phaseLabel: `Retry ${attempt} (${retryVideoKbps} kbps)`,
      });
    } catch (err) {
      await safeUnlink(tempPath);
      throw err;
    } finally {
      if (passLogPrefix) {
        await cleanupPassLogs(passLogPrefix);
      }
    }
  }

  throw new Error(
    `Could not fit video strictly under ${formatBytes(req.targetBytes)} (best: ${formatBytes(bestSizeBytes)}).`,
  );
}
