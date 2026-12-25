//! The background worker that turns queued jobs into files, one at a time.
//!
//! One job at a time keeps the order predictable and avoids tripping
//! YouTube's rate limits. Each job is: look up the video (unless its tags are
//! already known), download and convert to MP3 with yt-dlp, then tag the file
//! and move it into place.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use url::Url;

use crate::config::ConfigStore;
use crate::db::Db;
use crate::engine::EngineManager;
use crate::error::{Error, ErrorCode, Result};
use crate::events::{EventSink, JOBS_UPDATED};
use crate::library::Library;
use crate::metadata;
use crate::model::{Job, JobStatus, ProbeResult};
use crate::util::youtube_video_id;
use crate::ytdlp::{picture, CancelToken, DownloadProgress, Stage};

/// How often progress is written to the database and broadcast.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(300);

struct Worker {
    db: Arc<Db>,
    settings: Arc<ConfigStore>,
    engine: Arc<EngineManager>,
    /// Held while a download is filed into the library, so that a
    /// reordering cannot rename files around it.
    library_write_lock: Arc<Mutex<()>>,
    sink: OnceLock<EventSink>,
    /// Cancellation flags for the job being worked on.
    running: Mutex<HashMap<i64, CancelToken>>,
    current: AtomicI64,
}

/// Copies a progress report into the job.
fn apply_progress(job: &mut Job, progress: DownloadProgress) {
    if let Some(fraction) = progress.fraction {
        job.progress = fraction;
    }
    job.speed_bps = progress.speed_bps;
    job.eta_sec = progress.eta_sec;
    if progress.stage == Stage::Converting {
        job.speed_bps = None;
        job.eta_sec = None;
    }
}

/// The cover a file is given. A download queued from a lookup names the
/// album cover it found, fetched now that there is a file to put it in; when
/// it cannot be had, the video's thumbnail goes in after all when it has
/// one, as a download never fails over a cover.
fn cover_for(
    job: &Job,
    thumbnail: Option<&[u8]>,
    fetch: impl Fn(&str) -> Result<Vec<u8>>,
) -> Option<Vec<u8>> {
    let Some(address) = job.cover_url.as_deref() else {
        return thumbnail.map(<[u8]>::to_vec);
    };
    match fetch(address) {
        Ok(cover) => Some(cover),
        Err(error) => {
            log::warn!(
                "job {}: the album cover at {address} could not be fetched, so the track's own picture goes in when there is one: {}",
                job.id,
                error.message
            );
            thumbnail.map(<[u8]>::to_vec)
        }
    }
}

/// The cover a file is given, as [`cover_for`] has it, unless the job is
/// cancelled before or while it is fetched. Fetching can take a while, and a
/// job cancelled meanwhile is cancelled all the same, so that its file stays
/// out of the library.
fn cover_unless_cancelled(
    job: &Job,
    thumbnail: Option<&[u8]>,
    cancel: &CancelToken,
    fetch: impl Fn(&str) -> Result<Vec<u8>>,
) -> Result<Option<Vec<u8>>> {
    if cancel.is_cancelled() {
        return Err(Error::cancelled());
    }
    let cover = cover_for(job, thumbnail, fetch);
    if cancel.is_cancelled() {
        return Err(Error::cancelled());
    }
    Ok(cover)
}

/// Said of a link queued as one track that leads to a whole list of them.
pub(crate) const A_LIST_NOT_A_TRACK: &str = "That link leads to a playlist or a set, not to one track. Open it in Ritsu's popup, or paste it into the window, to choose which tracks to download from it.";

/// What the log says when a job turns out to be at another address than it
/// was queued under. That one is said as a file says where a track came
/// from, without the way in to a private track: a log travels with a bug
/// report, and the way in is the downloader's to give.
fn said_to_move(job: &Job, url: &str) -> String {
    format!(
        "job {} is at {url}, not at {}",
        job.id,
        crate::util::address_shared(&job.url)
    )
}

