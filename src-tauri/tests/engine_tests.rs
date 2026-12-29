use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use under20mb_lib::binaries::{resolve_binary_candidates, BinaryKind};
use under20mb_lib::compression_planner::{
    compute_audio_budget, compute_compression_plan, compute_retry_video_kbps, PlanInput,
};
use under20mb_lib::encoder_selector::{select_encoder, SelectEncoderInput};
use under20mb_lib::files::compress_general_file;
use under20mb_lib::hardware_detector::{
    build_probe_args, detect_hardware_capabilities, parse_encoders_output, parse_ffmpeg_version,
    parse_linux_gpus, parse_mac_gpus, parse_windows_gpus, BoxFuture, CacheStore, CommandOutput,
    CommandRunner, DetectOptions, SystemInfo, CACHE_TTL_MS,
};
use under20mb_lib::probe::probe_file;
use under20mb_lib::types::{
    create_empty_encoders_map, mb_to_decimal_bytes, AdvancedOptions, AppSettingsPatch,
    AudioEncoderId, CompressionProfile, ConcreteCodecFamily, CpuInfo, EncoderId, FileCategory,
    GpuInfo, GpuVendor, HardwareCapabilities, HwVendor, MediaProbeInfo, ProgressEvent,
};
use under20mb_lib::utils::{run_process, safe_remove_file};
use under20mb_lib::video::{build_encoder_args, compress_video, VideoCompressRequest};

fn make_mock_caps(
    os: &str,
    threads: usize,
    gpu_vendor: GpuVendor,
    gpu_name: &str,
    hw_vendor: HwVendor,
    available_encoders: &[EncoderId],
) -> HardwareCapabilities {
    let mut encoders = create_empty_encoders_map();
    for &id in available_encoders {
        if let Some(entry) = encoders.get_mut(id.as_str()) {
            entry.listed = true;
            entry.available = true;
            entry.probe_ms = Some(12);
        }
    }
    let available_hw_codecs: Vec<ConcreteCodecFamily> = {
        let mut list = Vec::new();
        for &id in available_encoders {
            if id.vendor() != HwVendor::Cpu && !list.contains(&id.codec_family()) {
                list.push(id.codec_family());
            }
        }
        list
    };
    HardwareCapabilities {
        os: os.to_string(),
        arch: if os == "darwin" { "arm64" } else { "x64" }.to_string(),
        os_release: "test".to_string(),
        cpu: CpuInfo {
            model: "Mock CPU".to_string(),
            threads,
        },
        total_mem_bytes: 32 * 1024 * 1024 * 1024,
        gpus: if gpu_vendor == GpuVendor::Unknown {
            vec![]
        } else {
            vec![GpuInfo {
                name: gpu_name.to_string(),
                vendor: gpu_vendor,
                driver_version: Some("1.0".to_string()),
                render_node: if os == "linux" {
                    Some("/dev/dri/renderD128".to_string())
                } else {
                    None
                },
            }]
        },
        ffmpeg_path: "ffmpeg".to_string(),
        ffprobe_path: "ffprobe".to_string(),
        ffmpeg_version: "2026-06-30".to_string(),
        ffmpeg_available: true,
        ffprobe_available: true,
        vaapi_render_node: if os == "linux" {
            Some("/dev/dri/renderD128".to_string())
        } else {
            None
        },
        encoders,
        detected_at: chrono::Utc::now().to_rfc3339(),
        cache_hit: false,
        cache_key: "mock".to_string(),
        primary_gpu_vendor: hw_vendor,
        primary_gpu_name: (!gpu_name.is_empty()).then(|| gpu_name.to_string()),
        has_hardware_encoding: !available_hw_codecs.is_empty(),
        available_hw_codecs,
    }
}

