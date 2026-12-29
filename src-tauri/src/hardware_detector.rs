use crate::binaries::{resolve_binary_candidates, BinaryKind};
use crate::types::{
    create_empty_encoders_map, ConcreteCodecFamily, CpuInfo, EncoderId, EncoderProbeResult,
    GpuInfo, GpuVendor, HardwareCapabilities, HwVendor, ALL_ENCODER_IDS,
};
use crate::utils::{null_sink, run_process};
use chrono::Utc;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use sysinfo::System;

pub const PROBE_SCHEMA_VERSION: &str = "1.0.0";
pub const CACHE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const ENCODER_PROBE_TIMEOUT_MS: u64 = 3000;

#[derive(Debug, Clone)]
pub struct CommandOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait CommandRunner: Send + Sync {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        timeout_ms: Option<u64>,
    ) -> BoxFuture<'a, CommandOutput>;
}

#[derive(Debug, Default)]
pub struct DefaultCommandRunner;

impl CommandRunner for DefaultCommandRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        timeout_ms: Option<u64>,
    ) -> BoxFuture<'a, CommandOutput> {
        Box::pin(async move {
            let res = run_process(program, args, timeout_ms, None, None).await;
            CommandOutput {
                code: res.code,
                stdout: res.stdout,
                stderr: res.stderr,
                timed_out: res.timed_out,
            }
        })
    }
}

pub trait CacheStore: Send + Sync {
    fn read(&self) -> Option<HardwareCapabilities>;
    fn write(&self, caps: &HardwareCapabilities);
}

#[derive(Debug, Clone)]
pub struct FileCacheStore {
    file_path: PathBuf,
}

impl FileCacheStore {
    pub fn new(cache_dir: &Path) -> Self {
        Self {
            file_path: cache_dir.join("capabilities-cache.json"),
        }
    }
}

impl CacheStore for FileCacheStore {
    fn read(&self) -> Option<HardwareCapabilities> {
        let raw = std::fs::read_to_string(&self.file_path).ok()?;
        let parsed: HardwareCapabilities = serde_json::from_str(&raw).ok()?;
        if parsed.cache_key.is_empty() || parsed.encoders.is_empty() {
            return None;
        }
        Some(parsed)
    }

    fn write(&self, caps: &HardwareCapabilities) {
        if let Some(parent) = self.file_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(caps) {
            let _ = std::fs::write(&self.file_path, format!("{json}\n"));
        }
    }
}

#[derive(Debug, Clone)]
pub struct SystemInfo {
    pub platform: String,
    pub arch: String,
    pub os_release: String,
    pub cpu_model: String,
    pub cpu_threads: usize,
    pub total_mem_bytes: u64,
    pub dri_render_nodes: Vec<String>,
    pub now_ms: i64,
}

impl SystemInfo {
    pub fn current() -> Self {
        let mut sys = System::new();
        sys.refresh_cpu_list(sysinfo::CpuRefreshKind::everything());
        sys.refresh_memory();
        let cpu_model = sys
            .cpus()
            .first()
            .map(|c| c.brand().trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown CPU".to_string());
        let cpu_threads = sys.cpus().len().max(1);
        let total_mem_bytes = sys.total_memory();
        let os_release = System::os_version().unwrap_or_else(|| "unknown".to_string());

        let platform = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            std::env::consts::OS
        }
        .to_string();

        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            other => other,
        }
        .to_string();

        let mut dri_render_nodes = Vec::new();
        if platform == "linux" {
            if let Ok(entries) = std::fs::read_dir("/dev/dri") {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.starts_with("renderD") {
                        dri_render_nodes.push(format!("/dev/dri/{name}"));
                    }
                }
                dri_render_nodes.sort();
            }
        }

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        Self {
            platform,
            arch,
            os_release,
            cpu_model,
            cpu_threads,
            total_mem_bytes,
            dri_render_nodes,
            now_ms,
        }
    }
}

