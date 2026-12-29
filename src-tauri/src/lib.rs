pub mod binaries;
pub mod compression_planner;
pub mod encoder_selector;
pub mod files;
pub mod hardware_detector;
pub mod probe;
pub mod queue;
pub mod settings;
pub mod types;
pub mod utils;
pub mod video;

use crate::queue::{CompressionQueue, QueueEventSink};
use crate::types::{
    AppSettings, AppSettingsPatch, BatchState, CompressionOptions, HardwareCapabilities,
    MediaProbeInfo, ProgressEvent, QueueJob, EVENT_BATCH_STATE, EVENT_CAPABILITIES,
    EVENT_JOB_UPDATE, EVENT_PROGRESS,
};
use crate::utils::apply_no_window_std;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub struct TauriEventSink(pub AppHandle);

impl QueueEventSink for TauriEventSink {
    fn on_job_update(&self, job: &QueueJob) {
        let _ = self.0.emit(EVENT_JOB_UPDATE, job);
    }

    fn on_progress(&self, event: &ProgressEvent) {
        let _ = self.0.emit(EVENT_PROGRESS, event);
    }

    fn on_batch_state(&self, state: &BatchState) {
        let _ = self.0.emit(EVENT_BATCH_STATE, state);
    }

    fn on_capabilities(&self, caps: &HardwareCapabilities) {
        let _ = self.0.emit(EVENT_CAPABILITIES, caps);
    }
}

#[tauri::command]
async fn get_capabilities(queue: State<'_, CompressionQueue>) -> Result<HardwareCapabilities, String> {
    Ok(queue.get_capabilities().await)
}

#[tauri::command]
async fn redetect_hardware(queue: State<'_, CompressionQueue>) -> Result<HardwareCapabilities, String> {
    Ok(queue.redetect_hardware().await)
}

#[tauri::command]
async fn pick_files(app: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Select files to compress")
        .pick_files(move |paths| {
            let _ = tx.send(paths);
        });

    let picked = rx.await.map_err(|_| "File dialog channel closed".to_string())?;
    let out = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|fp| fp.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    Ok(out)
}

#[tauri::command]
async fn pick_output_dir(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Select output folder")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });

    let picked = rx.await.map_err(|_| "Folder dialog channel closed".to_string())?;
    Ok(picked.and_then(|fp| fp.into_path().ok()).map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
async fn inspect_files(
    queue: State<'_, CompressionQueue>,
    paths: Vec<String>,
) -> Result<Vec<MediaProbeInfo>, String> {
    Ok(queue.inspect_files(paths).await)
}

#[tauri::command]
async fn enqueue_files(
    queue: State<'_, CompressionQueue>,
    paths: Vec<String>,
    options: Option<CompressionOptions>,
) -> Result<Vec<QueueJob>, String> {
    Ok(queue.enqueue_files(paths, options).await)
}

#[tauri::command]
async fn get_jobs(queue: State<'_, CompressionQueue>) -> Result<Vec<QueueJob>, String> {
    Ok(queue.get_jobs().await)
}

#[tauri::command]
async fn start_compression(
    queue: State<'_, CompressionQueue>,
    job_ids: Option<Vec<String>>,
    options: Option<CompressionOptions>,
) -> Result<(), String> {
    queue.start_compression(job_ids, options).await;
    Ok(())
}

#[tauri::command]
async fn cancel_all(queue: State<'_, CompressionQueue>) -> Result<(), String> {
    queue.cancel_all().await;
    Ok(())
}

#[tauri::command]
async fn cancel_job(queue: State<'_, CompressionQueue>, id: String) -> Result<(), String> {
    queue.cancel_job(&id).await;
    Ok(())
}

#[tauri::command]
async fn retry_job(
    queue: State<'_, CompressionQueue>,
    id: String,
    overrides: Option<CompressionOptions>,
) -> Result<Option<QueueJob>, String> {
    Ok(queue.retry_job(&id, overrides).await)
}

#[tauri::command]
async fn remove_job(queue: State<'_, CompressionQueue>, id: String) -> Result<(), String> {
    queue.remove_job(&id).await;
    Ok(())
}

#[tauri::command]
async fn clear_done(queue: State<'_, CompressionQueue>) -> Result<(), String> {
    queue.clear_done().await;
    Ok(())
}

#[tauri::command]
async fn open_file(app: AppHandle, file_path: String) -> Result<(), String> {
    if file_path.trim().is_empty() {
        return Ok(());
    }
    app.opener()
        .open_path(file_path, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn reveal_in_folder(app: AppHandle, file_path: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let path = Path::new(trimmed);

    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if path.exists() {
            cmd.arg(format!("/select,{}", path.to_string_lossy()));
        } else if let Some(parent) = path.parent() {
            cmd.arg(parent);
        } else {
            return Ok(());
        }
        apply_no_window_std(&mut cmd);
        let _ = app;
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if path.exists() {
            cmd.arg("-R").arg(path);
        } else if let Some(parent) = path.parent() {
            cmd.arg(parent);
        } else {
            return Ok(());
        }
        let _ = app;
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Err(err) = app.opener().reveal_item_in_dir(path) {
            if let Some(parent) = path.parent() {
                app.opener()
                    .open_path(parent.to_string_lossy().to_string(), None::<&str>)
                    .map_err(|e| e.to_string())?;
            } else {
                return Err(err.to_string());
            }
        }
        Ok(())
    }
}

#[tauri::command]
async fn open_folder(app: AppHandle, folder_path: String) -> Result<(), String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    app.opener()
        .open_path(trimmed.to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_settings(queue: State<'_, CompressionQueue>) -> Result<AppSettings, String> {
    Ok(queue.get_settings())
}

#[tauri::command]
async fn save_settings(
    queue: State<'_, CompressionQueue>,
    settings: AppSettingsPatch,
) -> Result<AppSettings, String> {
    Ok(queue.save_settings(settings))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir().ok();
            let bundled_bin_dir = app.path().resource_dir().ok().map(|d| d.join("bin"));
            let sink = Arc::new(TauriEventSink(app.handle().clone()));
            let queue = CompressionQueue::new(data_dir, bundled_bin_dir, sink);
            queue.spawn_initial_detection();
            app.manage(queue);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_capabilities,
            redetect_hardware,
            pick_files,
            pick_output_dir,
            inspect_files,
            enqueue_files,
            get_jobs,
            start_compression,
            cancel_all,
            cancel_job,
            retry_job,
            remove_job,
            clear_done,
            open_file,
            reveal_in_folder,
            open_folder,
            get_settings,
            save_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running under20MB");
}
