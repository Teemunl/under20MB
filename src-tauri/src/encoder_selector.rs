use crate::types::{
    AudioEncoderId, CompressionProfile, ConcreteCodecFamily, EncoderId, EncoderSelection,
    HardwareCapabilities, HwVendor, MediaProbeInfo,
};

pub const HW_H264_PRIORITY: &[EncoderId] = &[
    EncoderId::H264Nvenc,
    EncoderId::H264Amf,
    EncoderId::H264Qsv,
    EncoderId::H264Videotoolbox,
    EncoderId::H264Vaapi,
];

pub const HW_HEVC_PRIORITY: &[EncoderId] = &[
    EncoderId::HevcNvenc,
    EncoderId::HevcAmf,
    EncoderId::HevcQsv,
    EncoderId::HevcVideotoolbox,
    EncoderId::HevcVaapi,
];

pub const HW_AV1_PRIORITY: &[EncoderId] = &[
    EncoderId::Av1Nvenc,
    EncoderId::Av1Amf,
    EncoderId::Av1Qsv,
    EncoderId::Av1Vaapi,
];

pub fn get_min_bppf(family: ConcreteCodecFamily) -> f64 {
    match family {
        ConcreteCodecFamily::H264 => 0.055,
        ConcreteCodecFamily::Hevc => 0.038,
        ConcreteCodecFamily::Av1 => 0.030,
        ConcreteCodecFamily::Vp9 => 0.034,
    }
}

pub fn get_svt_av1_preset(threads: usize, duration_sec: f64) -> &'static str {
    if threads >= 12 && duration_sec <= 300.0 {
        "5"
    } else if threads <= 4 {
        "7"
    } else {
        "6"
    }
}

pub fn get_x26x_preset(encoder: EncoderId, threads: usize, duration_sec: f64) -> &'static str {
    match encoder {
        EncoderId::Libx264 if threads >= 8 && duration_sec <= 60.0 => "slow",
        EncoderId::Libx265 if threads >= 12 && duration_sec <= 45.0 => "slow",
        _ => "medium",
    }
}

pub fn format_duration_short(sec: f64) -> String {
    let total = sec.round().max(0.0) as u64;
    let m = total / 60;
    let s = total % 60;
    format!("{m}:{s:02}")
}

fn gpu_label(caps: &HardwareCapabilities, vendor: HwVendor) -> String {
    for gpu in &caps.gpus {
        if gpu.vendor.matches_hw(vendor) && !gpu.name.trim().is_empty() {
            return gpu.name.clone();
        }
    }
    if let Some(ref name) = caps.primary_gpu_name {
        if !name.trim().is_empty() {
            return name.clone();
        }
    }
    match vendor {
        HwVendor::Nvidia => "NVIDIA GPU".to_string(),
        HwVendor::Amd => "AMD GPU".to_string(),
        HwVendor::Intel => "Intel GPU".to_string(),
        HwVendor::Apple => "Apple Silicon".to_string(),
        HwVendor::Vaapi => "VA-API GPU".to_string(),
        HwVendor::Cpu => "CPU".to_string(),
    }
}

fn first_available(caps: &HardwareCapabilities, candidates: &[EncoderId]) -> Option<EncoderId> {
    candidates
        .iter()
        .copied()
        .find(|&id| caps.is_encoder_available(id))
}

fn pick_container_and_audio(
    encoder: EncoderId,
    has_audio: bool,
    strict_apple_compat: bool,
) -> (String, AudioEncoderId) {
    let container = match encoder {
        EncoderId::LibvpxVp9 => "webm".to_string(),
        _ => "mp4".to_string(),
    };
    if !has_audio {
        return (container, AudioEncoderId::None);
    }
    let audio = match encoder.codec_family() {
        ConcreteCodecFamily::Vp9 => AudioEncoderId::Libopus,
        ConcreteCodecFamily::Av1 => {
            if strict_apple_compat {
                AudioEncoderId::Aac
            } else {
                AudioEncoderId::Libopus
            }
        }
        ConcreteCodecFamily::H264 | ConcreteCodecFamily::Hevc => AudioEncoderId::Aac,
    };
    (container, audio)
}

