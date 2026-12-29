import { describe, expect, it } from 'vitest';
import {
  ALL_ENCODER_IDS,
  createEmptyHardwareCapabilities,
  mbToDecimalBytes,
} from '../src/shared/types';
import { computeCompressionPlan } from '../src/shared/compression-planner';

describe('scaffold sanity', () => {
  it('converts decimal MB targets strictly', () => {
    expect(mbToDecimalBytes(20)).toBe(20_000_000);
    expect(mbToDecimalBytes(10)).toBe(10_000_000);
  });

  it('produces a valid stub compression plan', () => {
    const caps = createEmptyHardwareCapabilities();
    expect(Object.keys(caps.encoders)).toHaveLength(ALL_ENCODER_IDS.length);

    const plan = computeCompressionPlan({
      capabilities: caps,
      media: {
        path: 'clip.mp4',
        fileName: 'clip.mp4',
        extension: '.mp4',
        sizeBytes: 50_000_000,
        category: 'video',
        durationSec: 60,
        width: 1920,
        height: 1080,
        fps: 30,
        hasAudio: true,
      },
      targetBytes: 20_000_000,
      profile: 'discord',
    });

    expect(plan.safeTargetBytes).toBeLessThan(20_000_000);
    expect(plan.videoKbps).toBeGreaterThan(0);
    expect(plan.encoderSelection.videoEncoder).toBe('libx264');
  });
});