fn mock_nvidia_rtx40_win() -> HardwareCapabilities {
    make_mock_caps(
        "win32",
        16,
        GpuVendor::Nvidia,
        "NVIDIA GeForce RTX 4080",
        HwVendor::Nvidia,
        &[
            EncoderId::H264Nvenc,
            EncoderId::HevcNvenc,
            EncoderId::Av1Nvenc,
            EncoderId::Libx264,
            EncoderId::Libx265,
            EncoderId::Libsvtav1,
        ],
    )
}

fn mock_amd_rx7900xt_win() -> HardwareCapabilities {
    make_mock_caps(
        "win32",
        16,
        GpuVendor::Amd,
        "AMD Radeon RX 7900 XT",
        HwVendor::Amd,
        &[
            EncoderId::H264Amf,
            EncoderId::HevcAmf,
            EncoderId::Av1Amf,
            EncoderId::Libx264,
            EncoderId::Libx265,
            EncoderId::Libsvtav1,
        ],
    )
}

fn mock_intel_arc_win() -> HardwareCapabilities {
    make_mock_caps(
        "win32",
        12,
        GpuVendor::Intel,
        "Intel Arc A770",
        HwVendor::Intel,
        &[
            EncoderId::H264Qsv,
            EncoderId::HevcQsv,
            EncoderId::Av1Qsv,
            EncoderId::Libx264,
            EncoderId::Libx265,
            EncoderId::Libsvtav1,
        ],
    )
}

fn mock_apple_m3_mac() -> HardwareCapabilities {
    make_mock_caps(
        "darwin",
        12,
        GpuVendor::Apple,
        "Apple M3 Pro",
        HwVendor::Apple,
        &[
            EncoderId::H264Videotoolbox,
            EncoderId::HevcVideotoolbox,
            EncoderId::Libx264,
            EncoderId::Libx265,
            EncoderId::Libsvtav1,
        ],
    )
}

fn mock_linux_vaapi() -> HardwareCapabilities {
    make_mock_caps(
        "linux",
        8,
        GpuVendor::Amd,
        "AMD Radeon RX 7800 XT (VAAPI)",
        HwVendor::Vaapi,
        &[
            EncoderId::H264Vaapi,
            EncoderId::HevcVaapi,
            EncoderId::Av1Vaapi,
            EncoderId::Libx264,
            EncoderId::Libx265,
            EncoderId::Libsvtav1,
        ],
    )
}

fn mock_cpu_only() -> HardwareCapabilities {
    make_mock_caps(
        "win32",
        2,
        GpuVendor::Unknown,
        "",
        HwVendor::Cpu,
        &[EncoderId::Libx264, EncoderId::Libx265],
    )
}

fn make_video_media(duration_sec: f64, width: u32, height: u32, fps: f64, has_audio: bool) -> MediaProbeInfo {
    MediaProbeInfo {
        path: "clip.mp4".to_string(),
        file_name: "clip.mp4".to_string(),
        extension: ".mp4".to_string(),
        size_bytes: 80_000_000,
        category: FileCategory::Video,
        duration_sec: Some(duration_sec),
        width: Some(width),
        height: Some(height),
        fps: Some(fps),
        bitrate_kbps: Some(12_000),
        has_audio: Some(has_audio),
        audio_codec: has_audio.then(|| "aac".to_string()),
        audio_bitrate_kbps: has_audio.then_some(192),
        audio_channels: has_audio.then_some(2),
        audio_sample_rate: has_audio.then_some(48_000),
        video_codec: Some("h264".to_string()),
        pix_fmt: Some("yuv420p".to_string()),
        has_alpha: Some(false),
        is_animated: Some(false),
        format_name: Some("mov,mp4,m4a".to_string()),
    }
}

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "under20mb-test-{tag}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

// =========================================================================
// 1. Encoder selector across all 6 mocked HW profiles + overrides + fallbacks
// =========================================================================

