import { createHash } from 'node:crypto';
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { arch as osArch, cpus, platform as osPlatform, release as osRelease, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { getCodecFamily, getEncoderVendor } from '../shared/encoder-selector';
import {
  ALL_ENCODER_IDS,
  createEmptyEncodersMap,
  type ConcreteCodecFamily,
  type EncoderId,
  type EncoderProbeResult,
  type GpuInfo,
  type HardwareCapabilities,
  type HwVendor,
} from '../shared/types';
import { getDefaultDataDir } from './settings';
import { resolveBinaryCandidates } from './binaries';
import { runProcess } from './utils';

export const PROBE_SCHEMA_VERSION = '1.0.0';
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const ENCODER_PROBE_TIMEOUT_MS = 3000;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<CommandResult>;

export interface CacheStore {
  read(): Promise<HardwareCapabilities | null>;
  write(caps: HardwareCapabilities): Promise<void>;
}

export interface SystemInfoProvider {
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  cpuModel: string;
  cpuThreads: number;
  totalMemBytes: number;
  listDriRenderNodes?: () => Promise<string[]>;
  now?: () => number;
}

export interface DetectHardwareOptions {
  runner?: CommandRunner;
  cacheStore?: CacheStore;
  cacheDir?: string;
  system?: SystemInfoProvider;
  ffmpegPath?: string;
  ffprobePath?: string;
  bundledBinDir?: string;
  forceRedetect?: boolean;
  probeTimeoutMs?: number;
}

export class FileCacheStore implements CacheStore {
  private readonly filePath: string;

  constructor(cacheDir: string = getDefaultDataDir()) {
    this.filePath = join(cacheDir, 'capabilities-cache.json');
  }

  getFilePath(): string {
    return this.filePath;
  }

  async read(): Promise<HardwareCapabilities | null> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as HardwareCapabilities;
      if (!parsed || typeof parsed !== 'object' || !parsed.cacheKey || !parsed.encoders) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async write(caps: HardwareCapabilities): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(caps, null, 2) + '\n', 'utf8');
  }
}

export const defaultCommandRunner: CommandRunner = async (cmd, args, options) => {
  const res = await runProcess(cmd, args, { timeoutMs: options?.timeoutMs });
  return {
    code: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
  };
};

function defaultSystemInfoProvider(): SystemInfoProvider {
  const cpuList = cpus();
  return {
    platform: osPlatform(),
    arch: osArch(),
    osRelease: osRelease(),
    cpuModel: cpuList[0]?.model?.trim() || 'Unknown CPU',
    cpuThreads: Math.max(1, cpuList.length || 4),
    totalMemBytes: totalmem(),
    now: () => Date.now(),
    listDriRenderNodes: async () => {
      try {
        const entries = await readdir('/dev/dri');
        return entries
          .filter((name) => /^renderD\d+$/.test(name))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .map((name) => `/dev/dri/${name}`);
      } catch {
        return [];
      }
    },
  };
}

export function inferGpuVendor(name: string): GpuInfo['vendor'] {
  const lower = name.toLowerCase();
  if (/(nvidia|geforce|rtx|gtx|quadro|tesla)/i.test(lower)) return 'nvidia';
  if (/(amd|radeon|rx\s*\d|vega|rdna|advanced micro devices)/i.test(lower)) return 'amd';
  if (/(intel|arc\s|iris|uhd graphics|hd graphics|xe\s)/i.test(lower)) return 'intel';
  if (/(apple|m[1-9]\b|m[1-9]\s*(pro|max|ultra))/i.test(lower)) return 'apple';
  return 'unknown';
}

export function parseFfmpegVersion(stdout: string): string {
  const firstLine = stdout.split(/\r?\n/)[0] ?? '';
  const match = firstLine.match(/ffmpeg\s+version\s+([^\s]+)/i);
  return match?.[1] ?? firstLine.trim();
}

