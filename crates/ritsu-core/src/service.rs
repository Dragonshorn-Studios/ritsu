//! The use-cases both frontends share.
//!
//! The Tauri commands (desktop window) and the native messaging server
//! (browser extension) are thin adapters over this one type, so a download
//! started from the browser behaves exactly like one started in the app.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::Serialize;
use tokio::sync::broadcast;
use url::Url;

use crate::accent;
use crate::config::{ConfigStore, Settings};
use crate::covers::{CoverSource, CoverTarget};
use crate::db::{Db, JobFilter};
use crate::engine::{EngineKind, EngineManager, EngineStatus};
use crate::error::{Error, Result};
use crate::events::{EventSink, ENGINE_PROGRESS, JOBS_CHANGED, JOBS_UPDATED, SETTINGS_CHANGED};
use crate::ids::{IDS, VERSION};
use crate::library::{AlbumDetail, AlbumPatch, CoverSweep, Library, LibraryTree, Rewritten};
use crate::metadata;
use crate::model::{
    EnqueueItem, Job, JobSource, JobStatus, NativeRequest, OriginalArtistCandidate, PlaylistEntry,
    ProbeResult, TrackMeta,
};
use crate::paths::{is_dev_build, AppPaths};
use crate::queue::Queue;
use crate::registration::{self, RegistrationStatus};
use crate::shell;
use crate::tags::CoverMark;
use crate::util::{collapse_ws, validate_http_url, youtube_video_id};

/// Cap on how many videos one playlist enqueue submits.
pub const MAX_PLAYLIST_ENTRIES: usize = 500;

/// How many candidates for the original artist of a song are offered.
const ORIGINAL_ARTIST_CANDIDATES: usize = 6;

/// YouTube's video id for a link, or empty when the link carries none.
fn video_id_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|parsed| youtube_video_id(&parsed))
        .unwrap_or_default()
}

/// The tags a job starts with for a playlist entry, and whether they are
/// final. An entry sent back with a title in its `track` was seen and
/// confirmed, so its video is not looked up again; otherwise they are what
/// the video's title says, to be looked up before downloading.
fn entry_tags(entry: &PlaylistEntry) -> (TrackMeta, bool) {
    if entry.is_tagged() {
        (entry.track.clone(), true)
    } else {
        (metadata::provisional(entry), false)
    }
}

/// Brings the main window to the front.
pub type WindowHook = Arc<dyn Fn() + Send + Sync>;
/// Receives a job that just finished.
pub type JobHook = Arc<dyn Fn(&Job) + Send + Sync>;

/// Callbacks the host app provides; the core never touches a window itself.
#[derive(Default, Clone)]
pub struct Hooks {
    /// Bring the main window to the front.
    pub show_window: Option<WindowHook>,
    /// A job just finished (successfully or not), for toast notifications.
    pub job_finished: Option<JobHook>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Backdrop {
    /// Windows 11's translucent desktop material.
    Mica,
    /// The blur Windows 10 has instead.
    Acrylic,
    /// Neither is available; the window paints its own solid background.
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub dev: bool,
    pub data_dir: String,
    pub config_dir: String,
    /// The Windows accent color as `#rrggbb`, when one can be read.
    pub accent: Option<String>,
    pub backdrop: Backdrop,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub app: AppInfo,
    pub settings: Settings,
    pub engine: EngineStatus,
    pub registration: RegistrationStatus,
    pub active_jobs: usize,
}

pub struct Service {
    paths: AppPaths,
    settings: Arc<ConfigStore>,
    db: Arc<Db>,
    engine: Arc<EngineManager>,
    queue: Queue,
    /// Fan-out of every event to connected native messaging clients.
    events: broadcast::Sender<(String, String)>,
    /// The window's own event channel, registered by the Tauri crate.
    adapter: Mutex<Option<EventSink>>,
    hooks: Mutex<Hooks>,
    version: Mutex<String>,
    /// Serializes the library mutations that rename files (reordering,
    /// retagging, album edits, covers, a download being filed): they assume
    /// the folder stays still while they run, which a drag racing a drag or
    /// racing a download would break. Shared with the queue worker.
    library_write_lock: Arc<Mutex<()>>,
}

fn display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("ritsu.exe"))
}

impl Service {
    pub fn init(paths: AppPaths) -> Result<Arc<Self>> {
        Self::build(paths, true)
    }

    /// The same service without its background worker, for tests that need
    /// the queue to stay still.
    #[cfg(test)]
    pub(crate) fn idle(paths: AppPaths) -> Result<Arc<Self>> {
        Self::build(paths, false)
    }

