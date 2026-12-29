use crate::compression_planner::compute_audio_file_kbps;
use crate::types::{
    AdvancedOptions, CompressionProfile, HardwareCapabilities, ImageOutputFormat, JobStatus,
    MediaProbeInfo, ProgressEvent,
};
use crate::utils::{
    atomic_replace, build_output_path, build_temp_path, last_stderr_lines, run_process,
    safe_remove_file,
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
        anim_media.category = crate::types::FileCategory::Video;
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
        ImageOutputFormat::Auto => "webp",
        ImageOutputFormat::Webp => "webp",
        ImageOutputFormat::Jpeg => "jpeg",
        ImageOutputFormat::Png => "png",
        ImageOutputFormat::Jxl => "jxl",
    };

    let (ext, encoder_name) = match chosen_format {
        "jpeg" => ("jpg", "mjpeg"),
        "png" => ("png", "png"),
        "jxl" => ("jxl", "libjxl"),
        _ => ("webp", "libwebp"),
    };

    let final_output = build_output_path(
        Path::new(input_path),
        advanced.output_dir.as_deref(),
        &advanced.output_suffix,
        ext,
    );
    let qualities: &[u32] = &[90, 80, 68, 55, 42, 30];
    let scales: &[f64] = &[1.0, 0.85, 0.70, 0.55, 0.40, 0.25];
    let has_alpha = media.has_alpha.unwrap_or(false);
    let mut last_stderr = String::new();
    let mut best_size = 0u64;
    let total_steps = (scales.len() * qualities.len()).max(1);
    let mut step = 0usize;

    for &scale in scales {
        let q_list: &[u32] = if chosen_format == "png" {
            &[90]
        } else if scale < 1.0 {
            &[72, 55, 42, 30]
        } else {
            qualities
        };

        for &q in q_list {
            step += 1;
            let pct = ((step as f64 / total_steps as f64) * 90.0).min(95.0);
            emit_indeterminate(
                &on_progress,
                job_id,
                pct,
                &format!("Image {encoder_name} q={q} {}%", (scale * 100.0).round() as u32),
            );

            let temp_path = build_temp_path(&final_output, "img");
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
                vf_parts.push(format!(
                    "scale={}:{}:flags=lanczos",
                    sw.max(2),
                    sh.max(2)
                ));
            }
            if chosen_format == "jpeg" && has_alpha {
                vf_parts.push("format=yuvj420p".to_string());
            }
            if !vf_parts.is_empty() {
                args.extend(["-vf".to_string(), vf_parts.join(",")]);
            }

            match chosen_format {
                "webp" => {
                    args.extend([
                        "-c:v".to_string(),
                        "libwebp".to_string(),
                        "-quality".to_string(),
                        q.to_string(),
                        "-compression_level".to_string(),
                        "6".to_string(),
                        "-pix_fmt".to_string(),
                        if has_alpha {
                            "yuva420p".to_string()
                        } else {
                            "yuv420p".to_string()
                        },
                    ]);
                }
                "jpeg" => {
                    let qv = (((100 - q.min(95)) as f64 / 70.0) * 22.0 + 2.0)
                        .round()
                        .clamp(2.0, 24.0) as u32;
                    args.extend([
                        "-c:v".to_string(),
                        "mjpeg".to_string(),
                        "-q:v".to_string(),
                        qv.to_string(),
                    ]);
                }
                "png" => {
                    args.extend([
                        "-c:v".to_string(),
                        "png".to_string(),
                        "-compression_level".to_string(),
                        "9".to_string(),
                    ]);
                }
                "jxl" => {
                    let dist = ((100 - q.min(95)) as f64 / 15.0).max(0.5);
                    args.extend([
                        "-c:v".to_string(),
                        "libjxl".to_string(),
                        "-distance".to_string(),
                        format!("{dist:.2}"),
                    ]);
                }
                _ => {}
            }

            args.push(temp_path.to_string_lossy().to_string());
            let res = run_process(
                &capabilities.ffmpeg_path,
                &args,
                Some(60_000),
                Some(cancel.clone()),
                None,
            )
            .await;

            if res.aborted {
                safe_remove_file(&temp_path);
                return FileCompressResult {
                    success: false,
                    warning: false,
                    output_path: None,
                    output_size_bytes: 0,
                    under_target: false,
                    encoder_used: encoder_name.to_string(),
                    encoder_reason: String::new(),
                    warning_message: None,
                    error_message: Some("Cancelled".to_string()),
                    ffmpeg_stderr: None,
                    aborted: true,
                };
            }

            if res.code != 0 {
                safe_remove_file(&temp_path);
                last_stderr = last_stderr_lines(&res.stderr, 8);
                continue;
            }

            let size = std::fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);
            best_size = size;
            if size > 0 && size < target_bytes {
                if let Err(err) = atomic_replace(&temp_path, &final_output) {
                    safe_remove_file(&temp_path);
                    return FileCompressResult {
                        success: false,
                        warning: false,
                        output_path: None,
                        output_size_bytes: size,
                        under_target: false,
                        encoder_used: encoder_name.to_string(),
                        encoder_reason: String::new(),
                        warning_message: None,
                        error_message: Some(format!("Failed to write image: {err}")),
                        ffmpeg_stderr: None,
                        aborted: false,
                    };
                }
                let reason = if has_alpha && chosen_format == "webp" {
                    format!("{encoder_name} (q={q}, {}% scale, alpha preserved) fit cleanly under target.", (scale * 100.0).round() as u32)
                } else {
                    format!("{encoder_name} (q={q}, {}% scale) fit cleanly under target.", (scale * 100.0).round() as u32)
                };
                return FileCompressResult {
                    success: true,
                    warning: false,
                    output_path: Some(final_output),
                    output_size_bytes: size,
                    under_target: true,
                    encoder_used: encoder_name.to_string(),
                    encoder_reason: reason,
                    warning_message: None,
                    error_message: None,
                    ffmpeg_stderr: None,
                    aborted: false,
                };
            }
            safe_remove_file(&temp_path);
        }
    }

    FileCompressResult {
        success: false,
        warning: false,
        output_path: None,
        output_size_bytes: best_size,
        under_target: false,
        encoder_used: encoder_name.to_string(),
        encoder_reason: "Adaptive image quality & dimension scaling.".to_string(),
        warning_message: None,
        error_message: Some(if !last_stderr.is_empty() {
            format!("Image compression failed: {}", last_stderr.lines().last().unwrap_or("error"))
        } else {
            format!(
                "Could not fit image under {:.1} MB even after quality and resolution scaling.",
                target_bytes as f64 / 1_000_000.0
            )
        }),
        ffmpeg_stderr: (!last_stderr.is_empty()).then_some(last_stderr),
        aborted: false,
    }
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
        let channels = if kbps <= 40 { 1 } else { media.audio_channels.unwrap_or(2).min(2).max(1) };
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
            "-ar".to_string(),
            "48000".to_string(),
        ]);
        if is_opus {
            args.extend([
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
            return FileCompressResult {
                success: false,
                warning: false,
                output_path: None,
                output_size_bytes: 0,
                under_target: false,
                encoder_used: codec.to_string(),
                encoder_reason: String::new(),
                warning_message: None,
                error_message: Some("Cancelled".to_string()),
                ffmpeg_stderr: None,
                aborted: true,
            };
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
                return FileCompressResult {
                    success: false,
                    warning: false,
                    output_path: None,
                    output_size_bytes: size,
                    under_target: false,
                    encoder_used: codec.to_string(),
                    encoder_reason: String::new(),
                    warning_message: None,
                    error_message: Some(format!("Failed to write audio: {err}")),
                    ffmpeg_stderr: None,
                    aborted: false,
                };
            }
            return FileCompressResult {
                success: true,
                warning: false,
                output_path: Some(final_output),
                output_size_bytes: size,
                under_target: true,
                encoder_used: codec.to_string(),
                encoder_reason: format!(
                    "{codec} at {kbps} kbps ({}) fit cleanly under target.",
                    if channels == 1 { "mono" } else { "stereo" }
                ),
                warning_message: None,
                error_message: None,
                ffmpeg_stderr: None,
                aborted: false,
            };
        }
        safe_remove_file(&temp_path);
        kbps = ((kbps as f64) * 0.90).floor().max(16.0) as u64;
    }

    FileCompressResult {
        success: false,
        warning: false,
        output_path: None,
        output_size_bytes: last_size,
        under_target: false,
        encoder_used: codec.to_string(),
        encoder_reason: "Exact bitrate audio compression.".to_string(),
        warning_message: None,
        error_message: Some(if !last_stderr.is_empty() {
            format!("Audio compression failed: {}", last_stderr.lines().last().unwrap_or("error"))
        } else {
            format!(
                "Could not fit audio under {:.1} MB (got {:.2} MB).",
                target_bytes as f64 / 1_000_000.0,
                last_size as f64 / 1_000_000.0
            )
        }),
        ffmpeg_stderr: (!last_stderr.is_empty()).then_some(last_stderr),
        aborted: false,
    }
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

    match zip_res {
        Ok(Ok(size)) => {
            if size < target_bytes && size > 0 {
                if let Err(err) = atomic_replace(&temp_path, &final_output) {
                    safe_remove_file(&temp_path);
                    return FileCompressResult {
                        success: false,
                        warning: false,
                        output_path: None,
                        output_size_bytes: size,
                        under_target: false,
                        encoder_used: "zip-deflate9".to_string(),
                        encoder_reason: "Native Rust DEFLATE-9 ZIP archive.".to_string(),
                        warning_message: None,
                        error_message: Some(format!("Failed to write archive: {err}")),
                        ffmpeg_stderr: None,
                        aborted: false,
                    };
                }
                FileCompressResult {
                    success: true,
                    warning: false,
                    output_path: Some(final_output),
                    output_size_bytes: size,
                    under_target: true,
                    encoder_used: "zip-deflate9".to_string(),
                    encoder_reason: "Native Rust ZIP (DEFLATE level 9) fit cleanly under target."
                        .to_string(),
                    warning_message: None,
                    error_message: None,
                    ffmpeg_stderr: None,
                    aborted: false,
                }
            } else {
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
                    encoder_used: "zip-deflate9".to_string(),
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
        }
        Ok(Err(e)) if e == "__ABORTED__" => {
            safe_remove_file(&temp_path);
            FileCompressResult {
                success: false,
                warning: false,
                output_path: None,
                output_size_bytes: 0,
                under_target: false,
                encoder_used: "zip-deflate9".to_string(),
                encoder_reason: String::new(),
                warning_message: None,
                error_message: Some("Cancelled".to_string()),
                ffmpeg_stderr: None,
                aborted: true,
            }
        }
        Ok(Err(e)) => {
            safe_remove_file(&temp_path);
            FileCompressResult {
                success: false,
                warning: false,
                output_path: None,
                output_size_bytes: 0,
                under_target: false,
                encoder_used: "zip-deflate9".to_string(),
                encoder_reason: String::new(),
                warning_message: None,
                error_message: Some(format!("ZIP compression failed: {e}")),
                ffmpeg_stderr: None,
                aborted: false,
            }
        }
        Err(join_err) => {
            safe_remove_file(&temp_path);
            FileCompressResult {
                success: false,
                warning: false,
                output_path: None,
                output_size_bytes: 0,
                under_target: false,
                encoder_used: "zip-deflate9".to_string(),
                encoder_reason: String::new(),
                warning_message: None,
                error_message: Some(format!("ZIP task error: {join_err}")),
                ffmpeg_stderr: None,
                aborted: false,
            }
        }
    }
}
