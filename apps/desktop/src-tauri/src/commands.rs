//! The commands the window can invoke. Each one is a thin wrapper: the work
//! happens in `ritsu_core::service`, on a blocking thread, so that the
//! window stays responsive while a download or a lookup is under way.

use std::sync::Arc;

use ritsu_core::config::Settings;
use ritsu_core::covers::{CoverSource, CoverTarget};
use ritsu_core::db::JobFilter;
use ritsu_core::engine::{EngineKind, EngineStatus};
use ritsu_core::error::{Error, Result};
use ritsu_core::library::{AlbumDetail, AlbumPatch, CoverSweep, LibraryTree, Rewritten};
use ritsu_core::model::{
    EnqueueItem, Job, JobSource, OriginalArtistCandidate, PlaylistEntry, ProbeResult, Removed,
    TrackMeta,
};
use ritsu_core::musicbrainz::{AlbumMatch, AlbumRelease, ReleaseDetails, TrackMatch};
use ritsu_core::pot::{PoPingResult, PoTokenStatus};
use ritsu_core::registration::RegistrationStatus;
use ritsu_core::service::{AlbumEdit, PlayerStatus, Service, Snapshot, WhatsNewStatus};
use ritsu_core::tags::CoverMark;
use ritsu_core::youtube_auth::{CookiesFileCheck, YouTubeDiagnostics, YouTubeTestResult};
use tauri::{Theme, WebviewWindow};

type Core<'a> = tauri::State<'a, Arc<Service>>;

/// Runs blocking core work off the window's thread.
async fn blocking<T: Send + 'static>(
    service: &Arc<Service>,
    work: impl FnOnce(&Service) -> Result<T> + Send + 'static,
) -> Result<T> {
    let service = Arc::clone(service);
    tauri::async_runtime::spawn_blocking(move || work(&service))
        .await
        .map_err(|error| Error::internal(format!("A background task failed abruptly: {error}")))?
}

fn parse_job_filter(filter: &str) -> Result<JobFilter> {
    match filter {
        "active" => Ok(JobFilter::Active),
        "finished" => Ok(JobFilter::Finished),
        other => Err(Error::invalid_request(format!(
            "\"{other}\" is not a job list (use \"active\" or \"finished\")."
        ))),
    }
}

fn parse_engine_kind(kind: &str) -> Result<EngineKind> {
    serde_json::from_value::<EngineKind>(serde_json::Value::String(kind.to_string()))
        .map_err(|_| Error::invalid_request("\"ytdlp\" or \"ffmpeg\" expected."))
}

#[tauri::command]
pub async fn get_snapshot(service: Core<'_>) -> Result<Snapshot> {
    blocking(service.inner(), |service| service.snapshot()).await
}

#[tauri::command]
pub async fn probe(url: String, service: Core<'_>) -> Result<ProbeResult> {
    blocking(service.inner(), move |service| service.probe(&url)).await
}

/// Videos of a song, for finding whom it was originally by.
#[tauri::command]
pub async fn find_original_artists(
    title: String,
    service: Core<'_>,
) -> Result<Vec<OriginalArtistCandidate>> {
    blocking(service.inner(), move |service| {
        service.find_original_artists(&title)
    })
    .await
}

/// Tracks MusicBrainz holds that may be this one, the ones that say most
/// about them first.
#[tauri::command]
pub async fn lookup_track(
    title: String,
    artist: Option<String>,
    duration_sec: Option<u64>,
    service: Core<'_>,
) -> Result<Vec<TrackMatch>> {
    blocking(service.inner(), move |service| {
        service.lookup_track(&title, artist.as_deref(), duration_sec)
    })
    .await
}

/// What the album of a match says about itself: its artists, its genres and
/// its cover.
#[tauri::command]
pub async fn lookup_release(
    release_id: String,
    release_group_id: Option<String>,
    service: Core<'_>,
) -> Result<ReleaseDetails> {
    blocking(service.inner(), move |service| {
        service.lookup_release(&release_id, release_group_id.as_deref())
    })
    .await
}

