import type { AdvancedOptions, AppSettings } from '../../shared/types';

export const SETTINGS_DEBOUNCE_MS = 300;

export interface AdvancedTextDebouncer {
  schedule: (patch: Partial<AdvancedOptions>) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
}

export function isTextOnlyAdvancedPatch(patch: Partial<AdvancedOptions>): boolean {
  const keys = Object.keys(patch) as Array<keyof AdvancedOptions>;
  if (keys.length === 0) return false;
  return keys.every((k) => k === 'outputSuffix' || k === 'outputDir');
}

export function createAdvancedTextDebouncer(
  getLatestSettings: () => AppSettings,
  onPersist: (patch: Partial<AppSettings>) => void,
  delayMs: number = SETTINGS_DEBOUNCE_MS,
): AdvancedTextDebouncer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: Partial<AdvancedOptions> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (!pending) return;
    const pendingPatch = pending;
    pending = null;
    const latest = getLatestSettings();
    onPersist({
      advancedOptions: {
        ...latest.advancedOptions,
        ...pendingPatch,
      },
    });
  };

  const schedule = (patch: Partial<AdvancedOptions>) => {
    pending = pending ? { ...pending, ...patch } : { ...patch };
    clearTimer();
    timer = setTimeout(() => {
      flush();
    }, delayMs);
  };

  const cancel = () => {
    clearTimer();
    pending = null;
  };

  return {
    schedule,
    flush,
    cancel,
    hasPending: () => pending !== null,
  };
}
