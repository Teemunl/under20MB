use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileCategory {
    Video,
    Image,
    Audio,
    Archive,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompressionProfile {
    #[default]
    Discord,
    Quality,
    Gpu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorPalette {
    #[default]
    Blurple,
    Teal,
    Terracotta,
    Sage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HwVendor {
    Nvidia,
    Amd,
    Intel,
    Apple,
    Vaapi,
    Cpu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GpuVendor {
    Nvidia,
    Amd,
    Intel,
    Apple,
    Vaapi,
    Unknown,
}

impl GpuVendor {
    pub fn matches_hw(self, hw: HwVendor) -> bool {
        matches!(
            (self, hw),
            (Self::Nvidia, HwVendor::Nvidia)
                | (Self::Amd, HwVendor::Amd)
                | (Self::Intel, HwVendor::Intel)
                | (Self::Apple, HwVendor::Apple)
                | (Self::Vaapi, HwVendor::Vaapi)
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConcreteCodecFamily {
    H264,
    Hevc,
    Av1,
    Vp9,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageOutputFormat {
    #[default]
    Auto,
    Webp,
    Jpeg,
    Png,
    Jxl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArchiveFormat {
    #[default]
    Zip,
    Gzip,
    #[serde(rename = "7z")]
    SevenZ,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum EncoderId {
    #[serde(rename = "h264_nvenc")]
    H264Nvenc,
    #[serde(rename = "hevc_nvenc")]
    HevcNvenc,
    #[serde(rename = "av1_nvenc")]
    Av1Nvenc,
    #[serde(rename = "h264_amf")]
    H264Amf,
    #[serde(rename = "hevc_amf")]
    HevcAmf,
    #[serde(rename = "av1_amf")]
    Av1Amf,
    #[serde(rename = "h264_qsv")]
    H264Qsv,
    #[serde(rename = "hevc_qsv")]
    HevcQsv,
    #[serde(rename = "av1_qsv")]
    Av1Qsv,
    #[serde(rename = "h264_videotoolbox")]
    H264Videotoolbox,
    #[serde(rename = "hevc_videotoolbox")]
    HevcVideotoolbox,
    #[serde(rename = "h264_vaapi")]
    H264Vaapi,
    #[serde(rename = "hevc_vaapi")]
    HevcVaapi,
    #[serde(rename = "av1_vaapi")]
    Av1Vaapi,
    #[serde(rename = "libx264")]
    Libx264,
    #[serde(rename = "libx265")]
    Libx265,
    #[serde(rename = "libsvtav1")]
    Libsvtav1,
    #[serde(rename = "libvpx-vp9")]
    LibvpxVp9,
}

impl EncoderId {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::H264Nvenc => "h264_nvenc",
            Self::HevcNvenc => "hevc_nvenc",
            Self::Av1Nvenc => "av1_nvenc",
            Self::H264Amf => "h264_amf",
            Self::HevcAmf => "hevc_amf",
            Self::Av1Amf => "av1_amf",
            Self::H264Qsv => "h264_qsv",
            Self::HevcQsv => "hevc_qsv",
            Self::Av1Qsv => "av1_qsv",
            Self::H264Videotoolbox => "h264_videotoolbox",
            Self::HevcVideotoolbox => "hevc_videotoolbox",
            Self::H264Vaapi => "h264_vaapi",
            Self::HevcVaapi => "hevc_vaapi",
            Self::Av1Vaapi => "av1_vaapi",
            Self::Libx264 => "libx264",
            Self::Libx265 => "libx265",
            Self::Libsvtav1 => "libsvtav1",
            Self::LibvpxVp9 => "libvpx-vp9",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        ALL_ENCODER_IDS.iter().copied().find(|id| id.as_str() == s)
    }

    pub fn vendor(&self) -> HwVendor {
        match self {
            Self::H264Nvenc | Self::HevcNvenc | Self::Av1Nvenc => HwVendor::Nvidia,
            Self::H264Amf | Self::HevcAmf | Self::Av1Amf => HwVendor::Amd,
            Self::H264Qsv | Self::HevcQsv | Self::Av1Qsv => HwVendor::Intel,
            Self::H264Videotoolbox | Self::HevcVideotoolbox => HwVendor::Apple,
            Self::H264Vaapi | Self::HevcVaapi | Self::Av1Vaapi => HwVendor::Vaapi,
            Self::Libx264 | Self::Libx265 | Self::Libsvtav1 | Self::LibvpxVp9 => HwVendor::Cpu,
        }
    }

    pub fn codec_family(&self) -> ConcreteCodecFamily {
        match self {
            Self::H264Nvenc
            | Self::H264Amf
            | Self::H264Qsv
            | Self::H264Videotoolbox
            | Self::H264Vaapi
            | Self::Libx264 => ConcreteCodecFamily::H264,
            Self::HevcNvenc
            | Self::HevcAmf
            | Self::HevcQsv
            | Self::HevcVideotoolbox
            | Self::HevcVaapi
            | Self::Libx265 => ConcreteCodecFamily::Hevc,
            Self::Av1Nvenc | Self::Av1Amf | Self::Av1Qsv | Self::Av1Vaapi | Self::Libsvtav1 => {
                ConcreteCodecFamily::Av1
            }
            Self::LibvpxVp9 => ConcreteCodecFamily::Vp9,
        }
    }
}

pub const ALL_ENCODER_IDS: &[EncoderId] = &[
    EncoderId::H264Nvenc,
    EncoderId::HevcNvenc,
    EncoderId::Av1Nvenc,
    EncoderId::H264Amf,
    EncoderId::HevcAmf,
    EncoderId::Av1Amf,
    EncoderId::H264Qsv,
    EncoderId::HevcQsv,
    EncoderId::Av1Qsv,
    EncoderId::H264Videotoolbox,
    EncoderId::HevcVideotoolbox,
    EncoderId::H264Vaapi,
    EncoderId::HevcVaapi,
    EncoderId::Av1Vaapi,
    EncoderId::Libx264,
    EncoderId::Libx265,
    EncoderId::Libsvtav1,
    EncoderId::LibvpxVp9,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioEncoderId {
    Aac,
    Libopus,
    None,
}

impl AudioEncoderId {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Aac => "aac",
            Self::Libopus => "libopus",
            Self::None => "none",
        }
    }
}

pub const DEFAULT_TARGET_MB: f64 = 20.0;

pub fn mb_to_decimal_bytes(mb: f64) -> u64 {
    let raw = (mb * 1_000_000.0).floor();
    if !raw.is_finite() || raw < 100_000.0 {
        100_000
    } else {
        raw as u64
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vendor: GpuVendor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub render_node: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderProbeResult {
    pub id: EncoderId,
    pub vendor: HwVendor,
    pub codec_family: ConcreteCodecFamily,
    pub listed: bool,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    pub model: String,
    pub threads: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareCapabilities {
    pub os: String,
    pub arch: String,
    pub os_release: String,
    pub cpu: CpuInfo,
    pub total_mem_bytes: u64,
    pub gpus: Vec<GpuInfo>,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub ffmpeg_version: String,
    pub ffmpeg_available: bool,
    pub ffprobe_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vaapi_render_node: Option<String>,
    pub encoders: BTreeMap<String, EncoderProbeResult>,
    pub detected_at: String,
    pub cache_hit: bool,
    pub cache_key: String,
    pub primary_gpu_vendor: HwVendor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_gpu_name: Option<String>,
    pub available_hw_codecs: Vec<ConcreteCodecFamily>,
    pub has_hardware_encoding: bool,
}

impl HardwareCapabilities {
    pub fn encoder(&self, id: EncoderId) -> Option<&EncoderProbeResult> {
        self.encoders.get(id.as_str())
    }

    pub fn is_encoder_available(&self, id: EncoderId) -> bool {
        self.encoders
            .get(id.as_str())
            .map(|r| r.available)
            .unwrap_or(false)
    }
}

pub fn create_empty_encoders_map() -> BTreeMap<String, EncoderProbeResult> {
    let mut map = BTreeMap::new();
    for &id in ALL_ENCODER_IDS {
        map.insert(
            id.as_str().to_string(),
            EncoderProbeResult {
                id,
                vendor: id.vendor(),
                codec_family: id.codec_family(),
                listed: false,
                available: false,
                probe_ms: None,
                error: None,
            },
        );
    }
    map
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncoderSelection {
    pub video_encoder: EncoderId,
    pub audio_encoder: AudioEncoderId,
    pub container: String, // "mp4" | "webm"
    pub backend: String,   // "hardware" | "cpu"
    pub passes: u8,        // 1 | 2
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compatibility_note: Option<String>,
    pub fallback_used: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hw_vendor: Option<HwVendor>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeInfo {
    pub path: String,
    pub file_name: String,
    pub extension: String,
    pub size_bytes: u64,
    pub category: FileCategory,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate_kbps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_audio: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_bitrate_kbps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_channels: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_sample_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pix_fmt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_alpha: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_animated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_space: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_transfer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_primaries: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_range: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_hdr: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedOptions {
    pub codec_override: String,
    pub max_height: Option<u32>,
    pub max_fps: Option<u32>,
    pub max_audio_kbps: Option<u32>,
    pub strip_metadata: bool,
    pub output_dir: Option<String>,
    pub output_suffix: String,
    pub image_format: ImageOutputFormat,
    pub archive_format: ArchiveFormat,
    pub strict_apple_compat: bool,
    pub allow_skip_if_under_limit: bool,
}

impl Default for AdvancedOptions {
    fn default() -> Self {
        Self {
            codec_override: "auto".to_string(),
            max_height: None,
            max_fps: None,
            max_audio_kbps: None,
            strip_metadata: true,
            output_dir: None,
            output_suffix: String::new(),
            image_format: ImageOutputFormat::Auto,
            archive_format: ArchiveFormat::Zip,
            strict_apple_compat: false,
            allow_skip_if_under_limit: true,
        }
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedOptionsPatch {
    pub codec_override: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub max_height: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub max_fps: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub max_audio_kbps: Option<Option<u32>>,
    pub strip_metadata: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub output_dir: Option<Option<String>>,
    pub output_suffix: Option<String>,
    pub image_format: Option<ImageOutputFormat>,
    pub archive_format: Option<ArchiveFormat>,
    pub strict_apple_compat: Option<bool>,
    pub allow_skip_if_under_limit: Option<bool>,
}

impl AdvancedOptions {
    pub fn apply_patch(&mut self, patch: AdvancedOptionsPatch) {
        if let Some(v) = patch.codec_override {
            self.codec_override = v;
        }
        if let Some(v) = patch.max_height {
            self.max_height = v;
        }
        if let Some(v) = patch.max_fps {
            self.max_fps = v;
        }
        if let Some(v) = patch.max_audio_kbps {
            self.max_audio_kbps = v;
        }
        if let Some(v) = patch.strip_metadata {
            self.strip_metadata = v;
        }
        if let Some(v) = patch.output_dir {
            self.output_dir = v;
        }
        if let Some(v) = patch.output_suffix {
            self.output_suffix = v;
        }
        if let Some(v) = patch.image_format {
            self.image_format = v;
        }
        if let Some(v) = patch.archive_format {
            self.archive_format = v;
        }
        if let Some(v) = patch.strict_apple_compat {
            self.strict_apple_compat = v;
        }
        if let Some(v) = patch.allow_skip_if_under_limit {
            self.allow_skip_if_under_limit = v;
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionOptions {
    #[serde(rename = "targetMB")]
    pub target_mb: Option<f64>,
    pub target_bytes: Option<u64>,
    pub profile: Option<CompressionProfile>,
    pub advanced: Option<AdvancedOptionsPatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionPlan {
    pub category: FileCategory,
    pub target_bytes: u64,
    pub safe_target_bytes: u64,
    pub container_overhead_bytes: u64,
    pub video_kbps: u64,
    pub audio_kbps: u64,
    pub audio_channels: u8,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bppf: f64,
    pub encoder_selection: EncoderSelection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_quality_warning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_copy: Option<bool>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Queued,
    Probing,
    Compressing,
    Retrying,
    Completed,
    Skipped,
    Warning,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub job_id: String,
    pub status: JobStatus,
    pub percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indeterminate: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pass: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_passes: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eta_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_out_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueJob {
    pub id: String,
    pub input_path: String,
    pub file_name: String,
    pub category: FileCategory,
    pub original_size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_bytes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub under_target: Option<bool>,
    pub status: JobStatus,
    pub target_bytes: u64,
    #[serde(rename = "targetMB")]
    pub target_mb: f64,
    pub profile: CompressionProfile,
    pub advanced: AdvancedOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaProbeInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<CompressionPlan>,
    pub progress: ProgressEvent,
    pub attempt: u8,
    pub max_attempts: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoder_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoder_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compatibility_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ffmpeg_stderr: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchState {
    pub running: bool,
    pub active_job_id: Option<String>,
    pub total_jobs: usize,
    pub queued_jobs: usize,
    pub completed_jobs: usize,
    pub warning_jobs: usize,
    pub error_jobs: usize,
    pub overall_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eta_sec: Option<f64>,
    pub total_input_bytes: u64,
    pub total_output_bytes: u64,
    pub total_saved_bytes: i64,
    pub total_saved_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: ThemeMode,
    pub palette: ColorPalette,
    #[serde(rename = "targetMB")]
    pub target_mb: f64,
    pub profile: CompressionProfile,
    pub advanced_options: AdvancedOptions,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::System,
            palette: ColorPalette::Blurple,
            target_mb: DEFAULT_TARGET_MB,
            profile: CompressionProfile::Discord,
            advanced_options: AdvancedOptions::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsPatch {
    pub theme: Option<ThemeMode>,
    pub palette: Option<ColorPalette>,
    #[serde(rename = "targetMB")]
    pub target_mb: Option<f64>,
    pub profile: Option<CompressionProfile>,
    pub advanced_options: Option<AdvancedOptionsPatch>,
}

impl AppSettings {
    pub fn apply_patch(&mut self, patch: AppSettingsPatch) {
        if let Some(v) = patch.theme {
            self.theme = v;
        }
        if let Some(v) = patch.palette {
            self.palette = v;
        }
        if let Some(v) = patch.target_mb {
            if v.is_finite() && v >= 1.0 && v <= 1000.0 {
                self.target_mb = v;
            }
        }
        if let Some(v) = patch.profile {
            self.profile = v;
        }
        if let Some(adv) = patch.advanced_options {
            self.advanced_options.apply_patch(adv);
        }
    }
}

pub const EVENT_JOB_UPDATE: &str = "under20mb:event:job-update";
pub const EVENT_PROGRESS: &str = "under20mb:event:progress";
pub const EVENT_BATCH_STATE: &str = "under20mb:event:batch-state";
pub const EVENT_CAPABILITIES: &str = "under20mb:event:capabilities";
