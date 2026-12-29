import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_ADVANCED_OPTIONS,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from '../shared/types';

export function getDefaultDataDir(): string {
  return join(homedir(), '.under20mb');
}

export function mergeSettings(
  base: AppSettings,
  patch?: Partial<AppSettings>,
): AppSettings {
  if (!patch) {
    return {
      ...base,
      advancedOptions: { ...base.advancedOptions },
    };
  }
  return {
    ...base,
    ...patch,
    advancedOptions: {
      ...DEFAULT_ADVANCED_OPTIONS,
      ...base.advancedOptions,
      ...(patch.advancedOptions ?? {}),
    },
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private cached: AppSettings | null = null;

  constructor(dataDir: string = getDefaultDataDir()) {
    this.filePath = join(dataDir, 'settings.json');
  }

  getFilePath(): string {
    return this.filePath;
  }

  async load(): Promise<AppSettings> {
    if (this.cached) return this.cached;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      this.cached = mergeSettings(DEFAULT_APP_SETTINGS, parsed);
    } catch {
      this.cached = mergeSettings(DEFAULT_APP_SETTINGS);
    }
    return this.cached;
  }

  async save(patch: Partial<AppSettings>): Promise<AppSettings> {
    const current = await this.load();
    const next = mergeSettings(current, patch);
    this.cached = next;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return next;
  }
}