/// The releases MusicBrainz holds that may be the album a list of so many
/// tracks is, the likeliest first. Where the album's artist is named, it is
/// asked for with the title first.
#[tauri::command]
pub async fn lookup_album(
    title: String,
    track_count: usize,
    artist: Option<String>,
    service: Core<'_>,
) -> Result<Vec<AlbumMatch>> {
    blocking(service.inner(), move |service| {
        service.lookup_album(&title, track_count, artist.as_deref())
    })
    .await
}

/// The editions MusicBrainz holds of one release group, the likeliest
/// first, none cut for number.
#[tauri::command]
pub async fn lookup_release_group(
    release_group_id: String,
    service: Core<'_>,
) -> Result<Vec<AlbumMatch>> {
    blocking(service.inner(), move |service| {
        service.lookup_release_group(&release_group_id)
    })
    .await
}

/// A release's tracks, and what the album says about itself.
#[tauri::command]
pub async fn lookup_album_release(
    release_id: String,
    release_group_id: Option<String>,
    service: Core<'_>,
) -> Result<AlbumRelease> {
    blocking(service.inner(), move |service| {
        service.lookup_album_release(&release_id, release_group_id.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn enqueue(items: Vec<EnqueueItem>, service: Core<'_>) -> Result<Vec<Job>> {
    blocking(service.inner(), move |service| {
        service.enqueue(&items, JobSource::App)
    })
    .await
}

#[tauri::command]
pub async fn enqueue_playlist(
    title: String,
    entries: Vec<PlaylistEntry>,
    service: Core<'_>,
) -> Result<Vec<Job>> {
    blocking(service.inner(), move |service| {
        service.enqueue_playlist(&title, &entries, JobSource::App)
    })
    .await
}

#[tauri::command]
pub async fn list_jobs(filter: String, limit: Option<u32>, service: Core<'_>) -> Result<Vec<Job>> {
    let filter = parse_job_filter(&filter)?;
    let limit = limit.unwrap_or(100).clamp(1, 500) as usize;
    blocking(service.inner(), move |service| service.jobs(filter, limit)).await
}

#[tauri::command]
pub async fn cancel_job(id: i64, service: Core<'_>) -> Result<Job> {
    blocking(service.inner(), move |service| service.cancel(id)).await
}

#[tauri::command]
pub async fn retry_job(id: i64, service: Core<'_>) -> Result<Job> {
    blocking(service.inner(), move |service| service.retry(id)).await
}

/// Queues each of these downloads again, the failed and cancelled ones: the
/// tracks of an album that were missed, at once. Returns the ones queued again.
#[tauri::command]
pub async fn retry_jobs(ids: Vec<i64>, service: Core<'_>) -> Result<Vec<Job>> {
    blocking(service.inner(), move |service| service.retry_many(&ids)).await
}

#[tauri::command]
pub async fn remove_job(id: i64, delete_file: bool, service: Core<'_>) -> Result<Removed> {
    blocking(service.inner(), move |service| {
        service.remove(id, delete_file)
    })
    .await
}

/// Takes each of these downloads off the list at once, the tracks of an
/// album for instance, deleting the files of those named in `deleteFiles`.
/// Returns how many were taken off, and the files that could not be deleted.
#[tauri::command]
pub async fn remove_jobs(
    ids: Vec<i64>,
    delete_files: Vec<i64>,
    service: Core<'_>,
) -> Result<Removed> {
    blocking(service.inner(), move |service| {
        service.remove_many(&ids, &delete_files)
    })
    .await
}

#[tauri::command]
pub async fn clear_history(service: Core<'_>) -> Result<usize> {
    blocking(service.inner(), |service| service.clear_history()).await
}

/// Looks for the files of finished downloads where they are now, the way a
/// player that files them into its library leaves them. Each record that
/// changed, and each file that is gone, arrives as a `jobs://updated` event.
#[tauri::command]
pub async fn reconcile_history(service: Core<'_>) -> Result<usize> {
    blocking(service.inner(), |service| service.reconcile_history()).await
}

/// Plays the file of a finished download, wherever it is now: in the music
/// folder, or where the player put it.
#[tauri::command]
pub async fn open_job_file(id: i64, service: Core<'_>) -> Result<()> {
    blocking(service.inner(), move |service| service.open_job_file(id)).await
}

#[tauri::command]
pub async fn reveal_job_file(id: i64, service: Core<'_>) -> Result<()> {
    blocking(service.inner(), move |service| service.reveal_job_file(id)).await
}

/// Whether the player's library is there to be asked where files went.
#[tauri::command]
pub async fn get_player_status(service: Core<'_>) -> Result<PlayerStatus> {
    blocking(service.inner(), |service| Ok(service.player_status())).await
}

#[tauri::command]
pub async fn get_settings(service: Core<'_>) -> Result<Settings> {
    blocking(service.inner(), |service| Ok(service.settings())).await
}

#[tauri::command]
pub async fn save_settings(settings: Settings, service: Core<'_>) -> Result<Settings> {
    blocking(service.inner(), move |service| {
        service.save_settings(settings)
    })
    .await
}

#[tauri::command]
pub async fn get_engine_status(service: Core<'_>) -> Result<EngineStatus> {
    blocking(service.inner(), |service| Ok(service.engine_status())).await
}

/// Starts an install or update in the background; progress arrives as
/// `engine://progress` events.
#[tauri::command]
pub async fn engine_install(kind: String, service: Core<'_>) -> Result<()> {
    let kind = parse_engine_kind(&kind)?;
    blocking(service.inner(), move |service| service.engine_install(kind)).await
}

#[tauri::command]
pub async fn engine_check_updates(service: Core<'_>) -> Result<Option<String>> {
    blocking(service.inner(), |service| service.engine_check_updates()).await
}

#[tauri::command]
pub async fn youtube_diagnostics(service: Core<'_>) -> Result<YouTubeDiagnostics> {
    blocking(service.inner(), |service| Ok(service.youtube_diagnostics())).await
}

#[tauri::command]
pub async fn pot_status(service: Core<'_>) -> Result<PoTokenStatus> {
    blocking(service.inner(), |service| Ok(service.pot_status())).await
}

#[tauri::command]
pub async fn pot_install_plugin(service: Core<'_>) -> Result<()> {
    blocking(service.inner(), |service| service.pot_install_plugin()).await
}

#[tauri::command]
pub async fn pot_install_server(service: Core<'_>) -> Result<()> {
    blocking(service.inner(), |service| service.pot_install_server()).await
}

#[tauri::command]
pub async fn pot_start(service: Core<'_>) -> Result<PoPingResult> {
    blocking(service.inner(), |service| service.pot_start()).await
}

#[tauri::command]
pub async fn pot_stop(service: Core<'_>) -> Result<PoTokenStatus> {
    blocking(service.inner(), |service| Ok(service.pot_stop())).await
}

#[tauri::command]
pub async fn pot_ping(url: Option<String>, service: Core<'_>) -> Result<PoPingResult> {
    blocking(service.inner(), move |service| {
        service.pot_ping(url.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn youtube_check_cookies_file(
    path: String,
    service: Core<'_>,
) -> Result<CookiesFileCheck> {
    blocking(service.inner(), move |service| {
        service.youtube_check_cookies_file(&path)
    })
    .await
}

#[tauri::command]
pub async fn youtube_test_setup(
    settings: Settings,
    test_url: Option<String>,
    service: Core<'_>,
) -> Result<YouTubeTestResult> {
    blocking(service.inner(), move |service| {
        service.youtube_test_setup(settings, test_url.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn whats_new_status(service: Core<'_>) -> Result<WhatsNewStatus> {
    blocking(service.inner(), |service| Ok(service.whats_new_status())).await
}

#[tauri::command]
pub async fn whats_new_mark_seen(service: Core<'_>) -> Result<()> {
    blocking(service.inner(), |service| service.whats_new_mark_seen()).await
}

#[tauri::command]
pub async fn library_scan(service: Core<'_>) -> Result<LibraryTree> {
    blocking(service.inner(), |service| service.library_scan()).await
}

#[tauri::command]
pub async fn library_album(path: String, service: Core<'_>) -> Result<AlbumDetail> {
    blocking(service.inner(), move |service| service.library_album(&path)).await
}

#[tauri::command]
pub async fn library_cover(path: String, service: Core<'_>) -> Result<Option<String>> {
    blocking(service.inner(), move |service| service.library_cover(&path)).await
}

#[tauri::command]
pub async fn library_set_cover(
    target: CoverTarget,
    source: CoverSource,
    service: Core<'_>,
) -> Result<usize> {
    blocking(service.inner(), move |service| {
        service.library_set_cover(&target, &source)
    })
    .await
}

#[tauri::command]
pub async fn library_edit_album(
    path: String,
    patch: AlbumPatch,
    service: Core<'_>,
) -> Result<AlbumEdit> {
    blocking(service.inner(), move |service| {
        service.library_edit_album(&path, &patch)
    })
    .await
}

#[tauri::command]
pub async fn library_reorder(
    path: String,
    order: Vec<String>,
    service: Core<'_>,
) -> Result<Vec<Rewritten>> {
    blocking(service.inner(), move |service| {
        service.library_reorder(&path, &order)
    })
    .await
}

/// Rewrites one file's tags. `cover` says whether the track is a cover;
/// left out, the file keeps what it says already.
#[tauri::command]
pub async fn library_write_tags(
    path: String,
    meta: TrackMeta,
    cover: Option<CoverMark>,
    service: Core<'_>,
) -> Result<Rewritten> {
    blocking(service.inner(), move |service| {
        service.library_write_tags(&path, &meta, cover.as_ref())
    })
    .await
}

/// Marks the tracks whose title says they are covers, in one folder or in
/// the whole library when `folder` is left out.
#[tauri::command]
pub async fn library_mark_covers(folder: Option<String>, service: Core<'_>) -> Result<CoverSweep> {
    blocking(service.inner(), move |service| {
        service.library_mark_covers(folder.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn open_file(path: String, service: Core<'_>) -> Result<()> {
    blocking(service.inner(), move |service| service.open_file(&path)).await
}

#[tauri::command]
pub async fn reveal_file(path: String, service: Core<'_>) -> Result<()> {
    blocking(service.inner(), move |service| service.reveal_file(&path)).await
}

#[tauri::command]
pub async fn open_library_folder(service: Core<'_>) -> Result<()> {
    blocking(service.inner(), |service| service.open_library_folder()).await
}

#[tauri::command]
pub async fn get_registration(service: Core<'_>) -> Result<RegistrationStatus> {
    blocking(service.inner(), |service| Ok(service.registration_status())).await
}

#[tauri::command]
pub async fn register_browser(service: Core<'_>) -> Result<RegistrationStatus> {
    blocking(service.inner(), |service| {
        service.register_browser_integration()
    })
    .await
}

#[tauri::command]
pub async fn unregister_browser(service: Core<'_>) -> Result<()> {
    blocking(service.inner(), |service| {
        service.unregister_browser_integration()
    })
    .await
}

/// Applies a theme choice to the webview and keeps the backdrop in step with
/// it. Runs on the window's thread because that is where the window lives.
#[tauri::command]
pub fn set_theme_mode(mode: String, window: WebviewWindow) -> Result<()> {
    let theme = match mode.as_str() {
        "system" => None,
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        other => {
            return Err(Error::invalid_request(format!(
                "\"{other}\" is not a theme (use \"system\", \"light\" or \"dark\")."
            )))
        }
    };
    window
        .set_theme(theme)
        .map_err(|error| Error::internal(format!("Could not apply the theme: {error}")))?;
    crate::app::apply_backdrop(&window, theme)
}
