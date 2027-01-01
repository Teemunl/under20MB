use crate::encoder_selector::{get_min_bppf, select_encoder, SelectEncoderInput};
use crate::types::{
    AdvancedOptions, AudioEncoderId, CompressionPlan, CompressionProfile, ConcreteCodecFamily,
    EncoderSelection, FileCategory, HardwareCapabilities, MediaProbeInfo,
};

pub const MIN_VIABLE_VIDEO_KBPS_H264: u64 = 60;
pub const MIN_VIABLE_VIDEO_KBPS_AV1: u64 = 35;

pub struct PlanInput<'a> {
    pub capabilities: &'a HardwareCapabilities,
    pub media: &'a MediaProbeInfo,
    pub target_bytes: u64,
    pub profile: CompressionProfile,
    pub advanced: &'a AdvancedOptions,
}

pub fn even_dim(n: f64) -> u32 {
    let v = (n / 2.0).floor() as i64 * 2;
    v.max(2) as u32
}

pub fn scale_dimensions_for_height(src_w: u32, src_h: u32, target_h: u32) -> (u32, u32) {
    let w = src_w.max(2);
    let h = src_h.max(2);
    if target_h >= h {
        return (even_dim(w as f64), even_dim(h as f64));
    }
    let ratio = target_h as f64 / h as f64;
    (even_dim(w as f64 * ratio), even_dim(target_h as f64))
}

pub fn compute_audio_budget(
    total_kbps: f64,
    has_audio: bool,
    audio_encoder: AudioEncoderId,
    source_audio_kbps: Option<u64>,
    max_audio_kbps: Option<u32>,
) -> (u64, u8) {
    if !has_audio || audio_encoder == AudioEncoderId::None {
        return (0, 0);
    }

    let is_opus = audio_encoder == AudioEncoderId::Libopus;
    let (mut kbps, mut ch): (u64, u8) = if total_kbps >= 1200.0 {
        if is_opus { (96, 2) } else { (128, 2) }
    } else if total_kbps >= 700.0 {
        if is_opus { (64, 2) } else { (96, 2) }
    } else if total_kbps >= 400.0 {
        if is_opus { (48, 2) } else { (64, 2) }
    } else if total_kbps >= 220.0 {
        if is_opus { (32, 1) } else { (48, 1) }
    } else if is_opus {
        (24, 1)
    } else {
        (32, 1)
    };

    if let Some(src) = source_audio_kbps {
        if src >= 24 {
            kbps = kbps.min(src);
        }
    }
    if let Some(cap) = max_audio_kbps {
        if cap >= 16 {
            kbps = kbps.min(cap as u64);
        }
    }
    // Keep audio <= ~25% of total budget on ultra-tight clips
    if total_kbps > 0.0 {
        let max_share = (total_kbps * 0.25).floor() as u64;
        if max_share >= 24 && kbps > max_share {
            kbps = max_share;
        }
        if kbps <= 40 {
            ch = 1;
        }
    }

    (kbps.max(24), ch)
}

