import { selectEncoder } from './encoder-selector';
import {
  DEFAULT_ADVANCED_OPTIONS,
  type AdvancedOptions,
  type CompressionPlan,
  type CompressionProfile,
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

/**
 * Pure deterministic compression planner (budgeting + BPPF ladder).
 * Stubbed during scaffold — full math, adaptive audio tiers, and BPPF ladder implemented by engine-builder.
 */
export function computeCompressionPlan(req: CompressionPlanRequest): CompressionPlan {
  const advanced: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS, ...req.advanced };
  const margin = req.profile === 'gpu' ? 0.94 : 0.965;
  const safeTargetBytes = Math.floor(req.targetBytes * margin);
  const durationSec = Math.max(req.media.durationSec ?? 1, 0.1);
  const containerOverheadBytes = Math.max(
    64 * 1024,
    Math.floor(durationSec * 4000),
    Math.floor(req.targetBytes * 0.015),
  );
  const totalBits = Math.max(0, (safeTargetBytes - containerOverheadBytes) * 8);
  const totalKbps = totalBits / durationSec / 1000;
  const audioKbps = req.media.hasAudio === false || advanced.maxAudioKbps === 0 ? 0 : 96;
  const videoKbps = req.retryVideoKbps ?? Math.max(60, Math.floor(totalKbps - audioKbps));
  const width = req.media.width ?? 1280;
  const height = req.media.height ?? 720;
  const fps = req.media.fps ?? 30;
  const bppf = (videoKbps * 1000) / Math.max(1, width * height * fps);

  const encoderSelection = selectEncoder({
    capabilities: req.capabilities,
    media: req.media,
    targetBytes: req.targetBytes,
    profile: req.profile,
    advanced,
    estimatedH264Bppf: bppf,
  });

  return {
    category: req.media.category,
    targetBytes: req.targetBytes,
    safeTargetBytes,
    containerOverheadBytes,
    videoKbps,
    audioKbps,
    audioChannels: audioKbps === 0 ? 0 : 2,
    width,
    height,
    fps,
    bppf,
    encoderSelection,
    warnings: [],
  };
}
