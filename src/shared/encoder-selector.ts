import type {
  AdvancedOptions,
  AudioEncoderId,
  CompressionProfile,
  ConcreteCodecFamily,
  EncoderId,
  EncoderSelection,
  HardwareCapabilities,
  HwVendor,
  MediaProbeInfo,
  VideoCodecFamily,
} from './types';

export interface EncoderSelectionRequest {
  capabilities: HardwareCapabilities;
  media: MediaProbeInfo;
  targetBytes: number;
  profile: CompressionProfile;
  advanced?: Partial<AdvancedOptions>;
  estimatedH264Bppf?: number;
}

const HW_RANK_BY_FAMILY: Record<ConcreteCodecFamily, readonly EncoderId[]> = {
  h264: ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_videotoolbox', 'h264_vaapi'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'hevc_videotoolbox', 'hevc_vaapi'],
  av1: ['av1_nvenc', 'av1_amf', 'av1_qsv', 'av1_vaapi'],
  vp9: [],
};

const CPU_ENCODER_BY_FAMILY: Record<ConcreteCodecFamily, EncoderId> = {
  h264: 'libx264',
  hevc: 'libx265',
  av1: 'libsvtav1',
  vp9: 'libvpx-vp9',
};

const MIN_BPPF_BY_FAMILY: Record<ConcreteCodecFamily, number> = {
  h264: 0.055,
  hevc: 0.038,
  av1: 0.03,
  vp9: 0.034,
};

const HARD_FLOOR_BPPF_BY_FAMILY: Record<ConcreteCodecFamily, number> = {
  h264: 0.04,
  hevc: 0.028,
  av1: 0.022,
  vp9: 0.025,
};

export const AV1_COMPAT_NOTE =
  'AV1+Opus MP4 embeds cleanly on desktop & most modern devices; older phones may show a download card. Switch to Discord Embed for 100% inline playback.';

export const HEVC_COMPAT_NOTE =
  'HEVC (hvc1) MP4 plays cleanly on Apple/modern desktop apps; some browsers and Linux setups lack HEVC decoding. Switch to Discord Embed for 100% inline playback.';

export const VP9_COMPAT_NOTE =
  'VP9 WebM offers strong compression; some older mobile clients prefer H.264 MP4. Switch to Discord Embed for 100% inline playback.';

export function getCodecFamily(id: EncoderId): ConcreteCodecFamily {
  if (id.startsWith('h264') || id === 'libx264') return 'h264';
  if (id.startsWith('hevc') || id === 'libx265') return 'hevc';
  if (id.startsWith('av1') || id === 'libsvtav1') return 'av1';
  return 'vp9';
}

export function getEncoderVendor(id: EncoderId): HwVendor {
  if (id.endsWith('_nvenc')) return 'nvidia';
  if (id.endsWith('_amf')) return 'amd';
  if (id.endsWith('_qsv')) return 'intel';
  if (id.endsWith('_videotoolbox')) return 'apple';
  if (id.endsWith('_vaapi')) return 'vaapi';
  return 'cpu';
}

export function isHardwareEncoder(id: EncoderId): boolean {
  return getEncoderVendor(id) !== 'cpu';
}

export function getMinBppf(family: ConcreteCodecFamily): number {
  return MIN_BPPF_BY_FAMILY[family];
}

export function getHardFloorBppf(family: ConcreteCodecFamily): number {
  return HARD_FLOOR_BPPF_BY_FAMILY[family];
}

export function getSvtAv1Preset(threads: number, durationSec: number): string {
  if (threads >= 12 && durationSec <= 300) return '5';
  if (threads <= 4) return '7';
  return '6';
}

