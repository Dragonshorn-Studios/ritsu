//! Registering the app as a native messaging host for Chrome and Firefox.
//!
//! Both browsers look up hosts under `HKCU` (so no administrator rights are
//! needed) at `Software\<vendor>\NativeMessagingHosts\<name>`, whose default
//! value is the path of a small JSON manifest naming the executable and the
//! extensions allowed to talk to it. The two browsers name those extensions
//! differently: Chrome wants `allowed_origins`, Firefox `allowed_extensions`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use winreg::enums::KEY_READ;
use winreg::HKCU;

use crate::error::Result;
use crate::ids::{self, IDS};

const CHROME_KEY: &str = r"Software\Google\Chrome\NativeMessagingHosts";
const MOZILLA_KEY: &str = r"Software\Mozilla\NativeMessagingHosts";

static CHROME_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-p]{32}$").expect("valid regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestPaths {
    pub chrome: String,
    pub firefox: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationStatus {
    pub host_name: String,
    pub exe_path: String,
    pub manifests: ManifestPaths,
    /// Every Chrome extension allowed to talk to the app, as origins.
    pub chrome_origins: Vec<String>,
    pub firefox_extension_id: String,
    /// True when both browsers' registry keys point at up-to-date manifests.
    pub registered: bool,
    /// What is wrong, when `registered` is false.
    pub problems: Vec<String>,
}

fn display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn chrome_manifest_path(dir: &Path) -> PathBuf {
    dir.join(ids::chrome_manifest_file_name())
}

fn firefox_manifest_path(dir: &Path) -> PathBuf {
    dir.join(ids::firefox_manifest_file_name())
}

fn chrome_registry_key() -> String {
    format!(r"{CHROME_KEY}\{}", IDS.host_name)
}

fn firefox_registry_key() -> String {
    format!(r"{MOZILLA_KEY}\{}", IDS.host_name)
}

pub fn chrome_manifest(exe: &Path, extension_ids: &[String]) -> Value {
    json!({
        "name": IDS.host_name,
        "description": "Ritsu: sends YouTube and SoundCloud tracks from the browser extension to the desktop app",
        "path": display(exe),
        "type": "stdio",
        "allowed_origins": extension_ids.iter().map(|id| ids::chrome_origin(id)).collect::<Vec<_>>(),
    })
}

pub fn firefox_manifest(exe: &Path, extension_ids: &[String]) -> Value {
    json!({
        "name": IDS.host_name,
        "description": "Ritsu: sends YouTube and SoundCloud tracks from the browser extension to the desktop app",
        "path": display(exe),
        "type": "stdio",
        "allowed_extensions": extension_ids,
    })
}

fn read_registry(key_path: &str) -> Option<String> {
    HKCU.open_subkey_with_flags(key_path, KEY_READ)
        .ok()?
        .get_value("")
        .ok()
}

fn set_registry(key_path: &str, value: &str) -> std::io::Result<()> {
    let (key, _) = HKCU.create_subkey(key_path)?;
    key.set_value("", &value)
}

/// Records what is wrong with one browser's registration, if anything.
fn check(browser: &str, key_path: &str, wanted: &Value, problems: &mut Vec<String>) {
    let Some(registered_path) = read_registry(key_path) else {
        problems.push(format!("{browser} has no Ritsu entry yet."));
        return;
    };
    let on_disk = fs::read_to_string(&registered_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    match on_disk {
        Some(on_disk) if on_disk == *wanted => {}
        Some(_) => problems.push(format!(
            "The {browser} registration is out of date (it names another location or other extension ids)."
        )),
        None => problems.push(format!(
            "{browser} points at a manifest that cannot be read: {registered_path}"
        )),
    }
}

/// Whether both browsers are registered correctly for this executable.
pub fn status(dir: &Path, exe: &Path, chrome_ids: &[String]) -> RegistrationStatus {
    let chrome_origins = chrome_ids.iter().map(|id| ids::chrome_origin(id)).collect();
    let mut problems = Vec::new();
    check(
        "Chrome",
        &chrome_registry_key(),
        &chrome_manifest(exe, chrome_ids),
        &mut problems,
    );
    check(
        "Firefox",
        &firefox_registry_key(),
        &firefox_manifest(exe, std::slice::from_ref(&IDS.firefox_extension_id)),
        &mut problems,
    );
    RegistrationStatus {
        host_name: IDS.host_name.clone(),
        exe_path: display(exe),
        manifests: ManifestPaths {
            chrome: display(&chrome_manifest_path(dir)),
            firefox: display(&firefox_manifest_path(dir)),
        },
        chrome_origins,
        firefox_extension_id: IDS.firefox_extension_id.clone(),
        registered: problems.is_empty(),
        problems,
    }
}

fn write_if_changed(path: &Path, value: &Value) -> Result<()> {
    let text = format!("{}\n", serde_json::to_string_pretty(value)?);
    if fs::read_to_string(path).is_ok_and(|existing| existing == text) {
        return Ok(());
    }
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, &text)?;
    fs::rename(&temporary, path)?;
    Ok(())
}

/// Writes both manifests and points both browsers at them. Safe to call on
/// every start: unchanged files are left alone, so a development build and an
/// installed build simply take turns.
pub fn register(dir: &Path, exe: &Path, chrome_ids: &[String]) -> Result<RegistrationStatus> {
    if !exe.is_absolute() {
        return Err(crate::error::Error::internal(
            "The app's own location is not an absolute path, so it cannot be registered.",
        ));
    }
    let invalid = chrome_ids.iter().find(|id| !CHROME_ID.is_match(id));
    if let Some(id) = invalid {
        return Err(crate::error::Error::invalid_request(format!(
            "\"{id}\" is not a Chrome extension id."
        )));
    }
    fs::create_dir_all(dir)?;
    let chrome_path = chrome_manifest_path(dir);
    let firefox_path = firefox_manifest_path(dir);
    write_if_changed(&chrome_path, &chrome_manifest(exe, chrome_ids))?;
    write_if_changed(
        &firefox_path,
        &firefox_manifest(exe, std::slice::from_ref(&IDS.firefox_extension_id)),
    )?;
    set_registry(&chrome_registry_key(), &display(&chrome_path))?;
    set_registry(&firefox_registry_key(), &display(&firefox_path))?;
    Ok(status(dir, exe, chrome_ids))
}

/// Removes the registry entries and manifests.
pub fn unregister(dir: &Path) -> Result<()> {
    let _ = HKCU.delete_subkey(chrome_registry_key());
    let _ = HKCU.delete_subkey(firefox_registry_key());
    let _ = fs::remove_file(chrome_manifest_path(dir));
    let _ = fs::remove_file(firefox_manifest_path(dir));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_manifest_lists_extension_origins() {
        let manifest = chrome_manifest(
            Path::new(r"C:\Apps\ritsu.exe"),
            &["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()],
        );
        assert_eq!(
            manifest,
            json!({
                "name": "info.dragonshorn.ritsu.host",
                "description": "Ritsu: sends YouTube and SoundCloud tracks from the browser extension to the desktop app",
                "path": "C:\\Apps\\ritsu.exe",
                "type": "stdio",
                "allowed_origins": ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]
            })
        );
        assert!(manifest.get("allowed_extensions").is_none());
    }

    #[test]
    fn firefox_manifest_lists_extension_ids() {
        let manifest = firefox_manifest(Path::new("ritsu.exe"), &["ritsu@dragonshorn.info".into()]);
        assert_eq!(
            manifest["allowed_extensions"],
            json!(["ritsu@dragonshorn.info"])
        );
        assert!(manifest.get("allowed_origins").is_none());
        assert_eq!(manifest["type"], "stdio");
    }

    #[test]
    fn register_refuses_bad_ids_and_relative_executables() {
        let dir = tempfile::TempDir::new().unwrap();
        let error = register(dir.path(), Path::new("ritsu.exe"), &[]).unwrap_err();
        assert!(error.message.contains("absolute"));

        let error = register(
            dir.path(),
            Path::new(r"C:\Apps\ritsu.exe"),
            &["not-an-id".to_string()],
        )
        .unwrap_err();
        assert!(error.message.contains("Chrome extension id"));
    }

    #[test]
    fn status_describes_an_unregistered_app() {
        // Uses the real registry, read-only. Whatever this machine has, the
        // answer must be self-consistent.
        let dir = tempfile::TempDir::new().unwrap();
        let status = status(dir.path(), Path::new(r"C:\Apps\ritsu.exe"), &[]);
        assert_eq!(status.registered, status.problems.is_empty());
        assert!(status.manifests.chrome.ends_with(".chrome.json"));
        assert!(status.manifests.firefox.ends_with(".firefox.json"));
    }

    #[test]
    fn host_name_is_a_valid_native_messaging_name() {
        // Lowercase letters, digits, underscores and dots only.
        assert!(IDS
            .host_name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_'));
        assert!(chrome_registry_key().starts_with(r"Software\Google\Chrome\NativeMessagingHosts\"));
        assert!(firefox_registry_key().starts_with(r"Software\Mozilla\NativeMessagingHosts\"));
    }
}
