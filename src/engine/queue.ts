import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { computeCompressionPlan } from '../shared/compression-planner';
import {
  DEFAULT_ADVANCED_OPTIONS,
  mbToDecimalBytes,
  type AdvancedOptions,
  type AppSettings,
  type BatchState,
  type CompressionOptions,
  type HardwareCapabilities,
  type MediaProbeInfo,
  type ProgressEvent,
  type QueueJob,
} from '../shared/types';
import { compressAudio, compressGeneralFile, compressImage } from './files';
import {
  detectHardwareCapabilities,
  redetectHardwareCapabilities,
} from './hardware-detector';
import { generateThumbnailDataUrl, probeFile } from './probe';
import { getDefaultDataDir, SettingsStore } from './settings';
import { isAbortError } from './utils';
import { compressVideo, MAX_VIDEO_ATTEMPTS } from './video';

export interface CompressionQueueOptions {
  dataDir?: string;
  autoDetect?: boolean;
}

export class CompressionQueue extends EventEmitter {
  private readonly dataDir: string;
  private readonly settingsStore: SettingsStore;
  private readonly jobs = new Map<string, QueueJob>();
  private readonly jobAbortControllers = new Map<string, AbortController>();
  private capabilities: HardwareCapabilities | null = null;
  private detectingPromise: Promise<HardwareCapabilities> | null = null;
  private settings: AppSettings | null = null;
  private running = false;
  private activeJobId: string | null = null;
  private batchAborted = false;

  constructor(options: CompressionQueueOptions = {}) {
    super();
    this.dataDir = options.dataDir ?? getDefaultDataDir();
    this.settingsStore = new SettingsStore(this.dataDir);
    if (options.autoDetect !== false) {
      void this.getCapabilities();
    }
  }

  async getSettings(): Promise<AppSettings> {
    if (!this.settings) {
      this.settings = await this.settingsStore.load();
    }
    return this.settings;
  }