    fn build(paths: AppPaths, start_worker: bool) -> Result<Arc<Self>> {
        paths.ensure_dirs()?;
        let settings = Arc::new(ConfigStore::load(&paths)?);
        let db = Arc::new(Db::open(&paths.db_file())?);
        let engine = Arc::new(EngineManager::new(paths.clone()));
        let (events, _) = broadcast::channel(512);
        let library_write_lock = Arc::new(Mutex::new(()));
        let queue = if start_worker {
            Queue::start(
                Arc::clone(&db),
                Arc::clone(&settings),
                Arc::clone(&engine),
                Arc::clone(&library_write_lock),
            )
        } else {
            Queue::dormant(
                Arc::clone(&db),
                Arc::clone(&settings),
                Arc::clone(&engine),
                Arc::clone(&library_write_lock),
            )
        };
        let service = Arc::new(Self {
            paths,
            settings,
            db,
            engine,
            queue,
            events,
            adapter: Mutex::new(None),
            hooks: Mutex::new(Hooks::default()),
            version: Mutex::new(VERSION.clone()),
            library_write_lock,
        });
        if !start_worker {
            return Ok(service);
        }
        // The worker reports through a weak reference so that service and
        // queue do not keep each other alive.
        let weak = Arc::downgrade(&service);
        service.queue.set_sink(Arc::new(move |topic, payload| {
            if let Some(service) = weak.upgrade() {
                service.handle_event(topic, payload);
            }
        }));
        let interrupted = service.db.requeue_interrupted()?;
        if !interrupted.is_empty() {
            log::info!("re-queued {} interrupted download(s)", interrupted.len());
            for job in &interrupted {
                service.emit(
                    JOBS_UPDATED,
                    &serde_json::to_string(job).unwrap_or_default(),
                );
            }
            service.queue.wake();
        }
        Ok(service)
    }

    pub fn paths(&self) -> &AppPaths {
        &self.paths
    }

    /// Where to deliver events for the window.
    pub fn set_adapter(&self, sink: EventSink) {
        *self.adapter.lock().expect("lock") = Some(sink);
    }

    pub fn set_hooks(&self, hooks: Hooks) {
        *self.hooks.lock().expect("lock") = hooks;
    }

    /// The Tauri package version overrides the core crate's.
    pub fn set_version(&self, version: String) {
        *self.version.lock().expect("lock") = version;
    }

    /// A stream of `(topic, JSON payload)` events for native messaging.
    pub fn subscribe(&self) -> broadcast::Receiver<(String, String)> {
        self.events.subscribe()
    }

