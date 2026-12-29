import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  createEmptyHardwareCapabilities,
  DEFAULT_APP_SETTINGS,
  IPC_CHANNELS,
  type AppSettings,
  type BatchState,
  type CompressionOptions,
  type HardwareCapabilities,
  type MediaProbeInfo,
  type ProgressEvent,
  type QueueJob,
  type Under20MBApi,
} from '../shared/types';

const SETTINGS_STORAGE_KEY = 'under20mb.settings.v1';

export function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function loadLocalSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        ...DEFAULT_APP_SETTINGS,
        advancedOptions: { ...DEFAULT_APP_SETTINGS.advancedOptions },
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_APP_SETTINGS,
      ...parsed,
      advancedOptions: {
        ...DEFAULT_APP_SETTINGS.advancedOptions,
        ...(parsed.advancedOptions ?? {}),
      },
    };
  } catch {
    return {
      ...DEFAULT_APP_SETTINGS,
      advancedOptions: { ...DEFAULT_APP_SETTINGS.advancedOptions },
    };
  }
}

function saveLocalSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

function subscribeTauriEvent<T>(eventName: string, cb: (payload: T) => void): () => void {
  let disposed = false;
  let unlistenFn: UnlistenFn | null = null;

  void listen<T>(eventName, (event) => {
    if (!disposed) {
      cb(event.payload);
    }
  })
    .then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    })
    .catch(() => {
      // ignore if listener setup fails outside active Tauri webview
    });

  return () => {
    disposed = true;
    if (unlistenFn) {
      const fn = unlistenFn;
      unlistenFn = null;
      fn();
    }
  };
}

const tauriApi: Under20MBApi = {
  getCapabilities: () => invoke<HardwareCapabilities>(IPC_CHANNELS.GET_CAPABILITIES),
  redetectHardware: () => invoke<HardwareCapabilities>(IPC_CHANNELS.REDETECT_HARDWARE),
  pickFiles: () => invoke<string[]>(IPC_CHANNELS.PICK_FILES),
  pickOutputDir: () => invoke<string | null>(IPC_CHANNELS.PICK_OUTPUT_DIR),
  inspectFiles: (paths: string[]) => invoke<MediaProbeInfo[]>(IPC_CHANNELS.INSPECT_FILES, { paths }),
  enqueueFiles: (paths: string[], options?: Partial<CompressionOptions>) =>
    invoke<QueueJob[]>(IPC_CHANNELS.ENQUEUE_FILES, { paths, options }),
  getJobs: () => invoke<QueueJob[]>(IPC_CHANNELS.GET_JOBS),
  startCompression: (jobIds?: string[], options?: Partial<CompressionOptions>) =>
    invoke<void>(IPC_CHANNELS.START_COMPRESSION, { jobIds, options }),
  cancelAll: () => invoke<void>(IPC_CHANNELS.CANCEL_ALL),
  cancelJob: (id: string) => invoke<void>(IPC_CHANNELS.CANCEL_JOB, { id }),
  retryJob: (id: string, overrides?: Partial<CompressionOptions>) =>
    invoke<QueueJob | null>(IPC_CHANNELS.RETRY_JOB, { id, overrides }),
  removeJob: (id: string) => invoke<void>(IPC_CHANNELS.REMOVE_JOB, { id }),
  clearDone: () => invoke<void>(IPC_CHANNELS.CLEAR_DONE),
  openFile: (filePath: string) => invoke<void>(IPC_CHANNELS.OPEN_FILE, { filePath }),
  revealInFolder: (filePath: string) => invoke<void>(IPC_CHANNELS.REVEAL_IN_FOLDER, { filePath }),
  openFolder: (folderPath: string) => invoke<void>(IPC_CHANNELS.OPEN_FOLDER, { folderPath }),
  getSettings: () => invoke<AppSettings>(IPC_CHANNELS.GET_SETTINGS),
  saveSettings: (settings: Partial<AppSettings>) =>
    invoke<AppSettings>(IPC_CHANNELS.SAVE_SETTINGS, { settings }),
  onJobUpdate: (cb: (job: QueueJob) => void) =>
    subscribeTauriEvent<QueueJob>(IPC_CHANNELS.EVENT_JOB_UPDATE, cb),
  onProgress: (cb: (event: ProgressEvent) => void) =>
    subscribeTauriEvent<ProgressEvent>(IPC_CHANNELS.EVENT_PROGRESS, cb),
  onBatchState: (cb: (state: BatchState) => void) =>
    subscribeTauriEvent<BatchState>(IPC_CHANNELS.EVENT_BATCH_STATE, cb),
  onCapabilities: (cb: (caps: HardwareCapabilities) => void) =>
    subscribeTauriEvent<HardwareCapabilities>(IPC_CHANNELS.EVENT_CAPABILITIES, cb),
};