/// Takes what yt-dlp said of a link into the job queued for it, which was
/// queued without tags: a link that led to the track by another way, as a
/// SoundCloud short link does, gives way to the track's own address from now
/// on, and that is kept with the job, so that the track is known by it from
/// then on. A link that leads to a list of tracks is refused: each track is
/// a job of its own, chosen in a review.
fn adopt_probe(job: &mut Job, info: &serde_json::Value) -> Result<()> {
    if info.get("entries").is_some_and(serde_json::Value::is_array) {
        return Err(Error::invalid_request(A_LIST_NOT_A_TRACK));
    }
    let ProbeResult::Track {
        url,
        title,
        track,
        duration_sec,
        thumbnail,
        ..
    } = metadata::track_probe(info, &job.url)
    else {
        return Err(Error::invalid_request(A_LIST_NOT_A_TRACK));
    };
    if url != job.url {
        log::info!("{}", said_to_move(job, &url));
        job.url = url;
    }
    // YouTube's id of a video; a SoundCloud track's number is kept by no
    // job, as it is no id of the kind the library is searched by.
    job.video_id = Url::parse(&job.url)
        .ok()
        .and_then(|parsed| youtube_video_id(&parsed))
        .unwrap_or_default();
    job.title = title;
    job.duration_sec = duration_sec;
    job.thumbnail = thumbnail;
    job.track = *track;
    job.probe_pending = false;
    // What the titles now say about being a cover, for the popup following
    // this download.
    job.refresh_cover();
    Ok(())
}

impl Worker {
    fn emit(&self, topic: &str, payload: &str) {
        if let Some(sink) = self.sink.get() {
            sink(topic, payload);
        }
    }

    /// Persists a job and tells everyone about it.
    fn save(&self, job: &Job) -> Result<()> {
        self.db.update(job)?;
        self.emit(
            JOBS_UPDATED,
            &serde_json::to_string(job).unwrap_or_default(),
        );
        Ok(())
    }

    fn run_job(&self, job: &mut Job, cancel: &CancelToken) -> Result<()> {
        job.set_status(JobStatus::Probing);
        self.save(job)?;

        let ytdlp = self.engine.resolve()?;
        if job.probe_pending {
            // Asked about shallowly: a link queued from the browser's menu
            // may lead to a playlist, which is not read track by track to be
            // found so.
            let info = ytdlp.probe_shallow(&job.url)?;
            adopt_probe(job, &info)?;
        }

        let settings = self.settings.get();
        let library = Library::new(
            settings
                .library_dir
                .clone()
                .ok_or_else(|| Error::unavailable("Choose a music folder in Settings first."))?,
        );
        let track = job.track.clone();
        let url = job.url.clone();

        job.set_status(JobStatus::Downloading);
        self.save(job)?;
        let staging = library.staging_dir(job.id);
        let mut last_save = Instant::now() - PROGRESS_INTERVAL;
        let output = ytdlp.download(
            &url,
            &staging,
            settings.audio_quality,
            cancel,
            &mut |progress| {
                apply_progress(job, progress);
                let stage_changed = progress.stage == Stage::Converting;
                if stage_changed || last_save.elapsed() >= PROGRESS_INTERVAL {
                    last_save = Instant::now();
                    if let Err(error) = self.save(job) {
                        log::warn!("could not save progress for job {}: {error}", job.id);
                    }
                }
            },
        )?;

        job.progress = 1.0;
        job.speed_bps = None;
        job.eta_sec = None;
        job.set_status(JobStatus::Tagging);
        self.save(job)?;
        let thumbnail = picture(output.cover.as_deref(), job.thumbnail.as_deref(), &url)?;
        let cover = cover_unless_cancelled(job, thumbnail.as_deref(), cancel, |address| {
            crate::covers::from_url(address).map(|cover| cover.jpeg)
        })?;
        // The file is about to land in the library: hold the same lock the
        // reordering holds, so the folder stays still while it does.
        let _guard = self.library_write_lock.lock().expect("library write lock");
        // What the caller confirmed about the track being a cover, or what
        // the video's title said before it was cleaned of its decorations,
        // with a title the user typed read too.
        let mark = job
            .cover_mark
            .clone()
            .unwrap_or_else(|| metadata::cover_mark(&job.title, &track.title));
        let file_path = library.finalize(
            job.id,
            &output.file,
            cover.as_deref(),
            &track,
            &settings.layout_template,
            &mark,
            &job.origin_url(),
        )?;
        job.file_path = Some(file_path);
        job.progress = 1.0;
        job.set_status(JobStatus::Done);
        self.save(job)
    }

