use crate::compression_planner::{
    compute_compression_plan, compute_retry_video_kbps, even_dim, pick_resolution_and_fps,
    PlanInput,
};
use crate::types::{
    AdvancedOptions, AudioEncoderId, CompressionPlan, CompressionProfile, EncoderId,
    HardwareCapabilities, HwVendor, JobStatus, MediaProbeInfo, ProgressEvent,
};
use crate::utils::{
    atomic_replace, build_output_path, build_temp_path, cleanup_pass_logs, extend_strs,
    last_stderr_lines, null_sink, run_process, safe_remove_file, to_forward_slashes,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;

pub const MAX_VIDEO_ATTEMPTS: u8 = 4;

pub struct VideoCompressRequest<'a> {
    pub job_id: &'a str,
    pub input_path: &'a str,
    pub media: &'a MediaProbeInfo,
    pub target_bytes: u64,
    pub profile: CompressionProfile,
    pub advanced: &'a AdvancedOptions,
    pub capabilities: &'a HardwareCapabilities,
    pub cancel: watch::Receiver<bool>,
    pub on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
}

#[derive(Debug, Clone)]
pub struct VideoCompressResult {
    pub success: bool,
    pub output_path: Option<PathBuf>,
    pub output_size_bytes: u64,
    pub under_target: bool,
    pub attempt: u8,
    pub plan: CompressionPlan,
    pub encoder_used: EncoderId,
    pub encoder_reason: String,
    pub compatibility_note: Option<String>,
    pub warning_message: Option<String>,
    pub error_message: Option<String>,
    pub ffmpeg_stderr: Option<String>,
    pub aborted: bool,
}

impl VideoCompressResult {
    fn aborted(plan: CompressionPlan, attempt: u8) -> Self {
        Self::failed(plan, attempt, 0, "Cancelled".to_string(), None, true)
    }

    fn failed(
        plan: CompressionPlan,
        attempt: u8,
        output_size_bytes: u64,
        error_message: String,
        ffmpeg_stderr: Option<String>,
        aborted: bool,
    ) -> Self {
        let encoder_used = plan.encoder_selection.video_encoder;
        let encoder_reason = plan.encoder_selection.reason.clone();
        let compatibility_note = plan.encoder_selection.compatibility_note.clone();
        Self {
            success: false,
            output_path: None,
            output_size_bytes,
            under_target: false,
            attempt,
            plan,
            encoder_used,
            encoder_reason,
            compatibility_note,
            warning_message: None,
            error_message: Some(error_message),
            ffmpeg_stderr,
            aborted,
        }
    }

    fn ok(
        plan: CompressionPlan,
        attempt: u8,
        output_path: PathBuf,
        output_size_bytes: u64,
        warning_message: Option<String>,
    ) -> Self {
        let encoder_used = plan.encoder_selection.video_encoder;
        let encoder_reason = plan.encoder_selection.reason.clone();
        let compatibility_note = plan.encoder_selection.compatibility_note.clone();
        Self {
            success: true,
            output_path: Some(output_path),
            output_size_bytes,
            under_target: true,
            attempt,
            plan,
            encoder_used,
            encoder_reason,
            compatibility_note,
            warning_message,
            error_message: None,
            ffmpeg_stderr: None,
            aborted: false,
        }
    }
}

#[derive(Default)]
struct ProgressParseState {
    out_time_us: f64,
    speed: Option<f64>,
    total_size: Option<u64>,
}

fn parse_progress_line(line: &str, state: &mut ProgressParseState) -> bool {
    let Some((key, raw_val)) = line.split_once('=') else {
        return false;
    };
    let val = raw_val.trim();
    match key.trim() {
        "out_time_us" | "out_time_ms" => {
            if let Ok(us) = val.parse::<f64>() {
                if us >= 0.0 {
                    state.out_time_us = us;
                }
            }
            false
        }
        "speed" => {
            let clean = val.trim_end_matches('x');
            if let Ok(sp) = clean.parse::<f64>() {
                if sp > 0.0 && sp.is_finite() {
                    state.speed = Some(sp);
                }
            }
            false
        }
        "total_size" => {
            if let Ok(sz) = val.parse::<u64>() {
                state.total_size = Some(sz);
            }
            false
        }
        "progress" => true,
        _ => false,
    }
}

