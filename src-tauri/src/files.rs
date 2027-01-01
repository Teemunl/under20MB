use crate::compression_planner::{compute_audio_file_kbps, compute_compression_plan, PlanInput};
use crate::types::{
    AdvancedOptions, CompressionPlan, CompressionProfile, FileCategory, HardwareCapabilities,
    ImageOutputFormat, JobStatus, MediaProbeInfo, ProgressEvent,
};
use crate::utils::{
    atomic_replace, build_output_path, build_temp_path, compute_savings, last_stderr_lines,
    run_process, safe_remove_file,
};
use crate::video::{compress_video, VideoCompressRequest};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;

pub struct FileCompressResult {
    pub success: bool,
    pub warning: bool,
    pub output_path: Option<PathBuf>,
    pub output_size_bytes: u64,
    pub under_target: bool,
    pub encoder_used: String,
    pub encoder_reason: String,
    pub warning_message: Option<String>,
    pub error_message: Option<String>,
    pub ffmpeg_stderr: Option<String>,
    pub aborted: bool,
}

impl FileCompressResult {
    fn aborted(encoder_used: &str) -> Self {
        Self::failed(encoder_used, "", 0, "Cancelled".to_string(), None, true)
    }

    fn failed(
        encoder_used: &str,
        encoder_reason: &str,
        output_size_bytes: u64,
        error_message: String,
        ffmpeg_stderr: Option<String>,
        aborted: bool,
    ) -> Self {
        Self {
            success: false,
            warning: false,
            output_path: None,
            output_size_bytes,
            under_target: false,
            encoder_used: encoder_used.to_string(),
            encoder_reason: encoder_reason.to_string(),
            warning_message: None,
            error_message: Some(error_message),
            ffmpeg_stderr,
            aborted,
        }
    }

    fn ok(
        encoder_used: &str,
        encoder_reason: String,
        output_path: PathBuf,
        output_size_bytes: u64,
    ) -> Self {
        Self {
            success: true,
            warning: false,
            output_path: Some(output_path),
            output_size_bytes,
            under_target: true,
            encoder_used: encoder_used.to_string(),
            encoder_reason,
            warning_message: None,
            error_message: None,
            ffmpeg_stderr: None,
            aborted: false,
        }
    }
}

pub enum OutcomeStatus {
    Completed,
    Skipped,
    Warning,
    Error,
    Cancelled,
}

pub struct CompressionOutcome {
    pub status: OutcomeStatus,
    pub plan: CompressionPlan,
    pub output_path: Option<String>,
    pub output_size_bytes: Option<u64>,
    pub saved_bytes: Option<i64>,
    pub saved_percent: Option<f64>,
    pub under_target: bool,
    pub attempt: Option<u8>,
    pub encoder_used: Option<String>,
    pub encoder_reason: Option<String>,
    pub compatibility_note: Option<String>,
    pub warning_message: Option<String>,
    pub error_message: Option<String>,
    pub ffmpeg_stderr: Option<String>,
}