    /// A sink that hands events to the browsers and the window, for threads
    /// that must not keep the service alive.
    fn event_relay(&self) -> impl Fn(&str, &str) + Send + 'static {
        let events = self.events.clone();
        let adapter = self.adapter.lock().expect("lock").clone();
        move |topic: &str, payload: &str| {
            let _ = events.send((topic.to_string(), payload.to_string()));
            if let Some(adapter) = &adapter {
                adapter(topic, payload);
            }
        }
    }

    /// Fans one event out to everyone listening.
    pub fn handle_event(&self, topic: &str, payload: &str) {
        self.event_relay()(topic, payload);
        if topic == JOBS_UPDATED {
            if let Ok(job) = serde_json::from_str::<Job>(payload) {
                if matches!(job.status, JobStatus::Done | JobStatus::Failed) {
                    let notify = self.hooks.lock().expect("lock").job_finished.clone();
                    if let (Some(notify), true) = (notify, self.settings.get().notifications) {
                        notify(&job);
                    }
                }
            }
        }
    }

    fn emit(&self, topic: &str, payload: &str) {
        self.handle_event(topic, payload);
    }

    fn emit_job(&self, job: &Job) -> Result<()> {
        self.emit(JOBS_UPDATED, &serde_json::to_string(job)?);
        Ok(())
    }

    // -- Overview ----------------------------------------------------------

    pub fn app_info(&self) -> AppInfo {
        let backdrop = if accent::supports_mica() {
            Backdrop::Mica
        } else if accent::supports_acrylic() {
            Backdrop::Acrylic
        } else {
            Backdrop::None
        };
        AppInfo {
            version: self.version.lock().expect("lock").clone(),
            dev: is_dev_build(),
            data_dir: display(&self.paths.local),
            config_dir: display(&self.paths.roaming),
            accent: accent::system_accent(),
            backdrop,
        }
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        Ok(Snapshot {
            app: self.app_info(),
            settings: self.settings.get(),
            engine: self.engine.status(),
            registration: self.registration_status(),
            active_jobs: self.db.active_count()?,
        })
    }

    // -- Starting downloads --------------------------------------------------

    /// What a link is: a video, a playlist, or a video with the playlist the
    /// link names as well.
    pub fn probe(&self, url: &str) -> Result<ProbeResult> {
        let url = validate_http_url(url)?;
        self.engine.resolve()?.lookup(&url, MAX_PLAYLIST_ENTRIES)
    }

    /// Videos of a song, for finding whom it was originally by: what YouTube
    /// finds for the title, each with the artist its title or channel names.
    pub fn find_original_artists(&self, title: &str) -> Result<Vec<OriginalArtistCandidate>> {
        let title = collapse_ws(title);
        if title.is_empty() {
            return Err(Error::invalid_request(
                "Name the song to look for its original artist.",
            ));
        }
        self.engine
            .resolve()?
            .search(&title, ORIGINAL_ARTIST_CANDIDATES)
    }

    fn library(&self) -> Result<Library> {
        let dir = self
            .settings
            .get()
            .library_dir
            .ok_or_else(|| Error::unavailable("Choose a music folder in Settings first."))?;
        Ok(Library::new(dir))
    }

    /// Queues single videos. Tags the caller confirmed are used as they are;
    /// without tags, the worker works them out from the video's metadata.
    /// What the caller says about a track being a cover wins over what the
    /// titles say; without a word from it, they decide.
    pub fn enqueue(&self, items: &[EnqueueItem], source: JobSource) -> Result<Vec<Job>> {
        let drafts = items
            .iter()
            .take(MAX_PLAYLIST_ENTRIES)
            .map(|item| {
                let mut job = self.draft(&item.url, item.track.as_ref(), source)?;
                let cover = item.cover.as_ref().map(CoverMark::normalized);
                if let Some(mark) = &cover {
                    mark.validate()?;
                }
                job.cover_mark = cover;
                // What the caller already knows about the video is kept for
                // display, and spares the worker a lookup of its own.
                job.title = item.title.clone().unwrap_or_default();
                job.thumbnail = item.thumbnail.clone();
                job.duration_sec = item.duration_sec;
                // The hint follows from the mark and the titles, both now set.
                job.refresh_cover();
                Ok(job)
            })
            .collect::<Result<Vec<_>>>()?;
        self.enqueue_drafts(drafts, None)
    }

    /// Queues the videos of a playlist as individual jobs that share a batch.
    /// Entries that come with tags were seen by the user and are used as they
    /// are; for the others the worker works the tags out before downloading.
    pub fn enqueue_playlist(
        &self,
        title: &str,
        entries: &[PlaylistEntry],
        source: JobSource,
    ) -> Result<Vec<Job>> {
        let drafts = entries
            .iter()
            .take(MAX_PLAYLIST_ENTRIES)
            .map(|entry| {
                let (track, confirmed) = entry_tags(entry);
                let mut job = self.draft(&entry.url, confirmed.then_some(&track), source)?;
                if !confirmed {
                    job.track = track;
                }
                job.title = entry.title.clone();
                Ok(job)
            })
            .collect::<Result<Vec<_>>>()?;
        self.enqueue_drafts(drafts, Some(title))
    }

    /// A job for one video, with its address and tags checked. Not saved yet.
    fn draft(&self, raw_url: &str, track: Option<&TrackMeta>, source: JobSource) -> Result<Job> {
        let url = validate_http_url(raw_url)?;
        let mut job = Job::new(url.clone(), source);
        job.video_id = video_id_of(&url);
        if let Some(track) = track {
            let track = track.normalized();
            track.validate()?;
            job.track = track;
            job.probe_pending = false;
        }
        Ok(job)
    }

    /// Saves new jobs, skipping videos that are already waiting.
    fn enqueue_drafts(&self, drafts: Vec<Job>, batch: Option<&str>) -> Result<Vec<Job>> {
        self.library()?;
        self.engine.resolve()?;

        let batch_id = batch.map(|_| uuid::Uuid::new_v4().to_string());
        let mut jobs = Vec::new();
        let mut added = false;
        for mut draft in drafts {
            // A video already waiting is not queued twice.
            if let Some(existing) = self.db.find_active_by_url(&draft.url)? {
                jobs.push(existing);
                continue;
            }
            if let (Some(id), Some(title)) = (&batch_id, batch) {
                draft.batch_id = Some(id.clone());
                draft.batch_title = Some(title.to_string());
            }
            jobs.push(self.db.insert(&draft)?);
            added = true;
        }
        if added {
            self.queue.wake();
            self.emit(JOBS_CHANGED, "");
        }
        Ok(jobs)
    }

    // -- Following downloads -------------------------------------------------

    pub fn jobs(&self, filter: JobFilter, limit: usize) -> Result<Vec<Job>> {
        self.db.list(filter, limit.clamp(1, 500))
    }

    pub fn jobs_by_ids(&self, ids: &[i64]) -> Result<Vec<Job>> {
        self.db
            .get_many(&ids.iter().copied().take(500).collect::<Vec<_>>())
    }

    /// What became of each of these videos, for the browser extension: the
    /// job waiting or running for it, if any, and the newest download whose
    /// file is still in the music folder. A download whose file has been
    /// deleted or moved out since does not count.
    pub fn history(&self, urls: &[String]) -> Result<Vec<Job>> {
        let mut video_ids = Vec::new();
        let mut addresses = Vec::new();
        for raw in urls.iter().take(MAX_PLAYLIST_ENTRIES) {
            let url = validate_http_url(raw)?;
            let id = video_id_of(&url);
            if !id.is_empty() {
                video_ids.push(id);
            }
            addresses.push(url);
        }
        video_ids.sort_unstable();
        video_ids.dedup();
        addresses.sort_unstable();
        addresses.dedup();

        let library = self.library().ok();
        let mut jobs = self.db.newest_per_video(&video_ids, &addresses)?;
        jobs.retain(|job| {
            job.status != JobStatus::Done
                || library.as_ref().is_some_and(|library| {
                    job.file_path
                        .as_deref()
                        .and_then(|file| library.resolve(file).ok())
                        .is_some_and(|path| path.exists())
                })
        });
        Ok(jobs)
    }

    pub fn job(&self, id: i64) -> Result<Job> {
        self.db
            .get(id)?
            .ok_or_else(|| Error::not_found("That download is no longer in the list."))
    }

    pub fn cancel(&self, id: i64) -> Result<Job> {
        let mut job = self.job(id)?;
        match job.status {
            JobStatus::Queued => {
                job.set_status(JobStatus::Cancelled);
                self.db.update(&job)?;
                self.emit_job(&job)?;
            }
            status if status.is_active() => {
                self.queue.cancel_running(id);
            }
            _ => {}
        }
        Ok(job)
    }

    pub fn retry(&self, id: i64) -> Result<Job> {
        let mut job = self.job(id)?;
        if job.status.is_active() {
            return Err(Error::invalid_request(
                "That download is still in the queue.",
            ));
        }
        job.set_status(JobStatus::Queued);
        job.finished_at = None;
        job.progress = 0.0;
        job.file_path = None;
        self.db.update(&job)?;
        self.queue.wake();
        self.emit_job(&job)?;
        self.emit(JOBS_CHANGED, "");
        Ok(job)
    }

    pub fn remove(&self, id: i64, delete_file: bool) -> Result<()> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let job = self.job(id)?;
        if job.status.is_active() {
            return Err(Error::invalid_request(
                "Cancel the download before removing it.",
            ));
        }
        if delete_file {
            if let (Some(file), Ok(library)) = (job.file_path.as_deref(), self.library()) {
                if let Ok(path) = library.resolve(file) {
                    if fs::remove_file(&path).is_ok() {
                        crate::library::prune_empty_folders(
                            &library.root,
                            path.parent().unwrap_or(&path),
                        );
                    }
                }
            }
        }
        self.db.delete(id)?;
        self.emit(JOBS_CHANGED, "");
        Ok(())
    }

    pub fn clear_history(&self) -> Result<usize> {
        let removed = self.db.clear_finished()?;
        if removed > 0 {
            self.emit(JOBS_CHANGED, "");
        }
        Ok(removed)
    }

    // -- Settings -------------------------------------------------------------

    pub fn settings(&self) -> Settings {
        self.settings.get()
    }

    pub fn save_settings(&self, next: Settings) -> Result<Settings> {
        let previous = self.settings.get();
        let saved = self.settings.update(next)?;
        self.emit(
            SETTINGS_CHANGED,
            &serde_json::to_string(&saved).unwrap_or_default(),
        );
        if saved.auto_register_host && saved.chrome_extension_ids != previous.chrome_extension_ids {
            let _ = self.register_browser_integration();
        }
        Ok(saved)
    }

    // -- Engine ----------------------------------------------------------------

    pub fn engine_status(&self) -> EngineStatus {
        self.engine.status()
    }

    /// Starts installing a component in the background; progress arrives as
    /// `engine://progress` events.
    pub fn engine_install(&self, kind: EngineKind) -> Result<()> {
        if self.engine.status().busy.is_some() {
            return Err(Error::unavailable(
                "Another engine download is already running.",
            ));
        }
        let engine = Arc::clone(&self.engine);
        let relay = self.event_relay();
        thread::Builder::new()
            .name(format!("ritsu-install-{kind:?}").to_ascii_lowercase())
            .spawn(move || {
                let outcome = engine.install(kind, &|progress| {
                    if let Ok(json) = serde_json::to_string(&progress) {
                        relay(ENGINE_PROGRESS, &json);
                    }
                });
                if let Err(error) = outcome {
                    log::error!("installing {} failed: {}", kind.label(), error.message);
                }
            })
            .map_err(|error| Error::internal(format!("Could not start the download: {error}")))?;
        Ok(())
    }

    pub fn engine_check_updates(&self) -> Result<Option<String>> {
        self.engine.check_update()
    }

    // -- Library ----------------------------------------------------------------

    pub fn library_scan(&self) -> Result<LibraryTree> {
        // Scanning also restores what an interrupted reordering left parked,
        // so it takes the write lock with the renames it guards.
        let _guard = self.library_write_lock.lock().expect("library write lock");
        self.library()?.scan()
    }

    pub fn library_album(&self, folder: &str) -> Result<AlbumDetail> {
        self.library()?.album(folder)
    }

    pub fn library_cover(&self, file: &str) -> Result<Option<String>> {
        self.library()?.cover(file)
    }

    /// Gives a track, or a whole album, a new cover.
    pub fn library_set_cover(&self, target: &CoverTarget, source: &CoverSource) -> Result<usize> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let also_save_file = self.settings.get().save_album_art_file;
        self.library()?.set_cover(target, source, also_save_file)
    }

    /// Changes an album's tags for all of its tracks.
    pub fn library_edit_album(&self, folder: &str, patch: &AlbumPatch) -> Result<AlbumEdit> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let template = self.settings.get().layout_template;
        let rewritten = self.library()?.edit_album(folder, patch, &template)?;
        for entry in &rewritten {
            self.db.retarget(&entry.old_path, &entry.new_path)?;
        }
        let album_path = rewritten
            .first()
            .and_then(|entry| entry.new_path.rsplit_once('/'))
            .map(|(dir, _)| dir.to_string())
            .unwrap_or_default();
        Ok(AlbumEdit {
            files: rewritten.len(),
            album_path,
        })
    }

    /// Numbers an album's tracks in a new order, 1 onward. Returns where
    /// each file came from and ended up, in the new order. A rename that
    /// cannot be done is reported, but the history of the ones that moved —
    /// and of the one parked beside its old name — still follows them.
    pub fn library_reorder(&self, folder: &str, order: &[String]) -> Result<Vec<Rewritten>> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let template = self.settings.get().layout_template;
        let outcome = self.library()?.reorder(folder, order, &template)?;
        // Renames can trade places, so the history is moved in one pass —
        // before the failure is reported, so that it stays consistent with
        // the files that did move.
        let renames = outcome
            .rewritten
            .iter()
            .chain(outcome.misplaced.iter())
            .map(|entry| (entry.old_path.clone(), entry.new_path.clone()));
        self.db.retarget_all(&renames.collect::<Vec<_>>())?;
        if outcome.failed_renames > 0 {
            return Err(Error::internal(format!(
                "The tracks were renumbered, but {} file(s) could not be renamed; \
                 the rest are in their new order",
                outcome.failed_renames
            )));
        }
        Ok(outcome.rewritten)
    }

    /// Rewrites one file's tags. `mark` says whether the track is a cover;
    /// left out, the file keeps what it says already.
    pub fn library_write_tags(
        &self,
        file: &str,
        meta: &TrackMeta,
        mark: Option<&CoverMark>,
    ) -> Result<Rewritten> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let template = self.settings.get().layout_template;
        let rewritten = self
            .library()?
            .write_tags(file, &meta.normalized(), &template, mark)?;
        if rewritten.old_path != rewritten.new_path {
            self.db.retarget(&rewritten.old_path, &rewritten.new_path)?;
        }
        Ok(rewritten)
    }

    /// Marks the tracks whose title says they are covers: in one folder, or
    /// in the whole library when no folder is given. The video title a track
    /// was downloaded from is read from the history, so that a "(Cover)" the
    /// title was cleaned of is still found.
    pub fn library_mark_covers(&self, folder: Option<&str>) -> Result<CoverSweep> {
        let _guard = self.library_write_lock.lock().expect("library write lock");
        let titles = self.db.source_titles()?;
        self.library()?.mark_covers(folder, &titles)
    }

    pub fn open_file(&self, file: &str) -> Result<()> {
        let path = self.library()?.resolve(file)?;
        shell::open_in_default_app(&path)
    }

    pub fn reveal_file(&self, file: &str) -> Result<()> {
        let path = self.library()?.resolve(file)?;
        shell::reveal_in_explorer(&path)
    }

    pub fn open_library_folder(&self) -> Result<()> {
        let root = self.library()?.root;
        if !root.is_dir() {
            return Err(Error::not_found(
                "The music folder does not exist any more.",
            ));
        }
        shell::open_in_default_app(&root)
    }

    // -- Browser integration ------------------------------------------------------

    /// Chrome extension ids allowed to talk to the app: the development id
    /// pinned in the repo plus any the user added.
    fn chrome_ids(&self) -> Vec<String> {
        let mut ids = vec![IDS.chrome_dev_extension_id.clone()];
        ids.extend(self.settings.get().chrome_extension_ids);
        ids
    }

    pub fn registration_status(&self) -> RegistrationStatus {
        registration::status(
            &self.paths.host_manifest_dir(),
            &current_exe(),
            &self.chrome_ids(),
        )
    }

    pub fn register_browser_integration(&self) -> Result<RegistrationStatus> {
        registration::register(
            &self.paths.host_manifest_dir(),
            &current_exe(),
            &self.chrome_ids(),
        )
    }

    pub fn unregister_browser_integration(&self) -> Result<()> {
        registration::unregister(&self.paths.host_manifest_dir())
    }

    pub fn request_show_window(&self) {
        let show = self.hooks.lock().expect("lock").show_window.clone();
        if let Some(show) = show {
            show();
        }
    }

    // -- Native messaging ---------------------------------------------------------

    /// Runs one request from the browser extension. The result is the
    /// response's `data`.
    pub fn handle_native(&self, request: NativeRequest) -> Result<serde_json::Value> {
        match request {
            NativeRequest::Ping { .. } => Ok(serde_json::json!({
                "version": *self.version.lock().expect("lock"),
                "accent": accent::system_accent(),
                "dev": is_dev_build(),
            })),
            NativeRequest::Probe { url, .. } => Ok(serde_json::to_value(self.probe(&url)?)?),
            NativeRequest::Enqueue { items, .. } => Ok(serde_json::to_value(
                self.enqueue(&items, JobSource::Extension)?,
            )?),
            NativeRequest::Jobs { ids, .. } => Ok(serde_json::to_value(self.jobs_by_ids(&ids)?)?),
            NativeRequest::History { urls, .. } => Ok(serde_json::to_value(self.history(&urls)?)?),
            NativeRequest::Cancel { job_id, .. } => Ok(serde_json::to_value(self.cancel(job_id)?)?),
            NativeRequest::FindOriginal { title, .. } => {
                Ok(serde_json::to_value(self.find_original_artists(&title)?)?)
            }
            NativeRequest::Show { .. } => {
                self.request_show_window();
                Ok(serde_json::Value::Null)
            }
        }
    }
}

