export type FileCategory = 'video' | 'image' | 'audio' | 'archive' | 'other';

export type CompressionProfile = 'discord' | 'quality' | 'gpu';

export type ThemeMode = 'system' | 'light' | 'dark';

export type ColorPalette = 'blurple' | 'teal' | 'terracotta' | 'sage';

export type HwVendor = 'nvidia' | 'amd' | 'intel' | 'apple' | 'vaapi' | 'cpu';

export type VideoCodecFamily = 'auto' | 'h264' | 'hevc' | 'av1' | 'vp9';

export type ConcreteCodecFamily = Exclude<VideoCodecFamily, 'auto'>;

export type ImageOutputFormat = 'auto' | 'webp' | 'jpeg' | 'png' | 'jxl';

export type ArchiveFormat = 'zip' | 'gzip' | '7z';

export type EncoderId =
  | 'h264_nvenc'
  | 'hevc_nvenc'
  | 'av1_nvenc'
  | 'h264_amf'
  | 'hevc_amf'
  | 'av1_amf'
  | 'h264_qsv'
  | 'hevc_qsv'
  | 'av1_qsv'
  | 'h264_videotoolbox'
  | 'hevc_videotoolbox'
  | 'h264_vaapi'
  | 'hevc_vaapi'
  | 'av1_vaapi'
  | 'libx264'
  | 'libx265'
  | 'libsvtav1'
  | 'libvpx-vp9';

export type AudioEncoderId = 'aac' | 'libopus' | 'libmp3lame' | 'none';

export const ALL_ENCODER_IDS: readonly EncoderId[] = [
  'h264_nvenc',
  'hevc_nvenc',
  'av1_nvenc',
  'h264_amf',
  'hevc_amf',
  'av1_amf',
  'h264_qsv',
  'hevc_qsv',
  'av1_qsv',
  'h264_videotoolbox',
  'hevc_videotoolbox',
  'h264_vaapi',
  'hevc_vaapi',
  'av1_vaapi',
  'libx264',
  'libx265',
  'libsvtav1',
  'libvpx-vp9',
] as const;

export const TARGET_PRESETS_MB = [10, 20, 25, 50] as const;

export function mbToDecimalBytes(mb: number): number {
  return Math.max(100_000, Math.floor(mb * 1_000_000));
}

export interface GpuInfo {
  name: string;
  vendor: Exclude<HwVendor, 'cpu'> | 'unknown';
  driverVersion?: string;
  renderNode?: string;
}

export interface EncoderProbeResult {
  id: EncoderId;
  vendor: HwVendor;
  codecFamily: ConcreteCodecFamily;
  listed: boolean;
  available: boolean;
  probeMs?: number;
  error?: string;
}

export interface HardwareCapabilities {
  os: string;
  arch: string;
  osRelease: string;
  cpu: {
    model: string;
    threads: number;
  };
  totalMemBytes: number;
  gpus: GpuInfo[];
  ffmpegPath: string;
  ffprobePath: string;
  ffmpegVersion: string;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  vaapiRenderNode?: string;
  encoders: Record<EncoderId, EncoderProbeResult>;
  detectedAt: string;
  cacheHit: boolean;
  cacheKey: string;
  primaryGpuVendor: HwVendor;
  primaryGpuName?: string;
  availableHwCodecs: ConcreteCodecFamily[];
  hasHardwareEncoding: boolean;
}

export interface EncoderSelection {
  videoEncoder: EncoderId;
  audioEncoder: AudioEncoderId;
  container: 'mp4' | 'webm';
  backend: 'hardware' | 'cpu';
  passes: 1 | 2;
  preset?: string;
  reason: string;
  compatibilityNote?: string;
  fallbackUsed: boolean;
  hwVendor?: HwVendor;
}

export interface MediaProbeInfo {
  path: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  category: FileCategory;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  hasAudio?: boolean;
  audioCodec?: string;
  audioBitrateKbps?: number;
  audioChannels?: number;
  audioSampleRate?: number;
  videoCodec?: string;
  pixFmt?: string;
  hasAlpha?: boolean;
  isAnimated?: boolean;
  formatName?: string;
}