pub fn compatibility_note_for(encoder: EncoderId) -> Option<String> {
    match encoder.codec_family() {
        ConcreteCodecFamily::Av1 => Some(
            "AV1 embeds cleanly on desktop & most modern devices; older phones may show a download card. Use Discord Embed for 100% inline playback."
                .to_string(),
        ),
        ConcreteCodecFamily::Hevc => Some(
            "HEVC (hvc1) plays well on Apple/modern devices, though some browsers/Linux clients lack HEVC decoding."
                .to_string(),
        ),
        ConcreteCodecFamily::Vp9 => Some(
            "VP9 WebM plays cleanly on desktop Discord; iOS inline playback can be inconsistent."
                .to_string(),
        ),
        ConcreteCodecFamily::H264 => None,
    }
}

pub struct SelectEncoderInput<'a> {
    pub capabilities: &'a HardwareCapabilities,
    pub media: &'a MediaProbeInfo,
    pub target_bytes: u64,
    pub profile: CompressionProfile,
    pub codec_override: &'a str,
    pub strict_apple_compat: bool,
}

fn estimate_h264_bppf(media: &MediaProbeInfo, target_bytes: u64, margin: f64) -> f64 {
    let duration = media.duration_sec.unwrap_or(10.0).max(0.1);
    let safe = (target_bytes as f64) * margin;
    let overhead = (duration * 4000.0)
        .max(64.0 * 1024.0)
        .max((target_bytes as f64) * 0.015);
    let total_bps = ((safe - overhead).max(0.0) * 8.0) / duration;
    let audio_bps = if media.has_audio.unwrap_or(false) {
        if total_bps >= 1_200_000.0 {
            128_000.0
        } else if total_bps >= 700_000.0 {
            96_000.0
        } else if total_bps >= 400_000.0 {
            64_000.0
        } else {
            48_000.0
        }
    } else {
        0.0
    };
    let video_bps = (total_bps - audio_bps).max(32_000.0);
    let w = media.width.unwrap_or(1280).max(2) as f64;
    let h = media.height.unwrap_or(720).max(2) as f64;
    let fps = media.fps.unwrap_or(30.0).max(1.0);
    video_bps / (w * h * fps)
}

fn build_selection(
    caps: &HardwareCapabilities,
    encoder: EncoderId,
    duration_sec: f64,
    has_audio: bool,
    strict_apple_compat: bool,
    reason: String,
    fallback_used: bool,
    preset_override: Option<&str>,
) -> EncoderSelection {
    let (container, audio_encoder) =
        pick_container_and_audio(encoder, has_audio, strict_apple_compat);
    let vendor = encoder.vendor();
    let is_hw = vendor != HwVendor::Cpu;
    let passes = if is_hw { 1 } else { 2 };
    let preset = preset_override.map(str::to_string).or_else(|| {
        match encoder {
            EncoderId::Libsvtav1 => Some(get_svt_av1_preset(caps.cpu.threads, duration_sec).to_string()),
            EncoderId::Libx264 | EncoderId::Libx265 => {
                Some(get_x26x_preset(encoder, caps.cpu.threads, duration_sec).to_string())
            }
            _ => None,
        }
    });

    EncoderSelection {
        video_encoder: encoder,
        audio_encoder,
        container,
        backend: if is_hw { "hardware" } else { "cpu" }.to_string(),
        passes,
        preset,
        reason,
        compatibility_note: compatibility_note_for(encoder),
        fallback_used,
        hw_vendor: if is_hw { Some(vendor) } else { None },
    }
}

