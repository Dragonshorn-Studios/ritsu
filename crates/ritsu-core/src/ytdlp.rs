//! Running yt-dlp.
//!
//! yt-dlp does two jobs here: describing a track (probe) and fetching its
//! audio as MP3 (download), from YouTube and from SoundCloud. Everything
//! after that, tagging and filing, is done in Rust so that the tags and the
//! folder layout always agree.

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use url::Url;

use crate::config::{AudioQuality, CookieMode, YouTubeCookies};
use crate::error::{Error, Result};
use crate::metadata;
use crate::model::{OriginalArtistCandidate, PlaylistInfo, ProbeResult};
use crate::pacer;
use crate::pot;
use crate::process;
use crate::util::{
    classify_url, is_soundcloud_artwork, is_soundcloud_link, is_youtube_link, playlist_in_link,
    site_of, Site, UrlKind,
};
use crate::youtube_auth::{format_cookies_from_browser, JsRuntimeInfo};

/// Marks the progress lines asked for with `--progress-template`, so they
/// cannot be confused with yt-dlp's ordinary output.
const PROGRESS_MARK: &str = "RITSU ";
const PROGRESS_TEMPLATE: &str =
    "download:RITSU %(progress._percent_str)s|%(progress.speed)s|%(progress.eta)s";

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid regex"));

/// Per-command options passed to `yt-dlp` for YouTube links only. SoundCloud
/// commands never receive cookies, PO token settings, or YouTube slow-mode
/// sleep flags.
#[derive(Debug, Clone, Default)]
pub struct YouTubeOptions {
    pub cookies: YouTubeCookies,
    pub slow_mode: bool,
    pub js_runtime: Option<JsRuntimeInfo>,
    pub plugins_dir: Option<PathBuf>,
    pub po_token_url: Option<String>,
}

/// The tools a download needs, plus optional YouTube access settings.
#[derive(Debug, Clone)]
pub struct YtDlp {
    pub exe: PathBuf,
    /// The folder holding `ffmpeg.exe` and its DLLs, handed to yt-dlp with
    /// `--ffmpeg-location` so the process PATH does not matter.
    pub ffmpeg_dir: PathBuf,
    /// Optional YouTube cookies, JS runtime, PO Token server, and slow-mode flags.
    pub youtube: YouTubeOptions,
}

/// The first yt-dlp that takes `--js-runtimes`: the release that made a
/// JavaScript runtime a requirement. One older refuses the option.
const JS_RUNTIMES_SINCE: (u32, u32, u32) = (2025, 11, 12);

/// Whether a yt-dlp at `version`, as `--version` prints it, takes
/// `--js-runtimes`. One whose version is not known does not get the option.
pub fn takes_js_runtimes(version: &str) -> bool {
    let mut numbers = version.trim().split('.').map(|part| {
        part.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
    });
    let parsed = (
        numbers.next().and_then(|n| n.parse().ok()),
        numbers.next().and_then(|n| n.parse().ok()),
        numbers.next().and_then(|n| n.parse().ok()),
    );
    match parsed {
        (Some(a), Some(b), Some(c)) => (a, b, c) >= JS_RUNTIMES_SINCE,
        _ => false,
    }
}

impl YtDlp {
    pub fn new(exe: PathBuf, ffmpeg_dir: PathBuf) -> Self {
        Self {
            exe,
            ffmpeg_dir,
            youtube: YouTubeOptions::default(),
        }
    }

    pub fn with_youtube_options(mut self, youtube: YouTubeOptions) -> Self {
        self.youtube = youtube;
        self
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    #[default]
    Downloading,
    /// yt-dlp finished downloading and ffmpeg is encoding the MP3.
    Converting,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct DownloadProgress {
    /// 0..1, or `None` when yt-dlp cannot tell yet.
    pub fraction: Option<f64>,
    pub speed_bps: Option<u64>,
    pub eta_sec: Option<u64>,
    pub stage: Stage,
}

/// A flag the worker sets to make a running download (or slow-mode wait)
/// stop immediately.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<(Mutex<bool>, Condvar)>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        let (lock, cvar) = &*self.0;
        *lock.lock().expect("cancel lock") = true;
        cvar.notify_all();
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0 .0.lock().expect("cancel lock")
    }

    /// Waits up to `timeout` or until cancelled. Returns `true` if cancelled.
    pub fn wait_timeout(&self, timeout: Duration) -> bool {
        let (lock, cvar) = &*self.0;
        let guard = lock.lock().expect("cancel lock");
        if *guard {
            return true;
        }
        let (guard, _) = cvar
            .wait_timeout_while(guard, timeout, |cancelled| !*cancelled)
            .expect("cancel lock");
        *guard
    }
}

#[derive(Debug)]
pub struct DownloadOutput {
    pub file: PathBuf,
    /// A thumbnail yt-dlp already converted to JPEG.
    pub cover: Option<PathBuf>,
}

fn percent(s: &str) -> Option<f64> {
    s.trim()
        .trim_end_matches('%')
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| (v / 100.0).clamp(0.0, 1.0))
}

fn number(s: &str) -> Option<f64> {
    s.trim()
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() && *n >= 0.0)
}

/// Reads one stdout line as progress, if it is one.
pub fn parse_progress(line: &str) -> Option<DownloadProgress> {
    let line = ANSI.replace_all(line, "");
    let line = line.trim_end_matches('\r');
    if let Some(rest) = line.strip_prefix(PROGRESS_MARK) {
        let mut parts = rest.split('|');
        return Some(DownloadProgress {
            fraction: parts.next().and_then(percent),
            speed_bps: parts.next().and_then(number).map(|n| n as u64),
            eta_sec: parts.next().and_then(number).map(|n| n.round() as u64),
            stage: Stage::Downloading,
        });
    }
    // The encoding step is quiet, so its single start line is the signal.
    if [
        "[ExtractAudio]",
        "[VideoConvertor]",
        "[Merger]",
        "[EmbedThumbnail]",
    ]
    .iter()
    .any(|marker| line.starts_with(marker))
    {
        return Some(DownloadProgress {
            stage: Stage::Converting,
            ..DownloadProgress::default()
        });
    }
    None
}

/// What yt-dlp reports of a download while it goes on, read from its
/// standard output line by line; what is no report of progress is passed
/// over. A line is read as bytes and turned into text one at a time, so that
/// one written in another code page does not end the reading.
fn reports(stdout: impl Read) -> impl Iterator<Item = DownloadProgress> {
    let mut reader = BufReader::new(stdout);
    std::iter::from_fn(move || loop {
        let mut bytes = Vec::new();
        match reader.read_until(b'\n', &mut bytes) {
            Ok(0) => return None,
            Ok(_) => {}
            // The reading's being cut short is worth knowing.
            Err(error) => {
                log::warn!("yt-dlp's progress could not be read whole: {error}");
                return None;
            }
        }
        if let Some(progress) = parse_progress(&process::text_of(bytes)) {
            return Some(progress);
        }
    })
}

/// Finds what yt-dlp left behind in its private folder.
fn pick_output(dir: &Path) -> Result<DownloadOutput> {
    let mut file = None;
    let mut cover = None;
    for entry in fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        match ext.as_str() {
            "mp3" => file = Some(path),
            "jpg" | "jpeg" => cover = Some(path),
            "png" if cover.is_none() => cover = Some(path),
            _ => {}
        }
    }
    // Keep the names yt-dlp used for sorting when several files exist.
    match file {
        Some(file) => Ok(DownloadOutput { file, cover }),
        None => Err(Error::probe_failed(
            "The download finished without producing an MP3.".to_string(),
        )),
    }
}

impl YtDlp {
    /// A ready-to-run yt-dlp with its standard options (no site-specific
    /// YouTube options — use [`command_for`] for probes and downloads). It is
    /// asked to write UTF-8, whatever the machine's code page: writing in
    /// that, it drops every character the page has no byte for, and says
    /// nothing of it.
    pub fn command(&self) -> std::process::Command {
        let mut command = process::base_command(&self.exe);
        command
            .args(["--no-warnings", "--encoding", "utf-8", "--ffmpeg-location"])
            .arg(&self.ffmpeg_dir);
        command
    }

