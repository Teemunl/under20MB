import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  compressGeneralFile,
  computeAudioTargetKbps,
} from '../src/engine/files';
import { detectHardwareCapabilities } from '../src/engine/hardware-detector';
import { probeFile } from '../src/engine/probe';
import { runProcess } from '../src/engine/utils';
import { compressVideo } from '../src/engine/video';
import type { HardwareCapabilities } from '../src/shared/types';

describe('files & video end-to-end smoke tests', () => {
  let tempDir: string;
  let caps: HardwareCapabilities;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'under20mb-test-'));
    caps = await detectHardwareCapabilities({ cacheDir: tempDir });
  }, 20_000);

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('computes audio bitrate clamped to codec transparency caps', () => {
    expect(computeAudioTargetKbps(20_000_000, 60, 'libopus').kbps).toBe(192);
    expect(computeAudioTargetKbps(20_000_000, 60, 'aac').kbps).toBe(256);
    const tiny = computeAudioTargetKbps(1_000_000, 600, 'libopus');
    expect(tiny.kbps).toBeLessThanOrEqual(40);
    expect(tiny.channels).toBe(1);
  });

  it('compresses repetitive text strictly under target with pure-JS ZIP DEFLATE level 9', async () => {
    const src = join(tempDir, 'big.txt');
    const content = 'under20MB compression test line repeated many times.\n'.repeat(10_000);
    await writeFile(src, content, 'utf8');
    const media = await probeFile(src, { ffprobePath: caps.ffprobePath });

    const res = await compressGeneralFile({
      jobId: 'zip-1',
      inputPath: src,
      media,
      capabilities: caps,
      targetBytes: 100_000,
      profile: 'discord',
    });

    expect(res.underTarget).toBe(true);
    expect(res.outputPath).toBeTruthy();
    expect(res.outputSizeBytes).toBeLessThan(100_000);
    const outStat = await stat(res.outputPath!);
    expect(outStat.size).toBe(res.outputSizeBytes);
  });

  it('reports honest warning without emitting broken archive for incompressible data', async () => {
    const src = join(tempDir, 'random.bin');
    const buf = randomBytes(150_000);
    await writeFile(src, buf);
    const media = await probeFile(src, { ffprobePath: caps.ffprobePath });

    const res = await compressGeneralFile({
      jobId: 'zip-incomp',
      inputPath: src,
      media,
      capabilities: caps,
      targetBytes: 50_000,
      profile: 'discord',
    });

    expect(res.underTarget).toBe(false);
    expect(res.outputPath).toBeUndefined();
    expect(res.warningMessage).toContain('Incompressible data');
  });

  it('compresses a real synthetic 1s video strictly under 250 KB via libx264 2-pass', async () => {
    if (!caps.ffmpegAvailable || !caps.ffprobeAvailable) {
      return;
    }
    const src = join(tempDir, 'sample.mp4');
    const gen = await runProcess(caps.ffmpegPath, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'libx264',
      '-crf',
      '10',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      src,
    ]);
    expect(gen.code).toBe(0);

    const media = await probeFile(src, { ffprobePath: caps.ffprobePath });
    expect(media.category).toBe('video');
    expect(media.width).toBe(640);
    expect(media.height).toBe(360);

    const targetBytes = 250_000;
    const res = await compressVideo({
      jobId: 'vid-x264',
      inputPath: src,
      media,
      capabilities: caps,
      targetBytes,
      profile: 'discord',
      advanced: { allowSkipIfUnderLimit: false, outputDir: join(tempDir, 'out') },
    });

    expect(res.outputSizeBytes).toBeLessThan(targetBytes);
    expect(res.encoderUsed).toBe('libx264');
  }, 25_000);
});
