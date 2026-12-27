//! Where this build keeps its data.
//!
//! Installed builds use `%APPDATA%\Ritsu` and `%LOCALAPPDATA%\Ritsu`. `tauri
//! dev` is a debug build and uses sibling `-dev` folders, so the two never
//! share settings, queue state or downloaded engine binaries.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

pub fn is_dev_build() -> bool {
    cfg!(debug_assertions)
}

fn data_dir_name() -> &'static str {
    if is_dev_build() {
        "Ritsu-dev"
    } else {
        "Ritsu"
    }
}

#[derive(Debug, Clone)]
pub struct AppPaths {
    /// Small, user-specific state that may roam: settings and the queue.
    pub roaming: PathBuf,
    /// Large machine-local state: engine binaries, logs, host manifests.
    pub local: PathBuf,
}

impl AppPaths {
    pub fn detect() -> Result<Self> {
        let base = |var: &str| {
            env::var_os(var)
                .map(PathBuf::from)
                .ok_or_else(|| Error::internal(format!("%{var}% is not set")))
        };
        Ok(Self {
            roaming: base("APPDATA")?.join(data_dir_name()),
            local: base("LOCALAPPDATA")?.join(data_dir_name()),
        })
    }

    pub fn config_file(&self) -> PathBuf {
        self.roaming.join("config.json")
    }

    pub fn db_file(&self) -> PathBuf {
        self.roaming.join("ritsu.sqlite")
    }

    pub fn engine_dir(&self) -> PathBuf {
        self.local.join("engine")
    }

    pub fn ffmpeg_dir(&self) -> PathBuf {
        self.engine_dir().join("ffmpeg")
    }

    pub fn plugins_dir(&self) -> PathBuf {
        self.engine_dir().join("plugins")
    }

    pub fn bgutil_dir(&self) -> PathBuf {
        self.engine_dir().join("bgutil")
    }

    /// Standalone marker beside `config.json` holding the last app version
    /// whose "What's new" dialog the user dismissed. Kept outside `Settings`
    /// so `deny_unknown_fields` and user preferences are unaffected.
    pub fn last_seen_version_file(&self) -> PathBuf {
        self.roaming.join("last-seen-version")
    }

    pub fn log_dir(&self) -> PathBuf {
        self.local.join("logs")
    }

    pub fn host_manifest_dir(&self) -> PathBuf {
        self.local.join("native-host")
    }

    pub fn ensure_dirs(&self) -> Result<()> {
        for dir in [&self.roaming, &self.local] {
            fs::create_dir_all(dir)?;
        }
        Ok(())
    }
}

/// Makes every parent of `path`, which must be inside the app's own data.
pub fn ensure_parent(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_live_under_a_single_product_folder() {
        let paths = AppPaths {
            roaming: PathBuf::from("C:/Users/me/AppData/Roaming/Ritsu"),
            local: PathBuf::from("C:/Users/me/AppData/Local/Ritsu"),
        };
        assert!(paths.config_file().ends_with("Ritsu/config.json"));
        assert!(paths.ffmpeg_dir().ends_with("engine/ffmpeg"));
        assert!(paths.host_manifest_dir().ends_with("Ritsu/native-host"));
    }

    #[test]
    fn dev_builds_use_a_separate_folder() {
        assert_eq!(
            data_dir_name(),
            if is_dev_build() { "Ritsu-dev" } else { "Ritsu" }
        );
    }
}
