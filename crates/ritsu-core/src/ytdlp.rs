//! Running yt-dlp.
//!
//! yt-dlp does two jobs here: describing a track (probe) and fetching its
//! audio as MP3 (download), from YouTube and from SoundCloud. Everything
//! after that, tagging and filing, is done in Rust so that the tags and the
//! folder layout always agree.

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock};
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use url::Url;

use crate::config::AudioQuality;
use crate::error::{Error, Result};
use crate::metadata;
use crate::model::{OriginalArtistCandidate, ProbeResult};
use crate::process;
use crate::util::{
    classify_url, is_soundcloud_artwork, is_soundcloud_link, playlist_in_link, site_of, Site,
    UrlKind,
};

/// Marks the progress lines asked for with `--progress-template`, so they
/// cannot be confused with yt-dlp's ordinary output.
const PROGRESS_MARK: &str = "RITSU ";
const PROGRESS_TEMPLATE: &str =
    "download:RITSU %(progress._percent_str)s|%(progress.speed)s|%(progress.eta)s";

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid regex"));

/// The two tools a download needs.
#[derive(Debug, Clone)]
pub struct YtDlp {
    pub exe: PathBuf,
    /// The folder holding `ffmpeg.exe` and its DLLs, handed to yt-dlp with
    /// `--ffmpeg-location` so the process PATH does not matter.
    pub ffmpeg_dir: PathBuf,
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

/// A flag the worker sets to make a running download kill its child process.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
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
    /// A ready-to-run yt-dlp with its standard options.
    pub fn command(&self) -> std::process::Command {
        let mut command = process::base_command(&self.exe);
        command
            .args(["--no-warnings", "--ffmpeg-location"])
            .arg(&self.ffmpeg_dir);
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
        let mut command = self.command();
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
        let mut command = self.command();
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

    /// The entries of a playlist, without per-video detail (fast).
    pub fn list_playlist(&self, url: &str, limit: usize) -> Result<Value> {
        let limit = limit.to_string();
        let out = process::capture(
            self.command()
                .args([
                    "--flat-playlist",
                    "--playlist-end",
                    &limit,
                    "--dump-single-json",
                ])
                .arg(url),
            Duration::from_secs(180),
            "Reading the playlist failed",
        )?;
        serde_json::from_str(out.trim()).map_err(|_| {
            Error::probe_failed("yt-dlp returned the playlist in a shape Ritsu did not expect.")
        })
    }

    /// The tracks of a SoundCloud set, each looked up, so that a review has
    /// their names, artists, lengths and genres. A shallow listing says
    /// nothing of them but their addresses, so each is read whole: three
    /// requests of SoundCloud, and about half a second. It is read only for a
    /// set someone asked about, never for one a link merely names beside a
    /// track. yt-dlp keeps the place of a track it could not read, as nothing
    /// at all, and exits badly on it; the rest of the set is still worth
    /// having, so the answer is read all the same, by [`read_set`].
    fn list_set(&self, url: &str, limit: usize) -> Result<Value> {
        let unfinished = process::capture_even_if_failed(
            &mut self.set_description(url, limit),
            Duration::from_secs(180),
            "Reading the set failed",
        )
        .map_err(|error| refused(url, error))?;
        read_set(&unfinished)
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
        let listed = self.list_set(url, max_entries.min(metadata::SET_TRACKS_READ))?;
        Ok(ProbeResult::Playlist {
            info: metadata::set_from_info(&listed, url, max_entries)?,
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
        let mut command = self.command();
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
    pub fn download(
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
        let stderr = child.stderr.take().expect("stderr is piped");
        let stderr_thread = thread::spawn(move || {
            let mut text = String::new();
            let _ = BufReader::new(stderr).read_to_string(&mut text);
            text
        });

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
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Some(progress) = parse_progress(&line) else {
                continue;
            };
            let is_stage_change = progress.stage == Stage::Converting;
            if is_stage_change || last_report.elapsed() >= Duration::from_millis(250) {
                last_report = Instant::now();
                on_progress(progress);
            }
        }

        let code = watchdog.join().unwrap_or(None);
        let stderr = stderr_thread.join().unwrap_or_default();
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
/// error, while the rest of the set is still worth having. What went wrong
/// is written to the log, so that it can be known why tracks are missing;
/// the tracks themselves say, in the review, that they cannot be had.
fn read_set(unfinished: &process::Unfinished) -> Result<Value> {
    let shape = || Error::probe_failed("yt-dlp returned the set in a shape Ritsu did not expect.");
    let info: Value = serde_json::from_str(unfinished.stdout.trim()).map_err(|_| shape())?;
    let Some(list) = info.get("entries").and_then(Value::as_array) else {
        return Err(shape());
    };
    if list.is_empty() {
        return Err(Error::probe_failed(EMPTY_SET));
    }
    let unreadable = list.iter().filter(|entry| !entry.is_object()).count();
    if let Some(failure) = &unfinished.failure {
        log::warn!("yt-dlp could not read {unreadable} of the set's tracks: {failure}");
    }
    Ok(info)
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
/// yt-dlp's would mislead: on SoundCloud it blames the place for a track
/// that needs Go+, says "Forbidden" for asking too often, and "not
/// available" for a track of which only a preview is offered. What yt-dlp
/// said itself is kept in the log.
fn refused(url: &str, error: Error) -> Error {
    if !leads_to_soundcloud(url) {
        return error;
    }
    match soundcloud_refusal(&error.message) {
        Some(said) => {
            log::info!("{}", kept_of(url, &error.message));
            Error::probe_failed(said.to_string())
        }
        None => error,
    }
}

/// Said when SoundCloud answers 403 or 429, which it does once a machine has
/// asked too much of it; yt-dlp only says "Forbidden".
const ASKED_TOO_OFTEN: &str = "SoundCloud has been asked too often from this machine: it takes about six hundred requests in ten minutes. Give it a few minutes, then try again.";
/// Said when yt-dlp reports a geo restriction or DRM, which is how SoundCloud
/// keeps a track that needs Go+ from anyone without it.
const NEEDS_GO_PLUS: &str = "SoundCloud does not let this track be heard whole from here: it may need SoundCloud Go+, or be kept from this country.";
const NOTHING_THERE: &str =
    "SoundCloud has nothing at this address: the track may have been removed, or it is private and needs its secret link.";
const PLAYER_CHANGED: &str =
    "This yt-dlp can no longer read SoundCloud, which changed its player. Update yt-dlp in Settings, then try again.";

/// Ritsu's words for what yt-dlp reports of SoundCloud: the first of these
/// that it says.
fn soundcloud_refusal(detail: &str) -> Option<&'static str> {
    [
        ("Requested format is not available", metadata::PREVIEW_TRACK),
        ("Unable to extract client id", PLAYER_CHANGED),
        ("DRM protected", NEEDS_GO_PLUS),
        ("HTTP Error 403", ASKED_TOO_OFTEN),
        ("HTTP Error 429", ASKED_TOO_OFTEN),
        ("geo restriction", NEEDS_GO_PLUS),
        ("HTTP Error 404", NOTHING_THERE),
    ]
    .into_iter()
    .find_map(|(yt_dlp_says, ritsu_says)| detail.contains(yt_dlp_says).then_some(ritsu_says))
}

#[cfg(test)]
mod tests {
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
        YtDlp {
            exe: PathBuf::from("C:/engine/yt-dlp.exe"),
            ffmpeg_dir: PathBuf::from("C:/engine/ffmpeg"),
        }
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
    fn only_a_soundcloud_link_s_refusal_is_reworded() {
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
}
