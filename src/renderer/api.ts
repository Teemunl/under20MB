import {
  createEmptyHardwareCapabilities,
  DEFAULT_APP_SETTINGS,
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

export function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.under20mb !== 'undefined';
}

export function getJobDownloadUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/download`;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let message = `HTTP ${res.status} (${url})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) message = data.error;
    } catch {
      // ignore non-json error body
    }
    throw new Error(message);
  }
  const text = await res.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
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

export async function uploadBrowserFiles(files: File[]): Promise<string[]> {
  const uploadedPaths: string[] = [];
  for (const file of files) {
    const buffer = await file.arrayBuffer();
    const res = await fetch(`/api/files/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
      },
      body: buffer,
    });
    if (!res.ok) {
      let msg = `Upload failed for ${file.name} (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: string };
        if (errBody?.error) msg = errBody.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const data = (await res.json()) as { path?: string; filePath?: string; paths?: string[] };
    if (typeof data.path === 'string' && data.path) {
      uploadedPaths.push(data.path);
    } else if (typeof data.filePath === 'string' && data.filePath) {
      uploadedPaths.push(data.filePath);
    } else if (Array.isArray(data.paths)) {
      uploadedPaths.push(...data.paths.filter((p): p is string => typeof p === 'string' && p.length > 0));
    }
  }
  return uploadedPaths;
}

export async function extractDroppedPaths(fileList: FileList | File[]): Promise<string[]> {
  const files = Array.from(fileList);
  if (files.length === 0) return [];

  const nativePaths: string[] = [];
  const browserFiles: File[] = [];

  for (const file of files) {
    const maybePath = (file as File & { path?: string }).path;
    if (typeof maybePath === 'string' && maybePath.trim().length > 0) {
      nativePaths.push(maybePath);
    } else {
      browserFiles.push(file);
    }
  }

  if (browserFiles.length > 0) {
    const uploaded = await uploadBrowserFiles(browserFiles);
    nativePaths.push(...uploaded);
  }

  return nativePaths;
}

function pickFilesViaBrowserInput(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    const cleanup = () => {
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
    };

    input.addEventListener('change', () => {
      if (settled) return;
      settled = true;
      const selected = input.files ? Array.from(input.files) : [];
      cleanup();
      if (selected.length === 0) {
        resolve([]);
        return;
      }
      uploadBrowserFiles(selected).then(resolve, reject);
    });

    input.addEventListener('cancel', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve([]);
    });

    input.click();
  });
}

type SseChannel = 'job-update' | 'progress' | 'batch-state' | 'capabilities';

class SseEventHub {
  private source: EventSource | null = null;
  private listeners: Record<SseChannel, Set<(payload: unknown) => void>> = {
    'job-update': new Set(),
    progress: new Set(),
    'batch-state': new Set(),
    capabilities: new Set(),
  };

  private totalListeners(): number {
    return (
      this.listeners['job-update'].size +
      this.listeners.progress.size +
      this.listeners['batch-state'].size +
      this.listeners.capabilities.size
    );
  }

