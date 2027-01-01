//! Managing the yt-dlp PO Token plugin and `bgutil` HTTP server.
//!
//! Keeps Ritsu's MIT / GPL-3.0 boundary clean by running
//! `Brainicism/bgutil-ytdlp-pot-provider` as a separate downloaded plugin and
//! external Node.js process (or talking to a user-hosted external server over
//! HTTP), never linking GPL code into `ritsu-core`.

use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::config::validate_pot_url;
use crate::error::{Error, Result};
use crate::paths::{ensure_parent, AppPaths};
use crate::process;
use crate::youtube_auth::{detect_node, find_npm_cli_beside, find_npm_cmd};

/// Single pinned version for both the yt-dlp plugin zip and the Node server so
/// `getpot_bgutil.py`'s version check always matches.
pub const BGUTIL_VERSION: &str = "2.0.2";

const BGUTIL_PLUGIN_NAME: &str = "bgutil-ytdlp-pot-provider.zip";
const BGUTIL_PLUGIN_URL: &str =
    "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/2.0.2/bgutil-ytdlp-pot-provider.zip";
const BGUTIL_PLUGIN_SHA256: &str =
    "a26b980bf6d8e8400d8f21445daa4d8381bf6183d20f0be309391f86b31e27ef";

const BGUTIL_SERVER_URL: &str =
    "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/archive/refs/tags/2.0.2.zip";
const BGUTIL_SERVER_SHA256: &str =
    "df68ee6210e4960757bceae298927fb2ebd4d5cd9d390f9ff3a8287b0d2d1054";

const USER_AGENT: &str = concat!("ritsu/", env!("CARGO_PKG_VERSION"));
const DEFAULT_PORT: u16 = 4416;

/// How long a start that failed is not tried again, so a server that cannot
/// start does not hold up every YouTube command in turn.
const RETRY_AFTER: Duration = Duration::from_secs(60);
/// How long a start waits for the server to answer its `/ping`. Node comes
/// up in two seconds on an idle machine, and several times that while the
/// machine is busy or an antivirus reads its files first.
const START_WAIT: Duration = Duration::from_secs(60);

const SWITCHED_OFF: &str = "The built-in PO Token server is switched off in Settings.";
const BEING_INSTALLED: &str =
    "The built-in PO Token server is being installed. Try again once that is finished.";
const CLOSING: &str = "Ritsu is closing, so the built-in PO Token server is not started again.";
const STOPPED_WHILE_WAKING: &str =
    "The built-in PO Token server was stopped while it was still starting.";

/// How a start ended when no server came of it.
enum NotStarted {
    /// Given up: Ritsu is closing, or the server was stopped while it was
    /// still waking. None of it is the server's doing, so the next start is
    /// not held back for it.
    GivenUp(&'static str),
    /// The server did not come up. The same start is not tried again before
    /// [`RETRY_AFTER`].
    Failed(Error),
}

impl From<Error> for NotStarted {
    fn from(error: Error) -> Self {
        NotStarted::Failed(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoPingResult {
    pub reachable: bool,
    pub version: Option<String>,
    pub uptime_sec: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoTokenStatus {
    pub pinned_version: String,
    pub plugin_installed: bool,
    pub plugin_path: String,
    pub server_installed: bool,
    pub server_dir: String,
    pub managed_running: bool,
    pub managed_url: Option<String>,
    pub busy: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PotTarget {
    Plugin,
    Server,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PotPhase {
    Download,
    Verify,
    Extract,
    Npm,
    Build,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PotProgress {
    pub target: PotTarget,
    pub phase: PotPhase,
    pub message: Option<String>,
}

#[derive(Debug, Default)]
struct State {
    busy: bool,
    last_error: Option<String>,
    /// When a start last failed and why: it is not tried again before then.
    failed: Option<(Instant, String)>,
    /// Set when Ritsu is on its way out: the server is stopped, and no job
    /// may start it again before the process ends.
    retired: bool,
    /// Whether settings ask for the built-in server at all. A job holding
    /// settings from before it was switched off must not start it again.
    wanted: bool,
    /// Raised by a stop or an install that finds a start holding the
    /// lifecycle, and lowered by it once that start has let go: the start
    /// gives up at its next ask of the server, so that neither waits out the
    /// time a start gives the server.
    stop_asked: bool,
}

/// A lock whose holder may have panicked is still taken: what it guards is a
/// server handle and a few marks, none of them left half-written.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Wraps a running managed `bgutil` Node child process so dropping or stopping
/// always terminates it cleanly.
struct ManagedServer {
    child: Child,
    base_url: String,
    /// The last lines the server wrote to stderr, for when it ends.
    stderr_tail: Arc<Mutex<Vec<String>>>,
}

impl ManagedServer {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Why the server ended, once it has; `None` while it is still running.
    fn exit_note(&mut self) -> Option<String> {
        let code = match self.child.try_wait() {
            Ok(Some(status)) => match status.code() {
                Some(code) => format!("exit code {code}"),
                None => "no exit code".to_string(),
            },
            Ok(None) => return None,
            Err(error) => return Some(format!("its state could not be read ({error})")),
        };
        let tail = lock(&self.stderr_tail).join(" ");
        let said = if tail.trim().is_empty() {
            String::new()
        } else {
            format!("; {}", crate::util::truncate_chars(&tail, 240))
        };
        Some(format!(
            "The built-in PO Token server stopped ({code}{said})."
        ))
    }

    fn stop(&mut self) {
        if self.is_alive() && self.child.kill().is_err() {
            // Killing was refused: give it a moment to end on its own,
            // but never wait on a process that may not be going anywhere.
            let deadline = Instant::now() + Duration::from_secs(3);
            while self.is_alive() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(50));
            }
            return;
        }
        let _ = self.child.wait();
    }
}

impl Drop for ManagedServer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Clears the busy mark when an install ends, by return or by unwind, so one
/// failure never leaves setup refusing every later attempt.
struct BusyGuard<'a>(&'a Mutex<State>);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        lock(self.0).busy = false;
    }
}

pub struct PoTokenManager {
    paths: AppPaths,
    /// Held for the whole of a start, a stop or a reinstall, so that no two of
    /// them overlap. Only ever contended by those three: `status` does not
    /// wait on it.
    lifecycle: Mutex<()>,
    /// The running server. Only ever held briefly.
    managed: Mutex<Option<ManagedServer>>,
    state: Mutex<State>,
    /// For tests: the port the next start uses, whatever is free.
    #[cfg(test)]
    forced_port: Mutex<Option<u16>>,
    /// For tests: how long the next start waits for the server, whatever the
    /// usual time is.
    #[cfg(test)]
    wait_for_start: Mutex<Option<Duration>>,
}

impl Drop for PoTokenManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// An HTTP client for talking to `bgutil`. One meant for a server on this
/// machine or the LAN goes there directly, past any proxy set for the system;
/// one meant for GitHub goes the way the rest of the machine does.
fn http_client(timeout: Duration, to_a_server: bool) -> Result<Client> {
    let mut builder = Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(20))
        .timeout(timeout);
    if to_a_server {
        builder = builder.no_proxy();
    }
    Ok(builder.build()?)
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
    let bytes = hasher.finalize();
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn download_verified(
    url: &str,
    dest: &Path,
    expected_sha256: &str,
    on_chunk: &dyn Fn(u64, Option<u64>),
) -> Result<()> {
    ensure_parent(dest)?;
    let part = dest.with_extension("download");
    let outcome = download_to(url, &part, on_chunk).and_then(|()| {
        let actual = sha256_of(&part)?;
        if actual != expected_sha256 {
            return Err(Error::internal(
                "The downloaded bgutil archive did not match its pinned checksum, so it was discarded.",
            ));
        }
        fs::rename(&part, dest)?;
        Ok(())
    });
    if outcome.is_err() {
        // Nothing half-downloaded is left to be picked up as the archive later.
        let _ = fs::remove_file(&part);
    }
    outcome
}

fn download_to(url: &str, part: &Path, on_chunk: &dyn Fn(u64, Option<u64>)) -> Result<()> {
    let client = http_client(Duration::from_secs(180), false)?;
    let mut response = client.get(url).send()?;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::unavailable(format!(
            "Could not download bgutil from GitHub (HTTP {status})."
        )));
    }
    let total = response.content_length();
    let mut file = File::create(part)?;
    let mut received: u64 = 0;
    let mut buffer = vec![0u8; 128 * 1024];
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
            on_chunk(received, total);
        }
    }
    file.flush()?;
    Ok(())
}