pub fn pick_resolution_and_fps(
    src_w: u32,
    src_h: u32,
    src_fps: f64,
    video_kbps: u64,
    codec_family: ConcreteCodecFamily,
    max_height: Option<u32>,
    max_fps: Option<u32>,
) -> (u32, u32, u32, f64, bool) {
    let min_bppf = get_min_bppf(codec_family);
    let capped_h = max_height.map(|mh| src_h.min(mh)).unwrap_or(src_h).max(2);
    let effective_src_fps = src_fps.clamp(1.0, 240.0);
    let capped_fps = max_fps
        .map(|mf| effective_src_fps.min(mf as f64))
        .unwrap_or(effective_src_fps)
        .round()
        .max(1.0) as u32;

    let mut heights: Vec<u32> = Vec::new();
    for h in [capped_h, 1080, 900, 720, 600, 540, 480, 360] {
        let h_even = even_dim(h as f64);
        if h_even <= even_dim(capped_h as f64) && !heights.contains(&h_even) {
            heights.push(h_even);
        }
    }
    if heights.is_empty() {
        heights.push(even_dim(capped_h as f64));
    }
    heights.sort_by(|a, b| b.cmp(a));

    let video_bps = (video_kbps as f64) * 1000.0;
    let calc_bppf = |w: u32, h: u32, fps: u32| -> f64 {
        video_bps / ((w as f64) * (h as f64) * (fps.max(1) as f64))
    };

    let fps_options: Vec<u32> = if capped_fps > 30 {
        vec![capped_fps, 30, 24]
    } else if capped_fps > 24 {
        vec![capped_fps, 24]
    } else {
        vec![capped_fps]
    };

    // Walk resolution ladder highest-to-lowest:
    // Prefer dropping 60->30 before dropping resolution below 720p,
    // and only drop 30->24 below 480p.
    for &h in &heights {
        let (w, h_out) = scale_dimensions_for_height(src_w, src_h, h);
        for &fps in &fps_options {
            if fps < 30 && h_out > 480 {
                continue;
            }
            let bppf = calc_bppf(w, h_out, fps);
            if bppf >= min_bppf {
                return (w, h_out, fps, bppf, false);
            }
        }
    }

    // Fallback to lowest rung with lowQualityWarning
    let lowest_h = *heights.last().unwrap_or(&360);
    let (w, h_out) = scale_dimensions_for_height(src_w, src_h, lowest_h);
    let lowest_fps = *fps_options.last().unwrap_or(&24);
    let bppf = calc_bppf(w, h_out, lowest_fps);
    (w, h_out, lowest_fps, bppf, true)
}