fn make_progress_callback(
    job_id: String,
    duration_sec: f64,
    pass: u8,
    total_passes: u8,
    attempt: u8,
    status: JobStatus,
    on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync>,
) -> Box<dyn FnMut(&str) + Send> {
    let mut state = ProgressParseState::default();
    Box::new(move |line: &str| {
        if !parse_progress_line(line, &mut state) {
            return;
        }
        let elapsed_sec = (state.out_time_us / 1_000_000.0).max(0.0);
        let pass_frac = (elapsed_sec / duration_sec.max(0.1)).clamp(0.0, 1.0);
        let overall = if total_passes == 2 {
            if pass == 1 {
                pass_frac * 42.0
            } else {
                42.0 + pass_frac * 58.0
            }
        } else {
            pass_frac * 100.0
        };
        let eta_sec = state.speed.and_then(|sp| {
            if sp <= 0.01 {
                return None;
            }
            let remaining_this = (duration_sec - elapsed_sec).max(0.0) / sp;
            let extra_pass = if total_passes == 2 && pass == 1 {
                duration_sec / sp
            } else {
                0.0
            };
            Some((remaining_this + extra_pass).max(0.0))
        });

        let phase_label = if status == JobStatus::Retrying {
            if total_passes == 2 {
                format!("Retry {} · Pass {pass}/{total_passes}", attempt - 1)
            } else {
                format!("Retry {}", attempt - 1)
            }
        } else if total_passes == 2 {
            format!("Pass {pass}/{total_passes}")
        } else {
            "Compressing".to_string()
        };

        on_progress(ProgressEvent {
            job_id: job_id.clone(),
            status,
            percent: (overall * 10.0).round() / 10.0,
            indeterminate: Some(false),
            pass: Some(pass),
            total_passes: Some(total_passes),
            attempt: Some(attempt),
            max_attempts: Some(MAX_VIDEO_ATTEMPTS),
            speed: state.speed.map(|s| (s * 100.0).round() / 100.0),
            eta_sec: eta_sec.map(|e| (e * 10.0).round() / 10.0),
            current_out_bytes: state.total_size,
            phase_label: Some(phase_label),
        });
    })
}

fn is_10bit_encoder(enc: EncoderId, is_hdr: bool) -> bool {
    match enc {
        EncoderId::Libx265 | EncoderId::Libsvtav1 | EncoderId::Av1Nvenc | EncoderId::Av1Amf => true,
        EncoderId::HevcNvenc => is_hdr,
        _ => false,
    }
}

fn needs_hdr_tonemap(plan: &CompressionPlan, media: &MediaProbeInfo) -> bool {
    media.is_hdr == Some(true) && !is_10bit_encoder(plan.encoder_selection.video_encoder, true)
}

