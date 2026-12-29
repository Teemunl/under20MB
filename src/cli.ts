import { resolve } from 'node:path';
import {
  detectHardwareCapabilities,
  redetectHardwareCapabilities,
} from './engine/hardware-detector';
import { CompressionQueue } from './engine/queue';
import { formatBytes } from './engine/utils';
import {
  DEFAULT_APP_SETTINGS,
  mbToDecimalBytes,
  type AdvancedOptions,
  type CompressionProfile,
  type EncoderId,
  type ProgressEvent,
  type QueueJob,
  type VideoCodecFamily,
} from './shared/types';

interface CliArgs {
  inputs: string[];
  targetMB: number;
  profile: CompressionProfile;
  outDir: string | null;
  codec: 'auto' | EncoderId | VideoCodecFamily;
  maxHeight: number | null;
  maxFps: number | null;
  allowSkip: boolean;
  detectOnly: boolean;
  redetect: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

function printHelp(): void {
  console.log(`under20MB v1.0.0 — Compress videos, images, audio & files strictly under your target size.

Usage:
  under20mb <inputs...> [options]

Options:
  -t, --target <MB>       Target size in decimal MB (default: ${DEFAULT_APP_SETTINGS.targetMB}, i.e. ${mbToDecimalBytes(DEFAULT_APP_SETTINGS.targetMB)} bytes)
  -m, --mode <name>       Compression profile: discord | quality | gpu (default: discord)
  -p, --profile <name>    Alias for --mode
  -o, --out, --output <d> Output directory (default: same folder as input)
  -c, --codec <id>        Manual encoder or codec family override (e.g. h264_amf, libsvtav1, av1)
      --max-height <px>   Cap maximum output height (e.g. 720)
      --max-fps <fps>     Cap maximum output frame rate (e.g. 30)
      --no-skip           Force re-encode even if input is already under target
      --detect            Detect system & GPU hardware encoders and exit
      --redetect          Bypass cache and re-probe all hardware encoders
      --json              Output machine-readable JSON
  -v, --version           Print version
  -h, --help              Show this help
`);
}

function parseProfile(value: string): CompressionProfile {
  const lower = value.toLowerCase();
  if (lower === 'discord' || lower === 'quality' || lower === 'gpu') return lower;
  if (lower === 'fast' || lower === 'fast-gpu') return 'gpu';
  if (lower === 'max' || lower === 'max-quality') return 'quality';
  throw new Error(`Invalid profile "${value}". Expected: discord | quality | gpu`);
}

function parseCliArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = {
    inputs: [],
    targetMB: DEFAULT_APP_SETTINGS.targetMB,
    profile: DEFAULT_APP_SETTINGS.profile,
    outDir: null,
    codec: 'auto',
    maxHeight: null,
    maxFps: null,
    allowSkip: true,
    detectOnly: false,
    redetect: false,
    json: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };

