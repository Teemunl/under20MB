import {
  createEmptyEncodersMap,
  type ConcreteCodecFamily,
  type EncoderId,
  type GpuInfo,
  type HardwareCapabilities,
  type HwVendor,
} from '../../src/shared/types';

function makeProfile(opts: {
  os: string;
  arch: string;
  cpuModel: string;
  threads: number;
  gpus: GpuInfo[];
  workingEncoders: EncoderId[];
  primaryGpuVendor: HwVendor;
  primaryGpuName?: string;
  vaapiRenderNode?: string;
}): HardwareCapabilities {
  const encoders = createEmptyEncodersMap();
  const hwCodecs = new Set<ConcreteCodecFamily>();
  for (const id of opts.workingEncoders) {
    encoders[id].listed = true;
    encoders[id].available = true;
    encoders[id].probeMs = 45;
    if (encoders[id].vendor !== 'cpu') {
      hwCodecs.add(encoders[id].codecFamily);
    }
  }
  return {
    os: opts.os,
    arch: opts.arch,
    osRelease: '10.0.22631',
    cpu: { model: opts.cpuModel, threads: opts.threads },
    totalMemBytes: 32 * 1024 * 1024 * 1024,
    gpus: opts.gpus,
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    ffmpegVersion: 'N-125365-test',
    ffmpegAvailable: true,
    ffprobeAvailable: true,
    vaapiRenderNode: opts.vaapiRenderNode,
    encoders,
    detectedAt: '2026-12-29T00:00:00.000Z',
    cacheHit: false,
    cacheKey: 'mock-key',
    primaryGpuVendor: opts.primaryGpuVendor,
    primaryGpuName: opts.primaryGpuName ?? opts.gpus[0]?.name,
    availableHwCodecs: Array.from(hwCodecs),
    hasHardwareEncoding: hwCodecs.size > 0,
  };
}

export const NVIDIA_RTX40_WIN: HardwareCapabilities = makeProfile({
  os: 'win32',
  arch: 'x64',
  cpuModel: 'AMD Ryzen 9 7950X',
  threads: 32,
  gpus: [{ name: 'NVIDIA GeForce RTX 4080', vendor: 'nvidia', driverVersion: '566.03' }],
  workingEncoders: ['h264_nvenc', 'hevc_nvenc', 'av1_nvenc', 'libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'],
  primaryGpuVendor: 'nvidia',
});

export const AMD_RX7900XT_WIN: HardwareCapabilities = makeProfile({
  os: 'win32',
  arch: 'x64',
  cpuModel: 'AMD Ryzen 7 7800X3D',
  threads: 16,
  gpus: [{ name: 'AMD Radeon RX 7900 XT', vendor: 'amd', driverVersion: '32.0.12019' }],
  workingEncoders: ['h264_amf', 'hevc_amf', 'av1_amf', 'libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'],
  primaryGpuVendor: 'amd',
});

export const INTEL_ARC_WIN: HardwareCapabilities = makeProfile({
  os: 'win32',
  arch: 'x64',
  cpuModel: 'Intel Core Ultra 7 155H',
  threads: 16,
  gpus: [{ name: 'Intel Arc Graphics', vendor: 'intel', driverVersion: '32.0.101.6078' }],
  workingEncoders: ['h264_qsv', 'hevc_qsv', 'av1_qsv', 'libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'],
  primaryGpuVendor: 'intel',
});

export const APPLE_M3_MAC: HardwareCapabilities = makeProfile({
  os: 'darwin',
  arch: 'arm64',
  cpuModel: 'Apple M3 Pro',
  threads: 12,
  gpus: [{ name: 'Apple M3 Pro', vendor: 'apple' }],
  workingEncoders: ['h264_videotoolbox', 'hevc_videotoolbox', 'libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'],
  primaryGpuVendor: 'apple',
});

export const LINUX_VAAPI: HardwareCapabilities = makeProfile({
  os: 'linux',
  arch: 'x64',
  cpuModel: 'AMD Ryzen 7 7840U',
  threads: 16,
  gpus: [{ name: 'AMD Radeon 780M', vendor: 'amd', renderNode: '/dev/dri/renderD128' }],
  workingEncoders: ['h264_vaapi', 'hevc_vaapi', 'av1_vaapi', 'libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'],
  primaryGpuVendor: 'vaapi',
  vaapiRenderNode: '/dev/dri/renderD128',
});

export const CPU_ONLY: HardwareCapabilities = makeProfile({
  os: 'linux',
  arch: 'x64',
  cpuModel: 'Intel Xeon E5-2680',
  threads: 4,
  gpus: [],
  workingEncoders: ['libx264', 'libx265', 'libsvtav1'],
  primaryGpuVendor: 'cpu',
});