  async saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    this.settings = await this.settingsStore.save(patch);
    return this.settings;
  }

  async getCapabilities(): Promise<HardwareCapabilities> {
    if (this.capabilities) return this.capabilities;
    if (this.detectingPromise) return this.detectingPromise;
    this.detectingPromise = detectHardwareCapabilities({ cacheDir: this.dataDir })
      .then((caps) => {
        this.capabilities = caps;
        this.detectingPromise = null;
        this.emit('capabilities', caps);
        return caps;
      })
      .catch((err) => {
        this.detectingPromise = null;
        throw err;
      });
    return this.detectingPromise;
  }

  async redetectHardware(): Promise<HardwareCapabilities> {
    const caps = await redetectHardwareCapabilities({ cacheDir: this.dataDir });
    this.capabilities = caps;
    this.emit('capabilities', caps);
    return caps;
  }

  getJobs(): QueueJob[] {
    return Array.from(this.jobs.values());
  }

  getJob(id: string): QueueJob | undefined {
    return this.jobs.get(id);
  }

  getBatchState(): BatchState {
    const all = this.getJobs();
    let queuedJobs = 0;
    let completedJobs = 0;
    let warningJobs = 0;
    let errorJobs = 0;
    let totalInputBytes = 0;
    let totalOutputBytes = 0;
    let totalProgress = 0;
    let activeEtaSec: number | undefined;

    for (const job of all) {
      totalInputBytes += job.originalSizeBytes;
      if (job.status === 'queued' || job.status === 'probing') queuedJobs += 1;
      if (job.status === 'completed' || job.status === 'skipped') {
        completedJobs += 1;
        totalOutputBytes += job.outputSizeBytes ?? job.originalSizeBytes;
        totalProgress += 100;
      } else if (job.status === 'warning') {
        warningJobs += 1;
        totalOutputBytes += job.outputSizeBytes ?? job.originalSizeBytes;
        totalProgress += 100;
      } else if (job.status === 'error' || job.status === 'cancelled') {
        if (job.status === 'error') errorJobs += 1;
        totalProgress += 100;
      } else if (job.status === 'compressing' || job.status === 'retrying') {
        totalProgress += job.progress.percent;
        if (job.id === this.activeJobId) {
          activeEtaSec = job.progress.etaSec;
        }
      }
    }

    const totalJobs = all.length;
    const finishedInputBytes = all
      .filter((j) => j.status === 'completed' || j.status === 'skipped' || j.status === 'warning')
      .reduce((acc, j) => acc + j.originalSizeBytes, 0);
    const totalSavedBytes = Math.max(0, finishedInputBytes - totalOutputBytes);
    const totalSavedPercent =
      finishedInputBytes > 0 ? Math.round((totalSavedBytes / finishedInputBytes) * 100) : 0;

    return {
      running: this.running,
      activeJobId: this.activeJobId,
      totalJobs,
      queuedJobs,
      completedJobs,
      warningJobs,
      errorJobs,
      overallPercent: totalJobs > 0 ? Math.round(totalProgress / totalJobs) : 0,
      etaSec: activeEtaSec,
      totalInputBytes,
      totalOutputBytes,
      totalSavedBytes,
      totalSavedPercent,
    };
  }

  private emitJobUpdate(job: QueueJob): void {
    this.emit('job-update', job);
    this.emit('batch-state', this.getBatchState());
  }

  private emitProgress(event: ProgressEvent): void {
    const job = this.jobs.get(event.jobId);
    if (job) {
      job.progress = event;
      job.status = event.status;
      if (event.attempt) job.attempt = event.attempt;
    }
    this.emit('progress', event);
    this.emit('batch-state', this.getBatchState());
  }

  async inspectFiles(paths: string[]): Promise<MediaProbeInfo[]> {
    const caps = await this.getCapabilities();
    const results: MediaProbeInfo[] = [];
    for (const p of paths) {
      try {
        results.push(await probeFile(p, { ffprobePath: caps.ffprobePath }));
      } catch {
        // Skip unreadable paths
      }
    }
    return results;
  }

  private resolveCompressionOptions(
    settings: AppSettings,
    override?: Partial<CompressionOptions>,
  ): { targetMB: number; targetBytes: number; profile: CompressionOptions['profile']; advanced: AdvancedOptions } {
    const targetMB = override?.targetMB ?? settings.targetMB;
    const targetBytes = override?.targetBytes ?? mbToDecimalBytes(targetMB);
    const profile = override?.profile ?? settings.profile;
    const advanced: AdvancedOptions = {
      ...DEFAULT_ADVANCED_OPTIONS,
      ...settings.advancedOptions,
      ...(override?.advanced ?? {}),
    };
    return { targetMB, targetBytes, profile, advanced };
  }

  async enqueueFiles(
    paths: string[],
    options?: Partial<CompressionOptions>,
  ): Promise<QueueJob[]> {
    const [settings, caps] = await Promise.all([this.getSettings(), this.getCapabilities()]);
    const resolved = this.resolveCompressionOptions(settings, options);
    const created: QueueJob[] = [];

    for (const inputPath of paths) {
      let media: MediaProbeInfo;
      try {
        media = await probeFile(inputPath, { ffprobePath: caps.ffprobePath });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorJob: QueueJob = {
          id: randomUUID(),
          inputPath,
          fileName: inputPath.split(/[\\/]/).pop() ?? inputPath,
          category: 'other',
          originalSizeBytes: 0,
          status: 'error',
          targetBytes: resolved.targetBytes,
          targetMB: resolved.targetMB,
          profile: resolved.profile,
          advanced: resolved.advanced,
          progress: { jobId: '', status: 'error', percent: 0 },
          attempt: 0,
          maxAttempts: MAX_VIDEO_ATTEMPTS,
          errorMessage: `Could not read file: ${message}`,
          createdAt: new Date().toISOString(),
        };
        errorJob.progress.jobId = errorJob.id;
        this.jobs.set(errorJob.id, errorJob);
        this.emitJobUpdate(errorJob);
        created.push(errorJob);
        continue;
      }

      const plan = computeCompressionPlan({
        capabilities: caps,
        media,
        targetBytes: resolved.targetBytes,
        profile: resolved.profile,
        advanced: resolved.advanced,
      });

      const thumbnailDataUrl = await generateThumbnailDataUrl(inputPath, media.category, {
        ffmpegPath: caps.ffmpegPath,
        durationSec: media.durationSec,
      });

      const id = randomUUID();
      const job: QueueJob = {
        id,
        inputPath,
        fileName: media.fileName,
        category: media.category,
        originalSizeBytes: media.sizeBytes,
        status: 'queued',
        targetBytes: resolved.targetBytes,
        targetMB: resolved.targetMB,
        profile: resolved.profile,
        advanced: resolved.advanced,
        media,
        plan,
        progress: {
          jobId: id,
          status: 'queued',
          percent: 0,
          attempt: 0,
          maxAttempts: media.category === 'video' ? MAX_VIDEO_ATTEMPTS : 2,
          phaseLabel: 'Queued',
        },
        attempt: 0,
        maxAttempts: media.category === 'video' ? MAX_VIDEO_ATTEMPTS : 2,
        encoderUsed: media.category === 'video' ? plan.encoderSelection.videoEncoder : undefined,
        encoderReason: media.category === 'video' ? plan.encoderSelection.reason : undefined,
        compatibilityNote:
          media.category === 'video' ? plan.encoderSelection.compatibilityNote : undefined,
        thumbnailDataUrl,
        warningMessage: plan.warnings.length > 0 ? plan.warnings.join(' ') : undefined,
        createdAt: new Date().toISOString(),
      };

      this.jobs.set(id, job);
      this.emitJobUpdate(job);
      created.push(job);
    }

    return created;
  }

  async startCompression(jobIds?: string[], options?: Partial<CompressionOptions>): Promise<void> {
    if (this.running) return;

    const [settings, caps] = await Promise.all([this.getSettings(), this.getCapabilities()]);
    const targetJobs = this.getJobs().filter((job) => {
      if (jobIds && jobIds.length > 0 && !jobIds.includes(job.id)) return false;
      return job.status === 'queued' || job.status === 'cancelled';
    });

    if (targetJobs.length === 0) return;

    // Apply any runtime option overrides to queued jobs before starting
    if (options) {
      for (const job of targetJobs) {
        const resolved = this.resolveCompressionOptions(settings, options);
        job.targetMB = resolved.targetMB;
        job.targetBytes = resolved.targetBytes;
        job.profile = resolved.profile;
        job.advanced = resolved.advanced;
        if (job.media) {
          job.plan = computeCompressionPlan({
            capabilities: caps,
            media: job.media,
            targetBytes: job.targetBytes,
            profile: job.profile,
            advanced: job.advanced,
          });
          if (job.category === 'video') {
            job.encoderUsed = job.plan.encoderSelection.videoEncoder;
            job.encoderReason = job.plan.encoderSelection.reason;
            job.compatibilityNote = job.plan.encoderSelection.compatibilityNote;
          }
        }
        job.status = 'queued';
        this.emitJobUpdate(job);
      }
    }

    this.running = true;
    this.batchAborted = false;
    this.emit('batch-state', this.getBatchState());

    try {
      for (const job of targetJobs) {
        if (this.batchAborted) break;
        if (!this.jobs.has(job.id)) continue;
        await this.runSingleJob(job, caps);
      }
    } finally {
      this.running = false;
      this.activeJobId = null;
      this.emit('batch-state', this.getBatchState());
    }
  }

  private async runSingleJob(job: QueueJob, caps: HardwareCapabilities): Promise<void> {
    const controller = new AbortController();
    this.jobAbortControllers.set(job.id, controller);
    this.activeJobId = job.id;
    job.startedAt = new Date().toISOString();
    job.errorMessage = undefined;
    job.ffmpegStderr = undefined;
    job.status = 'probing';
    job.progress = {
      jobId: job.id,
      status: 'probing',
      percent: 2,
      attempt: 1,
      maxAttempts: job.maxAttempts,
      phaseLabel: 'Analyzing',
    };
    this.emitJobUpdate(job);

    try {
      const media = job.media ?? (await probeFile(job.inputPath, { ffprobePath: caps.ffprobePath }));
      job.media = media;
      job.originalSizeBytes = media.sizeBytes;
      job.category = media.category;

      // Skip-if-already-strictly-under-target check
      if (job.advanced.allowSkipIfUnderLimit && media.sizeBytes > 0 && media.sizeBytes < job.targetBytes) {
        job.status = 'skipped';
        job.outputPath = job.inputPath;
        job.outputSizeBytes = media.sizeBytes;
        job.savedBytes = 0;
        job.savedPercent = 0;
        job.underTarget = true;
        job.completedAt = new Date().toISOString();
        job.warningMessage = undefined;
        job.encoderReason = `Already strictly under target (${media.sizeBytes.toLocaleString('en-US')} B < ${job.targetBytes.toLocaleString('en-US')} B) — no re-encoding needed.`;
        job.progress = {
          jobId: job.id,
          status: 'skipped',
          percent: 100,
          phaseLabel: 'Already under limit',
        };
        this.emitJobUpdate(job);
        return;
      }

      if (media.category === 'video') {
        const result = await compressVideo({
          jobId: job.id,
          inputPath: job.inputPath,
          media,
          capabilities: caps,
          targetBytes: job.targetBytes,
          profile: job.profile,
          advanced: job.advanced,
          signal: controller.signal,
          onProgress: (ev) => this.emitProgress(ev),
        });

        job.plan = result.plan;
        job.attempt = result.attempt;
        job.outputPath = result.outputPath;
        job.outputSizeBytes = result.outputSizeBytes;
        job.savedBytes = Math.max(0, job.originalSizeBytes - result.outputSizeBytes);
        job.savedPercent =
          job.originalSizeBytes > 0
            ? Math.round((job.savedBytes / job.originalSizeBytes) * 100)
            : 0;
        job.underTarget = result.outputSizeBytes < job.targetBytes;
        job.encoderUsed = result.encoderUsed;
        job.encoderReason = result.encoderReason;
        job.compatibilityNote = result.compatibilityNote;
        job.ffmpegStderr = result.ffmpegStderr;
        job.warningMessage = result.warnings.length > 0 ? result.warnings.join(' ') : undefined;
        // Hard guarantee: never emit 'completed' unless strictly under targetBytes
        job.status = job.underTarget ? 'completed' : 'warning';
        job.completedAt = new Date().toISOString();
        job.progress = {
          jobId: job.id,
          status: job.status,
          percent: 100,
          attempt: result.attempt,
          maxAttempts: job.maxAttempts,
          currentOutBytes: result.outputSizeBytes,
          phaseLabel: job.underTarget ? 'Done' : 'Warning',
        };
        this.emitJobUpdate(job);
        return;
      }

      const fileReq = {
        jobId: job.id,
        inputPath: job.inputPath,
        media,
        capabilities: caps,
        targetBytes: job.targetBytes,
        profile: job.profile,
        advanced: job.advanced,
        signal: controller.signal,
        onProgress: (ev: ProgressEvent) => this.emitProgress(ev),
      };

      const result =
        media.category === 'image'
          ? await compressImage(fileReq)
          : media.category === 'audio'
            ? await compressAudio(fileReq)
            : await compressGeneralFile(fileReq);

      job.outputPath = result.outputPath;
      job.outputSizeBytes = result.outputSizeBytes;
      job.savedBytes = Math.max(0, job.originalSizeBytes - result.outputSizeBytes);
      job.savedPercent =
        job.originalSizeBytes > 0
          ? Math.round((job.savedBytes / job.originalSizeBytes) * 100)
          : 0;
      job.underTarget = result.underTarget;
      job.encoderUsed = result.encoderUsed;
      job.encoderReason = result.encoderReason;
      job.compatibilityNote = result.compatibilityNote;
      job.ffmpegStderr = result.ffmpegStderr;
      job.warningMessage = result.warningMessage;
      job.status = result.underTarget ? 'completed' : 'warning';
      job.completedAt = new Date().toISOString();
      job.progress = {
        jobId: job.id,
        status: job.status,
        percent: 100,
        currentOutBytes: result.outputSizeBytes,
        phaseLabel: result.underTarget ? 'Done' : 'Warning',
      };
      this.emitJobUpdate(job);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) {
        job.status = 'cancelled';
        job.progress = {
          jobId: job.id,
          status: 'cancelled',
          percent: job.progress.percent,
          phaseLabel: 'Cancelled',
        };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        job.status = 'error';
        job.errorMessage = message;
        job.progress = {
          jobId: job.id,
          status: 'error',
          percent: job.progress.percent,
          phaseLabel: 'Failed',
        };
      }
      job.completedAt = new Date().toISOString();
      this.emitJobUpdate(job);
    } finally {
      this.jobAbortControllers.delete(job.id);
      if (this.activeJobId === job.id) {
        this.activeJobId = null;
      }
    }
  }

  cancelAll(): void {
    this.batchAborted = true;
    for (const controller of this.jobAbortControllers.values()) {
      controller.abort();
    }
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') {
        job.status = 'cancelled';
        job.progress = { ...job.progress, status: 'cancelled', phaseLabel: 'Cancelled' };
        this.emitJobUpdate(job);
      }
    }
    this.emit('batch-state', this.getBatchState());
  }

  cancelJob(id: string): void {
    const controller = this.jobAbortControllers.get(id);
    if (controller) {
      controller.abort();
      return;
    }
    const job = this.jobs.get(id);
    if (job && job.status === 'queued') {
      job.status = 'cancelled';
      job.progress = { ...job.progress, status: 'cancelled', phaseLabel: 'Cancelled' };
      this.emitJobUpdate(job);
    }
  }

  async retryJob(id: string, overrides?: Partial<CompressionOptions>): Promise<QueueJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const [settings, caps] = await Promise.all([this.getSettings(), this.getCapabilities()]);
    const resolved = this.resolveCompressionOptions(settings, {
      targetMB: overrides?.targetMB ?? job.targetMB,
      targetBytes: overrides?.targetBytes,
      profile: overrides?.profile ?? job.profile,
      advanced: { ...job.advanced, ...(overrides?.advanced ?? {}) },
    });

    job.targetMB = resolved.targetMB;
    job.targetBytes = resolved.targetBytes;
    job.profile = resolved.profile;
    job.advanced = resolved.advanced;
    job.status = 'queued';
    job.attempt = 0;
    job.errorMessage = undefined;
    job.warningMessage = undefined;
    job.ffmpegStderr = undefined;
    job.outputPath = undefined;
    job.outputSizeBytes = undefined;
    job.savedBytes = undefined;
    job.savedPercent = undefined;
    job.underTarget = undefined;
    job.completedAt = undefined;
    job.progress = {
      jobId: job.id,
      status: 'queued',
      percent: 0,
      attempt: 0,
      maxAttempts: job.maxAttempts,
      phaseLabel: 'Queued',
    };

    if (job.media) {
      job.plan = computeCompressionPlan({
        capabilities: caps,
        media: job.media,
        targetBytes: job.targetBytes,
        profile: job.profile,
        advanced: job.advanced,
      });
      if (job.category === 'video') {
        job.encoderUsed = job.plan.encoderSelection.videoEncoder;
        job.encoderReason = job.plan.encoderSelection.reason;
        job.compatibilityNote = job.plan.encoderSelection.compatibilityNote;
      }
    }

    this.emitJobUpdate(job);
    return job;
  }

  removeJob(id: string): void {
    this.cancelJob(id);
    this.jobs.delete(id);
    this.emit('batch-state', this.getBatchState());
  }

  clearDone(): void {
    for (const [id, job] of this.jobs.entries()) {
      if (
        job.status === 'completed' ||
        job.status === 'skipped' ||
        job.status === 'warning' ||
        job.status === 'cancelled' ||
        job.status === 'error'
      ) {
        this.jobs.delete(id);
      }
    }
    this.emit('batch-state', this.getBatchState());
  }
}
