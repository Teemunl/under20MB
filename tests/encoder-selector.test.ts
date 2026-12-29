import { describe, expect, it } from 'vitest';
import { selectEncoder } from '../src/shared/encoder-selector';
import type { MediaProbeInfo } from '../src/shared/types';
import {
  AMD_RX7900XT_WIN,
  APPLE_M3_MAC,
  CPU_ONLY,
  INTEL_ARC_WIN,
  LINUX_VAAPI,
  NVIDIA_RTX40_WIN,
} from './fixtures/hardware-profiles';

const SAMPLE_VIDEO: MediaProbeInfo = {
  path: 'clip.mp4',
  fileName: 'clip.mp4',
  extension: '.mp4',
  sizeBytes: 120_000_000,
  category: 'video',
  durationSec: 60,
  width: 1920,
  height: 1080,
  fps: 30,
  hasAudio: true,
};

describe('encoder-selector across all 6 hardware profiles', () => {
  it('picks libx264 2-pass for Discord Embed across desktop profiles', () => {
    for (const caps of [
      NVIDIA_RTX40_WIN,
      AMD_RX7900XT_WIN,
      INTEL_ARC_WIN,
      APPLE_M3_MAC,
      LINUX_VAAPI,
      CPU_ONLY,
    ]) {
      const sel = selectEncoder({
        capabilities: caps,
        media: SAMPLE_VIDEO,
        targetBytes: 20_000_000,
        profile: 'discord',
      });
      expect(sel.videoEncoder).toBe('libx264');
      expect(sel.audioEncoder).toBe('aac');
      expect(sel.container).toBe('mp4');
      expect(sel.passes).toBe(2);
      expect(sel.fallbackUsed).toBe(false);
      expect(sel.reason).toContain('libx264');
    }
  });

  it('picks correct vendor HW encoder for Fast GPU with normal budget', () => {
    const cases = [
      { caps: NVIDIA_RTX40_WIN, expected: 'h264_nvenc', namePart: 'RTX 4080' },
      { caps: AMD_RX7900XT_WIN, expected: 'h264_amf', namePart: 'RX 7900 XT' },
      { caps: INTEL_ARC_WIN, expected: 'h264_qsv', namePart: 'Arc' },
      { caps: APPLE_M3_MAC, expected: 'h264_videotoolbox', namePart: 'M3 Pro' },
      { caps: LINUX_VAAPI, expected: 'h264_vaapi', namePart: 'Radeon 780M' },
    ];
    for (const { caps, expected, namePart } of cases) {
      const sel = selectEncoder({
        capabilities: caps,
        media: SAMPLE_VIDEO,
        targetBytes: 20_000_000,
        profile: 'gpu',
        estimatedH264Bppf: 0.08,
      });
      expect(sel.videoEncoder).toBe(expected);
      expect(sel.backend).toBe('hardware');
      expect(sel.passes).toBe(1);
      expect(sel.fallbackUsed).toBe(false);
      expect(sel.reason).toContain(namePart);
    }
  });

  it('picks AV1 HW encoder on tight BPPF budget, or HEVC on Apple M3', () => {
    const amdTight = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 10_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.041,
    });
    expect(amdTight.videoEncoder).toBe('av1_amf');
    expect(amdTight.compatibilityNote).toBeTruthy();
    expect(amdTight.reason).toContain('0.041 BPPF');

    const nvidiaTight = selectEncoder({
      capabilities: NVIDIA_RTX40_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 10_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.039,
    });
    expect(nvidiaTight.videoEncoder).toBe('av1_nvenc');

    const intelTight = selectEncoder({
      capabilities: INTEL_ARC_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 10_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.038,
    });
    expect(intelTight.videoEncoder).toBe('av1_qsv');

    const vaapiTight = selectEncoder({
      capabilities: LINUX_VAAPI,
      media: SAMPLE_VIDEO,
      targetBytes: 10_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.038,
    });
    expect(vaapiTight.videoEncoder).toBe('av1_vaapi');

    const appleTight = selectEncoder({
      capabilities: APPLE_M3_MAC,
      media: SAMPLE_VIDEO,
      targetBytes: 10_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.039,
    });
    expect(appleTight.videoEncoder).toBe('hevc_videotoolbox');
    expect(appleTight.compatibilityNote).toContain('HEVC');
  });

  it('falls back gracefully to libx264 faster preset on CPU_ONLY in Fast GPU mode', () => {
    const sel = selectEncoder({
      capabilities: CPU_ONLY,
      media: SAMPLE_VIDEO,
      targetBytes: 20_000_000,
      profile: 'gpu',
      estimatedH264Bppf: 0.08,
    });
    expect(sel.videoEncoder).toBe('libx264');
    expect(sel.backend).toBe('cpu');
    expect(sel.passes).toBe(2);
    expect(sel.preset).toBe('faster');
    expect(sel.fallbackUsed).toBe(true);
    expect(sel.reason).toContain('No working GPU encoder');
  });

  it('picks SVT-AV1 2-pass for Max Quality and tunes preset by CPU threads & duration', () => {
    const fastCpu = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: { ...SAMPLE_VIDEO, durationSec: 180 },
      targetBytes: 20_000_000,
      profile: 'quality',
    });
    expect(fastCpu.videoEncoder).toBe('libsvtav1');
    expect(fastCpu.audioEncoder).toBe('libopus');
    expect(fastCpu.preset).toBe('5');
    expect(fastCpu.compatibilityNote).toContain('AV1+Opus');

    const weakCpu = selectEncoder({
      capabilities: CPU_ONLY,
      media: { ...SAMPLE_VIDEO, durationSec: 180 },
      targetBytes: 20_000_000,
      profile: 'quality',
    });
    expect(weakCpu.videoEncoder).toBe('libsvtav1');
    expect(weakCpu.preset).toBe('7');

    const appleCompat = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 20_000_000,
      profile: 'quality',
      advanced: { strictAppleCompat: true },
    });
    expect(appleCompat.audioEncoder).toBe('aac');
  });

  it('honors manual encoder override and reports fallback when pinned HW encoder is unavailable', () => {
    const pinnedOk = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 20_000_000,
      profile: 'discord',
      advanced: { codecOverride: 'av1_amf' },
    });
    expect(pinnedOk.videoEncoder).toBe('av1_amf');
    expect(pinnedOk.fallbackUsed).toBe(false);

    const pinnedMissing = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 20_000_000,
      profile: 'gpu',
      advanced: { codecOverride: 'h264_nvenc' },
    });
    expect(pinnedMissing.videoEncoder).toBe('h264_amf');
    expect(pinnedMissing.fallbackUsed).toBe(true);
    expect(pinnedMissing.reason).toContain('h264_nvenc');
  });

  it('supports codec family override (e.g. hevc)', () => {
    const sel = selectEncoder({
      capabilities: AMD_RX7900XT_WIN,
      media: SAMPLE_VIDEO,
      targetBytes: 20_000_000,
      profile: 'gpu',
      advanced: { codecOverride: 'hevc' },
    });
    expect(sel.videoEncoder).toBe('hevc_amf');
  });

  it('prefers HW H.264 for long clips (>10m) on weak CPUs (<4 threads) in Discord mode', () => {
    const weakWithGpu = {
      ...AMD_RX7900XT_WIN,
      cpu: { model: 'Dual-Core', threads: 2 },
    };
    const sel = selectEncoder({
      capabilities: weakWithGpu,
      media: { ...SAMPLE_VIDEO, durationSec: 900 },
      targetBytes: 20_000_000,
      profile: 'discord',
    });
    expect(sel.videoEncoder).toBe('h264_amf');
    expect(sel.audioEncoder).toBe('aac');
  });
});
