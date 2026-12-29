import { getCodecFamily, getMinBppf, selectEncoder } from './encoder-selector';
import {
  DEFAULT_ADVANCED_OPTIONS,
  type AdvancedOptions,
  type AudioEncoderId,
  type CompressionPlan,
  type CompressionProfile,
  type ConcreteCodecFamily,
  type HardwareCapabilities,
  type MediaProbeInfo,
} from './types';

export interface CompressionPlanRequest {
  capabilities: HardwareCapabilities;
  media: MediaProbeInfo;
  targetBytes: number;
  profile: CompressionProfile;
  advanced?: Partial<AdvancedOptions>;
  retryVideoKbps?: number;
}

export interface BudgetBreakdown {
  safeTargetBytes: number;
  containerOverheadBytes: number;
  totalBits: number;
  totalBps: number;
  totalKbps: number;
}

export interface AudioSelection {
  audioKbps: number;
  audioChannels: 0 | 1 | 2;
}

const CANDIDATE_HEIGHTS = [1080, 720, 540, 480, 360] as const;

export function makeEven(value: number): number {
  const rounded = Math.floor(value / 2) * 2;
  return Math.max(2, rounded);
}

export function computeBudget(
  targetBytes: number,
  durationSec: number,
  profile: CompressionProfile,
): BudgetBreakdown {
  const margin = profile === 'gpu' ? 0.94 : 0.965;
  const safeTargetBytes = Math.floor(targetBytes * margin);
  const safeDuration = Math.max(durationSec, 0.1);
  const containerOverheadBytes = Math.max(
    64 * 1024,
    Math.floor(safeDuration * 4000),
    Math.floor(targetBytes * 0.015),
  );
  const totalBits = Math.max(0, (safeTargetBytes - containerOverheadBytes) * 8);
  const totalBps = totalBits / safeDuration;
  const totalKbps = totalBps / 1000;

  return {
    safeTargetBytes,
    containerOverheadBytes,
    totalBits,
    totalBps,
    totalKbps,
  };
}

export function selectAdaptiveAudio(
  totalKbps: number,
  audioEncoder: AudioEncoderId,
  sourceAudioKbps?: number,
  sourceChannels?: number,
  maxAudioKbps?: number | null,
): AudioSelection {
  if (audioEncoder === 'none' || maxAudioKbps === 0) {
    return { audioKbps: 0, audioChannels: 0 };
  }

  const isOpus = audioEncoder === 'libopus';
  let kbps: number;
  let channels: 1 | 2;

  if (totalKbps >= 1200) {
    kbps = isOpus ? 96 : 128;
    channels = 2;
  } else if (totalKbps >= 700) {
    kbps = isOpus ? 64 : 96;
    channels = 2;
  } else if (totalKbps >= 400) {
    kbps = isOpus ? 48 : 64;
    channels = 2;
  } else if (totalKbps >= 220) {
    kbps = isOpus ? 32 : 48;
    channels = 1;
  } else {
    kbps = isOpus ? 24 : 32;
    channels = 1;
  }

  // Respect mono source
  if (sourceChannels === 1) {
    channels = 1;
  }

  // Never upscale audio bitrate above source
  if (typeof sourceAudioKbps === 'number' && sourceAudioKbps > 0) {
    kbps = Math.min(kbps, Math.max(24, Math.floor(sourceAudioKbps)));
  }

  // Respect user max audio bitrate cap
  if (typeof maxAudioKbps === 'number' && maxAudioKbps > 0) {
    kbps = Math.min(kbps, Math.floor(maxAudioKbps));
    if (kbps <= 40) channels = 1;
  }

  // Keep audio from starving video on ultra-tight targets
  const maxAudioShareKbps = Math.max(isOpus ? 24 : 32, Math.floor(totalKbps * 0.25));
  if (totalKbps > 40 && kbps > maxAudioShareKbps) {
    kbps = maxAudioShareKbps;
    if (kbps <= 40) channels = 1;
  }

  return { audioKbps: Math.max(0, kbps), audioChannels: kbps === 0 ? 0 : channels };
}

export function computeScaleDimensions(
  srcWidth: number,
  srcHeight: number,
  targetHeight: number,
): { width: number; height: number } {
  const safeSrcW = Math.max(2, srcWidth);
  const safeSrcH = Math.max(2, srcHeight);
  const clampedH = Math.min(safeSrcH, targetHeight);
  const h = makeEven(clampedH);
  const aspect = safeSrcW / safeSrcH;
  const w = makeEven(Math.min(safeSrcW, Math.round(h * aspect)));
  return { width: w, height: h };
}

export function computeBppf(videoKbps: number, width: number, height: number, fps: number): number {
  return (videoKbps * 1000) / Math.max(1, width * height * fps);
}

interface LadderChoice {
  width: number;
  height: number;
  fps: number;
  bppf: number;
  lowQualityWarning: boolean;
}