pub fn compute_compression_plan(input: &PlanInput<'_>) -> CompressionPlan {
    let media = input.media;
    let target_bytes = input.target_bytes.max(100_000);
    let mut warnings: Vec<String> = Vec::new();

    if media.category != FileCategory::Video {
        let selection = EncoderSelection {
            video_encoder: crate::types::EncoderId::Libx264,
            audio_encoder: if media.category == FileCategory::Audio {
                if input.profile == CompressionProfile::Quality {
                    AudioEncoderId::Libopus
                } else {
                    AudioEncoderId::Aac
                }
            } else {
                AudioEncoderId::None
            },
            container: "mp4".to_string(),
            backend: "cpu".to_string(),
            passes: 1,
            preset: None,
            reason: match media.category {
                FileCategory::Image => "Adaptive image quality & dimension scaling.".to_string(),
                FileCategory::Audio => "Exact bitrate audio compression.".to_string(),
                _ => "Maximum-compression DEFLATE-9 ZIP archive.".to_string(),
            },
            compatibility_note: None,
            fallback_used: false,
            hw_vendor: None,
        };

        let skip_reason = if input.advanced.allow_skip_if_under_limit
            && media.size_bytes > 0
            && media.size_bytes < target_bytes
        {
            Some(format!(
                "Already under {:.1} MB target ({:.2} MB).",
                target_bytes as f64 / 1_000_000.0,
                media.size_bytes as f64 / 1_000_000.0
            ))
        } else {
            None
        };

        return CompressionPlan {
            category: media.category,
            target_bytes,
            safe_target_bytes: (target_bytes as f64 * 0.965).floor() as u64,
            container_overhead_bytes: 0,
            video_kbps: 0,
            audio_kbps: if media.category == FileCategory::Audio {
                compute_audio_file_kbps(media.duration_sec.unwrap_or(60.0), target_bytes)
            } else {
                0
            },
            audio_channels: media.audio_channels.unwrap_or(2).min(2) as u8,
            width: media.width.unwrap_or(0),
            height: media.height.unwrap_or(0),
            fps: 0,
            bppf: 0.0,
            encoder_selection: selection,
            scale_filter: None,
            low_quality_warning: None,
            skip_reason,
            audio_copy: None,
            warnings,
        };
    }

    let encoder_selection = select_encoder(&SelectEncoderInput {
        capabilities: input.capabilities,
        media,
        target_bytes,
        profile: input.profile,
        codec_override: &input.advanced.codec_override,
        strict_apple_compat: input.advanced.strict_apple_compat,
    });

    let skip_reason = if input.advanced.allow_skip_if_under_limit
        && media.size_bytes > 0
        && media.size_bytes < target_bytes
    {
        Some(format!(
            "Already under {:.1} MB target ({:.2} MB).",
            target_bytes as f64 / 1_000_000.0,
            media.size_bytes as f64 / 1_000_000.0
        ))
    } else {
        None
    };

    let duration_sec = media.duration_sec.unwrap_or(10.0).max(0.1);
    let is_hw = encoder_selection.backend == "hardware";
    let margin = if is_hw { 0.94 } else { 0.982 };
    let safe_target_bytes = ((target_bytes as f64) * margin).floor() as u64;
    let container_overhead_bytes = if is_hw {
        let mux_overhead = (duration_sec * 4000.0).floor() as u64;
        let pct_overhead = ((target_bytes as f64) * 0.015).floor() as u64;
        (64 * 1024).max(mux_overhead).max(pct_overhead)
    } else {
        let mux_overhead = (duration_sec * 2500.0).floor() as u64;
        let pct_overhead = ((target_bytes as f64) * 0.008).floor() as u64;
        (48 * 1024).max(mux_overhead).max(pct_overhead)
    };

    let total_bits = safe_target_bytes.saturating_sub(container_overhead_bytes) as f64 * 8.0;
    let total_bps = total_bits / duration_sec;
    let total_kbps = total_bps / 1000.0;

    let (audio_kbps, audio_channels) = compute_audio_budget(
        total_kbps,
        media.has_audio.unwrap_or(false),
        encoder_selection.audio_encoder,
        media.audio_bitrate_kbps,
        input.advanced.max_audio_kbps,
    );

    let codec_matches_target = match encoder_selection.audio_encoder {
        AudioEncoderId::Aac => media
            .audio_codec
            .as_deref()
            .map(|c| c.eq_ignore_ascii_case("aac"))
            .unwrap_or(false),
        AudioEncoderId::Libopus => media
            .audio_codec
            .as_deref()
            .map(|c| c.eq_ignore_ascii_case("opus"))
            .unwrap_or(false),
        _ => false,
    };
    let can_copy_audio = media.has_audio == Some(true)
        && audio_kbps > 0
        && encoder_selection.audio_encoder != AudioEncoderId::None
        && input.advanced.max_audio_kbps != Some(0)
        && codec_matches_target
        && media
            .audio_bitrate_kbps
            .map(|br| br > 0 && br <= audio_kbps)
            .unwrap_or(false)
        && media.audio_channels.unwrap_or(2) <= audio_channels as u32;
    let audio_copy = can_copy_audio.then_some(true);
    let effective_audio_kbps = if can_copy_audio {
        media.audio_bitrate_kbps.unwrap_or(audio_kbps)
    } else {
        audio_kbps
    };

    let budget_video_kbps = ((total_bps - (effective_audio_kbps as f64) * 1000.0) / 1000.0)
        .floor()
        .max(32.0) as u64;

    let target_family = encoder_selection.video_encoder.codec_family();
    let min_viable = if target_family == ConcreteCodecFamily::Av1 {
        MIN_VIABLE_VIDEO_KBPS_AV1
    } else {
        MIN_VIABLE_VIDEO_KBPS_H264
    };

    let src_w = media.width.unwrap_or(1280).max(2);
    let src_h = media.height.unwrap_or(720).max(2);
    let src_fps = media.fps.unwrap_or(30.0).max(1.0);
    let effective_fps = src_fps.clamp(1.0, 240.0);

    let max_useful_bppf = match target_family {
        ConcreteCodecFamily::H264 => 0.24,
        ConcreteCodecFamily::Hevc => 0.16,
        ConcreteCodecFamily::Vp9 => 0.15,
        ConcreteCodecFamily::Av1 => 0.13,
    };
    let bppf_cap_kbps = ((src_w as f64 * src_h as f64 * effective_fps * max_useful_bppf) / 1000.0)
        .ceil()
        .max(1500.0) as u64;

    let mut video_kbps = budget_video_kbps.min(bppf_cap_kbps).max(32);
    if let Some(src_total_kbps) = media.bitrate_kbps.filter(|&b| b > 0) {
        let src_vid_kbps = src_total_kbps.saturating_sub(media.audio_bitrate_kbps.unwrap_or(0));
        let is_compressed_delivery = media
            .video_codec
            .as_deref()
            .map(|c| {
                matches!(
                    c.to_ascii_lowercase().as_str(),
                    "h264" | "hevc" | "h265" | "av1" | "vp9" | "vp8" | "mpeg4" | "mpeg2video"
                )
            })
            .unwrap_or(false);
        if src_vid_kbps >= 200 && is_compressed_delivery {
            let src_is_h264 = media
                .video_codec
                .as_deref()
                .map(|c| c.eq_ignore_ascii_case("h264"))
                .unwrap_or(false);
            let factor = match target_family {
                ConcreteCodecFamily::H264 => 1.10,
                ConcreteCodecFamily::Hevc | ConcreteCodecFamily::Vp9 => {
                    if src_is_h264 {
                        0.85
                    } else {
                        1.05
                    }
                }
                ConcreteCodecFamily::Av1 => {
                    if src_is_h264 {
                        0.75
                    } else {
                        1.00
                    }
                }
            };
            let src_cap_kbps = ((src_vid_kbps as f64) * factor)
                .ceil()
                .max(min_viable as f64) as u64;
            video_kbps = video_kbps.min(src_cap_kbps).max(32);
        }
    }

    if video_kbps < min_viable {
        warnings.push(
            "Target too small for duration — extreme compression or trim recommended.".to_string(),
        );
    }

    let (width, height, fps, bppf, low_quality) = pick_resolution_and_fps(
        src_w,
        src_h,
        src_fps,
        video_kbps,
        target_family,
        input.advanced.max_height,
        input.advanced.max_fps,
    );

    if low_quality {
        warnings.push(
            "Bitrate is below recommended quality floor even at reduced resolution.".to_string(),
        );
    }

    let scale_filter = if width != even_dim(src_w as f64) || height != even_dim(src_h as f64) {
        Some(format!("scale={width}:{height}:flags=lanczos"))
    } else {
        None
    };

    CompressionPlan {
        category: FileCategory::Video,
        target_bytes,
        safe_target_bytes,
        container_overhead_bytes,
        video_kbps,
        audio_kbps: effective_audio_kbps,
        audio_channels,
        width,
        height,
        fps,
        bppf,
        encoder_selection,
        scale_filter,
        low_quality_warning: if low_quality { Some(true) } else { None },
        skip_reason,
        audio_copy,
        warnings,
    }
}

pub fn compute_audio_file_kbps(duration_sec: f64, target_bytes: u64) -> u64 {
    let dur = duration_sec.max(0.5);
    let safe = (target_bytes as f64) * 0.965;
    let overhead = (dur * 1500.0).max(32.0 * 1024.0);
    let bps = ((safe - overhead).max(0.0) * 8.0) / dur;
    (bps / 1000.0).floor().clamp(16.0, 256.0) as u64
}

pub fn compute_retry_video_kbps(current_video_kbps: u64, actual_bytes: u64, target_bytes: u64) -> u64 {
    if actual_bytes == 0 {
        return current_video_kbps.saturating_mul(85) / 100;
    }
    let ratio = ((target_bytes as f64) * 0.96) / (actual_bytes as f64);
    let clamped = ratio.min(0.90).max(0.25);
    ((current_video_kbps as f64) * clamped)
        .floor()
        .max(32.0) as u64
}
