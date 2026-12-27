//! Updating the app itself. A release is signed when it is built, and the
//! updater accepts one only if the public key in the Tauri config verifies the
//! signature and the signature carries the version the manifest announces. So
//! a tampered manifest can push nothing that was not built here, and nothing
//! older either. A test below pins that the updater plugin this is built with
//! reads that setting: one that silently dropped it would fail it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;
use time::OffsetDateTime;

use ritsu_core::error::{Error, Result};
use ritsu_core::service::Service;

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
    /// The size of the download, once the server has told it. The report that
    /// says the download is complete always has it.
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

/// The day of a release as the window shows it.
pub(crate) fn format_date(date: OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

/// Passes the download through to the window a few times a second at most.
#[derive(Debug)]
struct Throttle {
    interval: Duration,
    last_sent: Option<Instant>,
}

impl Throttle {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            last_sent: None,
        }
    }

    /// Whether `now` is the moment to report. A yes counts as a report.
    fn admit(&mut self, now: Instant) -> bool {
        match self.last_sent {
            Some(last) if now.duration_since(last) < self.interval => false,
            _ => {
                self.last_sent = Some(now);
                true
            }
        }
    }
}

/// The report that says the download is complete. The window leaves the
/// download only for a report with the size in it, so the size is filled in
/// even when the server never told it: then what was received is the size.
fn completed(seen: DownloadProgress) -> DownloadProgress {
    let size = seen.total.unwrap_or(seen.received);
    DownloadProgress {
        received: size,
        total: Some(size),
    }
}

/// Counts one chunk that has arrived. The updater reports how large that
/// chunk is, not how much has arrived in all, so the chunks have to be added
/// up. The size of the download comes with every chunk, and a later one may
/// know it where the first did not.
fn advance(seen: &mut DownloadProgress, chunk: usize, total: Option<u64>) {
    seen.received += chunk as u64;
    if total.is_some() {
        seen.total = total;
    }
}

/// Counts a chunk that has arrived, and says whether this is the moment to
/// report it: `None` when the report can wait, since a few each second is
/// enough for a bar. Whatever it says, the count is complete afterwards.
fn step(
    seen: &Mutex<DownloadProgress>,
    throttle: &mut Throttle,
    chunk: usize,
    total: Option<u64>,
    now: Instant,
) -> Option<DownloadProgress> {
    let current = {
        let mut seen = seen
            .lock()
            .expect("the progress is only ever held for a copy or an assignment");
        advance(&mut seen, chunk, total);
        *seen
    };
    throttle.admit(now).then_some(current)
}

/// Admits one install at a time, whichever side asks. Dropping it lets the
/// next one in.
struct Installing;

static INSTALLING: AtomicBool = AtomicBool::new(false);

impl Installing {
    fn enter() -> Result<Self> {
        if INSTALLING.swap(true, Ordering::SeqCst) {
            return Err(Error::internal(
                "An update is already being downloaded and installed.",
            ));
        }
        Ok(Self)
    }
}

impl Drop for Installing {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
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
        date: update.date.map(format_date),
        notes: update.body,
    }))
}

