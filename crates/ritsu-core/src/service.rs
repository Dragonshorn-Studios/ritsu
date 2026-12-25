//! The use-cases both frontends share.
//!
//! The Tauri commands (desktop window) and the native messaging server
//! (browser extension) are thin adapters over this one type, so a download
//! started from the browser behaves exactly like one started in the app.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::SystemTime;

use serde::Serialize;
use tokio::sync::broadcast;
use url::Url;

use crate::accent;
use crate::config::{ConfigStore, Settings};
use crate::covers::{CoverSource, CoverTarget};
use crate::db::{Db, JobFilter};
use crate::engine::{EngineKind, EngineManager, EngineStatus};
use crate::error::{Error, ErrorCode, Result};
use crate::events::{EventSink, ENGINE_PROGRESS, JOBS_CHANGED, JOBS_UPDATED, SETTINGS_CHANGED};
use crate::ids::{IDS, VERSION};
use crate::library::{AlbumDetail, AlbumPatch, CoverSweep, Library, LibraryTree, Rewritten};
use crate::mediamonkey::{self, MediaMonkey};
use crate::metadata;
use crate::model::{
    EnqueueItem, FileLocation, Job, JobSource, JobStatus, NativeRequest, OriginalArtistCandidate,
    PlaylistEntry, ProbeResult, TrackMeta,
};
use crate::musicbrainz::{self, Lookup, ReleaseDetails, TrackMatch};
use crate::paths::{is_dev_build, AppPaths};
use crate::queue::{Queue, A_LIST_NOT_A_TRACK};
use crate::registration::{self, RegistrationStatus};
use crate::shell;
use crate::tags::CoverMark;
use crate::util::{
    collapse_ws, is_soundcloud_short_link, soundcloud_address, validate_http_url, youtube_video_id,
    SITES,
};

/// Cap on how many tracks one playlist enqueue submits.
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

/// The address a track is known by, and a job is kept under: a SoundCloud
/// one in its one spelling, so that a link with the `?in=` or the `utm_` of a
/// share finds the same download as a clean one; any other as it was given.
fn address_of(raw_url: &str) -> Result<String> {
    let url = validate_http_url(raw_url)?;
    let one = Url::parse(&url)
        .ok()
        .and_then(|parsed| soundcloud_address(&parsed));
    Ok(one.unwrap_or(url))
}

/// The address a job is kept under, as [`address_of`] has it; but a SoundCloud
/// short link says nothing of the track until it is followed, so `follow`
/// follows it, and the track's own address is the job's from the first
/// moment. Left to the worker, it would be put there only when the download
/// begins, and a second asking for the same link in the meantime would find
/// nothing waiting under that spelling, and download the track again. Any
/// other link is not followed, as its one spelling is had from the link
/// itself. A short link that leads to a list is refused, as a link queued as
/// a track that leads to one is.
fn address_following(
    raw_url: &str,
    follow: impl FnOnce(&str) -> Result<ProbeResult>,
) -> Result<String> {
    let url = address_of(raw_url)?;
    if !Url::parse(&url).is_ok_and(|parsed| is_soundcloud_short_link(&parsed)) {
        return Ok(url);
    }
    match follow(&url)? {
        ProbeResult::Track { url, .. } => Ok(url),
        _ => Err(Error::invalid_request(A_LIST_NOT_A_TRACK)),
    }
}

/// Where a download's album cover is, when the one queuing it says. The app
/// fetches it, so it may only be where the app's own lookups found it.
fn cover_address_of(address: Option<&str>) -> Result<Option<String>> {
    match address {
        None => Ok(None),
        Some(address) if musicbrainz::is_cover_address(address) => Ok(Some(address.to_string())),
        Some(_) => Err(Error::invalid_request(
            "An album cover can only come from the Cover Art Archive.",
        )),
    }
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
    /// The player's library, when its player is on this machine: what to ask
    /// for a file that has left the music folder.
    player_database: Mutex<Option<PathBuf>>,
    /// What was last read of it, for as long as its database stays as it is.
    player_read: Mutex<Option<PlayerRead>>,
    /// Where the window was last told each finished download's file is, so
    /// that it is told when that changes, and only then.
    told: Mutex<HashMap<i64, FileLocation>>,
}

/// The player's library as it was last read, kept while its database stays
/// as it is: a read costs a copy of the database and a look through every
/// track, and a look for files may come with every focus of the window.
struct PlayerRead {
    /// When its database was last written, and how long it is.
    state: (SystemTime, u64),
    library: Arc<MediaMonkey>,
}

/// What there is to ask for files that left the music folder.
enum Player {
    /// No player on this machine.
    Absent,
    /// There, but not to be read just now.
    Unreadable,
    Read(Arc<MediaMonkey>),
}

/// The files that finished downloads are recorded at, each with the download
/// it belongs to: one download's file is never taken for another's, however
/// alike the two look.
#[derive(Default)]
struct Owners {
    files: HashMap<String, i64>,
}

impl Owners {
    /// From the records as they stand. A library resolves the paths that are
    /// kept relative to the music folder.
    fn of(jobs: &[Job], library: Option<&Library>) -> Self {
        let mut owners = Self::default();
        for job in jobs {
            if let (Some(file), Some(library)) = (&job.file_path, library) {
                if let Ok(absolute) = library.resolve(file) {
                    owners.claim(&absolute, job.id);
                }
            }
            if let Some(moved) = &job.moved_to {
                owners.claim(Path::new(moved), job.id);
            }
        }
        owners
    }

    /// Says that the download `id` has its file at `path`.
    fn claim(&mut self, path: &Path, id: i64) {
        self.files.entry(told_apart(path)).or_insert(id);
    }

    /// Whether the file at `path` belongs to a download other than `job`.
    fn other_than(&self, job: &Job, path: &Path) -> bool {
        self.files
            .get(&told_apart(path))
            .is_some_and(|owner| *owner != job.id)
    }
}

/// A path as it is told by, whatever its case, the slash it was joined with,
/// or a prefix that only says it is spelled out in full.
fn told_apart(path: &Path) -> String {
    let text = path.to_string_lossy();
    let text = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    text.replace('/', "\\").to_lowercase()
}

/// What came of bringing a finished download's record up to date.
#[derive(Debug, PartialEq, Eq)]
enum Look {
    /// Its record changed.
    Changed,
    /// Its record says what it said.
    Same,
    /// It is no longer a finished download: begun again or removed while it
    /// was being looked for.
    Gone,
}

/// Where a look for a download's file found it.
enum Found {
    /// In the music folder, at a path relative to it.
    Home(String),
    /// Somewhere else, as an absolute path.
    Elsewhere(String),
    Nowhere,
}

/// What the player's library answered.
enum Asked {
    Here(PathBuf),
    /// It does not have the file.
    Nowhere,
    /// It could not be asked just now.
    Unanswered,
}

fn display(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("ritsu.exe"))
}

impl Service {
    pub fn init(paths: AppPaths) -> Result<Arc<Self>> {
        let service = Self::build(paths, true)?;
        // Only the app asks a player where its files went; tests say so
        // themselves, so that what is on the machine running them is no part
        // of what they expect.
        *service.player_database.lock().expect("lock") = mediamonkey::database_path();
        Ok(service)
    }

    /// The same service without its background worker, for tests that need
    /// the queue to stay still.
    #[cfg(test)]
    pub(crate) fn idle(paths: AppPaths) -> Result<Arc<Self>> {
        Self::build(paths, false)
    }