    /// A ready-to-run yt-dlp configured for `url`: adds YouTube cookies, JS
    /// runtime, PO Token plugin/server, and slow-mode sleep flags only for
    /// YouTube (and non-SoundCloud) links.
    pub fn command_for(&self, url: &str) -> std::process::Command {
        let mut command = self.command();
        if leads_to_soundcloud(url) {
            return command;
        }
        let opts = &self.youtube;
        if let Some(rt) = opts.js_runtime.as_ref().filter(|rt| rt.supported) {
            command
                .arg("--js-runtimes")
                .arg(format!("{}:{}", rt.kind.yt_dlp_name(), rt.path));
        }
        match opts.cookies.mode {
            CookieMode::Off => {}
            CookieMode::Browser => {
                if let Some(browser) = opts.cookies.browser {
                    let spec = format_cookies_from_browser(
                        browser,
                        opts.cookies.profile.as_deref(),
                        opts.cookies.container.as_deref(),
                    );
                    command.arg("--cookies-from-browser").arg(spec);
                }
            }
            CookieMode::File => {
                if let Some(path) = opts
                    .cookies
                    .file_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    command.arg("--cookies").arg(path);
                }
            }
        }
        if let Some(base_url) = opts
            .po_token_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(plugins_dir) = opts.plugins_dir.as_ref() {
                command.arg("--plugin-dirs").arg(plugins_dir);
            }
            command
                .arg("--extractor-args")
                .arg(format!("youtubepot-bgutilhttp:base_url={base_url}"));
        }
        if opts.slow_mode {
            command.args(pacer::YTDLP_SLEEP_ARGS);
        }
        command
    }

    /// The release tag, such as `2026.11.23`.
    pub fn version(&self) -> Result<String> {
        let out = process::capture(
            self.command().arg("--version"),
            Duration::from_secs(60),
            "Reading the yt-dlp version",
        )?;
        Ok(out.trim().to_string())
    }

    /// Lightweight extraction test (`--simulate --no-playlist`) for verifying
    /// that cookies, PO token server, and YouTube access succeed for `url`.
    pub fn simulate_youtube(&self, url: &str) -> Result<String> {
        let mut command = self.command_for(url);
        command.args(["--no-playlist", "--simulate", "--print", "%(id)s"]);
        command.arg(url);
        let out = process::capture(
            &mut command,
            Duration::from_secs(45),
            "Testing YouTube access",
        )
        .map_err(|error| refused(url, error))?;
        Ok(out.trim().to_string())
    }

    /// Full metadata for a single track: a video, or a track on SoundCloud.
    pub fn probe(&self, url: &str) -> Result<Value> {
        self.read(self.description(url, false), url)
    }

    /// The same, with any playlist left shallow. For a link that may lead to
    /// a playlist, as a SoundCloud short link may, and as one queued from the
    /// browser's menu may: one is not read track by track before it is known
    /// to be one.
    pub fn probe_shallow(&self, url: &str) -> Result<Value> {
        self.read(self.description(url, true), url)
    }

    /// What asks yt-dlp to describe a link: the link itself goes last.
    fn description(&self, url: &str, shallow: bool) -> std::process::Command {
        let mut command = self.command_for(url);
        command.args(["--no-playlist", "--dump-single-json"]);
        if shallow {
            command.arg("--flat-playlist");
        }
        command.arg(url);
        command
    }

    /// What asks yt-dlp to list a SoundCloud set, each track looked up, up
    /// to `limit` of them.
    fn set_description(&self, url: &str, limit: usize) -> std::process::Command {
        let mut command = self.command_for(url);
        command.args(["--playlist-end", &limit.to_string(), "--dump-single-json"]);
        command.arg(url);
        command
    }

    /// Runs a description to the end and reads its one answer. A SoundCloud
    /// track that offers nothing but a preview is refused here, wherever the
    /// answer was going: a 30-second preview is never taken for the track.
    fn read(&self, command: std::process::Command, url: &str) -> Result<Value> {
        let what = if leads_to_soundcloud(url) {
            "Looking up the track failed"
        } else {
            "Looking up the video failed"
        };
        let mut command = command;
        let out = process::capture(&mut command, Duration::from_secs(180), what)
            .map_err(|error| refused(url, error))?;
        let info: Value = serde_json::from_str(out.trim()).map_err(|_| {
            Error::probe_failed("yt-dlp returned metadata in a shape Ritsu did not expect.")
        })?;
        metadata::check_soundcloud_track(&info)?;
        Ok(info)
    }

    /// The entries of a playlist, without per-video detail (fast). What
    /// kept yt-dlp from listing it is said in Ritsu's words, as it is of a
    /// track.
    pub fn list_playlist(&self, url: &str, limit: usize) -> Result<Value> {
        let limit = limit.to_string();
        playlist_listed(
            url,
            process::capture(
                self.command_for(url)
                    .args([
                        "--flat-playlist",
                        "--playlist-end",
                        &limit,
                        "--dump-single-json",
                    ])
                    .arg(url),
                Duration::from_secs(180),
                "Reading the playlist failed",
            ),
        )
    }

    /// The tracks of a SoundCloud set, each looked up, so that a review has
    /// their names, artists, lengths and genres. A shallow listing says
    /// nothing of them but their addresses, so each is read whole: three
    /// requests of SoundCloud, and about half a second. It is read only for a
    /// set someone asked about, never for one a link merely names beside a
    /// track. yt-dlp keeps the place of a track it could not read, as nothing
    /// at all, and exits badly on it; the rest of the set is still worth
    /// having, so the answer is read all the same, by [`set_review`], with what
    /// yt-dlp said of each track it could not read.
    fn list_set(&self, url: &str, limit: usize) -> Result<process::Unfinished> {
        set_listed(
            url,
            process::capture_even_if_failed(
                &mut self.set_description(url, limit),
                Duration::from_secs(180),
                "Reading the set failed",
            ),
        )
    }

    /// Videos YouTube finds for a song, as candidates for whom it was
    /// originally by. A few times as many results as there are candidates
    /// are asked for, so that the ones naming the same artist can be
    /// counted together.
    pub fn search(&self, title: &str, candidates: usize) -> Result<Vec<OriginalArtistCandidate>> {
        let results = candidates * 3;
        let query = format!("ytsearch{results}:\"{}\" original", title.replace('"', ""));
        let info = self.list_playlist(&query, results)?;
        Ok(metadata::original_artist_candidates(&info, candidates))
    }

    /// What a link is: a track, a playlist, or, for a link that names both, a
    /// track with the playlist it is in, so that either can be downloaded.
    /// On YouTube both are read at once, a playlist there costing one request
    /// of the site; a SoundCloud set beside a track is only named, and read
    /// when asked for.
    pub fn lookup(&self, url: &str, max_entries: usize) -> Result<ProbeResult> {
        let parsed =
            Url::parse(url).map_err(|_| Error::invalid_url("That is not a valid link."))?;
        if site_of(&parsed) == Some(Site::SoundCloud) {
            return self.soundcloud(&parsed, url, max_entries);
        }
        if classify_url(&parsed) == UrlKind::Playlist {
            let info = self.list_playlist(url, max_entries)?;
            return Ok(ProbeResult::Playlist {
                info: metadata::playlist_from_info(&info, url, max_entries),
            });
        }
        let Some(playlist_url) = playlist_in_link(&parsed) else {
            return self.video(url, max_entries);
        };
        self.beside(url, playlist_url, max_entries)
    }

    /// Reads a link that names a track and a playlist, with the playlist
    /// beside it; a playlist that cannot be read costs only itself.
    fn beside(&self, url: &str, playlist_url: String, max_entries: usize) -> Result<ProbeResult> {
        thread::scope(|scope| {
            let listing = scope.spawn(|| self.list_playlist(&playlist_url, max_entries));
            let mut video = self.video(url, max_entries)?;
            // A playlist that cannot be read, a private one for instance,
            // costs only itself: the video is still offered.
            let playlist = match listing.join() {
                Ok(Ok(value)) => Some(metadata::playlist_from_info(
                    &value,
                    &playlist_url,
                    max_entries,
                )),
                Ok(Err(error)) => {
                    log::debug!("the playlist beside the video could not be read: {error}");
                    None
                }
                Err(panicked) => {
                    // A panic's message is a string of either kind, or anything at all.
                    let said = panicked
                        .downcast_ref::<&str>()
                        .map(|said| (*said).to_string())
                        .or_else(|| panicked.downcast_ref::<String>().cloned());
                    log::error!(
                        "reading the playlist beside the video panicked: {}",
                        said.as_deref().unwrap_or("without a message")
                    );
                    None
                }
            };
            if let ProbeResult::Track { playlist: slot, .. } = &mut video {
                *slot = playlist.map(Box::new);
            }
            Ok(video)
        })
    }

    /// Reads a SoundCloud link. A set is an album, an EP or a playlist, read
    /// track by track; a short link is followed first. Anything else of
    /// SoundCloud's, a profile or one of its lists, is refused in so many
    /// words rather than read as a playlist of a user's tracks. A track
    /// opened from a set names the set beside it, as a YouTube video names
    /// its playlist; the set is not read with the track, which would cost
    /// three requests of SoundCloud for each of the set's tracks, but when
    /// it is asked for.
    fn soundcloud(&self, parsed: &Url, url: &str, max_entries: usize) -> Result<ProbeResult> {
        let short = parsed
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("on.soundcloud.com"));
        match if short {
            UrlKind::Track
        } else {
            classify_url(parsed)
        } {
            UrlKind::Playlist => return self.set(url, max_entries),
            UrlKind::Other => return Err(Error::invalid_url(NOT_A_TRACK_NOR_A_SET)),
            // A short link says nothing of what it leads to until followed.
            UrlKind::Track => {}
        }
        let info = if short {
            self.probe_shallow(url)?
        } else {
            self.probe(url)?
        };
        if short {
            // By the address SoundCloud keeps for what the link leads to.
            match lead_of(&info) {
                Lead::Set => return self.set(&metadata::address_of(&info, url), max_entries),
                Lead::OtherPage => return Err(Error::invalid_url(NOT_A_TRACK_NOR_A_SET)),
                Lead::Track => {}
            }
        }
        let mut track = metadata::track_probe(&info, url);
        if let ProbeResult::Track { set_beside, .. } = &mut track {
            *set_beside = playlist_in_link(parsed);
        }
        Ok(track)
    }

    /// A set at the address SoundCloud keeps for it, its tracks read one by
    /// one for a review.
    fn set(&self, url: &str, max_entries: usize) -> Result<ProbeResult> {
        let unfinished = self.list_set(url, max_entries.min(metadata::SET_TRACKS_READ))?;
        Ok(ProbeResult::Playlist {
            info: set_review(&unfinished, url, max_entries)?,
        })
    }

    /// One track: a video, or a SoundCloud track. Other sites answer with a
    /// playlist even for a link to a single video; that is passed on as the
    /// playlist it is.
    fn video(&self, url: &str, max_entries: usize) -> Result<ProbeResult> {
        let info = self.probe(url)?;
        Ok(if info.get("entries").is_some_and(Value::is_array) {
            ProbeResult::Playlist {
                info: metadata::playlist_from_info(&info, url, max_entries),
            }
        } else {
            metadata::track_probe(&info, url)
        })
    }

    /// What asks yt-dlp for one track: the best audio the site gives, in the
    /// format [`format_for`] names, converted to MP3 at `quality`, with its
    /// picture written beside it for the cover. Both go into `into_dir`, and
    /// the link itself goes last.
    fn download_command(
        &self,
        url: &str,
        into_dir: &Path,
        quality: AudioQuality,
    ) -> std::process::Command {
        let temp_path = format!("temp:{}", into_dir.display());
        let output = format!("{}/%(id)s.%(ext)s", into_dir.display());
        let mut command = self.command_for(url);
        command
            .args([
                "--no-playlist",
                "--newline",
                "-f",
                format_for(url),
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                quality.yt_dlp_value(),
                "--write-thumbnail",
                "--convert-thumbnails",
                "jpg",
                "--progress-template",
                PROGRESS_TEMPLATE,
                "--socket-timeout",
                "30",
                "--retries",
                "3",
                "--fragment-retries",
                "3",
                "--paths",
            ])
            .arg(&temp_path)
            .arg("-o")
            .arg(&output)
            .arg(url);
        command
    }

    /// Downloads the best audio of one track, converts it to MP3 and writes
    /// both into `into_dir`. Progress is reported through `on_progress`.
    /// When a PO Token server is configured and YouTube returns HTTP 403,
    /// invalidates the cached integrity token once and retries.
    pub fn download(
        &self,
        url: &str,
        into_dir: &Path,
        quality: AudioQuality,
        cancel: &CancelToken,
        on_progress: &mut dyn FnMut(DownloadProgress),
    ) -> Result<DownloadOutput> {
        run_with_403_retry(
            url,
            into_dir,
            self.youtube.po_token_url.as_deref(),
            cancel,
            |dir| self.download_once(url, dir, quality, cancel, on_progress),
        )
    }

    /// Runs one `yt-dlp` download of `url` into `into_dir`, telling
    /// `on_progress` how it goes.
    fn download_once(
        &self,
        url: &str,
        into_dir: &Path,
        quality: AudioQuality,
        cancel: &CancelToken,
        on_progress: &mut dyn FnMut(DownloadProgress),
    ) -> Result<DownloadOutput> {
        fs::create_dir_all(into_dir)?;
        let mut child = self
            .download_command(url, into_dir, quality)
            .spawn()
            .map_err(|e| Error::unavailable(format!("Could not start yt-dlp ({e}).")))?;

        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = process::read_all(child.stderr.take().expect("stderr is piped"));

        // ffmpeg prints nothing while encoding, so cancelling is watched
        // from a separate thread rather than from the output loop.
        let watchdog = {
            let cancel = cancel.clone();
            thread::spawn(move || -> Option<i32> {
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => return status.code(),
                        Ok(None) if cancel.is_cancelled() => break,
                        Ok(None) => thread::sleep(Duration::from_millis(150)),
                        Err(_) => break,
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
                None
            })
        };

        let mut last_report = Instant::now() - Duration::from_secs(1);
        for progress in reports(stdout) {
            let is_stage_change = progress.stage == Stage::Converting;
            if is_stage_change || last_report.elapsed() >= Duration::from_millis(250) {
                last_report = Instant::now();
                on_progress(progress);
            }
        }

        let code = watchdog.join().unwrap_or(None);
        let stderr = process::text_of(stderr.join().unwrap_or_default());
        if cancel.is_cancelled() {
            return Err(Error::cancelled());
        }
        if code != Some(0) {
            // The selector never takes a preview, so a SoundCloud track that
            // offers nothing else comes out as "no format available".
            return Err(refused(
                url,
                Error::probe_failed(format!(
                    "The download failed: {}",
                    process::failure_detail(code, &stderr)
                )),
            ));
        }
        pick_output(into_dir)
    }
}