export interface AdvancedOptions {
  codecOverride: 'auto' | EncoderId | VideoCodecFamily;
  maxHeight: number | null;
  maxFps: number | null;
  maxAudioKbps: number | null;
  stripMetadata: boolean;
  outputDir: string | null;
  outputSuffix: string;
  imageFormat: ImageOutputFormat;
  archiveFormat: ArchiveFormat;
  strictAppleCompat: boolean;
  allowSkipIfUnderLimit: boolean;
}

export interface CompressionOptions {
  targetMB: number;
  targetBytes?: number;
  profile: CompressionProfile;
  advanced?: Partial<AdvancedOptions>;
}

export interface CompressionPlan {
  category: FileCategory;
  targetBytes: number;
  safeTargetBytes: number;
  containerOverheadBytes: number;
  videoKbps: number;
  audioKbps: number;
  audioChannels: 0 | 1 | 2;
  width: number;
  height: number;
  fps: number;
  bppf: number;
  encoderSelection: EncoderSelection;
  scaleFilter?: string;
  lowQualityWarning?: boolean;
  skipReason?: string;
  warnings: string[];
}

export type JobStatus =
  | 'queued'
  | 'probing'
  | 'compressing'
  | 'retrying'
  | 'completed'
  | 'skipped'
  | 'warning'
  | 'error'
  | 'cancelled';

export interface ProgressEvent {
  jobId: string;
  status: JobStatus;
  percent: number;
  indeterminate?: boolean;
  pass?: number;
  totalPasses?: number;
  attempt?: number;
  maxAttempts?: number;
  speed?: number;
  etaSec?: number;
  currentOutBytes?: number;
  phaseLabel?: string;
}

export interface QueueJob {
  id: string;
  inputPath: string;
  fileName: string;
  category: FileCategory;
  originalSizeBytes: number;
  outputPath?: string;
  outputSizeBytes?: number;
  savedBytes?: number;
  savedPercent?: number;
  underTarget?: boolean;
  status: JobStatus;
  targetBytes: number;
  targetMB: number;
  profile: CompressionProfile;
  advanced: AdvancedOptions;
  media?: MediaProbeInfo;
  plan?: CompressionPlan;
  progress: ProgressEvent;
  attempt: number;
  maxAttempts: number;
  encoderUsed?: EncoderId | string;
  encoderReason?: string;
  compatibilityNote?: string;
  thumbnailDataUrl?: string;
  warningMessage?: string;
  errorMessage?: string;
  ffmpegStderr?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface BatchState {
  running: boolean;
  activeJobId: string | null;
  totalJobs: number;
  queuedJobs: number;
  completedJobs: number;
  warningJobs: number;
  errorJobs: number;
  overallPercent: number;
  etaSec?: number;
  totalInputBytes: number;
  totalOutputBytes: number;
  totalSavedBytes: number;
  totalSavedPercent: number;
}

export interface AppSettings {
  theme: ThemeMode;
  palette: ColorPalette;
  targetMB: number;
  profile: CompressionProfile;
  advancedOptions: AdvancedOptions;
}

export const DEFAULT_ADVANCED_OPTIONS: AdvancedOptions = {
  codecOverride: 'auto',
  maxHeight: null,
  maxFps: null,
  maxAudioKbps: null,
  stripMetadata: true,
  outputDir: null,
  outputSuffix: '',
  imageFormat: 'auto',
  archiveFormat: 'zip',
  strictAppleCompat: false,
  allowSkipIfUnderLimit: true,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'system',
  palette: 'blurple',
  targetMB: 20,
  profile: 'discord',
  advancedOptions: { ...DEFAULT_ADVANCED_OPTIONS },
};

export const IPC_CHANNELS = {
  GET_CAPABILITIES: 'under20mb:get-capabilities',
  REDETECT_HARDWARE: 'under20mb:redetect-hardware',
  PICK_FILES: 'under20mb:pick-files',
  PICK_OUTPUT_DIR: 'under20mb:pick-output-dir',
  INSPECT_FILES: 'under20mb:inspect-files',
  ENQUEUE_FILES: 'under20mb:enqueue-files',
  GET_JOBS: 'under20mb:get-jobs',
  START_COMPRESSION: 'under20mb:start-compression',
  CANCEL_ALL: 'under20mb:cancel-all',
  CANCEL_JOB: 'under20mb:cancel-job',
  RETRY_JOB: 'under20mb:retry-job',
  REMOVE_JOB: 'under20mb:remove-job',
  CLEAR_DONE: 'under20mb:clear-done',
  OPEN_FILE: 'under20mb:open-file',
  REVEAL_IN_FOLDER: 'under20mb:reveal-in-folder',
  OPEN_FOLDER: 'under20mb:open-folder',
  GET_SETTINGS: 'under20mb:get-settings',
  SAVE_SETTINGS: 'under20mb:save-settings',
  EVENT_JOB_UPDATE: 'under20mb:event:job-update',
  EVENT_PROGRESS: 'under20mb:event:progress',
  EVENT_BATCH_STATE: 'under20mb:event:batch-state',
  EVENT_CAPABILITIES: 'under20mb:event:capabilities',
} as const;

export interface Under20MBApi {
  getCapabilities(): Promise<HardwareCapabilities>;
  redetectHardware(): Promise<HardwareCapabilities>;
  pickFiles(): Promise<string[]>;
  pickOutputDir(): Promise<string | null>;
  inspectFiles(paths: string[]): Promise<MediaProbeInfo[]>;
  enqueueFiles(paths: string[], options?: Partial<CompressionOptions>): Promise<QueueJob[]>;
  getJobs(): Promise<QueueJob[]>;
  startCompression(jobIds?: string[], options?: Partial<CompressionOptions>): Promise<void>;
  cancelAll(): Promise<void>;
  cancelJob(id: string): Promise<void>;
  retryJob(id: string, overrides?: Partial<CompressionOptions>): Promise<QueueJob | null>;
  removeJob(id: string): Promise<void>;
  clearDone(): Promise<void>;
  openFile(filePath: string): Promise<void>;
  revealInFolder(filePath: string): Promise<void>;
  openFolder(folderPath: string): Promise<void>;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: Partial<AppSettings>): Promise<AppSettings>;
  onJobUpdate(cb: (job: QueueJob) => void): () => void;
  onProgress(cb: (event: ProgressEvent) => void): () => void;
  onBatchState(cb: (state: BatchState) => void): () => void;
  onCapabilities(cb: (caps: HardwareCapabilities) => void): () => void;
}