/// Shared compression pipeline entry point used by both `CompressionQueue` and `under20mb-cli`.
pub async fn execute_compression(
    job_id: &str,
    input_path: &str,
    media: &MediaProbeInfo,
    target_bytes: u64,
    profile: CompressionProfile,
    advanced: &AdvancedOptions,
    capabilities: &HardwareCapabilities,
    cancel: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
) -> CompressionOutcome {
    let plan = compute_compression_plan(&PlanInput {
        capabilities,
        media,
        target_bytes,
        profile,
        advanced,
    });
    let plan_reason = Some(plan.encoder_selection.reason.clone());
    let plan_compat = plan.encoder_selection.compatibility_note.clone();

    if let Some(reason) = plan.skip_reason.clone() {
        return CompressionOutcome {
            status: OutcomeStatus::Skipped,
            plan,
            output_path: Some(input_path.to_string()),
            output_size_bytes: Some(media.size_bytes),
            saved_bytes: Some(0),
            saved_percent: Some(0.0),
            under_target: true,
            attempt: Some(0),
            encoder_used: None,
            encoder_reason: plan_reason,
            compatibility_note: plan_compat,
            warning_message: Some(reason),
            error_message: None,
            ffmpeg_stderr: None,
        };
    }

    if !matches!(media.category, FileCategory::Other | FileCategory::Archive)
        && (!capabilities.ffmpeg_available || !capabilities.ffprobe_available)
    {
        return CompressionOutcome {
            status: OutcomeStatus::Error,
            plan,
            output_path: None,
            output_size_bytes: None,
            saved_bytes: None,
            saved_percent: None,
            under_target: false,
            attempt: None,
            encoder_used: None,
            encoder_reason: plan_reason,
            compatibility_note: plan_compat,
            warning_message: None,
            error_message: Some(
                "FFmpeg / ffprobe not found. Install FFmpeg or use the packaged MSI installer."
                    .to_string(),
            ),
            ffmpeg_stderr: None,
        };
    }

    if media.category == FileCategory::Video {
        let res = compress_video(VideoCompressRequest {
            job_id,
            input_path,
            media,
            target_bytes,
            profile,
            advanced,
            capabilities,
            cancel,
            on_progress,
        })
        .await;
        let ok = res.success && res.under_target;
        let status = if res.aborted {
            OutcomeStatus::Cancelled
        } else if ok {
            OutcomeStatus::Completed
        } else {
            OutcomeStatus::Error
        };
        let (saved_bytes, saved_percent) = if ok {
            let (b, p) = compute_savings(media.size_bytes, res.output_size_bytes);
            (Some(b), Some(p))
        } else {
            (None, None)
        };
        return CompressionOutcome {
            status,
            plan: res.plan,
            output_path: ok
                .then(|| res.output_path.map(|p| p.to_string_lossy().to_string()))
                .flatten(),
            output_size_bytes: (res.output_size_bytes > 0).then_some(res.output_size_bytes),
            saved_bytes,
            saved_percent,
            under_target: ok,
            attempt: Some(res.attempt),
            encoder_used: Some(res.encoder_used.as_str().to_string()),
            encoder_reason: Some(res.encoder_reason),
            compatibility_note: res.compatibility_note,
            warning_message: res.warning_message,
            error_message: res.error_message,
            ffmpeg_stderr: res.ffmpeg_stderr,
        };
    }

    let res = match media.category {
        FileCategory::Image => {
            compress_image(
                job_id,
                input_path,
                media,
                target_bytes,
                profile,
                advanced,
                capabilities,
                cancel,
                on_progress,
            )
            .await
        }
        FileCategory::Audio => {
            compress_audio(
                job_id,
                input_path,
                media,
                target_bytes,
                profile,
                advanced,
                capabilities,
                cancel,
                on_progress,
            )
            .await
        }
        FileCategory::Archive | FileCategory::Other => {
            compress_general_file(job_id, input_path, target_bytes, advanced, cancel, on_progress)
                .await
        }
        FileCategory::Video => unreachable!(),
    };

    let ok = res.success && res.under_target;
    let status = if res.aborted {
        OutcomeStatus::Cancelled
    } else if ok {
        OutcomeStatus::Completed
    } else if res.warning {
        OutcomeStatus::Warning
    } else {
        OutcomeStatus::Error
    };
    let (saved_bytes, saved_percent) = if ok || res.warning {
        let (b, p) = compute_savings(media.size_bytes, res.output_size_bytes);
        (Some(b), Some(p))
    } else {
        (None, None)
    };
    CompressionOutcome {
        status,
        plan,
        output_path: ok
            .then(|| res.output_path.map(|p| p.to_string_lossy().to_string()))
            .flatten(),
        output_size_bytes: (res.output_size_bytes > 0).then_some(res.output_size_bytes),
        saved_bytes,
        saved_percent,
        under_target: ok,
        attempt: None,
        encoder_used: Some(res.encoder_used),
        encoder_reason: (!res.encoder_reason.is_empty())
            .then_some(res.encoder_reason)
            .or(plan_reason),
        compatibility_note: plan_compat,
        warning_message: res.warning_message,
        error_message: res.error_message,
        ffmpeg_stderr: res.ffmpeg_stderr,
    }
}

