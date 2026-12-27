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
    /// Whether the profile holds a cookie database, where yt-dlp looks for
    /// one. One that does not was never used, and can be no source of cookies.
    pub has_cookies: bool,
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

/// The last folder of a path: how `profiles.ini` and yt-dlp name a profile.
fn last_folder(path: &str) -> Option<&str> {
    Path::new(path).file_name().and_then(|name| name.to_str())
}

/// Parses Firefox's `profiles.ini`, returning `(directory_or_path, display_name, is_default)`.
///
/// The default is the profile an `[Install...]` section names, which is the
/// one Firefox opens with. The `Default=1` flag of a `[Profile...]` section
/// decides only when no install names one: on a PC where Firefox made a
/// profile and never used it, that one carries the flag, and the other is the
/// one in use.
pub fn parse_firefox_profiles_ini(ini: &str) -> Vec<(String, String, bool)> {
    let mut profiles = Vec::new();
    // What the `[Install...]` sections say Firefox opens with.
    let mut opened_with = Vec::new();
    let mut in_profile = false;
    let mut in_install = false;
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
            in_install = section.starts_with("Install");
            name.clear();
            path.clear();
            is_relative = true;
            is_default = false;
            continue;
        }
        if in_install {
            if let Some((key, val)) = line.split_once('=') {
                if key.trim() == "Default" {
                    opened_with.push(val.trim().to_string());
                }
            }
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

    // Whichever an install opens with is the default, flag or no flag.
    let names = |id: &str, opened: &str| id == opened || last_folder(opened) == Some(id);
    let in_use = opened_with
        .iter()
        .find(|opened| profiles.iter().any(|(id, _, _)| names(id, opened)));
    if let Some(opened) = in_use {
        for (id, _, default) in &mut profiles {
            *default = names(id, opened);
        }
    }
    profiles
}

/// Whether a folder holds a Firefox cookie database, where yt-dlp looks for
/// one: in the folder, or in a folder of its own inside it.
fn holds_firefox_cookies(dir: &Path) -> bool {
    let holds = |dir: &Path| dir.join("cookies.sqlite").is_file();
    holds(dir) || a_subfolder_holds(dir, &holds) || a_subfolder_holds(&dir.join("Profiles"), &holds)
}

/// Whether a folder holds the cookie database of a Chromium browser: in its
/// `Network` folder, and before that beside its other files.
fn holds_chromium_cookies(dir: &Path) -> bool {
    dir.join("Network").join("Cookies").is_file() || dir.join("Cookies").is_file()
}

/// Whether a folder directly under `dir` is one `holds` says yes of.
fn a_subfolder_holds(dir: &Path, holds: &dyn Fn(&Path) -> bool) -> bool {
    fs::read_dir(dir)
        .map(|entries| entries.flatten().any(|entry| holds(&entry.path())))
        .unwrap_or(false)
}

/// Firefox's folders on this PC, each holding `profiles.ini` and `Profiles`:
/// of a normal install, and of the Microsoft Store's, which yt-dlp reads as well.
fn firefox_folders() -> Vec<PathBuf> {
    let mut folders = Vec::new();
    if let Some(roaming) = env::var_os("APPDATA") {
        folders.push(PathBuf::from(roaming).join("Mozilla").join("Firefox"));
    }
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        folders.push(
            PathBuf::from(local)
                .join("Packages")
                .join("Mozilla.Firefox_n80bbvh6b1yt2")
                .join("LocalCache")
                .join("Roaming")
                .join("Mozilla")
                .join("Firefox"),
        );
    }
    folders
}

