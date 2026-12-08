//! Running yt-dlp.
//!
//! yt-dlp does two jobs here: describing a video (probe) and fetching its
//! audio as MP3 (download). Everything after that, tagging and filing, is
//! done in Rust so that the tags and the folder layout always agree.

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
use crate::util::{classify_url, playlist_in_link, UrlKind};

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

    /// Full metadata for a single video.
    pub fn probe(&self, url: &str) -> Result<Value> {
        let out = process::capture(
            self.command()
                .args(["--no-playlist", "--dump-single-json"])
                .arg(url),
            Duration::from_secs(180),
            "Looking up the video failed",
        )?;
        serde_json::from_str(out.trim()).map_err(|_| {
            Error::probe_failed("yt-dlp returned metadata in a shape Ritsu did not expect.")
        })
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

    /// What a link is: a video, a playlist, or, for a link that names both, a
    /// video with the playlist it is in, so that either can be downloaded.
    /// Both take a run of yt-dlp each, which go side by side.
    pub fn lookup(&self, url: &str, max_entries: usize) -> Result<ProbeResult> {
        let parsed =
            Url::parse(url).map_err(|_| Error::invalid_url("That is not a valid link."))?;
        if classify_url(&parsed) == UrlKind::Playlist {
            let info = self.list_playlist(url, max_entries)?;
            return Ok(ProbeResult::Playlist {
                info: metadata::playlist_from_info(&info, url, max_entries),
            });
        }
        let Some(playlist_url) = playlist_in_link(&parsed) else {
            return self.video(url, max_entries);
        };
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
                Err(_) => None,
            };
            if let ProbeResult::Track { playlist: slot, .. } = &mut video {
                *slot = playlist.map(Box::new);
            }
            Ok(video)
        })
    }

    /// One video. Other sites answer with a playlist even for a link to a
    /// single video; that is passed on as the playlist it is.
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

    /// Downloads the best audio of one video, converts it to MP3 and writes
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
        let temp_path = format!("temp:{}", into_dir.display());
        let output = format!("{}/%(id)s.%(ext)s", into_dir.display());

        let mut child = self
            .command()
            .args([
                "--no-playlist",
                "--newline",
                "-f",
                "bestaudio/best",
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
            .arg(url)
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
            return Err(Error::probe_failed(format!(
                "The download failed: {}",
                process::failure_detail(code, &stderr)
            )));
        }
        pick_output(into_dir)
    }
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
}
