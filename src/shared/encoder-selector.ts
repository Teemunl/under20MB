import type {
  AdvancedOptions,
  CompressionProfile,
  EncoderSelection,
  HardwareCapabilities,
  MediaProbeInfo,
} from './types';

export interface EncoderSelectionRequest {
  capabilities: HardwareCapabilities;
  media: MediaProbeInfo;
  targetBytes: number;
  profile: CompressionProfile;
  advanced?: Partial<AdvancedOptions>;
  estimatedH264Bppf?: number;
}

/**
 * Pure cross-platform encoder auto-selector.
 * Stubbed during scaffold — full ranking matrix implemented by engine-builder.
 */
export function selectEncoder(req: EncoderSelectionRequest): EncoderSelection {
  const { capabilities, profile } = req;

  if (profile === 'quality' && capabilities.encoders.libsvtav1?.available) {
    return {
      videoEncoder: 'libsvtav1',
      audioEncoder: req.advanced?.strictAppleCompat ? 'aac' : 'libopus',
      container: 'mp4',
      backend: 'cpu',
      passes: 2,
      preset: '6',
      reason: 'SVT-AV1 2-pass selected for maximum quality per byte.',
      compatibilityNote:
        'AV1+Opus MP4 embeds cleanly on desktop & most modern devices; older phones may show a download card. Switch to Discord Embed for 100% inline playback.',
      fallbackUsed: false,
      hwVendor: 'cpu',
    };
  }

  return {
    videoEncoder: 'libx264',
    audioEncoder: 'aac',
    container: 'mp4',
    backend: 'cpu',
    passes: 2,
    preset: 'medium',
    reason: `libx264 2-pass selected for 100% Discord inline playback on ${capabilities.cpu.threads}-thread CPU.`,
    fallbackUsed: profile === 'gpu',
    hwVendor: 'cpu',
  };
}