    fn process(&self, mut job: Job) {
        let cancel = CancelToken::new();
        self.running
            .lock()
            .expect("lock")
            .insert(job.id, cancel.clone());
        self.current.store(job.id, Ordering::SeqCst);
        let staging = self.staging_dir(&job);
        let outcome = self.run_job(&mut job, &cancel);
        self.running.lock().expect("lock").remove(&job.id);
        self.current.store(0, Ordering::SeqCst);

        if let Err(error) = outcome {
            // Half-written files never reach the library.
            let _ = fs::remove_dir_all(staging);
            if error.code == ErrorCode::Cancelled {
                job.error = None;
                job.set_status(JobStatus::Cancelled);
            } else {
                log::error!("job {} failed: {}", job.id, error.message);
                job.error = Some(error.message);
                job.set_status(JobStatus::Failed);
            }
            if let Err(save_error) = self.save(&job) {
                log::error!(
                    "could not record the outcome of job {}: {save_error}",
                    job.id
                );
            }
        }
    }

    fn staging_dir(&self, job: &Job) -> PathBuf {
        self.settings
            .get()
            .library_dir
            .map(Library::new)
            .map(|library| library.staging_dir(job.id))
            .unwrap_or_default()
    }

    fn work(self: Arc<Self>, wakeups: Receiver<()>) {
        loop {
            let next = match self.db.next_queued() {
                Ok(next) => next,
                Err(error) => {
                    log::error!("could not read the queue: {error}");
                    thread::sleep(Duration::from_secs(1));
                    None
                }
            };
            if let Some(job) = next {
                self.process(job);
                continue;
            }
            // Idle. A wake-up arrives when a job is queued; the timeout makes
            // sure a lost wake-up cannot leave the worker asleep for good.
            let _ = wakeups.recv_timeout(Duration::from_secs(2));
        }
    }
}

/// The running worker, seen from the threads that submit and cancel work.
pub struct Queue {
    worker: Arc<Worker>,
    wakeups: Sender<()>,
}

impl Queue {
    /// Starts the worker thread.
    pub fn start(
        db: Arc<Db>,
        settings: Arc<ConfigStore>,
        engine: Arc<EngineManager>,
        library_write_lock: Arc<Mutex<()>>,
    ) -> Self {
        Self::build(db, settings, engine, library_write_lock, true)
    }

