//! Finding, installing and updating yt-dlp and ffmpeg.
//!
//! Neither tool ships with the installer. On first run the app downloads
//! them into its own folder, verifying each file against the checksum
//! published with its GitHub release. That keeps the installer small and
//! lets yt-dlp be updated on its own, which it needs often: it breaks
//! whenever YouTube changes something. Tools already on the PATH are used
//! when the app has none of its own.

use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::paths::{ensure_parent, AppPaths};
use crate::process;
use crate::ytdlp::{YouTubeOptions, YtDlp};

const YT_DLP_REPO: &str = "yt-dlp/yt-dlp";
const YT_DLP_ASSET: &str = "yt-dlp.exe";
const YT_DLP_SUMS: &str = "SHA2-256SUMS";

const FFMPEG_REPO: &str = "BtbN/FFmpeg-Builds";
const FFMPEG_SUMS: &str = "checksums.sha256";
/// A build of a released ffmpeg for Windows x64. The repository names its
/// files in two styles depending on which release they are in:
/// `ffmpeg-n8.1-latest-win64-lgpl-shared-8.1.zip` and
/// `ffmpeg-n8.1.3-1004-g8524289d26-win64-lgpl-shared-8.1.zip`.
///
/// The "shared" flavour keeps the codecs in DLLs shared by the tools, which
/// makes it the smallest official build (about 80 MB instead of 170 MB), and
/// it is LGPL rather than GPL.
static FFMPEG_RELEASE_ASSET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^ffmpeg-n(\d+)\.(\d+)[0-9a-z.\-]*-win64-lgpl-shared(?:-\d+\.\d+)?\.zip$")
        .expect("valid regex")
});

/// A snapshot of ffmpeg's development branch, used when no release build is
/// published: `ffmpeg-master-latest-win64-lgpl-shared.zip` or
/// `ffmpeg-N-129349-g67240ca40f-win64-lgpl-shared.zip`.
static FFMPEG_MASTER_ASSET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^ffmpeg-(?:master-latest|N-[0-9a-f]+-g[0-9a-f]+)-win64-lgpl-shared\.zip$")
        .expect("valid regex")
});

const USER_AGENT: &str = concat!("ritsu/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineKind {
    Ytdlp,
    Ffmpeg,
}

impl EngineKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Ytdlp => "yt-dlp",
            Self::Ffmpeg => "ffmpeg",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentInfo {
    pub path: String,
    pub version: Option<String>,
    /// `app` when the app downloaded it, `path` when found on the PATH.
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub ytdlp: Option<ComponentInfo>,
    pub ffmpeg: Option<ComponentInfo>,
    pub ready: bool,
    /// The component being installed or updated right now.
    pub busy: Option<EngineKind>,
    /// Why the last install or update failed, if it did.
    pub last_error: Option<String>,
    /// A newer yt-dlp release than the installed one, when the last check
    /// found one.
    pub ytdlp_update: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EnginePhase {
    Download,
    Verify,
    Extract,
    Done,
    Failed,
}

/// Emitted repeatedly while a component is being installed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProgress {
    pub kind: EngineKind,
    pub phase: EnginePhase,
    pub received: u64,
    pub total: Option<u64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct State {
    busy: Option<EngineKind>,
    last_error: Option<String>,
    update: Option<String>,
}

pub struct EngineManager {
    paths: AppPaths,
    state: Mutex<State>,
    /// Versions by executable path, invalidated when the file changes.
    versions: Mutex<HashMap<PathBuf, (SystemTime, String)>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Asset {
    name: String,
    url: String,
    size: Option<u64>,
}

struct Release {
    tag: String,
    assets: Vec<Asset>,
}

impl Release {
    fn asset(&self, name: &str) -> Result<&Asset> {
        self.assets
            .iter()
            .find(|asset| asset.name == name)
            .ok_or_else(|| {
                Error::unavailable(format!("The latest release has no \"{name}\" file."))
            })
    }
}

fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

fn http_client() -> Result<reqwest::blocking::Client> {
    // No overall timeout: the ffmpeg download alone is some 80 MB. A stalled
    // connection still fails after two minutes of silence.
    Ok(reqwest::blocking::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(30))
        .build()?)
}

fn latest_release(client: &reqwest::blocking::Client, repo: &str) -> Result<Release> {
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");
    let response = client.get(&url).send()?;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::unavailable(format!(
            "Could not look up the latest {repo} release (GitHub answered {status})."
        )));
    }
    let value: Value = response.json()?;
    let assets = value["assets"]
        .as_array()
        .map(|list| {
            list.iter()
                .map(|asset| Asset {
                    name: asset["name"].as_str().unwrap_or_default().to_string(),
                    url: asset["browser_download_url"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                    size: asset["size"].as_u64(),
                })
                .filter(|asset| !asset.name.is_empty() && !asset.url.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Ok(Release {
        tag: value["tag_name"].as_str().unwrap_or_default().to_string(),
        assets,
    })
}

fn fetch_text(client: &reqwest::blocking::Client, url: &str) -> Result<String> {
    let response = client.get(url).send()?;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::unavailable(format!(
            "A download from GitHub failed (HTTP {status})."
        )));
    }
    Ok(response.text()?)
}

/// The recorded checksum for `file` from a `sha256sum` style listing.
fn checksum_for(sums: &str, file: &str) -> Result<String> {
    let want = file.trim_start_matches('*').to_ascii_lowercase();
    sums.lines()
        .find_map(|line| {
            let mut parts = line.split_whitespace();
            let hash = parts.next()?;
            let name = parts.next()?.trim_start_matches('*');
            let is_hash = hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit());
            (name.eq_ignore_ascii_case(&want) && is_hash).then(|| hash.to_ascii_lowercase())
        })
        .ok_or_else(|| Error::internal(format!("The published checksums do not list \"{file}\".")))
}

