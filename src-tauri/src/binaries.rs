use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryKind {
    Ffmpeg,
    Ffprobe,
}

impl BinaryKind {
    pub fn base_name(&self) -> &'static str {
        match self {
            Self::Ffmpeg => "ffmpeg",
            Self::Ffprobe => "ffprobe",
        }
    }

    pub fn env_var(&self) -> &'static str {
        match self {
            Self::Ffmpeg => "UNDER20MB_FFMPEG_PATH",
            Self::Ffprobe => "UNDER20MB_FFPROBE_PATH",
        }
    }
}

pub fn executable_name(kind: BinaryKind) -> String {
    if cfg!(windows) {
        format!("{}.exe", kind.base_name())
    } else {
        kind.base_name().to_string()
    }
}

pub fn resolve_bundled_binary_paths(
    bundled_bin_dir: Option<&Path>,
) -> (Option<PathBuf>, Option<PathBuf>) {
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = bundled_bin_dir {
        search_dirs.push(dir.to_path_buf());
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            search_dirs.push(exe_dir.join("bin"));
            search_dirs.push(exe_dir.join("resources").join("bin"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        search_dirs.push(cwd.join("src-tauri").join("bin"));
        search_dirs.push(cwd.join("build").join("bin"));
    }

    let find = |kind: BinaryKind| -> Option<PathBuf> {
        let name = executable_name(kind);
        for dir in &search_dirs {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    };

    (find(BinaryKind::Ffmpeg), find(BinaryKind::Ffprobe))
}

/// Ordered candidate resolution for ffmpeg / ffprobe:
/// 1. Explicit override path
/// 2. Environment variable (UNDER20MB_FFMPEG_PATH / UNDER20MB_FFPROBE_PATH)
/// 3. System PATH ("ffmpeg" / "ffprobe") — keeps newer full GPL system builds
/// 4. Packaged resource / exe-adjacent / dev bin directory
pub fn resolve_binary_candidates(
    kind: BinaryKind,
    override_path: Option<&str>,
    bundled_bin_dir: Option<&Path>,
) -> Vec<String> {
    if let Some(p) = override_path {
        if !p.trim().is_empty() {
            return vec![p.to_string()];
        }
    }

    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |val: String| {
        if !val.is_empty() && !out.contains(&val) {
            out.push(val);
        }
    };

    if let Ok(env_val) = std::env::var(kind.env_var()) {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            push_unique(trimmed.to_string());
        }
    }

    push_unique(kind.base_name().to_string());

    let (ff, fp) = resolve_bundled_binary_paths(bundled_bin_dir);
    match kind {
        BinaryKind::Ffmpeg => {
            if let Some(p) = ff {
                push_unique(p.to_string_lossy().to_string());
            }
        }
        BinaryKind::Ffprobe => {
            if let Some(p) = fp {
                push_unique(p.to_string_lossy().to_string());
            }
        }
    }

    out
}