fn emit_indeterminate(
    on_progress: &Arc<dyn Fn(ProgressEvent) + Send + Sync>,
    job_id: &str,
    percent: f64,
    label: &str,
) {
    on_progress(ProgressEvent {
        job_id: job_id.to_string(),
        status: JobStatus::Compressing,
        percent,
        indeterminate: Some(true),
        pass: Some(1),
        total_passes: Some(1),
        attempt: Some(1),
        max_attempts: Some(1),
        speed: None,
        eta_sec: None,
        current_out_bytes: None,
        phase_label: Some(label.to_string()),
    });
}

const IMAGE_SCALES: &[f64] = &[1.0, 0.85, 0.70, 0.55, 0.40, 0.25];

pub enum ImageProbeOutcome<T> {
    Encoded { size_bytes: u64, artifact: T },
    Failed(String),
    Aborted,
}

pub struct ImageSearchResult<T> {
    pub winner: Option<(f64, u32, u64, T)>,
    pub best_size_bytes: u64,
    pub last_stderr: String,
    pub aborted: bool,
    pub attempts: usize,
}

enum ProbeStep {
    Fit,
    OverOrFailed,
    Aborted,
}

struct ImageSearchCtx<T, F, D> {
    target_bytes: u64,
    total_steps: usize,
    attempts: usize,
    best_size_bytes: u64,
    last_stderr: String,
    winner: Option<(f64, u32, u64, T)>,
    attempt_fn: F,
    discard_fn: D,
}

impl<T, F, Fut, D> ImageSearchCtx<T, F, D>
where
    F: FnMut(f64, u32, usize, usize) -> Fut,
    Fut: std::future::Future<Output = ImageProbeOutcome<T>>,
    D: FnMut(T),
{
    async fn probe(&mut self, scale: f64, q: u32) -> ProbeStep {
        self.attempts += 1;
        match (self.attempt_fn)(scale, q, self.attempts, self.total_steps).await {
            ImageProbeOutcome::Aborted => {
                if let Some((_, _, _, art)) = self.winner.take() {
                    (self.discard_fn)(art);
                }
                ProbeStep::Aborted
            }
            ImageProbeOutcome::Failed(err) => {
                self.last_stderr = err;
                ProbeStep::OverOrFailed
            }
            ImageProbeOutcome::Encoded {
                size_bytes,
                artifact,
            } => {
                if size_bytes > 0 && (self.best_size_bytes == 0 || size_bytes < self.best_size_bytes)
                {
                    self.best_size_bytes = size_bytes;
                }
                if size_bytes > 0 && size_bytes < self.target_bytes {
                    if let Some((_, _, _, old)) = self.winner.replace((scale, q, size_bytes, artifact))
                    {
                        (self.discard_fn)(old);
                    }
                    ProbeStep::Fit
                } else {
                    (self.discard_fn)(artifact);
                    ProbeStep::OverOrFailed
                }
            }
        }
    }

    fn finish(self, aborted: bool) -> ImageSearchResult<T> {
        ImageSearchResult {
            winner: if aborted { None } else { self.winner },
            best_size_bytes: self.best_size_bytes,
            last_stderr: self.last_stderr,
            aborted,
            attempts: self.attempts,
        }
    }
}