pub fn select_encoder(input: &SelectEncoderInput<'_>) -> EncoderSelection {
    let caps = input.capabilities;
    let media = input.media;
    let duration = media.duration_sec.unwrap_or(10.0).max(0.1);
    let has_audio = media.has_audio.unwrap_or(false);
    let override_str = input.codec_override.trim();

    // 1. Handle explicit manual override (concrete encoder or codec family)
    if !override_str.is_empty() && override_str != "auto" {
        if let Some(exact) = EncoderId::from_str_opt(override_str) {
            if caps.is_encoder_available(exact) {
                let reason = format!(
                    "{} manually selected by user override.",
                    exact.as_str()
                );
                return build_selection(
                    caps,
                    exact,
                    duration,
                    has_audio,
                    input.strict_apple_compat,
                    reason,
                    false,
                    None,
                );
            }
            // Fall through to profile default with fallback flag
            let mut sel = select_profile_default(caps, media, input.target_bytes, input.profile, input.strict_apple_compat);
            sel.fallback_used = true;
            sel.reason = format!(
                "Requested encoder {} is unavailable on this system — falling back to {}.",
                exact.as_str(),
                sel.video_encoder.as_str()
            );
            return sel;
        }

        // Codec family override ("h264", "hevc", "av1", "vp9")
        let family_candidate = match override_str {
            "h264" => {
                if input.profile == CompressionProfile::Gpu {
                    first_available(caps, HW_H264_PRIORITY).or(Some(EncoderId::Libx264))
                } else {
                    Some(EncoderId::Libx264)
                }
            }
            "hevc" => {
                if input.profile == CompressionProfile::Gpu {
                    first_available(caps, HW_HEVC_PRIORITY).or(Some(EncoderId::Libx265))
                } else {
                    caps.is_encoder_available(EncoderId::Libx265)
                        .then_some(EncoderId::Libx265)
                        .or_else(|| first_available(caps, HW_HEVC_PRIORITY))
                }
            }
            "av1" => {
                if input.profile == CompressionProfile::Gpu {
                    first_available(caps, HW_AV1_PRIORITY).or(Some(EncoderId::Libsvtav1))
                } else {
                    caps.is_encoder_available(EncoderId::Libsvtav1)
                        .then_some(EncoderId::Libsvtav1)
                        .or_else(|| first_available(caps, HW_AV1_PRIORITY))
                }
            }
            "vp9" => caps
                .is_encoder_available(EncoderId::LibvpxVp9)
                .then_some(EncoderId::LibvpxVp9),
            _ => None,
        };

        if let Some(enc) = family_candidate {
            if caps.is_encoder_available(enc) || enc == EncoderId::Libx264 {
                let reason = format!(
                    "{} selected for requested {} codec family.",
                    enc.as_str(),
                    override_str.to_uppercase()
                );
                return build_selection(
                    caps,
                    enc,
                    duration,
                    has_audio,
                    input.strict_apple_compat,
                    reason,
                    false,
                    None,
                );
            }
        }
    }

    select_profile_default(caps, media, input.target_bytes, input.profile, input.strict_apple_compat)
}