export function parseEncodersOutput(stdout: string): Set<string> {
  const set = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    // Standard format: " V..... libx264              libx264 H.264 / AVC..."
    const m = line.match(/^\s*[VAS][.A-Z]{5}\s+([^\s]+)/);
    if (m?.[1]) {
      set.add(m[1]);
    }
  }
  return set;
}

export function parseWindowsGpus(stdout: string): GpuInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as
      | { Name?: string; DriverVersion?: string }
      | Array<{ Name?: string; DriverVersion?: string }>;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const gpus: GpuInfo[] = [];
    for (const item of list) {
      const name = item?.Name?.trim();
      if (!name) continue;
      gpus.push({
        name,
        vendor: inferGpuVendor(name),
        driverVersion: item.DriverVersion?.trim() || undefined,
      });
    }
    return gpus;
  } catch {
    return [];
  }
}

export function parseMacGpus(stdout: string): GpuInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as {
      SPDisplaysDataType?: Array<{
        sppci_model?: string;
        _name?: string;
        spdisplays_vendor?: string;
      }>;
    };
    const items = parsed.SPDisplaysDataType ?? [];
    const gpus: GpuInfo[] = [];
    for (const item of items) {
      const name = (item.sppci_model ?? item._name ?? '').trim();
      if (!name) continue;
      const vendorHint = `${name} ${item.spdisplays_vendor ?? ''}`;
      gpus.push({
        name,
        vendor: inferGpuVendor(vendorHint),
      });
    }
    return gpus;
  } catch {
    return [];
  }
}

export function parseLinuxGpus(lspciOutput: string, renderNodes: string[]): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  const primaryNode = renderNodes[0];
  for (const line of lspciOutput.split(/\r?\n/)) {
    if (!/(VGA|3D|Display)/i.test(line)) continue;
    const afterColon = line.replace(/^[0-9a-fA-F:.]+\s+[^:]+:\s*/, '').trim();
    const name = afterColon || line.trim();
    if (!name) continue;
    gpus.push({
      name,
      vendor: inferGpuVendor(name),
      renderNode: primaryNode,
    });
  }
  if (gpus.length === 0 && primaryNode) {
    gpus.push({
      name: `DRI device (${primaryNode})`,
      vendor: 'unknown',
      renderNode: primaryNode,
    });
  }
  return gpus;
}

export function computeCacheKey(input: {
  ffmpegVersion: string;
  osPlatform: string;
  osArch: string;
  osRelease: string;
  gpus: GpuInfo[];
  vaapiRenderNode?: string;
}): string {
  const gpuSignature = input.gpus
    .map((g) => `${g.vendor}:${g.name}:${g.driverVersion ?? ''}:${g.renderNode ?? ''}`)
    .sort()
    .join(',');
  const raw = [
    input.ffmpegVersion,
    input.osPlatform,
    input.osArch,
    input.osRelease,
    gpuSignature,
    input.vaapiRenderNode ?? '',
    PROBE_SCHEMA_VERSION,
  ].join('|');
  return createHash('sha256').update(raw).digest('hex');
}

export function shouldProbeOnPlatform(
  id: EncoderId,
  platform: NodeJS.Platform,
  vaapiRenderNode?: string,
): boolean {
  const vendor = getEncoderVendor(id);
  if (vendor === 'apple') return platform === 'darwin';
  if (vendor === 'vaapi') return platform === 'linux' && Boolean(vaapiRenderNode);
  if (vendor === 'amd') return platform === 'win32' || platform === 'linux';
  return true;
}

/**
 * Builds fast 1-frame null-muxer probe args honoring every quirk in #8 & #11.
 * Notably: AMF uses named strings ONLY and NEVER hqcbr/high_quality.
 */