/// Searches `(scale, quality)` to find the highest scale first, then highest quality
/// that fits strictly under `target_bytes`.
/// - PNG: linear scan over `IMAGE_SCALES` at `q=90` (avoids non-monotonic downscale surprises).
/// - Lossy: fast-paths `(1.0, 92)` and `(1.0, 30)`, then continuous binary search over `q`
///   (and over `IMAGE_SCALES[1..]` at `q=30` only if `scale=1.0` cannot fit).
pub async fn search_image_params<T, F, Fut, D>(
    is_png: bool,
    target_bytes: u64,
    attempt_fn: F,
    discard_fn: D,
) -> ImageSearchResult<T>
where
    F: FnMut(f64, u32, usize, usize) -> Fut,
    Fut: std::future::Future<Output = ImageProbeOutcome<T>>,
    D: FnMut(T),
{
    let mut ctx = ImageSearchCtx {
        target_bytes,
        total_steps: if is_png { IMAGE_SCALES.len() } else { 9 },
        attempts: 0,
        best_size_bytes: 0,
        last_stderr: String::new(),
        winner: None,
        attempt_fn,
        discard_fn,
    };

    if is_png {
        for &scale in IMAGE_SCALES {
            match ctx.probe(scale, 90).await {
                ProbeStep::Aborted => return ctx.finish(true),
                ProbeStep::Fit => break,
                ProbeStep::OverOrFailed => {}
            }
        }
        return ctx.finish(false);
    }

    // 1. Fast path: try near-original (1.0, 92)
    match ctx.probe(1.0, 92).await {
        ProbeStep::Aborted => return ctx.finish(true),
        ProbeStep::Fit => return ctx.finish(false),
        ProbeStep::OverOrFailed => {}
    }

    // 2. Probe floor quality at full scale (1.0, 30)
    match ctx.probe(1.0, 30).await {
        ProbeStep::Aborted => return ctx.finish(true),
        ProbeStep::Fit => {
            // Binary search q in [31, 91] while gap > 2 (at most 5 probes -> total <= 7)
            let (mut best_q, mut fail_q) = (30u32, 92u32);
            while fail_q.saturating_sub(best_q) > 2 {
                let mid = (best_q + fail_q) / 2;
                if mid == best_q || mid == fail_q {
                    break;
                }
                match ctx.probe(1.0, mid).await {
                    ProbeStep::Aborted => return ctx.finish(true),
                    ProbeStep::Fit => best_q = mid,
                    ProbeStep::OverOrFailed => fail_q = mid,
                }
            }
            return ctx.finish(false);
        }
        ProbeStep::OverOrFailed => {}
    }

    // 3. Stage 1: binary search IMAGE_SCALES[1..] at q = 30 for largest fitting scale (max 3 probes)
    let (mut lo, mut hi) = (1usize, IMAGE_SCALES.len() - 1);
    let mut best_scale: Option<f64> = None;
    while lo <= hi {
        let mid = (lo + hi) / 2;
        let scale = IMAGE_SCALES[mid];
        match ctx.probe(scale, 30).await {
            ProbeStep::Aborted => return ctx.finish(true),
            ProbeStep::Fit => {
                best_scale = Some(scale);
                if mid == 1 {
                    break;
                }
                hi = mid - 1;
            }
            ProbeStep::OverOrFailed => lo = mid + 1,
        }
    }

    let Some(scale) = best_scale else {
        return ctx.finish(false);
    };

    // 4. Stage 2: binary search continuous q in [31, 85] for winning scale (max 4 probes -> total <= 9)
    let (mut q_lo, mut q_hi) = (31u32, 85u32);
    for _ in 0..4 {
        if q_lo > q_hi {
            break;
        }
        let mid = (q_lo + q_hi) / 2;
        match ctx.probe(scale, mid).await {
            ProbeStep::Aborted => return ctx.finish(true),
            ProbeStep::Fit => q_lo = mid + 1,
            ProbeStep::OverOrFailed => {
                if mid == 0 {
                    break;
                }
                q_hi = mid - 1;
            }
        }
    }

    ctx.finish(false)
}

