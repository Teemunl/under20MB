import { DEFAULT_APP_SETTINGS, mbToDecimalBytes } from './shared/types';

function printHelp(): void {
  console.log(`under20MB v1.0.0 — Compress videos, images, audio & files strictly under your target size.

Usage:
  under20mb <file...> [options]

Options:
  -t, --target <MB>       Target size in decimal MB (default: ${DEFAULT_APP_SETTINGS.targetMB}, i.e. ${mbToDecimalBytes(DEFAULT_APP_SETTINGS.targetMB)} bytes)
  -p, --profile <name>    Compression profile: discord | quality | gpu (default: discord)
  -o, --output <dir>      Output directory (default: same folder as input)
  --detect                Detect system & GPU hardware encoders and exit
  -v, --version           Print version
  -h, --help              Show this help
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    printHelp();
    return;
  }
  if (args.includes('-v') || args.includes('--version')) {
    console.log('under20MB 1.0.0');
    return;
  }
  console.error('CLI compression engine stub — pending engine-builder implementation.');
  process.exitCode = 1;
}

void main();
