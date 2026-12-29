import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CHANNELS,
  type AppSettings,
  type BatchState,
  type CompressionOptions,
  type HardwareCapabilities,
  type ProgressEvent,
  type QueueJob,
  type Under20MBApi,
} from '../src/shared/types';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: Under20MBApi = {
  getCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.GET_CAPABILITIES),
  redetectHardware: () => ipcRenderer.invoke(IPC_CHANNELS.REDETECT_HARDWARE),
  pickFiles: () => ipcRenderer.invoke(IPC_CHANNELS.PICK_FILES),
  pickOutputDir: () => ipcRenderer.invoke(IPC_CHANNELS.PICK_OUTPUT_DIR),
  inspectFiles: (paths: string[]) => ipcRenderer.invoke(IPC_CHANNELS.INSPECT_FILES, paths),
  enqueueFiles: (paths: string[], options?: Partial<CompressionOptions>) =>
    ipcRenderer.invoke(IPC_CHANNELS.ENQUEUE_FILES, paths, options),
  getJobs: () => ipcRenderer.invoke(IPC_CHANNELS.GET_JOBS),
  startCompression: (jobIds?: string[], options?: Partial<CompressionOptions>) =>
    ipcRenderer.invoke(IPC_CHANNELS.START_COMPRESSION, jobIds, options),
  cancelAll: () => ipcRenderer.invoke(IPC_CHANNELS.CANCEL_ALL),
  cancelJob: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.CANCEL_JOB, id),
  retryJob: (id: string, overrides?: Partial<CompressionOptions>) =>
    ipcRenderer.invoke(IPC_CHANNELS.RETRY_JOB, id, overrides),
  removeJob: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.REMOVE_JOB, id),
  clearDone: () => ipcRenderer.invoke(IPC_CHANNELS.CLEAR_DONE),
  openFile: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.OPEN_FILE, filePath),
  revealInFolder: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.REVEAL_IN_FOLDER, filePath),
  openFolder: (folderPath: string) => ipcRenderer.invoke(IPC_CHANNELS.OPEN_FOLDER, folderPath),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SETTINGS),
  saveSettings: (settings: Partial<AppSettings>) =>
    ipcRenderer.invoke(IPC_CHANNELS.SAVE_SETTINGS, settings),
  onJobUpdate: (cb: (job: QueueJob) => void) => subscribe(IPC_CHANNELS.EVENT_JOB_UPDATE, cb),
  onProgress: (cb: (event: ProgressEvent) => void) => subscribe(IPC_CHANNELS.EVENT_PROGRESS, cb),
  onBatchState: (cb: (state: BatchState) => void) => subscribe(IPC_CHANNELS.EVENT_BATCH_STATE, cb),
  onCapabilities: (cb: (caps: HardwareCapabilities) => void) =>
    subscribe(IPC_CHANNELS.EVENT_CAPABILITIES, cb),
};

contextBridge.exposeInMainWorld('under20mb', api);