export function createEmptyEncodersMap(): Record<EncoderId, EncoderProbeResult> {
  const vendorFor = (id: EncoderId): HwVendor => {
    if (id.endsWith('_nvenc')) return 'nvidia';
    if (id.endsWith('_amf')) return 'amd';
    if (id.endsWith('_qsv')) return 'intel';
    if (id.endsWith('_videotoolbox')) return 'apple';
    if (id.endsWith('_vaapi')) return 'vaapi';
    return 'cpu';
  };
  const familyFor = (id: EncoderId): ConcreteCodecFamily => {
    if (id.startsWith('h264') || id === 'libx264') return 'h264';
    if (id.startsWith('hevc') || id === 'libx265') return 'hevc';
    if (id.startsWith('av1') || id === 'libsvtav1') return 'av1';
    return 'vp9';
  };
  const map = {} as Record<EncoderId, EncoderProbeResult>;
  for (const id of ALL_ENCODER_IDS) {
    map[id] = {
      id,
      vendor: vendorFor(id),
      codecFamily: familyFor(id),
      listed: false,
      available: false,
    };
  }
  return map;
}

export function createEmptyHardwareCapabilities(): HardwareCapabilities {
  return {
    os: typeof process !== 'undefined' ? process.platform : 'unknown',
    arch: typeof process !== 'undefined' ? process.arch : 'unknown',
    osRelease: '',
    cpu: { model: 'Unknown CPU', threads: 4 },
    totalMemBytes: 0,
    gpus: [],
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    ffmpegVersion: '',
    ffmpegAvailable: false,
    ffprobeAvailable: false,
    encoders: createEmptyEncodersMap(),
    detectedAt: new Date(0).toISOString(),
    cacheHit: false,
    cacheKey: '',
    primaryGpuVendor: 'cpu',
    availableHwCodecs: [],
    hasHardwareEncoding: false,
  };
}

declare global {
  interface Window {
    under20mb?: Under20MBApi;
  }
}