/// Where a SoundCloud short link leads, once followed.
#[derive(Debug, PartialEq, Eq)]
enum Lead {
    Track,
    Set,
    /// A page of SoundCloud's that is neither, a profile or one of a user's
    /// lists, which yt-dlp reads as a playlist of a user's tracks.
    OtherPage,
}

/// What yt-dlp's answer for a short link leads to, by the address SoundCloud
/// answered with: the short link itself says nothing. A page that is neither
/// a track nor a set comes back as a list, and is refused as it is by its
/// address.
fn lead_of(info: &Value) -> Lead {
    let kind = info
        .get("webpage_url")
        .and_then(Value::as_str)
        .and_then(|page| Url::parse(page).ok())
        .map(|page| classify_url(&page));
    let is_list = info.get("entries").is_some_and(Value::is_array);
    match (kind, is_list) {
        (Some(UrlKind::Playlist), _) => Lead::Set,
        (Some(UrlKind::Track), false) => Lead::Track,
        _ => Lead::OtherPage,
    }
}

/// Said of a set SoundCloud lists no tracks for.
const EMPTY_SET: &str =
    "SoundCloud lists no tracks in this set: it may be empty, or its tracks taken down.";

/// yt-dlp's listing of a set, which it may have ended badly: it keeps the
/// place of a track it could not read as nothing at all, and exits with an
/// error, while the rest of the set is still worth having. What it said of
/// the tracks it could not read is written to the log whole, whatever is
/// made of it in the review: a log travels with a bug report, and it is the
/// only evidence of why tracks are missing.
fn read_set(unfinished: &process::Unfinished) -> Result<Value> {
    for line in unsaid_of_the_set(unfinished) {
        log::warn!("yt-dlp could not read a track of the set: {line}");
    }
    let shape = || Error::probe_failed("yt-dlp returned the set in a shape Ritsu did not expect.");
    let info: Value = serde_json::from_str(unfinished.stdout.trim()).map_err(|_| shape())?;
    let Some(list) = info.get("entries").and_then(Value::as_array) else {
        return Err(shape());
    };
    if list.is_empty() {
        return Err(Error::probe_failed(EMPTY_SET));
    }
    Ok(info)
}