async fn encode_image_attempt(
    input_path: &str,
    final_output: &Path,
    media: &MediaProbeInfo,
    chosen_format: ImageOutputFormat,
    has_alpha: bool,
    advanced: &AdvancedOptions,
    ffmpeg_path: &str,
    scale: f64,
    q: u32,
    cancel: watch::Receiver<bool>,
) -> ImageProbeOutcome<PathBuf> {
    let temp_path = build_temp_path(final_output, "img");
    let mut args = vec![
        "-y".to_string(),
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-i".to_string(),
        input_path.to_string(),
    ];

    if advanced.strip_metadata {
        args.extend(["-map_metadata".to_string(), "-1".to_string()]);
    }

    let mut vf_parts: Vec<String> = Vec::new();
    if let Some(max_h) = advanced.max_height {
        if media.height.unwrap_or(0) > max_h {
            vf_parts.push(format!("scale=-2:{max_h}:flags=lanczos"));
        }
    }
    if scale < 0.999 {
        let sw = ((media.width.unwrap_or(1024) as f64 * scale) / 2.0).floor() as u32 * 2;
        let sh = ((media.height.unwrap_or(1024) as f64 * scale) / 2.0).floor() as u32 * 2;
        vf_parts.push(format!("scale={}:{}:flags=lanczos", sw.max(2), sh.max(2)));
    }
    if chosen_format == ImageOutputFormat::Jpeg && has_alpha {
        vf_parts.push("format=yuvj420p".to_string());
    }
    if !vf_parts.is_empty() {
        args.extend(["-vf".to_string(), vf_parts.join(",")]);
    }

    match chosen_format {
        ImageOutputFormat::Jpeg => {
            let qv = (((100 - q.min(95)) as f64 / 70.0) * 22.0 + 2.0)
                .round()
                .clamp(2.0, 24.0) as u32;
            args.extend([
                "-c:v".to_string(),
                "mjpeg".to_string(),
                "-q:v".to_string(),
                qv.to_string(),
                "-huffman".to_string(),
                "optimal".to_string(),
            ]);
        }
        ImageOutputFormat::Png => {
            args.extend([
                "-c:v".to_string(),
                "png".to_string(),
                "-compression_level".to_string(),
                "9".to_string(),
            ]);
        }
        ImageOutputFormat::Jxl => {
            let dist = ((100 - q.min(95)) as f64 / 15.0).max(0.5);
            args.extend([
                "-c:v".to_string(),
                "libjxl".to_string(),
                "-distance".to_string(),
                format!("{dist:.2}"),
            ]);
        }
        ImageOutputFormat::Auto | ImageOutputFormat::Webp => {
            args.extend([
                "-c:v".to_string(),
                "libwebp".to_string(),
                "-quality".to_string(),
                q.to_string(),
                "-compression_level".to_string(),
                "6".to_string(),
                "-pix_fmt".to_string(),
                if has_alpha { "yuva420p" } else { "yuv420p" }.to_string(),
            ]);
        }
    }

    args.push(temp_path.to_string_lossy().to_string());
    let res = run_process(ffmpeg_path, &args, Some(60_000), Some(cancel), None).await;

    if res.aborted {
        safe_remove_file(&temp_path);
        return ImageProbeOutcome::Aborted;
    }

    if res.code != 0 {
        safe_remove_file(&temp_path);
        return ImageProbeOutcome::Failed(last_stderr_lines(&res.stderr, 8));
    }

    let size_bytes = std::fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
    ImageProbeOutcome::Encoded {
        size_bytes,
        artifact: temp_path,
    }
}