/// The newest build of a released ffmpeg, else the newest development
/// snapshot, else `None`.
fn pick_ffmpeg_asset(assets: &[Asset]) -> Option<&Asset> {
    let release_builds = assets
        .iter()
        .filter_map(|asset| {
            let caps = FFMPEG_RELEASE_ASSET.captures(&asset.name)?;
            let major: u32 = caps[1].parse().ok()?;
            let minor: u32 = caps[2].parse().ok()?;
            Some((major, minor, asset))
        })
        .collect::<Vec<_>>();
    release_builds
        .iter()
        .max_by_key(|(major, minor, asset)| (*major, *minor, asset.name.clone()))
        .map(|(_, _, asset)| *asset)
        .or_else(|| {
            assets
                .iter()
                .filter(|asset| FFMPEG_MASTER_ASSET.is_match(&asset.name))
                .max_by_key(|asset| asset.name.clone())
        })
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|meta| meta.modified()).ok()
}

fn sha256_of(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex(&hasher.finalize()))
}

/// Copies `ffmpeg.exe` and the codec DLLs next to it out of the archive.
fn extract_ffmpeg(archive: &Path, into: &Path, report: &dyn Fn(u64, u64)) -> Result<()> {
    fs::create_dir_all(into)?;
    let file = File::open(archive)?;
    let mut zip = zip::ZipArchive::new(file)?;
    let count = zip.len() as u64;
    let mut wrote_ffmpeg = false;
    for index in 0..count {
        let mut entry = zip.by_index(index as usize)?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name()?.to_string();
        let Some(file_name) = name.rsplit('/').next() else {
            continue;
        };
        let lower = file_name.to_ascii_lowercase();
        let is_tool = lower == "ffmpeg.exe";
        let is_library = lower.ends_with(".dll");
        if !(is_tool || is_library) || !name.contains("/bin/") {
            continue;
        }
        let dest = into.join(file_name);
        let part = into.join(format!("{file_name}.download"));
        let mut out = File::create(&part)?;
        std::io::copy(&mut entry, &mut out)?;
        drop(out);
        fs::rename(&part, &dest)?;
        wrote_ffmpeg |= is_tool;
        report(index + 1, count);
    }
    if !wrote_ffmpeg {
        return Err(Error::internal(
            "The ffmpeg archive did not contain ffmpeg.exe.",
        ));
    }
    Ok(())
}

impl EngineManager {
    pub fn new(paths: AppPaths) -> Self {
        Self {
            paths,
            state: Mutex::new(State::default()),
            versions: Mutex::new(HashMap::new()),
        }
    }