/// Downloads the newest release, checks its signature and hands over to the
/// installer. On Windows the installer then replaces the app, ends this
/// process and starts the new version, so this does not return on success.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<()> {
    let _installing = Installing::enter()?;
    let update = newest(&app)
        .await?
        .ok_or_else(|| Error::internal("There is no newer release to install."))?;

    let progress = Arc::new(Mutex::new(DownloadProgress {
        received: 0,
        total: None,
    }));
    let seen = Arc::clone(&progress);
    let emitter = app.clone();
    let survivor = app.clone();
    let mut throttle = Throttle::new(PROGRESS_INTERVAL);

    update
        .download_and_install(
            move |chunk, total| {
                if let Some(current) = step(&seen, &mut throttle, chunk, total, Instant::now()) {
                    let _ = emitter.emit(PROGRESS_EVENT, current);
                }
            },
            move || {
                // Runs when the download is complete; the signature is
                // checked and the installer started right after. The
                // installer ends this process without an exit event, so
                // what Ritsu owns is stopped here, while it still can be.
                if let Some(service) = app.try_state::<Arc<Service>>() {
                    service.shutdown();
                }
                let _ = app.emit(PROGRESS_EVENT, completed(last_progress(&progress)));
            },
        )
        .await
        .map_err(update_failed)
        .inspect_err(|_| {
            // The installer did not take over after all: Ritsu goes on, and
            // what was stopped for its sake may start again.
            if let Some(service) = survivor.try_state::<Arc<Service>>() {
                service.update_aborted();
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ritsu_core::error::ErrorCode;

    #[test]
    fn the_download_is_reported_a_few_times_a_second_at_most() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(120));

        assert!(
            throttle.admit(start),
            "the first report always goes through"
        );
        assert!(!throttle.admit(start + Duration::from_millis(100)));
        assert!(throttle.admit(start + Duration::from_millis(120)));
        assert!(!throttle.admit(start + Duration::from_millis(200)));
        assert!(throttle.admit(start + Duration::from_millis(240)));
    }

    #[test]
    fn the_report_that_ends_the_download_carries_the_size() {
        // The server told the size: what was announced is what was received.
        assert_eq!(
            completed(DownloadProgress {
                received: 3_400_000,
                total: Some(3_500_000)
            }),
            DownloadProgress {
                received: 3_500_000,
                total: Some(3_500_000)
            }
        );
        // The server never told it: what was received is the size.
        assert_eq!(
            completed(DownloadProgress {
                received: 3_500_000,
                total: None
            }),
            DownloadProgress {
                received: 3_500_000,
                total: Some(3_500_000)
            }
        );
    }

    #[test]
    fn the_count_grows_by_each_chunk_until_the_whole_download_is_there() {
        // The updater reports the size of each chunk, not of the download so
        // far. Taken for the latter, the bar would stay near its start.
        let mut seen = DownloadProgress {
            received: 0,
            total: None,
        };
        for (chunk, total) in [(10, None), (10, Some(25)), (5, Some(25))] {
            advance(&mut seen, chunk, total);
        }
        assert_eq!(
            seen,
            DownloadProgress {
                received: 25,
                total: Some(25)
            }
        );
        assert_eq!(
            completed(seen),
            DownloadProgress {
                received: 25,
                total: Some(25)
            }
        );
    }

    #[test]
    fn the_download_is_reported_as_it_grows_and_once_more_when_it_is_complete() {
        // The whole chain of a report: chunk, count, throttle, report; and
        // the report that ends the download.
        let seen = Mutex::new(DownloadProgress {
            received: 0,
            total: None,
        });
        let mut throttle = Throttle::new(PROGRESS_INTERVAL);
        let start = Instant::now();
        let mut reports = Vec::new();

        // Chunks arrive faster than reports may go out.
        for (chunk, total, after) in [(10, None, 0), (10, Some(25), 30), (5, Some(25), 60)] {
            if let Some(report) = step(
                &seen,
                &mut throttle,
                chunk,
                total,
                start + Duration::from_millis(after),
            ) {
                reports.push(report);
            }
        }
        assert_eq!(
            reports,
            vec![DownloadProgress {
                received: 10,
                total: None
            }],
            "only the first went out at once"
        );
        // The chunks that were kept back still counted.
        assert_eq!(
            completed(last_progress(&seen)),
            DownloadProgress {
                received: 25,
                total: Some(25)
            }
        );

        // A chunk that arrives once the interval has passed is reported at
        // once, with the count in full.
        assert_eq!(
            step(
                &seen,
                &mut throttle,
                5,
                Some(30),
                start + Duration::from_millis(400)
            ),
            Some(DownloadProgress {
                received: 30,
                total: Some(30)
            })
        );
    }

    #[test]
    fn every_failure_of_the_updater_reaches_the_window_as_a_message() {
        let not_found = update_failed(tauri_plugin_updater::Error::ReleaseNotFound);
        assert_eq!(not_found.code, ErrorCode::Internal);
        assert!(
            not_found.message.starts_with("Could not update Ritsu: "),
            "{}",
            not_found.message
        );

        let offline = update_failed(tauri_plugin_updater::Error::Network("dns".into()));
        assert!(offline.message.contains("dns"), "{}", offline.message);
    }

    #[test]
    fn the_reports_read_as_the_window_expects() {
        // `withProgress` in updateState.ts leaves the download only for a
        // report whose size is there and reached.
        let complete = serde_json::to_value(completed(DownloadProgress {
            received: 10,
            total: None,
        }))
        .unwrap();
        assert_eq!(complete["received"], 10);
        assert_eq!(complete["total"], 10);

        let info = serde_json::to_value(UpdateInfo {
            version: "0.1.1".into(),
            date: Some("2026-11-28".into()),
            notes: None,
        })
        .unwrap();
        assert_eq!(info["version"], "0.1.1");
        assert_eq!(info["date"], "2026-11-28");
        assert!(info["notes"].is_null());
    }

    #[test]
    fn one_install_at_a_time() {
        let first = Installing::enter().expect("nothing else is being installed in a test");
        assert!(
            Installing::enter().is_err(),
            "a second install is refused while the first is under way"
        );
        drop(first);
        assert!(
            Installing::enter().is_ok(),
            "once the first has ended, the next may start"
        );
    }

    #[test]
    fn dates_read_as_the_day_the_release_came_out() {
        let released = OffsetDateTime::from_unix_timestamp(1_795_824_000).unwrap();
        assert_eq!(format_date(released), "2026-11-28");
        // Early days of an era are padded, not shifted.
        assert_eq!(
            format_date(OffsetDateTime::from_unix_timestamp(4 * 86_400).unwrap()),
            "1970-01-05"
        );
    }

    #[test]
    fn the_updater_insists_on_what_the_readme_promises() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater: tauri_plugin_updater::Config =
            serde_json::from_value(config["plugins"]["updater"].clone()).unwrap();

        // Read through the plugin's own config type, of the version in
        // Cargo.lock: this would be false with a plugin that dropped the field.
        assert!(updater.require_signed_version);
        assert!(!updater.allow_downgrades);
        assert!(!updater.dangerous_insecure_transport_protocol);
        assert_eq!(updater.endpoints.len(), 1);
        assert_eq!(updater.endpoints[0].scheme(), "https");
    }
}