/// Where a Chromium browser keeps its profiles on this PC. Opera's is the one
/// folder yt-dlp reads, as it has no profiles.
fn chromium_dir(browser: CookieBrowser) -> Option<PathBuf> {
    match browser {
        CookieBrowser::Firefox => None,
        CookieBrowser::Opera => Some(
            PathBuf::from(env::var_os("APPDATA")?)
                .join("Opera Software")
                .join("Opera Stable"),
        ),
        other => {
            let local = PathBuf::from(env::var_os("LOCALAPPDATA")?);
            let dir = match other {
                CookieBrowser::Chrome => local.join("Google").join("Chrome").join("User Data"),
                CookieBrowser::Edge => local.join("Microsoft").join("Edge").join("User Data"),
                CookieBrowser::Brave => local
                    .join("BraveSoftware")
                    .join("Brave-Browser")
                    .join("User Data"),
                CookieBrowser::Vivaldi => local.join("Vivaldi").join("User Data"),
                CookieBrowser::Chromium => local.join("Chromium").join("User Data"),
                _ => return None,
            };
            Some(dir)
        }
    }
}

/// Whether `profile` of `browser` holds a cookie database, looked for where
/// yt-dlp looks for it (`yt_dlp/cookies.py` at 2026.11.23): Firefox keeps
/// `cookies.sqlite` in the profile's folder, the Chromium family a file named
/// `Cookies` in the profile's `Network` folder, and before that beside its
/// other files. Only whether the file is there is asked; nothing of it is
/// read. With no profile named, whether any of the browser's does.
pub fn profile_has_cookies(browser: CookieBrowser, profile: Option<&str>) -> bool {
    holds_cookies(
        browser,
        profile,
        &firefox_folders(),
        chromium_dir(browser).as_deref(),
    )
}

/// [`profile_has_cookies`] on folders given, so that it can be run by a test.
fn holds_cookies(
    browser: CookieBrowser,
    profile: Option<&str>,
    firefox_folders: &[PathBuf],
    chromium_dir: Option<&Path>,
) -> bool {
    let named = profile.map(str::trim).filter(|p| !p.is_empty());
    if browser == CookieBrowser::Firefox {
        if let Some(own) = named.filter(|p| Path::new(p).is_absolute()) {
            return holds_firefox_cookies(Path::new(own));
        }
        let folders: Vec<PathBuf> = match named {
            // Looked for in each install's, as yt-dlp does.
            Some(profile) => firefox_folders
                .iter()
                .map(|folder| folder.join("Profiles").join(profile))
                .collect(),
            None => firefox_folders
                .iter()
                .map(|folder| folder.join("Profiles"))
                .collect(),
        };
        return folders.iter().any(|dir| holds_firefox_cookies(dir));
    }
    let Some(root) = chromium_dir else {
        return false;
    };
    if browser == CookieBrowser::Opera {
        return holds_chromium_cookies(root);
    }
    let Some(profile) = named else {
        return holds_chromium_cookies(root) || a_subfolder_holds(root, &holds_chromium_cookies);
    };
    let own = Path::new(profile);
    let dir = if own.is_absolute() {
        own.to_path_buf()
    } else {
        root.join(profile)
    };
    holds_chromium_cookies(&dir)
}

/// Discovers Firefox's profiles in `folders` (its `Mozilla/Firefox` folders):
/// from `profiles.ini` where there is one, from the folders otherwise. Each
/// says whether it holds cookies ([`BrowserProfile::has_cookies`]). Those
/// with cookies come first, the default among them first of all.
pub fn discover_firefox_profiles_in(folders: &[PathBuf]) -> Vec<BrowserProfile> {
    let profile_roots = || folders.iter().map(|folder| folder.join("Profiles"));
    let directory_of = |id: &str| {
        let own = Path::new(id).to_path_buf();
        if own.is_dir() {
            return Some(own);
        }
        profile_roots()
            .map(|root| root.join(id))
            .find(|dir| dir.is_dir())
    };

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for folder in folders {
        let Ok(ini) = fs::read_to_string(folder.join("profiles.ini")) else {
            continue;
        };
        for (id, label, is_default) in parse_firefox_profiles_ini(&ini) {
            let Some(dir) = directory_of(&id) else {
                continue;
            };
            if seen.insert(id.clone()) {
                out.push(BrowserProfile {
                    browser: CookieBrowser::Firefox,
                    id,
                    label,
                    is_default,
                    has_cookies: holds_firefox_cookies(&dir),
                });
            }
        }
    }

    if out.is_empty() {
        let mut dirs = Vec::new();
        for root in profile_roots() {
            if let Ok(entries) = fs::read_dir(&root) {
                for entry in entries.flatten() {
                    if entry.file_type().is_ok_and(|t| t.is_dir()) {
                        if let Ok(id) = entry.file_name().into_string() {
                            dirs.push((root.clone(), id));
                        }
                    }
                }
            }
        }
        dirs.sort_by(|a, b| a.1.cmp(&b.1));
        for (root, id) in dirs {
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
                    has_cookies: holds_firefox_cookies(&root.join(&id)),
                    id,
                    label,
                    is_default,
                });
            }
        }
    }

    out.sort_by(|a, b| {
        b.has_cookies
            .cmp(&a.has_cookies)
            .then(b.is_default.cmp(&a.is_default))
            .then(a.label.cmp(&b.label))
    });
    out
}

