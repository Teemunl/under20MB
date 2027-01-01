use crate::types::FileCategory;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn apply_no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

pub fn apply_no_window_std(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

#[derive(Debug, Clone)]
pub struct ProcessResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub aborted: bool,
}

pub fn extend_strs(args: &mut Vec<String>, items: &[&str]) {
    args.extend(items.iter().map(|s| (*s).to_string()));
}

pub fn is_aborted(cancel: &Option<watch::Receiver<bool>>) -> bool {
    cancel.as_ref().map(|rx| *rx.borrow()).unwrap_or(false)
}

pub async fn run_process(
    program: &str,
    args: &[String],
    timeout_ms: Option<u64>,
    cancel: Option<watch::Receiver<bool>>,
    on_stdout_line: Option<Box<dyn FnMut(&str) + Send>>,
) -> ProcessResult {
    if is_aborted(&cancel) {
        return ProcessResult {
            code: -1,
            stdout: String::new(),
            stderr: "Cancelled".to_string(),
            timed_out: false,
            aborted: true,
        };
    }

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_no_window(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return ProcessResult {
                code: -1,
                stdout: String::new(),
                stderr: err.to_string(),
                timed_out: false,
                aborted: false,
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_task = tokio::spawn(async move {
        let mut collected = String::new();
        if let Some(out) = stdout_pipe {
            if let Some(mut cb) = on_stdout_line {
                let mut reader = BufReader::new(out).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    cb(&line);
                    if collected.len() < 128 * 1024 {
                        collected.push_str(&line);
                        collected.push('\n');
                    }
                }
            } else {
                let mut buf = Vec::new();
                let mut reader = out;
                let _ = reader.read_to_end(&mut buf).await;
                collected = String::from_utf8_lossy(&buf).to_string();
            }
        }
        collected
    });

    let stderr_task = tokio::spawn(async move {
        const MAX_STDERR_BYTES: usize = 64 * 1024;
        let mut ring: VecDeque<u8> = VecDeque::new();
        if let Some(mut err) = stderr_pipe {
            let mut chunk = [0u8; 8 * 1024];
            loop {
                match err.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if n >= MAX_STDERR_BYTES {
                            ring.clear();
                            ring.extend(&chunk[n - MAX_STDERR_BYTES..n]);
                        } else {
                            let overflow = (ring.len() + n).saturating_sub(MAX_STDERR_BYTES);
                            if overflow > 0 {
                                ring.drain(..overflow);
                            }
                            ring.extend(&chunk[..n]);
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        String::from_utf8_lossy(ring.make_contiguous()).into_owned()
    });

    let mut timed_out = false;
    let mut aborted = false;

    let wait_timeout = async {
        match timeout_ms {
            Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
            None => std::future::pending::<()>().await,
        }
    };
    let mut cancel_rx = cancel;
    let wait_cancel = async {
        match cancel_rx.as_mut() {
            Some(rx) => wait_for_cancel(rx).await,
            None => std::future::pending::<()>().await,
        }
    };

    let status_opt = tokio::select! {
        res = child.wait() => res.ok(),
        _ = wait_timeout => {
            timed_out = true;
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
        _ = wait_cancel => {
            aborted = true;
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
    };

    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    let code = status_opt.and_then(|s| s.code()).unwrap_or(-1);

    ProcessResult {
        code,
        stdout,
        stderr,
        timed_out,
        aborted,
    }
}

async fn wait_for_cancel(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    loop {
        if rx.changed().await.is_err() {
            // Sender dropped without cancelling — never trigger abort
            std::future::pending::<()>().await;
        }
        if *rx.borrow() {
            return;
        }
    }
}

pub async fn run_process_binary(
    program: &str,
    args: &[String],
    timeout_ms: u64,
) -> Option<Vec<u8>> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    apply_no_window(&mut cmd);

    let mut child = cmd.spawn().ok()?;
    let mut out = child.stdout.take()?;

    let read_fut = async {
        let mut buf = Vec::new();
        out.read_to_end(&mut buf).await.ok()?;
        let status = child.wait().await.ok()?;
        if status.success() && !buf.is_empty() {
            Some(buf)
        } else {
            None
        }
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms), read_fut).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            None
        }
    }
}

pub fn classify_file_category(path: &Path) -> FileCategory {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "mp4" | "mkv" | "mov" | "webm" | "avi" | "wmv" | "flv" | "m4v" | "ts" | "mts"
        | "m2ts" | "3gp" | "ogv" | "mpg" | "mpeg" => FileCategory::Video,
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "tiff" | "tif" | "gif" | "avif" | "jxl"
        | "ico" => FileCategory::Image,
        "wav" | "flac" | "aiff" | "aif" | "mp3" | "m4a" | "aac" | "ogg" | "opus" | "wma" => {
            FileCategory::Audio
        }
        "zip" | "7z" | "rar" | "tar" | "gz" | "bz2" | "xz" | "zst" => FileCategory::Archive,
        _ => FileCategory::Other,
    }
}

pub fn null_sink() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

pub fn to_forward_slashes(path: &str) -> String {
    path.replace('\\', "/")
}

pub fn build_output_path(
    input_path: &Path,
    output_dir: Option<&str>,
    suffix: &str,
    new_extension: &str,
) -> PathBuf {
    let dir = output_dir
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| input_path.parent().unwrap_or(Path::new(".")).to_path_buf());

    let stem = input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("output");

    let clean_suffix = if suffix.trim().is_empty() {
        "_under20mb"
    } else {
        suffix.trim()
    };

    let ext = new_extension.trim_start_matches('.');
    let mut candidate = dir.join(format!("{stem}{clean_suffix}.{ext}"));
    let mut counter = 2usize;

    while candidate.exists() || candidate == input_path {
        candidate = dir.join(format!("{stem}{clean_suffix}_{counter}.{ext}"));
        counter += 1;
    }

    candidate
}

pub fn build_temp_path(final_path: &Path, tag: &str) -> PathBuf {
    let dir = final_path.parent().unwrap_or(Path::new("."));
    let ext = final_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("tmp");
    let id = uuid::Uuid::new_v4().simple();
    dir.join(format!(".under20mb-{tag}-{id}.{ext}"))
}

pub fn atomic_replace(temp_path: &Path, final_path: &Path) -> std::io::Result<()> {
    if let Some(parent) = final_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if final_path.exists() {
        let _ = std::fs::remove_file(final_path);
    }
    match std::fs::rename(temp_path, final_path) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(temp_path, final_path)?;
            let _ = std::fs::remove_file(temp_path);
            Ok(())
        }
    }
}

pub fn safe_remove_file(path: &Path) {
    let _ = std::fs::remove_file(path);
}

pub fn cleanup_pass_logs(prefix: &Path) {
    let base = prefix.to_string_lossy();
    let candidates = [
        format!("{base}-0.log"),
        format!("{base}-0.log.mbtree"),
        format!("{base}-0.log.temp"),
        format!("{base}-0.log.mbtree.temp"),
        format!("{base}.log"),
        format!("{base}.log.cutree"),
        format!("{base}.log.temp"),
        format!("{base}.log.cutree.temp"),
        format!("{base}.cutree"),
    ];
    for c in candidates {
        let p = Path::new(&c);
        if p.exists() {
            let _ = std::fs::remove_file(p);
        }
    }
}

pub fn compute_savings(original: u64, output: u64) -> (i64, f64) {
    let saved = original as i64 - output as i64;
    let percent = if original > 0 {
        ((saved as f64 / original as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };
    (saved, percent)
}

pub fn last_stderr_lines(stderr: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}