pub async fn compress_image(
    job_id: &str,
    input_path: &str,
    media: &MediaProbeInfo,
    target_bytes: u64,
    profile: CompressionProfile,
    advanced: &AdvancedOptions,
    capabilities: &HardwareCapabilities,
    cancel: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
) -> FileCompressResult {
    // Animated GIF / WebP -> Discord-safe MP4 video
    if media.is_animated == Some(true) {
        let mut anim_media = media.clone();
        anim_media.category = FileCategory::Video;
        let vid_res = compress_video(VideoCompressRequest {
            job_id,
            input_path,
            media: &anim_media,
            target_bytes,
            profile,
            advanced,
            capabilities,
            cancel,
            on_progress,
        })
        .await;
        return FileCompressResult {
            success: vid_res.success,
            warning: vid_res.warning_message.is_some() && !vid_res.success,
            output_path: vid_res.output_path,
            output_size_bytes: vid_res.output_size_bytes,
            under_target: vid_res.under_target,
            encoder_used: vid_res.encoder_used.as_str().to_string(),
            encoder_reason: "Animated image converted to Discord-safe MP4 video.".to_string(),
            warning_message: vid_res.warning_message,
            error_message: vid_res.error_message,
            ffmpeg_stderr: vid_res.ffmpeg_stderr,
            aborted: vid_res.aborted,
        };
    }

    let chosen_format = match advanced.image_format {
        ImageOutputFormat::Auto => ImageOutputFormat::Webp,
        other => other,
    };
    let (ext, encoder_name) = match chosen_format {
        ImageOutputFormat::Jpeg => ("jpg", "mjpeg"),
        ImageOutputFormat::Png => ("png", "png"),
        ImageOutputFormat::Jxl => ("jxl", "libjxl"),
        ImageOutputFormat::Auto | ImageOutputFormat::Webp => ("webp", "libwebp"),
    };

    let final_output = build_output_path(
        Path::new(input_path),
        advanced.output_dir.as_deref(),
        &advanced.output_suffix,
        ext,
    );
    let has_alpha = media.has_alpha.unwrap_or(false);
    let is_png = chosen_format == ImageOutputFormat::Png;

    let search = search_image_params(
        is_png,
        target_bytes,
        |scale, q, step, total_steps| {
            let pct = ((step as f64 / total_steps.max(1) as f64) * 90.0).min(95.0);
            emit_indeterminate(
                &on_progress,
                job_id,
                pct,
                &format!("Image {encoder_name} q={q} {}%", (scale * 100.0).round() as u32),
            );
            encode_image_attempt(
                input_path,
                &final_output,
                media,
                chosen_format,
                has_alpha,
                advanced,
                &capabilities.ffmpeg_path,
                scale,
                q,
                cancel.clone(),
            )
        },
        |temp_path| safe_remove_file(&temp_path),
    )
    .await;

    if search.aborted {
        return FileCompressResult::aborted(encoder_name);
    }

    if let Some((scale, q, size, temp_path)) = search.winner {
        if let Err(err) = atomic_replace(&temp_path, &final_output) {
            safe_remove_file(&temp_path);
            return FileCompressResult::failed(
                encoder_name,
                "",
                size,
                format!("Failed to write image: {err}"),
                None,
                false,
            );
        }
        let alpha_note = if has_alpha && chosen_format == ImageOutputFormat::Webp {
            ", alpha preserved"
        } else {
            ""
        };
        let reason = format!(
            "{encoder_name} (q={q}, {}% scale{alpha_note}) fit cleanly under target.",
            (scale * 100.0).round() as u32
        );
        return FileCompressResult::ok(encoder_name, reason, final_output, size);
    }

    let err_msg = if !search.last_stderr.is_empty() {
        format!(
            "Image compression failed: {}",
            search.last_stderr.lines().last().unwrap_or("error")
        )
    } else {
        format!(
            "Could not fit image under {:.1} MB even after quality and resolution scaling.",
            target_bytes as f64 / 1_000_000.0
        )
    };
    FileCompressResult::failed(
        encoder_name,
        "Adaptive image quality & dimension scaling.",
        search.best_size_bytes,
        err_msg,
        (!search.last_stderr.is_empty()).then_some(search.last_stderr),
        false,
    )
}

