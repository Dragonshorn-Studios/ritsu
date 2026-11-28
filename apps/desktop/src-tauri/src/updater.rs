//! Updating the app itself. A release is signed when it is built, and the
//! updater accepts one only if the public key in the Tauri config verifies the
//! signature and the signature carries the version the manifest announces. So
//! a tampered manifest can push nothing that was not built here, and nothing
//! older either.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use ritsu_core::error::{Error, Result};

/// Carries a `DownloadProgress` while the installer is downloaded, and once
/// more when the download is complete.
pub const PROGRESS_EVENT: &str = "update://progress";

/// The least time between two progress events: a bar does not need more.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

/// A newer release, as the update manifest describes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    /// The day the release was published, as `YYYY-MM-DD`, when it says so.
    pub date: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    /// The bytes received so far.
    pub received: u64,
    /// The size of the download, once the server has told it. The event that
    /// reports a complete download always has it.
    pub total: Option<u64>,
}

fn update_failed(error: tauri_plugin_updater::Error) -> Error {
    Error::internal(format!("Could not update Ritsu: {error}"))
}

fn last_progress(progress: &Mutex<DownloadProgress>) -> DownloadProgress {
    *progress
        .lock()
        .expect("the progress is only ever held for a copy or an assignment")
}

/// The newest release, when one is newer than this app.
async fn newest(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>> {
    app.updater_builder()
        .build()
        .map_err(update_failed)?
        .check()
        .await
        .map_err(update_failed)
}

/// Looks for a release newer than this one. `None` when there is none.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<UpdateInfo>> {
    Ok(newest(&app).await?.map(|update| UpdateInfo {
        version: update.version,
        date: update.date.map(|date| {
            format!(
                "{:04}-{:02}-{:02}",
                date.year(),
                date.month() as u8,
                date.day()
            )
        }),
        notes: update.body,
    }))
}

/// Downloads the newest release, checks its signature and hands over to the
/// installer. On Windows the installer then replaces the app, ends this
/// process and starts the new version, so this does not return on success.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<()> {
    let update = newest(&app)
        .await?
        .ok_or_else(|| Error::internal("There is no newer release to install."))?;

    let progress = Arc::new(Mutex::new(DownloadProgress {
        received: 0,
        total: None,
    }));
    let seen = Arc::clone(&progress);
    let emitter = app.clone();
    let mut last_sent = Instant::now();

    update
        .download_and_install(
            move |received, total| {
                let current = DownloadProgress {
                    received: received as u64,
                    total,
                };
                *seen
                    .lock()
                    .expect("the progress is only ever held for a copy or an assignment") = current;
                if last_sent.elapsed() >= PROGRESS_INTERVAL {
                    last_sent = Instant::now();
                    let _ = emitter.emit(PROGRESS_EVENT, current);
                }
            },
            move || {
                // Runs when the download is complete; the signature is
                // checked and the installer started right after.
                let seen = last_progress(&progress);
                let size = seen.total.unwrap_or(seen.received);
                let _ = app.emit(
                    PROGRESS_EVENT,
                    DownloadProgress {
                        received: size,
                        total: Some(size),
                    },
                );
            },
        )
        .await
        .map_err(update_failed)
}
