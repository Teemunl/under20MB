import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { Upload } from 'lucide-react';
import {
  DEFAULT_ADVANCED_OPTIONS,
  DEFAULT_APP_SETTINGS,
  type AdvancedOptions,
  type AppSettings,
  type BatchState,
  type ColorPalette,
  type CompressionOptions,
  type CompressionProfile,
  type HardwareCapabilities,
  type QueueJob,
  type ThemeMode,
} from '../shared/types';
import { api, isDesktopRuntime } from './api';
import {
  deriveBatchState,
  formatBytesCompact,
  getParentDir,
  getShortGpuLabel,
  isJobFinishedStatus,
} from './utils/format';
import { TopAppBar } from './components/TopAppBar';
import { HardwarePopover } from './components/HardwarePopover';
import { DropZone } from './components/DropZone';
import { ControlStrip } from './components/ControlStrip';
import { QueueCard } from './components/QueueCard';
import { FloatingToolbar } from './components/FloatingToolbar';

function useSystemPrefersDark(): boolean {
  const [prefersDark, setPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setPrefersDark(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return prefersDark;
}

export function App(): React.ReactElement {
  const [settings, setSettings] = useState<AppSettings>({
    ...DEFAULT_APP_SETTINGS,
    advancedOptions: { ...DEFAULT_ADVANCED_OPTIONS },
  });
  const [capabilities, setCapabilities] = useState<HardwareCapabilities | null>(null);
  const [detectingHardware, setDetectingHardware] = useState<boolean>(true);
  const [jobs, setJobs] = useState<QueueJob[]>([]);
  const [serverBatch, setServerBatch] = useState<BatchState | null>(null);
  const [hwPopoverOpen, setHwPopoverOpen] = useState<boolean>(false);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
  const [scrolled, setScrolled] = useState<boolean>(false);
  const [windowDragActive, setWindowDragActive] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');

  const dragDepthRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);
  const prevRunningRef = useRef<boolean>(false);
  const enqueuePathsRef = useRef<(paths: string[]) => Promise<void>>(async () => {});

  const systemDark = useSystemPrefersDark();
  const resolvedTheme: 'light' | 'dark' =
    settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme;

  const batch = useMemo(() => deriveBatchState(jobs, serverBatch), [jobs, serverBatch]);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    setLiveAnnouncement(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 3600);
  }, []);

  // Apply M3E data-theme and data-palette attributes to <html>
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    root.dataset.palette = settings.palette;
  }, [resolvedTheme, settings.palette]);

  // Sticky app bar hairline on scroll
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Initial state hydration + live event subscriptions
  useEffect(() => {
    let mounted = true;

    Promise.all([
      api.getSettings().catch(() => DEFAULT_APP_SETTINGS),
      api.getCapabilities().catch(() => null),
      api.getJobs().catch(() => []),
    ]).then(([loadedSettings, loadedCaps, loadedJobs]) => {
      if (!mounted) return;
      if (loadedSettings) {
        setSettings({
          ...DEFAULT_APP_SETTINGS,
          ...loadedSettings,
          advancedOptions: {
            ...DEFAULT_ADVANCED_OPTIONS,
            ...(loadedSettings.advancedOptions ?? {}),
          },
        });
      }
      if (loadedCaps) {
        setCapabilities(loadedCaps);
      }
      setDetectingHardware(false);
      if (Array.isArray(loadedJobs)) {
        setJobs(loadedJobs);
      }
    });

    const unsubJob = api.onJobUpdate((updatedJob) => {
      setJobs((prev) => {
        const idx = prev.findIndex((j) => j.id === updatedJob.id);
        if (idx === -1) return [...prev, updatedJob];
        const next = [...prev];
        next[idx] = updatedJob;
        return next;
      });
    });

    const unsubProgress = api.onProgress((event) => {
      setJobs((prev) =>
        prev.map((job) =>
          job.id === event.jobId
            ? {
                ...job,
                status: event.status,
                progress: event,
              }
            : job,
        ),
      );
    });

    const unsubBatch = api.onBatchState((nextBatch) => {
      setServerBatch(nextBatch);
    });

    const unsubCaps = api.onCapabilities((caps) => {
      setCapabilities(caps);
      setDetectingHardware(false);
    });

    return () => {
      mounted = false;
      unsubJob();
      unsubProgress();
      unsubBatch();
      unsubCaps();
    };
  }, []);

  // Announce completion when a running batch finishes
  useEffect(() => {
    if (prevRunningRef.current && !batch.running && batch.totalJobs > 0) {
      if (batch.completedJobs > 0 && batch.totalSavedBytes > 0) {
        showToast(
          `Saved ${formatBytesCompact(batch.totalSavedBytes)} (-${batch.totalSavedPercent}%) across ${batch.completedJobs} ${batch.completedJobs === 1 ? 'file' : 'files'}`,
        );
      } else if (batch.completedJobs > 0) {
        showToast(`Finished compressing ${batch.completedJobs} ${batch.completedJobs === 1 ? 'file' : 'files'}`);
      }
    }
    prevRunningRef.current = batch.running;
  }, [batch.running, batch.totalJobs, batch.completedJobs, batch.totalSavedBytes, batch.totalSavedPercent, showToast]);

  const persistSettings = useCallback((updater: (prev: AppSettings) => AppSettings, patch: Partial<AppSettings>) => {
    setSettings(updater);
    void api.saveSettings(patch).catch(() => {
      // non-fatal
    });
  }, []);

  const currentCompressionOptions = useCallback(
    (): CompressionOptions => ({
      targetMB: settings.targetMB,
      profile: settings.profile,
      advanced: settings.advancedOptions,
    }),
    [settings.targetMB, settings.profile, settings.advancedOptions],
  );

  const enqueuePaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      try {
        const added = await api.enqueueFiles(paths, currentCompressionOptions());
        if (added.length > 0) {
          setJobs((prev) => {
            const existingIds = new Set(prev.map((j) => j.id));
            const uniqueNew = added.filter((j) => !existingIds.has(j.id));
            return [...prev, ...uniqueNew];
          });
          setLiveAnnouncement(`Added ${added.length} ${added.length === 1 ? 'file' : 'files'} to queue.`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Could not add files: ${msg}`);
      }
    },
    [currentCompressionOptions, showToast],
  );

  enqueuePathsRef.current = enqueuePaths;

  const handleBrowseFiles = useCallback(async () => {
    try {
      const paths = await api.pickFiles();
      if (paths.length > 0) {
        await enqueuePaths(paths);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`File selection failed: ${msg}`);
    }
  }, [enqueuePaths, showToast]);

  const handleDropFiles = useCallback(
    async (fileList: FileList) => {
      if (!isDesktopRuntime()) {
        showToast('Browser preview mode — launch the desktop app to compress local files.');
        return;
      }
      try {
        const paths = Array.from(fileList)
          .map((file) => (file as File & { path?: string }).path)
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
        if (paths.length > 0) {
          await enqueuePaths(paths);
        } else {
          showToast('No readable file paths were dropped.');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Drop failed: ${msg}`);
      }
    },
    [enqueuePaths, showToast],
  );

  const handleStartCompression = useCallback(async () => {
    if (batch.running) return;
    try {
      await api.startCompression(undefined, currentCompressionOptions());
      setLiveAnnouncement('Started compression batch.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to start compression: ${msg}`);
    }
  }, [batch.running, currentCompressionOptions, showToast]);

  const handleCancelAll = useCallback(async () => {
    try {
      await api.cancelAll();
      showToast('Batch cancellation requested.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Cancel failed: ${msg}`);
    }
  }, [showToast]);

  const handleCancelJob = useCallback(
    async (id: string) => {
      try {
        await api.cancelJob(id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Cancel failed: ${msg}`);
      }
    },
    [showToast],
  );

  const handleRetryJob = useCallback(
    async (id: string) => {
      try {
        const updated = await api.retryJob(id, currentCompressionOptions());
        if (updated) {
          setJobs((prev) => prev.map((j) => (j.id === id ? updated : j)));
          await api.startCompression([id], currentCompressionOptions());
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Retry failed: ${msg}`);
      }
    },
    [currentCompressionOptions, showToast],
  );

  const handleRetryAt480p = useCallback(
    async (id: string) => {
      const overrides: CompressionOptions = {
        ...currentCompressionOptions(),
        advanced: {
          ...settings.advancedOptions,
          maxHeight: 480,
        },
      };
      try {
        const updated = await api.retryJob(id, overrides);
        if (updated) {
          setJobs((prev) => prev.map((j) => (j.id === id ? updated : j)));
          await api.startCompression([id], overrides);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Retry at 480p failed: ${msg}`);
      }
    },
    [currentCompressionOptions, settings.advancedOptions, showToast],
  );

  const handleRemoveJob = useCallback(async (id: string) => {
    setJobs((prev) => prev.filter((j) => j.id !== id));
    try {
      await api.removeJob(id);
    } catch {
      // refresh from backend if needed
      const latest = await api.getJobs().catch(() => null);
      if (latest) setJobs(latest);
    }
  }, []);

  const handleClearDone = useCallback(async () => {
    setJobs((prev) => prev.filter((j) => !isJobFinishedStatus(j.status)));
    try {
      await api.clearDone();
      setLiveAnnouncement('Cleared completed items from queue.');
    } catch {
      const latest = await api.getJobs().catch(() => null);
      if (latest) setJobs(latest);
    }
  }, []);

  const handleRedetectHardware = useCallback(async () => {
    setDetectingHardware(true);
    try {
      const updated = await api.redetectHardware();
      setCapabilities(updated);
      showToast(`Hardware re-detected: ${getShortGpuLabel(updated)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Hardware detection failed: ${msg}`);
    } finally {
      setDetectingHardware(false);
    }
  }, [showToast]);

  const handlePickOutputDir = useCallback(async () => {
    try {
      const dir = await api.pickOutputDir();
      if (dir) {
        persistSettings(
          (prev) => ({
            ...prev,
            advancedOptions: { ...prev.advancedOptions, outputDir: dir },
          }),
          { advancedOptions: { ...settings.advancedOptions, outputDir: dir } },
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Folder picker failed: ${msg}`);
    }
  }, [persistSettings, settings.advancedOptions, showToast]);

  const outputFolderTarget = useMemo(() => {
    if (settings.advancedOptions.outputDir) return settings.advancedOptions.outputDir;
    for (let i = jobs.length - 1; i >= 0; i--) {
      const out = jobs[i]?.outputPath;
      if (out) return getParentDir(out);
    }
    return null;
  }, [jobs, settings.advancedOptions.outputDir]);

  const handleOpenOutputFolder = useCallback(() => {
    if (outputFolderTarget) {
      void api.openFolder(outputFolderTarget);
    }
  }, [outputFolderTarget]);

  const handleSelectPalette = useCallback(
    (palette: ColorPalette) => {
      persistSettings((prev) => ({ ...prev, palette }), { palette });
    },
    [persistSettings],
  );

  const handleCycleTheme = useCallback(() => {
    const order: ThemeMode[] = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(settings.theme) + 1) % order.length];
    persistSettings((prev) => ({ ...prev, theme: next }), { theme: next });
  }, [persistSettings, settings.theme]);

  const handleChangeTargetMB = useCallback(
    (targetMB: number) => {
      persistSettings((prev) => ({ ...prev, targetMB }), { targetMB });
    },
    [persistSettings],
  );

  const handleChangeProfile = useCallback(
    (profile: CompressionProfile) => {
      persistSettings((prev) => ({ ...prev, profile }), { profile });
    },
    [persistSettings],
  );

  const handleChangeAdvanced = useCallback(
    (patch: Partial<AdvancedOptions>) => {
      const nextAdv: AdvancedOptions = { ...settings.advancedOptions, ...patch };
      persistSettings((prev) => ({ ...prev, advancedOptions: nextAdv }), {
        advancedOptions: nextAdv,
      });
    },
    [persistSettings, settings.advancedOptions],
  );

  const handleResetAdvanced = useCallback(() => {
    const resetAdv: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS };
    persistSettings((prev) => ({ ...prev, advancedOptions: resetAdv }), {
      advancedOptions: resetAdv,
    });
    showToast('Advanced settings reset to defaults.');
  }, [persistSettings, showToast]);

  // Global window drag-and-drop overlay: native Tauri v2 webview events in desktop mode,
  // with HTML5 drag-and-drop fallback for browser preview mode.
  useEffect(() => {
    if (isDesktopRuntime()) {
      let disposed = false;
      let unlistenFn: UnlistenFn | null = null;

      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (disposed) return;
          const payload = event.payload;
          if (payload.type === 'enter' || payload.type === 'over') {
            setWindowDragActive(true);
          } else if (payload.type === 'leave') {
            setWindowDragActive(false);
          } else if (payload.type === 'drop') {
            setWindowDragActive(false);
            if (payload.paths.length > 0) {
              void enqueuePathsRef.current(payload.paths);
            }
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
          // ignore if webview drag-drop setup fails
        });

      return () => {
        disposed = true;
        setWindowDragActive(false);
        if (unlistenFn) {
          const fn = unlistenFn;
          unlistenFn = null;
          fn();
        }
      };
    }

    const hasFiles = (e: DragEvent) =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files'));

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setWindowDragActive(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setWindowDragActive(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setWindowDragActive(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleDropFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleDropFiles]);

  // Global keyboard shortcuts (Ctrl+O, Ctrl+Enter, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void handleBrowseFiles();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        const hasRunnable = jobs.some((j) => j.status === 'queued' || j.status === 'cancelled');
        if (hasRunnable && !batch.running) {
          e.preventDefault();
          void handleStartCompression();
        }
      } else if (e.key === 'Escape') {
        if (hwPopoverOpen) {
          setHwPopoverOpen(false);
        } else if (advancedOpen) {
          setAdvancedOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [advancedOpen, batch.running, handleBrowseFiles, handleStartCompression, hwPopoverOpen, jobs]);

  const hasJobs = jobs.length > 0;

  return (
    <div className="app-shell">
      <TopAppBar
        scrolled={scrolled}
        capabilities={capabilities}
        detectingHardware={detectingHardware}
        hwPopoverOpen={hwPopoverOpen}
        onToggleHwPopover={() => setHwPopoverOpen((open) => !open)}
        palette={settings.palette}
        onSelectPalette={handleSelectPalette}
        themeMode={settings.theme}
        resolvedTheme={resolvedTheme}
        onCycleTheme={handleCycleTheme}
      />

      <HardwarePopover
        open={hwPopoverOpen}
        onClose={() => setHwPopoverOpen(false)}
        capabilities={capabilities}
        detecting={detectingHardware}
        onRedetect={() => void handleRedetectHardware()}
        profile={settings.profile}
        advancedOptions={settings.advancedOptions}
      />

      <main className={`app-workspace${hasJobs ? '' : ' is-empty'}`}>
        <DropZone
          compact={hasJobs}
          targetMB={settings.targetMB}
          onBrowseFiles={() => void handleBrowseFiles()}
          onDropFiles={(files) => void handleDropFiles(files)}
        />

        <ControlStrip
          targetMB={settings.targetMB}
          profile={settings.profile}
          advancedOptions={settings.advancedOptions}
          capabilities={capabilities}
          locked={batch.running}
          detectingHardware={detectingHardware}
          advancedOpen={advancedOpen}
          onToggleAdvanced={() => setAdvancedOpen((prev) => !prev)}
          onChangeTargetMB={handleChangeTargetMB}
          onChangeProfile={handleChangeProfile}
          onChangeAdvanced={handleChangeAdvanced}
          onResetAdvanced={handleResetAdvanced}
          onPickOutputDir={() => void handlePickOutputDir()}
          onRedetectHardware={() => void handleRedetectHardware()}
        />

        {hasJobs && (
          <section className="queue-section" aria-label="Compression queue">
            <div className="queue-header">
              <h2 className="queue-title">
                <span>Compression Queue</span>
                <span className="queue-count-pill">{jobs.length}</span>
              </h2>
            </div>

            <div className="queue-list">
              {jobs.map((job) => (
                <QueueCard
                  key={job.id}
                  job={job}
                  onCancel={(id) => void handleCancelJob(id)}
                  onRetry={(id) => void handleRetryJob(id)}
                  onRetryAt480p={(id) => void handleRetryAt480p(id)}
                  onRemove={(id) => void handleRemoveJob(id)}
                  onOpenFile={(filePath) => void api.openFile(filePath)}
                  onRevealInFolder={(filePath) => void api.revealInFolder(filePath)}
                />
              ))}
            </div>
          </section>
        )}
      </main>

      <FloatingToolbar
        jobs={jobs}
        batch={batch}
        onStartCompression={() => void handleStartCompression()}
        onCancelAll={() => void handleCancelAll()}
        onClearDone={() => void handleClearDone()}
        onOpenOutputFolder={handleOpenOutputFolder}
        onBrowseFiles={() => void handleBrowseFiles()}
        canOpenOutputFolder={Boolean(outputFolderTarget)}
      />

      {windowDragActive && (
        <div className="global-drag-overlay" aria-hidden="true">
          <Upload size={44} />
          <p className="global-drag-overlay-title">Drop files to fit under {settings.targetMB} MB</p>
        </div>
      )}

      {toastMessage && (
        <div className="toast-banner" role="status">
          {toastMessage}
        </div>
      )}

      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>
    </div>
  );
}