#[test]
fn encoder_selector_covers_all_six_profiles_and_overrides() {
    let short_media = make_video_media(15.0, 1920, 1080, 60.0, true);
    let long_media = make_video_media(300.0, 1920, 1080, 60.0, true);
    let profiles: Vec<(&str, HardwareCapabilities, EncoderId, EncoderId)> = vec![
        ("NVIDIA_RTX40_WIN", mock_nvidia_rtx40_win(), EncoderId::H264Nvenc, EncoderId::Av1Nvenc),
        ("AMD_RX7900XT_WIN", mock_amd_rx7900xt_win(), EncoderId::H264Amf, EncoderId::Av1Amf),
        ("INTEL_ARC_WIN", mock_intel_arc_win(), EncoderId::H264Qsv, EncoderId::Av1Qsv),
        ("APPLE_M3_MAC", mock_apple_m3_mac(), EncoderId::H264Videotoolbox, EncoderId::HevcVideotoolbox),
        ("LINUX_VAAPI", mock_linux_vaapi(), EncoderId::H264Vaapi, EncoderId::Av1Vaapi),
        ("CPU_ONLY", mock_cpu_only(), EncoderId::Libx264, EncoderId::Libx264),
    ];

    for (name, caps, expected_fast_h264, expected_tight_hw) in profiles {
        // Discord profile always uses libx264 2-pass for normal clips
        let discord = select_encoder(&SelectEncoderInput {
            capabilities: &caps,
            media: &short_media,
            target_bytes: mb_to_decimal_bytes(20.0),
            profile: CompressionProfile::Discord,
            codec_override: "auto",
            strict_apple_compat: false,
        });
        assert_eq!(discord.video_encoder, EncoderId::Libx264, "{name} discord");
        assert_eq!(discord.passes, 2, "{name} discord passes");
        assert_eq!(discord.audio_encoder, AudioEncoderId::Aac, "{name} discord audio");

        // GPU profile on generous short clip chooses fastest HW H.264 (or CPU fallback)
        let gpu_short = select_encoder(&SelectEncoderInput {
            capabilities: &caps,
            media: &short_media,
            target_bytes: mb_to_decimal_bytes(20.0),
            profile: CompressionProfile::Gpu,
            codec_override: "auto",
            strict_apple_compat: false,
        });
        assert_eq!(gpu_short.video_encoder, expected_fast_h264, "{name} gpu short");
        if name == "CPU_ONLY" {
            assert!(gpu_short.fallback_used, "CPU_ONLY should mark fallback_used");
            assert!(gpu_short.reason.to_ascii_lowercase().contains("falling back"));
        } else {
            assert!(!gpu_short.fallback_used, "{name} should use hardware");
        }

        // GPU profile on tight long clip picks AV1 (or HEVC on Apple M3, libx264 on CPU_ONLY)
        let gpu_tight = select_encoder(&SelectEncoderInput {
            capabilities: &caps,
            media: &long_media,
            target_bytes: mb_to_decimal_bytes(10.0),
            profile: CompressionProfile::Gpu,
            codec_override: "auto",
            strict_apple_compat: false,
        });
        assert_eq!(gpu_tight.video_encoder, expected_tight_hw, "{name} gpu tight");

        // Quality profile uses SVT-AV1 where available, else libx265
        let quality = select_encoder(&SelectEncoderInput {
            capabilities: &caps,
            media: &short_media,
            target_bytes: mb_to_decimal_bytes(20.0),
            profile: CompressionProfile::Quality,
            codec_override: "auto",
            strict_apple_compat: false,
        });
        if caps.is_encoder_available(EncoderId::Libsvtav1) {
            assert_eq!(quality.video_encoder, EncoderId::Libsvtav1, "{name} quality");
            assert_eq!(quality.audio_encoder, AudioEncoderId::Libopus, "{name} quality opus");
        } else {
            assert_eq!(quality.video_encoder, EncoderId::Libx265, "{name} quality fallback hevc");
        }
    }

    // Strict Apple compat switches AV1 audio to AAC
    let amd = mock_amd_rx7900xt_win();
    let apple_compat = select_encoder(&SelectEncoderInput {
        capabilities: &amd,
        media: &short_media,
        target_bytes: mb_to_decimal_bytes(20.0),
        profile: CompressionProfile::Quality,
        codec_override: "auto",
        strict_apple_compat: true,
    });
    assert_eq!(apple_compat.video_encoder, EncoderId::Libsvtav1);
    assert_eq!(apple_compat.audio_encoder, AudioEncoderId::Aac);

    // Explicit manual override when available
    let manual = select_encoder(&SelectEncoderInput {
        capabilities: &amd,
        media: &short_media,
        target_bytes: mb_to_decimal_bytes(20.0),
        profile: CompressionProfile::Discord,
        codec_override: "hevc_amf",
        strict_apple_compat: false,
    });
    assert_eq!(manual.video_encoder, EncoderId::HevcAmf);
    assert!(!manual.fallback_used);

    // Unavailable manual override sets fallback_used + clear reason
    let fallback = select_encoder(&SelectEncoderInput {
        capabilities: &amd,
        media: &short_media,
        target_bytes: mb_to_decimal_bytes(20.0),
        profile: CompressionProfile::Discord,
        codec_override: "h264_nvenc",
        strict_apple_compat: false,
    });
    assert!(fallback.fallback_used);
    assert_eq!(fallback.video_encoder, EncoderId::Libx264);
    assert!(fallback.reason.contains("h264_nvenc"));
}

