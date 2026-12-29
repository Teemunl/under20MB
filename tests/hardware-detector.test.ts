import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildProbeArgs,
  CACHE_TTL_MS,
  detectHardwareCapabilities,
  parseEncodersOutput,
  parseFfmpegVersion,
  parseLinuxGpus,
  parseMacGpus,
  parseWindowsGpus,
  redetectHardwareCapabilities,
  type CacheStore,
  type CommandRunner,
  type SystemInfoProvider,
} from '../src/engine/hardware-detector';
import type { HardwareCapabilities } from '../src/shared/types';

function createMemoryCache(): CacheStore & { value: HardwareCapabilities | null; writes: number } {
  return {
    value: null,
    writes: 0,
    async read() {
      return this.value;
    },
    async write(caps) {
      this.value = caps;
      this.writes += 1;
    },
  };
}

const FAKE_ENCODERS = `
Encoders:
 V..... libx264              libx264 H.264 / AVC
 V..... libx265              libx265 H.265 / HEVC
 V..... libsvtav1            SVT-AV1
 V..... h264_amf             AMD AMF H.264
 V..... hevc_amf             AMD AMF HEVC
 V..... av1_amf              AMD AMF AV1
 V..... h264_nvenc           NVIDIA NVENC H.264
`;

describe('hardware-detector parsers & cache', () => {
  it('parses FFmpeg version and encoder list cleanly', () => {
    expect(parseFfmpegVersion('ffmpeg version N-125365-g9a01c1cb6a Copyright')).toBe(
      'N-125365-g9a01c1cb6a',
    );
    const encs = parseEncodersOutput(FAKE_ENCODERS);
    expect(encs.has('libx264')).toBe(true);
    expect(encs.has('h264_amf')).toBe(true);
    expect(encs.has('av1_amf')).toBe(true);
    expect(encs.has('h264_qsv')).toBe(false);
  });

  it('parses Windows, macOS, and Linux GPU outputs', () => {
    const win = parseWindowsGpus('[{"Name":"AMD Radeon RX 7900 XT","DriverVersion":"32.0"}]');
    expect(win[0]).toEqual({
      name: 'AMD Radeon RX 7900 XT',
      vendor: 'amd',
      driverVersion: '32.0',
    });

    const mac = parseMacGpus(
      JSON.stringify({
        SPDisplaysDataType: [{ sppci_model: 'Apple M3 Pro', spdisplays_vendor: 'sppci_vendor_Apple' }],
      }),
    );
    expect(mac[0].vendor).toBe('apple');

    const linux = parseLinuxGpus(
      '03:00.0 VGA compatible controller [0300]: Advanced Micro Devices [AMD/ATI] Navi 31 [1002:744c]',
      ['/dev/dri/renderD128'],
    );
    expect(linux[0].vendor).toBe('amd');
    expect(linux[0].renderNode).toBe('/dev/dri/renderD128');
  });

  it('never emits hqcbr or high_quality in AMF probe args', () => {
    for (const id of ['h264_amf', 'hevc_amf', 'av1_amf'] as const) {
      const args = buildProbeArgs(id);
      expect(args).toContain('transcoding');
      expect(args).toContain('vbr_peak');
      expect(args).not.toContain('hqcbr');
      expect(args).not.toContain('high_quality');
    }
  });

  it('uses cache hit, invalidates on FFmpeg version change & TTL expiry, and bypasses on redetect', async () => {
    let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let ffmpegVer = 'N-100';
    let probeCalls = 0;

    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg' && args[0] === '-version') {
        return { code: 0, stdout: `ffmpeg version ${ffmpegVer} Copyright`, stderr: '' };
      }
      if (cmd === 'ffprobe' && args[0] === '-version') {
        return { code: 0, stdout: 'ffprobe version 1.0', stderr: '' };
      }
      if (cmd === 'ffmpeg' && args.includes('-encoders')) {
        return { code: 0, stdout: FAKE_ENCODERS, stderr: '' };
      }
      if (cmd === 'powershell') {
        return {
          code: 0,
          stdout: JSON.stringify({ Name: 'AMD Radeon RX 7900 XT', DriverVersion: '32.0' }),
          stderr: '',
        };
      }
      // Null-muxer probe
      probeCalls += 1;
      if (args.includes('h264_nvenc')) {
        return { code: -1, stdout: '', stderr: 'No NVENC capable devices found' };
      }
      if (args.includes('av1_amf')) {
        return { code: -1, stdout: '', stderr: '', timedOut: true };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const cache = createMemoryCache();
    const system: SystemInfoProvider = {
      platform: 'win32',
      arch: 'x64',
      osRelease: '10.0.22631',
      cpuModel: 'Test CPU',
      cpuThreads: 16,
      totalMemBytes: 32e9,
      now: () => nowMs,
    };

    // 1. Cold run probes all listed encoders
    const first = await detectHardwareCapabilities({ runner, cacheStore: cache, system });
    expect(first.cacheHit).toBe(false);
    expect(first.primaryGpuVendor).toBe('amd');
    expect(first.encoders.h264_amf.available).toBe(true);
    expect(first.encoders.h264_nvenc.available).toBe(false);
    expect(first.encoders.av1_amf.available).toBe(false);
    expect(first.encoders.av1_amf.error).toContain('timed out');
    const firstProbeCalls = probeCalls;
    expect(firstProbeCalls).toBeGreaterThan(0);

    // 2. Warm run hits cache without probing
    const second = await detectHardwareCapabilities({ runner, cacheStore: cache, system });
    expect(second.cacheHit).toBe(true);
    expect(probeCalls).toBe(firstProbeCalls);

    // 3. FFmpeg version change invalidates cache
    ffmpegVer = 'N-200';
    const third = await detectHardwareCapabilities({ runner, cacheStore: cache, system });
    expect(third.cacheHit).toBe(false);
    expect(probeCalls).toBeGreaterThan(firstProbeCalls);

    // 4. TTL expiry invalidates cache
    const callsBeforeExpiry = probeCalls;
    nowMs += CACHE_TTL_MS + 1000;
    const fourth = await detectHardwareCapabilities({ runner, cacheStore: cache, system });
    expect(fourth.cacheHit).toBe(false);
    expect(probeCalls).toBeGreaterThan(callsBeforeExpiry);

    // 5. Explicit redetect bypasses fresh cache
    const callsBeforeRedetect = probeCalls;
    const fifth = await redetectHardwareCapabilities({ runner, cacheStore: cache, system });
    expect(fifth.cacheHit).toBe(false);
    expect(probeCalls).toBeGreaterThan(callsBeforeRedetect);
  });

  it('falls back to bundled ffmpeg/ffprobe binaries when system PATH fails', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'under20mb-bin-test-'));
    const exeSuffix = process.platform === 'win32' ? '.exe' : '';
    const bundledFfmpeg = join(tempDir, `ffmpeg${exeSuffix}`);
    const bundledFfprobe = join(tempDir, `ffprobe${exeSuffix}`);
    writeFileSync(bundledFfmpeg, 'stub');
    writeFileSync(bundledFfprobe, 'stub');

    try {
      const runner: CommandRunner = async (cmd, args) => {
        if (cmd === 'ffmpeg' || cmd === 'ffprobe') {
          return { code: -1, stdout: '', stderr: `${cmd} not found on PATH` };
        }
        if (cmd === bundledFfmpeg && args[0] === '-version') {
          return { code: 0, stdout: 'ffmpeg version N-bundled Copyright', stderr: '' };
        }
        if (cmd === bundledFfprobe && args[0] === '-version') {
          return { code: 0, stdout: 'ffprobe version N-bundled', stderr: '' };
        }
        if (cmd === bundledFfmpeg && args.includes('-encoders')) {
          return { code: 0, stdout: FAKE_ENCODERS, stderr: '' };
        }
        if (cmd === 'powershell') {
          return { code: 0, stdout: '[]', stderr: '' };
        }
        if (cmd === bundledFfmpeg) {
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: -1, stdout: '', stderr: 'unexpected command' };
      };

      const cache = createMemoryCache();
      const system: SystemInfoProvider = {
        platform: 'win32',
        arch: 'x64',
        osRelease: '10.0.22631',
        cpuModel: 'Test CPU',
        cpuThreads: 8,
        totalMemBytes: 16e9,
      };

      const caps = await detectHardwareCapabilities({
        runner,
        cacheStore: cache,
        system,
        bundledBinDir: tempDir,
      });

      expect(caps.ffmpegAvailable).toBe(true);
      expect(caps.ffprobeAvailable).toBe(true);
      expect(caps.ffmpegPath).toBe(bundledFfmpeg);
      expect(caps.ffprobePath).toBe(bundledFfprobe);
      expect(caps.ffmpegVersion).toBe('N-bundled');
      expect(caps.encoders.libx264.available).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('live local hardware detection smoke test', () => {
  it('detects local FFmpeg and AMD AMF cleanly without crashing', async () => {
    const cache = createMemoryCache();
    const caps = await redetectHardwareCapabilities({ cacheStore: cache });
    if (!caps.ffmpegAvailable || !caps.ffprobeAvailable) {
      return;
    }
    expect(caps.encoders.libx264.available).toBe(true);
    expect(caps.encoders.libsvtav1.available).toBe(true);
    // On this verified RX 7900 XT machine, AMF encoders should be detected cleanly
    if (caps.gpus.some((g) => g.name.includes('7900 XT'))) {
      expect(caps.primaryGpuVendor).toBe('amd');
      expect(caps.encoders.h264_amf.available).toBe(true);
    }
  }, 20_000);
});