export function buildProbeArgs(id: EncoderId, vaapiRenderNode?: string): string[] {
  const baseInput = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=256x256:r=30:d=0.04',
  ];
  const vendor = getEncoderVendor(id);
  const family = getCodecFamily(id);

  if (vendor === 'vaapi') {
    const node = vaapiRenderNode ?? '/dev/dri/renderD128';
    return [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-vaapi_device',
      node,
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=256x256:r=30:d=0.04',
      '-vf',
      'format=nv12,hwupload',
      '-frames:v',
      '1',
      '-c:v',
      id,
      '-b:v',
      '1000k',
      ...(family === 'hevc' ? ['-tag:v', 'hvc1'] : []),
      '-f',
      'null',
      '-',
    ];
  }

  const encoderArgs: string[] = ['-frames:v', '1', '-c:v', id];

  if (vendor === 'amd') {
    // Named strings ONLY — never integer enums, never hqcbr / high_quality
    encoderArgs.push(
      '-usage',
      'transcoding',
      '-quality',
      'quality',
      '-rc',
      'vbr_peak',
      '-b:v',
      '1000k',
      '-pix_fmt',
      'yuv420p',
    );
  } else if (vendor === 'nvidia') {
    encoderArgs.push(
      '-preset',
      'p6',
      '-rc',
      'vbr',
      '-b:v',
      '1000k',
      '-pix_fmt',
      'yuv420p',
    );
  } else if (vendor === 'intel') {
    encoderArgs.push('-b:v', '1000k', '-pix_fmt', 'nv12');
  } else if (vendor === 'apple') {
    encoderArgs.push('-b:v', '1000k', '-allow_sw', '0', '-realtime', '0', '-pix_fmt', 'yuv420p');
  } else if (id === 'libx264') {
    encoderArgs.push('-preset', 'ultrafast', '-b:v', '1000k', '-pix_fmt', 'yuv420p');
  } else if (id === 'libx265') {
    encoderArgs.push(
      '-preset',
      'ultrafast',
      '-b:v',
      '1000k',
      '-x265-params',
      'log-level=error',
      '-pix_fmt',
      'yuv420p',
    );
  } else if (id === 'libsvtav1') {
    encoderArgs.push(
      '-preset',
      '10',
      '-b:v',
      '1000k',
      '-svtav1-params',
      'rc=1',
      '-pix_fmt',
      'yuv420p10le',
    );
  } else if (id === 'libvpx-vp9') {
    encoderArgs.push('-b:v', '1000k', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p');
  }

  if (family === 'hevc') {
    encoderArgs.push('-tag:v', 'hvc1');
  }

  return [...baseInput, ...encoderArgs, '-f', 'null', '-'];
}

function summarizeCapabilities(
  encoders: Record<EncoderId, EncoderProbeResult>,
  gpus: GpuInfo[],
): {
  primaryGpuVendor: HwVendor;
  primaryGpuName?: string;
  availableHwCodecs: ConcreteCodecFamily[];
  hasHardwareEncoding: boolean;
} {
  const vendorPriority: Array<Exclude<HwVendor, 'cpu'>> = [
    'nvidia',
    'amd',
    'intel',
    'apple',
    'vaapi',
  ];
  const hwCodecSet = new Set<ConcreteCodecFamily>();
  const workingVendors = new Set<HwVendor>();

  for (const id of ALL_ENCODER_IDS) {
    const res = encoders[id];
    if (res.available && res.vendor !== 'cpu') {
      hwCodecSet.add(res.codecFamily);
      workingVendors.add(res.vendor);
    }
  }

  let primaryGpuVendor: HwVendor = 'cpu';
  for (const v of vendorPriority) {
    if (workingVendors.has(v)) {
      primaryGpuVendor = v;
      break;
    }
  }

  // Prefer GPU matching the working vendor, else first known discrete GPU
  let primaryGpuName: string | undefined;
  if (primaryGpuVendor !== 'cpu') {
    primaryGpuName =
      gpus.find((g) => g.vendor === primaryGpuVendor)?.name ??
      gpus.find((g) => g.vendor !== 'unknown')?.name ??
      gpus[0]?.name;
  } else if (gpus.length > 0) {
    primaryGpuName = gpus.find((g) => g.vendor !== 'unknown')?.name ?? gpus[0]?.name;
  }

  const codecOrder: ConcreteCodecFamily[] = ['h264', 'hevc', 'av1'];
  const availableHwCodecs = codecOrder.filter((c) => hwCodecSet.has(c));

  return {
    primaryGpuVendor,
    primaryGpuName,
    availableHwCodecs,
    hasHardwareEncoding: availableHwCodecs.length > 0,
  };
}

