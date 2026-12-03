//! User settings, persisted as JSON in the roaming app folder.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

use crate::error::{Error, Result};
use crate::library;
use crate::paths::AppPaths;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioQuality {
    /// Variable bitrate, yt-dlp's best (roughly 245 kbps on average).
    Vbr0,
    K320,
    K192,
    K128,
}

impl AudioQuality {
    /// The value passed to yt-dlp's `--audio-quality`.
    pub fn yt_dlp_value(self) -> &'static str {
        match self {
            Self::Vbr0 => "0",
            Self::K320 => "320K",
            Self::K192 => "192K",
            Self::K128 => "128K",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Vbr0 => "High (VBR)",
            Self::K320 => "320 kbps",
            Self::K192 => "192 kbps",
            Self::K128 => "128 kbps",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    /// The music library folder, or `None` until the user picks one.
    pub library_dir: Option<String>,
    /// How finished files are laid out inside the library folder.
    pub layout_template: String,
    pub audio_quality: AudioQuality,
    pub theme_mode: ThemeMode,
    pub use_system_accent: bool,
    pub notifications: bool,
    /// Extra Chrome extension ids allowed to talk to the app, besides the
    /// development id pinned in the repo (for a Web Store install).
    pub chrome_extension_ids: Vec<String>,
    /// Re-register the browser integration on every start, so it keeps
    /// pointing at the exe that is actually running.
    pub auto_register_host: bool,
    /// Also save each album's cover as `cover.jpg` in its folder, for
    /// players and Windows Explorer folder pictures.
    pub save_album_art_file: bool,
    /// Look for a newer version of Ritsu shortly after the app starts.
    /// Nothing is downloaded until the user asks for it.
    pub check_for_updates: bool,
    /// Set once the folder layout has been moved from the earlier default to
    /// the album-artist one, so that a user who deliberately goes back to the
    /// old layout keeps it. Absent (false) in settings from before.
    #[serde(default)]
    pub layout_migrated: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            library_dir: None,
            layout_template: library::DEFAULT_TEMPLATE.to_string(),
            audio_quality: AudioQuality::Vbr0,
            theme_mode: ThemeMode::System,
            use_system_accent: true,
            notifications: true,
            chrome_extension_ids: Vec::new(),
            auto_register_host: true,
            save_album_art_file: false,
            check_for_updates: true,
            layout_migrated: false,
        }
    }
}

static CHROME_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-p]{32}$").expect("valid regex"));

/// Rejects settings the rest of the app could not work with.
pub fn validate(settings: &Settings) -> Result<()> {
    if let Some(dir) = &settings.library_dir {
        let dir = dir.trim();
        if dir.is_empty() {
            return Err(Error::invalid_request("The music folder cannot be empty."));
        }
        let path = PathBuf::from(dir);
        if !path.is_absolute() {
            return Err(Error::invalid_request(
                "Choose an absolute path for the music folder.",
            ));
        }
    }
    library::validate_template(&settings.layout_template)
        .map_err(|reason| Error::invalid_request(format!("Folder layout: {reason}")))?;
    for id in &settings.chrome_extension_ids {
        if !CHROME_ID.is_match(id) {
            return Err(Error::invalid_request(format!(
                "\"{id}\" is not a Chrome extension id (32 letters from a to p)."
            )));
        }
    }
    Ok(())
}

/// Settings held in memory and written back atomically after each change.
pub struct ConfigStore {
    path: PathBuf,
    settings: Mutex<Settings>,
}

impl ConfigStore {
    /// Loads the file, falling back to defaults if it is missing or corrupt.
    /// A corrupt file is kept beside the new one as `config.json.broken` so it
    /// can be inspected rather than silently replaced.
    pub fn load(paths: &AppPaths) -> Result<Self> {
        let loaded = match fs::read_to_string(paths.config_file()) {
            Ok(text) => match serde_json::from_str::<Settings>(&text) {
                Ok(settings) if validate(&settings).is_ok() => Some(settings),
                _ => {
                    let _ = fs::copy(
                        paths.config_file(),
                        paths.config_file().with_extension("json.broken"),
                    );
                    None
                }
            },
            Err(_) => None,
        };
        // Albums are filed under their own artist now: a layout left at the
        // earlier default follows once, and the marker set here keeps a
        // later, deliberate return to the old layout from being undone. The
        // write is a nicety, not a condition: if it cannot be had right now
        // (the file is locked, the disk is full), the app starts anyway with
        // the layout migrated in memory, and the file follows on a later
        // save.
        let loaded = loaded.map(|mut settings| {
            if !settings.layout_migrated
                && settings.layout_template == library::LEGACY_DEFAULT_TEMPLATE
            {
                settings.layout_template = library::DEFAULT_TEMPLATE.to_string();
            }
            settings.layout_migrated = true;
            settings
        });
        let store = Self {
            path: paths.config_file(),
            settings: Mutex::new(loaded.unwrap_or_default()),
        };
        let _ = store.update(store.get());
        Ok(store)
    }

