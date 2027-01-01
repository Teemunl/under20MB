use crate::types::{AppSettings, AppSettingsPatch};
use crate::utils::build_temp_path;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

pub fn default_data_dir() -> PathBuf {
    if let Some(base) = dirs::data_dir() {
        base.join("under20mb")
    } else if let Some(home) = dirs::home_dir() {
        home.join(".under20mb")
    } else {
        PathBuf::from(".under20mb")
    }
}

async fn write_atomic_async(file_path: &Path, settings: &AppSettings) -> std::io::Result<()> {
    if let Some(parent) = file_path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let tmp = build_temp_path(file_path, "settings");
    if let Err(err) = tokio::fs::write(&tmp, format!("{json}\n")).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err);
    }
    if tokio::fs::try_exists(file_path).await.unwrap_or(false) {
        let _ = tokio::fs::remove_file(file_path).await;
    }
    match tokio::fs::rename(&tmp, file_path).await {
        Ok(()) => Ok(()),
        Err(_) => {
            let copy_res = tokio::fs::copy(&tmp, file_path).await;
            let _ = tokio::fs::remove_file(&tmp).await;
            copy_res.map(|_| ())
        }
    }
}

async fn read_from_disk(file_path: &Path) -> AppSettings {
    let Ok(raw) = tokio::fs::read_to_string(file_path).await else {
        return AppSettings::default();
    };
    serde_json::from_str::<AppSettings>(&raw).unwrap_or_default()
}

#[derive(Debug, Clone)]
pub struct SettingsStore {
    file_path: PathBuf,
    cache: Arc<Mutex<Option<AppSettings>>>,
}

impl SettingsStore {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            file_path: data_dir.join("settings.json"),
            cache: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn load(&self) -> AppSettings {
        let mut guard = self.cache.lock().await;
        if let Some(ref cached) = *guard {
            return cached.clone();
        }
        let loaded = read_from_disk(&self.file_path).await;
        *guard = Some(loaded.clone());
        loaded
    }

    pub async fn apply_and_save(&self, patch: AppSettingsPatch) -> AppSettings {
        let mut guard = self.cache.lock().await;
        let mut current = match guard.as_ref() {
            Some(cached) => cached.clone(),
            None => read_from_disk(&self.file_path).await,
        };
        current.apply_patch(patch);
        let _ = write_atomic_async(&self.file_path, &current).await;
        *guard = Some(current.clone());
        current
    }
}