    /// Says where the player's library is, for tests; `None` for none.
    #[cfg(test)]
    pub(crate) fn set_player_database(&self, database: Option<PathBuf>) {
        *self.player_database.lock().expect("lock") = database;
        self.player_read.lock().expect("lock").take();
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
            player_database: Mutex::new(None),
            player_read: Mutex::new(None),
            told: Mutex::new(HashMap::new()),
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
        // Downloads from before files said which video they came from learn
        // it now, in the background: it takes a moment per file, and nothing
        // waits for it.
        let marker = Arc::clone(&service);
        if let Err(error) = thread::Builder::new()
            .name("ritsu-sources".into())
            .spawn(move || marker.mark_sources())
        {
            log::warn!("could not start recording where downloads came from: {error}");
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

    /// The tracks MusicBrainz holds that may be this one, the ones that say
    /// most about them first. The video's length, when it is known, tells one
    /// recording of a song from another.
    pub fn lookup_track(
        &self,
        title: &str,
        artist: Option<&str>,
        duration_sec: Option<u64>,
    ) -> Result<Vec<TrackMatch>> {
        Lookup::new(&self.version.lock().expect("lock"))?.search(title, artist, duration_sec)
    }

    /// What the album of a match says about itself: its artists, its genres
    /// and its cover.
    pub fn lookup_release(
        &self,
        release_id: &str,
        release_group_id: Option<&str>,
    ) -> Result<ReleaseDetails> {
        Lookup::new(&self.version.lock().expect("lock"))?.release(release_id, release_group_id)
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
    /// titles say; without a word from it, they decide. An item sent with no
    /// address is left out, as one of a listing's tracks that cannot be had
    /// comes from a caller that strips the reason. A SoundCloud short link is
    /// followed first, at the cost of asking the engine, so that the job is
    /// known by the track's own address from the start.
    pub fn enqueue(&self, items: &[EnqueueItem], source: JobSource) -> Result<Vec<Job>> {
        let drafts = items
            .iter()
            .take(MAX_PLAYLIST_ENTRIES)
            .filter(|item| {
                let addressless = item.url.trim().is_empty();
                if addressless {
                    log::info!("an item was sent to be queued with no address; it is left out");
                }
                !addressless
            })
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
                job.cover_url = cover_address_of(item.cover_url.as_deref())?;
                // The hint follows from the mark and the titles, both now set.
                job.refresh_cover();
                Ok(job)
            })
            .collect::<Result<Vec<_>>>()?;
        self.enqueue_drafts(drafts, None)
    }

    /// Queues the tracks of a playlist as individual jobs that share a batch.
    /// Entries that come with tags were seen by the user and are used as they
    /// are; for the others the worker works the tags out before downloading.
    /// An entry the listing said cannot be had is left out, as is one sent
    /// with no address to download from.
    pub fn enqueue_playlist(
        &self,
        title: &str,
        entries: &[PlaylistEntry],
        source: JobSource,
    ) -> Result<Vec<Job>> {
        let drafts = entries
            .iter()
            .take(MAX_PLAYLIST_ENTRIES)
            .filter(|entry| entry.is_available())
            .map(|entry| {
                let (track, confirmed) = entry_tags(entry);
                let mut job = self.draft(&entry.url, confirmed.then_some(&track), source)?;
                if !confirmed {
                    job.track = track;
                }
                job.title = entry.title.clone();
                job.thumbnail = entry.thumbnail.clone();
                Ok(job)
            })
            .collect::<Result<Vec<_>>>()?;
        self.enqueue_drafts(drafts, Some(title))
    }

    /// A job for one track, with its address and tags checked. Not saved yet.
    fn draft(&self, raw_url: &str, track: Option<&TrackMeta>, source: JobSource) -> Result<Job> {
        let url = self.address(raw_url)?;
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

    /// The address a job is kept under, following a short link by asking the
    /// engine what it leads to.
    fn address(&self, raw_url: &str) -> Result<String> {
        address_following(raw_url, |link| self.engine.resolve()?.lookup(link, 1))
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

    /// The jobs of one list. A finished download comes as up to date as its
    /// file can make it: one whose file has moved or gone since says so,
    /// rather than pointing at a file that is no longer there. A record that
    /// cannot be brought up to date comes as it is: one such must not keep
    /// the window from starting.
    pub fn jobs(&self, filter: JobFilter, limit: usize) -> Result<Vec<Job>> {
        let mut jobs = self.db.list(filter, limit.clamp(1, 500))?;
        if filter == JobFilter::Finished {
            let library = self.library().ok();
            let mut owners = Owners::of(&self.db.finished_with_files()?, library.as_ref());
            jobs.retain_mut(|job| {
                if job.status != JobStatus::Done {
                    return true;
                }
                match self.reconcile(job, &mut owners) {
                    Ok(Look::Gone) => false,
                    Ok(_) => {
                        self.remember(job);
                        true
                    }
                    Err(error) => {
                        log::warn!("could not look for the file of job {}: {error}", job.id);
                        true
                    }
                }
            });
        }
        Ok(jobs)
    }

    pub fn jobs_by_ids(&self, ids: &[i64]) -> Result<Vec<Job>> {
        self.db
            .get_many(&ids.iter().copied().take(500).collect::<Vec<_>>())
    }

    /// What became of each of these videos, for the browser extension: the
    /// job waiting or running for it, if any, and the newest download whose
    /// file is still to be found — in the music folder, or where the player
    /// has filed it since. A download whose file has been deleted does not
    /// count.
    pub fn history(&self, urls: &[String]) -> Result<Vec<Job>> {
        let mut video_ids = Vec::new();
        let mut addresses = Vec::new();
        for raw in urls.iter().take(MAX_PLAYLIST_ENTRIES) {
            // An entry that cannot be had comes with no address, as from an
            // extension that strips the reason: nothing is asked of it.
            if raw.trim().is_empty() {
                continue;
            }
            let url = address_of(raw)?;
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
        let mut owners = Owners::of(&self.db.finished_with_files()?, library.as_ref());
        let mut jobs = self.db.newest_per_video(&video_ids, &addresses)?;
        jobs.retain_mut(|job| {
            if job.status != JobStatus::Done {
                return true;
            }
            let mut looked = false;
            match self.reconcile(job, &mut owners) {
                // What the extension is shown is told to the window as well.
                Ok(Look::Changed) => {
                    self.settle(job, Look::Changed);
                    looked = true;
                }
                Ok(_) => looked = true,
                // A record that could not be brought up to date says nothing
                // about where its file is, so it is not counted on.
                Err(error) => log::warn!("could not look for the file of job {}: {error}", job.id),
            }
            looked
                && matches!(
                    job.file_location,
                    Some(FileLocation::Folder | FileLocation::Moved)
                )
        });
        Ok(jobs)
    }

    // -- Following files -----------------------------------------------------

    /// Brings what is known of a finished download's file up to date, and
    /// says in its `file_location` where the file is.
    ///
    /// Nothing is looked for while the file is where the record says it is;
    /// once it is not, the player's library is asked where it went. A player
    /// that cannot be asked just now leaves the record as it was. `owners`
    /// knows the files other downloads are recorded at, which are never
    /// taken for this one's, however alike they look.
    fn reconcile(&self, job: &mut Job, owners: &mut Owners) -> Result<Look> {
        let Some(file) = job.file_path.clone() else {
            job.file_location = None;
            return Ok(Look::Same);
        };
        let was_elsewhere = job.moved_to.take();
        let Some(library) = self.library().ok() else {
            // Nowhere for a file to be at home in, and nothing to hold a
            // found file against.
            job.file_location = Some(FileLocation::Missing);
            return Ok(Look::Same);
        };
        let found = if library.resolve(&file).is_ok_and(|path| path.exists()) {
            Found::Home(file.clone())
        } else if was_elsewhere
            .as_deref()
            .is_some_and(|path| Path::new(path).exists())
        {
            Found::Elsewhere(was_elsewhere.clone().unwrap_or_default())
        } else {
            match self.asked(job, owners, &library.root) {
                // Still in the music folder, under a name the record never
                // heard of: that is where it lives now.
                Asked::Here(path) if crate::util::lies_inside(&path, &library.root) => {
                    let inside = path
                        .components()
                        .skip(library.root.components().count())
                        .collect::<PathBuf>();
                    Found::Home(
                        library
                            .relative_string(&library.root.join(inside))
                            .unwrap_or(file.clone()),
                    )
                }
                Asked::Here(path) => Found::Elsewhere(path.to_string_lossy().into_owned()),
                Asked::Nowhere => Found::Nowhere,
                Asked::Unanswered => {
                    // Left as it was, to be asked again on the next look.
                    // Taken for "nowhere", it would be believed gone for as
                    // long as the player keeps its library to itself; a file
                    // the player took remains the player's until it says so.
                    job.file_location = was_elsewhere.as_ref().map(|_| FileLocation::Moved);
                    job.moved_to = was_elsewhere;
                    return Ok(Look::Same);
                }
            }
        };
        // Each write reaches only a record that is still the finished
        // download it was read as; one that was begun again or removed in
        // the meantime is left out of what the window is told.
        let changed = match found {
            Found::Home(relative) => {
                let renamed = relative != file;
                if renamed && self.db.retarget(&file, &relative)? == 0 {
                    return Ok(Look::Gone);
                }
                // Back where it was filed, after a player had taken it away.
                if was_elsewhere.is_some() && !self.db.set_moved_to(job.id, None)? {
                    return Ok(Look::Gone);
                }
                job.file_path = Some(relative.clone());
                job.moved_to = None;
                job.file_location = Some(FileLocation::Folder);
                if let Ok(absolute) = library.resolve(&relative) {
                    owners.claim(&absolute, job.id);
                }
                renamed || was_elsewhere.is_some()
            }
            Found::Elsewhere(path) => {
                let elsewhere = was_elsewhere.as_deref() != Some(path.as_str());
                if elsewhere && !self.db.set_moved_to(job.id, Some(&path))? {
                    return Ok(Look::Gone);
                }
                owners.claim(Path::new(&path), job.id);
                job.moved_to = Some(path);
                job.file_location = Some(FileLocation::Moved);
                elsewhere
            }
            Found::Nowhere => {
                if was_elsewhere.is_some() && !self.db.set_moved_to(job.id, None)? {
                    return Ok(Look::Gone);
                }
                job.moved_to = None;
                job.file_location = Some(FileLocation::Missing);
                was_elsewhere.is_some()
            }
        };
        Ok(if changed { Look::Changed } else { Look::Same })
    }

    /// Asks the player's library where the file of a download is now. The
    /// library is read once for each state its database is in, however many
    /// files are asked for after.
    fn asked(&self, job: &Job, owners: &mut Owners, home: &Path) -> Asked {
        match self.player() {
            Player::Absent => Asked::Nowhere,
            Player::Unreadable => Asked::Unanswered,
            // Only a file that is there, and never another download's.
            Player::Read(library) => match library
                .locate(job, home, &|path| owners.other_than(job, path))
                .filter(|path| path.is_file())
            {
                Some(path) => Asked::Here(path),
                None => Asked::Nowhere,
            },
        }
    }

    /// The player's library, read once for each state its database is in.
    /// A read that fails is not kept: whatever kept it may be over by the
    /// next look.
    fn player(&self) -> Player {
        let Some(database) = self.player_database.lock().expect("lock").clone() else {
            return Player::Absent;
        };
        let Ok(metadata) = fs::metadata(&database) else {
            return Player::Unreadable;
        };
        let Ok(state) = metadata.modified().map(|written| (written, metadata.len())) else {
            return Player::Unreadable;
        };
        let mut read = self.player_read.lock().expect("lock");
        if let Some(kept) = read.as_ref().filter(|kept| kept.state == state) {
            return Player::Read(Arc::clone(&kept.library));
        }
        match MediaMonkey::read(&database) {
            Ok(library) => {
                let library = Arc::new(library);
                *read = Some(PlayerRead {
                    state,
                    library: Arc::clone(&library),
                });
                Player::Read(library)
            }
            Err(error) if error.code == ErrorCode::Unavailable => {
                log::info!("the player's library could not be read just now: {error}");
                Player::Unreadable
            }
            Err(error) => {
                log::warn!("the player's library could not be read: {error}");
                Player::Unreadable
            }
        }
    }

    /// Tells everyone that a job's record changed other than by downloading:
    /// it reaches the window and the browsers, but is no finished download,
    /// so it does not raise a toast.
    fn announce(&self, job: &Job) -> Result<()> {
        let relay = self.event_relay();
        relay(JOBS_UPDATED, &serde_json::to_string(job)?);
        Ok(())
    }

    /// Says where a download's file is, as a list would, and remembers that
    /// it was said.
    fn remember(&self, job: &Job) {
        if let Some(location) = job.file_location {
            self.told.lock().expect("lock").insert(job.id, location);
        }
    }

    /// Tells the window where a download's file is, other than through a
    /// list.
    fn tell(&self, job: &Job) -> Result<()> {
        self.remember(job);
        self.announce(job)
    }

    /// Whether the window was last told the file is somewhere else than a
    /// look just found it, so that it has to be told.
    fn told_otherwise(&self, job: &Job) -> bool {
        job.file_location.is_some()
            && self
                .told
                .lock()
                .expect("lock")
                .get(&job.id)
                .is_some_and(|told| Some(told) != job.file_location.as_ref())
    }

    /// Tells the window of a download whose record says what it did, but
    /// whose file is elsewhere than it was told: gone in the meantime, or
    /// back since. The record is read again first, so that one removed or
    /// begun again in the meantime is not brought back.
    fn tell_again(&self, looked: &Job) -> Result<()> {
        let Some(mut job) = self.db.get(looked.id)? else {
            return Ok(());
        };
        if job.status != JobStatus::Done {
            return Ok(());
        }
        job.file_location = looked.file_location;
        job.moved_to = looked.moved_to.clone();
        self.tell(&job)
    }

    /// Brings a looked-for download to the window's attention as far as it
    /// needs it: what changed always, and what the window was told otherwise
    /// whenever the record is known to be current.
    fn settle(&self, job: &Job, look: Look) {
        let told = match look {
            Look::Changed => self.tell(job),
            Look::Same => self.tell_again(job),
            Look::Gone => {
                self.told.lock().expect("lock").remove(&job.id);
                Ok(())
            }
        };
        if let Err(error) = told {
            log::warn!(
                "could not tell where the file of job {} is: {error}",
                job.id
            );
        }
    }

    /// Looks for the files of every finished download that is not where its
    /// record says, and brings the records up to date: how Ritsu keeps up
    /// with a player that files its downloads into their places in the
    /// library. The window is told of each record that changed, and of a
    /// file gone since it was last told, or back since. Returns how many
    /// records changed.
    pub fn reconcile_history(&self) -> Result<usize> {
        let jobs = self.db.finished_with_files()?;
        let library = self.library().ok();
        let mut owners = Owners::of(&jobs, library.as_ref());
        let mut changed = 0;
        for mut job in jobs {
            match self.reconcile(&mut job, &mut owners) {
                Ok(Look::Changed) => {
                    changed += 1;
                    self.settle(&job, Look::Changed);
                }
                // Found where it was, but not where the window was told it
                // was: gone in the meantime, or back since.
                Ok(Look::Same) if self.told_otherwise(&job) => {
                    self.settle(&job, Look::Same);
                }
                // Gone from the list while it was being looked for: nothing to tell.
                Ok(_) => {}
                Err(error) => log::warn!("could not look for the file of job {}: {error}", job.id),
            }
        }
        Ok(changed)
    }

    /// The file of a finished download, wherever it is now: in the music
    /// folder, or where the player's library says it was moved to. The path
    /// comes from the record, never from whoever asks for it.
    fn job_file(&self, id: i64) -> Result<PathBuf> {
        let mut job = self.job(id)?;
        if job.status != JobStatus::Done || job.file_path.is_none() {
            return Err(Error::not_found("That download has no file."));
        }
        let mut owners = Owners::of(
            &self.db.finished_with_files()?,
            self.library().ok().as_ref(),
        );
        let look = self.reconcile(&mut job, &mut owners)?;
        if matches!(look, Look::Gone) {
            return Err(Error::not_found("That download is no longer in the list."));
        }
        // A file gone since the window was told has its row brought up to
        // date here, rather than a toast on every click.
        if matches!(look, Look::Changed) || self.told_otherwise(&job) {
            self.settle(&job, look);
        }
        match job.file_location {
            Some(FileLocation::Folder) => self
                .library()?
                .resolve(job.file_path.as_deref().unwrap_or_default()),
            // Only ever an audio file the player's library named, never anything else it might list.
            Some(FileLocation::Moved) => job
                .moved_to
                .as_deref()
                .map(PathBuf::from)
                .filter(|path| crate::library::is_audio_file(path) && path.is_file())
                .ok_or_else(|| Error::not_found("That file is no longer where the player put it.")),
            _ => Err(Error::not_found(
                "That file is not in the music folder any more.",
            )),
        }
    }

    pub fn open_job_file(&self, id: i64) -> Result<()> {
        let path = self.job_file(id)?;
        shell::open_in_default_app(&path)
    }

    pub fn reveal_job_file(&self, id: i64) -> Result<()> {
        let path = self.job_file(id)?;
        shell::reveal_in_explorer(&path)
    }

    /// What there is to ask for files that have left the music folder.
    pub fn player_status(&self) -> PlayerStatus {
        match self.player() {
            Player::Absent => PlayerStatus {
                found: false,
                tracks: None,
            },
            Player::Unreadable => PlayerStatus {
                found: true,
                tracks: None,
            },
            Player::Read(library) => PlayerStatus {
                found: true,
                tracks: Some(library.track_count()),
            },
        }
    }

    /// Records in every file Ritsu downloaded before files said which video
    /// they came from which one it was. Once: a marker file beside the
    /// settings says so, laid when nothing is left to see to. A file that is
    /// playing cannot be written to, and is seen to on the next start; one
    /// that cannot be written to at all is given up, and said.
    ///
    /// One file at a time, each under the same lock as a reordering, since a
    /// rename could otherwise move it under the write: nothing waits for the
    /// whole pass.
    fn mark_sources(&self) {
        let marker = self.paths.roaming.join(".sources-tagged");
        if marker.exists() {
            return;
        }
        let jobs = match self.db.finished_with_files() {
            Ok(jobs) => jobs,
            Err(error) => {
                log::warn!("could not read the history: {error}");
                return;
            }
        };
        let Ok(library) = self.library() else {
            return;
        };
        let (mut said, mut playing, mut given_up) = (0, 0, 0);
        for job in &jobs {
            let Some(file) = job.file_path.as_deref() else {
                continue;
            };
            let Ok(path) = library.resolve(file) else {
                continue;
            };
            // Gone from the music folder: it is wherever a player took it,
            // and no longer Ritsu's to write to.
            if !path.is_file() {
                continue;
            }
            let _guard = self.library_write_lock.lock().expect("library write lock");
            let outcome = match crate::tags::read_source(&path) {
                Ok(Some(_)) => continue,
                Ok(_) => crate::tags::set_source(&path, &job.origin_url()),
                Err(error) => Err(error),
            };
            match outcome {
                Ok(()) => said += 1,
                // Playing in the player, or open elsewhere: seen to on the next start.
                Err(error) if error.code == ErrorCode::Unavailable => {
                    playing += 1;
                    log::info!(
                        "could not record where {file} was downloaded from just now: {error}"
                    );
                }
                Err(error) => {
                    given_up += 1;
                    log::warn!("could not record where {file} was downloaded from: {error}");
                }
            }
        }
        if playing == 0 {
            let _ = fs::write(
                &marker,
                b"downloads say which video they came from
",
            );
        }
        log::info!(
            "Recorded which track {said} downloads came from ({playing} in use, {given_up} could not be written to)."
        );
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
        job.moved_to = None;
        job.file_location = None;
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
                "sites": SITES,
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
            NativeRequest::Lookup {
                title,
                artist,
                duration_sec,
                ..
            } => Ok(serde_json::to_value(self.lookup_track(
                &title,
                artist.as_deref(),
                duration_sec,
            )?)?),
            NativeRequest::LookupRelease {
                release_id,
                release_group_id,
                ..
            } => Ok(serde_json::to_value(
                self.lookup_release(&release_id, release_group_id.as_deref())?,
            )?),
            NativeRequest::Show { .. } => {
                self.request_show_window();
                Ok(serde_json::Value::Null)
            }
        }
    }
}

/// What there is to ask where files a player moved went.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStatus {
    /// Whether the player is on this machine, its library where it is kept.
    pub found: bool,
    /// How many tracks the library holds, when it could be read.
    pub tracks: Option<usize>,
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
            cover_url: None,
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
                        cover_url: None,
                    },
                    EnqueueItem {
                        url: "https://youtu.be/def".into(),
                        track: None,
                        cover: Some(CoverMark::default()),
                        title: Some("Alohaii - Here We Go (The Beatles cover)".into()),
                        thumbnail: None,
                        duration_sec: None,
                        cover_url: None,
                    },
                    EnqueueItem {
                        url: "https://youtu.be/ghi".into(),
                        track: None,
                        cover: None,
                        title: Some("Alohaii - Here We Go (The Beatles cover)".into()),
                        thumbnail: None,
                        duration_sec: None,
                        cover_url: None,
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
    fn a_download_says_where_its_album_cover_is_and_only_from_the_cover_archive() {
        let service = ready();
        let mut with_cover = item("https://youtu.be/abc");
        with_cover.cover_url = Some("https://coverartarchive.org/release/x/front".into());
        let jobs = service
            .enqueue(
                &[with_cover.clone(), item("https://youtu.be/def")],
                JobSource::Extension,
            )
            .unwrap();
        assert_eq!(
            jobs[0].cover_url.as_deref(),
            Some("https://coverartarchive.org/release/x/front")
        );
        assert_eq!(jobs[1].cover_url, None);
        // Kept with the job until the file is tagged.
        let again = service.jobs_by_ids(&[jobs[0].id]).unwrap();
        assert_eq!(again[0].cover_url, jobs[0].cover_url);
        assert!(!serde_json::to_string(&again[0])
            .unwrap()
            .contains("coverUrl"));

        // The app fetches the cover itself, so nowhere else may be named:
        // not a look-alike of the archive, nor the archive over plain HTTP.
        for elsewhere in [
            "https://i.ytimg.com/vi/abc/maxresdefault.jpg",
            "https://coverartarchive.org.evil.example/release/x/front",
            "https://coverartarchive.org@evil.example/release/x/front",
            "http://coverartarchive.org/release/x/front",
            "",
        ] {
            let mut refusing = item("https://youtu.be/abc");
            refusing.cover_url = Some(elsewhere.into());
            let error = service
                .enqueue(&[refusing], JobSource::Extension)
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidRequest, "{elsewhere}");
        }
        assert_eq!(service.jobs(JobFilter::Active, 10).unwrap().len(), 2);
    }

    #[test]
    fn a_lookup_is_refused_before_musicbrainz_is_asked() {
        let service = service();
        // Nothing is named, or a release is named by something that is not its id.
        let blank = service
            .handle_native(NativeRequest::Lookup {
                id: 1,
                title: "  ".into(),
                artist: None,
                duration_sec: None,
            })
            .unwrap_err();
        assert_eq!(blank.code, ErrorCode::InvalidRequest);
        let error = service
            .handle_native(NativeRequest::LookupRelease {
                id: 2,
                release_id: "../..".into(),
                release_group_id: None,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        let error = service
            .handle_native(NativeRequest::LookupRelease {
                id: 3,
                release_id: "a09e24b5-e50c-4129-bc00-ff56a198dbbf".into(),
                release_group_id: Some("not an id".into()),
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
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
                    cover_url: None,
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
            thumbnail: None,
            unavailable_reason: None,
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
            thumbnail: None,
            unavailable_reason: None,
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
            thumbnail: None,
            unavailable_reason: None,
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
        // The sites the app knows, for the extension to ask of it before it
        // trusts it with a link; an app that predates a site says none here.
        let said: crate::model::Pong = serde_json::from_value(pong.clone()).unwrap();
        assert_eq!(said.sites, ["youtube", "soundcloud"]);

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
    fn a_soundcloud_track_is_known_by_its_one_address() {
        let service = ready();
        // Asked for through the link SoundCloud gives a track opened from a
        // set, with the marks of a share on it.
        let jobs = service
            .enqueue(
                &[item(
                    "https://m.soundcloud.com/forss/city-ports/?in=forss/sets/soulhack&utm_source=clipboard",
                )],
                JobSource::Extension,
            )
            .unwrap();
        assert_eq!(jobs.len(), 1);
        let job = &jobs[0];
        assert_eq!(job.url, "https://soundcloud.com/forss/city-ports");
        // A SoundCloud track's number is no id to Ritsu, before a lookup or after.
        assert_eq!(job.video_id, "");
        assert_eq!(job.origin_url(), "https://soundcloud.com/forss/city-ports");

        // Found again from the clean link and from another spelling of it,
        // and not from another track's.
        let found = service
            .history(&[
                "https://soundcloud.com/forss/city-ports".into(),
                "https://www.soundcloud.com/forss/city-ports?in=forss%2Fsets%2Fsoulhack".into(),
            ])
            .unwrap();
        assert_eq!(found.iter().map(|job| job.id).collect::<Vec<_>>(), [job.id]);
        assert!(service
            .history(&["https://soundcloud.com/forss/flickermood".into()])
            .unwrap()
            .is_empty());

        // The same track, asked for again by another spelling, is not queued twice.
        let again = service
            .enqueue(
                &[item("https://soundcloud.com/forss/city-ports")],
                JobSource::Extension,
            )
            .unwrap();
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].id, job.id);
    }

    #[test]
    fn a_short_link_is_followed_before_a_job_is_made_for_it() {
        // What SoundCloud says of the short link: the track's own address.
        let track_at = |url: &'static str| ProbeResult::Track {
            url: url.into(),
            video_id: String::new(),
            title: "City Ports".into(),
            track: Box::new(TrackMeta::pending()),
            cover: None,
            duration_sec: None,
            thumbnail: None,
            channel: None,
            playlist: None,
            set_beside: None,
        };
        let mut followed = Vec::new();
        let follow = |link: &str| {
            followed.push(link.to_string());
            Ok(track_at("https://soundcloud.com/forss/city-ports"))
        };
        // The job is kept under that address from the first moment, so that
        // a second asking for the link finds the first one waiting.
        assert_eq!(
            address_following("https://on.soundcloud.com/qdzBWHKcafdYwHWW7", follow).unwrap(),
            "https://soundcloud.com/forss/city-ports"
        );
        assert_eq!(followed, ["https://on.soundcloud.com/qdzBWHKcafdYwHWW7"]);

        // Any other link costs no asking: its one spelling is had from the link itself.
        let never =
            |_: &str| -> Result<ProbeResult> { panic!("followed a link that says what it is") };
        for (link, address) in [
            (
                "https://soundcloud.com/forss/city-ports/?in=forss/sets/soulhack",
                "https://soundcloud.com/forss/city-ports",
            ),
            ("https://youtu.be/abc?t=3", "https://youtu.be/abc?t=3"),
            ("https://on.soundcloud.com/", "https://on.soundcloud.com/"),
        ] {
            assert_eq!(address_following(link, never).unwrap(), address, "{link}");
        }

        // A short link that leads to a set is refused in the words of a link
        // that leads to a list.
        let error = address_following("https://on.soundcloud.com/qdzBWHKcafdYwHWW7", |_| {
            Ok(ProbeResult::Playlist {
                info: crate::model::PlaylistInfo {
                    url: String::new(),
                    title: String::new(),
                    count: 0,
                    truncated: false,
                    entries: Vec::new(),
                    album_type: None,
                },
            })
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert_eq!(error.message, A_LIST_NOT_A_TRACK);
    }

    /// Asks SoundCloud through the engine a development build keeps under
    /// `%LOCALAPPDATA%\Ritsu-dev`, which no test may count on. Its data is a
    /// temporary folder's, and nothing is written under that one.
    #[test]
    #[ignore = "asks SoundCloud through the engine of a development build; run by hand with --ignored"]
    fn a_short_link_sent_twice_while_the_first_is_waiting_queues_one_download() {
        let dir = TempDir::new().unwrap();
        let local = std::env::var_os("LOCALAPPDATA")
            .map(|local| PathBuf::from(local).join("Ritsu-dev"))
            .expect("LOCALAPPDATA");
        let service = Service::idle(AppPaths {
            roaming: dir.path().join("roaming"),
            local,
        })
        .unwrap();
        service
            .save_settings(Settings {
                library_dir: Some(dir.path().join("music").to_string_lossy().into_owned()),
                ..Settings::default()
            })
            .unwrap();
        let short = "https://on.soundcloud.com/qdzBWHKcafdYwHWW7";
        let first = service.enqueue(&[item(short)], JobSource::App).unwrap();
        let again = service.enqueue(&[item(short)], JobSource::App).unwrap();
        // Known by the track's own address from the first moment, and found
        // waiting under it by the second asking.
        assert_eq!(first.len(), 1);
        assert!(
            first[0].url.starts_with("https://soundcloud.com/"),
            "{}",
            first[0].url
        );
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].id, first[0].id);
        assert_eq!(service.db.list(JobFilter::Active, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_track_the_listing_said_cannot_be_had_is_not_queued() {
        let service = ready();
        let artwork = "https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg";
        let entry = |url: &str, cannot: Option<&str>| PlaylistEntry {
            url: url.into(),
            title: "A track".into(),
            channel: None,
            duration_sec: Some(200),
            track: TrackMeta::pending(),
            cover: None,
            thumbnail: Some(artwork.into()),
            unavailable_reason: cannot.map(str::to_string),
        };
        let jobs = service
            .enqueue_playlist(
                "Soulhack",
                &[
                    entry("https://soundcloud.com/forss/city-ports", None),
                    entry("", Some("SoundCloud offers only a 30-second preview")),
                    entry(
                        "https://soundcloud.com/forss/soulhack",
                        Some("SoundCloud offers only a 30-second preview"),
                    ),
                ],
                JobSource::App,
            )
            .unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].url, "https://soundcloud.com/forss/city-ports");
        // The listing knew where the track's artwork is, so its file gets it.
        assert_eq!(jobs[0].thumbnail.as_deref(), Some(artwork));
        assert_eq!(jobs[0].batch_title.as_deref(), Some("Soulhack"));
    }

    #[test]
    fn a_track_sent_with_no_address_is_left_out_rather_than_failing_the_rest() {
        let service = ready();
        // As from an extension that strips the reason a track cannot be had,
        // and sends a listing's entries as it sees them.
        let entry = |url: &str| PlaylistEntry {
            url: url.into(),
            title: "A track".into(),
            channel: None,
            duration_sec: Some(200),
            track: TrackMeta::pending(),
            cover: None,
            thumbnail: None,
            unavailable_reason: None,
        };
        let jobs = service
            .enqueue_playlist(
                "Soulhack",
                &[entry(""), entry("https://soundcloud.com/forss/city-ports")],
                JobSource::App,
            )
            .unwrap();
        assert_eq!(
            jobs.iter().map(|job| job.url.as_str()).collect::<Vec<_>>(),
            ["https://soundcloud.com/forss/city-ports"]
        );
        // The same of tracks sent one by one.
        let jobs = service
            .enqueue(
                &[item(""), item("https://soundcloud.com/forss/soulhack")],
                JobSource::Extension,
            )
            .unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].url, "https://soundcloud.com/forss/soulhack");
        // And nothing is asked about an address that is not one.
        let found = service
            .history(&[
                String::new(),
                "https://soundcloud.com/forss/soulhack".into(),
            ])
            .unwrap();
        assert_eq!(found.len(), 1);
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

    // -- Following files -----------------------------------------------------

    /// A service whose music folder is in `root`, with one finished download
    /// filed in it: "Song" by Artist, from the video `video`.
    fn filed_download(root: &Path, video: &str) -> (Arc<Service>, Job) {
        let service = Service::idle(AppPaths {
            roaming: root.join("roaming"),
            local: root.join("local"),
        })
        .unwrap();
        let music = root.join("music").join("Ritsu Downloads");
        service
            .save_settings(Settings {
                library_dir: Some(music.to_string_lossy().into_owned()),
                ..Settings::default()
            })
            .unwrap();
        let mut frame = vec![0xFF, 0xFB, 0x90, 0x64];
        frame.resize(417, 0);
        let path = music.join("Artist/Album/01 - Song.mp3");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, frame.repeat(4)).unwrap();
        let tags = TrackMeta {
            title: "Song".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            album_artist: String::new(),
            track_number: Some(1),
            year: None,
            genre: String::new(),
        };
        crate::tags::write(&path, &tags, None, None).unwrap();
        let mut job = Job::new(format!("https://youtu.be/{video}"), JobSource::Extension);
        job.video_id = video.into();
        job.track = tags;
        job.file_path = Some("Artist/Album/01 - Song.mp3".into());
        job.set_status(JobStatus::Done);
        let job = service.db.insert(&job).unwrap();
        (service, job)
    }

    /// The player's library lists the download's file at `file`: saying which
    /// video it came from, or not, as files from before Ritsu recorded that
    /// do not.
    fn player_library(root: &Path, job: &Job, file: &Path, says_source: bool) {
        let text = file.to_string_lossy();
        let kept = text.split_once(':').map_or(text.as_ref(), |(_, rest)| rest);
        let origin = job.origin_url();
        crate::mediamonkey::make_library(
            &root.join("MM5.DB"),
            &[crate::mediamonkey::MadeUpTrack {
                title: "Song",
                artist: "Artist",
                album: "Album",
                path: format!(":{kept}"),
                source: if says_source { origin.as_str() } else { "" },
                ..Default::default()
            }],
        );
    }

    /// The player takes the download's file out of the music folder, to
    /// `moved`, and its library says so.
    fn player_takes(service: &Service, root: &Path, job: &Job, moved: &Path, says_source: bool) {
        let from = root.join("music/Ritsu Downloads/Artist/Album/01 - Song.mp3");
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::rename(&from, moved).unwrap();
        player_library(root, job, moved, says_source);
        service.set_player_database(Some(root.join("MM5.DB")));
    }

    fn ids_of(jobs: &[Job]) -> Vec<i64> {
        jobs.iter().map(|job| job.id).collect()
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn history_follows_a_file_the_player_files_into_its_library() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let found = service.history(std::slice::from_ref(&job.url)).unwrap();
        assert_eq!(ids_of(&found), vec![job.id]);
        assert_eq!(found[0].file_location, Some(FileLocation::Folder));

        // The player moves it into its own layout, and its library says so.
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);
        let found = service.history(std::slice::from_ref(&job.url)).unwrap();
        assert_eq!(ids_of(&found), vec![job.id]);
        assert_eq!(found[0].file_location, Some(FileLocation::Moved));
        assert_eq!(found[0].moved_to.as_deref(), Some(text(&moved).as_str()));
        // The record says so too, and the file is reached where it is now.
        assert_eq!(
            service.job(job.id).unwrap().moved_to.as_deref(),
            Some(text(&moved).as_str())
        );
        assert_eq!(service.job_file(job.id).unwrap(), moved);
        // Said once is remembered: nothing is left to change.
        assert_eq!(service.reconcile_history().unwrap(), 0);
    }

    #[test]
    fn a_download_from_before_files_said_so_is_followed_by_its_tags() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, false);

