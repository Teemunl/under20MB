import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type BinaryKind = 'ffmpeg' | 'ffprobe';

export interface ResolveBinaryOptions {
  overridePath?: string;
  bundledBinDir?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  exists?: (filePath: string) => boolean;
}

export function getBinaryExecutableName(
  kind: BinaryKind,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32' ? `${kind}.exe` : kind;
}

export function resolveBundledBinaryPaths(
  options: Omit<ResolveBinaryOptions, 'overridePath'> = {},
): { ffmpeg: string | null; ffprobe: string | null } {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const cwd = options.cwd ?? process.cwd();
  const resourcesPath =
    options.resourcesPath ??
    (typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === 'string'
      ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
      : undefined);

  const searchDirs: string[] = [];
  if (options.bundledBinDir) {
    searchDirs.push(options.bundledBinDir);
  }
  if (resourcesPath) {
    searchDirs.push(join(resourcesPath, 'bin'));
  }
  searchDirs.push(join(cwd, 'build', 'bin'));

  const findBinary = (kind: BinaryKind): string | null => {
    const exeName = getBinaryExecutableName(kind, platform);
    for (const dir of searchDirs) {
      const candidate = join(dir, exeName);
      if (exists(candidate)) {
        return candidate;
      }
    }
    return null;
  };

  return {
    ffmpeg: findBinary('ffmpeg'),
    ffprobe: findBinary('ffprobe'),
  };
}

/**
 * Returns ordered binary candidates to probe for ffmpeg or ffprobe:
 * 1. Explicit overridePath if passed
 * 2. Environment variable UNDER20MB_FFMPEG_PATH / UNDER20MB_FFPROBE_PATH
 * 3. System PATH ('ffmpeg' / 'ffprobe')
 * 4. Packaged resource bin directory (process.resourcesPath/bin)
 * 5. Local dev fallback (cwd/build/bin)
 */
export function resolveBinaryCandidates(
  kind: BinaryKind,
  overridePath?: string,
  options: Omit<ResolveBinaryOptions, 'overridePath'> = {},
): string[] {
  if (overridePath) {
    return [overridePath];
  }

  const env = options.env ?? process.env;
  const candidates: string[] = [];
  const addUnique = (val: string | null | undefined) => {
    if (val && !candidates.includes(val)) {
      candidates.push(val);
    }
  };

  const envVar = kind === 'ffmpeg' ? env.UNDER20MB_FFMPEG_PATH : env.UNDER20MB_FFPROBE_PATH;
  addUnique(envVar?.trim() || undefined);

  // Prefer system PATH build when available (often newer / full GPL build)
  addUnique(kind);

  const bundled = resolveBundledBinaryPaths(options);
  addUnique(bundled[kind]);

  return candidates;
}