// =========================================================================
// 2. BPPF planner, adaptive audio tiers, and retry convergence math
// =========================================================================

#[test]
fn bppf_planner_scales_across_durations_targets_and_retries() {
    let caps = mock_amd_rx7900xt_win();
    let adv = AdvancedOptions::default();

    for target_mb in [10.0, 20.0] {
        let target_bytes = mb_to_decimal_bytes(target_mb);
        let mut prev_video_kbps = u64::MAX;
        let mut prev_height = u32::MAX;

        for duration in [10.0, 60.0, 300.0, 900.0] {
            let media = make_video_media(duration, 1920, 1080, 60.0, true);
            let plan = compute_compression_plan(&PlanInput {
                capabilities: &caps,
                media: &media,
                target_bytes,
                profile: CompressionProfile::Discord,
                advanced: &adv,
            });
            assert!(plan.video_kbps > 0);
            assert!(plan.video_kbps <= prev_video_kbps, "longer duration must lower bitrate");
            assert!(plan.height <= prev_height, "resolution ladder must never upscale on longer video");
            assert_eq!(plan.width % 2, 0);
            assert_eq!(plan.height % 2, 0);

            if duration == 10.0 {
                assert_eq!(plan.height, 1080, "10s clip should stay 1080p");
            }
            if duration == 900.0 && target_mb == 10.0 {
                assert!(plan.height <= 480, "15min @ 10MB should step down resolution");
                assert!(plan.audio_kbps <= 48, "15min @ 10MB should drop audio bitrate");
            }

            prev_video_kbps = plan.video_kbps;
            prev_height = plan.height;
        }
    }

    // Adaptive audio tiers
    assert_eq!(compute_audio_budget(2000.0, true, AudioEncoderId::Aac, None, None), (128, 2));
    assert_eq!(compute_audio_budget(2000.0, true, AudioEncoderId::Libopus, None, None), (96, 2));
    assert_eq!(compute_audio_budget(800.0, true, AudioEncoderId::Aac, None, None), (96, 2));
    assert_eq!(compute_audio_budget(500.0, true, AudioEncoderId::Aac, None, None), (64, 2));
    assert_eq!(compute_audio_budget(250.0, true, AudioEncoderId::Aac, None, None), (48, 1));
    assert_eq!(compute_audio_budget(150.0, true, AudioEncoderId::Libopus, None, None), (24, 1));
    assert_eq!(compute_audio_budget(1500.0, false, AudioEncoderId::Aac, None, None), (0, 0));

    // Retry convergence math strictly reduces bitrate & clamps ratio in [0.25, 0.90]
    let target = 20_000_000u64;
    let slight_overshoot = compute_retry_video_kbps(2000, 20_500_000, target);
    assert!(slight_overshoot <= 1800, "should cap at 0.90x");
    let huge_overshoot = compute_retry_video_kbps(2000, 120_000_000, target);
    assert_eq!(huge_overshoot, 500, "should floor ratio at 0.25x");
    let zero_actual = compute_retry_video_kbps(1000, 0, target);
    assert_eq!(zero_actual, 850);

    // Double-option JSON patch clears optional fields on explicit null and leaves omitted alone
    let patch: AppSettingsPatch = serde_json::from_str(
        r#"{"advancedOptions":{"maxHeight":null,"codecOverride":"av1"}}"#,
    )
    .expect("parse patch");
    let adv_patch = patch.advanced_options.unwrap();
    assert_eq!(adv_patch.max_height, Some(None));
    assert_eq!(adv_patch.max_fps, None);
    assert_eq!(adv_patch.codec_override.as_deref(), Some("av1"));
}

