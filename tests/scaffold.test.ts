import { describe, expect, it } from 'vitest';
import {
  ALL_ENCODER_IDS,
  createEmptyHardwareCapabilities,
  DEFAULT_ADVANCED_OPTIONS,
  mbToDecimalBytes,
  type BatchState,
  type QueueJob,
} from '../src/shared/types';
import { deriveBatchState, formatBytesCompact } from '../src/renderer/utils/format';

function makeJob(overrides: Partial<QueueJob> = {}): QueueJob {
  const id = overrides.id ?? 'job-1';
  return {
    id,
    inputPath: 'C:\\clips\\sample.mp4',
    fileName: 'sample.mp4',
    category: 'video',
    originalSizeBytes: 50_000_000,
    status: 'queued',
    targetBytes: 20_000_000,
    targetMB: 20,
    profile: 'discord',
    advanced: { ...DEFAULT_ADVANCED_OPTIONS },
    progress: {
      jobId: id,
      status: overrides.status ?? 'queued',
      percent: 0,
    },
    attempt: 1,
    maxAttempts: 3,
    createdAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('shared types & renderer helpers', () => {
  it('converts decimal MB targets strictly with a 100 KB floor', () => {
    expect(mbToDecimalBytes(20)).toBe(20_000_000);
    expect(mbToDecimalBytes(10)).toBe(10_000_000);
    expect(mbToDecimalBytes(0.05)).toBe(100_000);
  });

  it('enumerates all supported hardware and CPU encoders uniquely', () => {
    expect(ALL_ENCODER_IDS).toHaveLength(18);
    expect(new Set(ALL_ENCODER_IDS).size).toBe(ALL_ENCODER_IDS.length);
    expect(ALL_ENCODER_IDS).toContain('h264_amf');
    expect(ALL_ENCODER_IDS).toContain('h264_nvenc');
    expect(ALL_ENCODER_IDS).toContain('libx264');
    expect(ALL_ENCODER_IDS).toContain('libsvtav1');
  });

  it('builds a clean empty HardwareCapabilities baseline', () => {
    const caps = createEmptyHardwareCapabilities();
    expect(Object.keys(caps.encoders)).toHaveLength(ALL_ENCODER_IDS.length);
    expect(caps.hasHardwareEncoding).toBe(false);
    expect(caps.primaryGpuVendor).toBe('cpu');
    expect(caps.ffmpegAvailable).toBe(false);
    expect(caps.encoders.h264_amf.vendor).toBe('amd');
    expect(caps.encoders.libsvtav1.codecFamily).toBe('av1');
    expect(Object.values(caps.encoders).every((probe) => !probe.available)).toBe(true);
  });

  it('formats byte counts compactly across KB, MB, and GB ranges', () => {
    expect(formatBytesCompact(null)).toBe('0 MB');
    expect(formatBytesCompact(-10)).toBe('0 MB');
    expect(formatBytesCompact(250_000)).toBe('250 KB');
    expect(formatBytesCompact(18_450_000)).toBe('18.4 MB');
    expect(formatBytesCompact(1_500_000_000)).toBe('1.50 GB');
  });

  it('derives batch progress, savings, and active state from queue jobs', () => {
    const empty = deriveBatchState([], null);
    expect(empty.running).toBe(false);
    expect(empty.totalJobs).toBe(0);
    expect(empty.overallPercent).toBe(0);

    const jobs: QueueJob[] = [
      makeJob({
        id: 'j1',
        status: 'completed',
        originalSizeBytes: 50_000_000,
        outputSizeBytes: 18_000_000,
        progress: { jobId: 'j1', status: 'completed', percent: 100 },
      }),
      makeJob({
        id: 'j2',
        status: 'compressing',
        originalSizeBytes: 40_000_000,
        progress: { jobId: 'j2', status: 'compressing', percent: 50, etaSec: 12 },
      }),
      makeJob({
        id: 'j3',
        status: 'queued',
        originalSizeBytes: 30_000_000,
      }),
    ];

    const state = deriveBatchState(jobs, null);
    expect(state.running).toBe(true);
    expect(state.activeJobId).toBe('j2');
    expect(state.totalJobs).toBe(3);
    expect(state.queuedJobs).toBe(1);
    expect(state.completedJobs).toBe(1);
    expect(state.overallPercent).toBe(50);
    expect(state.etaSec).toBe(12);
    expect(state.totalInputBytes).toBe(120_000_000);
    expect(state.totalSavedBytes).toBe(32_000_000);
    expect(state.totalSavedPercent).toBe(64);

    const serverBatch: BatchState = {
      ...state,
      overallPercent: 55,
    };
    expect(deriveBatchState(jobs, serverBatch)).toBe(serverBatch);
  });
});
