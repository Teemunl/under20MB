use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use under20mb_lib::compression_planner::{compute_compression_plan, PlanInput};
use under20mb_lib::files::{compress_audio, compress_general_file, compress_image};
use under20mb_lib::hardware_detector::{
    detect_hardware_capabilities, redetect_hardware_capabilities, DetectOptions,
};
use under20mb_lib::probe::probe_file;
use under20mb_lib::types::{
    mb_to_decimal_bytes, AdvancedOptions, CompressionProfile, FileCategory, HardwareCapabilities,
    ProgressEvent, DEFAULT_TARGET_MB,
};
use under20mb_lib::utils::compute_savings;
use under20mb_lib::video::{compress_video, VideoCompressRequest};

#[derive(Debug)]
struct CliArgs {
    files: Vec<String>,
    target_mb: f64,
    profile: CompressionProfile,
    out_dir: Option<String>,
    codec: String,
    max_height: Option<u32>,
    max_fps: Option<u32>,
    no_skip: bool,
    detect: bool,
    redetect: bool,
    json: bool,
    version: bool,
    help: bool,
}

impl Default for CliArgs {
    fn default() -> Self {
        Self {
            files: Vec::new(),
            target_mb: DEFAULT_TARGET_MB,
            profile: CompressionProfile::Discord,
            out_dir: None,
            codec: "auto".to_string(),
            max_height: None,
            max_fps: None,
            no_skip: false,
            detect: false,
            redetect: false,
            json: false,
            version: false,
            help: false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliFileResult {
    input_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_path: Option<String>,
    category: FileCategory,
    status: String,
    original_size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_bytes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_percent: Option<f64>,
    target_bytes: u64,
    under_target: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    encoder_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    encoder_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compatibility_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempts: Option<u8>,
}

fn print_help() {
    println!(
        "\
under20MB CLI v{} — Compress videos, images, audio, and files strictly under target size.

USAGE:
    under20mb-cli [OPTIONS] <FILES...>
    under20mb-cli --detect [--json]
    under20mb-cli --redetect [--json]

OPTIONS:
    --target <MB>              Target max size in decimal MB (default: 20)
    --mode, --profile <NAME>   Compression profile: discord | quality | gpu (default: discord)
    --out <DIR>                Output directory (default: same folder as input)
    --codec <ID>               Codec or encoder override (e.g. auto, h264, hevc, av1, libx264, h264_amf)
    --max-height <PX>          Maximum output video/image height in pixels
    --max-fps <FPS>            Maximum output video FPS
    --no-skip                  Re-encode even if input is already under target size
    --detect                   Show detected hardware & encoder capabilities and exit
    --redetect                 Force fresh hardware detection (ignore cache) and exit
    --json                     Output structured JSON results
    -V, --version              Print version and exit
    -h, --help                 Print this help message and exit",
        env!("CARGO_PKG_VERSION")
    );
}

fn parse_profile(value: &str) -> Result<CompressionProfile, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "discord" | "embed" => Ok(CompressionProfile::Discord),
        "quality" | "max" | "av1" => Ok(CompressionProfile::Quality),
        "gpu" | "fast" | "hw" => Ok(CompressionProfile::Gpu),
        other => Err(format!(
            "Invalid profile '{other}'. Expected one of: discord, quality, gpu."
        )),
    }
}

fn parse_args<I>(iter: I) -> Result<CliArgs, String>
where
    I: IntoIterator<Item = String>,
{
    let mut args = CliArgs::default();
    let mut it = iter.into_iter().peekable();
    let mut after_double_dash = false;

    while let Some(arg) = it.next() {
        if after_double_dash {
            args.files.push(arg);
            continue;
        }
        if arg == "--" {
            after_double_dash = true;
            continue;
        }

        // Support --flag=value form
        let (flag, inline_val) = if arg.starts_with("--") {
            if let Some((k, v)) = arg.split_once('=') {
                (k.to_string(), Some(v.to_string()))
            } else {
                (arg.clone(), None)
            }
        } else {
            (arg.clone(), None)
        };

        let mut take_val = |name: &str| -> Result<String, String> {
            if let Some(v) = inline_val.clone() {
                Ok(v)
            } else {
                it.next()
                    .ok_or_else(|| format!("Option {name} requires a value."))
            }
        };

        match flag.as_str() {
            "-h" | "--help" => args.help = true,
            "-V" | "-v" | "--version" => args.version = true,
            "--detect" => args.detect = true,
            "--redetect" => args.redetect = true,
            "--json" => args.json = true,
            "--no-skip" => args.no_skip = true,
            "--target" => {
                let raw = take_val("--target")?;
                let parsed: f64 = raw
                    .parse()
                    .map_err(|_| format!("Invalid --target value '{raw}'."))?;
                if !parsed.is_finite() || parsed < 0.1 || parsed > 1000.0 {
                    return Err("--target must be between 0.1 and 1000 MB.".to_string());
                }
                args.target_mb = parsed;
            }
            "--mode" | "--profile" => {
                let raw = take_val(&flag)?;
                args.profile = parse_profile(&raw)?;
            }
            "--out" => {
                args.out_dir = Some(take_val("--out")?);
            }
            "--codec" => {
                args.codec = take_val("--codec")?;
            }
            "--max-height" => {
                let raw = take_val("--max-height")?;
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("Invalid --max-height value '{raw}'."))?;
                if parsed < 16 {
                    return Err("--max-height must be at least 16.".to_string());
                }
                args.max_height = Some(parsed);
            }
            "--max-fps" => {
                let raw = take_val("--max-fps")?;
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("Invalid --max-fps value '{raw}'."))?;
                if parsed < 1 || parsed > 240 {
                    return Err("--max-fps must be between 1 and 240.".to_string());
                }
                args.max_fps = Some(parsed);
            }
            other if other.starts_with('-') && other != "-" => {
                return Err(format!("Unknown option '{other}'. Run with --help for usage."));
            }
            path => {
                args.files.push(path.to_string());
            }
        }
    }

    Ok(args)
}