        let found = service.history(std::slice::from_ref(&job.url)).unwrap();
        assert_eq!(ids_of(&found), vec![job.id]);
        assert_eq!(found[0].file_location, Some(FileLocation::Moved));
        assert_eq!(found[0].moved_to.as_deref(), Some(text(&moved).as_str()));
    }

    #[test]
    fn a_file_renamed_inside_the_music_folder_is_found_again() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        // An early build re-filed it without telling the history.
        let now = dir
            .path()
            .join("music/Ritsu Downloads/Artist/Album/02 - Song.mp3");
        fs::rename(
            dir.path()
                .join("music/Ritsu Downloads/Artist/Album/01 - Song.mp3"),
            &now,
        )
        .unwrap();
        // Its file never said which video it came from, and still does not.
        player_library(dir.path(), &job, &now, false);
        service.set_player_database(Some(dir.path().join("MM5.DB")));

        assert_eq!(service.reconcile_history().unwrap(), 1);
        let healed = service.job(job.id).unwrap();
        assert_eq!(
            healed.file_path.as_deref(),
            Some("Artist/Album/02 - Song.mp3")
        );
        assert!(healed.moved_to.is_none());
        assert_eq!(service.job_file(job.id).unwrap(), now);
        assert_eq!(crate::tags::read_source(&now).unwrap(), None);
        // Found, it is home again, and needs no telling twice.
        assert_eq!(service.reconcile_history().unwrap(), 0);
    }

    #[test]
    fn a_file_that_is_deleted_is_no_longer_in_the_library() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);
        assert_eq!(
            ids_of(&service.history(std::slice::from_ref(&job.url)).unwrap()),
            vec![job.id]
        );

        // Deleted from the player's library, which no longer lists it.
        fs::remove_file(&moved).unwrap();
        crate::mediamonkey::make_library(&dir.path().join("MM5.DB"), &[]);
        assert_eq!(service.reconcile_history().unwrap(), 1);
        assert!(service.job(job.id).unwrap().moved_to.is_none());
        assert!(service
            .history(std::slice::from_ref(&job.url))
            .unwrap()
            .is_empty());
        assert_eq!(
            service.job_file(job.id).unwrap_err().code,
            crate::error::ErrorCode::NotFound
        );

        // Deleted from the music folder, never having moved: just as gone,
        // and the list of finished downloads says so.
        let (service, job) = filed_download(dir.path(), "def");
        fs::remove_file(
            dir.path()
                .join("music/Ritsu Downloads/Artist/Album/01 - Song.mp3"),
        )
        .unwrap();
        service.set_player_database(None);
        assert!(service
            .history(std::slice::from_ref(&job.url))
            .unwrap()
            .is_empty());
        let listed = service.jobs(JobFilter::Finished, 10).unwrap();
        assert_eq!(listed[0].file_location, Some(FileLocation::Missing));
        assert_eq!(
            service.job_file(job.id).unwrap_err().code,
            crate::error::ErrorCode::NotFound
        );
    }

    #[test]
    fn without_the_players_library_a_file_that_moved_cannot_be_followed() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::rename(
            dir.path()
                .join("music/Ritsu Downloads/Artist/Album/01 - Song.mp3"),
            &moved,
        )
        .unwrap();

        assert!(service
            .history(std::slice::from_ref(&job.url))
            .unwrap()
            .is_empty());
        assert!(service.job(job.id).unwrap().moved_to.is_none());
        // The player may be installed after all: then the file is followed from then on.
        player_library(dir.path(), &job, &moved, true);
        service.set_player_database(Some(dir.path().join("MM5.DB")));
        assert_eq!(
            ids_of(&service.history(std::slice::from_ref(&job.url)).unwrap()),
            vec![job.id]
        );
    }

    #[test]
    fn a_file_being_followed_is_not_announced_as_a_finished_download() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let finished = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&finished);
        service.set_hooks(Hooks {
            job_finished: Some(Arc::new(move |_| {
                counted.fetch_add(1, Ordering::SeqCst);
            })),
            ..Hooks::default()
        });
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);

        assert_eq!(service.reconcile_history().unwrap(), 1);
        assert_eq!(
            finished.load(Ordering::SeqCst),
            0,
            "a file that was followed is no fresh download"
        );
        // A download that really finishes still is one.
        let done = serde_json::to_string(&service.job(job.id).unwrap()).unwrap();
        service.handle_event(crate::events::JOBS_UPDATED, &done);
        assert_eq!(finished.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn trying_a_followed_download_again_forgets_where_its_file_went() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);
        assert_eq!(
            ids_of(&service.history(std::slice::from_ref(&job.url)).unwrap()),
            vec![job.id]
        );

        service.retry(job.id).unwrap();
        let again = service.job(job.id).unwrap();
        assert_eq!(again.status, JobStatus::Queued);
        assert!(again.file_path.is_none());
        assert!(again.moved_to.is_none());

        // A look that began before the retry found the record as it stood
        // then; the window is not told that of a download now in the queue.
        let mut events = service.subscribe();
        service.settle(&job, Look::Same);
        assert!(job_events(&mut events).is_empty());
    }

    /// The path as the player keeps it: without its drive letter.
    fn as_kept(path: &Path) -> String {
        let text = path.to_string_lossy();
        let rest = text.split_once(':').map_or(text.as_ref(), |(_, rest)| rest);
        format!(":{rest}")
    }

    /// What the window was told about jobs since the last look.
    fn job_events(events: &mut broadcast::Receiver<(String, String)>) -> Vec<Job> {
        let mut jobs = Vec::new();
        while let Ok((topic, payload)) = events.try_recv() {
            if topic == crate::events::JOBS_UPDATED {
                jobs.push(serde_json::from_str(&payload).unwrap());
            }
        }
        jobs
    }

    #[test]
    fn a_player_that_cannot_be_asked_just_now_leaves_the_record_alone() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);
        assert_eq!(
            ids_of(&service.history(std::slice::from_ref(&job.url)).unwrap()),
            vec![job.id]
        );

        // The player moves it once more, and is writing its library when
        // Ritsu looks.
        let again = dir.path().join("music/Artist/Album/02 - Artist - Song.mp3");
        fs::rename(&moved, &again).unwrap();
        crate::mediamonkey::make_library(
            &dir.path().join("MM5.DB"),
            &[crate::mediamonkey::MadeUpTrack {
                title: "Song",
                artist: "Artist",
                album: "Album",
                path: as_kept(&again),
                source: &job.origin_url(),
                ..Default::default()
            }],
        );
        let journal = dir.path().join("MM5.DB-journal");
        fs::write(&journal, b"").unwrap();

        assert_eq!(service.reconcile_history().unwrap(), 0);
        // Neither gone, nor where the record says it is: left as it was.
        let kept = service.job(job.id).unwrap();
        assert_eq!(kept.moved_to.as_deref(), Some(text(&moved).as_str()));
        let listed = service.jobs(JobFilter::Finished, 10).unwrap();
        assert_eq!(listed[0].file_location, Some(FileLocation::Moved));
        assert_eq!(listed[0].moved_to.as_deref(), Some(text(&moved).as_str()));
        assert_eq!(
            ids_of(&service.history(std::slice::from_ref(&job.url)).unwrap()),
            vec![job.id],
            "a file the player took is not offered for download again"
        );
        assert_eq!(
            service.job_file(job.id).unwrap_err().code,
            crate::error::ErrorCode::NotFound
        );
        let status = service.player_status();
        assert!(status.found);
        assert_eq!(status.tracks, None);

        // Written and done with: asked again, and answered.
        fs::remove_file(&journal).unwrap();
        assert_eq!(service.reconcile_history().unwrap(), 1);
        assert_eq!(
            service.job(job.id).unwrap().moved_to.as_deref(),
            Some(text(&again).as_str())
        );
        assert_eq!(service.player_status().tracks, Some(1));
    }

    #[test]
    fn the_window_is_told_when_a_file_goes_and_when_it_comes_back() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let mut events = service.subscribe();
        // The window lists the finished downloads, which tells it where each file is.
        service.jobs(JobFilter::Finished, 10).unwrap();
        assert!(job_events(&mut events).is_empty());

        // A drive that is not there at the moment: its files are gone.
        let file = dir
            .path()
            .join("music/Ritsu Downloads/Artist/Album/01 - Song.mp3");
        let bytes = fs::read(&file).unwrap();
        fs::remove_file(&file).unwrap();
        assert_eq!(service.reconcile_history().unwrap(), 0);
        let told = job_events(&mut events);
        assert_eq!(ids_of(&told), vec![job.id]);
        assert_eq!(told[0].file_location, Some(FileLocation::Missing));
        // Gone still: the window knows, and is not told again.
        assert_eq!(service.reconcile_history().unwrap(), 0);
        assert!(job_events(&mut events).is_empty());

        fs::write(&file, &bytes).unwrap();
        assert_eq!(service.reconcile_history().unwrap(), 0);
        let told = job_events(&mut events);
        assert_eq!(ids_of(&told), vec![job.id]);
        assert_eq!(told[0].file_location, Some(FileLocation::Folder));
    }

    #[test]
    fn a_download_removed_while_its_file_was_looked_for_is_not_brought_back() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        player_takes(&service, dir.path(), &job, &moved, true);
        service.jobs(JobFilter::Finished, 10).unwrap();
        let mut events = service.subscribe();

        // The look began before the download was removed from the list.
        let mut looked = job.clone();
        let mut owners = Owners::default();
        service.remove(job.id, false).unwrap();
        assert_eq!(
            service.reconcile(&mut looked, &mut owners).unwrap(),
            Look::Gone
        );
        assert!(job_events(&mut events).is_empty());
        assert!(service.job(job.id).is_err());
        // Nor is one removed after a look found its record as it stood.
        service.settle(&job, Look::Same);
        assert!(job_events(&mut events).is_empty());
    }

    #[test]
    fn another_download_s_file_is_never_taken_for_one_that_moved() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let music = dir.path().join("music/Ritsu Downloads");
        // The same recording, downloaded again from another video and filed
        // beside it: alike in every way a file can be.
        let sibling = music.join("Artist/Album/02 - Other.mp3");
        fs::copy(music.join("Artist/Album/01 - Song.mp3"), &sibling).unwrap();
        let mut second = job.clone();
        second.id = 0;
        second.video_id = "def".into();
        second.url = "https://youtu.be/def".into();
        second.file_path = Some("Artist/Album/02 - Other.mp3".into());
        let second = service.db.insert(&second).unwrap();

        // The player takes the first out of the music folder. Neither file
        // says which video it came from, so only their tags can tell.
        let moved = dir.path().join("music/Artist/Album/01 - Artist - Song.mp3");
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::rename(music.join("Artist/Album/01 - Song.mp3"), &moved).unwrap();
        let track = |path: &Path| crate::mediamonkey::MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            path: as_kept(path),
            ..Default::default()
        };
        crate::mediamonkey::make_library(
            &dir.path().join("MM5.DB"),
            &[track(&sibling), track(&moved)],
        );
        service.set_player_database(Some(dir.path().join("MM5.DB")));

        assert_eq!(service.reconcile_history().unwrap(), 1);
        let first = service.job(job.id).unwrap();
        assert_eq!(
            first.file_path.as_deref(),
            Some("Artist/Album/01 - Song.mp3"),
            "its record is not moved onto the other download's file"
        );
        assert_eq!(first.moved_to.as_deref(), Some(text(&moved).as_str()));
        let other = service.job(second.id).unwrap();
        assert_eq!(
            other.file_path.as_deref(),
            Some("Artist/Album/02 - Other.mp3")
        );
        assert!(other.moved_to.is_none());
        assert_eq!(service.job_file(job.id).unwrap(), moved);
    }

    #[test]
    fn two_downloads_of_one_video_each_follow_their_own_file() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let music = dir.path().join("music/Ritsu Downloads");
        let sibling = music.join("Artist/Album/02 - Other.mp3");
        fs::copy(music.join("Artist/Album/01 - Song.mp3"), &sibling).unwrap();
        let mut second = job.clone();
        second.id = 0;
        second.file_path = Some("Artist/Album/02 - Other.mp3".into());
        let second = service.db.insert(&second).unwrap();

        // The player takes both; their frames name the same video.
        let (first_moved, second_moved) = (
            dir.path().join("music/Artist/Album/01 - Artist - Song.mp3"),
            dir.path().join("music/Artist/Album/02 - Artist - Song.mp3"),
        );
        fs::create_dir_all(first_moved.parent().unwrap()).unwrap();
        fs::rename(music.join("Artist/Album/01 - Song.mp3"), &first_moved).unwrap();
        fs::rename(&sibling, &second_moved).unwrap();
        let origin = job.origin_url();
        let track = |path: &Path| crate::mediamonkey::MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            path: as_kept(path),
            source: &origin,
            ..Default::default()
        };
        crate::mediamonkey::make_library(
            &dir.path().join("MM5.DB"),
            &[track(&first_moved), track(&second_moved)],
        );
        service.set_player_database(Some(dir.path().join("MM5.DB")));

        assert_eq!(service.reconcile_history().unwrap(), 2);
        let (first, other) = (
            service.job(job.id).unwrap(),
            service.job(second.id).unwrap(),
        );
        let followed = [
            first.moved_to.clone().unwrap(),
            other.moved_to.clone().unwrap(),
        ];
        assert!(followed.contains(&text(&first_moved)));
        assert!(followed.contains(&text(&second_moved)));
    }

    #[test]
    fn downloads_from_before_files_said_so_learn_where_they_came_from() {
        let dir = TempDir::new().unwrap();
        let (service, job) = filed_download(dir.path(), "abc");
        let music = dir.path().join("music/Ritsu Downloads");
        // A download of another video, filed beside it.
        let other = music.join("Artist/Album/02 - Other.mp3");
        fs::copy(music.join("Artist/Album/01 - Song.mp3"), &other).unwrap();
        let mut second = job.clone();
        second.id = 0;
        second.video_id = "def".into();
        second.url = "https://youtu.be/def".into();
        second.file_path = Some("Artist/Album/02 - Other.mp3".into());
        service.db.insert(&second).unwrap();
        // One that is no audio at all: it can never be written to.
        let broken = music.join("Artist/Album/03 - Broken.mp3");
        fs::write(&broken, b"not really audio").unwrap();
        let mut third = job.clone();
        third.id = 0;
        third.video_id = "ghi".into();
        third.url = "https://youtu.be/ghi".into();
        third.file_path = Some("Artist/Album/03 - Broken.mp3".into());
        service.db.insert(&third).unwrap();
        let first = music.join("Artist/Album/01 - Song.mp3");
        let source_of = |path: &Path| crate::tags::read_source(path).unwrap();
        assert_eq!(source_of(&first), None);
        let length = fs::metadata(&first).unwrap().len();

        // One of them is playing in the player, which leaves Ritsu no way to write to it.
        #[cfg(windows)]
        let playing = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&other)
                .unwrap()
        };
        let marker = service.paths().roaming.join(".sources-tagged");
        service.mark_sources();
        assert_eq!(
            source_of(&first).as_deref(),
            Some("https://www.youtube.com/watch?v=abc")
        );
        // What the file says of itself is all that changed.
        let tags = crate::tags::read(&first).unwrap();
        assert_eq!(tags.meta.title, "Song");
        assert_eq!(tags.meta.track_number, Some(1));
        assert_eq!(
            fs::metadata(&first).unwrap().len(),
            length,
            "saying where it came from should not move its audio"
        );
        assert_eq!(fs::read(&broken).unwrap(), b"not really audio");
        #[cfg(windows)]
        {
            // It cannot even be read, so it is not said to say nothing.
            assert!(crate::tags::read_source(&other).is_err());
            assert!(!marker.exists(), "the pass is due again while one is left");
            drop(playing);
            service.mark_sources();
        }
        assert_eq!(
            source_of(&other).as_deref(),
            Some("https://www.youtube.com/watch?v=def")
        );
        assert!(marker.exists());
    }
}
