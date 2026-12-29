import { describe, expect, it } from 'vitest';
import {
  computeBudget,
  computeCompressionPlan,
  computeRetryVideoKbps,
  selectAdaptiveAudio,
} from '../src/shared/compression-planner';
import { buildVideoFfmpegArgs } from '../src/engine/video';
import { DEFAULT_ADVANCED_OPTIONS, type MediaProbeInfo } from '../src/shared/types';
import { AMD_RX7900XT_WIN } from './fixtures/hardware-profiles';

function makeVideo(durationSec: number, width = 1920, height = 1080, fps = 60, sizeBytes = 200_000_000): MediaProbeInfo {
  return {
    path: 'C:\\clips\\demo.mp4',
    fileName: 'demo.mp4',
    extension: '.mp4',
    sizeBytes,
    category: 'video',
    durationSec,
    width,
    height,
    fps,
    hasAudio: true,
    audioBitrateKbps: 192,
    audioChannels: 2,
  };
}

describe('compression-planner bitrate math & BPPF ladder', () => {
  it('applies exact safety margins (0.965 CPU, 0.94 GPU)', () => {
    const cpu = computeBudget(20_000_000, 60, 'discord');
    const gpu = computeBudget(20_000_000, 60, 'gpu');
    expect(cpu.safeTargetBytes).toBe(19_300_000);
    expect(gpu.safeTargetBytes).toBe(18_800_000);
    expect(cpu.containerOverheadBytes).toBeGreaterThanOrEqual(300_000);
  });

  it('scales adaptive audio tiers and respects mono/source caps', () => {
    expect(selectAdaptiveAudio(1500, 'aac', 192, 2)).toEqual({ audioKbps: 128, audioChannels: 2 });
    expect(selectAdaptiveAudio(1500, 'libopus', 192, 2)).toEqual({ audioKbps: 96, audioChannels: 2 });
    expect(selectAdaptiveAudio(800, 'aac', 192, 2)).toEqual({ audioKbps: 96, audioChannels: 2 });
    expect(selectAdaptiveAudio(500, 'aac', 192, 2)).toEqual({ audioKbps: 64, audioChannels: 2 });
    expect(selectAdaptiveAudio(250, 'aac', 192, 2)).toEqual({ audioKbps: 48, audioChannels: 1 });
    expect(selectAdaptiveAudio(180, 'libopus', 192, 2)).toEqual({ audioKbps: 24, audioChannels: 1 });
    // Never upscale low bitrate source audio
    expect(selectAdaptiveAudio(2000, 'aac', 64, 2)).toEqual({ audioKbps: 64, audioChannels: 2 });
    // Respect maxAudioKbps=0
    expect(selectAdaptiveAudio(2000, 'aac', 192, 2, 0)).toEqual({ audioKbps: 0, audioChannels: 0 });
  });

  it('plans 10s, 60s, 5min, and 15min videos cleanly at 10 MB and 20 MB', () => {
    const durations = [10, 60, 300, 900];
    for (const targetBytes of [10_000_000, 20_000_000]) {
      for (const dur of durations) {
        const plan = computeCompressionPlan({
          capabilities: AMD_RX7900XT_WIN,
          media: makeVideo(dur),
          targetBytes,
          profile: 'discord',
        });
        expect(plan.width % 2).toBe(0);
        expect(plan.height % 2).toBe(0);
        expect(plan.width).toBeLessThanOrEqual(1920);
        expect(plan.height).toBeLessThanOrEqual(1080);
        expect(plan.fps).toBeLessThanOrEqual(60);
        expect(plan.videoKbps).toBeGreaterThanOrEqual(32);

        // Long 15-min clip should downscale significantly from 1080p60
        if (dur === 900) {
          expect(plan.height).toBeLessThanOrEqual(480);
          expect(plan.fps).toBeLessThanOrEqual(30);
        }
        // Short 10s clip at 20 MB should preserve full 1080p60
        if (dur === 10 && targetBytes === 20_000_000) {
          expect(plan.height).toBe(1080);
          expect(plan.fps).toBe(60);
          expect(plan.scaleFilter).toBeUndefined();
        }
      }
    }
  });

  it('never upscales small source videos', () => {
    const small = makeVideo(10, 640, 360, 24, 50_000_000);
    const plan = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media: small,
      targetBytes: 20_000_000,
      profile: 'discord',
    });
    expect(plan.width).toBe(640);
    expect(plan.height).toBe(360);
    expect(plan.fps).toBe(24);
    expect(plan.scaleFilter).toBeUndefined();
  });

  it('sets skipReason when source is strictly under target and allowSkipIfUnderLimit is true', () => {
    const alreadySmall = makeVideo(10, 1280, 720, 30, 12_000_000);
    const plan = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media: alreadySmall,
      targetBytes: 20_000_000,
      profile: 'discord',
    });
    expect(plan.skipReason).toBeTruthy();

    const forced = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media: alreadySmall,
      targetBytes: 20_000_000,
      profile: 'discord',
      advanced: { allowSkipIfUnderLimit: false },
    });
    expect(forced.skipReason).toBeUndefined();
  });

  it('computes overshoot retry bitrate with 0.96 buffer capped at 0.90', () => {
    // Huge overshoot (25 MB vs 20 MB target)
    expect(computeRetryVideoKbps(2000, 20_000_000, 25_000_000)).toBe(1536);
    // Tiny overshoot (20.1 MB vs 20 MB target) still cuts by at least 10% (<= 0.90)
    expect(computeRetryVideoKbps(2000, 20_000_000, 20_100_000)).toBe(1800);
    // Never drops below 32 kbps floor
    expect(computeRetryVideoKbps(40, 1_000_000, 10_000_000)).toBe(32);
  });

  it('honors every local FFmpeg quirk in buildVideoFfmpegArgs (#8)', () => {
    const media = makeVideo(60, 1920, 1080, 30);

    // 1. AMD AMF uses named strings ONLY — NEVER hqcbr / high_quality
    const amfPlan = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media,
      targetBytes: 20_000_000,
      profile: 'gpu',
      advanced: { codecOverride: 'hevc_amf' },
    });
    const amfArgs = buildVideoFfmpegArgs({
      inputPath: media.path,
      outputPath: 'out.mp4',
      plan: amfPlan,
      media,
      advanced: DEFAULT_ADVANCED_OPTIONS,
    });
    expect(amfArgs).toContain('transcoding');
    expect(amfArgs).toContain('vbr_peak');
    expect(amfArgs).not.toContain('hqcbr');
    expect(amfArgs).not.toContain('high_quality');
    expect(amfArgs).toContain('-tag:v');
    expect(amfArgs).toContain('hvc1');

    // 2. libsvtav1 uses FFmpeg -pass 1/-pass 2 -passlogfile (NOT native pass=1/2 in -svtav1-params)
    const av1Plan = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media,
      targetBytes: 20_000_000,
      profile: 'quality',
    });
    const svtArgs = buildVideoFfmpegArgs({
      inputPath: media.path,
      outputPath: 'out.mp4',
      plan: av1Plan,
      media,
      advanced: DEFAULT_ADVANCED_OPTIONS,
      pass: 2,
      passLogPrefix: 'C:\\temp\\pass',
    });
    expect(svtArgs).toContain('-pass');
    expect(svtArgs).toContain('-passlogfile');
    const svtParamsIdx = svtArgs.indexOf('-svtav1-params');
    expect(svtParamsIdx).toBeGreaterThan(-1);
    expect(svtArgs[svtParamsIdx + 1]).toBe('rc=1:fast-decode=1');
    expect(svtArgs[svtParamsIdx + 1]).not.toContain('pass=');

    // 3. libx265 uses forward slashes in stats= and -tag:v hvc1
    const x265Plan = computeCompressionPlan({
      capabilities: AMD_RX7900XT_WIN,
      media,
      targetBytes: 20_000_000,
      profile: 'quality',
      advanced: { codecOverride: 'libx265' },
    });
    const x265Args = buildVideoFfmpegArgs({
      inputPath: media.path,
      outputPath: 'out.mp4',
      plan: x265Plan,
      media,
      advanced: DEFAULT_ADVANCED_OPTIONS,
      pass: 1,
      passLogPrefix: 'C:\\temp\\sub\\x265pass',
    });
    const x265Idx = x265Args.indexOf('-x265-params');
    expect(x265Args[x265Idx + 1]).toContain('stats=C:/temp/sub/x265pass.log');
    expect(x265Args[x265Idx + 1]).not.toContain('\\');
    expect(x265Args).toContain('hvc1');
  });
});