fn format_mb(bytes: u64) -> String {
    format!("{:.2} MB", bytes as f64 / 1_000_000.0)
}

fn print_capabilities_text(caps: &HardwareCapabilities) {
    println!(
        "OS: {} {} ({})",
        caps.os, caps.arch, caps.os_release
    );
    println!("CPU: {} ({} threads)", caps.cpu.model, caps.cpu.threads);
    if caps.gpus.is_empty() {
        println!("GPU: none detected");
    } else {
        for gpu in &caps.gpus {
            let drv = gpu
                .driver_version
                .as_deref()
                .map(|d| format!(" (driver {d})"))
                .unwrap_or_default();
            println!("GPU: {} [{:?}]{drv}", gpu.name, gpu.vendor);
        }
    }
    println!(
        "FFmpeg: {} ({})",
        if caps.ffmpeg_available {
            caps.ffmpeg_version.as_str()
        } else {
            "NOT FOUND"
        },
        caps.ffmpeg_path
    );
    println!(
        "ffprobe: {} ({})",
        if caps.ffprobe_available {
            "available"
        } else {
            "NOT FOUND"
        },
        caps.ffprobe_path
    );
    println!("Cache hit: {}", caps.cache_hit);
    let working: Vec<&str> = caps
        .encoders
        .values()
        .filter(|e| e.available)
        .map(|e| e.id.as_str())
        .collect();
    println!(
        "Working encoders ({}): {}",
        working.len(),
        if working.is_empty() {
            "none".to_string()
        } else {
            working.join(", ")
        }
    );
}

