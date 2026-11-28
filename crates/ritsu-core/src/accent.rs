//! Reading the Windows appearance settings the app follows.
//!
//! There is no Tauri API for these, so they come straight from the registry:
//! the accent color, and the Windows build number to decide whether Mica
//! exists on this machine.

use std::sync::LazyLock;

use winreg::enums::KEY_READ;
use winreg::{RegKey, HKCU, HKLM};

const DWM_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\DWM";
const EXPLORER_ACCENT_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\Accent";
const WINDOWS_NT_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";

fn read_dword(root: &RegKey, path: &str, name: &str) -> Option<u32> {
    root.open_subkey_with_flags(path, KEY_READ)
        .ok()?
        .get_value::<u32, _>(name)
        .ok()
}

fn hex(red: u32, green: u32, blue: u32) -> String {
    format!("#{red:02x}{green:02x}{blue:02x}")
}

/// A COLORREF (`0x00bbggrr`), as DWM's `AccentColor` stores it.
pub fn colorref_to_hex(color: u32) -> String {
    hex(color & 0xFF, (color >> 8) & 0xFF, (color >> 16) & 0xFF)
}

/// An ARGB value (`0xaarrggbb`), as Explorer's `AccentColorMenu` stores it.
pub fn argb_to_hex(color: u32) -> String {
    hex((color >> 16) & 0xFF, (color >> 8) & 0xFF, color & 0xFF)
}

/// The user's accent color (Settings > Personalization > Colors) as
/// `#rrggbb`, when Windows reports one.
///
/// Windows has kept it in two places: newer builds under DWM's key, older
/// ones (and some that dropped the DWM value) under Explorer's.
pub fn system_accent() -> Option<String> {
    if let Some(color) = read_dword(HKCU, DWM_KEY, "AccentColor") {
        return Some(colorref_to_hex(color));
    }
    read_dword(HKCU, EXPLORER_ACCENT_KEY, "AccentColorMenu").map(argb_to_hex)
}

static WINDOWS_BUILD: LazyLock<Option<u32>> = LazyLock::new(|| {
    read_dword(HKLM, WINDOWS_NT_KEY, "CurrentBuildNumber").or_else(|| {
        HKLM.open_subkey_with_flags(WINDOWS_NT_KEY, KEY_READ)
            .ok()?
            .get_value::<String, _>("CurrentBuild")
            .ok()?
            .parse()
            .ok()
    })
});

/// Windows 11 (build 22000) introduced Mica.
pub fn supports_mica() -> bool {
    WINDOWS_BUILD.unwrap_or(0) >= 22_000
}

/// Windows 10 version 1809 (build 17763) has acrylic blur.
pub fn supports_acrylic() -> bool {
    WINDOWS_BUILD.unwrap_or(0) >= 17_763
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accent_values_decode_in_their_two_byte_orders() {
        // 0x00bbggrr
        assert_eq!(colorref_to_hex(0x00D47800), "#0078d4");
        // 0xaarrggbb
        assert_eq!(argb_to_hex(0xFFB37922), "#b37922");
    }

    #[test]
    fn accent_is_formatted_as_hex_rgb() {
        // A machine may not report an accent color; when it does, the
        // format must be exact.
        if let Some(accent) = system_accent() {
            assert_eq!(accent.len(), 7);
            assert!(accent.starts_with('#'));
            assert!(accent[1..].chars().all(|c| c.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn backdrop_support_is_decided_by_build_number() {
        let build = WINDOWS_BUILD.unwrap_or(0);
        assert_eq!(supports_mica(), build >= 22_000);
        assert_eq!(supports_acrylic(), build >= 17_763);
    }
}