pub struct DetectOptions {
    pub runner: Option<Arc<dyn CommandRunner>>,
    pub cache_store: Option<Arc<dyn CacheStore>>,
    pub cache_dir: Option<PathBuf>,
    pub system: Option<SystemInfo>,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_path: Option<String>,
    pub bundled_bin_dir: Option<PathBuf>,
    pub force_redetect: bool,
    pub probe_timeout_ms: u64,
}

impl Default for DetectOptions {
    fn default() -> Self {
        Self {
            runner: None,
            cache_store: None,
            cache_dir: None,
            system: None,
            ffmpeg_path: None,
            ffprobe_path: None,
            bundled_bin_dir: None,
            force_redetect: false,
            probe_timeout_ms: ENCODER_PROBE_TIMEOUT_MS,
        }
    }
}

pub fn infer_gpu_vendor(name: &str) -> GpuVendor {
    let lower = name.to_ascii_lowercase();
    if ["nvidia", "geforce", "rtx", "gtx", "quadro", "tesla"]
        .iter()
        .any(|k| lower.contains(k))
    {
        GpuVendor::Nvidia
    } else if ["amd", "radeon", "vega", "rdna", "advanced micro devices"]
        .iter()
        .any(|k| lower.contains(k))
        || lower.contains("rx ")
    {
        GpuVendor::Amd
    } else if ["intel", "arc ", "iris", "uhd graphics", "hd graphics", "xe "]
        .iter()
        .any(|k| lower.contains(k))
    {
        GpuVendor::Intel
    } else if lower.contains("apple")
        || lower.contains("m1")
        || lower.contains("m2")
        || lower.contains("m3")
        || lower.contains("m4")
    {
        GpuVendor::Apple
    } else {
        GpuVendor::Unknown
    }
}

pub fn parse_ffmpeg_version(stdout: &str) -> String {
    let first = stdout.lines().next().unwrap_or("").trim();
    if let Some(rest) = first.strip_prefix("ffmpeg version ") {
        rest.split_whitespace().next().unwrap_or(rest).to_string()
    } else {
        first.to_string()
    }
}

pub fn parse_encoders_output(stdout: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        let mut parts = trimmed.split_whitespace();
        let Some(flags) = parts.next() else { continue };
        let Some(name) = parts.next() else { continue };
        if flags.len() == 6 && (flags.starts_with('V') || flags.starts_with('A')) {
            set.insert(name.to_string());
        }
    }
    set
}

pub fn parse_windows_gpus(stdout: &str) -> Vec<GpuInfo> {
    let Ok(val) = serde_json::from_str::<Value>(stdout.trim()) else {
        return Vec::new();
    };
    let items: Vec<&Value> = match &val {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(_) => vec![&val],
        _ => return Vec::new(),
    };
    let mut gpus = Vec::new();
    for item in items {
        let name = item
            .get("Name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let driver = item
            .get("DriverVersion")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        gpus.push(GpuInfo {
            vendor: infer_gpu_vendor(name),
            name: name.to_string(),
            driver_version: driver,
            render_node: None,
        });
    }
    gpus
}

pub fn parse_mac_gpus(stdout: &str) -> Vec<GpuInfo> {
    let Ok(val) = serde_json::from_str::<Value>(stdout.trim()) else {
        return Vec::new();
    };
    let Some(items) = val.get("SPDisplaysDataType").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut gpus = Vec::new();
    for item in items {
        let name = item
            .get("sppci_model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            continue;
        }
        let vendor_hint = item
            .get("spdisplays_vendor")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut vendor = infer_gpu_vendor(name);
        if vendor == GpuVendor::Unknown {
            vendor = infer_gpu_vendor(vendor_hint);
        }
        gpus.push(GpuInfo {
            name: name.to_string(),
            vendor,
            driver_version: None,
            render_node: None,
        });
    }
    gpus
}

pub fn parse_linux_gpus(lspci_stdout: &str, render_nodes: &[String]) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    let default_node = render_nodes.first().cloned();
    for line in lspci_stdout.lines() {
        let lower = line.to_ascii_lowercase();
        if !(lower.contains("vga") || lower.contains("3d") || lower.contains("display")) {
            continue;
        }
        let name = line
            .split_once(": ")
            .map(|(_, rest)| rest.trim())
            .unwrap_or(line.trim());
        gpus.push(GpuInfo {
            name: name.to_string(),
            vendor: infer_gpu_vendor(name),
            driver_version: None,
            render_node: default_node.clone(),
        });
    }
    gpus
}