fn build_video_filter(
    plan: &CompressionPlan,
    is_vaapi: bool,
    media: &MediaProbeInfo,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(ref scale) = plan.scale_filter {
        parts.push(scale.clone());
    }
    if needs_hdr_tonemap(plan, media) {
        parts.push(
            "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
                .to_string(),
        );
    }
    if is_vaapi {
        parts.push("format=nv12".to_string());
        parts.push("hwupload".to_string());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

fn push_color_args(args: &mut Vec<String>, plan: &CompressionPlan, media: &MediaProbeInfo) {
    if needs_hdr_tonemap(plan, media) {
        args.extend([
            "-color_primaries".to_string(),
            "bt709".to_string(),
            "-color_trc".to_string(),
            "bt709".to_string(),
            "-colorspace".to_string(),
            "bt709".to_string(),
            "-color_range".to_string(),
            "tv".to_string(),
        ]);
        return;
    }

    let is_valid = |s: &str| {
        !s.is_empty()
            && !s.eq_ignore_ascii_case("unknown")
            && !s.eq_ignore_ascii_case("reserved")
    };
    if let Some(ref p) = media.color_primaries {
        if is_valid(p) {
            args.extend(["-color_primaries".to_string(), p.clone()]);
        }
    }
    if let Some(ref trc) = media.color_transfer {
        if is_valid(trc) {
            args.extend(["-color_trc".to_string(), trc.clone()]);
        }
    }
    if let Some(ref cs) = media.color_space {
        if is_valid(cs) {
            args.extend(["-colorspace".to_string(), cs.clone()]);
        }
    }
    if let Some(ref r) = media.color_range {
        if r == "tv" || r == "pc" {
            args.extend(["-color_range".to_string(), r.clone()]);
        }
    }
}

fn push_audio_args(args: &mut Vec<String>, plan: &CompressionPlan) {
    if plan.audio_kbps == 0 || plan.encoder_selection.audio_encoder == AudioEncoderId::None {
        args.push("-an".to_string());
        return;
    }
    if plan.audio_copy == Some(true) {
        args.extend(["-c:a".to_string(), "copy".to_string()]);
        return;
    }
    args.extend([
        "-c:a".to_string(),
        plan.encoder_selection.audio_encoder.as_str().to_string(),
        "-b:a".to_string(),
        format!("{}k", plan.audio_kbps),
        "-ac".to_string(),
        plan.audio_channels.max(1).to_string(),
        "-ar".to_string(),
        "48000".to_string(),
    ]);
}

fn append_output_args(
    args: &mut Vec<String>,
    plan: &CompressionPlan,
    media: &MediaProbeInfo,
    temp_path: &Path,
) {
    push_color_args(args, plan, media);
    push_audio_args(args, plan);
    if plan.encoder_selection.container == "mp4" {
        extend_strs(args, &["-movflags", "+faststart"]);
    }
    args.push(temp_path.to_string_lossy().to_string());
}

fn fallback_to_cpu_x264(plan: &mut CompressionPlan, media: &MediaProbeInfo, reason: &str) {
    let has_audio = media.has_audio.unwrap_or(false);
    plan.encoder_selection.video_encoder = EncoderId::Libx264;
    plan.encoder_selection.audio_encoder = if has_audio {
        AudioEncoderId::Aac
    } else {
        AudioEncoderId::None
    };
    if !media
        .audio_codec
        .as_deref()
        .map(|c| c.eq_ignore_ascii_case("aac"))
        .unwrap_or(false)
    {
        plan.audio_copy = None;
    }
    plan.encoder_selection.container = "mp4".to_string();
    plan.encoder_selection.backend = "cpu".to_string();
    plan.encoder_selection.passes = 2;
    plan.encoder_selection.preset = Some("faster".to_string());
    plan.encoder_selection.fallback_used = true;
    plan.encoder_selection.hw_vendor = None;
    plan.encoder_selection.reason = reason.to_string();
}

/// Constructs FFmpeg encoder arguments strictly honoring every verified quirk:
/// - AMF: named strings ONLY (`-usage transcoding -quality quality -rc vbr_peak|cbr`), NEVER `hqcbr`/`high_quality`
/// - libsvtav1: standard FFmpeg `-pass 1/-pass 2 -passlogfile` with `-svtav1-params rc=1:fast-decode=1`
/// - libx265: forward-slash `stats=` path and `-tag:v hvc1`
/// - Windows null sink `NUL` on pass 1
pub fn build_encoder_args(
    plan: &CompressionPlan,
    pass: Option<u8>,
    pass_log_prefix: &Path,
    use_cbr_for_gpu: bool,
) -> Vec<String> {
    let enc = plan.encoder_selection.video_encoder;
    let vkbps = plan.video_kbps;
    let vkbps_s = format!("{vkbps}k");
    let mut args = Vec::new();
    let log_str = to_forward_slashes(&pass_log_prefix.to_string_lossy());
    let gop = (plan.fps.max(1) * 5).clamp(120, 300).to_string();
    let preset_or = |default: &str| {
        plan.encoder_selection
            .preset
            .clone()
            .unwrap_or_else(|| default.to_string())
    };
    let push_pass = |a: &mut Vec<String>| {
        if let Some(p) = pass {
            let p_s = p.to_string();
            extend_strs(a, &["-pass", &p_s, "-passlogfile", &log_str]);
        }
    };
    let maxrate_k = |factor: f64| {
        let rate = if use_cbr_for_gpu {
            vkbps
        } else {
            (vkbps as f64 * factor).round() as u64
        };
        format!("{rate}k")
    };
    let bufsize_k = || {
        let buf = if use_cbr_for_gpu {
            vkbps
        } else {
            vkbps.saturating_mul(2)
        };
        format!("{buf}k")
    };

    match enc {
        EncoderId::Libx264 => {
            let level = if plan.height >= 1080 && plan.fps > 30 {
                "4.2"
            } else {
                "4.1"
            };
            let preset = preset_or("medium");
            extend_strs(
                &mut args,
                &[
                    "-c:v", "libx264", "-preset", &preset, "-profile:v", "high", "-level:v", level,
                    "-b:v", &vkbps_s, "-qmin", "16", "-g", &gop, "-pix_fmt", "yuv420p",
                ],
            );
            push_pass(&mut args);
        }
        EncoderId::Libx265 => {
            let stats_path = format!("{log_str}.log");
            let x265_params = match pass {
                Some(p) => format!(
                    "log-level=error:aq-mode=3:no-sao=1:qpmin=16:pass={p}:stats={stats_path}"
                ),
                None => "log-level=error:aq-mode=3:no-sao=1:qpmin=16".to_string(),
            };
            let preset = preset_or("medium");
            extend_strs(
                &mut args,
                &[
                    "-c:v", "libx265", "-preset", &preset, "-tag:v", "hvc1", "-b:v", &vkbps_s,
                    "-g", &gop, "-x265-params", &x265_params, "-pix_fmt", "yuv420p10le",
                ],
            );
        }
        EncoderId::Libsvtav1 => {
            let preset = preset_or("6");
            extend_strs(
                &mut args,
                &[
                    "-c:v", "libsvtav1", "-preset", &preset, "-b:v", &vkbps_s, "-g", &gop,
                    "-svtav1-params", "rc=1:tune=0:enable-overlays=1:scd=1", "-pix_fmt",
                    "yuv420p10le",
                ],
            );
            push_pass(&mut args);
        }
        EncoderId::LibvpxVp9 => {
            extend_strs(
                &mut args,
                &[
                    "-c:v", "libvpx-vp9", "-b:v", &vkbps_s, "-g", &gop, "-cpu-used", "2",
                    "-row-mt", "1", "-pix_fmt", "yuv420p",
                ],
            );
            push_pass(&mut args);
        }
        EncoderId::H264Amf | EncoderId::HevcAmf | EncoderId::Av1Amf => {
            let rc = if use_cbr_for_gpu { "cbr" } else { "vbr_peak" };
            let maxrate = maxrate_k(1.2);
            let bufsize = bufsize_k();
            let pix_fmt = if enc == EncoderId::Av1Amf { "p010le" } else { "yuv420p" };
            extend_strs(
                &mut args,
                &[
                    "-c:v", enc.as_str(), "-usage", "transcoding", "-quality", "quality", "-rc",
                    rc, "-preanalysis", "1", "-b:v", &vkbps_s, "-maxrate", &maxrate, "-bufsize",
                    &bufsize, "-pix_fmt", pix_fmt,
                ],
            );
            if enc == EncoderId::HevcAmf {
                extend_strs(&mut args, &["-tag:v", "hvc1"]);
            }
        }
        EncoderId::H264Nvenc | EncoderId::HevcNvenc | EncoderId::Av1Nvenc => {
            let preset = preset_or("p7");
            let rc = if use_cbr_for_gpu { "cbr" } else { "vbr" };
            let maxrate = maxrate_k(1.25);
            let bufsize = bufsize_k();
            let pix_fmt = if enc == EncoderId::Av1Nvenc { "p010le" } else { "yuv420p" };
            extend_strs(
                &mut args,
                &[
                    "-c:v", enc.as_str(), "-preset", &preset, "-rc", rc, "-multipass", "fullres",
                    "-rc-lookahead", "32", "-b:v", &vkbps_s, "-maxrate", &maxrate, "-bufsize",
                    &bufsize, "-spatial-aq", "1", "-temporal-aq", "1", "-aq-strength", "8",
                    "-pix_fmt", pix_fmt,
                ],
            );
            if enc == EncoderId::HevcNvenc {
                extend_strs(&mut args, &["-tag:v", "hvc1"]);
            }
        }
        EncoderId::H264Qsv | EncoderId::HevcQsv | EncoderId::Av1Qsv => {
            let maxrate = maxrate_k(1.25);
            let bufsize = format!("{}k", vkbps.saturating_mul(2));
            extend_strs(
                &mut args,
                &[
                    "-c:v", enc.as_str(), "-preset", "slow", "-b:v", &vkbps_s, "-maxrate",
                    &maxrate, "-bufsize", &bufsize, "-pix_fmt", "nv12",
                ],
            );
            if enc == EncoderId::HevcQsv {
                extend_strs(&mut args, &["-tag:v", "hvc1"]);
            }
        }
        EncoderId::H264Videotoolbox | EncoderId::HevcVideotoolbox => {
            let maxrate = format!("{}k", (vkbps as f64 * 1.25).round() as u64);
            extend_strs(
                &mut args,
                &[
                    "-c:v", enc.as_str(), "-b:v", &vkbps_s, "-maxrate", &maxrate, "-allow_sw", "0",
                    "-realtime", "0", "-pix_fmt", "yuv420p",
                ],
            );
            if enc == EncoderId::H264Videotoolbox {
                extend_strs(&mut args, &["-profile:v", "high"]);
            } else {
                extend_strs(&mut args, &["-tag:v", "hvc1"]);
            }
        }
        EncoderId::H264Vaapi | EncoderId::HevcVaapi | EncoderId::Av1Vaapi => {
            let rc_mode = if use_cbr_for_gpu { "CBR" } else { "VBR" };
            let maxrate = maxrate_k(1.25);
            let bufsize = format!("{}k", vkbps.saturating_mul(2));
            extend_strs(
                &mut args,
                &[
                    "-c:v", enc.as_str(), "-rc_mode", rc_mode, "-b:v", &vkbps_s, "-maxrate",
                    &maxrate, "-bufsize", &bufsize,
                ],
            );
            if enc == EncoderId::HevcVaapi {
                extend_strs(&mut args, &["-tag:v", "hvc1"]);
            }
        }
    }

    args
}

pub async fn compress_video(req: VideoCompressRequest<'_>) -> VideoCompressResult {
    let mut plan = compute_compression_plan(&PlanInput {
        capabilities: req.capabilities,
        media: req.media,
        target_bytes: req.target_bytes,
        profile: req.profile,
        advanced: req.advanced,
    });

    let duration_sec = req.media.duration_sec.unwrap_or(10.0).max(0.1);
    let container_ext = plan.encoder_selection.container.clone();
    let final_output = build_output_path(
        Path::new(req.input_path),
        req.advanced.output_dir.as_deref(),
        &req.advanced.output_suffix,
        &container_ext,
    );

    let mut last_stderr = String::new();
    let mut last_size = 0u64;
    let mut last_temp: Option<PathBuf> = None;
    let mut final_output_path = final_output;
    let mut warning_message: Option<String> = None;
    let mut attempt: u8 = 0;

    while attempt < MAX_VIDEO_ATTEMPTS {
        attempt += 1;
        let is_retry = attempt > 1;
        let status = if is_retry {
            JobStatus::Retrying
        } else {
            JobStatus::Compressing
        };
        let is_hw = plan.encoder_selection.backend == "hardware";
        let use_cbr = is_hw && attempt >= 2;
        let total_passes = plan.encoder_selection.passes;

        // On stubborn final GPU retry (or short clip overshoot), fall back to accurate 2-pass libx264
        if attempt >= 3 && is_hw {
            let prev_container = plan.encoder_selection.container.clone();
            fallback_to_cpu_x264(
                &mut plan,
                req.media,
                "GPU rate control overshot target — fell back to libx264 2-pass for exact size fit.",
            );
            if prev_container != "mp4" {
                final_output_path = build_output_path(
                    Path::new(req.input_path),
                    req.advanced.output_dir.as_deref(),
                    &req.advanced.output_suffix,
                    "mp4",
                );
            }
        }

        let temp_path = build_temp_path(&final_output_path, "vid");
        let pass_log_prefix = temp_path.with_extension("pass");
        let is_vaapi = plan.encoder_selection.video_encoder.vendor() == HwVendor::Vaapi;
        let vf = build_video_filter(&plan, is_vaapi, req.media);
        let active_total_passes = plan.encoder_selection.passes;

        let mut common_in = vec![
            "-y".to_string(),
            "-hide_banner".to_string(),
            "-loglevel".to_string(),
            "error".to_string(),
            "-nostats".to_string(),
            "-progress".to_string(),
            "pipe:1".to_string(),
        ];
        if is_vaapi {
            if let Some(ref node) = req.capabilities.vaapi_render_node {
                common_in.extend(["-vaapi_device".to_string(), node.clone()]);
            }
        }
        common_in.extend(["-i".to_string(), req.input_path.to_string()]);
        if req.advanced.strip_metadata {
            common_in.extend(["-map_metadata".to_string(), "-1".to_string()]);
        }
        if let Some(ref filter) = vf {
            common_in.extend(["-vf".to_string(), filter.clone()]);
        }
        let should_cap_fps = plan.fps > 0
            && req
                .media
                .fps
                .map(|sf| (plan.fps as f64) < sf - 0.5)
                .unwrap_or(false);
        if should_cap_fps {
            common_in.extend(["-r".to_string(), plan.fps.to_string()]);
        }

        let encode_res = if active_total_passes == 2 {
            // Pass 1
            let mut p1 = common_in.clone();
            p1.extend(build_encoder_args(&plan, Some(1), &pass_log_prefix, false));
            p1.extend([
                "-an".to_string(),
                "-f".to_string(),
                "null".to_string(),
                null_sink().to_string(),
            ]);
            let cb1 = make_progress_callback(
                req.job_id.to_string(),
                duration_sec,
                1,
                2,
                attempt,
                status,
                Arc::clone(&req.on_progress),
            );
            let r1 = run_process(
                &req.capabilities.ffmpeg_path,
                &p1,
                None,
                Some(req.cancel.clone()),
                Some(cb1),
            )
            .await;
            if r1.aborted {
                cleanup_pass_logs(&pass_log_prefix);
                safe_remove_file(&temp_path);
                return VideoCompressResult::aborted(plan, attempt);
            }
            if r1.code != 0 {
                cleanup_pass_logs(&pass_log_prefix);
                safe_remove_file(&temp_path);
                last_stderr = last_stderr_lines(&r1.stderr, 12);
                break;
            }

            // Pass 2
            let mut p2 = common_in.clone();
            p2.extend(build_encoder_args(&plan, Some(2), &pass_log_prefix, false));
            append_output_args(&mut p2, &plan, req.media, &temp_path);
            let cb2 = make_progress_callback(
                req.job_id.to_string(),
                duration_sec,
                2,
                2,
                attempt,
                status,
                Arc::clone(&req.on_progress),
            );
            run_process(
                &req.capabilities.ffmpeg_path,
                &p2,
                None,
                Some(req.cancel.clone()),
                Some(cb2),
            )
            .await
        } else {
            // Single-pass hardware encode
            let mut sp = common_in.clone();
            sp.extend(build_encoder_args(&plan, None, &pass_log_prefix, use_cbr));
            append_output_args(&mut sp, &plan, req.media, &temp_path);
            let cb = make_progress_callback(
                req.job_id.to_string(),
                duration_sec,
                1,
                total_passes,
                attempt,
                status,
                Arc::clone(&req.on_progress),
            );
            run_process(
                &req.capabilities.ffmpeg_path,
                &sp,
                None,
                Some(req.cancel.clone()),
                Some(cb),
            )
            .await
        };

        cleanup_pass_logs(&pass_log_prefix);

        if encode_res.aborted {
            safe_remove_file(&temp_path);
            return VideoCompressResult::aborted(plan, attempt);
        }

        if encode_res.code != 0 {
            safe_remove_file(&temp_path);
            last_stderr = last_stderr_lines(&encode_res.stderr, 12);
            // If GPU encoder failed, retry with libx264 CPU fallback
            if is_hw && attempt < MAX_VIDEO_ATTEMPTS {
                let prev_container = plan.encoder_selection.container.clone();
                fallback_to_cpu_x264(
                    &mut plan,
                    req.media,
                    "Hardware encoder failed — fell back to libx264 2-pass CPU encoding.",
                );
                if prev_container != "mp4" {
                    final_output_path = build_output_path(
                        Path::new(req.input_path),
                        req.advanced.output_dir.as_deref(),
                        &req.advanced.output_suffix,
                        "mp4",
                    );
                }
                continue;
            }
            break;
        }

        let size = std::fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
        last_size = size;

        if size > 0 && size < req.target_bytes {
            if let Some(prev) = last_temp.take() {
                safe_remove_file(&prev);
            }
            if let Err(err) = atomic_replace(&temp_path, &final_output_path) {
                safe_remove_file(&temp_path);
                return VideoCompressResult::failed(
                    plan,
                    attempt,
                    size,
                    format!("Failed to write output file: {err}"),
                    None,
                    false,
                );
            }
            if plan.low_quality_warning == Some(true) {
                warning_message = Some(
                    "Bitrate was below recommended quality floor for this duration; output fits strictly under limit."
                        .to_string(),
                );
            }
            return VideoCompressResult::ok(plan, attempt, final_output_path, size, warning_message);
        }

        // Output >= target_bytes: tighten video bitrate and re-evaluate BPPF ladder for next retry
        if let Some(prev) = last_temp.replace(temp_path.clone()) {
            safe_remove_file(&prev);
        }
        let next_kbps = compute_retry_video_kbps(plan.video_kbps, size, req.target_bytes);
        plan.video_kbps = next_kbps;
        let src_w = req.media.width.unwrap_or(1280).max(2);
        let src_h = req.media.height.unwrap_or(720).max(2);
        let src_fps = req.media.fps.unwrap_or(30.0).max(1.0);
        let (w, h, fps, bppf, low_q) = pick_resolution_and_fps(
            src_w,
            src_h,
            src_fps,
            next_kbps,
            plan.encoder_selection.video_encoder.codec_family(),
            req.advanced.max_height,
            req.advanced.max_fps,
        );
        plan.width = w;
        plan.height = h;
        plan.fps = fps;
        plan.bppf = bppf;
        plan.low_quality_warning = low_q.then_some(true);
        plan.scale_filter = if w != even_dim(src_w as f64) || h != even_dim(src_h as f64) {
            Some(format!("scale={w}:{h}:flags=lanczos"))
        } else {
            None
        };
    }

    if let Some(prev) = last_temp.take() {
        safe_remove_file(&prev);
    }

    let err_msg = if last_size >= req.target_bytes && last_size > 0 {
        format!(
            "Could not fit video under {:.1} MB after {attempt} attempts (best {:.2} MB). Try trimming the clip or raising the limit.",
            req.target_bytes as f64 / 1_000_000.0,
            last_size as f64 / 1_000_000.0
        )
    } else if !last_stderr.is_empty() {
        format!(
            "FFmpeg failed: {}",
            last_stderr.lines().last().unwrap_or("unknown error")
        )
    } else {
        "Video compression failed.".to_string()
    };

    VideoCompressResult::failed(
        plan,
        attempt,
        last_size,
        err_msg,
        (!last_stderr.is_empty()).then_some(last_stderr),
        false,
    )
}
