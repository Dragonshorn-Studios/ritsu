//! Identifiers shared with the TypeScript packages.
//!
//! `packages/protocol/ids.json` is the single source of truth: the extension
//! build reads it to write its manifests, and the app reads it here to decide
//! which extension ids may talk to it.

use std::sync::LazyLock;

use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ids {
    pub tauri_identifier: String,
    pub host_name: String,
    pub pipe_name: String,
    pub firefox_extension_id: String,
    pub chrome_dev_extension_id: String,
}

pub static IDS: LazyLock<Ids> = LazyLock::new(|| {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/protocol/ids.json"
    )))
    .expect("packages/protocol/ids.json must be valid")
});

/// Version of the `ritsu-core` crate, reported to clients until the host app
/// overrides it with the Tauri package version.
pub static VERSION: LazyLock<String> = LazyLock::new(|| env!("CARGO_PKG_VERSION").to_string());

/// Native messaging origins are Chrome extension ids followed by a slash.
pub fn chrome_origin(extension_id: &str) -> String {
    format!("chrome-extension://{extension_id}/")
}

/// File name of the Firefox host manifest, which Firefox passes back to us on
/// the command line and which therefore doubles as the "launched by a browser"
/// marker.
pub fn firefox_manifest_file_name() -> String {
    format!("{}.firefox.json", IDS.host_name)
}

/// File name of the Chrome host manifest.
pub fn chrome_manifest_file_name() -> String {
    format!("{}.chrome.json", IDS.host_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_json_holds_valid_identifiers() {
        assert!(IDS.host_name.starts_with("info.dragonshorn.ritsu"));
        assert!(IDS.firefox_extension_id.contains('@'));
        assert_eq!(IDS.chrome_dev_extension_id.len(), 32);
        assert!(IDS
            .chrome_dev_extension_id
            .chars()
            .all(|c| ('a'..='p').contains(&c)));
    }

    #[test]
    fn manifest_names_derive_from_the_host_name() {
        assert_eq!(
            firefox_manifest_file_name(),
            "info.dragonshorn.ritsu.host.firefox.json"
        );
    }
}