#[tokio::main]
async fn main() {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(a) => a,
        Err(err) => {
            eprintln!("error: {err}");
            std::process::exit(1);
        }
    };

    if args.help {
        print_help();
        return;
    }

    if args.version {
        println!("under20mb-cli {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let caps = if args.redetect {
        redetect_hardware_capabilities(DetectOptions::default()).await
    } else {
        detect_hardware_capabilities(DetectOptions::default()).await
    };

    if args.detect || args.redetect {
        if args.json {
            match serde_json::to_string_pretty(&caps) {
                Ok(json) => println!("{json}"),
                Err(e) => {
                    eprintln!("error: failed to serialize capabilities: {e}");
                    std::process::exit(1);
                }
            }
        } else {
            print_capabilities_text(&caps);
        }
        if args.files.is_empty() {
            return;
        }
    }

    if args.files.is_empty() {
        eprintln!("error: no input files provided. Run with --help for usage.");
        std::process::exit(1);
    }

    let target_bytes = mb_to_decimal_bytes(args.target_mb);
    let advanced = AdvancedOptions {
        codec_override: args.codec.clone(),
        max_height: args.max_height,
        max_fps: args.max_fps,
        output_dir: args.out_dir.clone(),
        allow_skip_if_under_limit: !args.no_skip,
        ..AdvancedOptions::default()
    };

    if let Some(ref out_dir) = advanced.output_dir {
        if !out_dir.trim().is_empty() {
            if let Err(e) = std::fs::create_dir_all(out_dir) {
                eprintln!("error: failed to create output dir '{out_dir}': {e}");
                std::process::exit(1);
            }
        }
    }

    let mut results: Vec<CliFileResult> = Vec::with_capacity(args.files.len());
    let mut had_failure = false;

    for input_path in &args.files {
        if !Path::new(input_path).is_file() {
            had_failure = true;
            let res = CliFileResult {
                input_path: input_path.clone(),
                output_path: None,
                category: FileCategory::Other,
                status: "error".to_string(),
                original_size_bytes: 0,
                output_size_bytes: None,
                saved_bytes: None,
                saved_percent: None,
                target_bytes,
                under_target: false,
                encoder_used: None,
                encoder_reason: None,
                compatibility_note: None,
                warning_message: None,
                error_message: Some(format!("File not found: {input_path}")),
                attempts: None,
            };
            if !args.json {
                eprintln!("[ERROR] {input_path}: file not found");
            }
            results.push(res);
            continue;
        }

        let media = probe_file(input_path, &caps.ffprobe_path).await;
        let plan = compute_compression_plan(&PlanInput {
            capabilities: &caps,
            media: &media,
            target_bytes,
            profile: args.profile,
            advanced: &advanced,
        });

        if let Some(reason) = plan.skip_reason {
            if !args.json {
                println!(
                    "[SKIP] {} ({}) — {reason}",
                    media.file_name,
                    format_mb(media.size_bytes)
                );
            }
            results.push(CliFileResult {
                input_path: input_path.clone(),
                output_path: Some(input_path.clone()),
                category: media.category,
                status: "skipped".to_string(),
                original_size_bytes: media.size_bytes,
                output_size_bytes: Some(media.size_bytes),
                saved_bytes: Some(0),
                saved_percent: Some(0.0),
                target_bytes,
                under_target: true,
                encoder_used: None,
                encoder_reason: None,
                compatibility_note: None,
                warning_message: Some(reason),
                error_message: None,
                attempts: Some(0),
            });
            continue;
        }

        if media.category != FileCategory::Other
            && media.category != FileCategory::Archive
            && (!caps.ffmpeg_available || !caps.ffprobe_available)
        {
            had_failure = true;
            let msg = "FFmpeg / ffprobe not found on PATH or bundled bin directory.".to_string();
            if !args.json {
                eprintln!("[ERROR] {}: {msg}", media.file_name);
            }
            results.push(CliFileResult {
                input_path: input_path.clone(),
                output_path: None,
                category: media.category,
                status: "error".to_string(),
                original_size_bytes: media.size_bytes,
                output_size_bytes: None,
                saved_bytes: None,
                saved_percent: None,
                target_bytes,
                under_target: false,
                encoder_used: None,
                encoder_reason: None,
                compatibility_note: None,
                warning_message: None,
                error_message: Some(msg),
                attempts: None,
            });
            continue;
        }

        let job_id = uuid::Uuid::new_v4().to_string();
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let json_mode = args.json;
        let last_pct = Arc::new(Mutex::new(-10i32));
        let file_label = media.file_name.clone();
        let on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync> = Arc::new(move |evt| {
            if json_mode {
                return;
            }
            let bucket = (evt.percent / 20.0).floor() as i32;
            let mut prev = last_pct.lock().unwrap();
            if bucket != *prev {
                *prev = bucket;
                let phase = evt.phase_label.as_deref().unwrap_or("Working");
                eprintln!("  {file_label}: {phase} ({:.0}%)", evt.percent);
            }
        });

        let cli_res = match media.category {
            FileCategory::Video => {
                let res = compress_video(VideoCompressRequest {
                    job_id: &job_id,
                    input_path,
                    media: &media,
                    target_bytes,
                    profile: args.profile,
                    advanced: &advanced,
                    capabilities: &caps,
                    cancel: cancel_rx,
                    on_progress,
                })
                .await;
                let ok = res.success && res.under_target;
                let (saved_b, saved_p) = if ok {
                    let (b, p) = compute_savings(media.size_bytes, res.output_size_bytes);
                    (Some(b), Some(p))
                } else {
                    (None, None)
                };
                CliFileResult {
                    input_path: input_path.clone(),
                    output_path: res.output_path.map(|p: PathBuf| p.to_string_lossy().to_string()),
                    category: media.category,
                    status: if ok { "completed" } else { "error" }.to_string(),
                    original_size_bytes: media.size_bytes,
                    output_size_bytes: (res.output_size_bytes > 0).then_some(res.output_size_bytes),
                    saved_bytes: saved_b,
                    saved_percent: saved_p,
                    target_bytes,
                    under_target: res.under_target,
                    encoder_used: Some(res.encoder_used.as_str().to_string()),
                    encoder_reason: Some(res.encoder_reason),
                    compatibility_note: res.compatibility_note,
                    warning_message: res.warning_message,
                    error_message: res.error_message,
                    attempts: Some(res.attempt),
                }
            }
            FileCategory::Image => {
                let res = compress_image(
                    &job_id,
                    input_path,
                    &media,
                    target_bytes,
                    args.profile,
                    &advanced,
                    &caps,
                    cancel_rx,
                    on_progress,
                )
                .await;
                map_file_result(input_path, media.category, media.size_bytes, target_bytes, res)
            }
            FileCategory::Audio => {
                let res = compress_audio(
                    &job_id,
                    input_path,
                    &media,
                    target_bytes,
                    args.profile,
                    &advanced,
                    &caps,
                    cancel_rx,
                    on_progress,
                )
                .await;
                map_file_result(input_path, media.category, media.size_bytes, target_bytes, res)
            }
            FileCategory::Archive | FileCategory::Other => {
                let res = compress_general_file(
                    &job_id,
                    input_path,
                    target_bytes,
                    &advanced,
                    cancel_rx,
                    on_progress,
                )
                .await;
                map_file_result(input_path, media.category, media.size_bytes, target_bytes, res)
            }
        };

        if cli_res.status != "completed" && cli_res.status != "skipped" {
            had_failure = true;
        }

        if !args.json {
            match cli_res.status.as_str() {
                "completed" => {
                    println!(
                        "[OK] {} -> {} ({} -> {}, -{:.1}%, via {})",
                        media.file_name,
                        cli_res.output_path.as_deref().unwrap_or(""),
                        format_mb(cli_res.original_size_bytes),
                        format_mb(cli_res.output_size_bytes.unwrap_or(0)),
                        cli_res.saved_percent.unwrap_or(0.0),
                        cli_res.encoder_used.as_deref().unwrap_or("unknown"),
                    );
                    if let Some(ref note) = cli_res.compatibility_note {
                        println!("     note: {note}");
                    }
                    if let Some(ref warn) = cli_res.warning_message {
                        println!("     warning: {warn}");
                    }
                }
                "warning" => {
                    eprintln!(
                        "[WARN] {}: {}",
                        media.file_name,
                        cli_res.warning_message.as_deref().unwrap_or("over target limit")
                    );
                }
                _ => {
                    eprintln!(
                        "[ERROR] {}: {}",
                        media.file_name,
                        cli_res.error_message.as_deref().unwrap_or("compression failed")
                    );
                }
            }
        }

        results.push(cli_res);
    }

    if args.json {
        let output = if results.len() == 1 {
            serde_json::to_string_pretty(&results[0])
        } else {
            serde_json::to_string_pretty(&results)
        };
        match output {
            Ok(json) => println!("{json}"),
            Err(e) => {
                eprintln!("error: failed to serialize results: {e}");
                std::process::exit(1);
            }
        }
    }

    if had_failure {
        std::process::exit(1);
    }
}

fn map_file_result(
    input_path: &str,
    category: FileCategory,
    orig_bytes: u64,
    target_bytes: u64,
    res: under20mb_lib::files::FileCompressResult,
) -> CliFileResult {
    let status = if res.success && res.under_target {
        "completed"
    } else if res.warning {
        "warning"
    } else {
        "error"
    };
    let (saved_b, saved_p) = if res.output_size_bytes > 0 {
        let (b, p) = compute_savings(orig_bytes, res.output_size_bytes);
        (Some(b), Some(p))
    } else {
        (None, None)
    };
    CliFileResult {
        input_path: input_path.to_string(),
        output_path: res.output_path.map(|p| p.to_string_lossy().to_string()),
        category,
        status: status.to_string(),
        original_size_bytes: orig_bytes,
        output_size_bytes: (res.output_size_bytes > 0).then_some(res.output_size_bytes),
        saved_bytes: saved_b,
        saved_percent: saved_p,
        target_bytes,
        under_target: res.under_target,
        encoder_used: Some(res.encoder_used),
        encoder_reason: (!res.encoder_reason.is_empty()).then_some(res.encoder_reason),
        compatibility_note: None,
        warning_message: res.warning_message,
        error_message: res.error_message,
        attempts: None,
    }
}