/// Picks a free loopback port on `127.0.0.1`, preferring `4416` if available.
///
/// Tests are given ports of their own instead, each number taken once: a
/// port is picked before the server binds it, and the operating system hands
/// one just released out again, so two tests' servers could be told one port.
pub fn pick_loopback_port() -> Result<u16> {
    #[cfg(not(test))]
    {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", DEFAULT_PORT)) {
            return Ok(listener.local_addr()?.port());
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        Ok(listener.local_addr()?.port())
    }
    #[cfg(test)]
    test_port()
}

/// For tests: how many ports of this process's own range have been handed
/// out. Each is another's number never again, whether the server on it is
/// still up or not.
#[cfg(test)]
static TEST_PORTS_TAKEN: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// For tests: the next port of this process's own range, 400 numbers within
/// `20000` to `29999` by the process's id, that nothing else holds. The
/// range is the process's so that two test programs, run one after the
/// other, share no number in use.
#[cfg(test)]
fn test_port() -> Result<u16> {
    use std::sync::atomic::Ordering;
    let first = 20_000 + (std::process::id() % 25) * 400;
    for _ in 0..400 {
        let taken = TEST_PORTS_TAKEN.fetch_add(1, Ordering::Relaxed);
        let port = (first + taken) as u16;
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return Ok(port);
        }
    }
    Err(Error::internal(format!(
        "No port of this test's own range, {first} to {}, is free.",
        first + 399
    )))
}

/// Parses a `bgutil` `/ping` response JSON payload into `(version, uptime)`,
/// the uptime in seconds to the fraction.
pub fn parse_ping_json(body: &str) -> Result<(Option<String>, Option<f64>)> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| Error::unavailable("The PO Token server answered with invalid JSON."))?;
    let version = value
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let uptime = value
        .get("server_uptime")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0);
    Ok((version, uptime))
}

/// An uptime in whole seconds, as a ping's result says it.
fn whole_seconds(uptime: Option<f64>) -> Option<u64> {
    uptime.map(|up| up.round() as u64)
}

/// A ping's answer, and how long the server has been up to the fraction of a
/// second: what tells our own server from another holding the same port.
struct PingDetail {
    result: PoPingResult,
    uptime: Option<f64>,
}

/// Pings a `bgutil` HTTP server at `base_url` (`GET <base_url>/ping`).
pub fn ping_url(base_url: &str) -> PoPingResult {
    ping_detail(base_url).result
}

/// [`ping_url`], with the server's uptime exact.
fn ping_detail(base_url: &str) -> PingDetail {
    // Not reachable, and nothing is known of a server: the answer to every way of not getting one.
    let mute = |error: String| PingDetail {
        uptime: None,
        result: PoPingResult {
            reachable: false,
            version: None,
            uptime_sec: None,
            error: Some(error),
        },
    };
    let base = match validate_pot_url(base_url) {
        Ok(url) => url,
        Err(error) => return mute(error.message),
    };
    let ping_url = format!("{base}/ping");
    let client = match http_client(Duration::from_secs(5), true) {
        Ok(client) => client,
        Err(error) => return mute(error.message),
    };
    match client.get(&ping_url).send() {
        Ok(response) => {
            if !response.status().is_success() {
                return mute(format!("Server answered HTTP {}.", response.status()));
            }
            match response.text() {
                Ok(text) => match parse_ping_json(&text) {
                    Ok((version, uptime)) => PingDetail {
                        uptime,
                        result: PoPingResult {
                            reachable: true,
                            version,
                            uptime_sec: whole_seconds(uptime),
                            error: None,
                        },
                    },
                    Err(error) => mute(error.message),
                },
                Err(error) => mute(format!("Could not read server reply: {error}")),
            }
        }
        Err(error) => mute(format!("Could not reach {base}: {error}")),
    }
}

/// Best-effort `POST <base_url>/invalidate_it` so `bgutil` re-rolls a stale
/// BotGuard integrity token after a 403.
pub fn invalidate_integrity_token(base_url: &str) {
    let Ok(base) = validate_pot_url(base_url) else {
        return;
    };
    let Ok(client) = http_client(Duration::from_secs(5), true) else {
        return;
    };
    let url = format!("{base}/invalidate_it");
    match client.post(&url).send() {
        Ok(response) => {
            log::info!("bgutil /invalidate_it answered HTTP {}", response.status());
        }
        Err(error) => {
            log::warn!("bgutil /invalidate_it failed: {error}");
        }
    }
}

/// Extracts `server/...` from a GitHub tag archive (`bgutil-ytdlp-pot-provider-<ver>/server/...`)
/// safely into `into`, rejecting zip-slip or unexpected paths.
fn extract_server_zip(archive: &Path, into: &Path, version: &str) -> Result<()> {
    let expected_prefix = format!("bgutil-ytdlp-pot-provider-{version}/server/");
    let file = File::open(archive)?;
    let mut zip = ::zip::ZipArchive::new(file)?;
    fs::create_dir_all(into)?;
    let mut wrote_any = false;

    for index in 0..zip.len() {
        let mut entry = zip.by_index(index)?;
        let raw_name = entry.name()?.to_string();
        let Some(rel) = raw_name.strip_prefix(&expected_prefix) else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }
        let rel_path = Path::new(rel);
        for comp in rel_path.components() {
            match comp {
                Component::Normal(_) => {}
                _ => {
                    return Err(Error::internal(
                        "The bgutil archive contained an unsafe path and was rejected.",
                    ));
                }
            }
        }
        let dest = into.join(rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&dest)?;
            continue;
        }
        ensure_parent(&dest)?;
        let mut part_os = dest.as_os_str().to_os_string();
        part_os.push(".extract");
        let part = PathBuf::from(part_os);
        let mut out = File::create(&part)?;
        std::io::copy(&mut entry, &mut out)?;
        drop(out);
        fs::rename(&part, &dest)?;
        wrote_any = true;
    }

    if !wrote_any {
        return Err(Error::internal(
            "The bgutil archive did not contain the server folder.",
        ));
    }
    Ok(())
}

/// Builds the `Command` to invoke `npm ci` directly via `node.exe` when
/// `npm-cli.js` sits beside `node.exe`, falling back to `npm.cmd` otherwise.
fn npm_ci_command(node_exe: &Path, server_dir: &Path) -> std::process::Command {
    if let Some(npm_cli) = find_npm_cli_beside(node_exe) {
        let mut cmd = process::base_command(node_exe);
        cmd.arg(&npm_cli)
            .args(["ci", "--no-audit", "--no-fund"])
            .env("NPM_CONFIG_UPDATE_NOTIFIER", "false")
            .current_dir(server_dir);
        return cmd;
    }
    if let Some(npm_cmd) = find_npm_cmd(Some(node_exe)) {
        return npm_cmd_command(&npm_cmd, server_dir);
    }
    let mut cmd = process::base_command(Path::new("npm.cmd"));
    cmd.args(["ci", "--no-audit", "--no-fund"])
        .env("NPM_CONFIG_UPDATE_NOTIFIER", "false")
        .current_dir(server_dir);
    cmd
}