/// What yt-dlp said of the tracks of a set it could not read: each line it
/// wrote in error, and, when it wrote none and failed all the same, the last
/// line of whatever else it wrote, which is where a program that crashed
/// says why.
fn unsaid_of_the_set(unfinished: &process::Unfinished) -> Vec<String> {
    if unfinished.errors.is_empty() {
        unfinished.failure.iter().cloned().collect()
    } else {
        unfinished.errors.clone()
    }
}

/// What the review holds of a set, read from yt-dlp's listing and from what
/// it said of the tracks it could not read: each of those is listed with
/// that said of it or, when none of the set can be had, the set is refused
/// as a whole, with the reason.
fn set_review(
    unfinished: &process::Unfinished,
    url: &str,
    max_entries: usize,
) -> Result<PlaylistInfo> {
    let listed = read_set(unfinished)?;
    let unsaid = metadata::Unsaid::of(&unsaid_of_the_set(unfinished));
    metadata::set_from_info(&listed, url, max_entries, &unsaid)
}

/// What yt-dlp said when it could not read a set at all, in Ritsu's words
/// where yt-dlp's would mislead: the words are the set's, where a track's
/// say "this track". What yt-dlp said itself is kept in the log.
fn refused_of_a_set(url: &str, error: Error) -> Error {
    match metadata::set_refusal(&error.message) {
        Some(said) => {
            log::info!("{}", kept_of(url, &error.message));
            Error::probe_failed(said)
        }
        None => error,
    }
}

/// yt-dlp's listing of a playlist, once read: what kept yt-dlp from listing
/// it is said in Ritsu's words, as it is of a track.
fn playlist_listed(url: &str, out: Result<String>) -> Result<Value> {
    let out = out.map_err(|error| refused(url, error))?;
    serde_json::from_str(out.trim()).map_err(|_| {
        Error::probe_failed("yt-dlp returned the playlist in a shape Ritsu did not expect.")
    })
}

/// yt-dlp's reading of a set, once the tool has ended: what kept it from
/// reading the set at all is said in Ritsu's words for a set.
fn set_listed(url: &str, unfinished: Result<process::Unfinished>) -> Result<process::Unfinished> {
    unfinished.map_err(|error| refused_of_a_set(url, error))
}

/// The format a SoundCloud track is downloaded in. SoundCloud's own MP3
/// first, from whichever of its protocols, which needs no encoding where it
/// is offered, as it is not to a listener who is not signed in; then the best
/// of the rest, which is AAC that ffmpeg encodes to MP3. A format whose id
/// ends in `_preview` is 30 seconds of a track that needs Go+, and is never
/// taken.
const SOUNDCLOUD_FORMAT: &str = "bestaudio[format_id^=http_mp3][format_id!$=_preview]/bestaudio[format_id^=hls_mp3][format_id!$=_preview]/bestaudio[format_id!$=_preview]/best[format_id!$=_preview]";

/// What yt-dlp is asked to download of a link, by the site it leads to.
fn format_for(url: &str) -> &'static str {
    if leads_to_soundcloud(url) {
        SOUNDCLOUD_FORMAT
    } else {
        "bestaudio/best"
    }
}

/// What is said of a SoundCloud page that is neither a track nor a set.
const NOT_A_TRACK_NOR_A_SET: &str =
    "That is a SoundCloud page, not a track or a set. Open one track, or one set, which is where SoundCloud keeps its albums.";

/// Whether a link leads to SoundCloud, as far as its address says.
fn leads_to_soundcloud(url: &str) -> bool {
    is_soundcloud_link(url)
}

/// The picture yt-dlp wrote for a download, to go into the file; `None` when
/// it is none of the track's. SoundCloud's is the track's artwork or nothing:
/// for a track without any, yt-dlp writes the uploader's avatar in its place,
/// so there the picture is taken only when the track is known to have
/// artwork, from the same lookup that named the picture.
pub fn picture(
    written: Option<&Path>,
    thumbnail: Option<&str>,
    url: &str,
) -> Result<Option<Vec<u8>>> {
    let Some(path) = written else {
        return Ok(None);
    };
    if leads_to_soundcloud(url) && !thumbnail.is_some_and(is_soundcloud_artwork) {
        log::debug!("yt-dlp wrote a picture for a SoundCloud track without artwork; it is left out of the file");
        return Ok(None);
    }
    Ok(Some(fs::read(path)?))
}

/// What the log keeps of a refusal in yt-dlp's own words. The link is said
/// as a file says where a track came from, without the way in to a private
/// track: a log travels with a bug report, and the way in is the
/// downloader's to give.
fn kept_of(url: &str, message: &str) -> String {
    format!(
        "yt-dlp said of {}: {}",
        crate::util::address_shared(url),
        message
    )
}

/// What yt-dlp said when it could not do as asked, in Ritsu's words where
/// yt-dlp's would mislead. On SoundCloud, yt-dlp blames the place for a
/// track that needs Go+, says "Forbidden" for asking too often and "not
/// available" for a track of which only a preview is offered; on YouTube it
/// asks for cookies to pass a check for bots, where Ritsu can only say that
/// it does not sign in. What yt-dlp said itself is kept in the log.
fn refused(url: &str, error: Error) -> Error {
    let detail = &error.message;
    let said = if leads_to_soundcloud(url) {
        soundcloud_refusal(detail)
    } else if is_youtube_link(url) {
        youtube_refusal(detail)
    } else {
        None
    };
    match said {
        Some(said) => {
            log::info!("{}", kept_of(url, &error.message));
            Error::probe_failed(said.to_string())
        }
        None => error,
    }
}

/// Said when YouTube asks for a sign-in to show that the one asking is not
/// a bot. Points the user directly at Ritsu's YouTube setup options.
const YOUTUBE_ASKS_TO_SIGN_IN: &str = "YouTube asked to confirm this network is not a bot. Open Settings → YouTube (or the YouTube setup wizard) to enable slow mode, browser cookies, or a PO Token generator, then try again.";

/// Ritsu's words for what yt-dlp reports of a link to YouTube. Its message
/// carries YouTube's own reason, "Sign in to confirm you're not a bot", with
/// an apostrophe of either kind, and then yt-dlp's advice to pass cookies.
/// YouTube's age check begins the same way, "Sign in to confirm your age":
/// the bot check is told apart by "not a bot", wherever in the message it
/// stands.
fn youtube_refusal(detail: &str) -> Option<&'static str> {
    detail
        .contains("not a bot")
        .then_some(YOUTUBE_ASKS_TO_SIGN_IN)
}

/// Ritsu's words for what yt-dlp reports of a track on SoundCloud: the first
/// refusal that it names.
fn soundcloud_refusal(detail: &str) -> Option<&'static str> {
    metadata::refusal_of(detail).map(metadata::Refusal::of_track)
}