function buildHeightCandidates(srcHeight: number, maxHeight: number | null): number[] {
  const cap = maxHeight && maxHeight > 0 ? Math.min(srcHeight, maxHeight) : srcHeight;
  const cappedEven = makeEven(cap);
  const set = new Set<number>([cappedEven]);
  for (const h of CANDIDATE_HEIGHTS) {
    if (h <= cap) set.add(makeEven(h));
  }
  return Array.from(set).sort((a, b) => b - a);
}

function pickLadderStep(
  srcWidth: number,
  srcHeight: number,
  srcFps: number,
  videoKbps: number,
  family: ConcreteCodecFamily,
  advanced: AdvancedOptions,
): LadderChoice {
  const minBppf = getMinBppf(family);
  const heights = buildHeightCandidates(srcHeight, advanced.maxHeight);
  const cappedFps =
    advanced.maxFps && advanced.maxFps > 0 ? Math.min(srcFps, advanced.maxFps) : srcFps;

  // Ordered candidate rungs following spec #8:
  // Step 60 -> 30 before dropping below 720p; allow 30 -> 24 only below 480p (or as last resort).
  const rungs: Array<{ height: number; fps: number }> = [];

  if (cappedFps > 30) {
    for (const h of heights) {
      if (h >= 720) {
        rungs.push({ height: h, fps: cappedFps });
        rungs.push({ height: h, fps: 30 });
      } else {
        rungs.push({ height: h, fps: 30 });
        if (h < 480) {
          rungs.push({ height: h, fps: 24 });
        }
      }
    }
    // Ensure 24fps fallback exists on lowest rung even if source was >= 480p
    const lowest = heights[heights.length - 1];
    if (!rungs.some((r) => r.height === lowest && r.fps === 24)) {
      rungs.push({ height: lowest, fps: 24 });
    }
  } else {
    for (const h of heights) {
      rungs.push({ height: h, fps: cappedFps });
      if (h < 480 && cappedFps > 24) {
        rungs.push({ height: h, fps: 24 });
      }
    }
    const lowest = heights[heights.length - 1];
    if (cappedFps > 24 && !rungs.some((r) => r.height === lowest && r.fps === 24)) {
      rungs.push({ height: lowest, fps: 24 });
    }
  }

  for (const rung of rungs) {
    const dims = computeScaleDimensions(srcWidth, srcHeight, rung.height);
    const bppf = computeBppf(videoKbps, dims.width, dims.height, rung.fps);
    if (bppf >= minBppf) {
      return {
        width: dims.width,
        height: dims.height,
        fps: rung.fps,
        bppf,
        lowQualityWarning: false,
      };
    }
  }

  // Nothing met minBppf — return lowest rung and flag lowQualityWarning
  const last = rungs[rungs.length - 1] ?? { height: heights[heights.length - 1], fps: Math.min(cappedFps, 24) };
  const dims = computeScaleDimensions(srcWidth, srcHeight, last.height);
  return {
    width: dims.width,
    height: dims.height,
    fps: last.fps,
    bppf: computeBppf(videoKbps, dims.width, dims.height, last.fps),
    lowQualityWarning: true,
  };
}

/**
 * Computes the reduced video bitrate for an overshoot retry using the #8 formula:
 * ratio = (targetBytes * 0.96) / actualBytes; clamped <= 0.90 and floor 32 kbps.
 */
export function computeRetryVideoKbps(
  currentVideoKbps: number,
  targetBytes: number,
  actualOutputBytes: number,
): number {
  if (actualOutputBytes <= 0) {
    return Math.max(32, Math.floor(currentVideoKbps * 0.85));
  }
  const ratio = (targetBytes * 0.96) / actualOutputBytes;
  return Math.floor(Math.max(32, currentVideoKbps * Math.min(ratio, 0.9)));
}

function minViableVideoKbps(family: ConcreteCodecFamily): number {
  if (family === 'h264') return 60;
  if (family === 'hevc') return 45;
  return 35;
}

/**
 * Pure deterministic compression planner (budgeting, adaptive audio tiers, BPPF ladder).
 * Contains zero Node built-in imports.
 */