/// `npm.cmd` through `cmd.exe`. What `/C` is given loses its outermost
/// quotes (`/S`), so the command is wrapped once more and keeps the ones
/// around a path with a space in it.
fn npm_cmd_command(npm_cmd: &Path, server_dir: &Path) -> std::process::Command {
    let mut cmd = process::base_command(Path::new("cmd.exe"));
    cmd.args(["/D", "/S", "/C"])
        .raw_arg(format!(
            "\"\"{}\" ci --no-audit --no-fund\"",
            npm_cmd.display()
        ))
        .env("NPM_CONFIG_UPDATE_NOTIFIER", "false")
        .current_dir(server_dir);
    cmd
}

/// Whether the pinned yt-dlp plugin is at `dest` already, byte for byte. It
/// is not then fetched again: a download under way holds the zip open, and
/// Windows will not let it be replaced.
fn plugin_matches(dest: &Path) -> bool {
    sha256_of(dest).is_ok_and(|actual| actual == BGUTIL_PLUGIN_SHA256)
}

/// Builds the `Command` to run the compiled `bgutil` Node HTTP server bound
/// strictly to `127.0.0.1`.
pub fn build_server_command(
    node_exe: &Path,
    server_dir: &Path,
    port: u16,
) -> std::process::Command {
    let mut cmd = process::base_command(node_exe);
    cmd.arg(server_dir.join("build").join("main.js"))
        .args(["-p", &port.to_string(), "-H", "127.0.0.1"])
        .current_dir(server_dir);
    cmd
}

/// Returns whether an error message from `yt-dlp` looks like a YouTube HTTP 403
/// worth retrying once after `/invalidate_it`.
pub fn is_youtube_403(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("http error 403") || lower.contains("403: forbidden")
}

/// Whether a download that ended with `message` is run once more after the
/// server was asked to re-roll its integrity token: only for a 403 from
/// YouTube (so never for a link to SoundCloud, `soundcloud`), with a server in
/// use, for a job nobody has cancelled.
pub fn retry_after_403(
    soundcloud: bool,
    message: &str,
    cancelled: bool,
    server_in_use: bool,
) -> bool {
    server_in_use && !cancelled && !soundcloud && is_youtube_403(message)
}

impl PoTokenManager {
    /// `wanted` says whether settings ask for the built-in server; kept true
    /// or false by [`Self::set_wanted`] as settings change.
    pub fn new(paths: AppPaths, wanted: bool) -> Self {
        Self {
            paths,
            lifecycle: Mutex::new(()),
            managed: Mutex::new(None),
            state: Mutex::new(State {
                wanted,
                ..State::default()
            }),
            #[cfg(test)]
            forced_port: Mutex::new(None),
            #[cfg(test)]
            wait_for_start: Mutex::new(None),
        }
    }

    /// How long a start waits for the server to answer.
    fn start_wait(&self) -> Duration {
        #[cfg(test)]
        if let Some(wait) = *lock(&self.wait_for_start) {
            return wait;
        }
        START_WAIT
    }

    /// For tests: makes the next start use `port`, taken or free.
    #[cfg(test)]
    pub(crate) fn force_port(&self, port: u16) {
        *lock(&self.forced_port) = Some(port);
    }

    /// For tests: makes the next start give up on the server after `wait`.
    #[cfg(test)]
    pub(crate) fn set_start_wait(&self, wait: Duration) {
        *lock(&self.wait_for_start) = Some(wait);
    }

    /// Says whether settings ask for the built-in server. A job's own start
    /// ([`Self::ensure_running`]) is refused while they do not; one asked for
    /// by hand ([`Self::start_now`]) is not.
    pub fn set_wanted(&self, wanted: bool) {
        lock(&self.state).wanted = wanted;
    }

    pub fn plugin_path(&self) -> PathBuf {
        self.paths.plugins_dir().join(BGUTIL_PLUGIN_NAME)
    }

    pub fn server_dir(&self) -> PathBuf {
        self.paths.bgutil_dir().join("server")
    }

    pub fn plugin_installed(&self) -> bool {
        self.plugin_path().is_file()
    }

    pub fn server_installed(&self) -> bool {
        let dir = self.server_dir();
        let main = dir.join("build").join("main.js");
        let marker = dir.join(".version");
        let version_ok = fs::read_to_string(&marker)
            .map(|v| v.trim() == BGUTIL_VERSION)
            .unwrap_or(false);
        main.is_file() && version_ok
    }

    pub fn status(&self) -> PoTokenStatus {
        // Only the handle is looked at here, so this never waits behind a
        // start: the wizard asks for it while one is under way.
        let mut exit_note = None;
        let managed_url = {
            let mut guard = lock(&self.managed);
            if guard.as_mut().is_some_and(ManagedServer::is_alive) {
                guard.as_ref().map(|server| server.base_url.clone())
            } else {
                // It ended since it was last asked; say why before it is gone.
                exit_note = guard.take().and_then(|mut server| server.exit_note());
                None
            }
        };
        let mut state = lock(&self.state);
        if exit_note.is_some() {
            state.last_error = exit_note;
        }
        PoTokenStatus {
            pinned_version: BGUTIL_VERSION.to_string(),
            plugin_installed: self.plugin_installed(),
            plugin_path: self.plugin_path().to_string_lossy().to_string(),
            server_installed: self.server_installed(),
            server_dir: self.server_dir().to_string_lossy().to_string(),
            managed_running: managed_url.is_some(),
            managed_url,
            busy: state.busy,
            last_error: state.last_error.clone(),
        }
    }

    /// Downloads and verifies the pinned `bgutil-ytdlp-pot-provider.zip` yt-dlp plugin.
    pub fn install_plugin(&self, report: &dyn Fn(PotProgress)) -> Result<PathBuf> {
        let busy = self.mark_busy()?;
        let result = self.install_plugin_inner(report);
        // Before the outcome is told, so a status asked on the event does not
        // still say an install is running.
        drop(busy);
        self.finish_busy(result, PotTarget::Plugin, report)
    }