pub fn should_probe_on_platform(id: EncoderId, platform: &str, vaapi_node: Option<&str>) -> bool {
    match id.vendor() {
        HwVendor::Apple => platform == "darwin",
        HwVendor::Vaapi => platform == "linux" && vaapi_node.is_some(),
        HwVendor::Intel => platform == "win32" || platform == "linux",
        HwVendor::Amd => platform == "win32" || platform == "linux",
        HwVendor::Nvidia => platform != "darwin",
        HwVendor::Cpu => true,
    }
}

/// Builds fast 1-frame null-muxer probe args.
/// Strictly honors verified FFmpeg quirks:
/// - AMF uses named strings ONLY (`-usage transcoding -quality quality -rc vbr_peak`), NEVER `hqcbr` or `high_quality`.
pub fn build_probe_args(id: EncoderId, vaapi_node: Option<&str>) -> Vec<String> {
    let s = |v: &str| v.to_string();
    let mut args = vec![
        s("-y"),
        s("-hide_banner"),
        s("-loglevel"),
        s("error"),
    ];

    if id.vendor() == HwVendor::Vaapi {
        if let Some(node) = vaapi_node {
            args.extend([s("-vaapi_device"), node.to_string()]);
        }
    }

    args.extend([
        s("-f"),
        s("lavfi"),
        s("-i"),
        s("color=c=black:s=256x256:r=30:d=0.04"),
        s("-frames:v"),
        s("1"),
    ]);

    match id.vendor() {
        HwVendor::Amd => {
            args.extend([
                s("-c:v"),
                s(id.as_str()),
                s("-usage"),
                s("transcoding"),
                s("-quality"),
                s("quality"),
                s("-rc"),
                s("vbr_peak"),
                s("-b:v"),
                s("1000k"),
                s("-pix_fmt"),
                s("yuv420p"),
            ]);
        }
        HwVendor::Nvidia => {
            args.extend([
                s("-c:v"),
                s(id.as_str()),
                s("-preset"),
                s("p4"),
                s("-rc"),
                s("vbr"),
                s("-b:v"),
                s("1000k"),
                s("-pix_fmt"),
                s("yuv420p"),
            ]);
        }
        HwVendor::Intel => {
            args.extend([
                s("-c:v"),
                s(id.as_str()),
                s("-preset"),
                s("fast"),
                s("-b:v"),
                s("1000k"),
                s("-pix_fmt"),
                s("nv12"),
            ]);
        }
        HwVendor::Apple => {
            args.extend([
                s("-c:v"),
                s(id.as_str()),
                s("-b:v"),
                s("1000k"),
                s("-allow_sw"),
                s("0"),
                s("-pix_fmt"),
                s("yuv420p"),
            ]);
        }
        HwVendor::Vaapi => {
            args.extend([
                s("-vf"),
                s("format=nv12,hwupload"),
                s("-c:v"),
                s(id.as_str()),
                s("-b:v"),
                s("1000k"),
            ]);
        }
        HwVendor::Cpu => match id {
            EncoderId::Libx264 => {
                args.extend([
                    s("-c:v"),
                    s("libx264"),
                    s("-preset"),
                    s("ultrafast"),
                    s("-b:v"),
                    s("1000k"),
                    s("-pix_fmt"),
                    s("yuv420p"),
                ]);
            }
            EncoderId::Libx265 => {
                args.extend([
                    s("-c:v"),
                    s("libx265"),
                    s("-preset"),
                    s("ultrafast"),
                    s("-x265-params"),
                    s("log-level=error"),
                    s("-b:v"),
                    s("1000k"),
                    s("-pix_fmt"),
                    s("yuv420p"),
                ]);
            }
            EncoderId::Libsvtav1 => {
                args.extend([
                    s("-c:v"),
                    s("libsvtav1"),
                    s("-preset"),
                    s("10"),
                    s("-b:v"),
                    s("1000k"),
                    s("-pix_fmt"),
                    s("yuv420p"),
                ]);
            }
            EncoderId::LibvpxVp9 => {
                args.extend([
                    s("-c:v"),
                    s("libvpx-vp9"),
                    s("-deadline"),
                    s("realtime"),
                    s("-cpu-used"),
                    s("8"),
                    s("-b:v"),
                    s("1000k"),
                    s("-pix_fmt"),
                    s("yuv420p"),
                ]);
            }
            _ => {}
        },
    }

    args.extend([s("-f"), s("null"), s(null_sink())]);
    args
}