pub async fn compress_audio(
    job_id: &str,
    input_path: &str,
    media: &MediaProbeInfo,
    target_bytes: u64,
    profile: CompressionProfile,
    advanced: &AdvancedOptions,
    capabilities: &HardwareCapabilities,
    cancel: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
) -> FileCompressResult {
    let duration_sec = media.duration_sec.unwrap_or(60.0).max(0.5);
    let is_opus = profile == CompressionProfile::Quality;
    let (codec, ext, cap_kbps) = if is_opus {
        ("libopus", "ogg", 192u64)
    } else {
        ("aac", "m4a", 256u64)
    };

    let mut kbps = compute_audio_file_kbps(duration_sec, target_bytes).min(cap_kbps);
    if let Some(src_br) = media.audio_bitrate_kbps {
        if src_br >= 24 {
            kbps = kbps.min(src_br);
        }
    }
    if let Some(user_cap) = advanced.max_audio_kbps {
        if user_cap >= 16 {
            kbps = kbps.min(user_cap as u64);
        }
    }

    let final_output = build_output_path(
        Path::new(input_path),
        advanced.output_dir.as_deref(),
        &advanced.output_suffix,
        ext,
    );
    let mut last_stderr = String::new();
    let mut last_size = 0u64;

    for attempt in 1..=2u8 {
        let channels = if kbps <= 40 {
            1
        } else {
            media.audio_channels.unwrap_or(2).min(2).max(1)
        };
        emit_indeterminate(
            &on_progress,
            job_id,
            if attempt == 1 { 35.0 } else { 70.0 },
            &format!("Audio {codec} {kbps} kbps (attempt {attempt}/2)"),
        );

        let temp_path = build_temp_path(&final_output, "aud");
        let mut args = vec![
            "-y".to_string(),
            "-hide_banner".to_string(),
            "-loglevel".to_string(),
            "error".to_string(),
            "-i".to_string(),
            input_path.to_string(),
            "-vn".to_string(),
        ];
        if advanced.strip_metadata {
            args.extend(["-map_metadata".to_string(), "-1".to_string()]);
        }
        args.extend([
            "-c:a".to_string(),
            codec.to_string(),
            "-b:a".to_string(),
            format!("{kbps}k"),
            "-ac".to_string(),
            channels.to_string(),
        ]);
        let keep_sample_rate =
            !is_opus && matches!(media.audio_sample_rate, Some(44100) | Some(48000));
        if !keep_sample_rate {
            args.extend(["-ar".to_string(), "48000".to_string()]);
        }
        if is_opus {
            args.extend([
                "-compression_level".to_string(),
                "10".to_string(),
                "-application".to_string(),
                if kbps < 32 { "voip" } else { "audio" }.to_string(),
            ]);
        } else {
            args.extend(["-movflags".to_string(), "+faststart".to_string()]);
        }
        args.push(temp_path.to_string_lossy().to_string());

        let res = run_process(
            &capabilities.ffmpeg_path,
            &args,
            None,
            Some(cancel.clone()),
            None,
        )
        .await;

        if res.aborted {
            safe_remove_file(&temp_path);
            return FileCompressResult::aborted(codec);
        }

        if res.code != 0 {
            safe_remove_file(&temp_path);
            last_stderr = last_stderr_lines(&res.stderr, 8);
            break;
        }

        let size = std::fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
        last_size = size;
        if size > 0 && size < target_bytes {
            if let Err(err) = atomic_replace(&temp_path, &final_output) {
                safe_remove_file(&temp_path);
                return FileCompressResult::failed(
                    codec,
                    "",
                    size,
                    format!("Failed to write audio: {err}"),
                    None,
                    false,
                );
            }
            let reason = format!(
                "{codec} at {kbps} kbps ({}) fit cleanly under target.",
                if channels == 1 { "mono" } else { "stereo" }
            );
            return FileCompressResult::ok(codec, reason, final_output, size);
        }
        safe_remove_file(&temp_path);
        kbps = ((kbps as f64) * 0.90).floor().max(16.0) as u64;
    }

    let err_msg = if !last_stderr.is_empty() {
        format!(
            "Audio compression failed: {}",
            last_stderr.lines().last().unwrap_or("error")
        )
    } else {
        format!(
            "Could not fit audio under {:.1} MB (got {:.2} MB).",
            target_bytes as f64 / 1_000_000.0,
            last_size as f64 / 1_000_000.0
        )
    };
    FileCompressResult::failed(
        codec,
        "Exact bitrate audio compression.",
        last_size,
        err_msg,
        (!last_stderr.is_empty()).then_some(last_stderr),
        false,
    )
}

