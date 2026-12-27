//! YouTube browser profile discovery, `cookies.txt` checks, and JS runtime
//! detection (`deno` / `node`).
//!
//! Read-only metadata inspection only: Ritsu never opens browser cookie
//! databases or reads/logs cookie values itself. `yt-dlp` handles reading
//! browser cookies or `cookies.txt` at invocation time.

use std::collections::HashSet;
use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::config::CookieBrowser;
use crate::error::{Error, Result};
use crate::process;

/// Cap when inspecting a user-selected `cookies.txt` file (10 MB).
const MAX_COOKIES_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum JsRuntimeKind {
    Deno,
    Node,
}

impl JsRuntimeKind {
    pub fn yt_dlp_name(self) -> &'static str {
        match self {
            Self::Deno => "deno",
            Self::Node => "node",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Deno => "Deno",
            Self::Node => "Node.js",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsRuntimeInfo {
    pub kind: JsRuntimeKind,
    pub path: String,
    pub version: String,
    pub supported: bool,
    /// Why a runtime that is on PATH could not be asked for its version: it
    /// is installed, and does not run. `None` for one that answered.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProfile {
    pub browser: CookieBrowser,
    /// Directory or profile name passed to yt-dlp `--cookies-from-browser`.
    pub id: String,
    /// Friendly display label.
    pub label: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookiesFileCheck {
    pub ok: bool,
    pub youtube_cookies: usize,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeCheckItem {
    pub id: String,
    pub label: String,
    pub ok: bool,
    pub detail: String,
}

use crate::pot::PoTokenStatus;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeDiagnostics {
    pub node: Option<JsRuntimeInfo>,
    pub deno: Option<JsRuntimeInfo>,
    pub npm_available: bool,
    pub js_runtime: Option<JsRuntimeInfo>,
    pub profiles: Vec<BrowserProfile>,
    pub pot: PoTokenStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeTestResult {
    pub ok: bool,
    pub checks: Vec<YouTubeCheckItem>,
}

/// Parses `node --version` output (e.g. `"v24.14.1"`). Supported: `>= 22.0.0`.
pub fn parse_node_version(raw: &str) -> Option<(u32, u32, u32)> {
    let first = raw.lines().next()?.trim();
    let stripped = first.strip_prefix('v').unwrap_or(first);
    let mut parts = stripped.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts
        .next()
        .and_then(|p| p.split(['-', '+']).next())
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

/// Parses `deno --version` output (e.g. `"deno 2.1.4 (stable, ...)"`).
/// Whether yt-dlp will run it is [`is_supported_version`].
pub fn parse_deno_version(raw: &str) -> Option<(u32, u32, u32)> {
    let first = raw.lines().next()?.trim();
    let token = first
        .split_whitespace()
        .find(|part| part.chars().next().is_some_and(|c| c.is_ascii_digit()))?;
    let mut parts = token.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts
        .next()
        .and_then(|p| p.split(['-', '+']).next())
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

/// Locates `npm-cli.js` beside a `node.exe` installation so `npm` can be run
/// directly with `node.exe` (no `cmd.exe` wrapper, clean child kill).
pub fn find_npm_cli_beside(node_exe: &Path) -> Option<PathBuf> {
    let dir = node_exe.parent()?;
    let cli = dir
        .join("node_modules")
        .join("npm")
        .join("bin")
        .join("npm-cli.js");
    cli.is_file().then_some(cli)
}

/// Fallback check for `npm.cmd` on PATH or beside `node.exe`.
pub fn find_npm_cmd(node_exe: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = node_exe.and_then(Path::parent) {
        let beside = dir.join("npm.cmd");
        if beside.is_file() {
            return Some(beside);
        }
    }
    find_on_path("npm.cmd")
}

/// The oldest runtime of each kind that yt-dlp runs its challenge solver on:
/// `MIN_SUPPORTED_VERSION` of `yt_dlp/utils/_jsruntime.py` in yt-dlp 2026.11.23.
const NODE_MINIMUM: (u32, u32, u32) = (22, 0, 0);
const DENO_MINIMUM: (u32, u32, u32) = (2, 3, 0);

/// Whether a runtime of this kind at `version` is one yt-dlp will run.
pub fn is_supported_version(kind: JsRuntimeKind, version: (u32, u32, u32)) -> bool {
    let minimum = match kind {
        JsRuntimeKind::Deno => DENO_MINIMUM,
        JsRuntimeKind::Node => NODE_MINIMUM,
    };
    version >= minimum
}

/// Looks for `exe` on PATH and asks it its version. `None` when it is not
/// there; a runtime that is there but does not answer is still returned, with
/// `problem` set, so nobody is told to install what they already have.
fn detect_runtime(
    exe: &str,
    kind: JsRuntimeKind,
    parse: fn(&str) -> Option<(u32, u32, u32)>,
) -> Option<JsRuntimeInfo> {
    let path = find_on_path(exe)?;
    let mut found = JsRuntimeInfo {
        kind,
        path: path.to_string_lossy().to_string(),
        version: String::new(),
        supported: false,
        problem: None,
    };
    let version = match process::capture(
        process::base_command(&path).arg("--version"),
        Duration::from_secs(10),
        &format!("Reading the {} version", kind.label()),
    ) {
        Ok(version) => version,
        Err(error) => {
            found.problem = Some(format!("it did not answer --version ({})", error.message));
            return Some(found);
        }
    };
    match parse(&version) {
        Some(parsed @ (major, minor, patch)) => {
            if kind == JsRuntimeKind::Node {
                found.version = format!("v{major}.{minor}.{patch}");
            } else {
                found.version = format!("{major}.{minor}.{patch}");
            }
            found.supported = is_supported_version(kind, parsed);
        }
        None => {
            found.problem = Some(format!(
                "its answer to --version was not a version ({}).",
                crate::util::collapse_ws(&version)
            ));
        }
    }
    Some(found)
}

pub fn detect_node() -> Option<JsRuntimeInfo> {
    detect_runtime("node.exe", JsRuntimeKind::Node, parse_node_version)
}

pub fn detect_deno() -> Option<JsRuntimeInfo> {
    detect_runtime("deno.exe", JsRuntimeKind::Deno, parse_deno_version)
}

/// Picks the best supported JS runtime for yt-dlp (`--js-runtimes`).
/// Prefers Deno (yt-dlp's default) when supported, else Node >= 22.
pub fn preferred_js_runtime(
    deno: Option<&JsRuntimeInfo>,
    node: Option<&JsRuntimeInfo>,
) -> Option<JsRuntimeInfo> {
    if let Some(deno) = deno.filter(|r| r.supported) {
        return Some(deno.clone());
    }
    node.filter(|r| r.supported).cloned()
}

/// Parses Firefox's `profiles.ini`, returning `(directory_or_path, display_name, is_default)`.
pub fn parse_firefox_profiles_ini(ini: &str) -> Vec<(String, String, bool)> {
    let mut profiles = Vec::new();
    let mut in_profile = false;
    let mut name = String::new();
    let mut path = String::new();
    let mut is_relative = true;
    let mut is_default = false;

    let flush = |profiles: &mut Vec<(String, String, bool)>,
                 in_profile: bool,
                 name: &str,
                 path: &str,
                 is_relative: bool,
                 is_default: bool| {
        if !in_profile || path.is_empty() {
            return;
        }
        let id = if is_relative {
            Path::new(path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(path)
                .to_string()
        } else {
            path.to_string()
        };
        let label = if name.is_empty() {
            id.clone()
        } else {
            name.to_string()
        };
        profiles.push((id, label, is_default));
    };

    for raw_line in ini.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            flush(
                &mut profiles,
                in_profile,
                &name,
                &path,
                is_relative,
                is_default,
            );
            let section = &line[1..line.len() - 1];
            in_profile = section.starts_with("Profile");
            name.clear();
            path.clear();
            is_relative = true;
            is_default = false;
            continue;
        }
        if !in_profile {
            continue;
        }
        if let Some((key, val)) = line.split_once('=') {
            match key.trim() {
                "Name" => name = val.trim().to_string(),
                "Path" => path = val.trim().to_string(),
                "IsRelative" => is_relative = val.trim() != "0",
                "Default" => is_default = val.trim() == "1",
                _ => {}
            }
        }
    }
    flush(
        &mut profiles,
        in_profile,
        &name,
        &path,
        is_relative,
        is_default,
    );
    profiles
}

/// Discovers Firefox profiles from `<roaming>/Mozilla/Firefox`.
pub fn discover_firefox_profiles_in(roaming_dir: &Path) -> Vec<BrowserProfile> {
    let base = roaming_dir.join("Mozilla").join("Firefox");
    let profiles_dir = base.join("Profiles");
    let ini_path = base.join("profiles.ini");

    let mut seen = HashSet::new();
    let mut out = Vec::new();

    if let Ok(ini) = fs::read_to_string(&ini_path) {
        for (id, label, is_default) in parse_firefox_profiles_ini(&ini) {
            let exists = profiles_dir.join(&id).is_dir() || Path::new(&id).is_dir();
            if exists && seen.insert(id.clone()) {
                out.push(BrowserProfile {
                    browser: CookieBrowser::Firefox,
                    id,
                    label,
                    is_default,
                });
            }
        }
    }

    if out.is_empty() && profiles_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&profiles_dir) {
            let mut dirs: Vec<String> = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
                .filter_map(|entry| entry.file_name().into_string().ok())
                .collect();
            dirs.sort();
            for id in dirs {
                if seen.insert(id.clone()) {
                    let label = id
                        .split_once('.')
                        .map(|(_, rest)| rest)
                        .filter(|rest| !rest.is_empty())
                        .unwrap_or(&id)
                        .to_string();
                    let is_default = id.to_ascii_lowercase().contains("default-release");
                    out.push(BrowserProfile {
                        browser: CookieBrowser::Firefox,
                        id,
                        label,
                        is_default,
                    });
                }
            }
        }
    }

    // Put the default profile first.
    out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.label.cmp(&b.label)));
    out
}

/// Discovers Chromium-family profiles inside a browser's User Data directory.
pub fn discover_chromium_profiles_in(
    browser: CookieBrowser,
    user_data_dir: &Path,
) -> Vec<BrowserProfile> {
    if !user_data_dir.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(user_data_dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name == "Default" || name.starts_with("Profile "))
        .collect();
    dirs.sort_by(|a, b| {
        let a_def = a == "Default";
        let b_def = b == "Default";
        b_def.cmp(&a_def).then(a.cmp(b))
    });
    dirs.into_iter()
        .map(|id| {
            let is_default = id == "Default";
            let label = if is_default {
                "Default".to_string()
            } else {
                id.clone()
            };
            BrowserProfile {
                browser,
                id,
                label,
                is_default,
            }
        })
        .collect()
}

/// Discovers installed browser profiles across Firefox and Chromium browsers.
pub fn discover_browser_profiles() -> Vec<BrowserProfile> {
    let mut profiles = Vec::new();
    if let Some(roaming) = env::var_os("APPDATA") {
        profiles.extend(discover_firefox_profiles_in(Path::new(&roaming)));
    }
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        let local = Path::new(&local);
        let chromium_dirs = [
            (
                CookieBrowser::Chrome,
                local.join("Google").join("Chrome").join("User Data"),
            ),
            (
                CookieBrowser::Edge,
                local.join("Microsoft").join("Edge").join("User Data"),
            ),
            (
                CookieBrowser::Brave,
                local
                    .join("BraveSoftware")
                    .join("Brave-Browser")
                    .join("User Data"),
            ),
            (
                CookieBrowser::Vivaldi,
                local.join("Vivaldi").join("User Data"),
            ),
            (
                CookieBrowser::Chromium,
                local.join("Chromium").join("User Data"),
            ),
        ];
        for (browser, dir) in chromium_dirs {
            profiles.extend(discover_chromium_profiles_in(browser, &dir));
        }
    }
    profiles
}

/// Builds the value for yt-dlp's `--cookies-from-browser BROWSER[:PROFILE][::CONTAINER]`.
pub fn format_cookies_from_browser(
    browser: CookieBrowser,
    profile: Option<&str>,
    container: Option<&str>,
) -> String {
    let mut spec = browser.yt_dlp_name().to_string();
    // Opera is read without one: yt-dlp has it among its browsers without
    // profiles, and names a profile kept for it an error in its log.
    let profile = profile
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|_| browser != CookieBrowser::Opera);
    // Containers are Firefox's alone: a name kept from a Firefox choice is
    // left out for any other browser, which would take it for a profile clause.
    let container = container
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|_| browser == CookieBrowser::Firefox);
    match (profile, container) {
        (Some(p), Some(c)) => {
            spec.push(':');
            spec.push_str(p);
            spec.push_str("::");
            spec.push_str(c);
        }
        (Some(p), None) => {
            spec.push(':');
            spec.push_str(p);
        }
        (None, Some(c)) => {
            spec.push_str("::");
            spec.push_str(c);
        }
        (None, None) => {}
    }
    spec
}

