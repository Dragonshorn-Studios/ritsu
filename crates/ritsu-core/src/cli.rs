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
use crate::paths::AppPaths;
use crate::util::{classify_url, validate_http_url, UrlKind};
use crate::ytdlp::CancelToken;
use url::Url;

const USAGE: &str = "usage: ritsu --cli <engine-setup | engine-status | probe <url> | download <url> --library <folder>>";

/// Runs a command and returns a process exit code.
pub fn run(args: &[String]) -> i32 {
    let outcome = match args.first().map(String::as_str) {
        Some("engine-setup") => engine_setup(),
        Some("engine-status") => engine_status(),
        Some("probe") => match args.get(1) {
            Some(url) => probe(url),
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
    let is_playlist = Url::parse(&url)
        .map(|parsed| classify_url(&parsed) == UrlKind::Playlist)
        .unwrap_or(false);
    let info = if is_playlist {
        ytdlp.list_playlist(&url, 25)?
    } else {
        ytdlp.probe(&url)?
    };
    // Other sites may answer a playlist to what looks like a single video.
    let is_list = is_playlist || info.get("entries").is_some_and(serde_json::Value::is_array);
    let text = if is_list {
        serde_json::to_string_pretty(&metadata::playlist_from_info(&info, &url, 25))?
    } else {
        serde_json::to_string_pretty(&metadata::track_probe(&info, &url))?
    };
    Ok(text)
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
    let track = match probed {
        crate::model::ProbeResult::Track { track, .. } => track,
        crate::model::ProbeResult::Playlist { .. } => {
            return Err(Error::invalid_request(
                "That link is a playlist; pass a single video.",
            ));
        }
    };
    let staging = library.staging_dir(0);
    fs::create_dir_all(&staging)?;
    let last_percent = Cell::new(None);
    let output = ytdlp.download(
        &url,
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
    let cover = output.cover.as_deref().map(fs::read).transpose()?;
    let file_path = library.finalize(
        0,
        &output.file,
        cover.as_deref(),
        &track,
        crate::library::DEFAULT_TEMPLATE,
    )?;
    Ok(serde_json::to_string_pretty(&json!({
        "filePath": file_path,
        "track": track,
        "coverEmbedded": cover.is_some(),
    }))?)
}
