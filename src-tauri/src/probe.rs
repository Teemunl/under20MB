use crate::types::{FileCategory, MediaProbeInfo};
use crate::utils::{classify_file_category, run_process, run_process_binary};
use base64::Engine;
use serde_json::Value;
use std::path::Path;

fn parse_fraction(val: Option<&str>) -> Option<f64> {
    let s = val?.trim();
    if s.is_empty() || s == "0/0" {
        return None;
    }
    if let Some((a, b)) = s.split_once('/') {
        let num: f64 = a.parse().ok()?;
        let den: f64 = b.parse().ok()?;
        if den == 0.0 || !num.is_finite() || !den.is_finite() {
            return None;
        }
        let r = num / den;
        return (r > 0.0).then_some(r);
    }
    let parsed: f64 = s.parse().ok()?;
    (parsed > 0.0 && parsed.is_finite()).then_some(parsed)
}

fn parse_u64_field(v: Option<&Value>) -> Option<u64> {
    match v {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn parse_f64_field(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn pix_fmt_has_alpha(pix_fmt: Option<&str>) -> bool {
    let Some(pf) = pix_fmt else { return false };
    let lower = pf.to_ascii_lowercase();
    lower.contains("rgba")
        || lower.contains("bgra")
        || lower.contains("argb")
        || lower.contains("abgr")
        || lower.contains("yuva")
        || lower.contains("ya8")
        || lower.contains("ya16")
        || lower.contains("gbrap")
        || lower.contains("pal8")
}

fn clean_color_tag(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.trim();
    if s.is_empty()
        || s.eq_ignore_ascii_case("unknown")
        || s.eq_ignore_ascii_case("reserved")
    {
        None
    } else {
        Some(s.to_ascii_lowercase())
    }
}

pub async fn probe_file(input_path: &str, ffprobe_path: &str) -> MediaProbeInfo {
    let path = Path::new(input_path);
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(input_path)
        .to_string();
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_default();
    let size_bytes = tokio::fs::metadata(path).await.map(|m| m.len()).unwrap_or(0);
    let category = classify_file_category(path);

    let mut info = MediaProbeInfo {
        path: input_path.to_string(),
        file_name,
        extension: extension.clone(),
        size_bytes,
        category,
        duration_sec: None,
        width: None,
        height: None,
        fps: None,
        bitrate_kbps: None,
        has_audio: None,
        audio_codec: None,
        audio_bitrate_kbps: None,
        audio_channels: None,
        audio_sample_rate: None,
        video_codec: None,
        pix_fmt: None,
        has_alpha: None,
        is_animated: None,
        format_name: None,
        color_space: None,
        color_transfer: None,
        color_primaries: None,
        color_range: None,
        is_hdr: None,
    };

    if matches!(category, FileCategory::Archive | FileCategory::Other) {
        return info;
    }

    let args = vec![
        "-v".to_string(),
        "quiet".to_string(),
        "-print_format".to_string(),
        "json".to_string(),
        "-show_format".to_string(),
        "-show_streams".to_string(),
        input_path.to_string(),
    ];

    let res = run_process(ffprobe_path, &args, Some(10_000), None, None).await;
    if res.code != 0 || res.stdout.trim().is_empty() {
        return info;
    }

    let Ok(json) = serde_json::from_str::<Value>(&res.stdout) else {
        return info;
    };

    let format = json.get("format");
    let streams = json
        .get("streams")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    if let Some(fmt) = format {
        info.format_name = fmt
            .get("format_name")
            .and_then(Value::as_str)
            .map(str::to_string);
        info.duration_sec = parse_f64_field(fmt.get("duration")).filter(|&d| d > 0.0);
        if let Some(br) = parse_u64_field(fmt.get("bit_rate")) {
            info.bitrate_kbps = Some(br / 1000);
        }
    }

    let video_stream = streams.iter().find(|s| {
        s.get("codec_type").and_then(Value::as_str) == Some("video")
            && s.get("disposition")
                .and_then(|d| d.get("attached_pic"))
                .and_then(Value::as_i64)
                .unwrap_or(0)
                != 1
    });

    let audio_stream = streams
        .iter()
        .find(|s| s.get("codec_type").and_then(Value::as_str) == Some("audio"));

    if let Some(vs) = video_stream {
        info.width = parse_u64_field(vs.get("width")).map(|v| v as u32);
        info.height = parse_u64_field(vs.get("height")).map(|v| v as u32);
        info.video_codec = vs
            .get("codec_name")
            .and_then(Value::as_str)
            .map(str::to_string);
        info.pix_fmt = vs
            .get("pix_fmt")
            .and_then(Value::as_str)
            .map(str::to_string);
        info.has_alpha = Some(pix_fmt_has_alpha(info.pix_fmt.as_deref()));

        info.color_space = clean_color_tag(vs.get("color_space"));
        info.color_transfer = clean_color_tag(vs.get("color_transfer"));
        info.color_primaries = clean_color_tag(vs.get("color_primaries"));
        info.color_range = clean_color_tag(vs.get("color_range"));
        let is_hdr = matches!(
            info.color_transfer.as_deref(),
            Some("smpte2084") | Some("arib-std-b67")
        ) || info.color_primaries.as_deref() == Some("bt2020");
        info.is_hdr = Some(is_hdr);

        let fps = parse_fraction(vs.get("avg_frame_rate").and_then(Value::as_str))
            .or_else(|| parse_fraction(vs.get("r_frame_rate").and_then(Value::as_str)));
        info.fps = fps.map(|f| (f * 1000.0).round() / 1000.0);

        if info.duration_sec.is_none() {
            info.duration_sec = parse_f64_field(vs.get("duration")).filter(|&d| d > 0.0);
        }

        if category == FileCategory::Image {
            let nb_frames = parse_u64_field(vs.get("nb_frames")).unwrap_or(0);
            let is_anim = nb_frames > 1
                || (matches!(extension.as_str(), ".gif" | ".webp")
                    && info.duration_sec.unwrap_or(0.0) > 0.05);
            info.is_animated = Some(is_anim);
        }
    }

    if let Some(aus) = audio_stream {
        info.has_audio = Some(true);
        info.audio_codec = aus
            .get("codec_name")
            .and_then(Value::as_str)
            .map(str::to_string);
        info.audio_channels = parse_u64_field(aus.get("channels")).map(|v| v as u32);
        info.audio_sample_rate = parse_u64_field(aus.get("sample_rate")).map(|v| v as u32);
        if let Some(br) = parse_u64_field(aus.get("bit_rate")) {
            info.audio_bitrate_kbps = Some(br / 1000);
        }
        if info.duration_sec.is_none() {
            info.duration_sec = parse_f64_field(aus.get("duration")).filter(|&d| d > 0.0);
        }
    } else {
        info.has_audio = Some(false);
    }

    info
}

pub async fn generate_thumbnail_data_url(
    input_path: &str,
    category: FileCategory,
    ffmpeg_path: &str,
    duration_sec: Option<f64>,
) -> Option<String> {
    if !matches!(category, FileCategory::Video | FileCategory::Image) {
        return None;
    }

    let mut args = vec!["-hide_banner".to_string(), "-loglevel".to_string(), "error".to_string()];

    if category == FileCategory::Video {
        let seek = duration_sec
            .map(|d| (d * 0.1).min(2.0).max(0.0))
            .unwrap_or(0.0);
        if seek > 0.05 {
            args.extend(["-ss".to_string(), format!("{seek:.2}")]);
        }
    }

    args.extend([
        "-i".to_string(),
        input_path.to_string(),
        "-frames:v".to_string(),
        "1".to_string(),
        "-vf".to_string(),
        "scale='min(160,iw)':-2".to_string(),
        "-q:v".to_string(),
        "6".to_string(),
        "-f".to_string(),
        "image2".to_string(),
        "-vcodec".to_string(),
        "mjpeg".to_string(),
        "pipe:1".to_string(),
    ]);

    let bytes = run_process_binary(ffmpeg_path, &args, 5000).await?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:image/jpeg;base64,{b64}"))
}
