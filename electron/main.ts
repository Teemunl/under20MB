import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CompressionQueue } from '../src/engine/queue';
import {
  IPC_CHANNELS,
  type AppSettings,
  type BatchState,
  type CompressionOptions,
  type HardwareCapabilities,
  type MediaProbeInfo,
  type ProgressEvent,
  type QueueJob,
} from '../src/shared/types';

let mainWindow: BrowserWindow | null = null;
let queue: CompressionQueue | null = null;

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function resolveWindowIconPath(): string | undefined {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidate = join(__dirname, '../build', iconFile);
  return existsSync(candidate) ? candidate : undefined;
}

function createWindow(): void {
  const iconPath = resolveWindowIconPath();
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 780,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#11131a',
    show: false,
    title: 'under20MB',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(engine: CompressionQueue): void {
  engine.on('job-update', (job: QueueJob) => {
    sendToRenderer(IPC_CHANNELS.EVENT_JOB_UPDATE, job);
  });
  engine.on('progress', (event: ProgressEvent) => {
    sendToRenderer(IPC_CHANNELS.EVENT_PROGRESS, event);
  });
  engine.on('batch-state', (state: BatchState) => {
    sendToRenderer(IPC_CHANNELS.EVENT_BATCH_STATE, state);
  });
  engine.on('capabilities', (caps: HardwareCapabilities) => {
    sendToRenderer(IPC_CHANNELS.EVENT_CAPABILITIES, caps);
  });

  ipcMain.handle(IPC_CHANNELS.GET_CAPABILITIES, async () => engine.getCapabilities());

  ipcMain.handle(IPC_CHANNELS.REDETECT_HARDWARE, async () => engine.redetectHardware());

  ipcMain.handle(IPC_CHANNELS.PICK_FILES, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      title: 'Select files to compress under your limit',
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle(IPC_CHANNELS.PICK_OUTPUT_DIR, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Choose output folder',
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle(
    IPC_CHANNELS.INSPECT_FILES,
    async (_event, paths: string[]): Promise<MediaProbeInfo[]> => {
      return engine.inspectFiles(Array.isArray(paths) ? paths : []);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ENQUEUE_FILES,
    async (_event, paths: string[], options?: Partial<CompressionOptions>): Promise<QueueJob[]> => {
      return engine.enqueueFiles(Array.isArray(paths) ? paths : [], options);
    },
  );

  ipcMain.handle(IPC_CHANNELS.GET_JOBS, async () => engine.getJobs());

  ipcMain.handle(
    IPC_CHANNELS.START_COMPRESSION,
    async (_event, jobIds?: string[], options?: Partial<CompressionOptions>) => {
      void engine.startCompression(jobIds, options);
    },
  );

  ipcMain.handle(IPC_CHANNELS.CANCEL_ALL, async () => {
    engine.cancelAll();
  });

  ipcMain.handle(IPC_CHANNELS.CANCEL_JOB, async (_event, id: string) => {
    if (id) engine.cancelJob(id);
  });

  ipcMain.handle(
    IPC_CHANNELS.RETRY_JOB,
    async (_event, id: string, overrides?: Partial<CompressionOptions>) => {
      if (!id) return null;
      return engine.retryJob(id, overrides);
    },
  );

  ipcMain.handle(IPC_CHANNELS.REMOVE_JOB, async (_event, id: string) => {
    if (id) engine.removeJob(id);
  });

  ipcMain.handle(IPC_CHANNELS.CLEAR_DONE, async () => {
    engine.clearDone();
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_FILE, async (_event, filePath: string) => {
    if (filePath) await shell.openPath(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.REVEAL_IN_FOLDER, async (_event, filePath: string) => {
    if (filePath) shell.showItemInFolder(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_FOLDER, async (_event, folderPath: string) => {
    if (folderPath) await shell.openPath(folderPath);
  });

  ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, async () => engine.getSettings());

  ipcMain.handle(IPC_CHANNELS.SAVE_SETTINGS, async (_event, patch: Partial<AppSettings>) => {
    return engine.saveSettings(patch);
  });
}

app.whenReady().then(() => {
  const userDataDir = app.getPath('userData');
  queue = new CompressionQueue({ dataDir: userDataDir, autoDetect: true });
  registerIpcHandlers(queue);
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  queue?.cancelAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