    /// The same queue with no worker thread, so nothing is ever processed.
    /// Only tests want that, but the constructor is compiled everywhere.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn dormant(
        db: Arc<Db>,
        settings: Arc<ConfigStore>,
        engine: Arc<EngineManager>,
        library_write_lock: Arc<Mutex<()>>,
    ) -> Self {
        Self::build(db, settings, engine, library_write_lock, false)
    }

    fn build(
        db: Arc<Db>,
        settings: Arc<ConfigStore>,
        engine: Arc<EngineManager>,
        library_write_lock: Arc<Mutex<()>>,
        run: bool,
    ) -> Self {
        let worker = Arc::new(Worker {
            db,
            settings,
            engine,
            library_write_lock,
            sink: OnceLock::new(),
            running: Mutex::new(HashMap::new()),
            current: AtomicI64::new(0),
        });
        let (wakeups, receiver) = mpsc::channel();
        if run {
            let owner = Arc::clone(&worker);
            // The worker is a daemon in practice: it only touches the
            // database and child processes, and the process is a GUI app
            // that exits as a whole.
            thread::Builder::new()
                .name("ritsu-queue".into())
                .spawn(move || owner.work(receiver))
                .expect("the queue worker thread could not be started");
        }
        Self { worker, wakeups }
    }

    pub fn set_sink(&self, sink: EventSink) {
        let _ = self.worker.sink.set(sink);
    }

    pub fn wake(&self) {
        let _ = self.wakeups.send(());
    }

    /// Asks the worker to abort a job that is running right now. Returns
    /// `false` when the job is not the one being worked on.
    pub fn cancel_running(&self, id: i64) -> bool {
        match self.worker.running.lock().expect("lock").get(&id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    /// The job being worked on, if any.
    pub fn current(&self) -> Option<i64> {
        match self.worker.current.load(Ordering::SeqCst) {
            0 => None,
            id => Some(id),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::JobSource;

    #[test]
    fn what_the_log_says_of_a_job_s_new_address_leaves_the_way_in_out() {
        // Queued by the secret link, as that is how a private track is
        // reached, and found at the track's own address: the log says that
        // one, and not the secret link a job keeps.
        let mut job = Job::new(
            "https://soundcloud.com/forss/flickermood/s-VnXgH",
            JobSource::App,
        );
        job.id = 7;
        assert_eq!(
            said_to_move(&job, "https://soundcloud.com/forss/flickermood"),
            "job 7 is at https://soundcloud.com/forss/flickermood, not at https://soundcloud.com/forss/flickermood"
        );
        // The job keeps the link just the same: it is how the track is reached.
        assert_eq!(job.url, "https://soundcloud.com/forss/flickermood/s-VnXgH");
        // Any other link is said as it is.
        let job = Job::new(
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
            JobSource::App,
        );
        assert_eq!(
            said_to_move(&job, "https://soundcloud.com/forss/city-ports"),
            "job 0 is at https://soundcloud.com/forss/city-ports, not at https://on.soundcloud.com/qdzBWHKcafdYwHWW7"
        );
    }

    #[test]
    fn a_track_is_taken_at_its_own_address_with_what_was_said_of_it() {
        // Queued from a short link, and by the browser's menu, so with no tags.
        let mut job = Job::new(
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
            JobSource::Extension,
        );
        assert!(job.probe_pending);
        let said = serde_json::json!({
            "id": "293",
            "webpage_url": "https://soundcloud.com/forss/flickermood",
            "title": "Flickermood",
            "duration": 213.886,
            "artists": ["Forss"],
            "genre": "Electronic",
            "thumbnail": "https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg"
        });
        adopt_probe(&mut job, &said).unwrap();
        // At the address SoundCloud keeps for it from now on; and without a
        // number for an id, which would be taken for a video's.
        assert_eq!(job.url, "https://soundcloud.com/forss/flickermood");
        assert_eq!(job.video_id, "");
        assert_eq!(job.title, "Flickermood");
        assert_eq!(job.duration_sec, Some(214));
        assert_eq!(job.track.artist, "Forss");
        assert_eq!(
            job.thumbnail.as_deref(),
            Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg")
        );
        assert!(!job.probe_pending);

        // A video keeps its link as given, and the id YouTube knows it by.
        let mut job = Job::new("https://youtu.be/dQw4w9WgXcQ?t=43", JobSource::App);
        let said = serde_json::json!({
            "id": "dQw4w9WgXcQ",
            "title": "Rick Astley - Never Gonna Give You Up",
            "duration": 213,
            "channel": "Rick Astley"
        });
        adopt_probe(&mut job, &said).unwrap();
        assert_eq!(job.url, "https://youtu.be/dQw4w9WgXcQ?t=43");
        assert_eq!(job.video_id, "dQw4w9WgXcQ");
    }

    #[test]
    fn a_link_that_leads_to_a_list_is_refused_rather_than_taken_for_one_track() {
        let mut job = Job::new(
            "https://on.soundcloud.com/leading-to-a-set",
            JobSource::Extension,
        );
        let listed = serde_json::json!({
            "_type": "playlist",
            "title": "Soulhack",
            "entries": [{ "id": "293", "title": "Flickermood" }]
        });
        let error = adopt_probe(&mut job, &listed).unwrap_err();
        assert_eq!(error.message, A_LIST_NOT_A_TRACK);
        // Nothing of the list is taken for the track: the job stays as it
        // was queued, with nothing said of it yet.
        assert!(job.probe_pending);
        assert_eq!(job.title, "");
        assert!(job.thumbnail.is_none());
    }

    #[test]
    fn progress_updates_the_job_without_leaving_the_download_stage() {
        let mut job = Job::new("https://youtu.be/x", crate::model::JobSource::App);
        apply_progress(
            &mut job,
            DownloadProgress {
                fraction: Some(0.5),
                speed_bps: Some(1000),
                eta_sec: Some(9),
                stage: Stage::Downloading,
            },
        );
        assert_eq!(job.progress, 0.5);
        assert_eq!(job.speed_bps, Some(1000));

        apply_progress(
            &mut job,
            DownloadProgress {
                stage: Stage::Converting,
                ..DownloadProgress::default()
            },
        );
        // The fraction stays where it was; speed and ETA no longer mean
        // anything while ffmpeg is encoding.
        assert_eq!(job.progress, 0.5);
        assert_eq!(job.speed_bps, None);
        assert_eq!(job.eta_sec, None);
        assert_eq!(job.status, JobStatus::Queued);
    }

    #[test]
    fn the_file_gets_the_album_cover_a_lookup_found_and_otherwise_the_thumbnail() {
        let mut job = Job::new("https://youtu.be/x", crate::model::JobSource::App);
        let thumbnail = [0xFF, 0xD8, 1, 2];
        let album_cover = [0xFF, 0xD8, 9, 9];
        // A download that names no album cover has the thumbnail, and asks for nothing.
        let asked = std::cell::Cell::new(0);
        assert_eq!(
            cover_for(&job, Some(&thumbnail), |_| {
                asked.set(asked.get() + 1);
                Ok(album_cover.to_vec())
            }),
            Some(thumbnail.to_vec())
        );
        assert_eq!(asked.get(), 0);

        // One from a lookup gets the album cover it named.
        job.cover_url = Some("https://coverartarchive.org/release/x/front".into());
        let fetch = |address: &str| {
            assert_eq!(address, "https://coverartarchive.org/release/x/front");
            Ok(album_cover.to_vec())
        };
        assert_eq!(
            cover_for(&job, Some(&thumbnail), fetch),
            Some(album_cover.to_vec())
        );
        // Also when there is no thumbnail to speak of.
        assert_eq!(cover_for(&job, None, fetch), Some(album_cover.to_vec()));

        // An album cover that cannot be had costs the file its thumbnail, not its download.
        let missing = |_: &str| {
            Err(Error::unavailable(
                "Could not download the image (HTTP 404).",
            ))
        };
        assert_eq!(
            cover_for(&job, Some(&thumbnail), missing),
            Some(thumbnail.to_vec())
        );
        assert_eq!(cover_for(&job, None, missing), None);
    }

    #[test]
    fn a_job_cancelled_while_its_cover_is_fetched_is_cancelled_all_the_same() {
        let mut job = Job::new("https://youtu.be/x", crate::model::JobSource::App);
        job.cover_url = Some("https://coverartarchive.org/release/x/front".into());
        let thumbnail = [0xFF, 0xD8, 1, 2];
        let album_cover = [0xFF, 0xD8, 9, 9];
        let fetch = |_: &str| Ok(album_cover.to_vec());
        // Left alone, the cover is had and the job goes on.
        assert_eq!(
            cover_unless_cancelled(&job, Some(&thumbnail), &CancelToken::new(), fetch).unwrap(),
            Some(album_cover.to_vec())
        );

        // Cancelled while the cover was fetched, which can take a while: that
        // is what the job came to, cover or no.
        let cancel = CancelToken::new();
        let outcome = cover_unless_cancelled(&job, Some(&thumbnail), &cancel, |_| {
            cancel.cancel();
            Ok(album_cover.to_vec())
        });
        assert_eq!(outcome.unwrap_err().code, ErrorCode::Cancelled);

        // Cancelled before: nothing is fetched, as nothing would come of it.
        let asked = std::cell::Cell::new(0);
        let cancel = CancelToken::new();
        cancel.cancel();
        let outcome = cover_unless_cancelled(&job, Some(&thumbnail), &cancel, |_| {
            asked.set(asked.get() + 1);
            Ok(album_cover.to_vec())
        });
        assert_eq!(outcome.unwrap_err().code, ErrorCode::Cancelled);
        assert_eq!(asked.get(), 0);
    }
}