export function computeCompressionPlan(req: CompressionPlanRequest): CompressionPlan {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  const { media, targetBytes, profile, capabilities } = req;
  const warnings: string[] = [];

  // Skip-if-already-strictly-under-target check
  const skipReason =
    advanced.allowSkipIfUnderLimit &&
    !req.retryVideoKbps &&
    media.sizeBytes > 0 &&
    media.sizeBytes < targetBytes
      ? `Already under target (${media.sizeBytes.toLocaleString('en-US')} B < ${targetBytes.toLocaleString('en-US')} B).`
      : undefined;

  const durationSec = Math.max(media.durationSec ?? 1, 0.1);
  const srcWidth = makeEven(Math.max(2, media.width ?? 1280));
  const srcHeight = makeEven(Math.max(2, media.height ?? 720));
  const srcFps = Math.max(1, media.fps ?? 30);

  const budget = computeBudget(targetBytes, durationSec, profile);

  // Non-video fast plan
  if (media.category !== 'video') {
    const isAudio = media.category === 'audio';
    let audioKbps = 0;
    let audioChannels: 0 | 1 | 2 = 0;
    if (isAudio) {
      const cap = advanced.maxAudioKbps && advanced.maxAudioKbps > 0 ? advanced.maxAudioKbps : 256;
      const raw = Math.floor(budget.totalKbps);
      audioKbps = Math.max(16, Math.min(cap, raw));
      audioChannels = media.audioChannels === 1 || audioKbps <= 40 ? 1 : 2;
      if (raw < 24) {
        warnings.push('Target too small for audio duration — heavy compression applied.');
      }
    }
    const encoderSelection = selectEncoder({
      capabilities,
      media,
      targetBytes,
      profile,
      advanced,
    });
    return {
      category: media.category,
      targetBytes,
      safeTargetBytes: budget.safeTargetBytes,
      containerOverheadBytes: budget.containerOverheadBytes,
      videoKbps: 0,
      audioKbps,
      audioChannels,
      width: media.width ?? 0,
      height: media.height ?? 0,
      fps: media.fps ?? 0,
      bppf: 0,
      encoderSelection,
      skipReason,
      warnings,
    };
  }

  // First pass: estimate video bitrate assuming H.264/AAC so Fast GPU can decide H.264 vs AV1/HEVC
  const preliminaryAudio = selectAdaptiveAudio(
    budget.totalKbps,
    media.hasAudio === false ? 'none' : profile === 'quality' ? 'libopus' : 'aac',
    media.audioBitrateKbps,
    media.audioChannels,
    advanced.maxAudioKbps,
  );
  const preliminaryVideoKbps =
    req.retryVideoKbps ?? Math.max(32, Math.floor((budget.totalBps - preliminaryAudio.audioKbps * 1000) / 1000));

  const cappedInitialH =
    advanced.maxHeight && advanced.maxHeight > 0 ? Math.min(srcHeight, advanced.maxHeight) : srcHeight;
  const cappedInitialFps =
    advanced.maxFps && advanced.maxFps > 0 ? Math.min(srcFps, advanced.maxFps) : srcFps;
  const initialDims = computeScaleDimensions(srcWidth, srcHeight, cappedInitialH);
  const estimatedH264Bppf = computeBppf(
    preliminaryVideoKbps,
    initialDims.width,
    initialDims.height,
    Math.min(cappedInitialFps, 30),
  );

  // Select optimal encoder
  const encoderSelection = selectEncoder({
    capabilities,
    media,
    targetBytes,
    profile,
    advanced,
    estimatedH264Bppf,
  });

  // Final audio allocation matching selected audio encoder
  const audioSel = selectAdaptiveAudio(
    budget.totalKbps,
    encoderSelection.audioEncoder,
    media.audioBitrateKbps,
    media.audioChannels,
    advanced.maxAudioKbps,
  );

  const computedVideoKbps = Math.floor((budget.totalBps - audioSel.audioKbps * 1000) / 1000);
  const videoKbps = req.retryVideoKbps ?? Math.max(32, computedVideoKbps);

  const family = getCodecFamily(encoderSelection.videoEncoder);
  const minViable = minViableVideoKbps(family);

  if (videoKbps < minViable) {
    warnings.push(
      `Target too small for duration (${videoKbps} kbps video budget) — extreme compression or trim recommended.`,
    );
  }

  // Pick resolution & FPS via BPPF ladder for chosen codec family
  const ladder = pickLadderStep(srcWidth, srcHeight, srcFps, videoKbps, family, advanced);

  if (ladder.lowQualityWarning) {
    warnings.push(
      `Low bitrate density (${ladder.bppf.toFixed(3)} BPPF at ${ladder.width}x${ladder.height}@${Math.round(ladder.fps)}fps) — consider trimming or raising the target size.`,
    );
  }

  const needsScale = ladder.width !== srcWidth || ladder.height !== srcHeight;
  const scaleFilter = needsScale ? `scale=${ladder.width}:${ladder.height}:flags=lanczos` : undefined;

  return {
    category: 'video',
    targetBytes,
    safeTargetBytes: budget.safeTargetBytes,
    containerOverheadBytes: budget.containerOverheadBytes,
    videoKbps,
    audioKbps: audioSel.audioKbps,
    audioChannels: audioSel.audioChannels,
    width: ladder.width,
    height: ladder.height,
    fps: ladder.fps,
    bppf: ladder.bppf,
    encoderSelection,
    scaleFilter,
    lowQualityWarning: ladder.lowQualityWarning || videoKbps < minViable,
    skipReason,
    warnings,
  };
}