async function discoverGpus(
  runner: CommandRunner,
  system: SystemInfoProvider,
): Promise<{ gpus: GpuInfo[]; vaapiRenderNode?: string }> {
  try {
    if (system.platform === 'win32') {
      const res = await runner(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress',
        ],
        { timeoutMs: 4000 },
      );
      if (res.code === 0 && res.stdout.trim()) {
        return { gpus: parseWindowsGpus(res.stdout) };
      }
      return { gpus: [] };
    }

    if (system.platform === 'darwin') {
      const res = await runner('system_profiler', ['SPDisplaysDataType', '-json'], {
        timeoutMs: 4000,
      });
      if (res.code === 0 && res.stdout.trim()) {
        return { gpus: parseMacGpus(res.stdout) };
      }
      return { gpus: [] };
    }

    if (system.platform === 'linux') {
      const renderNodes = system.listDriRenderNodes ? await system.listDriRenderNodes() : [];
      const res = await runner('lspci', ['-nn'], { timeoutMs: 3000 });
      const gpus = parseLinuxGpus(res.code === 0 ? res.stdout : '', renderNodes);
      return { gpus, vaapiRenderNode: renderNodes[0] };
    }
  } catch {
    // GPU discovery is best-effort
  }
  return { gpus: [] };
}

async function resolveWorkingBinary(
  kind: 'ffmpeg' | 'ffprobe',
  overridePath: string | undefined,
  bundledBinDir: string | undefined,
  runner: CommandRunner,
): Promise<{ path: string; res: CommandResult }> {
  const candidates = resolveBinaryCandidates(kind, overridePath, { bundledBinDir });
  let lastResult: CommandResult = {
    code: -1,
    stdout: '',
    stderr: `${kind} not found`,
  };
  let lastPath = candidates[0] ?? kind;

  for (const candidate of candidates) {
    lastPath = candidate;
    const res = await runner(candidate, ['-version'], { timeoutMs: 4000 }).catch(() => ({
      code: -1,
      stdout: '',
      stderr: `${kind} not found`,
    }));
    lastResult = res;
    if (res.code === 0) {
      return { path: candidate, res };
    }
  }

  return { path: lastPath, res: lastResult };
}