    /// Takes the busy mark for an install, or refuses when one is running.
    /// The mark goes with the [`BusyGuard`], however the install ends.
    fn mark_busy(&self) -> Result<BusyGuard<'_>> {
        let mut state = lock(&self.state);
        if state.busy {
            return Err(Error::unavailable(
                "Another PO Token setup task is already running.",
            ));
        }
        state.busy = true;
        drop(state);
        Ok(BusyGuard(&self.state))
    }

    fn install_plugin_inner(&self, report: &dyn Fn(PotProgress)) -> Result<PathBuf> {
        let emit = |phase, message: Option<&str>| {
            report(PotProgress {
                target: PotTarget::Plugin,
                phase,
                message: message.map(ToString::to_string),
            });
        };
        let dest = self.plugin_path();
        if plugin_matches(&dest) {
            emit(
                PotPhase::Verify,
                Some("The pinned plugin is already installed."),
            );
            return Ok(dest);
        }
        emit(
            PotPhase::Download,
            Some("Downloading yt-dlp PO Token plugin…"),
        );
        download_verified(
            BGUTIL_PLUGIN_URL,
            &dest,
            BGUTIL_PLUGIN_SHA256,
            &|got, total| {
                let msg = match total {
                    Some(t) if t > 0 => format!("Downloading yt-dlp plugin ({got} / {t} bytes)…"),
                    _ => "Downloading yt-dlp plugin…".to_string(),
                };
                emit(PotPhase::Download, Some(&msg));
            },
        )?;
        emit(PotPhase::Verify, Some("Checksum verified."));
        Ok(dest)
    }

    /// Downloads, builds, and installs the managed `bgutil` Node.js server.
    pub fn install_server(&self, report: &dyn Fn(PotProgress)) -> Result<()> {
        let busy = self.mark_busy()?;
        let result = self.install_server_inner(report);
        // Before the outcome is told, so a status asked on the event does not
        // still say an install is running.
        drop(busy);
        self.finish_busy(result, PotTarget::Server, report)
    }

    /// Takes the lifecycle for the whole of a start, unless an install holds
    /// it: an install stopped the server before it began and owns its folder.
    fn lifecycle_for_start(&self) -> Result<MutexGuard<'_, ()>> {
        match self.lifecycle.try_lock() {
            Ok(guard) => Ok(guard),
            Err(TryLockError::Poisoned(poisoned)) => Ok(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if lock(&self.state).busy => {
                Err(Error::unavailable(BEING_INSTALLED))
            }
            // Another start or a stop is under way; it ends by itself.
            Err(TryLockError::WouldBlock) => Ok(lock(&self.lifecycle)),
        }
    }

    /// Takes the lifecycle from whatever holds it. A start that does is asked
    /// to give up, and does so at its next ask of the server: a stop or an
    /// install does not wait out the time a start gives the server, and the
    /// server it was waking is not brought up to be stopped at once.
    fn lifecycle_from_a_start(&self) -> MutexGuard<'_, ()> {
        match self.lifecycle.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                lock(&self.state).stop_asked = true;
                let guard = lock(&self.lifecycle);
                lock(&self.state).stop_asked = false;
                guard
            }
        }
    }

    fn install_server_inner(&self, report: &dyn Fn(PotProgress)) -> Result<()> {
        let emit = |phase, message: &str| {
            report(PotProgress {
                target: PotTarget::Server,
                phase,
                message: Some(message.to_string()),
            });
        };

        let node = detect_node().ok_or_else(|| {
            Error::engine_missing(
                "Node.js 22 or newer was not found on PATH. Install Node.js LTS first, or use an external PO Token server.",
            )
        })?;
        if let Some(problem) = &node.problem {
            return Err(Error::unavailable(format!(
                "Node.js is on PATH but could not be started ({problem}). Reinstall Node.js, or use an external PO Token server."
            )));
        }
        if !node.supported {
            return Err(Error::unavailable(format!(
                "Found {}, but bgutil {BGUTIL_VERSION} needs Node.js 22 or newer.",
                node.version
            )));
        }
        let node_exe = PathBuf::from(&node.path);

        // Held to the end of the install: no download may start the server
        // while its folder is being taken apart. A start found under way is
        // asked to give up, not waited out.
        let _lifecycle = self.lifecycle_from_a_start();
        // Stop any running managed server before replacing its folder.
        if let Some(mut server) = lock(&self.managed).take() {
            server.stop();
        }

        let bgutil_root = self.paths.bgutil_dir();
        fs::create_dir_all(&bgutil_root)?;
        let archive = bgutil_root.join("bgutil-server.zip");
        let staging = bgutil_root.join("server-staging");
        let _ = fs::remove_dir_all(&staging);

        let outcome = (|| -> Result<()> {
            emit(PotPhase::Download, "Downloading bgutil server source…");
            download_verified(
                BGUTIL_SERVER_URL,
                &archive,
                BGUTIL_SERVER_SHA256,
                &|got, total| {
                    let msg = match total {
                        Some(t) if t > 0 => format!(
                            "Downloading bgutil {BGUTIL_VERSION} ({} KB / {} KB)…",
                            got / 1024,
                            (t / 1024).max(1)
                        ),
                        _ => format!("Downloading bgutil {BGUTIL_VERSION}…"),
                    };
                    emit(PotPhase::Download, &msg);
                },
            )?;

            emit(PotPhase::Extract, "Unpacking server files…");
            extract_server_zip(&archive, &staging, BGUTIL_VERSION)?;
            let _ = fs::remove_file(&archive);

            emit(
                PotPhase::Npm,
                "Installing Node dependencies (npm ci) — this takes a minute…",
            );
            let mut npm = npm_ci_command(&node_exe, &staging);
            let _npm_out = process::capture(
                &mut npm,
                Duration::from_secs(300),
                "Installing bgutil Node dependencies",
            )?;

            emit(PotPhase::Build, "Compiling bgutil server (tsc)…");
            let tsc_bin = staging
                .join("node_modules")
                .join("typescript")
                .join("bin")
                .join("tsc");
            let mut tsc = process::base_command(&node_exe);
            tsc.arg(&tsc_bin).current_dir(&staging);
            let _tsc_out = process::capture(
                &mut tsc,
                Duration::from_secs(120),
                "Building the bgutil Node server",
            )?;

            let built_main = staging.join("build").join("main.js");
            if !built_main.is_file() {
                return Err(Error::internal(
                    "bgutil built cleanly, but build/main.js was not created.",
                ));
            }
            fs::write(staging.join(".version"), format!("{BGUTIL_VERSION}\n"))?;

            // Also install the matching yt-dlp plugin zip so versions always agree.
            // The server stands on its own: a plugin that cannot be had now
            // (a download may be holding the zip open) is still installed from
            // the wizard later, and the setup test says so until it is.
            let plugin_dest = self.plugin_path();
            if !plugin_matches(&plugin_dest) {
                emit(PotPhase::Download, "Installing matching yt-dlp plugin…");
                if let Err(error) = download_verified(
                    BGUTIL_PLUGIN_URL,
                    &plugin_dest,
                    BGUTIL_PLUGIN_SHA256,
                    &|_, _| {},
                ) {
                    log::warn!(
                        "bgutil plugin not installed with the server: {}",
                        error.message
                    );
                }
            }

            // The working server is only put aside once the new one is built,
            // and put back if the new one cannot take its place.
            let dest = self.server_dir();
            let previous = bgutil_root.join("server-previous");
            let _ = fs::remove_dir_all(&previous);
            if dest.exists() {
                fs::rename(&dest, &previous)?;
            }
            if let Err(error) = fs::rename(&staging, &dest) {
                let _ = fs::rename(&previous, &dest);
                return Err(error.into());
            }
            let _ = fs::remove_dir_all(&previous);
            Ok(())
        })();

        let _ = fs::remove_file(&archive);
        if outcome.is_err() {
            let _ = fs::remove_dir_all(&staging);
        }
        outcome
    }

    /// Reports how an install ended. The busy mark has already gone with its
    /// [`BusyGuard`]; this keeps the outcome for `status`.
    fn finish_busy<T>(
        &self,
        result: Result<T>,
        target: PotTarget,
        report: &dyn Fn(PotProgress),
    ) -> Result<T> {
        let finished = {
            let mut state = lock(&self.state);
            match &result {
                Ok(_) => {
                    state.last_error = None;
                    if target == PotTarget::Server {
                        // What a start answered before the install no longer holds.
                        state.failed = None;
                    }
                    PotProgress {
                        target,
                        phase: PotPhase::Done,
                        message: None,
                    }
                }
                Err(error) => {
                    state.last_error = Some(error.message.clone());
                    PotProgress {
                        target,
                        phase: PotPhase::Failed,
                        message: Some(error.message.clone()),
                    }
                }
            }
        };
        report(finished);
        result
    }

    /// Ensures the managed Node `bgutil` server is running on `127.0.0.1`,
    /// returning its base URL (e.g. `http://127.0.0.1:4416`).
    ///
    /// A start that failed is not tried again for [`RETRY_AFTER`], and the
    /// same error is answered meanwhile, so a server that cannot start does
    /// not hold up every YouTube command in turn. While settings do not ask
    /// for the server, none is started for a job, whatever settings the
    /// caller is holding.
    pub fn ensure_running(&self) -> Result<String> {
        self.start(false)
    }

    /// The same, asked for by hand (the setup wizard's Start and Test, on
    /// settings that may not be saved yet): a failed start is tried again at
    /// once, and saved settings refusing the server does not refuse this.
    pub fn start_now(&self) -> Result<String> {
        self.start(true)
    }

    /// Keeps the server from being started again, for when Ritsu is about to end.
    pub fn retire(&self) {
        lock(&self.state).retired = true;
    }

    /// Takes that back: Ritsu is going on after all.
    pub fn revive(&self) {
        let mut state = lock(&self.state);
        state.retired = false;
        // A start given up because Ritsu seemed to be closing is no failure
        // to hold the next one back for.
        state.failed = None;
    }

    fn start(&self, retry: bool) -> Result<String> {
        let _lifecycle = self.lifecycle_for_start()?;
        {
            let state = lock(&self.state);
            if state.retired {
                return Err(Error::unavailable(CLOSING));
            }
        }
        {
            let mut guard = lock(&self.managed);
            if let Some(server) = guard.as_mut() {
                if server.is_alive() {
                    return Ok(server.base_url.clone());
                }
                // It ended since it was last asked; say why before it is gone.
                let note = server.exit_note();
                *guard = None;
                lock(&self.state).last_error = note;
            }
        }
        {
            let state = lock(&self.state);
            // Both refusals are for a start asked for on its own. One asked
            // for by hand (the wizard's Start and Test work on settings not
            // saved yet) goes past them, and a server that runs was handed
            // out above whatever saved settings say of it.
            if !retry && !state.wanted {
                return Err(Error::unavailable(SWITCHED_OFF));
            }
            if let Some((until, reason)) = &state.failed {
                if !retry && Instant::now() < *until {
                    return Err(Error::unavailable(reason.clone()));
                }
            }
        }
        match self.launch() {
            Ok(base_url) => {
                let mut state = lock(&self.state);
                state.failed = None;
                state.last_error = None;
                Ok(base_url)
            }
            Err(NotStarted::GivenUp(message)) => Err(Error::unavailable(message)),
            Err(NotStarted::Failed(error)) => {
                let mut state = lock(&self.state);
                state.failed = Some((Instant::now() + RETRY_AFTER, error.message.clone()));
                state.last_error = Some(error.message.clone());
                Err(error)
            }
        }
    }

    /// What a start needs: the server installed, a Node that can run it,
    /// and a port for it. What is missing says so, as a start that failed.
    fn ready_to_launch(&self) -> Result<(PathBuf, u16)> {
        if !self.server_installed() {
            return Err(Error::engine_missing(
                "The built-in PO Token server is not installed yet. Open Settings → YouTube (or the YouTube setup wizard) to install it.",
            ));
        }
        let node = detect_node().ok_or_else(|| {
            Error::engine_missing(
                "Node.js 22 or newer was not found on PATH to start the PO Token server.",
            )
        })?;
        if let Some(problem) = &node.problem {
            return Err(Error::unavailable(format!(
                "Node.js is on PATH but could not be started ({problem})."
            )));
        }
        if !node.supported {
            return Err(Error::unavailable(format!(
                "Found {}, but the built-in PO Token server needs Node.js 22 or newer.",
                node.version
            )));
        }
        let node_exe = PathBuf::from(&node.path);
        #[cfg(test)]
        let port = match *lock(&self.forced_port) {
            Some(port) => port,
            None => pick_loopback_port()?,
        };
        #[cfg(not(test))]
        let port = pick_loopback_port()?;
        Ok((node_exe, port))
    }

    /// Starts the server process and waits for its first answer to `/ping`.
    fn launch(&self) -> Result<String, NotStarted> {
        let (node_exe, port) = self.ready_to_launch()?;
        let base_url = format!("http://127.0.0.1:{port}");
        let server_dir = self.server_dir();

        let begun = Instant::now();
        let mut cmd = build_server_command(&node_exe, &server_dir, port);
        cmd.stdout(Stdio::null());
        let mut child = cmd
            .spawn()
            .map_err(|e| Error::unavailable(format!("Could not start the PO Token server: {e}")))?;

        // Drain stderr on a background thread so a talkative server never blocks,
        // while keeping the last few lines in case it ends.
        let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            thread::spawn(move || {
                let mut buf = [0u8; 2048];
                while let Ok(n) = stderr.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let text = process::text_of(buf[..n].to_vec());
                    let mut lines = lock(&tail);
                    for line in text.lines() {
                        if !line.trim().is_empty() {
                            if lines.len() >= 12 {
                                lines.remove(0);
                            }
                            lines.push(line.to_string());
                        }
                    }
                }
            });
        }

        let wait = self.start_wait();
        let deadline = Instant::now() + wait;
        // The port is picked before the server binds it, and another server
        // may hold it and answer first while ours is still starting and about
        // to fail on it. An answer is believed only from a server that has
        // been up no longer than our own child has existed, and never before
        // ours has had a moment to fail on its own.
        let settled = Instant::now() + Duration::from_millis(600);
        let outcome = loop {
            let give_up = {
                let state = lock(&self.state);
                if state.retired {
                    Some(CLOSING)
                } else if state.stop_asked {
                    // Stopped, or being installed, while the server is still
                    // waking: given up now, so that neither sits out the start.
                    Some(if state.busy {
                        BEING_INSTALLED
                    } else if !state.wanted {
                        SWITCHED_OFF
                    } else {
                        STOPPED_WHILE_WAKING
                    })
                } else {
                    None
                }
            };
            if let Some(reason) = give_up {
                // The server woken for it is not left to come up unwatched.
                let _ = child.kill();
                let _ = child.wait();
                break Err(NotStarted::GivenUp(reason));
            }
            if child.try_wait().ok().flatten().is_some() {
                // The last lines may still be on their way from the drain thread.
                thread::sleep(Duration::from_millis(200));
                let note = ManagedServer {
                    child,
                    base_url: base_url.clone(),
                    stderr_tail,
                }
                .exit_note();
                break Err(Error::unavailable(note.unwrap_or_else(|| {
                    "The built-in PO Token server stopped during startup.".to_string()
                }))
                .into());
            }
            let ping = ping_detail(&base_url);
            let own = ping
                .uptime
                .is_some_and(|up| up <= begun.elapsed().as_secs_f64() + 0.05);
            if ping.result.reachable && own && Instant::now() >= settled {
                log::info!(
                    "managed bgutil PO Token server ready at {base_url} (version {:?})",
                    ping.result.version
                );
                break Ok(ManagedServer {
                    child,
                    base_url: base_url.clone(),
                    stderr_tail,
                });
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                break Err(Error::unavailable(format!(
                    "The PO Token server did not answer /ping within {} seconds.",
                    wait.as_secs()
                ))
                .into());
            }
            thread::sleep(Duration::from_millis(150));
        };
        let server = outcome?;
        *lock(&self.managed) = Some(server);
        Ok(base_url)
    }

    /// Stops the managed Node server if one is running. A start that is
    /// under way is asked to give up first, so that this does not wait out
    /// the time it gives the server.
    pub fn shutdown(&self) {
        let _lifecycle = match self.lifecycle.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            // An install stopped the server before it began and starts none,
            // and at exit Ritsu must not wait for its npm to finish.
            Err(TryLockError::WouldBlock) if lock(&self.state).busy => return,
            // A start is under way: asked to give up, then whatever it
            // started is stopped.
            Err(TryLockError::WouldBlock) => self.lifecycle_from_a_start(),
        };
        if let Some(mut server) = lock(&self.managed).take() {
            server.stop();
        }
    }
}