// =========================================================================
// 3. Hardware detector parsers, cache TTL/invalidation, timeout, AMF flags
// =========================================================================

struct MockRunner {
    ffmpeg_version: String,
    encoders_stdout: String,
    timeout_encoder: Option<String>,
    calls: Arc<Mutex<Vec<String>>>,
}

impl CommandRunner for MockRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        _timeout_ms: Option<u64>,
    ) -> BoxFuture<'a, CommandOutput> {
        let joined = format!("{program} {}", args.join(" "));
        self.calls.lock().unwrap().push(joined.clone());
        let ver = self.ffmpeg_version.clone();
        let enc_list = self.encoders_stdout.clone();
        let timeout_enc = self.timeout_encoder.clone();
        let args_owned = args.to_vec();
        let prog = program.to_string();

        Box::pin(async move {
            if args_owned.iter().any(|a| a == "-version") {
                return CommandOutput {
                    code: 0,
                    stdout: format!("{prog} version {ver} Copyright (c) FFmpeg"),
                    stderr: String::new(),
                    timed_out: false,
                };
            }
            if args_owned.iter().any(|a| a == "-encoders") {
                return CommandOutput {
                    code: 0,
                    stdout: enc_list,
                    stderr: String::new(),
                    timed_out: false,
                };
            }
            if prog == "powershell" {
                return CommandOutput {
                    code: 0,
                    stdout: r#"{"Name":"AMD Radeon RX 7900 XT","DriverVersion":"32.0.1"}"#
                        .to_string(),
                    stderr: String::new(),
                    timed_out: false,
                };
            }
            if let Some(ref te) = timeout_enc {
                if args_owned.iter().any(|a| a == te) {
                    return CommandOutput {
                        code: -1,
                        stdout: String::new(),
                        stderr: String::new(),
                        timed_out: true,
                    };
                }
            }
            CommandOutput {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
            }
        })
    }
}

#[derive(Default)]
struct MemoryCache(Mutex<Option<HardwareCapabilities>>);

impl CacheStore for MemoryCache {
    fn read(&self) -> Option<HardwareCapabilities> {
        self.0.lock().unwrap().clone()
    }
    fn write(&self, caps: &HardwareCapabilities) {
        *self.0.lock().unwrap() = Some(caps.clone());
    }
}