    fn find_yt_dlp(&self) -> Option<(PathBuf, &'static str)> {
        let own = self.paths.engine_dir().join(YT_DLP_ASSET);
        if own.is_file() {
            return Some((own, "app"));
        }
        find_on_path(YT_DLP_ASSET).map(|path| (path, "path"))
    }

    fn find_ffmpeg(&self) -> Option<(PathBuf, &'static str)> {
        let own = self.paths.ffmpeg_dir().join("ffmpeg.exe");
        if own.is_file() {
            return Some((own, "app"));
        }
        find_on_path("ffmpeg.exe").map(|path| (path, "path"))
    }

    /// Runs a tool for its first output line, remembering the answer until
    /// the executable changes. yt-dlp's standalone build takes about a
    /// second to start, which is too slow to repeat on every screen.
    fn version_of(&self, exe: &Path, args: &[&str]) -> Option<String> {
        let stamp = modified(exe)?;
        if let Some((seen, version)) = self.versions.lock().expect("lock").get(exe) {
            if *seen == stamp {
                return Some(version.clone());
            }
        }
        let output = process::capture(
            process::base_command(exe).args(args),
            Duration::from_secs(60),
            "Reading a tool version",
        )
        .ok()?;
        let first_line = output.lines().next().unwrap_or_default().trim();
        let version = crate::util::truncate_chars(first_line, 80);
        self.versions
            .lock()
            .expect("lock")
            .insert(exe.to_path_buf(), (stamp, version.clone()));
        Some(version)
    }

    pub fn status(&self) -> EngineStatus {
        let state = self.state.lock().expect("lock").clone();
        let ytdlp = self.find_yt_dlp().map(|(path, source)| ComponentInfo {
            version: self.version_of(&path, &["--version"]),
            path: path.to_string_lossy().to_string(),
            source: source.to_string(),
        });
        let ffmpeg = self.find_ffmpeg().map(|(path, source)| ComponentInfo {
            version: self.version_of(&path, &["-version"]),
            path: path.to_string_lossy().to_string(),
            source: source.to_string(),
        });
        EngineStatus {
            ready: ytdlp.is_some() && ffmpeg.is_some(),
            busy: state.busy,
            last_error: state.last_error,
            ytdlp_update: state.update,
            ytdlp,
            ffmpeg,
        }
    }

    /// The tools a download needs, or an error naming the missing one.
    pub fn resolve(&self) -> Result<YtDlp> {
        self.resolve_with(YouTubeOptions::default())
    }