    pub fn get(&self) -> Settings {
        self.settings.lock().expect("settings lock").clone()
    }

    pub fn update(&self, next: Settings) -> Result<Settings> {
        validate(&next)?;
        let text = serde_json::to_string_pretty(&next)?;
        let tmp = self.path.with_extension("json.tmp");
        crate::paths::ensure_parent(&tmp)?;
        fs::write(&tmp, text)?;
        fs::rename(&tmp, &self.path)?;
        *self.settings.lock().expect("settings lock") = next.clone();
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn default_settings_round_trip_through_json() {
        let settings = Settings::default();
        let text = serde_json::to_string(&settings).unwrap();
        let back: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(back, settings);
        assert!(text.contains("\"layoutTemplate\""));
        assert!(text.contains("\"audioQuality\":\"vbr0\""));
    }

    #[test]
    fn the_update_look_is_saved_under_the_name_the_window_uses() {
        // The window sends "checkForUpdates". Under another name the setting
        // would be refused, or quietly back at its default, and the switch in
        // Settings would say one thing while the app does another.
        let text = serde_json::to_string(&Settings::default()).unwrap();
        assert!(text.contains("\"checkForUpdates\":true"));

        // A config saved before the setting existed still loads.
        let mut older = serde_json::to_value(Settings::default()).unwrap();
        older.as_object_mut().unwrap().remove("checkForUpdates");
        let back: Settings = serde_json::from_value(older).unwrap();
        assert!(back.check_for_updates);
    }

    #[test]
    fn unknown_fields_are_rejected_so_typos_do_not_hide() {
        let err = serde_json::from_str::<Settings>(r#"{"libraryDirr": "C:/x"}"#);
        assert!(err.is_err());
    }

    #[test]
    fn validate_catches_bad_extension_ids_and_layouts() {
        let bad_id = Settings {
            chrome_extension_ids: vec!["not-an-id".into()],
            ..Settings::default()
        };
        assert!(validate(&bad_id).is_err());

        let bad_layout = Settings {
            layout_template: "{bogus}/{title}".into(),
            ..Settings::default()
        };
        assert!(validate(&bad_layout).is_err());

        assert!(validate(&Settings::default()).is_ok());
    }

    #[test]
    fn a_layout_left_at_the_earlier_default_moves_to_the_new_one() {
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().to_path_buf(),
            local: dir.path().join("local"),
        };
        let write = |template: &str| {
            let settings = Settings {
                layout_template: template.into(),
                ..Settings::default()
            };
            fs::write(
                paths.config_file(),
                serde_json::to_string(&settings).unwrap(),
            )
            .unwrap();
        };

        write(library::LEGACY_DEFAULT_TEMPLATE);
        let store = ConfigStore::load(&paths).unwrap();
        assert_eq!(store.get().layout_template, library::DEFAULT_TEMPLATE);
        // Written back at once, so that Settings shows it too.
        let on_disk: Settings =
            serde_json::from_str(&fs::read_to_string(paths.config_file()).unwrap()).unwrap();
        assert_eq!(on_disk.layout_template, library::DEFAULT_TEMPLATE);

        // A layout of the user's own is not touched.
        let own = "{artist}/[{year}] {album}/{track} - {title}";
        write(own);
        assert_eq!(
            ConfigStore::load(&paths).unwrap().get().layout_template,
            own
        );
    }

    #[test]
    fn a_deliberate_return_to_the_earlier_layout_is_kept() {
        let dir = TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().to_path_buf(),
            local: dir.path().join("local"),
        };
        let settings = Settings {
            layout_template: library::LEGACY_DEFAULT_TEMPLATE.into(),
            layout_migrated: true,
            ..Settings::default()
        };
        fs::write(
            paths.config_file(),
            serde_json::to_string(&settings).unwrap(),
        )
        .unwrap();

        assert_eq!(
            ConfigStore::load(&paths).unwrap().get().layout_template,
            library::LEGACY_DEFAULT_TEMPLATE
        );
    }

    #[test]
    fn a_missing_settings_file_is_written_back_with_the_defaults() {
        let dir = TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().to_path_buf(),
            local: dir.path().join("local"),
        };
        assert!(!paths.config_file().exists());
        let store = ConfigStore::load(&paths).unwrap();
        assert_eq!(store.get().layout_template, library::DEFAULT_TEMPLATE);
        assert!(paths.config_file().exists());
    }

    #[test]
    fn audio_quality_maps_to_yt_dlp_values() {
        assert_eq!(AudioQuality::Vbr0.yt_dlp_value(), "0");
        assert_eq!(AudioQuality::K320.yt_dlp_value(), "320K");
    }
}
