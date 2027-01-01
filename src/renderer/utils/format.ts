import {
  DEFAULT_ADVANCED_OPTIONS,
  type AdvancedOptions,
  type BatchState,
  type CompressionProfile,
  type ConcreteCodecFamily,
  type EncoderId,
  type HardwareCapabilities,
  type HwVendor,
  type QueueJob,
} from '../../shared/types';

export function formatBytes(bytes: number | undefined | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function formatBytesCompact(bytes: number | undefined | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '0 MB';
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(0)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function formatRamGB(bytes: number | undefined | null): string {
  if (!bytes || bytes <= 0) return 'Unknown';
  const gb = bytes / (1024 ** 3);
  return `${Math.round(gb)} GB RAM`;
}

export function formatDuration(seconds: number | undefined | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatEta(seconds: number | undefined | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '';
  return `ETA ${formatDuration(seconds)}`;
}

export function formatBitrate(kbps: number | undefined | null): string {
  if (!kbps || !Number.isFinite(kbps) || kbps <= 0) return '';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${Math.round(kbps)} kbps`;
}

export function formatSpeed(speed: number | undefined | null): string {
  if (!speed || !Number.isFinite(speed) || speed <= 0) return '';
  return `${speed.toFixed(1)}×`;
}

export function getFileExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0 || idx === fileName.length - 1) return 'FILE';
  return fileName.slice(idx + 1, idx + 5).toUpperCase();
}

export function getParentDir(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '');
  const lastSlash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (lastSlash <= 0) return normalized;
  return normalized.slice(0, lastSlash);
}

export function getOsLabel(os: string, arch: string): string {
  const map: Record<string, string> = {
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux',
  };
  return `${map[os] ?? os} (${arch})`;
}

const VENDOR_BADGES: Record<HwVendor, string> = {
  nvidia: 'NVENC',
  amd: 'AMF',
  intel: 'QSV',
  apple: 'VideoToolbox',
  vaapi: 'VA-API',
  cpu: 'CPU',
};

const VENDOR_NAMES: Record<HwVendor, string> = {
  nvidia: 'NVIDIA NVENC',
  amd: 'AMD AMF',
  intel: 'Intel QSV',
  apple: 'Apple VideoToolbox',
  vaapi: 'Linux VA-API',
  cpu: 'Software CPU',
};

const CODEC_FAMILY_LABELS: Record<ConcreteCodecFamily, string> = {
  h264: 'H.264',
  hevc: 'HEVC',
  av1: 'AV1',
  vp9: 'VP9',
};

const HW_ENCODERS_BY_FAMILY: Record<ConcreteCodecFamily, EncoderId[]> = {
  h264: ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_videotoolbox', 'h264_vaapi'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'hevc_videotoolbox', 'hevc_vaapi'],
  av1: ['av1_nvenc', 'av1_amf', 'av1_qsv', 'av1_vaapi'],
  vp9: [],
};

export function getNextRadioIndex(key: string, currentIdx: number, total: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (currentIdx + 1) % total;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (currentIdx - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return null;
}

export function getVendorBadge(vendor: HwVendor): string {
  return VENDOR_BADGES[vendor] ?? 'CPU';
}

export function getVendorName(vendor: HwVendor): string {
  return VENDOR_NAMES[vendor] ?? 'Software CPU';
}

export function getShortGpuLabel(caps: HardwareCapabilities | null): string {
  if (!caps) return 'Detecting…';
  if (!caps.ffmpegAvailable) return 'FFmpeg Missing';
  if (!caps.hasHardwareEncoding || caps.primaryGpuVendor === 'cpu') {
    return `FFmpeg · CPU (${caps.cpu.threads}T)`;
  }

  const rawName = caps.primaryGpuName ?? caps.gpus[0]?.name ?? '';
  if (rawName) {
    const cleaned = rawName
      .replace(/^NVIDIA\s+GeForce\s+/i, 'NVIDIA ')
      .replace(/^AMD\s+Radeon\(TM\)\s+/i, 'AMD ')
      .replace(/^AMD\s+Radeon\s+/i, 'AMD ')
      .replace(/^Intel\(R\)\s+/i, 'Intel ')
      .replace(/\s+Graphics$/i, '')
      .trim();
    if (cleaned.length <= 22) return cleaned;
    return `${getVendorBadge(caps.primaryGpuVendor)} · ${cleaned.slice(0, 16)}…`;
  }

  return `FFmpeg · ${getVendorBadge(caps.primaryGpuVendor)}`;
}

export function getEncoderDisplayName(id: string): string {
  const labels: Record<string, string> = {
    h264_nvenc: 'H.264 NVENC',
    hevc_nvenc: 'HEVC NVENC',
    av1_nvenc: 'AV1 NVENC',
    h264_amf: 'H.264 AMF',
    hevc_amf: 'HEVC AMF',
    av1_amf: 'AV1 AMF',
    h264_qsv: 'H.264 QSV',
    hevc_qsv: 'HEVC QSV',
    av1_qsv: 'AV1 QSV',
    h264_videotoolbox: 'H.264 VideoToolbox',
    hevc_videotoolbox: 'HEVC VideoToolbox',
    h264_vaapi: 'H.264 VA-API',
    hevc_vaapi: 'HEVC VA-API',
    av1_vaapi: 'AV1 VA-API',
    libx264: 'x264 (CPU)',
    libx265: 'x265 (CPU)',
    libsvtav1: 'SVT-AV1 (CPU)',
    'libvpx-vp9': 'VP9 (CPU)',
  };
  return labels[id] ?? id;
}

export function getCodecFamilyLabel(family: ConcreteCodecFamily): string {
  return CODEC_FAMILY_LABELS[family];
}

export interface ActiveEncoderPreview {
  encoder: EncoderId;
  backend: 'hardware' | 'cpu';
  reason: string;
  compatibilityNote?: string;
}

function firstAvailable(caps: HardwareCapabilities, candidates: EncoderId[]): EncoderId | null {
  for (const id of candidates) {
    if (caps.encoders[id]?.available) return id;
  }
  return null;
}

export function computeActiveEncoderPreview(
  caps: HardwareCapabilities | null,
  profile: CompressionProfile,
  advanced: AdvancedOptions,
): ActiveEncoderPreview {
  if (!caps || !caps.ffmpegAvailable) {
    return {
      encoder: 'libx264',
      backend: 'cpu',
      reason: 'Waiting for FFmpeg detection. Install FFmpeg or click Re-detect hardware.',
    };
  }

  const gpuLabel = caps.primaryGpuName ? ` (${caps.primaryGpuName})` : '';
  const threads = caps.cpu.threads || 4;

  // Manual encoder override
  if (advanced.codecOverride !== 'auto') {
    const override = advanced.codecOverride;
    if (override in caps.encoders) {
      const id = override as EncoderId;
      const probe = caps.encoders[id];
      if (probe?.available) {
        const backend = probe.vendor === 'cpu' ? 'cpu' : 'hardware';
        return {
          encoder: id,
          backend,
          reason: `Manual override pinned to ${getEncoderDisplayName(id)} via Advanced Settings (still routed through target-size bitrate & retry loop).`,
          compatibilityNote:
            probe.codecFamily === 'av1' || probe.codecFamily === 'hevc'
              ? 'AV1/HEVC offers superior compression; older mobile Discord clients may require download.'
              : undefined,
        };
      }
    } else if (override === 'h264' || override === 'hevc' || override === 'av1' || override === 'vp9') {
      const cpuFallback: Partial<Record<ConcreteCodecFamily, EncoderId>> = {
        h264: 'libx264',
        hevc: 'libx265',
        av1: 'libsvtav1',
        vp9: 'libvpx-vp9',
      };
      const candidates = [
        ...HW_ENCODERS_BY_FAMILY[override],
        ...(cpuFallback[override] ? [cpuFallback[override]!] : []),
      ];
      const picked = firstAvailable(caps, candidates);
      if (picked) {
        const isCpu = caps.encoders[picked]?.vendor === 'cpu';
        return {
          encoder: picked,
          backend: isCpu ? 'cpu' : 'hardware',
          reason: `Codec family override (${getCodecFamilyLabel(override)}) matched verified ${getEncoderDisplayName(picked)}.`,
        };
      }
    }
  }

  if (advanced.strictAppleCompat) {
    return {
      encoder: 'libx264',
      backend: 'cpu',
      reason: `Strict Apple/iOS compatibility enabled — forcing libx264 2-pass (yuv420p + AAC + faststart) on ${threads}-thread CPU.`,
    };
  }

  if (profile === 'discord') {
    if (threads < 4) {
      const hwH264 = firstAvailable(caps, HW_ENCODERS_BY_FAMILY.h264);
      if (hwH264) {
        return {
          encoder: hwH264,
          backend: 'hardware',
          reason: `${hwH264}${gpuLabel} selected to keep Discord H.264 encodes snappy on a ${threads}-thread CPU.`,
        };
      }
    }
    return {
      encoder: 'libx264',
      backend: 'cpu',
      reason: `libx264 2-pass selected for 100% Discord inline playback and tight target-size accuracy on ${threads}-thread CPU.`,
    };
  }

  if (profile === 'quality') {
    const picked = firstAvailable(caps, ['libsvtav1', 'libx265', 'libvpx-vp9', 'libx264']) ?? 'libx264';
    if (picked === 'libsvtav1') {
      const preset = threads >= 12 ? 5 : threads <= 4 ? 7 : 6;
      return {
        encoder: 'libsvtav1',
        backend: 'cpu',
        reason: `SVT-AV1 2-pass (10-bit, preset ${preset}) selected for maximum quality per byte with Opus audio on ${threads}-thread CPU.`,
        compatibilityNote: 'AV1 plays inline on modern Discord desktop/web; older phones may prompt download.',
      };
    }
    if (picked === 'libx265') {
      return {
        encoder: 'libx265',
        backend: 'cpu',
        reason: `libx265 2-pass (10-bit, hvc1 tag) selected for high detail retention per megabyte on ${threads}-thread CPU.`,
        compatibilityNote: 'HEVC plays natively on Apple/modern devices; some Windows browsers may require download.',
      };
    }
    return {
      encoder: picked,
      backend: 'cpu',
      reason: `${getEncoderDisplayName(picked)} 2-pass selected for best available quality-per-byte efficiency.`,
    };
  }

  // Fast GPU profile
  const hwH264 = firstAvailable(caps, HW_ENCODERS_BY_FAMILY.h264);
  const hwAv1 = firstAvailable(caps, HW_ENCODERS_BY_FAMILY.av1);
  const hwHevc = firstAvailable(caps, HW_ENCODERS_BY_FAMILY.hevc);

  if (hwH264) {
    return {
      encoder: hwH264,
      backend: 'hardware',
      reason: `${hwH264}${gpuLabel} selected — fastest verified GPU encoder with universal Discord H.264 playback${hwAv1 ? ` (auto-switches to ${hwAv1} on very tight bitrates)` : ''}.`,
    };
  }
  if (hwAv1) {
    return {
      encoder: hwAv1,
      backend: 'hardware',
      reason: `${hwAv1}${gpuLabel} selected — verified hardware AV1 encoder for rapid high-efficiency encodes.`,
      compatibilityNote: 'AV1 plays inline on modern Discord desktop/web; older phones may prompt download.',
    };
  }
  if (hwHevc) {
    return {
      encoder: hwHevc,
      backend: 'hardware',
      reason: `${hwHevc}${gpuLabel} selected — verified hardware HEVC encoder.`,
    };
  }

  return {
    encoder: 'libx264',
    backend: 'cpu',
    reason: 'No working GPU encoder detected — falling back to libx264 2-pass (faster preset).',
  };
}

export function countCustomAdvancedOverrides(advanced: AdvancedOptions): number {
  let count = 0;
  for (const key of Object.keys(DEFAULT_ADVANCED_OPTIONS) as Array<keyof AdvancedOptions>) {
    const val = key === 'outputSuffix' ? advanced[key].trim() : advanced[key];
    if (val !== DEFAULT_ADVANCED_OPTIONS[key]) count++;
  }
  return count;
}

export function isJobActiveStatus(status: QueueJob['status']): boolean {
  return status === 'probing' || status === 'compressing' || status === 'retrying';
}

export function isJobFinishedStatus(status: QueueJob['status']): boolean {
  return (
    status === 'completed' ||
    status === 'skipped' ||
    status === 'warning' ||
    status === 'error' ||
    status === 'cancelled'
  );
}

export function deriveBatchState(jobs: QueueJob[], serverBatch: BatchState | null): BatchState {
  if (serverBatch && serverBatch.totalJobs === jobs.length) {
    return serverBatch;
  }

  let queuedJobs = 0;
  let completedJobs = 0;
  let warningJobs = 0;
  let errorJobs = 0;
  let activeJobId: string | null = null;
  let totalInputBytes = 0;
  let totalOutputBytes = 0;
  let totalProgress = 0;
  let etaSec: number | undefined;

  for (const job of jobs) {
    totalInputBytes += job.originalSizeBytes || 0;
    if (job.status === 'queued') {
      queuedJobs++;
    } else if (isJobActiveStatus(job.status)) {
      activeJobId = job.id;
      totalProgress += Math.max(0, Math.min(100, job.progress?.percent ?? 0));
      if (job.progress?.etaSec != null && Number.isFinite(job.progress.etaSec)) {
        etaSec = job.progress.etaSec;
      }
    } else if (job.status === 'completed' || job.status === 'skipped') {
      completedJobs++;
      totalProgress += 100;
      totalOutputBytes += job.outputSizeBytes ?? job.originalSizeBytes ?? 0;
    } else if (job.status === 'warning') {
      warningJobs++;
      totalProgress += 100;
      totalOutputBytes += job.outputSizeBytes ?? job.originalSizeBytes ?? 0;
    } else if (job.status === 'error') {
      errorJobs++;
      totalProgress += 100;
    }
  }

  const finishedWithOutput = jobs.filter(
    (j) => (j.status === 'completed' || j.status === 'skipped' || j.status === 'warning') && j.outputSizeBytes != null,
  );
  const finishedInputBytes = finishedWithOutput.reduce((acc, j) => acc + (j.originalSizeBytes || 0), 0);
  const finishedOutputBytes = finishedWithOutput.reduce((acc, j) => acc + (j.outputSizeBytes || 0), 0);
  const totalSavedBytes = Math.max(0, finishedInputBytes - finishedOutputBytes);
  const totalSavedPercent = finishedInputBytes > 0 ? Math.round((totalSavedBytes / finishedInputBytes) * 100) : 0;

  return {
    running: activeJobId !== null,
    activeJobId,
    totalJobs: jobs.length,
    queuedJobs,
    completedJobs,
    warningJobs,
    errorJobs,
    overallPercent: jobs.length > 0 ? Math.round(totalProgress / jobs.length) : 0,
    etaSec,
    totalInputBytes,
    totalOutputBytes,
    totalSavedBytes,
    totalSavedPercent,
  };
}