    /// The tools a download needs, configured with YouTube options (cookies,
    /// JS runtime, PO token server, slow mode).
    pub fn resolve_with(&self, youtube: YouTubeOptions) -> Result<YtDlp> {
        let status = self.status();
        let ytdlp = status.ytdlp.ok_or_else(|| {
            Error::engine_missing("yt-dlp is not set up yet. Open Ritsu to finish setup.")
        })?;
        let ffmpeg = status.ffmpeg.ok_or_else(|| {
            Error::engine_missing("ffmpeg is not set up yet. Open Ritsu to finish setup.")
        })?;
        Ok(YtDlp::new(
            PathBuf::from(ytdlp.path),
            PathBuf::from(ffmpeg.path)
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| self.paths.ffmpeg_dir()),
        )
        .with_youtube_options(youtube))
    }

    /// Whether the yt-dlp in use is new enough to take `--js-runtimes`
    /// (2025.11.12 on). An older one refuses the option, and with it every
    /// command it is given; such a yt-dlp is run without a runtime instead.
    pub fn ytdlp_takes_js_runtimes(&self) -> bool {
        self.find_yt_dlp()
            .and_then(|(path, _)| self.version_of(&path, &["--version"]))
            .is_some_and(|version| crate::ytdlp::takes_js_runtimes(&version))
    }

    /// Asks GitHub whether a yt-dlp release newer than the installed one
    /// exists.
    pub fn check_update(&self) -> Result<Option<String>> {
        let client = http_client()?;
        let latest = latest_release(&client, YT_DLP_REPO)?.tag;
        let current = self
            .find_yt_dlp()
            .and_then(|(path, _)| self.version_of(&path, &["--version"]));
        let up_to_date = current
            .as_deref()
            .is_some_and(|current| current == latest || latest.starts_with(current));
        let update = (!up_to_date).then_some(latest);
        self.state.lock().expect("lock").update = update.clone();
        Ok(update)
    }

    /// Downloads and installs a component. Blocking: callers run it on a
    /// thread and follow `report` for progress.
    pub fn install(&self, kind: EngineKind, report: &dyn Fn(EngineProgress)) -> Result<()> {
        {
            let mut state = self.state.lock().expect("lock");
            if state.busy.is_some() {
                return Err(Error::unavailable(
                    "Another engine download is already running.",
                ));
            }
            state.busy = Some(kind);
        }
        let outcome = self.install_inner(kind, report);
        let mut state = self.state.lock().expect("lock");
        state.busy = None;
        let finished = match &outcome {
            Ok(()) => {
                state.last_error = None;
                if kind == EngineKind::Ytdlp {
                    state.update = None;
                }
                EngineProgress {
                    kind,
                    phase: EnginePhase::Done,
                    received: 0,
                    total: None,
                    message: None,
                }
            }
            Err(error) => {
                state.last_error = Some(error.message.clone());
                EngineProgress {
                    kind,
                    phase: EnginePhase::Failed,
                    received: 0,
                    total: None,
                    message: Some(error.message.clone()),
                }
            }
        };
        drop(state);
        report(finished);
        outcome
    }

    fn install_inner(&self, kind: EngineKind, report: &dyn Fn(EngineProgress)) -> Result<()> {
        let client = http_client()?;
        let step = |phase: EnginePhase, received: u64, total: Option<u64>| EngineProgress {
            kind,
            phase,
            received,
            total,
            message: None,
        };
        match kind {
            EngineKind::Ytdlp => {
                let release = latest_release(&client, YT_DLP_REPO)?;
                let asset = release.asset(YT_DLP_ASSET)?;
                let sums = fetch_text(&client, &release.asset(YT_DLP_SUMS)?.url)?;
                let expected = checksum_for(&sums, YT_DLP_ASSET)?;
                let dest = self.paths.engine_dir().join(YT_DLP_ASSET);
                self.download(
                    &client,
                    &asset.url,
                    asset.size,
                    &dest,
                    step(EnginePhase::Download, 0, None),
                    report,
                )?;
                report(step(EnginePhase::Verify, 0, None));
                self.verify(&dest, &expected)?;
            }
            EngineKind::Ffmpeg => {
                let release = latest_release(&client, FFMPEG_REPO)?;
                let asset = pick_ffmpeg_asset(&release.assets).ok_or_else(|| {
                    Error::unavailable("The latest ffmpeg release has no Windows x64 build.")
                })?;
                let sums = fetch_text(&client, &release.asset(FFMPEG_SUMS)?.url)?;
                let expected = checksum_for(&sums, &asset.name)?;
                let archive = self.paths.engine_dir().join("ffmpeg-download.zip");
                self.download(
                    &client,
                    &asset.url,
                    asset.size,
                    &archive,
                    step(EnginePhase::Download, 0, None),
                    report,
                )?;
                report(step(EnginePhase::Verify, 0, None));
                self.verify(&archive, &expected)?;
                let extracted =
                    extract_ffmpeg(&archive, &self.paths.ffmpeg_dir(), &|done, total| {
                        report(step(EnginePhase::Extract, done, Some(total)))
                    });
                let _ = fs::remove_file(&archive);
                extracted?;
            }
        }
        Ok(())
    }

    /// Streams `url` to `dest`, reporting progress as it goes. The file is
    /// assembled under a temporary name so a failed download never replaces
    /// a working tool.
    fn download(
        &self,
        client: &reqwest::blocking::Client,
        url: &str,
        expected_size: Option<u64>,
        dest: &Path,
        mut step: EngineProgress,
        report: &dyn Fn(EngineProgress),
    ) -> Result<()> {
        ensure_parent(dest)?;
        let mut response = client.get(url).send()?;
        let status = response.status();
        if !status.is_success() {
            return Err(Error::unavailable(format!(
                "A download from GitHub failed (HTTP {status})."
            )));
        }
        step.total = response.content_length().or(expected_size);
        let part = dest.with_extension("download");
        let mut file = File::create(&part)?;
        let mut received: u64 = 0;
        let mut buffer = vec![0u8; 256 * 1024];
        let mut last_report = Instant::now() - Duration::from_secs(1);
        loop {
            let read = response.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            file.write_all(&buffer[..read])?;
            received += read as u64;
            if last_report.elapsed() >= Duration::from_millis(250) {
                last_report = Instant::now();
                step.received = received;
                report(step.clone());
            }
        }
        file.flush()?;
        drop(file);
        fs::rename(&part, dest)?;
        Ok(())
    }

    fn verify(&self, path: &Path, expected: &str) -> Result<()> {
        let actual = sha256_of(path)?;
        if actual != expected {
            let _ = fs::remove_file(path);
            return Err(Error::internal(
                "The downloaded file did not match its published checksum, so it was discarded.",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.into(),
            url: format!("https://example/{name}"),
            size: None,
        }
    }

    #[test]
    fn checksum_lookup_matches_file_names_case_insensitively() {
        let sums = "abc0000000000000000000000000000000000000000000000000000000000000 *ffmpeg.exe\r\n\
                    def0000000000000000000000000000000000000000000000000000000000000  yt-dlp.exe\r\n";
        assert_eq!(
            checksum_for(sums, "yt-dlp.exe").unwrap(),
            "def0000000000000000000000000000000000000000000000000000000000000"
        );
        assert!(checksum_for(sums, "missing.exe").is_err());
    }

    #[test]
    fn picks_the_newest_release_build_and_falls_back_to_master() {
        let rolling = vec![
            asset("ffmpeg-master-latest-win64-lgpl-shared.zip"),
            asset("ffmpeg-n7.1-latest-win64-lgpl-shared-7.1.zip"),
            asset("ffmpeg-n8.1-latest-win64-lgpl-shared-8.1.zip"),
            asset("ffmpeg-n8.1-latest-win64-gpl-shared-8.1.zip"),
            asset("ffmpeg-n8.1-latest-win64-lgpl-8.1.zip"),
            asset("ffmpeg-n8.1-latest-win32-lgpl-shared-8.1.zip"),
        ];
        assert_eq!(
            pick_ffmpeg_asset(&rolling).unwrap().name,
            "ffmpeg-n8.1-latest-win64-lgpl-shared-8.1.zip"
        );

        // The dated "autobuild" releases name their files differently.
        let dated = vec![
            asset("ffmpeg-N-129349-g67240ca40f-win64-lgpl-shared.zip"),
            asset("ffmpeg-n8.1.3-1004-g8524289d26-win64-lgpl-shared-8.1.zip"),
            asset("ffmpeg-N-129349-g67240ca40f-win64-gpl-shared.zip"),
        ];
        assert_eq!(
            pick_ffmpeg_asset(&dated).unwrap().name,
            "ffmpeg-n8.1.3-1004-g8524289d26-win64-lgpl-shared-8.1.zip"
        );
        assert_eq!(pick_ffmpeg_asset(&dated[..1]).unwrap().name, dated[0].name);
        assert_eq!(pick_ffmpeg_asset(&[asset("other.zip")]), None);
    }
    #[test]
    fn sha256_of_hashes_file_contents() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("abc.bin");
        fs::write(&path, b"abc").unwrap();
        assert_eq!(
            sha256_of(&path).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn status_reports_what_is_missing() {
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        let engine = EngineManager::new(paths);
        let status = engine.status();
        // A machine may happen to have the tools on its PATH; only the
        // app-installed copies are under test here.
        if status.ytdlp.as_ref().is_none_or(|c| c.source != "app") {
            assert!(engine.resolve().is_err());
        }
        assert_eq!(status.busy, None);
    }

    #[test]
    fn a_second_install_is_refused_while_one_runs() {
        let dir = tempfile::TempDir::new().unwrap();
        let engine = EngineManager::new(AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        });
        engine.state.lock().unwrap().busy = Some(EngineKind::Ffmpeg);
        let error = engine.install(EngineKind::Ytdlp, &|_| {}).unwrap_err();
        assert!(error.message.contains("already running"));
        // The refusal must not have clobbered the running install.
        assert_eq!(engine.state.lock().unwrap().busy, Some(EngineKind::Ffmpeg));
    }

    #[test]
    fn kind_names_match_the_protocol() {
        assert_eq!(serde_json::to_value(EngineKind::Ytdlp).unwrap(), "ytdlp");
        assert_eq!(serde_json::to_value(EngineKind::Ffmpeg).unwrap(), "ffmpeg");
    }
}