pub async fn compress_general_file(
    job_id: &str,
    input_path: &str,
    target_bytes: u64,
    advanced: &AdvancedOptions,
    cancel: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
) -> FileCompressResult {
    let input = PathBuf::from(input_path);
    let final_output = build_output_path(
        &input,
        advanced.output_dir.as_deref(),
        &advanced.output_suffix,
        "zip",
    );
    let temp_path = build_temp_path(&final_output, "zip");
    let orig_size = std::fs::metadata(&input).map(|m| m.len()).unwrap_or(0);
    let file_name = input
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();

    emit_indeterminate(&on_progress, job_id, 15.0, "Archiving (DEFLATE-9)");

    let temp_clone = temp_path.clone();
    let input_clone = input.clone();
    let job_id_owned = job_id.to_string();
    let on_prog_clone = Arc::clone(&on_progress);

    let zip_res = tokio::task::spawn_blocking(move || -> Result<u64, String> {
        let mut src = std::fs::File::open(&input_clone).map_err(|e| e.to_string())?;
        let dst = std::fs::File::create(&temp_clone).map_err(|e| e.to_string())?;
        let mut writer = zip::ZipWriter::new(dst);
        let opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(9));
        writer.start_file(&file_name, opts).map_err(|e| e.to_string())?;

        let mut buf = vec![0u8; 256 * 1024];
        let mut read_total = 0u64;
        loop {
            if *cancel.borrow() {
                return Err("__ABORTED__".to_string());
            }
            let n = src.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            read_total += n as u64;
            if orig_size > 0 {
                let pct = ((read_total as f64 / orig_size as f64) * 95.0).clamp(1.0, 95.0);
                on_prog_clone(ProgressEvent {
                    job_id: job_id_owned.clone(),
                    status: JobStatus::Compressing,
                    percent: (pct * 10.0).round() / 10.0,
                    indeterminate: Some(false),
                    pass: Some(1),
                    total_passes: Some(1),
                    attempt: Some(1),
                    max_attempts: Some(1),
                    speed: None,
                    eta_sec: None,
                    current_out_bytes: None,
                    phase_label: Some("Archiving (DEFLATE-9)".to_string()),
                });
            }
        }
        let mut finished = writer.finish().map_err(|e| e.to_string())?;
        finished.flush().map_err(|e| e.to_string())?;
        let size = std::fs::metadata(&temp_clone).map(|m| m.len()).unwrap_or(0);
        Ok(size)
    })
    .await;

    const ENC: &str = "zip-deflate9";
    match zip_res {
        Ok(Ok(size)) if size > 0 && size < target_bytes => {
            if let Err(err) = atomic_replace(&temp_path, &final_output) {
                safe_remove_file(&temp_path);
                return FileCompressResult::failed(
                    ENC,
                    "Native Rust DEFLATE-9 ZIP archive.",
                    size,
                    format!("Failed to write archive: {err}"),
                    None,
                    false,
                );
            }
            FileCompressResult::ok(
                ENC,
                "Native Rust ZIP (DEFLATE level 9) fit cleanly under target.".to_string(),
                final_output,
                size,
            )
        }
        Ok(Ok(size)) => {
            // Honest warning: never leave a broken or useless oversized archive
            safe_remove_file(&temp_path);
            let saved_pct = if orig_size > 0 {
                ((orig_size as i64 - size as i64) as f64 / orig_size as f64) * 100.0
            } else {
                0.0
            };
            FileCompressResult {
                success: false,
                warning: true,
                output_path: None,
                output_size_bytes: size,
                under_target: false,
                encoder_used: ENC.to_string(),
                encoder_reason: "Native Rust ZIP (DEFLATE level 9).".to_string(),
                warning_message: Some(format!(
                    "Incompressible data: best ZIP is {:.2} MB ({:.1}% saved), still over {:.1} MB target. Try splitting the file or raising the limit.",
                    size as f64 / 1_000_000.0,
                    saved_pct,
                    target_bytes as f64 / 1_000_000.0
                )),
                error_message: None,
                ffmpeg_stderr: None,
                aborted: false,
            }
        }
        Ok(Err(e)) if e == "__ABORTED__" => {
            safe_remove_file(&temp_path);
            FileCompressResult::aborted(ENC)
        }
        Ok(Err(e)) => {
            safe_remove_file(&temp_path);
            FileCompressResult::failed(ENC, "", 0, format!("ZIP compression failed: {e}"), None, false)
        }
        Err(join_err) => {
            safe_remove_file(&temp_path);
            FileCompressResult::failed(ENC, "", 0, format!("ZIP task error: {join_err}"), None, false)
        }
    }
}
