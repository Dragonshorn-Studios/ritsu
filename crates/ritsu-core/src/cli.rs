//! Headless commands for development and troubleshooting:
//! `ritsu --cli <command>`.
//!
//! These use the same code paths as the app and its worker, on the same
//! data folders as this build (installed or `-dev`). The app has no console,
//! so output only shows up when it is redirected, for example:
//! `ritsu.exe --cli probe https://youtu.be/dQw4w9WgXcQ | more`

use std::cell::Cell;
use std::fs;
use std::path::PathBuf;

use serde_json::json;

use crate::config::AudioQuality;
use crate::engine::{EngineKind, EngineManager, EnginePhase};
use crate::error::{Error, Result};
use crate::library::Library;
use crate::metadata;
use crate::musicbrainz;
use crate::paths::AppPaths;
use crate::util::validate_http_url;
use crate::ytdlp::CancelToken;

const USAGE: &str = "usage: ritsu --cli <engine-setup | engine-status | probe <url> | find-original <title> | lookup <title> [--artist <name>] [--duration <sec>] | lookup-album <title> [--artist <name>] [--count <n>] | lookup-release <release id> [<release group id>] | lookup-release-tracks <release id> [<release group id>] | lookup-release-group <release group id> | download <url> --library <folder>>";

/// Runs a command and returns a process exit code.
pub fn run(args: &[String]) -> i32 {
    let outcome = match args.first().map(String::as_str) {
        Some("engine-setup") => engine_setup(),
        Some("engine-status") => engine_status(),
        Some("probe") => match args.get(1) {
            Some(url) => probe(url),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("find-original") => match args.get(1) {
            Some(title) => find_original(title),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("lookup") => match args.get(1) {
            Some(title) => lookup(title, &args[2..]),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("lookup-album") => match args.get(1) {
            Some(title) => lookup_album(title, &args[2..]),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("lookup-release") => match args.get(1) {
            Some(release) => lookup_release(release, args.get(2).map(String::as_str)),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("lookup-release-group") => match args.get(1) {
            Some(group) => lookup_release_group(group),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("lookup-release-tracks") => match args.get(1) {
            Some(release) => lookup_release_tracks(release, args.get(2).map(String::as_str)),
            None => Err(Error::invalid_request(USAGE)),
        },
        Some("download") => match args.get(1) {
            Some(url) => download(url, &args[2..]),
            None => Err(Error::invalid_request(USAGE)),
        },
        _ => Err(Error::invalid_request(USAGE)),
    };
    match outcome {
        Ok(text) => {
            println!("{text}");
            0
        }
        Err(error) => {
            // stderr for terminals, stdout for pipes.
            eprintln!("error: {}", error.message);
            println!("error: {}", error.message);
            2
        }
    }
}

fn engine_setup() -> Result<String> {
    let paths = AppPaths::detect()?;
    paths.ensure_dirs()?;
    let engine = EngineManager::new(paths);
    for kind in [EngineKind::Ytdlp, EngineKind::Ffmpeg] {
        let last_percent = Cell::new(None);
        engine.install(kind, &|progress| {
            let percent = match progress.total {
                Some(total) if total > 0 => Some(progress.received * 100 / total),
                _ => None,
            };
            if progress.phase == EnginePhase::Download && percent == last_percent.get() {
                return;
            }
            last_percent.set(percent);
            println!(
                "[{}] {:?} {} MB of {} MB",
                kind.label(),
                progress.phase,
                progress.received / 1_048_576,
                progress.total.map(|total| total / 1_048_576).unwrap_or(0)
            );
        })?;
    }
    Ok(serde_json::to_string_pretty(&engine.status())?)
}

fn engine_status() -> Result<String> {
    let engine = EngineManager::new(AppPaths::detect()?);
    Ok(serde_json::to_string_pretty(&engine.status())?)
}

fn probe(url: &str) -> Result<String> {
    let url = validate_http_url(url)?;
    let ytdlp = EngineManager::new(AppPaths::detect()?).resolve()?;
    // A video, a playlist, or a video with the playlist its link names.
    Ok(serde_json::to_string_pretty(&ytdlp.lookup(&url, 25)?)?)
}

/// Whom a song was originally by, going by what YouTube finds for its title.
fn find_original(title: &str) -> Result<String> {
    let ytdlp = EngineManager::new(AppPaths::detect()?).resolve()?;
    Ok(serde_json::to_string_pretty(&ytdlp.search(title, 6)?)?)
}

/// The tracks MusicBrainz holds that may be the song, the ones that say most
/// about them first. The video's length, when given, tells one take from another.
fn lookup(title: &str, rest: &[String]) -> Result<String> {
    let option = |name: &str| {
        rest.iter()
            .position(|arg| arg == name)
            .and_then(|at| rest.get(at + 1))
    };
    let artist = option("--artist").cloned();
    let duration = match option("--duration") {
        Some(seconds) => Some(
            seconds
                .trim()
                .parse::<u64>()
                .map_err(|_| Error::invalid_request("--duration is a number of seconds."))?,
        ),
        None => None,
    };
    let found = musicbrainz::Lookup::new(env!("CARGO_PKG_VERSION"))?.search(
        title,
        artist.as_deref(),
        duration,
    )?;
    Ok(serde_json::to_string_pretty(&found)?)
}

/// The releases MusicBrainz holds that may be the album a list of so many
/// tracks is, the likeliest first. Without `--count`, how many tracks a
/// release has is no mark for or against it. With `--artist`, the album is
/// asked for by whom it is by first.
fn lookup_album(title: &str, rest: &[String]) -> Result<String> {
    let option = |name: &str| {
        rest.iter()
            .position(|arg| arg == name)
            .and_then(|at| rest.get(at + 1))
    };
    let count = match option("--count") {
        Some(count) => Some(
            count
                .trim()
                .parse::<u32>()
                .map_err(|_| Error::invalid_request("--count is a number of tracks."))?,
        ),
        None => None,
    };
    let artist = option("--artist").cloned();
    let found = musicbrainz::Lookup::new(env!("CARGO_PKG_VERSION"))?.albums(
        title,
        count,
        artist.as_deref(),
    )?;
    Ok(serde_json::to_string_pretty(&found)?)
}

/// Every edition MusicBrainz holds of one release group, the likeliest first.
fn lookup_release_group(release_group_id: &str) -> Result<String> {
    let found =
        musicbrainz::Lookup::new(env!("CARGO_PKG_VERSION"))?.release_group(release_group_id)?;
    Ok(serde_json::to_string_pretty(&found)?)
}

/// A release's tracks, and what the album says about itself, without the
/// cover itself. A release group is named where it is known; named alone,
/// the release is asked for it.
fn lookup_release_tracks(release_id: &str, group_id: Option<&str>) -> Result<String> {
    let release =
        musicbrainz::Lookup::new(env!("CARGO_PKG_VERSION"))?.album(release_id, group_id)?;
    Ok(serde_json::to_string_pretty(&json!({
        "title": release.title,
        "year": release.year,
        "tracks": release.tracks,
        "albumArtists": release.details.album_artists,
        "genres": release.details.genres,
        "coverBytes": release.details.cover.as_deref().map(|cover| cover.len() * 3 / 4),
        "coverUrl": release.details.cover_url,
    }))?)
}

/// What the album of a match says about itself. The cover itself is not
/// printed, only how large it is and where the whole one is. A release group
/// is named where it is known: without one, the album's artists and genres
/// are not asked for.
fn lookup_release(release_id: &str, group_id: Option<&str>) -> Result<String> {
    let details =
        musicbrainz::Lookup::new(env!("CARGO_PKG_VERSION"))?.release(release_id, group_id)?;
    Ok(serde_json::to_string_pretty(&json!({
        "albumArtists": details.album_artists,
        "genres": details.genres,
        "coverBytes": details.cover.as_deref().map(|cover| cover.len() * 3 / 4),
        "coverUrl": details.cover_url,
    }))?)
}

fn download(url: &str, rest: &[String]) -> Result<String> {
    let Some(library_dir) = rest
        .iter()
        .position(|arg| arg == "--library")
        .and_then(|at| rest.get(at + 1))
    else {
        return Err(Error::invalid_request(
            "usage: ritsu --cli download <url> --library <folder>",
        ));
    };
    let library = Library::new(PathBuf::from(library_dir));
    let url = validate_http_url(url)?;
    let ytdlp = EngineManager::new(AppPaths::detect()?).resolve()?;
    let info = ytdlp.probe(&url)?;
    let probed = metadata::track_probe(&info, &url);
    let (video_title, video_id, track, own, thumbnail) = match probed {
        crate::model::ProbeResult::Track {
            url,
            title,
            video_id,
            track,
            thumbnail,
            ..
        } => (title, video_id, *track, url, thumbnail),
        crate::model::ProbeResult::Playlist { .. } => {
            return Err(Error::invalid_request(
                "That link is a playlist; pass a single track.",
            ));
        }
    };
    let staging = library.staging_dir(0);
    fs::create_dir_all(&staging)?;
    let last_percent = Cell::new(None);
    let output = ytdlp.download(
        &own,
        &staging,
        AudioQuality::Vbr0,
        &CancelToken::new(),
        &mut |progress| {
            let percent = progress.fraction.map(|fraction| (fraction * 100.0) as u64);
            if percent == last_percent.get() {
                return;
            }
            last_percent.set(percent);
            println!("download {}% ({:?})", percent.unwrap_or(0), progress.stage);
        },
    )?;
    let cover = crate::ytdlp::picture(output.cover.as_deref(), thumbnail.as_deref(), &own)?;
    let mark = metadata::cover_mark(&video_title, &track.title);
    let file_path = library.finalize(
        0,
        &output.file,
        cover.as_deref(),
        &track,
        crate::library::DEFAULT_TEMPLATE,
        &mark,
        &crate::util::video_address(&video_id, &own),
    )?;
    Ok(serde_json::to_string_pretty(&json!({
        "filePath": file_path,
        "track": track,
        "coverEmbedded": cover.is_some(),
    }))?)
}
