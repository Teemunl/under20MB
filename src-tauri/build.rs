use std::path::Path;

fn main() {
    let bin_dir = Path::new("bin");
    let placeholder = bin_dir.join("README.txt");
    let has_ffmpeg = bin_dir.join("ffmpeg.exe").is_file() || bin_dir.join("ffmpeg").is_file();

    if has_ffmpeg {
        if placeholder.is_file() {
            let _ = std::fs::remove_file(&placeholder);
        }
    } else {
        let has_any = std::fs::read_dir(bin_dir)
            .ok()
            .map(|mut it| it.any(|e| e.is_ok()))
            .unwrap_or(false);
        if !has_any {
            let _ = std::fs::create_dir_all(bin_dir);
            let _ = std::fs::write(
                &placeholder,
                "Optional bundled FFmpeg / ffprobe binaries are placed here for MSI builds.\n",
            );
        }
    }

    println!("cargo:rerun-if-changed=bin");
    tauri_build::build();
}