const noopUnlisten = (): void => {};

const previewApi: Under20MBApi = {
  getCapabilities: async () => createEmptyHardwareCapabilities(),
  redetectHardware: async () => createEmptyHardwareCapabilities(),
  pickFiles: async () => [],
  pickOutputDir: async () => null,
  inspectFiles: async () => [],
  enqueueFiles: async () => [],
  getJobs: async () => [],
  startCompression: async () => {},
  cancelAll: async () => {},
  cancelJob: async () => {},
  retryJob: async () => null,
  removeJob: async () => {},
  clearDone: async () => {},
  openFile: async () => {},
  revealInFolder: async () => {},
  openFolder: async () => {},
  getSettings: async () => loadLocalSettings(),
  saveSettings: async (patch: Partial<AppSettings>) => {
    const current = loadLocalSettings();
    const merged: AppSettings = {
      ...current,
      ...patch,
      advancedOptions: {
        ...current.advancedOptions,
        ...(patch.advancedOptions ?? {}),
      },
    };
    saveLocalSettings(merged);
    return merged;
  },
  onJobUpdate: () => noopUnlisten,
  onProgress: () => noopUnlisten,
  onBatchState: () => noopUnlisten,
  onCapabilities: () => noopUnlisten,
};

export const api: Under20MBApi = {
  getCapabilities: () => (isDesktopRuntime() ? tauriApi.getCapabilities() : previewApi.getCapabilities()),
  redetectHardware: () =>
    isDesktopRuntime() ? tauriApi.redetectHardware() : previewApi.redetectHardware(),
  pickFiles: () => (isDesktopRuntime() ? tauriApi.pickFiles() : previewApi.pickFiles()),
  pickOutputDir: () => (isDesktopRuntime() ? tauriApi.pickOutputDir() : previewApi.pickOutputDir()),
  inspectFiles: (paths) =>
    isDesktopRuntime() ? tauriApi.inspectFiles(paths) : previewApi.inspectFiles(paths),
  enqueueFiles: (paths, options) =>
    isDesktopRuntime() ? tauriApi.enqueueFiles(paths, options) : previewApi.enqueueFiles(paths, options),
  getJobs: () => (isDesktopRuntime() ? tauriApi.getJobs() : previewApi.getJobs()),
  startCompression: (jobIds, options) =>
    isDesktopRuntime()
      ? tauriApi.startCompression(jobIds, options)
      : previewApi.startCompression(jobIds, options),
  cancelAll: () => (isDesktopRuntime() ? tauriApi.cancelAll() : previewApi.cancelAll()),
  cancelJob: (id) => (isDesktopRuntime() ? tauriApi.cancelJob(id) : previewApi.cancelJob(id)),
  retryJob: (id, overrides) =>
    isDesktopRuntime() ? tauriApi.retryJob(id, overrides) : previewApi.retryJob(id, overrides),
  removeJob: (id) => (isDesktopRuntime() ? tauriApi.removeJob(id) : previewApi.removeJob(id)),
  clearDone: () => (isDesktopRuntime() ? tauriApi.clearDone() : previewApi.clearDone()),
  openFile: (filePath) => (isDesktopRuntime() ? tauriApi.openFile(filePath) : previewApi.openFile(filePath)),
  revealInFolder: (filePath) =>
    isDesktopRuntime() ? tauriApi.revealInFolder(filePath) : previewApi.revealInFolder(filePath),
  openFolder: (folderPath) =>
    isDesktopRuntime() ? tauriApi.openFolder(folderPath) : previewApi.openFolder(folderPath),
  getSettings: () => (isDesktopRuntime() ? tauriApi.getSettings() : previewApi.getSettings()),
  saveSettings: (settings) =>
    isDesktopRuntime() ? tauriApi.saveSettings(settings) : previewApi.saveSettings(settings),
  onJobUpdate: (cb) => (isDesktopRuntime() ? tauriApi.onJobUpdate(cb) : previewApi.onJobUpdate(cb)),
  onProgress: (cb) => (isDesktopRuntime() ? tauriApi.onProgress(cb) : previewApi.onProgress(cb)),
  onBatchState: (cb) => (isDesktopRuntime() ? tauriApi.onBatchState(cb) : previewApi.onBatchState(cb)),
  onCapabilities: (cb) =>
    isDesktopRuntime() ? tauriApi.onCapabilities(cb) : previewApi.onCapabilities(cb),
};