/// Inspects a Netscape `cookies.txt` file without ever reading or returning
/// cookie values into logs or responses.
pub fn check_cookies_file(path: &Path) -> Result<CookiesFileCheck> {
    let meta = fs::metadata(path)
        .map_err(|_| Error::not_found("That cookies.txt file could not be found."))?;
    if !meta.is_file() {
        return Err(Error::invalid_request("That path is not a file."));
    }
    if meta.len() > MAX_COOKIES_FILE_BYTES {
        return Err(Error::invalid_request(
            "That file is too large to be a cookies.txt file.",
        ));
    }
    let mut file = File::open(path)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8(bytes)
        .map_err(|_| Error::invalid_request("The cookies.txt file is not valid UTF-8 text."))?;
    Ok(inspect_cookies_text(&text))
}

/// Pure inspection of Netscape `cookies.txt` contents.
pub fn inspect_cookies_text(text: &str) -> CookiesFileCheck {
    /// A cookie's domain column names YouTube itself or a subdomain of it.
    fn is_youtube_cookie_domain(raw: &str) -> bool {
        let host = raw.trim().trim_start_matches('.').to_ascii_lowercase();
        host == "youtube.com" || host.ends_with(".youtube.com")
    }

    let mut has_header = false;
    let mut valid_lines = 0usize;
    let mut youtube_cookies = 0usize;

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        // A cookie no script may read is written by curl and the browser
        // extensions with this mark in front of its domain. It is a cookie
        // line all the same (yt-dlp reads it), not a comment.
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with("# Netscape HTTP Cookie File") || line.starts_with("# HTTP Cookie File")
        {
            has_header = true;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 7 {
            valid_lines += 1;
            if is_youtube_cookie_domain(cols[0]) {
                youtube_cookies += 1;
            }
        }
    }

    if valid_lines == 0 {
        return CookiesFileCheck {
            ok: false,
            youtube_cookies: 0,
            message: "This does not look like a Netscape cookies.txt file (no 7-column cookie lines found).".into(),
        };
    }
    if youtube_cookies == 0 {
        return CookiesFileCheck {
            ok: false,
            youtube_cookies: 0,
            message: format!(
                "Found {valid_lines} cookie lines, but none are for youtube.com. Make sure you exported while signed in to YouTube."
            ),
        };
    }
    let header_note = if has_header {
        ""
    } else {
        " (missing Netscape header comment, but cookie lines look valid)"
    };
    CookiesFileCheck {
        ok: true,
        youtube_cookies,
        message: format!("Looks good: {youtube_cookies} YouTube cookies found{header_note}."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_node_and_deno_versions() {
        assert_eq!(parse_node_version("v24.14.1\n"), Some((24, 14, 1)));
        assert_eq!(parse_node_version("v22.0.0-nightly"), Some((22, 0, 0)));
        assert_eq!(parse_node_version("not a version"), None);

        assert_eq!(
            parse_deno_version("deno 2.3.1 (stable, release, x86_64-pc-windows-msvc)\nv8 13.0"),
            Some((2, 3, 1))
        );
        assert_eq!(parse_deno_version("deno 1.45.2"), Some((1, 45, 2)));
        assert_eq!(parse_deno_version("garbage"), None);
    }

    #[test]
    fn a_runtime_is_only_passed_to_yt_dlp_from_the_version_it_runs() {
        // yt-dlp's own floors: passed anything older, it refuses the runtime.
        assert!(!is_supported_version(JsRuntimeKind::Node, (21, 99, 9)));
        assert!(is_supported_version(JsRuntimeKind::Node, (22, 0, 0)));
        assert!(is_supported_version(JsRuntimeKind::Node, (24, 14, 1)));
        assert!(
            !is_supported_version(JsRuntimeKind::Deno, (2, 2, 9)),
            "Deno 2.0-2.2 is older than yt-dlp's floor of 2.3.0"
        );
        assert!(is_supported_version(JsRuntimeKind::Deno, (2, 3, 0)));
        assert!(is_supported_version(JsRuntimeKind::Deno, (2, 5, 0)));
    }

    #[test]
    fn preferred_js_runtime_prefers_supported_deno_then_node() {
        let old_node = JsRuntimeInfo {
            kind: JsRuntimeKind::Node,
            path: "node.exe".into(),
            version: "v20.11.0".into(),
            supported: false,
            problem: None,
        };
        let new_node = JsRuntimeInfo {
            kind: JsRuntimeKind::Node,
            path: "node.exe".into(),
            version: "v24.14.1".into(),
            supported: true,
            problem: None,
        };
        let new_deno = JsRuntimeInfo {
            kind: JsRuntimeKind::Deno,
            path: "deno.exe".into(),
            version: "2.1.0".into(),
            supported: true,
            problem: None,
        };

        assert_eq!(
            preferred_js_runtime(Some(&new_deno), Some(&new_node)),
            Some(new_deno.clone())
        );
        assert_eq!(
            preferred_js_runtime(None, Some(&new_node)),
            Some(new_node.clone())
        );
        assert_eq!(preferred_js_runtime(None, Some(&old_node)), None);
    }

    #[test]
    fn parses_firefox_profiles_ini_and_discovers_directories() {
        let ini = "\
[Install4F96D1932A9F858E]
Default=Profiles/abc123.default-release
Locked=1

[Profile1]
Name=default-release
IsRelative=1
Path=Profiles/abc123.default-release
Default=1

[Profile0]
Name=Music
IsRelative=1
Path=Profiles/xyz789.music
";
        let parsed = parse_firefox_profiles_ini(ini);
        assert_eq!(
            parsed,
            vec![
                (
                    "abc123.default-release".into(),
                    "default-release".into(),
                    true
                ),
                ("xyz789.music".into(), "Music".into(), false),
            ]
        );

        let dir = tempfile::TempDir::new().unwrap();
        let ff = dir.path().join("Mozilla").join("Firefox");
        fs::create_dir_all(ff.join("Profiles").join("abc123.default-release")).unwrap();
        fs::write(ff.join("profiles.ini"), ini).unwrap();

        let found = discover_firefox_profiles_in(dir.path());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].browser, CookieBrowser::Firefox);
        assert_eq!(found[0].id, "abc123.default-release");
        assert!(found[0].is_default);
    }

    #[test]
    fn formats_cookies_from_browser_specs() {
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Firefox, None, None),
            "firefox"
        );
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Firefox, Some("abc.default-release"), None),
            "firefox:abc.default-release"
        );
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Firefox, None, Some("Personal")),
            "firefox::Personal"
        );
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Firefox, Some("abc.default"), Some("none")),
            "firefox:abc.default::none"
        );
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Chrome, Some("  "), Some("")),
            "chrome"
        );
    }

    #[test]
    fn inspects_cookies_txt_without_exposing_values() {
        let good = "\
# Netscape HTTP Cookie File
.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tsecret-token-value
.youtube.com\tTRUE\t/\tTRUE\t1893456000\tHSID\tanother-secret
";
        let ok = inspect_cookies_text(good);
        assert!(ok.ok);
        assert_eq!(ok.youtube_cookies, 2);
        assert!(!ok.message.contains("secret-token-value"));

        let no_yt = "\
# Netscape HTTP Cookie File
.example.com\tTRUE\t/\tTRUE\t1893456000\tfoo\tbar
";
        let bad = inspect_cookies_text(no_yt);
        assert!(!bad.ok);
        assert_eq!(bad.youtube_cookies, 0);

        let garbage = "not a cookies file at all";
        assert!(!inspect_cookies_text(garbage).ok);
    }

    #[test]
    fn only_youtube_itself_counts_as_a_youtube_cookie_domain() {
        let lookalikes = "\
# Netscape HTTP Cookie File
.notyoutube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tx
.youtube.com.evil.example\tTRUE\t/\tTRUE\t1893456000\tSID\tx
";
        let none = inspect_cookies_text(lookalikes);
        assert!(!none.ok, "a look-alike domain must not pass the check");
        assert_eq!(none.youtube_cookies, 0);

        let real = format!(
            "{lookalikes}.www.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tx\nYouTube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tx\n"
        );
        let both = inspect_cookies_text(&real);
        assert!(both.ok);
        assert_eq!(both.youtube_cookies, 2);
    }

    #[test]
    fn an_http_only_cookie_is_a_cookie_line_not_a_comment() {
        // What "Get cookies.txt LOCALLY" writes for a cookie no script may read.
        let export = "\
# Netscape HTTP Cookie File
#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tx
#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1893456000\t__Secure-1PSID\ty
";
        let check = inspect_cookies_text(export);
        assert!(check.ok, "{}", check.message);
        assert_eq!(check.youtube_cookies, 2);
        // The mark alone makes no line of a comment a cookie.
        assert!(!inspect_cookies_text("#HttpOnly_\n").ok);
    }

    #[test]
    fn a_container_is_named_for_firefox_alone() {
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Firefox, Some("abc"), Some(" Personal ")),
            "firefox:abc::Personal"
        );
        // And Opera is named without a profile, whatever was kept for one.
        assert_eq!(
            format_cookies_from_browser(CookieBrowser::Opera, Some("Default"), Some("Personal")),
            "opera"
        );
        // The others keep their profile and lose the container.
        for browser in [
            CookieBrowser::Chrome,
            CookieBrowser::Edge,
            CookieBrowser::Brave,
            CookieBrowser::Vivaldi,
            CookieBrowser::Chromium,
        ] {
            assert_eq!(
                format_cookies_from_browser(browser, Some("Default"), Some("Personal")),
                format!("{}:Default", browser.yt_dlp_name()),
            );
        }
    }

    #[test]
    fn discovers_chromium_profiles_sorted_default_first() {
        let dir = tempfile::TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("Profile 2")).unwrap();
        fs::create_dir_all(dir.path().join("Default")).unwrap();
        fs::create_dir_all(dir.path().join("Profile 1")).unwrap();
        fs::create_dir_all(dir.path().join("Crashpad")).unwrap();

        let found = discover_chromium_profiles_in(CookieBrowser::Chrome, dir.path());
        let ids: Vec<&str> = found.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["Default", "Profile 1", "Profile 2"]);
        assert!(found[0].is_default);
    }
}