fn compute_cache_key(
    ffmpeg_version: &str,
    system: &SystemInfo,
    gpus: &[GpuInfo],
    vaapi_node: Option<&str>,
) -> String {
    let gpu_sig: String = gpus
        .iter()
        .map(|g| {
            format!(
                "{}:{}",
                g.name,
                g.driver_version.as_deref().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let raw = format!(
        "{ffmpeg_version}|{}|{}|{}|{gpu_sig}|{}|{PROBE_SCHEMA_VERSION}",
        system.platform,
        system.arch,
        system.os_release,
        vaapi_node.unwrap_or("")
    );
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn summarize(
    encoders: &BTreeMap<String, EncoderProbeResult>,
    gpus: &[GpuInfo],
) -> (HwVendor, Option<String>, Vec<ConcreteCodecFamily>, bool) {
    let hw_priority = [
        HwVendor::Nvidia,
        HwVendor::Amd,
        HwVendor::Intel,
        HwVendor::Apple,
        HwVendor::Vaapi,
    ];

    let mut primary_vendor = HwVendor::Cpu;
    let mut hw_codecs: Vec<ConcreteCodecFamily> = Vec::new();
    let mut seen_codecs = HashSet::new();

    for res in encoders.values() {
        if res.available && res.vendor != HwVendor::Cpu && seen_codecs.insert(res.codec_family) {
            hw_codecs.push(res.codec_family);
        }
    }

    for v in hw_priority {
        if encoders.values().any(|r| r.available && r.vendor == v) {
            primary_vendor = v;
            break;
        }
    }

    let order = [
        ConcreteCodecFamily::H264,
        ConcreteCodecFamily::Hevc,
        ConcreteCodecFamily::Av1,
    ];
    let available_hw_codecs: Vec<ConcreteCodecFamily> = order
        .into_iter()
        .filter(|c| hw_codecs.contains(c))
        .collect();

    let primary_gpu_name = if primary_vendor != HwVendor::Cpu {
        gpus.iter()
            .find(|g| match (g.vendor, primary_vendor) {
                (GpuVendor::Nvidia, HwVendor::Nvidia)
                | (GpuVendor::Amd, HwVendor::Amd)
                | (GpuVendor::Intel, HwVendor::Intel)
                | (GpuVendor::Apple, HwVendor::Apple)
                | (GpuVendor::Vaapi, HwVendor::Vaapi) => true,
                _ => false,
            })
            .map(|g| g.name.clone())
            .or_else(|| gpus.first().map(|g| g.name.clone()))
    } else {
        gpus.iter()
            .find(|g| g.vendor != GpuVendor::Unknown)
            .or_else(|| gpus.first())
            .map(|g| g.name.clone())
    };

    let has_hw = !available_hw_codecs.is_empty();
    (primary_vendor, primary_gpu_name, available_hw_codecs, has_hw)
}

async fn resolve_working_binary(
    kind: BinaryKind,
    override_path: Option<&str>,
    bundled_bin_dir: Option<&Path>,
    runner: &dyn CommandRunner,
) -> (String, CommandOutput) {
    let candidates = resolve_binary_candidates(kind, override_path, bundled_bin_dir);
    let mut last_path = candidates
        .first()
        .cloned()
        .unwrap_or_else(|| kind.base_name().to_string());
    let mut last_out = CommandOutput {
        code: -1,
        stdout: String::new(),
        stderr: format!("{} not found", kind.base_name()),
        timed_out: false,
    };

    let args = vec!["-version".to_string()];
    for candidate in candidates {
        last_path = candidate.clone();
        let out = runner.run(&candidate, &args, Some(4000)).await;
        last_out = out;
        if last_out.code == 0 {
            return (candidate, last_out);
        }
    }

    (last_path, last_out)
}

async fn discover_gpus(
    runner: &dyn CommandRunner,
    system: &SystemInfo,
) -> (Vec<GpuInfo>, Option<String>) {
    match system.platform.as_str() {
        "win32" => {
            let args = vec![
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                "Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress".to_string(),
            ];
            let res = runner.run("powershell", &args, Some(4000)).await;
            if res.code == 0 && !res.stdout.trim().is_empty() {
                (parse_windows_gpus(&res.stdout), None)
            } else {
                (Vec::new(), None)
            }
        }
        "darwin" => {
            let args = vec!["SPDisplaysDataType".to_string(), "-json".to_string()];
            let res = runner.run("system_profiler", &args, Some(4000)).await;
            if res.code == 0 && !res.stdout.trim().is_empty() {
                (parse_mac_gpus(&res.stdout), None)
            } else {
                (Vec::new(), None)
            }
        }
        "linux" => {
            let args = vec!["-nn".to_string()];
            let res = runner.run("lspci", &args, Some(3000)).await;
            let gpus = parse_linux_gpus(
                if res.code == 0 { &res.stdout } else { "" },
                &system.dri_render_nodes,
            );
            (gpus, system.dri_render_nodes.first().cloned())
        }
        _ => (Vec::new(), None),
    }
}

pub async fn detect_hardware_capabilities(options: DetectOptions) -> HardwareCapabilities {
    let runner: Arc<dyn CommandRunner> = options
        .runner
        .unwrap_or_else(|| Arc::new(DefaultCommandRunner));
    let system = options.system.unwrap_or_else(SystemInfo::current);
    let cache_store: Arc<dyn CacheStore> = options.cache_store.unwrap_or_else(|| {
        let dir = options
            .cache_dir
            .clone()
            .unwrap_or_else(crate::settings::default_data_dir);
        Arc::new(FileCacheStore::new(&dir))
    });

    let bundled_ref = options.bundled_bin_dir.as_deref();
    let (ffmpeg_res, ffprobe_res, gpu_res) = tokio::join!(
        resolve_working_binary(
            BinaryKind::Ffmpeg,
            options.ffmpeg_path.as_deref(),
            bundled_ref,
            runner.as_ref(),
        ),
        resolve_working_binary(
            BinaryKind::Ffprobe,
            options.ffprobe_path.as_deref(),
            bundled_ref,
            runner.as_ref(),
        ),
        discover_gpus(runner.as_ref(), &system),
    );

    let (ffmpeg_path, ffmpeg_version_out) = ffmpeg_res;
    let (ffprobe_path, ffprobe_version_out) = ffprobe_res;
    let (gpus, vaapi_render_node) = gpu_res;

    let ffmpeg_available = ffmpeg_version_out.code == 0;
    let ffprobe_available = ffprobe_version_out.code == 0;
    let ffmpeg_version = if ffmpeg_available {
        parse_ffmpeg_version(&ffmpeg_version_out.stdout)
    } else {
        String::new()
    };

    let cache_key = compute_cache_key(&ffmpeg_version, &system, &gpus, vaapi_render_node.as_deref());

    if !options.force_redetect && ffmpeg_available {
        if let Some(mut cached) = cache_store.read() {
            if cached.cache_key == cache_key {
                if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&cached.detected_at) {
                    let age_ms = system.now_ms - dt.timestamp_millis();
                    if age_ms >= 0 && age_ms < CACHE_TTL_MS {
                        cached.cache_hit = true;
                        // Keep resolved binary paths fresh in case user moved app
                        cached.ffmpeg_path = ffmpeg_path;
                        cached.ffprobe_path = ffprobe_path;
                        return cached;
                    }
                }
            }
        }
    }

    let mut encoders = create_empty_encoders_map();
    if ffmpeg_available {
        let enc_args = vec!["-hide_banner".to_string(), "-encoders".to_string()];
        let enc_out = runner.run(&ffmpeg_path, &enc_args, Some(4000)).await;
        let listed_set = if enc_out.code == 0 {
            parse_encoders_output(&enc_out.stdout)
        } else {
            HashSet::new()
        };

        let mut to_probe: Vec<EncoderId> = Vec::new();
        for &id in ALL_ENCODER_IDS {
            let listed = listed_set.contains(id.as_str());
            if let Some(entry) = encoders.get_mut(id.as_str()) {
                entry.listed = listed;
                if !listed {
                    continue;
                }
                if !should_probe_on_platform(id, &system.platform, vaapi_render_node.as_deref()) {
                    entry.error = Some(format!("Skipped on {}", system.platform));
                    continue;
                }
                to_probe.push(id);
            }
        }

        let timeout_ms = options.probe_timeout_ms;
        let mut handles = Vec::new();
        for id in to_probe {
            let runner_clone = Arc::clone(&runner);
            let ff = ffmpeg_path.clone();
            let node = vaapi_render_node.clone();
            handles.push(tokio::spawn(async move {
                let start = std::time::Instant::now();
                let args = build_probe_args(id, node.as_deref());
                let res = runner_clone.run(&ff, &args, Some(timeout_ms)).await;
                let elapsed = start.elapsed().as_millis() as u64;
                (id, elapsed, res)
            }));
        }

        for h in handles {
            if let Ok((id, elapsed, res)) = h.await {
                if let Some(entry) = encoders.get_mut(id.as_str()) {
                    entry.probe_ms = Some(elapsed);
                    if res.timed_out {
                        entry.available = false;
                        entry.error = Some(format!("Probe timed out after {timeout_ms}ms"));
                    } else if res.code == 0 {
                        entry.available = true;
                        entry.error = None;
                    } else {
                        entry.available = false;
                        let err_line = res
                            .stderr
                            .lines()
                            .map(str::trim)
                            .filter(|l| !l.is_empty())
                            .last()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("Exited with code {}", res.code));
                        entry.error = Some(err_line);
                    }
                }
            }
        }
    }

    let (primary_gpu_vendor, primary_gpu_name, available_hw_codecs, has_hardware_encoding) =
        summarize(&encoders, &gpus);

    let detected_at = chrono::DateTime::from_timestamp_millis(system.now_ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339();

    let caps = HardwareCapabilities {
        os: system.platform,
        arch: system.arch,
        os_release: system.os_release,
        cpu: CpuInfo {
            model: system.cpu_model,
            threads: system.cpu_threads,
        },
        total_mem_bytes: system.total_mem_bytes,
        gpus,
        ffmpeg_path,
        ffprobe_path,
        ffmpeg_version,
        ffmpeg_available,
        ffprobe_available,
        vaapi_render_node,
        encoders,
        detected_at,
        cache_hit: false,
        cache_key,
        primary_gpu_vendor,
        primary_gpu_name,
        available_hw_codecs,
        has_hardware_encoding,
    };

    if ffmpeg_available {
        cache_store.write(&caps);
    }

    caps
}

pub async fn redetect_hardware_capabilities(mut options: DetectOptions) -> HardwareCapabilities {
    options.force_redetect = true;
    detect_hardware_capabilities(options).await
}
