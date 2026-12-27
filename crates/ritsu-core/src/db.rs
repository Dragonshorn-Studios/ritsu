//! The queue and history of downloads, kept in SQLite.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::error::Result;
use crate::model::{Job, JobStatus, TrackMeta};
use crate::tags::CoverMark;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS jobs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    url           TEXT NOT NULL,
    video_id      TEXT NOT NULL DEFAULT '',
    title         TEXT NOT NULL DEFAULT '',
    track_title   TEXT NOT NULL,
    artist        TEXT NOT NULL,
    album         TEXT NOT NULL DEFAULT '',
    album_artist  TEXT NOT NULL DEFAULT '',
    track_number  INTEGER,
    year          INTEGER,
    genre         TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL,
    progress      REAL NOT NULL DEFAULT 0,
    speed_bps     INTEGER,
    eta_sec       INTEGER,
    error         TEXT,
    file_path     TEXT,
    source        TEXT NOT NULL,
    batch_id      TEXT,
    batch_title   TEXT,
    thumbnail     TEXT,
    duration_sec  INTEGER,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    finished_at   INTEGER,
    probe_pending INTEGER NOT NULL DEFAULT 1,
    cover_mark    TEXT,
    moved_to      TEXT,
    cover_url     TEXT
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS jobs_batch ON jobs(batch_id);
";

const COLUMNS: &str = "id, url, video_id, title, track_title, artist, album, album_artist, \
     track_number, year, genre, status, progress, speed_bps, eta_sec, error, file_path, \
     source, batch_id, batch_title, thumbnail, duration_sec, created_at, updated_at, \
     finished_at, probe_pending, cover_mark, moved_to, cover_url";

/// Columns a database from an earlier version lacks, with what they hold.
/// A database made before a column existed keeps its table, as `CREATE TABLE
/// IF NOT EXISTS` leaves it alone, so they are added to it.
const ADDED_COLUMNS: &[(&str, &str)] = &[
    ("cover_mark", "TEXT"),
    ("moved_to", "TEXT"),
    ("cover_url", "TEXT"),
];