/// What came of editing an album.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumEdit {
    /// How many tracks were updated.
    pub files: usize,
    /// The album's folder afterwards, relative to the library, in case the
    /// tracks were re-filed under another name.
    pub album_path: String,
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    /// A service on throw-away folders, with its worker left stopped so the
    /// queue stays exactly as a test arranges it.
    fn service() -> Arc<Service> {
        let dir = TempDir::new().unwrap();
        let paths = AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        };
        // The folders outlive `dir` for the life of the test process.
        std::mem::forget(dir);
        Service::idle(paths).unwrap()
    }

    fn item(url: &str) -> EnqueueItem {
        EnqueueItem {
            url: url.into(),
            track: None,
            cover: None,
            title: None,
            thumbnail: None,
            duration_sec: None,
        }
    }

    /// A service with a music folder and an engine the queue will accept.
    fn ready() -> Arc<Service> {
        let service = service();
        service
            .save_settings(Settings {
                library_dir: Some("C:/Music".into()),
                ..Settings::default()
            })
            .unwrap();
        // The queue checks its engine before it takes an entry; the test's
        // stand-in files are never run, as nothing reaches downloading here.
        let engine = service.paths().engine_dir();
        fs::create_dir_all(engine.join("ffmpeg")).unwrap();
        fs::write(engine.join("yt-dlp.exe"), b"").unwrap();
        fs::write(engine.join("ffmpeg").join("ffmpeg.exe"), b"").unwrap();
        service
    }

    #[test]
    fn what_the_caller_says_about_a_cover_wins_over_the_titles() {
        let service = ready();
        let mark = CoverMark {
            is_cover: true,
            original_artist: " The Rolling Stones ".into(),
        };
        let jobs = service
            .enqueue(
                &[
                    EnqueueItem {
                        url: "https://youtu.be/abc".into(),
                        track: None,
                        cover: Some(mark.clone()),
                        title: Some("Alohaii - Here We Go (The Beatles cover)".into()),
                        thumbnail: None,
                        duration_sec: None,
                    },
                    EnqueueItem {
                        url: "https://youtu.be/def".into(),
                        track: None,
                        cover: Some(CoverMark::default()),
                        title: Some("Alohaii - Here We Go (The Beatles cover)".into()),
                        thumbnail: None,
                        duration_sec: None,
                    },
                    EnqueueItem {
                        url: "https://youtu.be/ghi".into(),
                        track: None,
                        cover: None,
                        title: Some("Alohaii - Here We Go (The Beatles cover)".into()),
                        thumbnail: None,
                        duration_sec: None,
                    },
                ],
                JobSource::Extension,
            )
            .unwrap();
        // Confirmed, and kept tidy.
        assert_eq!(jobs[0].cover_mark, Some(mark.normalized()));
        assert_eq!(
            jobs[0].cover,
            Some(crate::model::CoverHint {
                original_artist: Some("The Rolling Stones".into())
            })
        );
        // Said outright not to be a cover, whatever the title says.
        assert_eq!(jobs[1].cover_mark, Some(CoverMark::default()));
        assert_eq!(jobs[1].cover, None);
        // Nothing said: the titles decide, as before.
        assert_eq!(jobs[2].cover_mark, None);
        assert_eq!(
            jobs[2].cover,
            Some(crate::model::CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        // And it survives a read from the database.
        let again = service.jobs_by_ids(&[jobs[0].id]).unwrap();
        assert_eq!(again[0].cover_mark, jobs[0].cover_mark);
    }

    #[test]
    fn an_original_artist_too_long_to_write_is_refused() {
        let service = ready();
        let error = service
            .enqueue(
                &[EnqueueItem {
                    url: "https://youtu.be/abc".into(),
                    track: None,
                    cover: Some(CoverMark {
                        is_cover: true,
                        original_artist: "x".repeat(501),
                    }),
                    title: None,
                    thumbnail: None,
                    duration_sec: None,
                }],
                JobSource::Extension,
            )
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::InvalidRequest);
    }

    #[test]
    fn an_unconfirmed_playlist_entry_keeps_its_lookup() {
        let service = service();
        service
            .save_settings(Settings {
                library_dir: Some("C:/Music".into()),
                ..Settings::default()
            })
            .unwrap();
        let engine = service.paths().engine_dir();
        fs::create_dir_all(engine.join("ffmpeg")).unwrap();
        fs::write(engine.join("yt-dlp.exe"), b"").unwrap();
        fs::write(engine.join("ffmpeg").join("ffmpeg.exe"), b"").unwrap();

        let mut entry = PlaylistEntry {
            url: "https://youtu.be/abc".into(),
            title: "Alohaii - Here We Go [MV]".into(),
            channel: Some("Alohaii".into()),
            duration_sec: Some(189),
            track: TrackMeta::pending(),
            cover: None,
        };
        // A cleared title marks the entry as not seen by anyone.
        entry.track.title.clear();
        let jobs = service
            .enqueue_playlist("Virtual Paradise", &[entry], JobSource::App)
            .unwrap();
        let job = jobs.first().unwrap();
        // The tags are what the title says, and the worker looks the video up
        // before downloading, which is where the real metadata comes from.
        assert!(job.probe_pending);
        assert_eq!(job.track.title, "Here We Go");
        assert_eq!(job.track.artist, "Alohaii");
    }

    #[test]
    fn a_reorder_through_the_service_moves_the_history_with_the_files() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library_dir = root.join("music").to_string_lossy().into_owned();
        let service = Service::idle(AppPaths {
            roaming: root.join("roaming"),
            local: root.join("local"),
        })
        .unwrap();
        service
            .save_settings(Settings {
                library_dir: Some(library_dir.clone()),
                ..Settings::default()
            })
            .unwrap();
        let write = |name: &str, title: &str, number: u32| {
            let path = root.join(format!("music/Artist/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut frame = vec![0xFF, 0xFB, 0x90, 0x64];
            frame.resize(417, 0);
            fs::write(&path, frame.repeat(4)).unwrap();
            let tags = TrackMeta {
                title: title.into(),
                artist: "Artist".into(),
                album: "Album".into(),
                album_artist: String::new(),
                track_number: Some(number),
                year: None,
                genre: String::new(),
            };
            crate::tags::write(&path, &tags, None, None).unwrap();
            let mut job = Job::new(format!("https://youtu.be/{title}"), JobSource::App);
            job.track.title = title.into();
            job.file_path = Some(format!("Artist/Album/{name}"));
            job.set_status(JobStatus::Done);
            service.db.insert(&job).unwrap()
        };
        let one = write("01 - One.mp3", "One", 1);
        let two = write("02 - Two.mp3", "Two", 2);

        let rewritten = service
            .library_reorder(
                "Artist/Album",
                &[
                    "Artist/Album/02 - Two.mp3".into(),
                    "Artist/Album/01 - One.mp3".into(),
                ],
            )
            .unwrap();
        assert_eq!(rewritten.len(), 2);
        // The history follows the files.
        assert_eq!(
            service.job(one.id).unwrap().file_path.as_deref(),
            Some("Artist/Album/02 - One.mp3")
        );
        assert_eq!(
            service.job(two.id).unwrap().file_path.as_deref(),
            Some("Artist/Album/01 - Two.mp3")
        );
    }

    #[test]
    fn a_confirmed_playlist_entry_is_persisted_final() {
        let service = service();
        service
            .save_settings(Settings {
                library_dir: Some("C:/Music".into()),
                ..Settings::default()
            })
            .unwrap();
        // The queue checks its engine before it takes an entry; the test's
        // stand-in files are never run, as nothing reaches downloading here.
        let engine = service.paths().engine_dir();
        fs::create_dir_all(engine.join("ffmpeg")).unwrap();
        fs::write(engine.join("yt-dlp.exe"), b"").unwrap();
        fs::write(engine.join("ffmpeg").join("ffmpeg.exe"), b"").unwrap();

        let mut entry = PlaylistEntry {
            url: "https://youtu.be/abc".into(),
            title: "Alohaii - Here We Go [MV]".into(),
            channel: Some("Alohaii".into()),
            duration_sec: Some(189),
            track: TrackMeta::pending(),
            cover: None,
        };
        entry.track = TrackMeta {
            title: "Here We Go (feat. kyOresu)".into(),
            artist: "Alohaii, Kyoresu".into(),
            album: "Virtual Paradise".into(),
            album_artist: "Alohaii".into(),
            track_number: Some(1),
            year: Some(2023),
            genre: String::new(),
        };
        let jobs = service
            .enqueue_playlist("Virtual Paradise", &[entry], JobSource::App)
            .unwrap();
        let job = jobs.first().unwrap();
        // Exactly what was reviewed, and no lookup that would overwrite it.
        assert!(!job.probe_pending);
        assert_eq!(job.track.title, "Here We Go (feat. kyOresu)");
        assert_eq!(job.track.album_artist, "Alohaii");
        assert_eq!(job.track.track_number, Some(1));
    }

    #[test]
    fn playlist_entries_seen_by_the_user_are_not_looked_up_again() {
        let mut entry = PlaylistEntry {
            url: "https://youtu.be/abc".into(),
            title: "Alohaii - Here We Go [MV]".into(),
            channel: Some("Alohaii".into()),
            duration_sec: None,
            track: TrackMeta::pending(),
            cover: None,
        };
        // Without tags (or with none worth the name): what the title says, and a lookup before downloading.
        entry.track.title.clear();
        let (tags, confirmed) = entry_tags(&entry);
        assert!(!confirmed);
        assert_eq!(tags.title, "Here We Go");
        assert_eq!(tags.artist, "Alohaii");

        // With tags: exactly those, final.
        entry.track = TrackMeta {
            title: "Here We Go (feat. kyOresu)".into(),
            artist: "Alohaii, Kyoresu".into(),
            album: "Virtual Paradise".into(),
            album_artist: "Alohaii".into(),
            track_number: Some(1),
            year: Some(2023),
            genre: String::new(),
        };
        let (tags, confirmed) = entry_tags(&entry);
        assert!(confirmed);
        assert_eq!(tags, entry.track);
    }

    #[test]
    fn enqueue_needs_a_music_folder_and_valid_links() {
        let service = service();
        let error = service
            .enqueue(&[item("https://youtu.be/abc")], JobSource::App)
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::Unavailable);

        service
            .save_settings(Settings {
                library_dir: Some("C:/Music".into()),
                ..Settings::default()
            })
            .unwrap();
        let error = service
            .enqueue(&[item("file:///C:/Windows/notepad.exe")], JobSource::App)
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::InvalidUrl);
    }

    #[test]
    fn unknown_jobs_are_reported_as_not_found() {
        let service = service();
        let error = service.job(42).unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::NotFound);
        assert!(service.remove(42, false).is_err());
        assert_eq!(service.clear_history().unwrap(), 0);
    }

    #[test]
    fn cancel_and_retry_only_touch_idle_jobs() {
        let service = service();
        let mut job = Job::new("https://youtu.be/abc", JobSource::App);
        job.set_status(JobStatus::Cancelled);
        let job = service.db.insert(&job).unwrap();
        // Cancelling a finished job leaves it alone.
        assert_eq!(service.cancel(job.id).unwrap().status, JobStatus::Cancelled);

        let retried = service.retry(job.id).unwrap();
        assert_eq!(retried.status, JobStatus::Queued);
        assert!(retried.finished_at.is_none());
        // A queued job is active, so it cannot be retried again.
        assert!(service.retry(job.id).is_err());
        assert!(service.remove(job.id, false).is_err());
    }

    #[test]
    fn native_requests_are_answered() {
        let service = service();
        let pong = service
            .handle_native(NativeRequest::Ping { id: 1 })
            .unwrap();
        assert!(pong["version"].is_string());
        assert_eq!(pong["dev"], is_dev_build());

        let jobs = service
            .handle_native(NativeRequest::Jobs {
                id: 2,
                ids: vec![1, 2],
            })
            .unwrap();
        assert_eq!(jobs.as_array().unwrap().len(), 0);

        let history = service
            .handle_native(NativeRequest::History {
                id: 4,
                urls: vec!["https://youtu.be/abc".into()],
            })
            .unwrap();
        assert_eq!(history.as_array().unwrap().len(), 0);

        let error = service
            .handle_native(NativeRequest::Cancel { id: 3, job_id: 99 })
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::NotFound);
    }

    #[test]
    fn history_counts_a_download_while_its_file_is_there() {
        let service = service();
        let music = TempDir::new().unwrap();
        std::fs::create_dir_all(music.path().join("Artist/Album")).unwrap();
        std::fs::write(music.path().join("Artist/Album/01 - Song.mp3"), b"ID3").unwrap();
        service
            .save_settings(Settings {
                library_dir: Some(music.path().to_string_lossy().into_owned()),
                ..Settings::default()
            })
            .unwrap();

        let video = |url: &str, id: &str| {
            let mut job = Job::new(url, JobSource::Extension);
            job.video_id = id.into();
            job
        };
        let mut kept = video("https://youtu.be/abc", "abc");
        kept.file_path = Some("Artist/Album/01 - Song.mp3".into());
        kept.set_status(JobStatus::Done);
        let kept = service.db.insert(&kept).unwrap();

        // Its file was deleted from the library since.
        let mut gone = video("https://youtu.be/def", "def");
        gone.file_path = Some("Artist/Album/Deleted.mp3".into());
        gone.set_status(JobStatus::Done);
        service.db.insert(&gone).unwrap();

        // Not downloaded before, but waiting right now.
        let waiting = service
            .db
            .insert(&video("https://www.youtube.com/shorts/ghi", "ghi"))
            .unwrap();

        // Asked through other spellings of the same links.
        let found = service
            .history(&[
                "https://www.youtube.com/watch?v=abc&t=10s".into(),
                "https://youtu.be/def".into(),
                "https://youtu.be/ghi".into(),
            ])
            .unwrap();
        let mut ids: Vec<i64> = found.iter().map(|job| job.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![kept.id, waiting.id]);

        let error = service
            .history(&["file:///C:/Windows/notepad.exe".into()])
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::InvalidUrl);
    }

    #[test]
    fn history_names_no_library_without_a_music_folder() {
        // Nothing can be in a folder that was never chosen, whatever the
        // list says; a download still waiting is still worth following.
        let service = service();
        let mut saved = Job::new("https://youtu.be/abc", JobSource::Extension);
        saved.video_id = "abc".into();
        saved.file_path = Some("Artist/Album/01 - Song.mp3".into());
        saved.set_status(JobStatus::Done);
        service.db.insert(&saved).unwrap();
        let mut waiting = Job::new("https://www.youtube.com/shorts/abc", JobSource::Extension);
        waiting.video_id = "abc".into();
        let waiting = service.db.insert(&waiting).unwrap();

        let found = service.history(&["https://youtu.be/abc".into()]).unwrap();
        assert_eq!(
            found.iter().map(|job| job.id).collect::<Vec<_>>(),
            vec![waiting.id]
        );
    }
}