    if (arg === '-h' || arg === '--help') parsed.help = true;
    else if (arg === '-v' || arg === '--version') parsed.version = true;
    else if (arg === '--detect') parsed.detectOnly = true;
    else if (arg === '--redetect') parsed.redetect = true;
    else if (arg === '--json') parsed.json = true;
    else if (arg === '--no-skip') parsed.allowSkip = false;
    else if (arg === '-t' || arg === '--target') {
      const n = Number(next());
      if (!Number.isFinite(n) || n <= 0) throw new Error('Target MB must be a positive number');
      parsed.targetMB = n;
    } else if (arg === '-m' || arg === '--mode' || arg === '-p' || arg === '--profile') {
      parsed.profile = parseProfile(next());
    } else if (arg === '-o' || arg === '--out' || arg === '--output') {
      parsed.outDir = resolve(next());
    } else if (arg === '-c' || arg === '--codec') {
      parsed.codec = next() as CliArgs['codec'];
    } else if (arg === '--max-height') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 100) throw new Error('max-height must be >= 100');
      parsed.maxHeight = Math.floor(n);
    } else if (arg === '--max-fps') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 1) throw new Error('max-fps must be >= 1');
      parsed.maxFps = Math.floor(n);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      parsed.inputs.push(resolve(arg));
    }
  }

  return parsed;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }
  if (args.version) {
    console.log('under20MB 1.0.0');
    return;
  }

  if (args.detectOnly || (args.redetect && args.inputs.length === 0)) {
    const caps = args.redetect
      ? await redetectHardwareCapabilities()
      : await detectHardwareCapabilities();
    if (args.json) {
      console.log(JSON.stringify(caps, null, 2));
    } else {
      console.log(`OS: ${caps.os} ${caps.arch} (${caps.osRelease})`);
      console.log(`CPU: ${caps.cpu.model} (${caps.cpu.threads} threads)`);
      console.log(`FFmpeg: ${caps.ffmpegAvailable ? caps.ffmpegVersion : 'NOT FOUND'}`);
      console.log(
        `GPUs: ${caps.gpus.length > 0 ? caps.gpus.map((g) => `${g.name} [${g.vendor}]`).join(', ') : 'none detected'}`,
      );
      const working = Object.values(caps.encoders)
        .filter((e) => e.available)
        .map((e) => `${e.id}${e.probeMs !== undefined ? ` (${e.probeMs}ms)` : ''}`);
      console.log(`Working encoders: ${working.join(', ') || 'none'}`);
      console.log(`Cache hit: ${caps.cacheHit}`);
    }
    return;
  }

  if (args.inputs.length === 0) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const queue = new CompressionQueue({ autoDetect: false });
  if (args.redetect) {
    await queue.redetectHardware();
  } else {
    await queue.getCapabilities();
  }

  if (!args.json) {
    let lastPct = -1;
    queue.on('progress', (ev: ProgressEvent) => {
      if (ev.percent !== lastPct || ev.percent === 100) {
        lastPct = ev.percent;
        const speed = ev.speed ? ` ${ev.speed.toFixed(1)}x` : '';
        const eta = ev.etaSec !== undefined ? ` ETA ${ev.etaSec}s` : '';
        process.stdout.write(`\r[${ev.percent}%] ${ev.phaseLabel ?? ev.status}${speed}${eta}   `);
      }
    });
  }

  const advanced: Partial<AdvancedOptions> = {
    codecOverride: args.codec,
    outputDir: args.outDir,
    maxHeight: args.maxHeight,
    maxFps: args.maxFps,
    allowSkipIfUnderLimit: args.allowSkip,
  };

  const enqueued = await queue.enqueueFiles(args.inputs, {
    targetMB: args.targetMB,
    targetBytes: mbToDecimalBytes(args.targetMB),
    profile: args.profile,
    advanced,
  });

  await queue.startCompression(enqueued.map((j) => j.id));

  const results: QueueJob[] = enqueued.map((j) => queue.getJob(j.id) ?? j);
  const hasErrors = results.some((j) => j.status === 'error');

  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    process.stdout.write('\n');
    for (const job of results) {
      if (job.status === 'completed') {
        console.log(
          `✓ ${job.fileName}: ${formatBytes(job.originalSizeBytes)} → ${formatBytes(job.outputSizeBytes ?? 0)} (-${job.savedPercent ?? 0}%) [${job.encoderUsed ?? ''}] -> ${job.outputPath}`,
        );
      } else if (job.status === 'skipped') {
        console.log(`• ${job.fileName}: ${job.encoderReason ?? 'Already under target.'}`);
      } else if (job.status === 'warning') {
        console.log(`! ${job.fileName}: ${job.warningMessage ?? 'Could not fit under target.'}`);
      } else {
        console.error(`✗ ${job.fileName}: ${job.errorMessage ?? job.status}`);
      }
    }
  }

  if (hasErrors) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