  private ensureConnected(): void {
    if (this.source || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/events');
    const channels: SseChannel[] = ['job-update', 'progress', 'batch-state', 'capabilities'];
    for (const channel of channels) {
      es.addEventListener(channel, (evt) => {
        const messageEvent = evt as MessageEvent<string>;
        if (!messageEvent.data) return;
        try {
          const parsed: unknown = JSON.parse(messageEvent.data);
          for (const cb of this.listeners[channel]) {
            cb(parsed);
          }
        } catch {
          // ignore malformed SSE payloads
        }
      });
    }
    this.source = es;
  }

  private maybeDisconnect(): void {
    if (this.totalListeners() === 0 && this.source) {
      this.source.close();
      this.source = null;
    }
  }

  subscribe<T>(channel: SseChannel, cb: (payload: T) => void): () => void {
    const wrapped = cb as (payload: unknown) => void;
    this.listeners[channel].add(wrapped);
    this.ensureConnected();
    return () => {
      this.listeners[channel].delete(wrapped);
      this.maybeDisconnect();
    };
  }
}

const sseHub = new SseEventHub();

const httpApi: Under20MBApi = {
  async getCapabilities(): Promise<HardwareCapabilities> {
    try {
      return await fetchJson<HardwareCapabilities>('/api/capabilities');
    } catch {
      return createEmptyHardwareCapabilities();
    }
  },

  async redetectHardware(): Promise<HardwareCapabilities> {
    return fetchJson<HardwareCapabilities>('/api/capabilities/redetect', { method: 'POST' });
  },

  async pickFiles(): Promise<string[]> {
    return pickFilesViaBrowserInput();
  },

  async pickOutputDir(): Promise<string | null> {
    // Standard browser security does not expose OS folder paths directly.
    return null;
  },

  async inspectFiles(paths: string[]): Promise<MediaProbeInfo[]> {
    return fetchJson<MediaProbeInfo[]>('/api/files/inspect', {
      method: 'POST',
      body: JSON.stringify({ paths }),
    });
  },

  async enqueueFiles(paths: string[], options?: Partial<CompressionOptions>): Promise<QueueJob[]> {
    return fetchJson<QueueJob[]>('/api/jobs/enqueue', {
      method: 'POST',
      body: JSON.stringify({ paths, options }),
    });
  },

  async getJobs(): Promise<QueueJob[]> {
    try {
      return await fetchJson<QueueJob[]>('/api/jobs');
    } catch {
      return [];
    }
  },

  async startCompression(jobIds?: string[], options?: Partial<CompressionOptions>): Promise<void> {
    await fetchJson<void>('/api/jobs/start', {
      method: 'POST',
      body: JSON.stringify({ jobIds, options }),
    });
  },

  async cancelAll(): Promise<void> {
    await fetchJson<void>('/api/jobs/cancel', { method: 'POST' });
  },

  async cancelJob(id: string): Promise<void> {
    await fetchJson<void>(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  },

  async retryJob(id: string, overrides?: Partial<CompressionOptions>): Promise<QueueJob | null> {
    return fetchJson<QueueJob | null>(`/api/jobs/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ overrides }),
    });
  },

  async removeJob(id: string): Promise<void> {
    await fetchJson<void>(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async clearDone(): Promise<void> {
    await fetchJson<void>('/api/jobs/clear-done', { method: 'POST' });
  },

  async openFile(filePath: string): Promise<void> {
    await fetchJson<void>('/api/files/open', {
      method: 'POST',
      body: JSON.stringify({ filePath }),
    });
  },

  async revealInFolder(filePath: string): Promise<void> {
    await fetchJson<void>('/api/files/reveal', {
      method: 'POST',
      body: JSON.stringify({ filePath }),
    });
  },

  async openFolder(folderPath: string): Promise<void> {
    await fetchJson<void>('/api/files/open-folder', {
      method: 'POST',
      body: JSON.stringify({ folderPath }),
    });
  },

  async getSettings(): Promise<AppSettings> {
    try {
      const serverSettings = await fetchJson<AppSettings>('/api/settings');
      saveLocalSettings(serverSettings);
      return serverSettings;
    } catch {
      return loadLocalSettings();
    }
  },

  async saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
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
    try {
      const saved = await fetchJson<AppSettings>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      saveLocalSettings(saved);
      return saved;
    } catch {
      return merged;
    }
  },

  onJobUpdate: (cb: (job: QueueJob) => void) => sseHub.subscribe<QueueJob>('job-update', cb),
  onProgress: (cb: (event: ProgressEvent) => void) => sseHub.subscribe<ProgressEvent>('progress', cb),
  onBatchState: (cb: (state: BatchState) => void) => sseHub.subscribe<BatchState>('batch-state', cb),
  onCapabilities: (cb: (caps: HardwareCapabilities) => void) =>
    sseHub.subscribe<HardwareCapabilities>('capabilities', cb),
};

export const api: Under20MBApi = {
  getCapabilities: () => (isElectronRuntime() ? window.under20mb!.getCapabilities() : httpApi.getCapabilities()),
  redetectHardware: () => (isElectronRuntime() ? window.under20mb!.redetectHardware() : httpApi.redetectHardware()),
  pickFiles: () => (isElectronRuntime() ? window.under20mb!.pickFiles() : httpApi.pickFiles()),
  pickOutputDir: () => (isElectronRuntime() ? window.under20mb!.pickOutputDir() : httpApi.pickOutputDir()),
  inspectFiles: (paths) =>
    isElectronRuntime() ? window.under20mb!.inspectFiles(paths) : httpApi.inspectFiles(paths),
  enqueueFiles: (paths, options) =>
    isElectronRuntime() ? window.under20mb!.enqueueFiles(paths, options) : httpApi.enqueueFiles(paths, options),
  getJobs: () => (isElectronRuntime() ? window.under20mb!.getJobs() : httpApi.getJobs()),
  startCompression: (jobIds, options) =>
    isElectronRuntime()
      ? window.under20mb!.startCompression(jobIds, options)
      : httpApi.startCompression(jobIds, options),
  cancelAll: () => (isElectronRuntime() ? window.under20mb!.cancelAll() : httpApi.cancelAll()),
  cancelJob: (id) => (isElectronRuntime() ? window.under20mb!.cancelJob(id) : httpApi.cancelJob(id)),
  retryJob: (id, overrides) =>
    isElectronRuntime() ? window.under20mb!.retryJob(id, overrides) : httpApi.retryJob(id, overrides),
  removeJob: (id) => (isElectronRuntime() ? window.under20mb!.removeJob(id) : httpApi.removeJob(id)),
  clearDone: () => (isElectronRuntime() ? window.under20mb!.clearDone() : httpApi.clearDone()),
  openFile: (filePath) => (isElectronRuntime() ? window.under20mb!.openFile(filePath) : httpApi.openFile(filePath)),
  revealInFolder: (filePath) =>
    isElectronRuntime() ? window.under20mb!.revealInFolder(filePath) : httpApi.revealInFolder(filePath),
  openFolder: (folderPath) =>
    isElectronRuntime() ? window.under20mb!.openFolder(folderPath) : httpApi.openFolder(folderPath),
  getSettings: () => (isElectronRuntime() ? window.under20mb!.getSettings() : httpApi.getSettings()),
  saveSettings: (settings) =>
    isElectronRuntime() ? window.under20mb!.saveSettings(settings) : httpApi.saveSettings(settings),
  onJobUpdate: (cb) => (isElectronRuntime() ? window.under20mb!.onJobUpdate(cb) : httpApi.onJobUpdate(cb)),
  onProgress: (cb) => (isElectronRuntime() ? window.under20mb!.onProgress(cb) : httpApi.onProgress(cb)),
  onBatchState: (cb) => (isElectronRuntime() ? window.under20mb!.onBatchState(cb) : httpApi.onBatchState(cb)),
  onCapabilities: (cb) => (isElectronRuntime() ? window.under20mb!.onCapabilities(cb) : httpApi.onCapabilities(cb)),
};
