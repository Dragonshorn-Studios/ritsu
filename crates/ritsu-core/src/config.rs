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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum CookieMode {
    #[default]
    Off,
    Browser,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CookieBrowser {
    Firefox,
    Chrome,
    Edge,
    Brave,
    Vivaldi,
    Opera,
    Chromium,
}

impl CookieBrowser {
    /// The name a person knows the browser by.
    pub fn label(self) -> &'static str {
        match self {
            Self::Firefox => "Firefox",
            Self::Chrome => "Chrome",
            Self::Edge => "Edge",
            Self::Brave => "Brave",
            Self::Vivaldi => "Vivaldi",
            Self::Opera => "Opera",
            Self::Chromium => "Chromium",
        }
    }

    /// The name passed to yt-dlp's `--cookies-from-browser`.
    pub fn yt_dlp_name(self) -> &'static str {
        match self {
            Self::Firefox => "firefox",
            Self::Chrome => "chrome",
            Self::Edge => "edge",
            Self::Brave => "brave",
            Self::Vivaldi => "vivaldi",
            Self::Opera => "opera",
            Self::Chromium => "chromium",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct YouTubeCookies {
    pub mode: CookieMode,
    pub browser: Option<CookieBrowser>,
    /// Optional browser profile name or directory (e.g. a Firefox profile folder).
    pub profile: Option<String>,
    /// Optional Firefox container name (`"none"` for no container).
    pub container: Option<String>,
    /// Path to a Netscape `cookies.txt` file when `mode == File`.
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum PoTokenMode {
    #[default]
    Off,
    /// Local Node.js `bgutil` server downloaded and managed by Ritsu.
    ManagedNode,
    /// External `bgutil`-compatible HTTP server (Docker, local service, LAN).
    External,
}

pub const DEFAULT_POT_URL: &str = "http://127.0.0.1:4416";

fn default_pot_url() -> String {
    DEFAULT_POT_URL.to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PoTokenSettings {
    pub mode: PoTokenMode,
    pub external_url: String,
}

impl Default for PoTokenSettings {
    fn default() -> Self {
        Self {
            mode: PoTokenMode::Off,
            external_url: default_pot_url(),
        }
    }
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
    /// Pace YouTube requests and pause between consecutive YouTube tracks in
    /// the queue so YouTube is less likely to rate-limit albums.
    pub youtube_slow_mode: bool,
    /// Optional browser or `cookies.txt` sign-in passed to yt-dlp for YouTube.
    pub youtube_cookies: YouTubeCookies,
    /// Optional PO Token generator passed to yt-dlp for YouTube.
    pub youtube_po_token: PoTokenSettings,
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
            youtube_slow_mode: false,
            youtube_cookies: YouTubeCookies::default(),
            youtube_po_token: PoTokenSettings::default(),
        }
    }
}

static CHROME_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-p]{32}$").expect("valid regex"));

/// Validates a `bgutil` HTTP server base URL (`http://` or `https://` with a host).
pub fn validate_pot_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| Error::invalid_request("The PO token server address is not a valid URL."))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(Error::invalid_request(
            "The PO token server address must start with http:// or https://.",
        ));
    }
    Ok(trimmed.to_string())
}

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
    match settings.youtube_cookies.mode {
        CookieMode::Off => {}
        CookieMode::Browser => {
            if settings.youtube_cookies.browser.is_none() {
                return Err(Error::invalid_request(
                    "Choose a browser to read YouTube cookies from.",
                ));
            }
        }
        CookieMode::File => {
            let path = settings
                .youtube_cookies
                .file_path
                .as_deref()
                .map(str::trim)
                .unwrap_or("");
            if path.is_empty() {
                return Err(Error::invalid_request(
                    "Choose a cookies.txt file for YouTube.",
                ));
            }
            if !PathBuf::from(path).is_absolute() {
                return Err(Error::invalid_request(
                    "Choose an absolute path for the cookies.txt file.",
                ));
            }
        }
    }
    if settings.youtube_po_token.mode == PoTokenMode::External {
        validate_pot_url(&settings.youtube_po_token.external_url)?;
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
        // earlier default follows once, and the marker laid down afterwards
        // keeps a later, deliberate return to the old layout from being
        // undone. The settings are written before the marker: if that write
        // cannot be had right now (the file is locked, the disk is full),
        // no marker is laid and the migration is simply tried again next
        // start — the app starts either way. The marker is a file of its
        // own, beside the settings rather than a field in them: a field
        // there would make every earlier build unable to read the settings
        // file, and reset everything.
        let marker = paths.roaming.join(".layout-migrated");
        let migrated_now = !marker.exists();
        let loaded = loaded.map(|mut settings| {
            if migrated_now && settings.layout_template == library::LEGACY_DEFAULT_TEMPLATE {
                settings.layout_template = library::DEFAULT_TEMPLATE.to_string();
            }
            settings
        });
        let store = Self {
            path: paths.config_file(),
            settings: Mutex::new(loaded.unwrap_or_default()),
        };
        if migrated_now && store.update(store.get()).is_ok() {
            let _ = fs::write(
                &marker,
                b"albums are filed under their artist
",
            );
        }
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

        // A layout of the user's own is not touched.
        let own = "{artist}/[{year}] {album}/{track} - {title}";
        write(own);
        assert_eq!(
            ConfigStore::load(&paths).unwrap().get().layout_template,
            own
        );
    }

    #[test]
    fn a_deliberate_return_to_the_earlier_layout_is_kept_once_the_marker_is_laid_down() {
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
        let marker = paths.roaming.join(".layout-migrated");

        // The first load migrates and lays the marker down...
        write(library::LEGACY_DEFAULT_TEMPLATE);
        assert_eq!(
            ConfigStore::load(&paths).unwrap().get().layout_template,
            library::DEFAULT_TEMPLATE
        );
        assert!(marker.exists());

        // ...and a later, deliberate return to the earlier layout is kept.
        write(library::LEGACY_DEFAULT_TEMPLATE);
        assert_eq!(
            ConfigStore::load(&paths).unwrap().get().layout_template,
            library::LEGACY_DEFAULT_TEMPLATE
        );
    }

    #[test]
    fn audio_quality_maps_to_yt_dlp_values() {
        assert_eq!(AudioQuality::Vbr0.yt_dlp_value(), "0");
        assert_eq!(AudioQuality::K320.yt_dlp_value(), "320K");
    }

    #[test]
    fn youtube_settings_default_safely_and_load_from_older_configs() {
        let settings = Settings::default();
        assert!(!settings.youtube_slow_mode);
        assert_eq!(settings.youtube_cookies.mode, CookieMode::Off);
        assert_eq!(settings.youtube_po_token.mode, PoTokenMode::Off);
        assert_eq!(settings.youtube_po_token.external_url, DEFAULT_POT_URL);

        // A config saved before YouTube settings existed still loads with defaults.
        let mut older = serde_json::to_value(&settings).unwrap();
        let map = older.as_object_mut().unwrap();
        map.remove("youtubeSlowMode");
        map.remove("youtubeCookies");
        map.remove("youtubePoToken");
        let back: Settings = serde_json::from_value(older).unwrap();
        assert_eq!(back, settings);
    }

    #[test]
    fn validate_checks_youtube_cookies_and_po_token_url() {
        let missing_browser = Settings {
            youtube_cookies: YouTubeCookies {
                mode: CookieMode::Browser,
                browser: None,
                ..YouTubeCookies::default()
            },
            ..Settings::default()
        };
        assert!(validate(&missing_browser).is_err());

        let relative_cookies = Settings {
            youtube_cookies: YouTubeCookies {
                mode: CookieMode::File,
                file_path: Some("cookies.txt".into()),
                ..YouTubeCookies::default()
            },
            ..Settings::default()
        };
        assert!(validate(&relative_cookies).is_err());

        let ok_cookies = Settings {
            youtube_cookies: YouTubeCookies {
                mode: CookieMode::File,
                file_path: Some("C:\\Users\\me\\cookies.txt".into()),
                ..YouTubeCookies::default()
            },
            ..Settings::default()
        };
        assert!(validate(&ok_cookies).is_ok());

        let bad_pot = Settings {
            youtube_po_token: PoTokenSettings {
                mode: PoTokenMode::External,
                external_url: "ftp://example.com".into(),
            },
            ..Settings::default()
        };
        assert!(validate(&bad_pot).is_err());

        let ok_pot = Settings {
            youtube_po_token: PoTokenSettings {
                mode: PoTokenMode::External,
                external_url: "http://127.0.0.1:4416/".into(),
            },
            ..Settings::default()
        };
        assert!(validate(&ok_pot).is_ok());
        assert_eq!(
            validate_pot_url("http://127.0.0.1:4416/").unwrap(),
            "http://127.0.0.1:4416"
        );
    }
}
