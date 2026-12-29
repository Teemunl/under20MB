import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { join } from 'node:path';
import {
  createEmptyHardwareCapabilities,
  DEFAULT_APP_SETTINGS,
  IPC_CHANNELS,
  type AppSettings,
  type CompressionOptions,
  type HardwareCapabilities,
  type MediaProbeInfo,
  type QueueJob,
} from '../src/shared/types';

let mainWindow: BrowserWindow | null = null;
let currentSettings: AppSettings = {
  ...DEFAULT_APP_SETTINGS,
  advancedOptions: { ...DEFAULT_APP_SETTINGS.advancedOptions },
};
let cachedCapabilities: HardwareCapabilities = createEmptyHardwareCapabilities();
const jobs: QueueJob[] = [];

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 760,
    minHeight: 620,
    backgroundColor: '#121319',
    show: false,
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

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GET_CAPABILITIES, async () => cachedCapabilities);

  ipcMain.handle(IPC_CHANNELS.REDETECT_HARDWARE, async () => {
    cachedCapabilities = createEmptyHardwareCapabilities();
    mainWindow?.webContents.send(IPC_CHANNELS.EVENT_CAPABILITIES, cachedCapabilities);
    return cachedCapabilities;
  });

  ipcMain.handle(IPC_CHANNELS.PICK_FILES, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle(IPC_CHANNELS.PICK_OUTPUT_DIR, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle(IPC_CHANNELS.INSPECT_FILES, async (_event, _paths: string[]): Promise<MediaProbeInfo[]> => {
    return [];
  });

  ipcMain.handle(
    IPC_CHANNELS.ENQUEUE_FILES,
    async (_event, _paths: string[], _options?: Partial<CompressionOptions>): Promise<QueueJob[]> => {
      return [];
    },
  );

  ipcMain.handle(IPC_CHANNELS.GET_JOBS, async () => jobs);
  ipcMain.handle(IPC_CHANNELS.START_COMPRESSION, async () => undefined);
  ipcMain.handle(IPC_CHANNELS.CANCEL_ALL, async () => undefined);
  ipcMain.handle(IPC_CHANNELS.CANCEL_JOB, async () => undefined);
  ipcMain.handle(IPC_CHANNELS.RETRY_JOB, async () => null);
  ipcMain.handle(IPC_CHANNELS.REMOVE_JOB, async () => undefined);
  ipcMain.handle(IPC_CHANNELS.CLEAR_DONE, async () => undefined);

  ipcMain.handle(IPC_CHANNELS.OPEN_FILE, async (_event, filePath: string) => {
    if (filePath) await shell.openPath(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.REVEAL_IN_FOLDER, async (_event, filePath: string) => {
    if (filePath) shell.showItemInFolder(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.OPEN_FOLDER, async (_event, folderPath: string) => {
    if (folderPath) await shell.openPath(folderPath);
  });

  ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, async () => currentSettings);

  ipcMain.handle(IPC_CHANNELS.SAVE_SETTINGS, async (_event, patch: Partial<AppSettings>) => {
    currentSettings = {
      ...currentSettings,
      ...patch,
      advancedOptions: {
        ...currentSettings.advancedOptions,
        ...(patch.advancedOptions ?? {}),
      },
    };
    return currentSettings;
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