/// For tests: an installed-looking server under `paths` whose program is
/// `script`, so that whatever a test needs the server to do needs no real one.
#[cfg(test)]
pub(crate) fn install_fake_server(paths: &AppPaths, script: &str) {
    let server = paths.bgutil_dir().join("server");
    fs::create_dir_all(server.join("build")).expect("the server's folders");
    fs::write(server.join(".version"), format!("{BGUTIL_VERSION}\n")).expect("the version mark");
    fs::write(server.join("build").join("main.js"), script).expect("the server's program");
}

/// For tests: a server that answers `/ping` as bgutil does and nothing more.
/// It takes its port as the real server's program does.
/// For tests: keeps the default port busy for as long as the caller holds
/// the answer, so that a server a test starts gets a port of its own.
#[cfg(test)]
pub(crate) fn hold_default_port() -> Option<TcpListener> {
    TcpListener::bind(("127.0.0.1", DEFAULT_PORT)).ok()
}

#[cfg(test)]
pub(crate) const ANSWERING_SERVER: &str = "const port = Number(process.argv[3]);\n\
    const began = Date.now();\n\
    require('http').createServer((req, res) => {\n\
      res.setHeader('content-type', 'application/json');\n\
      res.end(JSON.stringify({ version: '2.0.2', server_uptime: (Date.now() - began) / 1000 }));\n\
    }).listen(port, '127.0.0.1');\n";