fn add_missing_columns(conn: &Connection) -> rusqlite::Result<()> {
    let present: Vec<String> = conn
        .prepare("PRAGMA table_info(jobs)")?
        .query_map([], |row| row.get(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (column, kind) in ADDED_COLUMNS {
        if !present.iter().any(|name| name == column) {
            conn.execute_batch(&format!("ALTER TABLE jobs ADD COLUMN {column} {kind};"))?;
        }
    }
    Ok(())
}

/// Which jobs a listing wants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobFilter {
    /// Queued or in progress, oldest first.
    Active,
    /// Done, failed or cancelled, newest first.
    Finished,
}

/// SQLite has no unsigned integers; the few `u64` fields are stored as i64.
fn to_i64(value: Option<u64>) -> Option<i64> {
    value.map(|v| v.min(i64::MAX as u64) as i64)
}

fn to_u64(value: Option<i64>) -> Option<u64> {
    value.map(|v| v.max(0) as u64)
}

/// A job's confirmed cover mark as it is stored; `None` when nothing was.
fn cover_mark_json(job: &Job) -> Result<Option<String>> {
    job.cover_mark
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(Into::into)
}

fn row_to_job(row: &Row<'_>) -> rusqlite::Result<Job> {
    let status: String = row.get("status")?;
    let source: String = row.get("source")?;
    let mut job = Job {
        id: row.get("id")?,
        url: row.get("url")?,
        video_id: row.get("video_id")?,
        title: row.get("title")?,
        track: TrackMeta {
            title: row.get("track_title")?,
            artist: row.get("artist")?,
            album: row.get("album")?,
            album_artist: row.get("album_artist")?,
            track_number: row.get("track_number")?,
            year: row.get("year")?,
            genre: row.get("genre")?,
        },
        cover: None,
        status: JobStatus::parse(&status).unwrap_or(JobStatus::Failed),
        progress: row.get("progress")?,
        speed_bps: to_u64(row.get("speed_bps")?),
        eta_sec: to_u64(row.get("eta_sec")?),
        error: row.get("error")?,
        file_path: row.get("file_path")?,
        source: crate::model::JobSource::parse(&source).unwrap_or(crate::model::JobSource::App),
        batch_id: row.get("batch_id")?,
        batch_title: row.get("batch_title")?,
        thumbnail: row.get("thumbnail")?,
        duration_sec: to_u64(row.get("duration_sec")?),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        finished_at: row.get("finished_at")?,
        wait_sec: None,
        probe_pending: row.get::<_, i64>("probe_pending")? != 0,
        cover_mark: None,
        file_location: None,
        moved_to: row.get("moved_to")?,
        cover_url: row.get("cover_url")?,
    };
    // What someone confirmed about the track being a cover is kept as it
    // was written; a column that does not read back is nothing's word.
    if let Some(json) = row.get::<_, Option<String>>("cover_mark")? {
        match serde_json::from_str::<CoverMark>(&json) {
            Ok(mark) => job.cover_mark = Some(mark),
            Err(error) => log::warn!("job {}: unreadable cover mark: {error}", job.id),
        }
    }
    // Not a column: what the titles say is worked out on every read, so
    // that it cannot fall behind them.
    job.refresh_cover();
    Ok(job)
}

pub struct Db {
    conn: Mutex<Connection>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        crate::paths::ensure_parent(path)?;
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
        conn.execute_batch(SCHEMA)?;
        add_missing_columns(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Stores a new job and gives it its id.
    pub fn insert(&self, job: &Job) -> Result<Job> {
        let conn = self.conn.lock().expect("db lock");
        conn.execute(
            "INSERT INTO jobs (url, video_id, title, track_title, artist, album, album_artist, \
             track_number, year, genre, status, progress, speed_bps, eta_sec, error, file_path, \
             source, batch_id, batch_title, thumbnail, duration_sec, created_at, updated_at, \
             finished_at, probe_pending, cover_mark, moved_to, cover_url) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, \
             ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)",
            params![
                job.url,
                job.video_id,
                job.title,
                job.track.title,
                job.track.artist,
                job.track.album,
                job.track.album_artist,
                job.track.track_number,
                job.track.year,
                job.track.genre,
                job.status.as_str(),
                job.progress,
                to_i64(job.speed_bps),
                to_i64(job.eta_sec),
                job.error,
                job.file_path,
                job.source.as_str(),
                job.batch_id,
                job.batch_title,
                job.thumbnail,
                to_i64(job.duration_sec),
                job.created_at,
                job.updated_at,
                job.finished_at,
                job.probe_pending as i64,
                cover_mark_json(job)?,
                job.moved_to,
                job.cover_url,
            ],
        )?;
        // As a read would give it back: the hint is worked out from the titles.
        let mut stored = Job {
            id: conn.last_insert_rowid(),
            ..job.clone()
        };
        stored.refresh_cover();
        Ok(stored)
    }

    /// Writes back every mutable field of a job. Its address is one: a
    /// worker that finds a job's link leads to the track by another way, as a
    /// SoundCloud short link does, keeps the track's own address from then
    /// on, and a download tried again after it must stay known by it.
    pub fn update(&self, job: &Job) -> Result<()> {
        let conn = self.conn.lock().expect("db lock");
        conn.execute(
            "UPDATE jobs SET video_id = ?2, title = ?3, track_title = ?4, artist = ?5, album = ?6, \
             album_artist = ?7, track_number = ?8, year = ?9, genre = ?10, status = ?11, \
             progress = ?12, speed_bps = ?13, eta_sec = ?14, error = ?15, file_path = ?16, \
             finished_at = ?17, updated_at = ?18, probe_pending = ?19, cover_mark = ?20, \
             moved_to = ?21, cover_url = ?22, url = ?23, thumbnail = ?24, duration_sec = ?25 \
             WHERE id = ?1",
            params![
                job.id,
                job.video_id,
                job.title,
                job.track.title,
                job.track.artist,
                job.track.album,
                job.track.album_artist,
                job.track.track_number,
                job.track.year,
                job.track.genre,
                job.status.as_str(),
                job.progress,
                to_i64(job.speed_bps),
                to_i64(job.eta_sec),
                job.error,
                job.file_path,
                job.finished_at,
                job.updated_at,
                job.probe_pending as i64,
                cover_mark_json(job)?,
                job.moved_to,
                job.cover_url,
                job.url,
                job.thumbnail,
                to_i64(job.duration_sec),
            ],
        )?;
        Ok(())
    }

    /// Records where the file of a finished download was last seen outside
    /// the music folder, or that it is nowhere Ritsu could find. Only a
    /// finished job is touched, and nothing else in it: one that was queued
    /// again meanwhile is being worked on, and the place a row takes in the
    /// history is set by when it finished, not by where its file went.
    pub fn set_moved_to(&self, id: i64, moved_to: Option<&str>) -> Result<bool> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn.execute(
            "UPDATE jobs SET moved_to = ?2 WHERE id = ?1 AND status = 'done'",
            params![id, moved_to],
        )? > 0)
    }

    /// Every finished download that was ever filed, oldest first: what a look
    /// for files that moved has to go through.
    pub fn finished_with_files(&self) -> Result<Vec<Job>> {
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM jobs \
             WHERE status = 'done' AND file_path IS NOT NULL ORDER BY id ASC"
        ))?;
        let jobs = statement
            .query_map([], row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(jobs)
    }

    pub fn get(&self, id: i64) -> Result<Option<Job>> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM jobs WHERE id = ?1"),
                params![id],
                row_to_job,
            )
            .optional()?)
    }

    /// Which jobs belong to a list, and in what order they come in it.
    fn of_list(filter: JobFilter) -> (&'static str, &'static str) {
        match filter {
            JobFilter::Active => (
                "status IN ('queued', 'probing', 'downloading', 'tagging')",
                "id ASC",
            ),
            JobFilter::Finished => (
                "status IN ('done', 'failed', 'cancelled')",
                "COALESCE(finished_at, updated_at) DESC, id DESC",
            ),
        }
    }

    pub fn list(&self, filter: JobFilter, limit: usize) -> Result<Vec<Job>> {
        let (condition, order) = Self::of_list(filter);
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM jobs WHERE {condition} ORDER BY {order} LIMIT ?1"
        ))?;
        let jobs = statement
            .query_map(params![limit as i64], row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(jobs)
    }

    /// The rest of every batch these jobs are of, so that a list is never
    /// cut inside a batch, which the window lists under one name and acts on
    /// as a whole. Of a list that is finished, the rest of it as finished: a
    /// track still in the queue is not pulled into it. Of one still in the
    /// queue, every track of the batch, its finished ones too, however long
    /// ago they finished: the finished list holds only the latest of them,
    /// and an album asked for again long after would be listed without the
    /// tracks it had already. They come in the order they were queued.
    pub fn batch_mates(&self, listed: &[Job], filter: JobFilter) -> Result<Vec<Job>> {
        let mut batches: Vec<&str> = listed
            .iter()
            .filter_map(|job| job.batch_id.as_deref())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if batches.is_empty() {
            return Ok(Vec::new());
        }
        batches.sort_unstable();
        let listed_ids: HashSet<i64> = listed.iter().map(|job| job.id).collect();
        // Which of a batch's tracks belong to the list with it.
        let condition = match filter {
            JobFilter::Active => "1 = 1",
            JobFilter::Finished => Self::of_list(filter).0,
        };
        let marks = vec!["?"; batches.len()].join(", ");
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM jobs WHERE batch_id IN ({marks}) AND {condition} ORDER BY id ASC"
        ))?;
        let jobs = statement
            .query_map(rusqlite::params_from_iter(batches.iter()), row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .filter(|job| !listed_ids.contains(&job.id))
            .collect();
        Ok(jobs)
    }

    pub fn get_many(&self, ids: &[i64]) -> Result<Vec<Job>> {
        let conn = self.conn.lock().expect("db lock");
        let mut jobs = Vec::new();
        for id in ids {
            if let Some(job) = conn
                .query_row(
                    &format!("SELECT {COLUMNS} FROM jobs WHERE id = ?1"),
                    params![id],
                    row_to_job,
                )
                .optional()?
            {
                jobs.push(job);
            }
        }
        Ok(jobs)
    }

    /// For each of these videos, at most two jobs: the newest one waiting or
    /// running, and the newest finished download. Jobs that failed or were
    /// cancelled are left out, as they say nothing about what is in the
    /// library. A video is matched by its YouTube id, or by its address.
    pub fn newest_per_video(&self, video_ids: &[String], urls: &[String]) -> Result<Vec<Job>> {
        let mut conditions = Vec::new();
        let mut values: Vec<&str> = Vec::new();
        for (column, items) in [("video_id", video_ids), ("url", urls)] {
            if !items.is_empty() {
                let marks = vec!["?"; items.len()].join(", ");
                conditions.push(format!("{column} IN ({marks})"));
                values.extend(items.iter().map(String::as_str));
            }
        }
        if values.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM (
                 SELECT *, ROW_NUMBER() OVER (
                     PARTITION BY CASE WHEN video_id <> '' THEN 'v' || video_id ELSE 'u' || url END,
                                  CASE WHEN status = 'done' THEN 'done' ELSE 'active' END
                     ORDER BY id DESC
                 ) AS newest
                 FROM jobs
                 WHERE status IN ('queued', 'probing', 'downloading', 'tagging', 'done')
                   AND ({})
             )
             WHERE newest = 1
             ORDER BY id DESC",
            conditions.join(" OR ")
        ))?;
        let jobs = statement
            .query_map(rusqlite::params_from_iter(values), row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(jobs)
    }

    /// The oldest queued job.
    pub fn next_queued(&self) -> Result<Option<Job>> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn
            .query_row(
                &format!(
                    "SELECT {COLUMNS} FROM jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 1"
                ),
                [],
                row_to_job,
            )
            .optional()?)
    }

    /// 1-based position among queued jobs, or `None` when the job is not
    /// queued.
    pub fn queue_position(&self, id: i64) -> Result<Option<usize>> {
        let conn = self.conn.lock().expect("db lock");
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND id < ?1",
            params![id],
            |row| row.get(0),
        )?;
        let queued: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM jobs WHERE status = 'queued' AND id = ?1",
            params![id],
            |row| row.get(0),
        )?;
        Ok(queued.then_some(count as usize + 1))
    }

    pub fn active_count(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db lock");
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM jobs WHERE status IN ('queued', 'probing', 'downloading', 'tagging')",
            [],
            |row| row.get(0),
        )?;
        Ok(count as usize)
    }

    /// A queued or running job for the same video, if there is one.
    pub fn find_active_by_url(&self, url: &str) -> Result<Option<Job>> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn
            .query_row(
                &format!(
                    "SELECT {COLUMNS} FROM jobs WHERE url = ?1 \
                     AND status IN ('queued', 'probing', 'downloading', 'tagging') ORDER BY id DESC LIMIT 1"
                ),
                params![url],
                row_to_job,
            )
            .optional()?)
    }

    /// The video title each library file was downloaded from, by its path
    /// relative to the library; the newest job for a file wins. Paths are
    /// kept current by `retarget` and `retarget_all`, so this still holds
    /// after a track has been renamed.
    ///
    /// The whole history is read rather than a list of paths: a library can
    /// hold more files than SQLite takes bound values in one statement.
    pub fn source_titles(&self) -> Result<HashMap<String, String>> {
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(
            "SELECT file_path, title, MAX(id) FROM jobs \
             WHERE file_path IS NOT NULL AND title <> '' GROUP BY file_path",
        )?;
        let titles = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        Ok(titles)
    }

    /// Puts jobs that were mid-flight when the app last closed back in the
    /// queue.
    pub fn requeue_interrupted(&self) -> Result<Vec<Job>> {
        let conn = self.conn.lock().expect("db lock");
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM jobs WHERE status IN ('probing', 'downloading', 'tagging')"
        ))?;
        let interrupted = statement
            .query_map([], row_to_job)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        for job in &interrupted {
            conn.execute(
                "UPDATE jobs SET status = 'queued', progress = 0, speed_bps = NULL, eta_sec = NULL \
                 WHERE id = ?1",
                params![job.id],
            )?;
        }
        drop(conn);
        let mut restored = Vec::new();
        for job in interrupted {
            let mut job = job;
            job.status = JobStatus::Queued;
            job.progress = 0.0;
            job.speed_bps = None;
            job.eta_sec = None;
            restored.push(job);
        }
        Ok(restored)
    }

    pub fn delete(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn.execute("DELETE FROM jobs WHERE id = ?1", params![id])? > 0)
    }

    pub fn clear_finished(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn.execute(
            "DELETE FROM jobs WHERE status IN ('done', 'failed', 'cancelled')",
            [],
        )?)
    }

    /// Points jobs at a file that was renamed by retagging.
    pub fn retarget(&self, old_path: &str, new_path: &str) -> Result<usize> {
        let conn = self.conn.lock().expect("db lock");
        Ok(conn.execute(
            "UPDATE jobs SET file_path = ?2 WHERE file_path = ?1",
            params![old_path, new_path],
        )?)
    }

    /// Points jobs at files that were renamed, for a whole reordering at
    /// once. Renames can trade places — track two taking the name track one
    /// is giving up — and applying them one by one would then move a row
    /// onto a path another row is about to leave, pointing two jobs at one
    /// file. So every rename first goes to a name of its own, and only then
    /// to its destination; both passes run in one transaction, so the
    /// history is either wholly before or wholly after the reordering.
    pub fn retarget_all(&self, renames: &[(String, String)]) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        let transaction = conn.transaction()?;
        for (index, (old, _)) in renames.iter().enumerate() {
            transaction.execute(
                "UPDATE jobs SET file_path = ?2 WHERE file_path = ?1",
                params![old, format!("{old}\u{2026}{}", index + 1)],
            )?;
        }
        for (index, (old, new)) in renames.iter().enumerate() {
            transaction.execute(
                "UPDATE jobs SET file_path = ?2 WHERE file_path = ?1",
                params![format!("{old}\u{2026}{}", index + 1), new],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::model::{CoverHint, JobSource, TrackMeta};

    fn job(url: &str) -> Job {
        let mut job = Job::new(url, JobSource::Extension);
        job.title = "Some Video".into();
        job.track = TrackMeta {
            title: "Song".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            album_artist: String::new(),
            track_number: Some(2),
            year: Some(2000),
            genre: String::new(),
        };
        job.probe_pending = false;
        job.refresh_cover();
        job
    }

    #[test]
    fn jobs_round_trip_through_the_database() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("nested/ritsu.sqlite")).unwrap();
        let stored = db.insert(&job("https://youtu.be/abc")).unwrap();
        assert_eq!(stored.id, 1);
        assert_eq!(db.insert(&job("https://youtu.be/def")).unwrap().id, 2);

        let loaded = db.get(1).unwrap().unwrap();
        assert_eq!(loaded, stored);
        assert_eq!(loaded.track.track_number, Some(2));
        assert!(!loaded.probe_pending);
        assert_eq!(loaded.source, JobSource::Extension);
        assert!(db.get(99).unwrap().is_none());
    }

    #[test]
    fn what_a_download_learned_of_its_track_is_kept_with_it() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut job = db
            .insert(&job("https://on.soundcloud.com/qdzBWHKcafdYwHWW7"))
            .unwrap();
        // What the worker learned when it looked the link up: the track's
        // own address, and what it was told of the track there.
        job.url = "https://soundcloud.com/forss/flickermood".into();
        job.thumbnail =
            Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg".into());
        job.duration_sec = Some(214);
        db.update(&job).unwrap();

        let loaded = db.get(job.id).unwrap().unwrap();
        assert_eq!(loaded.url, "https://soundcloud.com/forss/flickermood");
        assert_eq!(loaded.thumbnail, job.thumbnail);
        assert_eq!(loaded.duration_sec, Some(214));
        // So the track is known by that address from then on: it is found
        // waiting there, and is not queued a second time.
        let waiting = db
            .find_active_by_url("https://soundcloud.com/forss/flickermood")
            .unwrap()
            .unwrap();
        assert_eq!(waiting.id, job.id);
    }

    #[test]
    fn the_cover_hint_is_worked_out_from_the_titles_on_every_read() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut draft = job("https://youtu.be/abc");
        draft.title = "Alohaii - Here We Go (The Beatles cover)".into();
        draft.refresh_cover();
        let stored = db.insert(&draft).unwrap();
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        assert_eq!(db.insert(&job("https://youtu.be/def")).unwrap().cover, None);
    }

    #[test]
    fn a_confirmed_cover_mark_is_kept_and_says_what_the_hint_does() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut draft = job("https://youtu.be/abc");
        draft.title = "Alohaii - Here We Go [MV]".into();
        draft.cover_mark = Some(CoverMark {
            is_cover: true,
            original_artist: "The Beatles".into(),
        });
        let stored = db.insert(&draft).unwrap();
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover_mark,
            draft.cover_mark
        );
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        // Kept through an update as well, and cleared when it is taken back.
        let mut updated = db.get(stored.id).unwrap().unwrap();
        updated.cover_mark = None;
        db.update(&updated).unwrap();
        let reloaded = db.get(stored.id).unwrap().unwrap();
        assert_eq!(reloaded.cover_mark, None);
        assert_eq!(reloaded.cover, None);
    }

    #[test]
    fn a_database_from_before_the_cover_mark_gets_its_column() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("db.sqlite");
        // What an earlier version left behind: the table without the column.
        {
            let db = Db::open(&path).unwrap();
            db.insert(&job("https://youtu.be/abc")).unwrap();
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("ALTER TABLE jobs DROP COLUMN cover_mark;")
                .unwrap();
        }
        let db = Db::open(&path).unwrap();
        let mut marked = job("https://youtu.be/def");
        marked.cover_mark = Some(CoverMark {
            is_cover: true,
            original_artist: "The Beatles".into(),
        });
        let stored = db.insert(&marked).unwrap();
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover_mark,
            marked.cover_mark
        );
        // The row that was there before says nothing, rather than failing.
        assert_eq!(db.list(JobFilter::Active, 10).unwrap().len(), 2);
    }

    #[test]
    fn a_database_from_before_the_moved_to_gets_its_column() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("db.sqlite");
        // What an earlier version left behind: the table without the column.
        {
            let db = Db::open(&path).unwrap();
            db.insert(&job("https://youtu.be/abc")).unwrap();
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("ALTER TABLE jobs DROP COLUMN moved_to;")
                .unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(db.list(JobFilter::Active, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_database_from_before_the_cover_address_gets_its_column() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("db.sqlite");
        // What an earlier version left behind: the table without the column.
        {
            let db = Db::open(&path).unwrap();
            db.insert(&job("https://youtu.be/abc")).unwrap();
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("ALTER TABLE jobs DROP COLUMN cover_url;")
                .unwrap();
        }
        let db = Db::open(&path).unwrap();
        // The download that was there has no cover address to fetch.
        let before = db.list(JobFilter::Active, 10).unwrap().remove(0);
        assert_eq!(before.cover_url, None);

        // One queued with an address keeps it, and does not send it to a form.
        let mut with_cover = job("https://youtu.be/def");
        with_cover.cover_url = Some("https://coverartarchive.org/release/x/front".into());
        let stored = db.insert(&with_cover).unwrap();
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover_url,
            with_cover.cover_url
        );
        let mut stored = stored;
        assert!(!serde_json::to_string(&stored).unwrap().contains("coverUrl"));
        // Written back as the download goes on, the address stays with the job.
        db.update(&stored).unwrap();
        assert_eq!(
            db.get(stored.id).unwrap().unwrap().cover_url,
            with_cover.cover_url
        );
        stored.cover_url = None;
        db.update(&stored).unwrap();
        assert_eq!(db.get(stored.id).unwrap().unwrap().cover_url, None);
    }

    #[test]
    fn the_file_of_a_finished_download_is_followed_to_where_it_went() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut done = db.insert(&job("https://youtu.be/abc")).unwrap();
        done.file_path = Some("A/01.mp3".into());
        done.set_status(JobStatus::Done);
        db.update(&done).unwrap();
        let queued = db.insert(&job("https://youtu.be/def")).unwrap();

        // Gone from the music folder, and seen in the player's library since.
        assert!(db
            .set_moved_to(done.id, Some("C:\\Music\\A\\01.mp3"))
            .unwrap());
        let followed = db.get(done.id).unwrap().unwrap();
        assert_eq!(followed.moved_to.as_deref(), Some("C:\\Music\\A\\01.mp3"));
        // Nothing else in the row went with it.
        assert_eq!(followed.file_path.as_deref(), Some("A/01.mp3"));
        assert_eq!(followed.updated_at, done.updated_at);

        // A job that is waiting again is left alone, and so is one that is not.
        assert!(!db
            .set_moved_to(queued.id, Some("C:\\Music\\B.mp3"))
            .unwrap());
        assert!(db.get(queued.id).unwrap().unwrap().moved_to.is_none());
        assert!(!db.set_moved_to(99, None).unwrap());

        // Saying it is nowhere takes the place away again.
        assert!(db.set_moved_to(done.id, None).unwrap());
        assert!(db.get(done.id).unwrap().unwrap().moved_to.is_none());
    }

    #[test]
    fn only_finished_downloads_that_were_filed_are_looked_for() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let file = |url: &str, status: JobStatus, file: Option<&str>| {
            let mut job = db.insert(&job(url)).unwrap();
            job.file_path = file.map(str::to_string);
            job.set_status(status);
            db.update(&job).unwrap();
            job
        };
        let one = file("https://youtu.be/one", JobStatus::Done, Some("A/01.mp3"));
        file("https://youtu.be/two", JobStatus::Failed, Some("A/02.mp3"));
        file("https://youtu.be/three", JobStatus::Done, None);
        let four = file("https://youtu.be/four", JobStatus::Done, Some("A/04.mp3"));
        file("https://youtu.be/five", JobStatus::Queued, Some("A/05.mp3"));

        let found: Vec<i64> = db
            .finished_with_files()
            .unwrap()
            .iter()
            .map(|job| job.id)
            .collect();
        assert_eq!(found, vec![one.id, four.id]);
    }

    #[test]
    fn listings_split_active_from_finished() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let first = db.insert(&job("https://youtu.be/1")).unwrap();
        let second = db.insert(&job("https://youtu.be/2")).unwrap();
        let third = db.insert(&job("https://youtu.be/3")).unwrap();

        assert_eq!(db.active_count().unwrap(), 3);
        assert_eq!(db.queue_position(first.id).unwrap(), Some(1));
        assert_eq!(db.queue_position(third.id).unwrap(), Some(3));
        assert_eq!(db.next_queued().unwrap().unwrap().id, first.id);

        let mut finished = second.clone();
        finished.set_status(JobStatus::Done);
        db.update(&finished).unwrap();
        let mut working = first.clone();
        working.set_status(JobStatus::Downloading);
        db.update(&working).unwrap();

        let active: Vec<i64> = db
            .list(JobFilter::Active, 50)
            .unwrap()
            .iter()
            .map(|j| j.id)
            .collect();
        assert_eq!(active, vec![first.id, third.id]);
        let finished: Vec<i64> = db
            .list(JobFilter::Finished, 50)
            .unwrap()
            .iter()
            .map(|j| j.id)
            .collect();
        assert_eq!(finished, vec![second.id]);
        assert_eq!(db.queue_position(first.id).unwrap(), None);
        assert_eq!(db.get_many(&[third.id, 999]).unwrap().len(), 1);
    }

    #[test]
    fn interrupted_jobs_go_back_in_the_queue() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut job = db.insert(&job("https://youtu.be/1")).unwrap();
        job.set_status(JobStatus::Tagging);
        db.update(&job).unwrap();

        let restored = db.requeue_interrupted().unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].status, JobStatus::Queued);
        assert_eq!(db.next_queued().unwrap().unwrap().status, JobStatus::Queued);
        assert!(db.requeue_interrupted().unwrap().is_empty());
    }

    #[test]
    fn duplicates_deletion_and_retargeting() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        db.insert(&job("https://youtu.be/same")).unwrap();
        assert!(db
            .find_active_by_url("https://youtu.be/same")
            .unwrap()
            .is_some());
        assert!(db
            .find_active_by_url("https://youtu.be/other")
            .unwrap()
            .is_none());

        let mut done = db.insert(&job("https://youtu.be/x")).unwrap();
        done.file_path = Some("A/B.mp3".into());
        done.set_status(JobStatus::Done);
        db.update(&done).unwrap();
        assert_eq!(db.retarget("A/B.mp3", "C/D.mp3").unwrap(), 1);
        assert_eq!(
            db.get(done.id).unwrap().unwrap().file_path.as_deref(),
            Some("C/D.mp3")
        );

        assert!(db.delete(done.id).unwrap());
        assert!(!db.delete(done.id).unwrap());
        db.insert(&job("https://youtu.be/y")).unwrap();
        assert_eq!(db.clear_finished().unwrap(), 0);
    }

    #[test]
    fn retargeting_a_whole_reordering_survives_renames_that_trade_places() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let with_file = |url: &str, file: &str| {
            let mut job = db.insert(&job(url)).unwrap();
            job.file_path = Some(file.into());
            db.update(&job).unwrap();
            job
        };
        let one = with_file("https://youtu.be/one", "A/01 - Same.mp3");
        let two = with_file("https://youtu.be/two", "A/02 - Same.mp3");

        // The renames of a swap: each file takes the name the other gives up.
        let renames = vec![
            ("A/01 - Same.mp3".to_string(), "A/02 - Same.mp3".to_string()),
            ("A/02 - Same.mp3".to_string(), "A/01 - Same.mp3".to_string()),
        ];
        db.retarget_all(&renames).unwrap();
        assert_eq!(
            db.get(one.id).unwrap().unwrap().file_path.as_deref(),
            Some("A/02 - Same.mp3")
        );
        assert_eq!(
            db.get(two.id).unwrap().unwrap().file_path.as_deref(),
            Some("A/01 - Same.mp3")
        );
        // Nothing is left at an intermediate name.
        let stale = db
            .list(JobFilter::Finished, 50)
            .unwrap()
            .into_iter()
            .filter(|job| job.file_path.as_deref().unwrap_or("").contains('…'))
            .count();
        assert_eq!(stale, 0);
    }

    #[test]
    fn newest_jobs_per_video_say_what_became_of_downloads() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let video = |url: &str, id: &str| {
            let mut job = job(url);
            job.video_id = id.into();
            job
        };

        // One video, downloaded twice through two spellings of its link.
        let mut first = db.insert(&video("https://youtu.be/abc", "abc")).unwrap();
        first.set_status(JobStatus::Done);
        db.update(&first).unwrap();
        let mut second = db
            .insert(&video("https://www.youtube.com/watch?v=abc", "abc"))
            .unwrap();
        second.set_status(JobStatus::Done);
        db.update(&second).unwrap();

        // Another whose first attempt failed and that is now waiting again,
        // a link without a video id, and one nobody asked about.
        let mut failed = db.insert(&video("https://youtu.be/def", "def")).unwrap();
        failed.set_status(JobStatus::Failed);
        db.update(&failed).unwrap();
        let waiting = db
            .insert(&video("https://www.youtube.com/shorts/def", "def"))
            .unwrap();
        let mut plain = db.insert(&job("https://example.com/other-site")).unwrap();
        plain.set_status(JobStatus::Done);
        db.update(&plain).unwrap();
        db.insert(&job("https://youtu.be/unrelated")).unwrap();

        // Asked for by address as well as by id, as the extension does.
        let found = db
            .newest_per_video(
                &["abc".into(), "def".into()],
                &[
                    "https://example.com/other-site".into(),
                    "https://youtu.be/def".into(),
                ],
            )
            .unwrap();
        let ids: Vec<i64> = found.iter().map(|job| job.id).collect();
        assert_eq!(ids, vec![plain.id, waiting.id, second.id]);
        assert!(db.newest_per_video(&[], &[]).unwrap().is_empty());
    }

    #[test]
    fn newest_jobs_per_video_leave_out_failed_attempts_matched_by_address() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let url = "https://www.youtube.com/watch?v=abc";
        let video = || {
            let mut job = job(url);
            job.video_id = "abc".into();
            job
        };

        let mut saved = db.insert(&video()).unwrap();
        saved.set_status(JobStatus::Done);
        db.update(&saved).unwrap();
        // Later attempts at the same address failed, and were cancelled; the
        // file from the first is still there.
        let mut failed = db.insert(&video()).unwrap();
        failed.set_status(JobStatus::Failed);
        db.update(&failed).unwrap();
        let mut cancelled = db.insert(&video()).unwrap();
        cancelled.set_status(JobStatus::Cancelled);
        db.update(&cancelled).unwrap();

        // Asked for the way the extension asks: by id and by address at once.
        let found = db.newest_per_video(&["abc".into()], &[url.into()]).unwrap();
        assert_eq!(
            found.iter().map(|job| job.id).collect::<Vec<_>>(),
            vec![saved.id]
        );
    }

    #[test]
    fn the_video_title_behind_a_library_file_is_kept_with_the_file() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let with_file = |url: &str, title: &str, file: Option<&str>| {
            let mut job = db.insert(&job(url)).unwrap();
            job.title = title.into();
            job.file_path = file.map(str::to_string);
            db.update(&job).unwrap();
            job
        };
        with_file(
            "https://youtu.be/one",
            "Someone - Yesterday (Cover)",
            Some("A/01.mp3"),
        );
        // The same file downloaded again later: the newer title wins.
        with_file(
            "https://youtu.be/one-again",
            "Someone - Yesterday (Acoustic Cover)",
            Some("A/01.mp3"),
        );
        // A job that never reached the library, and one with no title yet.
        with_file("https://youtu.be/two", "Never downloaded", None);
        with_file("https://youtu.be/three", "", Some("A/03.mp3"));

        let titles = db.source_titles().unwrap();
        assert_eq!(titles.len(), 1);
        assert_eq!(
            titles.get("A/01.mp3").map(String::as_str),
            Some("Someone - Yesterday (Acoustic Cover)")
        );

        // A rename keeps the title with the file.
        db.retarget("A/01.mp3", "B/01.mp3").unwrap();
        assert!(db.source_titles().unwrap().contains_key("B/01.mp3"));
    }

    #[test]
    fn a_video_waiting_and_downloaded_at_once_is_reported_twice() {
        let dir = TempDir::new().unwrap();
        let db = Db::open(&dir.path().join("db.sqlite")).unwrap();
        let mut saved = db.insert(&job("https://youtu.be/abc")).unwrap();
        saved.set_status(JobStatus::Done);
        db.update(&saved).unwrap();
        let queued = db.insert(&job("https://youtu.be/abc")).unwrap();

        let found = db
            .newest_per_video(&[], &["https://youtu.be/abc".into()])
            .unwrap();
        let mut ids: Vec<i64> = found.iter().map(|job| job.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![saved.id, queued.id]);
        let status = |id: i64| found.iter().find(|job| job.id == id).map(|job| job.status);
        assert_eq!(status(queued.id), Some(JobStatus::Queued));
        assert_eq!(status(saved.id), Some(JobStatus::Done));
    }
}
