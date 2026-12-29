use crate::types::{AppSettings, AppSettingsPatch};
use std::path::{Path, PathBuf};

pub fn default_data_dir() -> PathBuf {
    if let Some(base) = dirs::data_dir() {
        base.join("under20mb")
    } else if let Some(home) = dirs::home_dir() {
        home.join(".under20mb")
    } else {
        PathBuf::from(".under20mb")
    }
}

#[derive(Debug, Clone)]
pub struct SettingsStore {
    file_path: PathBuf,
}

impl SettingsStore {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            file_path: data_dir.join("settings.json"),
        }
    }

    pub fn load(&self) -> AppSettings {
        let Ok(raw) = std::fs::read_to_string(&self.file_path) else {
            return AppSettings::default();
        };
        let Ok(parsed) = serde_json::from_str::<AppSettings>(&raw) else {
            return AppSettings::default();
        };
        parsed
    }

    pub fn save_full(&self, settings: &AppSettings) -> std::io::Result<()> {
        if let Some(parent) = self.file_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(settings)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        std::fs::write(&self.file_path, format!("{json}\n"))
    }

    pub fn apply_and_save(&self, patch: AppSettingsPatch) -> AppSettings {
        let mut current = self.load();
        current.apply_patch(patch);
        let _ = self.save_full(&current);
        current
    }
}