export function formatDurationShort(durationSec: number): string {
  const s = Math.max(0, Math.round(durationSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function isAvailable(capabilities: HardwareCapabilities, id: EncoderId): boolean {
  return Boolean(capabilities.encoders[id]?.available);
}

function gpuLabelForVendor(capabilities: HardwareCapabilities, vendor: HwVendor): string {
  const match = capabilities.gpus.find((g) => g.vendor === vendor);
  if (match?.name) return match.name;
  if (capabilities.primaryGpuName && capabilities.primaryGpuVendor === vendor) {
    return capabilities.primaryGpuName;
  }
  switch (vendor) {
    case 'nvidia':
      return 'NVIDIA NVENC';
    case 'amd':
      return 'AMD AMF';
    case 'intel':
      return 'Intel QSV';
    case 'apple':
      return 'Apple VideoToolbox';
    case 'vaapi':
      return 'Linux VA-API';
    default:
      return `${capabilities.cpu.threads}-thread CPU`;
  }
}

function pickAudioEncoder(
  media: MediaProbeInfo,
  container: 'mp4' | 'webm',
  preferOpus: boolean,
  advanced?: Partial<AdvancedOptions>,
): AudioEncoderId {
  if (media.hasAudio === false || advanced?.maxAudioKbps === 0) return 'none';
  if (container === 'webm') return 'libopus';
  if (preferOpus && !advanced?.strictAppleCompat) return 'libopus';
  return 'aac';
}

function compatNoteForFamily(family: ConcreteCodecFamily, strictAppleCompat?: boolean): string | undefined {
  if (family === 'av1') {
    return strictAppleCompat
      ? 'AV1 video paired with AAC audio for wider Apple compatibility; older phones may still show a download card.'
      : AV1_COMPAT_NOTE;
  }
  if (family === 'hevc') return HEVC_COMPAT_NOTE;
  if (family === 'vp9') return VP9_COMPAT_NOTE;
  return undefined;
}

function isCodecFamilyOverride(value: string): value is Exclude<VideoCodecFamily, 'auto'> {
  return value === 'h264' || value === 'hevc' || value === 'av1' || value === 'vp9';
}

function buildSelection(
  capabilities: HardwareCapabilities,
  media: MediaProbeInfo,
  id: EncoderId,
  profile: CompressionProfile,
  options: {
    reason: string;
    fallbackUsed: boolean;
    preferOpus?: boolean;
    presetOverride?: string;
    advanced?: Partial<AdvancedOptions>;
  },
): EncoderSelection {
  const family = getCodecFamily(id);
  const vendor = getEncoderVendor(id);
  const hw = vendor !== 'cpu';
  const container: 'mp4' | 'webm' = id === 'libvpx-vp9' ? 'webm' : 'mp4';
  const audioEncoder = pickAudioEncoder(
    media,
    container,
    Boolean(options.preferOpus ?? (profile === 'quality' && family !== 'h264')),
    options.advanced,
  );
  const durationSec = Math.max(media.durationSec ?? 60, 0.1);

  let preset = options.presetOverride;
  if (!preset) {
    if (id === 'libsvtav1') {
      preset = getSvtAv1Preset(capabilities.cpu.threads, durationSec);
    } else if (id === 'libx264') {
      preset = profile === 'gpu' ? 'faster' : 'medium';
    } else if (id === 'libx265') {
      preset = 'medium';
    } else if (id === 'libvpx-vp9') {
      preset = 'good';
    } else if (vendor === 'nvidia') {
      preset = 'p6';
    } else if (vendor === 'intel') {
      preset = 'slow';
    } else if (vendor === 'amd') {
      preset = 'quality';
    }
  }

  return {
    videoEncoder: id,
    audioEncoder,
    container,
    backend: hw ? 'hardware' : 'cpu',
    passes: hw ? 1 : 2,
    preset,
    reason: options.reason,
    compatibilityNote: compatNoteForFamily(family, options.advanced?.strictAppleCompat),
    fallbackUsed: options.fallbackUsed,
    hwVendor: vendor,
  };
}

function firstAvailable(capabilities: HardwareCapabilities, list: readonly EncoderId[]): EncoderId | null {
  for (const id of list) {
    if (isAvailable(capabilities, id)) return id;
  }
  return null;
}

function estimateRoughKbps(targetBytes: number, durationSec: number): number {
  return Math.max(1, Math.round(((targetBytes * 0.94 * 8) / Math.max(durationSec, 0.1)) / 1000));
}

/**
 * Pure cross-platform encoder auto-selector.
 * Contains zero Node built-in imports so it can run safely in renderer, tests, CLI, and main process.
 */
export function selectEncoder(req: EncoderSelectionRequest): EncoderSelection {
  const { capabilities, media, profile, advanced } = req;
  const override = advanced?.codecOverride;

  // 1. Handle explicit manual override first
  if (override && override !== 'auto') {
    if (isCodecFamilyOverride(override)) {
      const hwCandidates = HW_RANK_BY_FAMILY[override];
      const cpuCandidate = CPU_ENCODER_BY_FAMILY[override];
      const ordered =
        profile === 'gpu' ? [...hwCandidates, cpuCandidate] : [cpuCandidate, ...hwCandidates];
      const chosen = firstAvailable(capabilities, ordered);
      if (chosen) {
        const vendor = getEncoderVendor(chosen);
        const label = vendor === 'cpu' ? `${chosen} 2-pass` : `${chosen} (${gpuLabelForVendor(capabilities, vendor)})`;
        return buildSelection(capabilities, media, chosen, profile, {
          reason: `${label} selected manually via codec family override (${override.toUpperCase()}).`,
          fallbackUsed: profile === 'gpu' && vendor === 'cpu',
          preferOpus: override === 'av1' || override === 'vp9',
          advanced,
        });
      }
      // Family unavailable — fall through to profile default with fallbackUsed=true
      const fallback = selectProfileDefault(req, true);
      return {
        ...fallback,
        fallbackUsed: true,
        reason: `Requested codec family ${override.toUpperCase()} is unavailable on this system — ${fallback.reason}`,
      };
    }

    // Specific EncoderId override
    if (isAvailable(capabilities, override)) {
      const vendor = getEncoderVendor(override);
      const family = getCodecFamily(override);
      const label =
        vendor === 'cpu' ? `${override} 2-pass` : `${override} (${gpuLabelForVendor(capabilities, vendor)})`;
      return buildSelection(capabilities, media, override, profile, {
        reason: `${label} pinned manually in Advanced Settings.`,
        fallbackUsed: false,
        preferOpus: profile === 'quality' && (family === 'av1' || family === 'vp9'),
        advanced,
      });
    }

    const fallback = selectProfileDefault(req, true);
    return {
      ...fallback,
      fallbackUsed: true,
      reason: `Pinned encoder ${override} is unavailable — fell back to ${fallback.videoEncoder}.`,
    };
  }

  return selectProfileDefault(req, false);
}

function selectProfileDefault(req: EncoderSelectionRequest, alreadyFallback: boolean): EncoderSelection {
  const { capabilities, media, targetBytes, profile, advanced, estimatedH264Bppf } = req;
  const threads = capabilities.cpu.threads || 4;
  const durationSec = Math.max(media.durationSec ?? 0, 0.1);
  const roughKbps = estimateRoughKbps(targetBytes, durationSec);

  // PROFILE: Discord Embed (100% universal inline playback)
  if (profile === 'discord') {
    const longOnWeakCpu = durationSec > 600 && threads < 4;
    if (longOnWeakCpu) {
      const hwH264 = firstAvailable(capabilities, HW_RANK_BY_FAMILY.h264);
      if (hwH264) {
        const vendor = getEncoderVendor(hwH264);
        return buildSelection(capabilities, media, hwH264, profile, {
          reason: `${hwH264} (${gpuLabelForVendor(capabilities, vendor)}) selected for long clip (${formatDurationShort(durationSec)}) on ${threads}-thread CPU while keeping universal H.264 MP4 playback.`,
          fallbackUsed: alreadyFallback,
          preferOpus: false,
          advanced,
        });
      }
    }

    if (isAvailable(capabilities, 'libx264')) {
      return buildSelection(capabilities, media, 'libx264', profile, {
        reason: `libx264 2-pass selected for 100% Discord inline playback and tight target-size accuracy on ${threads}-thread CPU.`,
        fallbackUsed: alreadyFallback,
        preferOpus: false,
        advanced,
      });
    }

    const hwH264 = firstAvailable(capabilities, HW_RANK_BY_FAMILY.h264);
    if (hwH264) {
      const vendor = getEncoderVendor(hwH264);
      return buildSelection(capabilities, media, hwH264, profile, {
        reason: `libx264 unavailable — using ${hwH264} (${gpuLabelForVendor(capabilities, vendor)}) for universal H.264 MP4 playback.`,
        fallbackUsed: true,
        preferOpus: false,
        advanced,
      });
    }
  }

  // PROFILE: Max Quality (best quality per byte)
  if (profile === 'quality') {
    if (isAvailable(capabilities, 'libsvtav1')) {
      const preset = getSvtAv1Preset(threads, durationSec);
      const audioLabel = advanced?.strictAppleCompat || media.hasAudio === false ? (media.hasAudio === false ? 'no audio' : 'AAC audio') : 'Opus audio';
      return buildSelection(capabilities, media, 'libsvtav1', profile, {
        presetOverride: preset,
        reason: `SVT-AV1 2-pass (10-bit, preset ${preset}) selected for maximum quality per byte (${formatDurationShort(durationSec)} @ ~${roughKbps} kbps) with ${audioLabel}.`,
        fallbackUsed: alreadyFallback,
        preferOpus: true,
        advanced,
      });
    }

    if (isAvailable(capabilities, 'libx265')) {
      return buildSelection(capabilities, media, 'libx265', profile, {
        reason: `libx265 2-pass (10-bit, hvc1) selected — SVT-AV1 unavailable, HEVC delivers best available quality per byte.`,
        fallbackUsed: true,
        preferOpus: false,
        advanced,
      });
    }

    if (isAvailable(capabilities, 'libvpx-vp9')) {
      return buildSelection(capabilities, media, 'libvpx-vp9', profile, {
        reason: `libvpx-vp9 2-pass (WebM) selected — SVT-AV1 and x265 unavailable.`,
        fallbackUsed: true,
        preferOpus: true,
        advanced,
      });
    }

    if (isAvailable(capabilities, 'libx264')) {
      return buildSelection(capabilities, media, 'libx264', profile, {
        reason: `libx264 2-pass fallback selected — AV1/HEVC/VP9 encoders are unavailable.`,
        fallbackUsed: true,
        preferOpus: false,
        advanced,
      });
    }
  }

  // PROFILE: Fast GPU (fastest verified HW encoder with BPPF-aware codec selection)
  if (profile === 'gpu') {
    const isTightBudget =
      typeof estimatedH264Bppf === 'number' && Number.isFinite(estimatedH264Bppf) && estimatedH264Bppf < MIN_BPPF_BY_FAMILY.h264;

    if (isTightBudget) {
      const av1Hw = firstAvailable(capabilities, HW_RANK_BY_FAMILY.av1);
      if (av1Hw) {
        const vendor = getEncoderVendor(av1Hw);
        return buildSelection(capabilities, media, av1Hw, profile, {
          reason: `${av1Hw} (${gpuLabelForVendor(capabilities, vendor)}) selected — tight bitrate (${estimatedH264Bppf.toFixed(3)} BPPF for H.264) benefits from AV1 hardware efficiency.`,
          fallbackUsed: alreadyFallback,
          preferOpus: false,
          advanced,
        });
      }

      const hevcHw = firstAvailable(capabilities, HW_RANK_BY_FAMILY.hevc);
      if (hevcHw) {
        const vendor = getEncoderVendor(hevcHw);
        return buildSelection(capabilities, media, hevcHw, profile, {
          reason: `${hevcHw} (${gpuLabelForVendor(capabilities, vendor)}) selected — tight bitrate (${estimatedH264Bppf.toFixed(3)} BPPF for H.264) benefits from HEVC hardware efficiency.`,
          fallbackUsed: alreadyFallback,
          preferOpus: false,
          advanced,
        });
      }
    }

    const h264Hw = firstAvailable(capabilities, HW_RANK_BY_FAMILY.h264);
    if (h264Hw) {
      const vendor = getEncoderVendor(h264Hw);
      return buildSelection(capabilities, media, h264Hw, profile, {
        reason: `${h264Hw} (${gpuLabelForVendor(capabilities, vendor)}) selected — fastest verified GPU encoder with universal Discord H.264 playback.`,
        fallbackUsed: alreadyFallback,
        preferOpus: false,
        advanced,
      });
    }

    const anyHevcHw = firstAvailable(capabilities, HW_RANK_BY_FAMILY.hevc);
    if (anyHevcHw) {
      const vendor = getEncoderVendor(anyHevcHw);
      return buildSelection(capabilities, media, anyHevcHw, profile, {
        reason: `${anyHevcHw} (${gpuLabelForVendor(capabilities, vendor)}) selected — H.264 HW encoder unavailable, using verified HEVC hardware encoder.`,
        fallbackUsed: true,
        preferOpus: false,
        advanced,
      });
    }

    const anyAv1Hw = firstAvailable(capabilities, HW_RANK_BY_FAMILY.av1);
    if (anyAv1Hw) {
      const vendor = getEncoderVendor(anyAv1Hw);
      return buildSelection(capabilities, media, anyAv1Hw, profile, {
        reason: `${anyAv1Hw} (${gpuLabelForVendor(capabilities, vendor)}) selected — H.264 HW encoder unavailable, using verified AV1 hardware encoder.`,
        fallbackUsed: true,
        preferOpus: false,
        advanced,
      });
    }

    return buildSelection(capabilities, media, 'libx264', profile, {
      presetOverride: 'faster',
      reason: `No working GPU encoder detected — falling back to libx264 2-pass (faster preset).`,
      fallbackUsed: true,
      preferOpus: false,
      advanced,
    });
  }

  // Final safety net when preferred encoder wasn't marked available
  const anyAvailable = firstAvailable(capabilities, [
    'libx264',
    ...HW_RANK_BY_FAMILY.h264,
    'libsvtav1',
    'libx265',
    'libvpx-vp9',
  ]);
  const chosen = anyAvailable ?? 'libx264';
  return buildSelection(capabilities, media, chosen, profile, {
    reason: `${chosen} selected as safest available fallback encoder.`,
    fallbackUsed: true,
    preferOpus: false,
    advanced,
  });
}