#[test]
fn hardware_parsers_and_amf_flags_are_strict() {
    assert_eq!(
        parse_ffmpeg_version("ffmpeg version 2026-06-30-git-abc full_build"),
        "2026-06-30-git-abc"
    );
    let enc_set = parse_encoders_output(
        " V....D libx264  H.264\n V....D h264_amf AMD\n A....D libopus Opus\n ------ header\n",
    );
    assert!(enc_set.contains("libx264"));
    assert!(enc_set.contains("h264_amf"));
    assert!(enc_set.contains("libopus"));

    let win = parse_windows_gpus(r#"[{"Name":"AMD Radeon RX 7900 XT","DriverVersion":"32.0"}]"#);
    assert_eq!(win.len(), 1);
    assert_eq!(win[0].vendor, GpuVendor::Amd);

    let mac = parse_mac_gpus(
        r#"{"SPDisplaysDataType":[{"sppci_model":"Apple M3 Max","spdisplays_vendor":"sppci_vendor_Apple"}]}"#,
    );
    assert_eq!(mac[0].vendor, GpuVendor::Apple);

    let linux = parse_linux_gpus(
        "03:00.0 VGA compatible controller: Intel Corporation Arc A770",
        &["/dev/dri/renderD128".to_string()],
    );
    assert_eq!(linux[0].vendor, GpuVendor::Intel);
    assert_eq!(linux[0].render_node.as_deref(), Some("/dev/dri/renderD128"));

    // AMF probe and encode args must NEVER contain hqcbr or high_quality
    for enc in [EncoderId::H264Amf, EncoderId::HevcAmf, EncoderId::Av1Amf] {
        let probe_args = build_probe_args(enc, None);
        assert!(!probe_args.iter().any(|a| a == "hqcbr" || a == "high_quality"));
        assert!(probe_args.iter().any(|a| a == "vbr_peak"));

        let caps = mock_amd_rx7900xt_win();
        let media = make_video_media(20.0, 1920, 1080, 60.0, true);
        let mut plan = compute_compression_plan(&PlanInput {
            capabilities: &caps,
            media: &media,
            target_bytes: mb_to_decimal_bytes(20.0),
            profile: CompressionProfile::Gpu,
            advanced: &AdvancedOptions::default(),
        });
        plan.encoder_selection.video_encoder = enc;
        for cbr in [false, true] {
            let args = build_encoder_args(&plan, None, Path::new("C:/tmp/log"), cbr);
            assert!(
                !args.iter().any(|a| a == "hqcbr" || a == "high_quality"),
                "AMF args must not contain hqcbr or high_quality"
            );
        }
    }

    // Bundled binary fallback appears after system PATH candidate
    let dir = temp_test_dir("bundled");
    let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let bundled = dir.join(exe_name);
    std::fs::write(&bundled, b"").unwrap();
    let candidates = resolve_binary_candidates(BinaryKind::Ffmpeg, None, Some(&dir));
    assert!(candidates.contains(&"ffmpeg".to_string()));
    assert!(candidates.contains(&bundled.to_string_lossy().to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn hardware_detector_cache_hit_invalidation_ttl_and_timeout() {
    let cache = Arc::new(MemoryCache::default());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let encoders_stdout = " V....D h264_amf AMD\n V....D hevc_amf AMD\n V....D libx264 x264\n".to_string();
    let base_now = 1_760_000_000_000i64;
    let make_sys = |now_ms: i64| SystemInfo {
        platform: "win32".to_string(),
        arch: "x64".to_string(),
        os_release: "11".to_string(),
        cpu_model: "Ryzen".to_string(),
        cpu_threads: 16,
        total_mem_bytes: 32_000_000_000,
        dri_render_nodes: vec![],
        now_ms,
    };

    // 1. Cold detect with timeout on hevc_amf
    let runner1 = Arc::new(MockRunner {
        ffmpeg_version: "2026-06-30".to_string(),
        encoders_stdout: encoders_stdout.clone(),
        timeout_encoder: Some("hevc_amf".to_string()),
        calls: Arc::clone(&calls),
    });
    let caps1 = detect_hardware_capabilities(DetectOptions {
        runner: Some(runner1),
        cache_store: Some(cache.clone()),
        system: Some(make_sys(base_now)),
        probe_timeout_ms: 500,
        ..Default::default()
    })
    .await;
    assert!(!caps1.cache_hit);
    assert!(caps1.is_encoder_available(EncoderId::H264Amf));
    assert!(!caps1.is_encoder_available(EncoderId::HevcAmf));
    assert!(caps1
        .encoder(EncoderId::HevcAmf)
        .and_then(|e| e.error.as_deref())
        .unwrap_or("")
        .contains("timed out"));

    // 2. Cache hit with same FFmpeg version & fresh timestamp
    let runner2 = Arc::new(MockRunner {
        ffmpeg_version: "2026-06-30".to_string(),
        encoders_stdout: encoders_stdout.clone(),
        timeout_encoder: None,
        calls: Arc::clone(&calls),
    });
    let caps2 = detect_hardware_capabilities(DetectOptions {
        runner: Some(runner2),
        cache_store: Some(cache.clone()),
        system: Some(make_sys(base_now + 60_000)),
        ..Default::default()
    })
    .await;
    assert!(caps2.cache_hit);

    // 3. FFmpeg version change invalidates cache
    let runner3 = Arc::new(MockRunner {
        ffmpeg_version: "2026-07-01".to_string(),
        encoders_stdout: encoders_stdout.clone(),
        timeout_encoder: None,
        calls: Arc::clone(&calls),
    });
    let caps3 = detect_hardware_capabilities(DetectOptions {
        runner: Some(runner3),
        cache_store: Some(cache.clone()),
        system: Some(make_sys(base_now + 120_000)),
        ..Default::default()
    })
    .await;
    assert!(!caps3.cache_hit);
    assert!(caps3.is_encoder_available(EncoderId::HevcAmf));

    // 4. TTL expiry invalidates cache
    let runner4 = Arc::new(MockRunner {
        ffmpeg_version: "2026-07-01".to_string(),
        encoders_stdout,
        timeout_encoder: None,
        calls: Arc::clone(&calls),
    });
    let caps4 = detect_hardware_capabilities(DetectOptions {
        runner: Some(runner4),
        cache_store: Some(cache),
        system: Some(make_sys(base_now + CACHE_TTL_MS + 1_000_000)),
        ..Default::default()
    })
    .await;
    assert!(!caps4.cache_hit);
}

// =========================================================================
// 4. Native Rust ZIP compression (compressible AND incompressible warning)
// =========================================================================

#[tokio::test]
async fn native_zip_compresses_text_and_warns_on_incompressible() {
    let dir = temp_test_dir("zip");
    let text_path = dir.join("repetitive.txt");
    let mut big_text = Vec::with_capacity(600_000);
    for _ in 0..10_000 {
        big_text.extend_from_slice(b"under20MB compressible test payload line 1234567890\n");
    }
    std::fs::write(&text_path, &big_text).unwrap();

    let adv = AdvancedOptions {
        output_dir: Some(dir.to_string_lossy().to_string()),
        ..AdvancedOptions::default()
    };
    let (_tx, rx) = watch::channel(false);
    let noop: Arc<dyn Fn(ProgressEvent) + Send + Sync> = Arc::new(|_| {});

    let ok_res = compress_general_file(
        "zip-ok",
        &text_path.to_string_lossy(),
        100_000,
        &adv,
        rx.clone(),
        noop.clone(),
    )
    .await;
    assert!(ok_res.success);
    assert!(ok_res.under_target);
    let out_zip = ok_res.output_path.expect("zip output path");
    assert!(out_zip.is_file());
    assert!(ok_res.output_size_bytes < 100_000);
    assert!(ok_res.output_size_bytes < big_text.len() as u64 / 10);

    // Deterministic pseudo-random incompressible data
    let rand_path = dir.join("random.bin");
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut noise = vec![0u8; 300_000];
    for b in &mut noise {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        *b = (x & 0xFF) as u8;
    }
    std::fs::write(&rand_path, &noise).unwrap();

    let warn_res = compress_general_file(
        "zip-warn",
        &rand_path.to_string_lossy(),
        150_000,
        &adv,
        rx,
        noop,
    )
    .await;
    assert!(!warn_res.success);
    assert!(warn_res.warning);
    assert!(!warn_res.under_target);
    assert!(warn_res.output_path.is_none());
    assert!(warn_res
        .warning_message
        .as_deref()
        .unwrap_or("")
        .contains("Incompressible"));

    let _ = std::fs::remove_dir_all(&dir);
}

// =========================================================================
// 5. Live AMD RX 7900 XT smoke test + real synthetic 1s libx264 2-pass < 250KB
// =========================================================================

#[tokio::test]
async fn live_hardware_detection_and_synthetic_libx264_two_pass() {
    let dir = temp_test_dir("live-video");
    let caps = detect_hardware_capabilities(DetectOptions {
        cache_dir: Some(dir.clone()),
        force_redetect: true,
        ..Default::default()
    })
    .await;

    if !caps.ffmpeg_available || !caps.ffprobe_available {
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    assert!(caps.is_encoder_available(EncoderId::Libx264));

    // Confirm AMD AMF detection on this RX 7900 XT dev box
    if caps.gpus.iter().any(|g| g.name.contains("7900 XT")) {
        assert!(caps.has_hardware_encoding, "RX 7900 XT should detect working AMF encoding");
        assert!(caps.is_encoder_available(EncoderId::H264Amf), "h264_amf should be available on RX 7900 XT");
    }

    // Generate a 1-second synthetic high-motion test clip (> 300 KB so it isn't skipped)
    let src_mp4 = dir.join("synthetic_src.mp4");
    let gen_args = vec![
        "-y".to_string(),
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-f".to_string(),
        "lavfi".to_string(),
        "-i".to_string(),
        "testsrc2=size=1280x720:rate=30:duration=1".to_string(),
        "-c:v".to_string(),
        "libx264".to_string(),
        "-crf".to_string(),
        "8".to_string(),
        "-pix_fmt".to_string(),
        "yuv420p".to_string(),
        src_mp4.to_string_lossy().to_string(),
    ];
    let gen_res = run_process(&caps.ffmpeg_path, &gen_args, Some(30_000), None, None).await;
    assert_eq!(gen_res.code, 0, "generate synthetic clip: {}", gen_res.stderr);

    let media = probe_file(&src_mp4.to_string_lossy(), &caps.ffprobe_path).await;
    assert_eq!(media.category, FileCategory::Video);
    assert!(media.size_bytes > 0);

    let target_bytes = 250_000u64;
    let adv = AdvancedOptions {
        output_dir: Some(dir.to_string_lossy().to_string()),
        allow_skip_if_under_limit: false,
        ..AdvancedOptions::default()
    };
    let (_tx, rx) = watch::channel(false);
    let progress_count = Arc::new(Mutex::new(0usize));
    let pc = Arc::clone(&progress_count);
    let on_prog: Arc<dyn Fn(ProgressEvent) + Send + Sync> = Arc::new(move |_| {
        *pc.lock().unwrap() += 1;
    });

    let res = compress_video(VideoCompressRequest {
        job_id: "live-1s",
        input_path: &src_mp4.to_string_lossy(),
        media: &media,
        target_bytes,
        profile: CompressionProfile::Discord,
        advanced: &adv,
        capabilities: &caps,
        cancel: rx,
        on_progress: on_prog,
    })
    .await;

    assert!(res.success, "video compression failed: {:?}", res.error_message);
    assert!(res.under_target);
    assert_eq!(res.encoder_used, EncoderId::Libx264);
    assert!(res.output_size_bytes > 0 && res.output_size_bytes < target_bytes);
    let out_path = res.output_path.expect("output path");
    assert!(out_path.is_file());
    assert!(*progress_count.lock().unwrap() > 0);

    safe_remove_file(&out_path);
    let _ = std::fs::remove_dir_all(&dir);
}