export async function detectHardwareCapabilities(
  options: DetectHardwareOptions = {},
): Promise<HardwareCapabilities> {
  const runner = options.runner ?? defaultCommandRunner;
  const system = options.system ?? defaultSystemInfoProvider();
  const now = system.now ?? (() => Date.now());
  const probeTimeoutMs = options.probeTimeoutMs ?? ENCODER_PROBE_TIMEOUT_MS;
  const cacheStore =
    options.cacheStore ?? new FileCacheStore(options.cacheDir ?? getDefaultDataDir());

  // Resolve ffmpeg/ffprobe (PATH first, then bundled fallback) and discover GPUs in parallel
  const [ffmpegResolved, ffprobeResolved, gpuInfo] = await Promise.all([
    resolveWorkingBinary('ffmpeg', options.ffmpegPath, options.bundledBinDir, runner),
    resolveWorkingBinary('ffprobe', options.ffprobePath, options.bundledBinDir, runner),
    discoverGpus(runner, system),
  ]);

  const ffmpegPath = ffmpegResolved.path;
  const ffprobePath = ffprobeResolved.path;
  const ffmpegVersionRes = ffmpegResolved.res;
  const ffprobeVersionRes = ffprobeResolved.res;

  const encodersRes =
    ffmpegVersionRes.code === 0
      ? await runner(ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 4000 }).catch(() => ({
          code: -1,
          stdout: '',
          stderr: 'failed to list encoders',
        }))
      : { code: -1, stdout: '', stderr: 'ffmpeg not found' };

  const ffmpegAvailable = ffmpegVersionRes.code === 0;
  const ffprobeAvailable = ffprobeVersionRes.code === 0;
  const ffmpegVersion = ffmpegAvailable ? parseFfmpegVersion(ffmpegVersionRes.stdout) : '';
  const gpus = gpuInfo.gpus;
  const vaapiRenderNode = gpuInfo.vaapiRenderNode;

  const cacheKey = computeCacheKey({
    ffmpegVersion,
    osPlatform: system.platform,
    osArch: system.arch,
    osRelease: system.osRelease,
    gpus,
    vaapiRenderNode,
  });

  // Check cache if not forcing redetect
  if (!options.forceRedetect && ffmpegAvailable) {
    const cached = await cacheStore.read();
    if (cached && cached.cacheKey === cacheKey) {
      const detectedMs = Date.parse(cached.detectedAt);
      const ageMs = Number.isFinite(detectedMs) ? now() - detectedMs : Number.POSITIVE_INFINITY;
      if (ageMs >= 0 && ageMs < CACHE_TTL_MS) {
        return {
          ...cached,
          cacheHit: true,
        };
      }
    }
  }

  const encoders = createEmptyEncodersMap();
  const listedSet = encodersRes.code === 0 ? parseEncodersOutput(encodersRes.stdout) : new Set<string>();

  if (ffmpegAvailable) {
    // Group candidates by vendor family: run families in parallel, encoders within a family concurrently too
    // (1-frame synthetic 256x256 null encodes are tiny & fast)
    const toProbe: EncoderId[] = [];
    for (const id of ALL_ENCODER_IDS) {
      const listed = listedSet.has(id);
      encoders[id].listed = listed;
      if (!listed) continue;
      if (!shouldProbeOnPlatform(id, system.platform, vaapiRenderNode)) {
        encoders[id].error = `Skipped on ${system.platform}`;
        continue;
      }
      toProbe.push(id);
    }

    await Promise.all(
      toProbe.map(async (id) => {
        const start = now();
        const args = buildProbeArgs(id, vaapiRenderNode);
        try {
          const res = await runner(ffmpegPath, args, { timeoutMs: probeTimeoutMs });
          const elapsed = Math.max(0, now() - start);
          encoders[id].probeMs = elapsed;
          if (res.timedOut) {
            encoders[id].available = false;
            encoders[id].error = `Probe timed out after ${probeTimeoutMs}ms`;
          } else if (res.code === 0) {
            encoders[id].available = true;
          } else {
            encoders[id].available = false;
            const errLine = res.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
            encoders[id].error = errLine || `Exited with code ${res.code}`;
          }
        } catch (err) {
          encoders[id].probeMs = Math.max(0, now() - start);
          encoders[id].available = false;
          encoders[id].error = err instanceof Error ? err.message : String(err);
        }
      }),
    );
  }

  const summary = summarizeCapabilities(encoders, gpus);
  const capabilities: HardwareCapabilities = {
    os: system.platform,
    arch: system.arch,
    osRelease: system.osRelease,
    cpu: {
      model: system.cpuModel,
      threads: system.cpuThreads,
    },
    totalMemBytes: system.totalMemBytes,
    gpus,
    ffmpegPath,
    ffprobePath,
    ffmpegVersion,
    ffmpegAvailable,
    ffprobeAvailable,
    vaapiRenderNode,
    encoders,
    detectedAt: new Date(now()).toISOString(),
    cacheHit: false,
    cacheKey,
    ...summary,
  };

  if (ffmpegAvailable) {
    try {
      await cacheStore.write(capabilities);
    } catch {
      // Cache persistence is non-fatal
    }
  }

  return capabilities;
}

export async function redetectHardwareCapabilities(
  options: Omit<DetectHardwareOptions, 'forceRedetect'> = {},
): Promise<HardwareCapabilities> {
  return detectHardwareCapabilities({ ...options, forceRedetect: true });
}