fn select_profile_default(
    caps: &HardwareCapabilities,
    media: &MediaProbeInfo,
    target_bytes: u64,
    profile: CompressionProfile,
    strict_apple_compat: bool,
) -> EncoderSelection {
    let duration = media.duration_sec.unwrap_or(10.0).max(0.1);
    let has_audio = media.has_audio.unwrap_or(false);
    let threads = caps.cpu.threads;

    match profile {
        CompressionProfile::Discord => {
            // Very long clip on weak CPU: prefer H.264 HW encoder to avoid multi-hour CPU encode
            if duration > 600.0 && threads < 4 {
                if let Some(hw) = first_available(caps, HW_H264_PRIORITY) {
                    let reason = format!(
                        "{} ({}) selected — long clip ({}) on {}-thread CPU benefits from H.264 hardware speed.",
                        hw.as_str(),
                        gpu_label(caps, hw.vendor()),
                        format_duration_short(duration),
                        threads
                    );
                    return build_selection(
                        caps,
                        hw,
                        duration,
                        has_audio,
                        strict_apple_compat,
                        reason,
                        false,
                        None,
                    );
                }
            }

            let preset = get_x26x_preset(EncoderId::Libx264, threads, duration);
            let reason = format!(
                "libx264 2-pass ({preset}) selected for 100% Discord inline playback and tight target-size accuracy on {}-thread CPU.",
                threads
            );
            build_selection(
                caps,
                EncoderId::Libx264,
                duration,
                has_audio,
                strict_apple_compat,
                reason,
                false,
                Some(preset),
            )
        }
        CompressionProfile::Quality => {
            if caps.is_encoder_available(EncoderId::Libsvtav1) {
                let preset = get_svt_av1_preset(threads, duration);
                let audio_note = if has_audio {
                    if strict_apple_compat {
                        " with AAC audio"
                    } else {
                        " with Opus audio"
                    }
                } else {
                    ""
                };
                let est_kbps = ((target_bytes as f64 * 0.965 * 8.0) / duration / 1000.0)
                    .max(1.0)
                    .round() as u64;
                let reason = format!(
                    "SVT-AV1 2-pass (10-bit, preset {preset}) selected for maximum quality per byte ({} @ ~{est_kbps} kbps){audio_note}.",
                    format_duration_short(duration)
                );
                return build_selection(
                    caps,
                    EncoderId::Libsvtav1,
                    duration,
                    has_audio,
                    strict_apple_compat,
                    reason,
                    false,
                    Some(preset),
                );
            }
            if caps.is_encoder_available(EncoderId::Libx265) {
                let preset = get_x26x_preset(EncoderId::Libx265, threads, duration);
                let reason = format!(
                    "libx265 2-pass (10-bit hvc1, preset {preset}) selected — SVT-AV1 unavailable, using HEVC for high efficiency."
                );
                return build_selection(
                    caps,
                    EncoderId::Libx265,
                    duration,
                    has_audio,
                    strict_apple_compat,
                    reason,
                    false,
                    Some(preset),
                );
            }
            if caps.is_encoder_available(EncoderId::LibvpxVp9) {
                let reason =
                    "libvpx-vp9 2-pass WebM selected for high compression efficiency.".to_string();
                return build_selection(
                    caps,
                    EncoderId::LibvpxVp9,
                    duration,
                    has_audio,
                    strict_apple_compat,
                    reason,
                    false,
                    None,
                );
            }
            let preset = get_x26x_preset(EncoderId::Libx264, threads, duration);
            let reason = "libx264 2-pass fallback selected — AV1/HEVC/VP9 encoders unavailable."
                .to_string();
            build_selection(
                caps,
                EncoderId::Libx264,
                duration,
                has_audio,
                strict_apple_compat,
                reason,
                true,
                Some(preset),
            )
        }
        CompressionProfile::Gpu => {
            let h264_bppf = estimate_h264_bppf(media, target_bytes, 0.94);

            // Tight bitrate budget: prefer AV1 HW, then HEVC HW, then H.264 HW
            if h264_bppf < get_min_bppf(ConcreteCodecFamily::H264) {
                if let Some(av1) = first_available(caps, HW_AV1_PRIORITY) {
                    let reason = format!(
                        "{} ({}) selected — tight bitrate ({h264_bppf:.3} BPPF for H.264) benefits from AV1 hardware efficiency.",
                        av1.as_str(),
                        gpu_label(caps, av1.vendor())
                    );
                    return build_selection(
                        caps,
                        av1,
                        duration,
                        has_audio,
                        strict_apple_compat,
                        reason,
                        false,
                        None,
                    );
                }
                if let Some(hevc) = first_available(caps, HW_HEVC_PRIORITY) {
                    let reason = format!(
                        "{} ({}) selected — tight bitrate ({h264_bppf:.3} BPPF for H.264) benefits from HEVC hardware efficiency.",
                        hevc.as_str(),
                        gpu_label(caps, hevc.vendor())
                    );
                    return build_selection(
                        caps,
                        hevc,
                        duration,
                        has_audio,
                        strict_apple_compat,
                        reason,
                        false,
                        None,
                    );
                }
            }

            if let Some(h264) = first_available(caps, HW_H264_PRIORITY) {
                let reason = format!(
                    "{} ({}) selected — fastest verified GPU encoder with universal Discord H.264 playback.",
                    h264.as_str(),
                    gpu_label(caps, h264.vendor())
                );
                return build_selection(
                    caps,
                    h264,
                    duration,
                    has_audio,
                    strict_apple_compat,
                    reason,
                    false,
                    None,
                );
            }

            if let Some(hevc) = first_available(caps, HW_HEVC_PRIORITY) {
                let reason = format!(
                    "{} ({}) selected — verified GPU HEVC encoder (no H.264 HW available).",
                    hevc.as_str(),
                    gpu_label(caps, hevc.vendor())
                );
                return build_selection(
                    caps,
                    hevc,
                    duration,
                    has_audio,
                    strict_apple_compat,
                    reason,
                    false,
                    None,
                );
            }

            let reason =
                "No working GPU encoder detected — falling back to libx264 2-pass (faster preset)."
                    .to_string();
            build_selection(
                caps,
                EncoderId::Libx264,
                duration,
                has_audio,
                strict_apple_compat,
                reason,
                true,
                Some("faster"),
            )
        }
    }
}