/// For tests: how long [`waking_server`] takes to answer the first time.
#[cfg(test)]
pub(crate) const WAKES_AFTER: Duration = Duration::from_secs(8);

/// For tests: a server that, the first time it is started, answers `/ping`
/// only once [`WAKES_AFTER`] has gone by, as one still loading its modules
/// does; from then on at once. It notes each start in the file `starts`, so
/// that a test knows when one is under way, and ends by itself after a
/// while, so that one a test fails to stop does not stay. It takes its port
/// as the real server's program does.
#[cfg(test)]
pub(crate) fn waking_server(starts: &Path) -> String {
    format!(
        "const fs = require('fs');\n\
         const n = (fs.existsSync({mark}) ? Number(fs.readFileSync({mark}, 'utf8')) : 0) + 1;\n\
         fs.writeFileSync({mark}, String(n));\n\
         const port = Number(process.argv[3]);\n\
         const began = Date.now();\n\
         const serve = () => require('http').createServer((req, res) => {{\n\
           res.setHeader('content-type', 'application/json');\n\
           res.end(JSON.stringify({{ version: '2.0.2', server_uptime: (Date.now() - began) / 1000 }}));\n\
         }}).listen(port, '127.0.0.1');\n\
         if (n === 1) setTimeout(serve, {after});\n\
         else serve();\n\
         setTimeout(() => process.exit(0), {lives});\n",
        mark = serde_json::to_string(&starts.to_string_lossy()).unwrap(),
        after = WAKES_AFTER.as_millis(),
        lives = (WAKES_AFTER + Duration::from_secs(20)).as_millis(),
    )
}

