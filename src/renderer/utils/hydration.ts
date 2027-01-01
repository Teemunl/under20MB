import {
  DEFAULT_ADVANCED_OPTIONS,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type HardwareCapabilities,
  type QueueJob,
  type Under20MBApi,
} from '../../shared/types';

export interface StartupHydrationCallbacks {
  onSettings: (settings: AppSettings) => void;
  onJobs: (loadedJobs: QueueJob[]) => void;
  onCapabilities: (caps: HardwareCapabilities) => void;
  onDetectingChange: (detecting: boolean) => void;
}

export function mergeHydratedJobs(prev: QueueJob[], loaded: QueueJob[]): QueueJob[] {
  if (prev.length === 0) return loaded;
  if (loaded.length === 0) return prev;
  const liveById = new Map<string, QueueJob>();
  for (const job of prev) {
    liveById.set(job.id, job);
  }
  const merged: QueueJob[] = [];
  const seen = new Set<string>();
  for (const job of loaded) {
    merged.push(liveById.get(job.id) ?? job);
    seen.add(job.id);
  }
  for (const job of prev) {
    if (!seen.has(job.id)) {
      merged.push(job);
    }
  }
  return merged;
}

export function hydrateStartupState(
  client: Pick<Under20MBApi, 'getSettings' | 'getJobs' | 'getCapabilities'>,
  callbacks: StartupHydrationCallbacks,
): () => void {
  let active = true;

  client
    .getSettings()
    .catch(() => DEFAULT_APP_SETTINGS)
    .then((loadedSettings) => {
      if (!active || !loadedSettings) return;
      callbacks.onSettings({
        ...DEFAULT_APP_SETTINGS,
        ...loadedSettings,
        advancedOptions: {
          ...DEFAULT_ADVANCED_OPTIONS,
          ...(loadedSettings.advancedOptions ?? {}),
        },
      });
    });

  client
    .getJobs()
    .catch(() => [])
    .then((loadedJobs) => {
      if (!active || !Array.isArray(loadedJobs)) return;
      callbacks.onJobs(loadedJobs);
    });

  client
    .getCapabilities()
    .then((loadedCaps) => {
      if (!active) return;
      if (loadedCaps) {
        callbacks.onCapabilities(loadedCaps);
      }
      callbacks.onDetectingChange(false);
    })
    .catch(() => {
      if (!active) return;
      callbacks.onDetectingChange(false);
    });

  return () => {
    active = false;
  };
}