/// Runs a download `attempt` in the staging folder. When it ends on a 403
/// worth another try ([`pot::retry_after_403`]), the server is asked to
/// re-roll its integrity token, the folder is emptied of what the first try
/// left, and `attempt` is run once more. A job cancelled while the server
/// was asked ends there.
fn run_with_403_retry<T>(
    url: &str,
    into_dir: &Path,
    po_token_url: Option<&str>,
    cancel: &CancelToken,
    mut attempt: impl FnMut(&Path) -> Result<T>,
) -> Result<T> {
    match attempt(into_dir) {
        Ok(output) => Ok(output),
        Err(error)
            if pot::retry_after_403(
                leads_to_soundcloud(url),
                &error.message,
                cancel.is_cancelled(),
                po_token_url.is_some(),
            ) =>
        {
            log::info!(
                "YouTube returned 403 with a PO Token; invalidating token and retrying once"
            );
            pot::invalidate_integrity_token(po_token_url.unwrap_or_default());
            if cancel.is_cancelled() {
                return Err(Error::cancelled());
            }
            let _ = fs::remove_dir_all(into_dir);
            fs::create_dir_all(into_dir)?;
            attempt(into_dir)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::os::windows::process::CommandExt as _;

    use crate::metadata::{ASKED_TOO_OFTEN, NEEDS_GO_PLUS, NOTHING_THERE, PLAYER_CHANGED};

    use super::*;

    #[test]
    fn parses_progress_lines() {
        let p = parse_progress("RITSU  42.5%|1811939|12").unwrap();
        assert_eq!(p.fraction, Some(0.425));
        assert_eq!(p.speed_bps, Some(1_811_939));
        assert_eq!(p.eta_sec, Some(12));
        assert_eq!(p.stage, Stage::Downloading);

        let p = parse_progress("RITSU N/A|NA|NA\r").unwrap();
        assert_eq!(p.fraction, None);
        assert_eq!(p.speed_bps, None);
        assert_eq!(p.eta_sec, None);

        // As a download hands its lines on, with the end of the line still on.
        let p = parse_progress("RITSU  42.5%|1811939|12\n").unwrap();
        assert_eq!(p.fraction, Some(0.425));
        assert_eq!(p.speed_bps, Some(1_811_939));
        assert_eq!(
            parse_progress("[ExtractAudio] Destination: x\n").map(|p| p.stage),
            Some(Stage::Converting)
        );
    }

    #[test]
    fn recognises_the_encoding_step_and_ignores_other_output() {
        let p = parse_progress("[ExtractAudio] Destination: C:\\x\\abc.mp3").unwrap();
        assert_eq!(p.stage, Stage::Converting);
        assert_eq!(parse_progress("[download]  42.5% of 3.50MiB"), None);
        assert_eq!(parse_progress("[info] abc: Downloading 1 format(s)"), None);
        assert_eq!(parse_progress(""), None);
    }

    #[test]
    fn percent_is_clamped() {
        assert_eq!(percent(" 100.0%"), Some(1.0));
        assert_eq!(percent("N/A"), None);
        assert_eq!(number("NA"), None);
        assert_eq!(number(" 1.5e3 "), Some(1500.0));
    }

    #[test]
    fn pick_output_finds_the_mp3_and_prefers_jpeg_covers() {
        let dir = tempfile::TempDir::new().unwrap();
        assert!(pick_output(dir.path()).is_err());
        for name in ["abc.webm", "abc.mp3", "abc.png", "abc.jpg", "abc.part"] {
            fs::write(dir.path().join(name), b"x").unwrap();
        }
        let output = pick_output(dir.path()).unwrap();
        assert_eq!(output.file, dir.path().join("abc.mp3"));
        assert_eq!(output.cover, Some(dir.path().join("abc.jpg")));
    }

    #[test]
    fn cancel_token_round_trips() {
        let token = CancelToken::new();
        assert!(!token.is_cancelled());
        let clone = token.clone();
        clone.cancel();
        assert!(token.is_cancelled());
    }

    #[test]
    fn the_format_follows_the_site() {
        assert_eq!(
            format_for("https://www.youtube.com/watch?v=abc"),
            "bestaudio/best"
        );
        assert_eq!(
            format_for("https://on.soundcloud.com/qdzBWHKcafdYwHWW7"),
            SOUNDCLOUD_FORMAT
        );
    }

    /// A yt-dlp that is never run: only for what it would be asked.
    fn described() -> YtDlp {
        YtDlp::new(
            PathBuf::from("C:/engine/yt-dlp.exe"),
            PathBuf::from("C:/engine/ffmpeg"),
        )
    }

    #[test]
    fn youtube_options_apply_only_to_youtube_never_soundcloud() {
        let ytdlp = described().with_youtube_options(YouTubeOptions {
            cookies: YouTubeCookies {
                mode: CookieMode::Browser,
                browser: Some(crate::config::CookieBrowser::Firefox),
                profile: Some("abc.default-release".into()),
                container: None,
                file_path: None,
            },
            slow_mode: true,
            js_runtime: Some(JsRuntimeInfo {
                kind: crate::youtube_auth::JsRuntimeKind::Node,
                path: "C:\\Program Files\\nodejs\\node.exe".into(),
                version: "v24.14.1".into(),
                supported: true,
                problem: None,
            }),
            plugins_dir: Some(PathBuf::from("C:/engine/plugins")),
            po_token_url: Some("http://127.0.0.1:4416".into()),
        });

        let yt_args = words(&ytdlp.command_for("https://www.youtube.com/watch?v=abc"));
        assert!(
            yt_args
                .windows(2)
                .any(|p| p[0] == "--js-runtimes"
                    && p[1] == "node:C:\\Program Files\\nodejs\\node.exe")
        );
        assert!(yt_args
            .windows(2)
            .any(|p| p[0] == "--cookies-from-browser" && p[1] == "firefox:abc.default-release"));
        assert!(yt_args
            .windows(2)
            .any(|p| p[0] == "--plugin-dirs" && p[1] == "C:/engine/plugins"));
        assert!(yt_args.windows(2).any(|p| p[0] == "--extractor-args"
            && p[1] == "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"));
        assert!(yt_args
            .windows(2)
            .any(|p| p[0] == "--sleep-requests" && p[1] == "1.5"));

        let sc_args = words(&ytdlp.command_for("https://soundcloud.com/forss/flickermood"));
        for forbidden in [
            "--js-runtimes",
            "--cookies-from-browser",
            "--cookies",
            "--plugin-dirs",
            "--extractor-args",
            "--sleep-requests",
            "--sleep-interval",
        ] {
            assert!(
                !sc_args.contains(&forbidden.to_string()),
                "SoundCloud command must not contain {forbidden}: {sc_args:?}"
            );
        }
    }

    #[test]
    fn a_cookies_file_and_a_server_reached_without_the_plugin_are_said_on_the_command() {
        let from_file = described().with_youtube_options(YouTubeOptions {
            cookies: YouTubeCookies {
                mode: CookieMode::File,
                browser: None,
                profile: None,
                container: None,
                file_path: Some("  C:/Users/me/cookies.txt ".into()),
            },
            ..YouTubeOptions::default()
        });
        let args = words(&from_file.command_for("https://www.youtube.com/watch?v=abc"));
        assert!(
            args.windows(2)
                .any(|p| p[0] == "--cookies" && p[1] == "C:/Users/me/cookies.txt"),
            "{args:?}"
        );
        assert!(!args.contains(&"--cookies-from-browser".to_string()));

        // No plugin folder of our own: the server is named all the same.
        let server = described().with_youtube_options(YouTubeOptions {
            po_token_url: Some("http://127.0.0.1:4416".into()),
            ..YouTubeOptions::default()
        });
        let args = words(&server.command_for("https://www.youtube.com/watch?v=abc"));
        assert!(
            args.windows(2).any(|p| p[0] == "--extractor-args"
                && p[1] == "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"),
            "{args:?}"
        );
        assert!(!args.contains(&"--plugin-dirs".to_string()));
    }

    #[test]
    fn a_403_from_youtube_with_a_server_in_use_is_run_once_more_after_the_server_was_asked() {
        use crate::stand_in::{stand_in, Reply};

        let youtube = "https://www.youtube.com/watch?v=abc";
        let forbidden = "ERROR: unable to download video data: HTTP Error 403: Forbidden";
        let server = stand_in(vec![Reply::status(200)]);
        let dir = tempfile::TempDir::new().unwrap();
        let staging = dir.path().join("staging");
        let mut runs = 0;

        // The first run fails on a 403, leaving half a file behind.
        let outcome = run_with_403_retry(
            youtube,
            &staging,
            Some(&server.at),
            &CancelToken::new(),
            |dir| {
                runs += 1;
                let half = dir.join("video.part");
                if runs == 2 {
                    // Before this run: the server was asked, and the folder emptied.
                    assert_eq!(server.asked(), vec!["POST /invalidate_it HTTP/1.1"]);
                    assert!(
                        !half.exists(),
                        "what the first run left was still there for the second"
                    );
                }
                fs::create_dir_all(dir).unwrap();
                fs::write(&half, b"half").unwrap();
                if runs == 1 {
                    Err(Error::internal(forbidden))
                } else {
                    Ok(runs)
                }
            },
        );
        assert_eq!(outcome.unwrap(), 2);
        assert_eq!(runs, 2);

        // Once more only: a second 403 is the answer given.
        let again = run_with_403_retry::<()>(
            youtube,
            &staging,
            Some(&server.at),
            &CancelToken::new(),
            |_| {
                runs += 1;
                Err(Error::internal(forbidden))
            },
        );
        assert!(again.is_err());
        assert_eq!(runs, 4);
        assert_eq!(server.asked().len(), 1, "{:?}", server.asked());

        // Not run again for SoundCloud, for a job that was cancelled, or with
        // no server to ask.
        let cancelled = CancelToken::new();
        cancelled.cancel();
        for (url, token, given) in [
            (
                "https://soundcloud.com/forss/flickermood",
                CancelToken::new(),
                Some(server.at.as_str()),
            ),
            (youtube, cancelled, Some(server.at.as_str())),
            (youtube, CancelToken::new(), None),
        ] {
            runs = 0;
            let outcome = run_with_403_retry::<()>(url, &staging, given, &token, |_| {
                runs += 1;
                Err(Error::internal(forbidden))
            });
            assert!(outcome.is_err());
            assert_eq!(runs, 1, "{url}");
        }
        assert_eq!(server.asked().len(), 1, "{:?}", server.asked());

        // A cancel that comes while the server is asked ends the job there.
        let slow = stand_in(vec![
            Reply::status(200).held_for(Duration::from_millis(1500))
        ]);
        let token = CancelToken::new();
        let later = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            later.cancel();
        });
        runs = 0;
        let outcome = run_with_403_retry::<()>(youtube, &staging, Some(&slow.at), &token, |_| {
            runs += 1;
            Err(Error::internal(forbidden))
        });
        assert_eq!(
            outcome.unwrap_err().code,
            crate::error::ErrorCode::Cancelled
        );
        assert_eq!(runs, 1);
    }

    #[test]
    fn only_a_yt_dlp_new_enough_is_offered_a_js_runtime() {
        assert!(!takes_js_runtimes("2025.11.05"));
        assert!(takes_js_runtimes("2025.11.12"));
        assert!(takes_js_runtimes("2026.11.23"));
        // A nightly build names its release first.
        assert!(takes_js_runtimes("2026.11.24.101010-gabcdef0"));
        // Not a version at all: the option is kept back.
        assert!(!takes_js_runtimes("garbage"));
        assert!(!takes_js_runtimes(""));
    }

    #[test]
    fn cancel_token_wakes_wait_timeout_immediately() {
        let token = CancelToken::new();
        let clone = token.clone();
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            clone.cancel();
        });
        let start = Instant::now();
        let cancelled = token.wait_timeout(Duration::from_secs(10));
        handle.join().unwrap();
        assert!(cancelled);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "cancel should wake slow-mode sleep immediately"
        );
    }

    /// That a command asks yt-dlp for UTF-8, in which it keeps every
    /// character; in the machine's code page it drops the ones the page has
    /// no byte for.
    fn assert_utf8(args: &[String]) {
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--encoding" && pair[1] == "utf-8"),
            "{args:?}"
        );
    }

    /// What a command asks, word by word.
    fn words(command: &std::process::Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn every_description_ends_with_the_link_it_describes() {
        // Given no link, yt-dlp prints its usage and exits with 2, which says
        // nothing of what went wrong.
        let link = "https://on.soundcloud.com/qdzBWHKcafdYwHWW7";
        for shallow in [false, true] {
            let args = words(&described().description(link, shallow));
            assert_eq!(args.last().map(String::as_str), Some(link));
            assert!(args.contains(&"--no-playlist".to_string()));
            assert!(args.contains(&"--dump-single-json".to_string()));
            assert_eq!(args.contains(&"--flat-playlist".to_string()), shallow);
            // In UTF-8, whatever the machine's code page.
            assert_utf8(&args);
        }
        // A set is listed with its tracks read, not flat, up to as many of
        // its tracks as the requests that take are worth: three per track of
        // the six hundred or so SoundCloud takes in ten minutes.
        let args = words(&described().set_description(link, 500.min(metadata::SET_TRACKS_READ)));
        assert_eq!(metadata::SET_TRACKS_READ, 50);
        assert_eq!(args.last().map(String::as_str), Some(link));
        assert!(args.contains(&"--dump-single-json".to_string()));
        assert!(!args.contains(&"--flat-playlist".to_string()));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--playlist-end" && pair[1] == "50"));
    }

    #[test]
    fn a_download_asks_for_the_site_s_own_format_and_the_track_s_picture() {
        let dir = Path::new("C:/Users/example/Music");
        let soundcloud = "https://soundcloud.com/forss/flickermood";
        let youtube = "https://www.youtube.com/watch?v=abc123DEF-_-";
        for (link, format) in [(soundcloud, SOUNDCLOUD_FORMAT), (youtube, "bestaudio/best")] {
            let args = words(&described().download_command(link, dir, AudioQuality::K320));
            let at = args.iter().position(|arg| arg == "-f").unwrap();
            // The one format a preview can never be: each alternative refuses it.
            assert_eq!(args[at + 1], format, "{link}");
            // Converted to MP3 at the quality asked for, and its picture
            // written beside it for the cover.
            assert!(args
                .windows(2)
                .any(|pair| pair[0] == "--audio-format" && pair[1] == "mp3"));
            assert!(args
                .windows(2)
                .any(|pair| pair[0] == "--audio-quality" && pair[1] == "320K"));
            assert!(args.contains(&"--write-thumbnail".to_string()));
            assert!(args.contains(&"--no-playlist".to_string()));
            assert_utf8(&args);
            // The link itself goes last.
            assert_eq!(args.last().map(String::as_str), Some(link));
        }
    }

    #[test]
    fn no_alternative_of_the_soundcloud_format_takes_a_preview() {
        // Each way the selector can go refuses what ends in "_preview", so a
        // track that offers nothing else has no format to give, rather than
        // 30 seconds of itself.
        let alternatives: Vec<&str> = SOUNDCLOUD_FORMAT.split('/').collect();
        assert_eq!(alternatives.len(), 4);
        for alternative in &alternatives {
            assert!(
                alternative.contains("[format_id!$=_preview]"),
                "{alternative}"
            );
        }
        // SoundCloud's own MP3 comes first, from either of its protocols; the
        // ids carry the preset after them, as "http_mp3_1_0".
        assert!(alternatives[0].contains("[format_id^=http_mp3]"));
        assert!(alternatives[1].contains("[format_id^=hls_mp3]"));
    }

    #[test]
    fn soundcloud_s_refusals_are_said_in_ritsu_s_words() {
        // What yt-dlp said on 2026-12-23, in each case.
        let cases = [
            (
                "Looking up the track failed: Unable to download JSON metadata: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)",
                ASKED_TOO_OFTEN,
            ),
            (
                "Reading the set failed: Unable to download JSON metadata: HTTP Error 429: Too Many Requests (caused by <HTTPError 429: Too Many Requests>)",
                ASKED_TOO_OFTEN,
            ),
            (
                "Looking up the track failed: This video is not available from your location due to geo restriction You might want to use a VPN or a proxy server (with --proxy) to workaround.",
                NEEDS_GO_PLUS,
            ),
            ("Looking up the track failed: This video is DRM protected", NEEDS_GO_PLUS),
            (
                "Looking up the track failed: Unable to download JSON metadata: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)",
                NOTHING_THERE,
            ),
            (
                "The download failed: [soundcloud] 2168707959: Requested format is not available. Use --list-formats for a list of available formats",
                metadata::PREVIEW_TRACK,
            ),
            ("Looking up the track failed: Unable to extract client id", PLAYER_CHANGED),
        ];
        for (yt_dlp_says, ritsu_says) in cases {
            assert_eq!(
                soundcloud_refusal(yt_dlp_says),
                Some(ritsu_says),
                "{yt_dlp_says}"
            );
        }
        // Anything else is left as yt-dlp said it.
        assert_eq!(soundcloud_refusal("Video unavailable"), None);
        assert_eq!(soundcloud_refusal(""), None);
        // Of several in one line, the first that it names is said.
        assert_eq!(
            soundcloud_refusal(
                "The download failed: Requested format is not available: HTTP Error 403"
            ),
            Some(metadata::PREVIEW_TRACK)
        );
        assert_eq!(
            soundcloud_refusal(
                "Looking up the track failed: HTTP Error 403: This video is DRM protected"
            ),
            Some(NEEDS_GO_PLUS)
        );
    }

    #[test]
    fn what_the_log_keeps_of_a_refusal_leaves_the_way_in_out() {
        // Asked by the secret link of a private track that needs Go+: the
        // link is said without it, and what yt-dlp said is kept as it said it.
        assert_eq!(
            kept_of(
                "https://soundcloud.com/forss/flickermood/s-VnXgH",
                "Looking up the track failed: This video is DRM protected"
            ),
            "yt-dlp said of https://soundcloud.com/forss/flickermood: Looking up the track failed: This video is DRM protected"
        );
        // A public track's link, and one of YouTube's, are said as they are.
        assert_eq!(
            kept_of("https://soundcloud.com/forss/city-ports", "Forbidden"),
            "yt-dlp said of https://soundcloud.com/forss/city-ports: Forbidden"
        );
        assert_eq!(
            kept_of("https://youtu.be/abc", "Forbidden"),
            "yt-dlp said of https://youtu.be/abc: Forbidden"
        );
    }

    #[test]
    fn a_refusal_is_reworded_by_the_site_it_came_from() {
        let gone = || {
            Error::probe_failed(
                "Looking up the video failed: Unable to download JSON metadata: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)".to_string(),
            )
        };
        assert!(refused("https://youtu.be/abc", gone())
            .message
            .starts_with("Looking up the video failed"));
        assert_eq!(
            refused("https://soundcloud.com/forss/gone", gone()).message,
            NOTHING_THERE
        );
        // What Ritsu has no words for is passed on as it was said.
        let other =
            || Error::probe_failed("Looking up the track failed: Something new".to_string());
        assert_eq!(
            refused("https://soundcloud.com/forss/x", other()).message,
            "Looking up the track failed: Something new"
        );

        // What yt-dlp said on 2026-12-26 of a video: once as it came, read
        // from the machine's code page, apostrophe and all, and once with a
        // plain one, which the check takes no notice of.
        for apostrophe in ["you’re", "you're"] {
            let asked = Error::probe_failed(format!(
                "Looking up the video failed: [youtube] 3Hv8mOIuhWg: Sign in to confirm {apostrophe} not a bot. This helps protect our community. Use --cookies-from-browser or --cookies for the authentication."
            ));
            assert_eq!(
                refused("https://youtu.be/3Hv8mOIuhWg", asked).message,
                YOUTUBE_ASKS_TO_SIGN_IN
            );
        }
        // At a download too, which says the same.
        let asked_of_a_download = || {
            Error::probe_failed(
                "The download failed: [youtube] 3Hv8mOIuhWg: Sign in to confirm you’re not a bot."
                    .to_string(),
            )
        };
        assert_eq!(
            refused(
                "https://www.youtube.com/watch?v=3Hv8mOIuhWg",
                asked_of_a_download()
            )
            .message,
            YOUTUBE_ASKS_TO_SIGN_IN
        );
        // Signing in for something else, YouTube's age check, is not it; and
        // the same words said of a track on SoundCloud are left as they are.
        let age = || {
            Error::probe_failed(
                "Looking up the video failed: Sign in to confirm your age. This video may be inappropriate for some users.".to_string(),
            )
        };
        assert!(refused("https://youtu.be/abc", age())
            .message
            .starts_with("Looking up the video failed"));
        assert_eq!(
            refused("https://soundcloud.com/forss/x", asked_of_a_download()).message,
            asked_of_a_download().message
        );
        // Nor is a link to any other site.
        assert_eq!(
            refused("https://example.com/x", asked_of_a_download()).message,
            asked_of_a_download().message
        );
    }

    #[test]
    fn a_soundcloud_picture_is_the_artwork_or_nothing() {
        let dir = tempfile::TempDir::new().unwrap();
        let written = dir.path().join("293.jpg");
        fs::write(&written, b"jpeg").unwrap();
        let on = "https://soundcloud.com/forss/flickermood";
        let artwork = Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg");
        // Known to have artwork: the picture yt-dlp wrote is the cover.
        assert_eq!(
            picture(Some(&written), artwork, on).unwrap(),
            Some(b"jpeg".to_vec())
        );
        // An avatar, or nothing known: no cover, though yt-dlp wrote one, as
        // it writes the uploader's avatar for a track without artwork.
        let avatar = Some("https://i1.sndcdn.com/avatars-000067273316-smsiqx-original.jpg");
        for not_artwork in [avatar, None] {
            assert_eq!(picture(Some(&written), not_artwork, on).unwrap(), None);
        }
        // Anywhere else the picture is taken as written, known or not.
        assert_eq!(
            picture(Some(&written), None, "https://youtu.be/abc").unwrap(),
            Some(b"jpeg".to_vec())
        );
        // Nothing written is nothing.
        assert_eq!(picture(None, artwork, on).unwrap(), None);
    }

    #[test]
    fn a_short_link_is_read_as_whatever_it_leads_to() {
        let answered = |page: &str, listed: bool| {
            let mut info = serde_json::json!({ "webpage_url": page });
            if listed {
                info["entries"] = serde_json::json!([]);
            }
            lead_of(&info)
        };
        // A track; and a set, which comes back as a list at the address of one.
        assert_eq!(
            answered("https://soundcloud.com/forss/flickermood", false),
            Lead::Track
        );
        assert_eq!(
            answered("https://m.soundcloud.com/forss/sets/soulhack/", true),
            Lead::Set
        );
        // A profile or one of a user's lists comes back as a list too, at
        // another address: no set.
        for page in [
            "https://soundcloud.com/forss",
            "https://soundcloud.com/forss/tracks",
            "https://soundcloud.com/forss/likes",
        ] {
            assert_eq!(answered(page, true), Lead::OtherPage, "{page}");
        }
        // A track's address with a list behind it, an address nowhere
        // SoundCloud keeps a page, and no address said at all: none of them.
        assert_eq!(
            answered("https://soundcloud.com/forss/flickermood", true),
            Lead::OtherPage
        );
        assert_eq!(
            answered("https://example.com/forss", false),
            Lead::OtherPage
        );
        assert_eq!(lead_of(&serde_json::json!({})), Lead::OtherPage);
    }

    #[test]
    fn a_set_is_read_from_what_yt_dlp_said_whatever_way_it_ended() {
        let set = r#"{"title": "Soulhack", "entries": [{"id": "293"}, null]}"#;
        let unfinished = |stdout: &str, failure: Option<&str>| process::Unfinished {
            stdout: stdout.to_string(),
            failure: failure.map(str::to_string),
            errors: vec![],
        };
        // Ended well, and ended badly on one of its tracks: either way the
        // listing is had, with the place of the track kept.
        for failure in [
            None,
            Some("exit code 1: ERROR: [Soundcloud] 293: HTTP Error 403"),
        ] {
            let info = read_set(&unfinished(set, failure)).unwrap();
            assert_eq!(info["title"], "Soulhack");
            assert_eq!(info["entries"].as_array().unwrap().len(), 2);
        }
        // Nothing said, or said in a shape Ritsu did not expect, is an error.
        for not_a_listing in [
            "",
            "not json",
            r#"{"title": "Soulhack"}"#,
            r#"{"entries": "none"}"#,
        ] {
            assert!(
                read_set(&unfinished(not_a_listing, None)).is_err(),
                "{not_a_listing}"
            );
        }
        // A set with no tracks in it says so, rather than failing on nothing.
        let error = read_set(&unfinished(r#"{"entries": []}"#, None)).unwrap_err();
        assert_eq!(error.message, EMPTY_SET);
    }

    #[test]
    fn a_set_s_review_says_what_yt_dlp_said_of_the_tracks_it_could_not_read() {
        let url = "https://soundcloud.com/lorientestard/sets/clair-obscur-expedition-33-nos";
        // What yt-dlp wrote on 2026-12-26, once for each of its 22 tracks.
        let drm = "[soundcloud] 2125882413: This video is DRM protected";
        let answered = |entries: &str, errors: &[&str]| process::Unfinished {
            stdout: format!(
                r#"{{"title": "Clair Obscur: Expedition 33 (Original Soundtrack)", "entries": {entries}}}"#
            ),
            failure: errors.last().map(|said| said.to_string()),
            errors: errors.iter().map(|said| said.to_string()).collect(),
        };
        // The whole soundtrack behind Go+: refused as a set, with that said.
        let error = set_review(&answered("[null, null]", &[drm, drm]), url, 500).unwrap_err();
        assert_eq!(error.message, metadata::GO_PLUS_SET);

        // One track of it behind Go+, the rest to be had: listed with that
        // said of it, and left out of the download.
        let listed = answered(
            r#"[{"id": "293", "webpage_url": "https://soundcloud.com/forss/flickermood", "title": "Flickermood"}, null]"#,
            &[drm],
        );
        let set = set_review(&listed, url, 500).unwrap();
        assert_eq!(set.entries.len(), 2);
        assert!(set.entries[0].is_available());
        assert!(!set.entries[1].is_available());
        assert_eq!(
            set.entries[1].unavailable_reason.as_deref(),
            Some(metadata::NEEDS_GO_PLUS)
        );

        // A tool that failed with no line in error: the last line of what it
        // wrote is the reason, and is passed on as it said it.
        let crashed = process::Unfinished {
            stdout: r#"{"title": "Clair Obscur: Expedition 33 (Original Soundtrack)", "entries": [null, null]}"#
                .to_string(),
            failure: Some("SomeError: why".to_string()),
            errors: vec![],
        };
        let error = set_review(&crashed, url, 500).unwrap_err();
        assert!(
            error.message.ends_with("yt-dlp said: SomeError: why"),
            "{}",
            error.message
        );
        // Two reasons among the lines: both are said of the set.
        let mut lines = vec![drm.to_string()];
        lines.push("[soundcloud] 293: HTTP Error 403: Forbidden".to_string());
        let both = process::Unfinished {
            stdout: crashed.stdout.clone(),
            failure: Some(lines.last().cloned().expect("a line")),
            errors: lines,
        };
        let error = set_review(&both, url, 500).unwrap_err();
        assert!(
            error.message.starts_with(metadata::GO_PLUS_SET)
                && error.message.contains(metadata::ASKED_TOO_OFTEN_SET),
            "{}",
            error.message
        );
    }

    #[test]
    fn a_set_that_cannot_be_read_at_all_is_refused_in_words_of_its_own() {
        let url = "https://soundcloud.com/forss/sets/soulhack";
        let said = |detail: &str| {
            refused_of_a_set(
                url,
                Error::probe_failed(format!("Reading the set failed: {detail}")),
            )
            .message
        };
        assert_eq!(
            said("Unable to download JSON metadata: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)"),
            metadata::ASKED_TOO_OFTEN_SET
        );
        // Of a set's own address, not of its tracks' addresses.
        assert_eq!(
            said("Unable to download JSON metadata: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)"),
            metadata::NOTHING_THERE_ADDRESS
        );
        assert_eq!(
            said("Unable to extract client id"),
            metadata::PLAYER_CHANGED_SET
        );
        assert_eq!(said("This video is DRM protected"), metadata::GO_PLUS_SET);
        // What Ritsu has no words for is passed on as it was said.
        assert!(said("Something new").starts_with("Reading the set failed: Something new"));
    }

    #[test]
    fn a_line_in_another_code_page_does_not_end_the_reading_of_a_download_s_progress() {
        // A line yt-dlp wrote in the machine's code page, with 0x92 in it as
        // the apostrophe of its message comes there, then what it reports of
        // a download, the last line with no end of line after it: the first
        // is passed over, and the rest is read. Read as UTF-8, the first
        // would end the reading, as a line that cannot be decoded is an error.
        let written = b"you\x92re not a bot\r\nRITSU  10.0%|100|5\r\n[ExtractAudio] Destination: x\r\nRITSU  20.0%|100|5";
        let said: Vec<DownloadProgress> = reports(Cursor::new(written.to_vec())).collect();
        assert_eq!(said.len(), 3);
        assert_eq!(said[0].fraction, Some(0.1));
        assert_eq!(said[1].stage, Stage::Converting);
        assert_eq!(said[2].fraction, Some(0.2));
        // A line that is no report of progress reports nothing.
        assert_eq!(
            reports(Cursor::new(b"[download] 100%\n".to_vec())).count(),
            0
        );
    }

    #[test]
    fn a_listing_yt_dlp_could_not_make_is_refused_in_the_words_of_its_site() {
        // A playlist on YouTube that its bot check kept yt-dlp from listing:
        // said as a video's is.
        let playlist = "https://www.youtube.com/playlist?list=PLI0_h8FqQIs3pcDzzO8AOdVLN-FqCA4sO";
        let refused_playlist = playlist_listed(
            playlist,
            Err(Error::probe_failed(
                "Reading the playlist failed: Sign in to confirm you\u{2019}re not a bot"
                    .to_string(),
            )),
        )
        .unwrap_err();
        assert_eq!(refused_playlist.message, YOUTUBE_ASKS_TO_SIGN_IN);
        // A listing read is given as yt-dlp wrote it, in the shape Ritsu
        // expects and no other.
        assert!(playlist_listed(playlist, Ok("{\"entries\": []}".to_string())).is_ok());
        assert!(playlist_listed(playlist, Ok("not a listing".to_string())).is_err());

        // A set on SoundCloud that yt-dlp could not read at all: said in a
        // set's words, where a track's would speak of "the track".
        let set = "https://soundcloud.com/forss/sets/soulhack";
        let refused_set = set_listed(
            set,
            Err(Error::probe_failed(
                "Reading the set failed: HTTP Error 404: Not Found".to_string(),
            )),
        )
        .unwrap_err();
        assert_eq!(refused_set.message, metadata::NOTHING_THERE_ADDRESS);
        // A reading yt-dlp ended, well or badly, is given as it ended.
        let unfinished = process::Unfinished {
            stdout: "{}".to_string(),
            failure: None,
            errors: vec![],
        };
        assert!(set_listed(set, Ok(unfinished)).is_ok());
    }

    #[test]
    fn a_set_s_listing_is_read_with_the_lines_yt_dlp_wrote_beside_it() {
        // What yt-dlp wrote on 2026-12-26 of the soundtrack's set on
        // SoundCloud, each of its tracks kept behind Go+: its listing on the
        // standard output, with the place of each track it could not read
        // kept as nothing at all, and on its error stream one line in error
        // for each track. `type` gives a file's bytes as they are, and `cmd`
        // is started as the test of that in `process` starts it.
        let dir = tempfile::TempDir::new().unwrap();
        let listing = r#"{"title": "Clair Obscur: Expedition 33 (Original Soundtrack)", "entries": [null, null]}"#;
        fs::write(dir.path().join("listed.json"), listing).unwrap();
        let in_error = "ERROR: [soundcloud] 2127804126: This video is DRM protected\nERROR: [soundcloud] 2125882413: This video is DRM protected\n";
        fs::write(dir.path().join("said.txt"), in_error).unwrap();
        let tool = |asked: &str| {
            let mut command = process::base_command(Path::new(r"C:\Windows\System32\cmd.exe"));
            command.current_dir(dir.path());
            command.raw_arg(asked);
            command
        };
        let read = || {
            process::capture_even_if_failed(
                &mut tool("/d /c type listed.json & type said.txt 1>&2 & exit 1"),
                Duration::from_secs(30),
                "Reading the set failed",
            )
            .unwrap()
        };
        let url = "https://soundcloud.com/lorientestard/sets/clair-obscur-expedition-33-nos";

        let unfinished = read();
        assert_eq!(
            unfinished.errors,
            [
                "[soundcloud] 2127804126: This video is DRM protected",
                "[soundcloud] 2125882413: This video is DRM protected",
            ]
        );
        assert_eq!(
            unfinished.failure.as_deref(),
            Some("[soundcloud] 2125882413: This video is DRM protected")
        );
        assert_eq!(
            set_review(&unfinished, url, 500).unwrap_err().message,
            metadata::GO_PLUS_SET
        );

        // A line in error after them that names no reason Ritsu has words
        // for is said too, as yt-dlp said it.
        fs::write(
            dir.path().join("said.txt"),
            format!("{in_error}ERROR: [soundcloud] 293: Something new\n"),
        )
        .unwrap();
        let message = set_review(&read(), url, 500).unwrap_err().message;
        assert!(
            message.starts_with(metadata::GO_PLUS_SET)
                && message.ends_with("yt-dlp also said: [soundcloud] 293: Something new"),
            "{message}"
        );
    }
}
