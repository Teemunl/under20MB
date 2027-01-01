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
import { hydrateStartupState, mergeHydratedJobs } from './utils/hydration';
import {
  createAdvancedTextDebouncer,
  isTextOnlyAdvancedPatch,
  type AdvancedTextDebouncer,
} from './utils/settingsDebounce';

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
  const handleDropFilesRef = useRef<(fileList: FileList) => Promise<void>>(async () => {});
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const hasRunnableJobsRef = useRef<boolean>(false);
  const textDebouncerRef = useRef<AdvancedTextDebouncer | null>(null);

  if (!textDebouncerRef.current) {
    textDebouncerRef.current = createAdvancedTextDebouncer(
      () => settingsRef.current,
      (patch) => {
        void api.saveSettings(patch).catch(() => {
          // non-fatal
        });
      },
    );
  }

  const systemDark = useSystemPrefersDark();
  const resolvedTheme: 'light' | 'dark' =
    settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme;

  const batch = useMemo(() => deriveBatchState(jobs, serverBatch), [jobs, serverBatch]);

  const jobCounts = useMemo(() => {
    let runnableCount = 0;
    let finishedCount = 0;
    for (const job of jobs) {
      if (job.status === 'queued' || job.status === 'cancelled') {
        runnableCount++;
      }
      if (isJobFinishedStatus(job.status)) {
        finishedCount++;
      }
    }
    return { totalJobs: jobs.length, runnableCount, finishedCount };
  }, [jobs]);

  hasRunnableJobsRef.current = jobCounts.runnableCount > 0;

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

  // Initial state hydration (decoupled from hardware probe) + live event subscriptions
  useEffect(() => {
    const cancelHydration = hydrateStartupState(api, {
      onSettings: (loadedSettings) => {
        setSettings(loadedSettings);
      },
      onJobs: (loadedJobs) => {
        setJobs((prev) => mergeHydratedJobs(prev, loadedJobs));
      },
      onCapabilities: (loadedCaps) => {
        setCapabilities(loadedCaps);
      },
      onDetectingChange: (detecting) => {
        setDetectingHardware(detecting);
      },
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
      cancelHydration();
      textDebouncerRef.current?.flush();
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

  const applySettings = useCallback(
    (
      updater: (prev: AppSettings) => AppSettings,
      patch?: Partial<AppSettings>,
      opts?: { flushText?: boolean; cancelText?: boolean },
    ) => {
      if (opts?.cancelText) {
        textDebouncerRef.current?.cancel();
      } else if (opts?.flushText && textDebouncerRef.current?.hasPending()) {
        textDebouncerRef.current.flush();
      }
      setSettings((prev) => {
        const next = updater(prev);
        settingsRef.current = next;
        return next;
      });
      if (patch) {
        void api.saveSettings(patch).catch(() => {
          // non-fatal
        });
      }
    },
    [],
  );

  const persistSettings = useCallback(
    (updater: (prev: AppSettings) => AppSettings, patch: Partial<AppSettings>) => {
      applySettings(updater, patch, { flushText: true });
    },
    [applySettings],
  );

  const handleFlushSettings = useCallback(() => {
    textDebouncerRef.current?.flush();
  }, []);

  const currentCompressionOptions = useCallback((): CompressionOptions => {
    const s = settingsRef.current;
    return {
      targetMB: s.targetMB,
      profile: s.profile,
      advanced: s.advancedOptions,
    };
  }, []);

  const enqueuePaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      textDebouncerRef.current?.flush();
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

  handleDropFilesRef.current = handleDropFiles;

  const handleStartCompression = useCallback(async () => {
    if (batch.running) return;
    textDebouncerRef.current?.flush();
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

  const retryJobWith = useCallback(
    async (id: string, extraAdvanced?: Partial<AdvancedOptions>, failureLabel = 'Retry') => {
      const opts = currentCompressionOptions();
      const overrides: CompressionOptions = extraAdvanced
        ? {
            ...opts,
            advanced: {
              ...settingsRef.current.advancedOptions,
              ...extraAdvanced,
            },
          }
        : opts;
      try {
        const updated = await api.retryJob(id, overrides);
        if (updated) {
          setJobs((prev) => prev.map((j) => (j.id === id ? updated : j)));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`${failureLabel} failed: ${msg}`);
      }
    },
    [currentCompressionOptions, showToast],
  );

  const handleRetryJob = useCallback(
    (id: string) => {
      void retryJobWith(id);
    },
    [retryJobWith],
  );

  const handleRetryAt480p = useCallback(
    (id: string) => {
      void retryJobWith(id, { maxHeight: 480 }, 'Retry at 480p');
    },
    [retryJobWith],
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

  const handleOpenFile = useCallback((filePath: string) => {
    void api.openFile(filePath);
  }, []);

  const handleRevealInFolder = useCallback((filePath: string) => {
    void api.revealInFolder(filePath);
  }, []);

  const handleToggleHwPopover = useCallback(() => {
    setHwPopoverOpen((open) => !open);
  }, []);

  const handleCloseHwPopover = useCallback(() => {
    setHwPopoverOpen(false);
  }, []);

  const handleToggleAdvanced = useCallback(() => {
    setAdvancedOpen((prev) => !prev);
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
        const nextAdv: AdvancedOptions = {
          ...settingsRef.current.advancedOptions,
          outputDir: dir,
        };
        persistSettings(
          (prev) => ({
            ...prev,
            advancedOptions: { ...prev.advancedOptions, outputDir: dir },
          }),
          { advancedOptions: nextAdv },
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Folder picker failed: ${msg}`);
    }
  }, [persistSettings, showToast]);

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
    const next = order[(order.indexOf(settingsRef.current.theme) + 1) % order.length];
    persistSettings((prev) => ({ ...prev, theme: next }), { theme: next });
  }, [persistSettings]);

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
      if (isTextOnlyAdvancedPatch(patch)) {
        applySettings((prev) => ({
          ...prev,
          advancedOptions: { ...prev.advancedOptions, ...patch },
        }));
        textDebouncerRef.current?.schedule(patch);
        return;
      }
      const nextAdv: AdvancedOptions = { ...settingsRef.current.advancedOptions, ...patch };
      persistSettings((prev) => ({ ...prev, advancedOptions: nextAdv }), {
        advancedOptions: nextAdv,
      });
    },
    [applySettings, persistSettings],
  );

  const handleResetAdvanced = useCallback(() => {
    const resetAdv: AdvancedOptions = { ...DEFAULT_ADVANCED_OPTIONS };
    applySettings(
      (prev) => ({ ...prev, advancedOptions: resetAdv }),
      { advancedOptions: resetAdv },
      { cancelText: true },
    );
    showToast('Advanced settings reset to defaults.');
  }, [applySettings, showToast]);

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
        void handleDropFilesRef.current(e.dataTransfer.files);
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
  }, []);

  // Global keyboard shortcuts (Ctrl+O, Ctrl+Enter, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void handleBrowseFiles();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (hasRunnableJobsRef.current && !batch.running) {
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
  }, [advancedOpen, batch.running, handleBrowseFiles, handleStartCompression, hwPopoverOpen]);

  const hasJobs = jobs.length > 0;

  return (
    <div className="app-shell">
      <TopAppBar
        scrolled={scrolled}
        capabilities={capabilities}
        detectingHardware={detectingHardware}
        hwPopoverOpen={hwPopoverOpen}
        onToggleHwPopover={handleToggleHwPopover}
        palette={settings.palette}
        onSelectPalette={handleSelectPalette}
        themeMode={settings.theme}
        resolvedTheme={resolvedTheme}
        onCycleTheme={handleCycleTheme}
      />

      <HardwarePopover
        open={hwPopoverOpen}
        onClose={handleCloseHwPopover}
        capabilities={capabilities}
        detecting={detectingHardware}
        onRedetect={handleRedetectHardware}
        profile={settings.profile}
        advancedOptions={settings.advancedOptions}
      />

      <main className={`app-workspace${hasJobs ? '' : ' is-empty'}`}>
        <DropZone
          compact={hasJobs}
          targetMB={settings.targetMB}
          onBrowseFiles={handleBrowseFiles}
          onDropFiles={handleDropFiles}
        />

        <ControlStrip
          targetMB={settings.targetMB}
          profile={settings.profile}
          advancedOptions={settings.advancedOptions}
          capabilities={capabilities}
          locked={batch.running}
          detectingHardware={detectingHardware}
          advancedOpen={advancedOpen}
          onToggleAdvanced={handleToggleAdvanced}
          onChangeTargetMB={handleChangeTargetMB}
          onChangeProfile={handleChangeProfile}
          onChangeAdvanced={handleChangeAdvanced}
          onFlushSettings={handleFlushSettings}
          onResetAdvanced={handleResetAdvanced}
          onPickOutputDir={handlePickOutputDir}
          onRedetectHardware={handleRedetectHardware}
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
                  onCancel={handleCancelJob}
                  onRetry={handleRetryJob}
                  onRetryAt480p={handleRetryAt480p}
                  onRemove={handleRemoveJob}
                  onOpenFile={handleOpenFile}
                  onRevealInFolder={handleRevealInFolder}
                />
              ))}
            </div>
          </section>
        )}
      </main>

      <FloatingToolbar
        totalJobs={jobCounts.totalJobs}
        runnableCount={jobCounts.runnableCount}
        finishedCount={jobCounts.finishedCount}
        batch={batch}
        onStartCompression={handleStartCompression}
        onCancelAll={handleCancelAll}
        onClearDone={handleClearDone}
        onOpenOutputFolder={handleOpenOutputFolder}
        onBrowseFiles={handleBrowseFiles}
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