/// Discovers Chromium-family profiles inside a browser's User Data directory,
/// each saying whether it holds cookies, those that do coming first.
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
    let mut out: Vec<BrowserProfile> = dirs
        .into_iter()
        .map(|id| {
            let is_default = id == "Default";
            let label = if is_default {
                "Default".to_string()
            } else {
                id.clone()
            };
            BrowserProfile {
                browser,
                has_cookies: holds_chromium_cookies(&user_data_dir.join(&id)),
                id,
                label,
                is_default,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        b.has_cookies
            .cmp(&a.has_cookies)
            .then(b.is_default.cmp(&a.is_default))
            .then(a.label.cmp(&b.label))
    });
    out
}

/// Discovers the browser profiles on this PC that can be a source of cookies,
/// for the setup wizard and Settings to offer.
pub fn discover_browser_profiles() -> Vec<BrowserProfile> {
    let mut profiles = discover_firefox_profiles_in(&firefox_folders());
    for browser in [
        CookieBrowser::Chrome,
        CookieBrowser::Edge,
        CookieBrowser::Brave,
        CookieBrowser::Vivaldi,
        CookieBrowser::Chromium,
    ] {
        if let Some(dir) = chromium_dir(browser) {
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

    fn firefox_folder(root: &Path) -> PathBuf {
        let folder = root.join("Mozilla").join("Firefox");
        fs::create_dir_all(folder.join("Profiles")).unwrap();
        folder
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
        let firefox = firefox_folder(dir.path());
        fs::create_dir_all(firefox.join("Profiles").join("abc123.default-release")).unwrap();
        fs::write(firefox.join("profiles.ini"), ini).unwrap();

        let found = discover_firefox_profiles_in(&[firefox]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].browser, CookieBrowser::Firefox);
        assert_eq!(found[0].id, "abc123.default-release");
        assert!(found[0].is_default);
        // Its folder was made here and holds no cookie database: so it is said.
        assert!(!found[0].has_cookies);
    }

    #[test]
    fn the_profile_firefox_opens_with_is_the_default_not_one_it_never_used() {
        // As a PC has it after a while: a profile Firefox made and never used,
        // which carries the Default flag, and the one it opens with.
        let ini = "\
[Install308046B0AF4A39CB]
Default=Profiles/jy6e5ydt.default-release
Locked=1

[Profile1]
Name=default
IsRelative=1
Path=Profiles/eeitq2bu.default
Default=1

[Profile0]
Name=default-release
IsRelative=1
Path=Profiles/jy6e5ydt.default-release
";
        let parsed = parse_firefox_profiles_ini(ini);
        let is_default = |id: &str| {
            parsed
                .iter()
                .find(|(profile, _, _)| profile == id)
                .map(|(_, _, default)| *default)
        };
        assert_eq!(is_default("jy6e5ydt.default-release"), Some(true));
        assert_eq!(is_default("eeitq2bu.default"), Some(false));

        let dir = tempfile::TempDir::new().unwrap();
        let firefox = firefox_folder(dir.path());
        let folders = [firefox.clone()];
        let profiles = firefox.join("Profiles");
        fs::create_dir_all(profiles.join("eeitq2bu.default")).unwrap();
        fs::create_dir_all(profiles.join("jy6e5ydt.default-release")).unwrap();
        fs::write(firefox.join("profiles.ini"), ini).unwrap();
        // Whether it is there is all that is asked of a cookie database.
        fs::write(
            profiles
                .join("jy6e5ydt.default-release")
                .join("cookies.sqlite"),
            b"",
        )
        .unwrap();

        let found = discover_firefox_profiles_in(&folders);
        // The one in use comes first, and is the default.
        assert_eq!(found[0].id, "jy6e5ydt.default-release");
        assert!(found[0].is_default && found[0].has_cookies);
        // The other is still said, as what it is.
        assert_eq!(found[1].id, "eeitq2bu.default");
        assert!(!found[1].is_default && !found[1].has_cookies);
        assert!(!holds_cookies(
            CookieBrowser::Firefox,
            Some("eeitq2bu.default"),
            &folders,
            None
        ));
        assert!(holds_cookies(
            CookieBrowser::Firefox,
            Some("jy6e5ydt.default-release"),
            &folders,
            None
        ));
        // Named by no one, any profile of Firefox's will do.
        assert!(holds_cookies(CookieBrowser::Firefox, None, &folders, None));

        // With no install saying so, the flag decides.
        let flagged = ini.replace("Default=Profiles/jy6e5ydt.default-release\n", "");
        let parsed = parse_firefox_profiles_ini(&flagged);
        let is_default = |id: &str| {
            parsed
                .iter()
                .find(|(profile, _, _)| profile == id)
                .map(|(_, _, default)| *default)
        };
        assert_eq!(is_default("eeitq2bu.default"), Some(true));
        assert_eq!(is_default("jy6e5ydt.default-release"), Some(false));
    }

    #[test]
    fn without_a_profiles_ini_the_folders_are_read() {
        let dir = tempfile::TempDir::new().unwrap();
        let firefox = firefox_folder(dir.path());
        let profiles = firefox.join("Profiles");
        for id in ["aaa.first", "bbb.second", "ccc.default-release"] {
            fs::create_dir_all(profiles.join(id)).unwrap();
        }
        fs::write(profiles.join("bbb.second").join("cookies.sqlite"), b"").unwrap();
        fs::write(
            profiles.join("ccc.default-release").join("cookies.sqlite"),
            b"",
        )
        .unwrap();

        let found = discover_firefox_profiles_in(&[firefox]);
        let ids: Vec<&str> = found.iter().map(|p| p.id.as_str()).collect();
        // Those with cookies first, and among them the one named as Firefox's.
        assert_eq!(ids, vec!["ccc.default-release", "bbb.second", "aaa.first"]);
        assert_eq!(found[0].label, "default-release");
        assert!(found[0].is_default && found[0].has_cookies);
        assert!(!found[1].is_default && found[1].has_cookies);
        assert!(!found[2].is_default && !found[2].has_cookies);
    }

    #[test]
    fn a_cookie_database_is_looked_for_where_yt_dlp_looks_for_it() {
        let dir = tempfile::TempDir::new().unwrap();
        // Two installs' folders: the Store's, after the other.
        let normal = firefox_folder(dir.path());
        let store = dir
            .path()
            .join("Packages")
            .join("Mozilla.Firefox_n80bbvh6b1yt2")
            .join("LocalCache")
            .join("Roaming")
            .join("Mozilla")
            .join("Firefox");
        fs::create_dir_all(store.join("Profiles").join("abc.default-release")).unwrap();
        let folders = vec![normal.clone(), store.clone()];
        assert!(!holds_cookies(
            CookieBrowser::Firefox,
            Some("abc.default-release"),
            &folders,
            None
        ));
        // In a folder of the profile's own is one place yt-dlp looks.
        fs::create_dir_all(
            store
                .join("Profiles")
                .join("abc.default-release")
                .join("Profiles")
                .join("inner"),
        )
        .unwrap();
        fs::write(
            store
                .join("Profiles")
                .join("abc.default-release")
                .join("Profiles")
                .join("inner")
                .join("cookies.sqlite"),
            b"",
        )
        .unwrap();
        assert!(holds_cookies(
            CookieBrowser::Firefox,
            Some("abc.default-release"),
            &folders,
            None
        ));
        // So deep a one is found only when the profile is named, as with
        // yt-dlp; with none named, a profile's own file will do.
        assert!(!holds_cookies(CookieBrowser::Firefox, None, &folders, None));
        fs::write(
            store
                .join("Profiles")
                .join("abc.default-release")
                .join("cookies.sqlite"),
            b"",
        )
        .unwrap();
        assert!(holds_cookies(CookieBrowser::Firefox, None, &folders, None));
        // Another profile of the first install's has none.
        assert!(!holds_cookies(
            CookieBrowser::Firefox,
            Some("xyz.music"),
            &folders,
            None
        ));
        // A profile named by its own folder is taken as that.
        let own = store.join("Profiles").join("abc.default-release");
        assert!(holds_cookies(
            CookieBrowser::Firefox,
            Some(&own.to_string_lossy()),
            &[],
            None
        ));

        // Chromium: the database is in the profile's Network folder, or beside its files.
        let user_data = dir.path().join("User Data");
        fs::create_dir_all(user_data.join("Default").join("Network")).unwrap();
        fs::create_dir_all(user_data.join("Profile 1")).unwrap();
        let chromium = Some(user_data.as_path());
        assert!(!holds_cookies(
            CookieBrowser::Chrome,
            Some("Default"),
            &[],
            chromium
        ));
        fs::write(user_data.join("Profile 1").join("Cookies"), b"").unwrap();
        assert!(!holds_cookies(
            CookieBrowser::Chrome,
            Some("Default"),
            &[],
            chromium
        ));
        assert!(holds_cookies(
            CookieBrowser::Chrome,
            Some("Profile 1"),
            &[],
            chromium
        ));
        assert!(holds_cookies(CookieBrowser::Chrome, None, &[], chromium));
        // With none of the browser's folders known, nothing can be found.
        assert!(!holds_cookies(
            CookieBrowser::Chrome,
            Some("Profile 1"),
            &[],
            None
        ));
        // Opera has the one folder, whatever profile is named.
        let opera = dir.path().join("Opera Stable");
        fs::create_dir_all(opera.join("Network")).unwrap();
        fs::write(opera.join("Network").join("Cookies"), b"").unwrap();
        assert!(holds_cookies(
            CookieBrowser::Opera,
            Some("Default"),
            &[],
            Some(opera.as_path())
        ));
        assert!(holds_cookies(
            CookieBrowser::Opera,
            None,
            &[],
            Some(opera.as_path())
        ));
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
    fn discovers_chromium_profiles_those_with_cookies_first() {
        let dir = tempfile::TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("Profile 2")).unwrap();
        fs::create_dir_all(dir.path().join("Default")).unwrap();
        fs::create_dir_all(dir.path().join("Profile 1").join("Network")).unwrap();
        fs::create_dir_all(dir.path().join("Crashpad")).unwrap();
        fs::write(
            dir.path().join("Profile 1").join("Network").join("Cookies"),
            b"",
        )
        .unwrap();

        let found = discover_chromium_profiles_in(CookieBrowser::Chrome, dir.path());
        let ids: Vec<&str> = found.iter().map(|p| p.id.as_str()).collect();
        // The one with cookies first; then the default, then by name.
        assert_eq!(ids, vec!["Profile 1", "Default", "Profile 2"]);
        assert!(found[0].has_cookies);
        // The default is still said to be that, though it holds none.
        assert!(found[1].is_default && !found[1].has_cookies);
        assert!(!found[2].is_default && !found[2].has_cookies);
    }
}