/// For tests: waits until a server has begun to start, as `starts` notes.
#[cfg(test)]
pub(crate) fn wait_for_first_start(starts: &Path) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !starts.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    assert!(starts.exists(), "the server was never started");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tests_are_told_ports_of_their_own_once_each() {
        // Never the default port, which a Ritsu on this machine may hold, and never one another's.
        let first = test_port().unwrap();
        let again = test_port().unwrap();
        let third = test_port().unwrap();
        assert_ne!(first, DEFAULT_PORT);
        for port in [first, again, third] {
            assert!((20_000..30_000).contains(&port), "{port}");
        }
        assert_ne!(first, again);
        assert_ne!(again, third);
    }

    #[test]
    fn parses_bgutil_ping_response() {
        let (ver, up) = parse_ping_json(r#"{"server_uptime": 42.7, "version": "2.0.2"}"#).unwrap();
        assert_eq!(ver.as_deref(), Some("2.0.2"));
        assert_eq!(up, Some(42.7));
        // To the window it is whole seconds.
        assert_eq!(whole_seconds(up), Some(43));
        assert_eq!(whole_seconds(Some(0.2)), Some(0));

        let (ver, up) = parse_ping_json(r#"{"version": ""}"#).unwrap();
        assert_eq!(ver, None);
        assert_eq!(up, None);

        assert!(parse_ping_json("not json").is_err());
    }

    #[test]
    fn a_server_that_is_not_one_is_said_to_be_just_that() {
        use crate::stand_in::{stand_in, Reply};

        let bad = ping_url("ftp://127.0.0.1:4416");
        assert!(!bad.reachable);
        assert!(bad.error.unwrap().contains("http://"));

        // Something answers, but not as bgutil does: a login page, a refusal.
        let page = stand_in(vec![Reply::ok("<html>Sign in</html>")]);
        let ping = ping_url(&page.at);
        assert!(!ping.reachable);
        let error = ping.error.unwrap();
        assert!(error.contains("invalid JSON"), "{error}");

        let refusing = stand_in(vec![Reply::status(503)]);
        let ping = ping_url(&refusing.at);
        assert!(!ping.reachable);
        let error = ping.error.unwrap();
        assert!(error.contains("503"), "{error}");
    }

    #[test]
    fn only_a_403_from_youtube_with_a_server_in_use_is_run_again() {
        let forbidden = "ERROR: unable to download video data: HTTP Error 403: Forbidden";
        assert!(retry_after_403(false, forbidden, false, true));
        assert!(
            !retry_after_403(true, forbidden, false, true),
            "never for SoundCloud"
        );
        assert!(
            !retry_after_403(false, forbidden, true, true),
            "not for a job that was cancelled"
        );
        assert!(
            !retry_after_403(false, forbidden, false, false),
            "with no server there is nobody to ask"
        );
        assert!(!retry_after_403(
            false,
            "Sign in to confirm you're not a bot",
            false,
            true
        ));
    }

    #[test]
    fn the_server_is_asked_to_re_roll_its_token_on_its_own_path() {
        use crate::stand_in::{stand_in, Reply};

        let server = stand_in(vec![Reply::status(200)]);
        invalidate_integrity_token(&server.at);
        assert_eq!(server.asked(), vec!["POST /invalidate_it HTTP/1.1"]);
    }

    #[test]
    fn a_start_asked_for_by_hand_is_not_refused_by_settings() {
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        // Not installed, which is what a start says while nothing refuses it.
        let manager = PoTokenManager::new(paths, false);
        let refused = manager.ensure_running().unwrap_err();
        assert!(
            refused.message.contains("switched off"),
            "{}",
            refused.message
        );
        let by_hand = manager.start_now().unwrap_err();
        assert!(
            by_hand.message.contains("not installed"),
            "{}",
            by_hand.message
        );
    }

    #[test]
    fn a_download_that_fails_leaves_no_partial_archive_behind() {
        let dir = tempfile::TempDir::new().unwrap();
        let dest = dir.path().join("plugins").join("bgutil.zip");
        let error =
            download_verified("ftp://127.0.0.1/bgutil.zip", &dest, "00", &|_, _| {}).unwrap_err();
        assert!(!dest.exists(), "{error}");
        assert!(!dir.path().join("plugins").join("bgutil.download").exists());
    }

    #[test]
    fn a_download_cannot_start_the_server_while_it_is_being_installed() {
        let dir = tempfile::TempDir::new().unwrap();
        let manager = PoTokenManager::new(
            AppPaths {
                roaming: dir.path().join("roaming"),
                local: dir.path().join("local"),
            },
            true,
        );
        // What an install holds and marks for as long as it runs.
        {
            let _install = lock(&manager.lifecycle);
            lock(&manager.state).busy = true;
            let error = manager.ensure_running().unwrap_err();
            assert!(
                error.message.contains("being installed"),
                "{}",
                error.message
            );
            assert!(manager.status().busy);
        }
        assert_eq!(*lock(&manager.lifecycle), ());
    }

    #[test]
    fn a_start_is_given_up_once_the_server_has_had_its_time_to_answer() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        // So that the server has a port of its own, and is not taken for another test's.
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        // An installed server that stays up and answers nothing, as one still
        // loading its modules does for a while.
        install_fake_server(&paths, "setInterval(() => {}, 1000);\n");
        let manager = PoTokenManager::new(paths, true);
        let wait = Duration::from_secs(2);
        manager.set_start_wait(wait);

        let begun = Instant::now();
        let gave_up = manager.ensure_running().unwrap_err();
        let took = begun.elapsed();
        assert!(
            gave_up
                .message
                .ends_with("did not answer /ping within 2 seconds."),
            "{}",
            gave_up.message
        );
        // Neither before its time nor long after.
        assert!(took >= wait, "{took:?}");
        assert!(took < wait + Duration::from_secs(10), "{took:?}");
        // Nothing of it is kept as running, and the reason is the one shown.
        assert!(!manager.status().managed_running);
        assert_eq!(
            manager.status().last_error.as_deref(),
            Some(gave_up.message.as_str())
        );
        // Within the back-off that answer comes back without another start.
        assert_eq!(
            manager.ensure_running().unwrap_err().message,
            gave_up.message
        );
    }

    #[test]
    fn a_failed_start_is_not_retried_until_asked_for_by_hand() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        // So that the server has a port of its own, and is not taken for another test's.
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        // An installed server whose program notes each start and exits at once.
        let starts = dir.path().join("starts");
        install_fake_server(
            &paths,
            &format!(
                "require('fs').appendFileSync({}, 'x'); process.exit(3);\n",
                serde_json::to_string(&starts.to_string_lossy()).unwrap()
            ),
        );
        let manager = PoTokenManager::new(paths, true);

        let first = manager.ensure_running().unwrap_err();
        assert!(first.message.contains("exit code 3"), "{}", first.message);
        assert_eq!(fs::read_to_string(&starts).unwrap(), "x");
        assert_eq!(
            manager.status().last_error.as_deref(),
            Some(first.message.as_str())
        );

        // Within the backoff the same answer comes back without another start.
        let again = manager.ensure_running().unwrap_err();
        assert_eq!(again.message, first.message);
        assert_eq!(fs::read_to_string(&starts).unwrap(), "x");

        // Asked for by hand, it is tried again at once.
        manager.start_now().unwrap_err();
        assert_eq!(fs::read_to_string(&starts).unwrap(), "xx");
    }

    #[test]
    fn npm_cmd_is_run_from_a_path_with_a_space_in_it() {
        let dir = tempfile::TempDir::new().unwrap();
        let tools = dir.path().join("Node Tools");
        fs::create_dir_all(&tools).unwrap();
        // Stands in for npm: says what it was asked, and nothing more.
        fs::write(tools.join("npm.cmd"), "@echo fake npm %*\r\n").unwrap();
        let work = dir.path().join("server");
        fs::create_dir_all(&work).unwrap();

        let mut command = npm_cmd_command(&tools.join("npm.cmd"), &work);
        let said = process::capture(
            &mut command,
            Duration::from_secs(20),
            "Running the stand-in npm",
        )
        .unwrap();
        assert_eq!(said.trim(), "fake npm ci --no-audit --no-fund");
    }

    #[test]
    fn an_archive_that_fails_its_checksum_is_discarded() {
        use crate::stand_in::{stand_in, Reply};

        let dir = tempfile::TempDir::new().unwrap();
        let dest = dir.path().join("bgutil.zip");
        let part = dir.path().join("bgutil.download");
        let bytes = b"not the archive".to_vec();
        let matching: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        let service = stand_in(vec![Reply::ok(bytes.clone())]);
        let error = download_verified(
            &format!("{}/archive", service.at),
            &dest,
            &"0".repeat(64),
            &|_, _| {},
        )
        .unwrap_err();
        assert!(error.message.contains("checksum"), "{}", error.message);
        assert!(
            !dest.exists(),
            "an archive that failed its checksum was kept"
        );
        assert!(
            !part.exists(),
            "the part file was left where it could pass for the archive"
        );

        // The same bytes under the hash they do have are installed.
        let service = stand_in(vec![Reply::ok(bytes.clone())]);
        download_verified(
            &format!("{}/archive", service.at),
            &dest,
            &matching,
            &|_, _| {},
        )
        .unwrap();
        assert_eq!(fs::read(&dest).unwrap(), bytes);
        assert!(!part.exists());
    }

    #[test]
    fn a_server_switched_off_in_settings_is_not_started_by_a_job_with_older_settings() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        // So that the server has a port of its own, and is not taken for another test's.
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        // A start would leave a mark.
        let starts = dir.path().join("starts");
        install_fake_server(
            &paths,
            &format!(
                "require('fs').appendFileSync({}, 'x'); process.exit(3);\n",
                serde_json::to_string(&starts.to_string_lossy()).unwrap()
            ),
        );
        let manager = PoTokenManager::new(paths, true);
        // The user switches the built-in server off; a job still holds the settings from before.
        manager.set_wanted(false);
        let error = manager.ensure_running().unwrap_err();
        assert!(error.message.contains("switched off"), "{}", error.message);
        assert!(
            !starts.exists(),
            "the server was started for a job all the same"
        );
        // Asked for by hand (the wizard, on settings not saved yet), it is
        // started all the same.
        manager.start_now().unwrap_err();
        assert!(starts.exists());
    }

    #[test]
    fn an_answer_from_the_port_is_not_believed_before_the_own_server_could_have_failed() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        // So that the server has a port of its own, and is not taken for another test's.
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = |name: &str| AppPaths {
            roaming: dir.path().join(name).join("roaming"),
            local: dir.path().join(name).join("local"),
        };
        let starts = dir.path().join("starts");

        // One server runs, on whatever port it gets.
        install_fake_server(&paths("one"), ANSWERING_SERVER);
        let one = PoTokenManager::new(paths("one"), true);
        let running = one.start_now().unwrap();
        let its_port: u16 = running.rsplit(':').next().unwrap().parse().unwrap();

        // Another is started on that very port: its own program ends as soon
        // as it has loaded, as the real one does on a port already taken,
        // while the first keeps answering there, up for longer than the second
        // can have been. The answer must not be taken for the second's, however
        // long the second takes to fail.
        install_fake_server(
            &paths("two"),
            &format!(
                "require('fs').appendFileSync({}, 'x'); setTimeout(() => process.exit(3), 1500);\n",
                serde_json::to_string(&starts.to_string_lossy()).unwrap()
            ),
        );
        let two = PoTokenManager::new(paths("two"), true);
        two.force_port(its_port);
        let refused = two.start_now().unwrap_err();
        assert!(
            refused.message.contains("exit code 3"),
            "{}",
            refused.message
        );
        assert!(starts.exists(), "the second server's own program never ran");
        assert!(!two.status().managed_running);
        // The first is none the worse.
        assert!(one.status().managed_running);
        assert!(ping_url(&running).reachable);
        one.shutdown();
    }

    #[test]
    fn closing_does_not_wait_for_a_server_that_never_answers() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        // So that the server has a port of its own, and is not taken for another test's.
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        install_fake_server(&paths, "setInterval(() => {}, 1000);\n");
        let manager = Arc::new(PoTokenManager::new(paths, true));

        // A job starts the server, which never answers.
        let starter = Arc::clone(&manager);
        let starting = thread::spawn(move || starter.start_now());
        thread::sleep(Duration::from_millis(700));

        // Ritsu closes meanwhile: it does not sit out the start for a server
        // that was never going to answer.
        let began = Instant::now();
        manager.retire();
        manager.shutdown();
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "closing waited {:?} for a server that was never going to answer",
            began.elapsed()
        );
        let error = starting.join().unwrap().unwrap_err();
        assert!(error.message.contains("closing"), "{}", error.message);
        // And that is not held against the next start.
        manager.revive();
        let state = lock(&manager.state);
        assert!(state.failed.is_none(), "{:?}", state.failed);
    }

    /// A manager whose server answers slowly the first time it is started,
    /// the file that says when it has begun to, and the port it is told.
    fn manager_with_a_slow_first_start() -> (tempfile::TempDir, Arc<PoTokenManager>, PathBuf, u16) {
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        let starts = dir.path().join("starts");
        install_fake_server(&paths, &waking_server(&starts));
        let port = test_port().unwrap();
        let manager = PoTokenManager::new(paths, true);
        manager.force_port(port);
        (dir, Arc::new(manager), starts, port)
    }

    #[test]
    fn a_start_gives_the_server_a_minute_by_default() {
        let dir = tempfile::TempDir::new().unwrap();
        let manager = PoTokenManager::new(
            AppPaths {
                roaming: dir.path().join("roaming"),
                local: dir.path().join("local"),
            },
            true,
        );
        assert_eq!(manager.start_wait(), Duration::from_secs(60));
    }

    #[test]
    fn a_stop_does_not_wait_for_a_server_that_is_still_waking() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        let (_dir, manager, starts, port) = manager_with_a_slow_first_start();

        // Started as Ritsu starts it, the server is still waking…
        let starter = Arc::clone(&manager);
        let starting = thread::spawn(move || starter.ensure_running());
        wait_for_first_start(&starts);
        let woke = Instant::now();

        // …when the user switches it off: that does not sit out the start,
        // to stop at once what it would have brought up.
        manager.set_wanted(false);
        let began = Instant::now();
        manager.shutdown();
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "the stop waited {:?} for a server still waking",
            began.elapsed()
        );
        let error = starting.join().unwrap().unwrap_err();
        assert!(error.message.contains("switched off"), "{}", error.message);

        // The server it was waking is gone, not left to come up unwatched.
        let left = WAKES_AFTER.saturating_sub(woke.elapsed()) + Duration::from_millis(700);
        thread::sleep(left);
        assert!(
            !ping_url(&format!("http://127.0.0.1:{port}")).reachable,
            "the server came up after all"
        );
        assert!(!manager.status().managed_running);
        // And nothing of it is held against the next start.
        assert!(lock(&manager.state).failed.is_none());
    }

    #[test]
    fn an_install_does_not_wait_for_a_server_that_is_still_waking() {
        // Needs the real node.exe; where there is none there is nothing to start.
        if detect_node().is_none() {
            return;
        }
        let (_dir, manager, starts, _port) = manager_with_a_slow_first_start();

        let starter = Arc::clone(&manager);
        let starting = thread::spawn(move || starter.ensure_running());
        wait_for_first_start(&starts);

        // An install begins meanwhile, as the wizard's does: it takes what a
        // start holds, and the start gives that up at its next ask.
        lock(&manager.state).busy = true;
        let began = Instant::now();
        drop(manager.lifecycle_from_a_start());
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "the install waited {:?} for a server still waking",
            began.elapsed()
        );
        lock(&manager.state).busy = false;
        let error = starting.join().unwrap().unwrap_err();
        assert!(
            error.message.contains("being installed"),
            "{}",
            error.message
        );
        assert!(!manager.status().managed_running);
    }

    #[test]
    fn extracts_server_zip_and_blocks_zip_slip() {
        use ::zip::write::SimpleFileOptions;

        let dir = tempfile::TempDir::new().unwrap();
        let good_zip = dir.path().join("good.zip");
        {
            let file = File::create(&good_zip).unwrap();
            let mut writer = ::zip::ZipWriter::new(file);
            writer
                .start_file(
                    format!("bgutil-ytdlp-pot-provider-{BGUTIL_VERSION}/server/package.json"),
                    SimpleFileOptions::default(),
                )
                .unwrap();
            writer.write_all(br#"{"name":"server"}"#).unwrap();
            writer
                .start_file(
                    format!("bgutil-ytdlp-pot-provider-{BGUTIL_VERSION}/README.md"),
                    SimpleFileOptions::default(),
                )
                .unwrap();
            writer.write_all(b"ignored").unwrap();
            writer.finish().unwrap();
        }
        let out = dir.path().join("out");
        extract_server_zip(&good_zip, &out, BGUTIL_VERSION).unwrap();
        assert_eq!(
            fs::read_to_string(out.join("package.json")).unwrap(),
            r#"{"name":"server"}"#
        );
        assert!(!out.join("README.md").exists());

        let evil_zip = dir.path().join("evil.zip");
        {
            let file = File::create(&evil_zip).unwrap();
            let mut writer = ::zip::ZipWriter::new(file);
            writer
                .start_file(
                    format!("bgutil-ytdlp-pot-provider-{BGUTIL_VERSION}/server/../escape.txt"),
                    SimpleFileOptions::default(),
                )
                .unwrap();
            writer.write_all(b"nope").unwrap();
            writer.finish().unwrap();
        }
        assert!(
            extract_server_zip(&evil_zip, &dir.path().join("evil-out"), BGUTIL_VERSION).is_err()
        );
    }

    #[test]
    fn recognizes_youtube_403_errors() {
        assert!(is_youtube_403(
            "The download failed: ERROR: unable to download video data: HTTP Error 403: Forbidden"
        ));
        assert!(is_youtube_403("403: Forbidden"));
        assert!(!is_youtube_403("Sign in to confirm you're not a bot"));
    }

    #[test]
    fn build_server_command_binds_localhost_only() {
        let cmd = build_server_command(
            Path::new("C:/Program Files/nodejs/node.exe"),
            Path::new("C:/bgutil/server"),
            4416,
        );
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                Path::new("C:/bgutil/server")
                    .join("build")
                    .join("main.js")
                    .to_string_lossy()
                    .into_owned(),
                "-p".to_string(),
                "4416".to_string(),
                "-H".to_string(),
                "127.0.0.1".to_string(),
            ]
        );
    }

    #[test]
    #[ignore = "downloads bgutil 2.0.2 from GitHub, runs npm ci + tsc, starts local Node server and queries YouTube"]
    fn live_managed_bgutil_install_start_mint_and_shutdown() {
        let _held = hold_default_port();
        let dir = tempfile::TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        paths.ensure_dirs().unwrap();
        let manager = PoTokenManager::new(paths.clone(), true);

        manager
            .install_server(&|progress| {
                println!("[server] {:?}: {:?}", progress.phase, progress.message);
            })
            .unwrap();
        assert!(manager.plugin_installed());
        assert!(manager.server_installed());

        let base_url = manager.ensure_running().unwrap();
        let status = manager.status();
        assert!(status.managed_running);
        assert_eq!(status.managed_url.as_deref(), Some(base_url.as_str()));

        let ping = ping_url(&base_url);
        println!("ping: {ping:?}");
        assert!(ping.reachable);
        assert_eq!(ping.version.as_deref(), Some(BGUTIL_VERSION));

        let client = http_client(Duration::from_secs(30), true).unwrap();
        let pot_resp = client
            .post(format!("{base_url}/get_pot"))
            .json(&serde_json::json!({ "content_binding": "dQw4w9WgXcQ" }))
            .send()
            .unwrap();
        assert!(
            pot_resp.status().is_success(),
            "status {}",
            pot_resp.status()
        );
        let body: serde_json::Value = pot_resp.json().unwrap();
        let token = body["poToken"].as_str().unwrap_or("");
        println!("minted poToken len={}", token.len());
        assert!(!token.is_empty(), "expected non-empty poToken: {body}");

        let ytdlp_exe = PathBuf::from(env::var_os("LOCALAPPDATA").unwrap())
            .join("Ritsu")
            .join("engine")
            .join("yt-dlp.exe");
        if ytdlp_exe.is_file() {
            let mut cmd = process::base_command(&ytdlp_exe);
            cmd.args([
                "--no-warnings",
                "--no-playlist",
                "--simulate",
                "--print",
                "%(id)s",
            ])
            .arg("--js-runtimes")
            .arg(format!(
                "node:{}",
                crate::youtube_auth::detect_node().unwrap().path
            ))
            .arg("--plugin-dirs")
            .arg(paths.plugins_dir())
            .arg("--extractor-args")
            .arg(format!("youtubepot-bgutilhttp:base_url={base_url}"))
            .arg("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
            let out =
                process::capture(&mut cmd, Duration::from_secs(45), "yt-dlp live test").unwrap();
            println!("yt-dlp returned id: {}", out.trim());
            assert_eq!(out.trim(), "dQw4w9WgXcQ");
        }

        manager.shutdown();
        assert!(!manager.status().managed_running);
    }
}
