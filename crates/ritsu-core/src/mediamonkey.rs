//! Reading MediaMonkey's library, to learn where a file it moved went.
//!
//! MediaMonkey keeps its whole library in one SQLite file. Its schema is its
//! own: it uses collations and a text tokenizer that only MediaMonkey has,
//! and they differ between versions. So the library is read in plain
//! statements that need none of them, and whatever is off about it — missing,
//! being written, another shape — comes back as "could not ask", quietly.
//!
//! It is read from a copy. MediaMonkey may be writing to the original, and a
//! reader holding a lock on it would make MediaMonkey wait; a copy costs a
//! tenth of a second and touches nothing of MediaMonkey's.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row};
use serde::Deserialize;

use crate::error::{Error, Result};
use crate::model::Job;
use crate::tags::SOURCE_FRAME;

/// Where MediaMonkey 5 and 2024 keep the library of the current user, when
/// they are installed for one.
pub fn database_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    let path = PathBuf::from(appdata).join("MediaMonkey5").join("MM5.DB");
    path.is_file().then_some(path)
}

/// How far a player's idea of a track's length may be from Ritsu's for it to
/// be the same recording: the two agree to well under a second, and another
/// take, a live version or a radio edit is seconds apart.
const LENGTH_WINDOW_SECS: u64 = 5;

/// How long a copy of the library may lie in the temp folder before a later
/// start takes it away: one that is older was left by a start that did not
/// end tidily.
const STALE_COPY_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// A track as the player's library lists it, with the names it is compared
/// by already folded, since every download asks about every track.
struct Song {
    title: String,
    /// Its artist, album artist and album, folded; the empty ones left out.
    names: Vec<String>,
    album: String,
    /// In milliseconds, as the player counts them.
    length_ms: Option<i64>,
    /// Without its drive letter, as the player keeps it: `:\Music\…`.
    path: String,
    id_media: Option<i64>,
    /// Which video the file says it came from, as the player kept it from
    /// the frame Ritsu writes; empty when it kept no such frame.
    source: String,
}

/// One of the tags the player keeps without knowing what they are, listed by
/// their name and their value.
#[derive(Deserialize)]
struct ExtendedTag {
    #[serde(default)]
    title: String,
    #[serde(default)]
    value: serde_json::Value,
}

/// What the player kept of Ritsu's frame among a track's other tags, which it
/// keeps as a list in JSON. Empty when there is none, or the list is not one.
fn source_of(extended: Option<&str>) -> String {
    let Some(extended) = extended else {
        return String::new();
    };
    // Hardly any track has the frame, and the lists are not read for their
    // own sake, so only one that names it is read.
    let named = extended
        .as_bytes()
        .windows(SOURCE_FRAME.len())
        .any(|window| window.eq_ignore_ascii_case(SOURCE_FRAME.as_bytes()));
    if !named {
        return String::new();
    }
    let Ok(tags) = serde_json::from_str::<Vec<ExtendedTag>>(extended) else {
        return String::new();
    };
    tags.into_iter()
        .find(|tag| tag.title.trim().eq_ignore_ascii_case(SOURCE_FRAME))
        .and_then(|tag| tag.value.as_str().map(|value| value.trim().to_string()))
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

/// MediaMonkey's library, as it was when it was read.
pub struct MediaMonkey {
    songs: Vec<Song>,
    /// The drive letter of each of the player's media, as the player counts
    /// them: 0 is `A:`.
    drives: HashMap<i64, i64>,
}

impl MediaMonkey {
    /// Reads the library at `database`. `Err` when it cannot be asked.
    pub fn read(database: &Path) -> Result<Self> {
        let copy = Copy::new(database)?;
        let conn = Connection::open_with_flags(
            &copy.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(unreadable)?;
        // The schema names collations only MediaMonkey has. A stand-in that
        // merely tells strings apart is enough: nothing is looked up through
        // the indexes that were sorted by them.
        conn.collation_needed(|conn, name| {
            conn.create_collation(name, |a, b| a.to_lowercase().cmp(&b.to_lowercase()))
        })
        .map_err(unreadable)?;
        Self::load(&conn)
    }

    /// Reads the library through an open connection to a copy of it.
    fn load(conn: &Connection) -> Result<Self> {
        // MediaMonkey's schema is its own and changes between versions; a
        // library without what Ritsu reads is of a version it does not know.
        let columns_of = |table: &str| -> Result<Vec<String>> {
            conn.prepare(&format!("PRAGMA table_info({table})"))
                .map_err(unreadable)?
                .query_map([], |row| row.get(1))
                .map_err(unreadable)?
                .collect::<rusqlite::Result<Vec<String>>>()
                .map_err(unreadable)
        };
        for (table, wanted) in [
            (
                "Songs",
                &[
                    "SongTitle",
                    "Artist",
                    "AlbumArtist",
                    "Album",
                    "SongLength",
                    "SongPath",
                    "IDMedia",
                    "ExtendedTags",
                ][..],
            ),
            ("Medias", &["IDMedia", "DriveLetter"][..]),
        ] {
            let present = columns_of(table)?;
            if wanted.iter().any(|column| {
                !present
                    .iter()
                    .any(|found| found.eq_ignore_ascii_case(column))
            }) {
                return Err(Error::internal(format!(
                    "MediaMonkey's library has no {table} table like the ones Ritsu knows."
                )));
            }
        }

        // Table scans, never an index: those were sorted by collations only
        // MediaMonkey has, and the stand-ins above would send a lookup astray.
        let sql = "SELECT SongTitle, Artist, AlbumArtist, Album, SongLength, SongPath, IDMedia, ExtendedTags \
                  FROM Songs NOT INDEXED";
        let songs = conn
            .prepare(sql)
            .map_err(unreadable)?
            .query_map([], row_to_song)
            .map_err(unreadable)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(unreadable)?;
        let drives: HashMap<i64, i64> = conn
            .prepare("SELECT IDMedia, DriveLetter FROM Medias NOT INDEXED")
            .map_err(unreadable)?
            .query_map([], |row| Ok((row.get::<_, i64>(0)?, number_at(row, 1)?)))
            .map_err(unreadable)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(unreadable)?
            .into_iter()
            .filter_map(|(id, count)| count.map(|count| (id, count)))
            .collect();
        Ok(Self { songs, drives })
    }

    /// How many tracks the library holds.
    pub fn track_count(&self) -> usize {
        self.songs.len()
    }

    /// Where the file of a finished download is now, as an absolute path;
    /// `None` when the library does not have the track. `home` is Ritsu's
    /// music folder, where the file was filed at first. `skip` names the
    /// files that other downloads are recorded at: whoever else's a file is,
    /// it is not this download's.
    ///
    /// A file Ritsu downloaded says which video it came from, and the player
    /// keeps that; a track that says it is believed, and one that says it
    /// came from another video is ruled out. A download from before files
    /// said so is known again by its title, with its artist, its album artist
    /// or its album, and its length — which stops working once someone has
    /// retitled it. Of several tracks that answer, the file that is there
    /// wins, then the one on the download's album, then the one still inside
    /// Ritsu's music folder, then the one whose length is nearest.
    pub fn locate(
        &self,
        download: &Job,
        home: &Path,
        skip: &dyn Fn(&Path) -> bool,
    ) -> Option<PathBuf> {
        let wanted = Wanted::of(download);
        self.songs
            .iter()
            .filter_map(|song| {
                let rank = wanted.rank(song, home, &self.drives)?;
                let path = song.absolute_path(home, &self.drives)?;
                (!skip(&path)).then_some((rank, path))
            })
            .min_by(|(one, _), (other, _)| one.cmp(other))
            .map(|(_, path)| path)
    }
}

/// A row of the library's `Songs` table, in the order it is asked for. What
/// the player left empty reads as empty, and so does whatever it keeps in a
/// shape Ritsu did not expect: one odd track costs no others.
fn row_to_song(row: &Row<'_>) -> rusqlite::Result<Song> {
    let album = text_at(row, 3)?;
    let mut names = vec![
        fold(&text_at(row, 1)?),
        fold(&text_at(row, 2)?),
        fold(&album),
    ];
    names.retain(|name| !name.is_empty());
    let extended = text_at(row, 7)?;
    Ok(Song {
        title: fold(&text_at(row, 0)?),
        names,
        album: fold(&album),
        length_ms: number_at(row, 4)?,
        path: text_at(row, 5)?,
        id_media: number_at(row, 6)?,
        source: source_of(Some(&extended)),
    })
}

/// What a column says as text; empty when it says something else or nothing.
fn text_at(row: &Row<'_>, at: usize) -> rusqlite::Result<String> {
    Ok(match row.get_ref(at)? {
        ValueRef::Text(text) => String::from_utf8_lossy(text).into_owned(),
        _ => String::new(),
    })
}

/// What a column says as a whole number; `None` when it does not say one.
fn number_at(row: &Row<'_>, at: usize) -> rusqlite::Result<Option<i64>> {
    Ok(match row.get_ref(at)? {
        ValueRef::Integer(number) => Some(number),
        ValueRef::Real(number) => Some(number as i64),
        ValueRef::Text(text) => std::str::from_utf8(text)
            .ok()
            .and_then(|text| text.trim().parse().ok()),
        _ => None,
    })
}

/// Why a track of the player's library may be a download's file, and how
/// good a case that makes. The fields are in the order they are decided in.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    /// True when only the track's tags say so, and not the file itself.
    only_by_tags: bool,
    /// True when the library lists the file and the disk has not got it.
    missing: bool,
    /// True when the download names an album and the track is on another:
    /// another copy of the same recording, most likely, not the file Ritsu
    /// saved.
    another_album: bool,
    /// True once the file has left Ritsu's music folder.
    left_home: bool,
    /// True when a length is missing from either side, so none was compared.
    unmeasured: bool,
    /// How many seconds apart the two lengths are.
    seconds_apart: u64,
}

/// What a download's file is known by.
struct Wanted {
    source: String,
    title: String,
    /// Its artist, album artist and album, any of which will do; empty ones left out.
    names: Vec<String>,
    album: String,
    length_sec: Option<u64>,
}

impl Wanted {
    fn of(download: &Job) -> Self {
        let track = &download.track;
        let mut names: Vec<String> = [
            fold(&track.artist),
            fold(&track.album_artist),
            fold(&track.album),
        ]
        .into_iter()
        .filter(|name| !name.is_empty())
        .collect();
        names.sort_unstable();
        names.dedup();
        Self {
            source: download.origin_url(),
            title: fold(&track.title),
            names,
            album: fold(&track.album),
            length_sec: download.duration_sec,
        }
    }

    /// Whether `song` is the download's file, and how good a case it makes.
    fn rank(&self, song: &Song, home: &Path, drives: &HashMap<i64, i64>) -> Option<Rank> {
        let by_tags = if self.source.is_empty() || song.source.is_empty() {
            // Not both say which video the file came from.
            true
        } else if song.source != self.source {
            // The file says it came from another video, whatever its tags.
            return None;
        } else {
            false
        };
        if by_tags {
            if self.title.is_empty() || song.title != self.title {
                return None;
            }
            // Whoever changed the artist may have left the album, or the other
            // way round, so any one name both share is enough to go on.
            if !song.names.iter().any(|name| self.names.contains(name)) {
                return None;
            }
            if let (Some(wanted), Some(their)) = (self.length_sec, song.length_ms) {
                if seconds_apart(wanted, their) > LENGTH_WINDOW_SECS {
                    return None;
                }
            }
        }
        let path = song.absolute_path(home, drives)?;
        Some(Rank {
            only_by_tags: by_tags,
            missing: !path.exists(),
            another_album: !self.album.is_empty() && song.album != self.album,
            left_home: !crate::util::lies_inside(&path, home),
            unmeasured: self.length_sec.is_none() || song.length_ms.is_none(),
            seconds_apart: match (self.length_sec, song.length_ms) {
                (Some(wanted), Some(their)) => seconds_apart(wanted, their),
                _ => 0,
            },
        })
    }
}

impl Song {
    /// The track's file as a path anything can open; `None` when the player
    /// keeps it in a shape Ritsu does not know, which could be anywhere.
    /// The player keeps a path without its drive letter and says which drive
    /// it is on separately, counting its letters from `A`; without a drive to
    /// go by, the one Ritsu's music folder is on stands in.
    fn absolute_path(&self, home: &Path, drives: &HashMap<i64, i64>) -> Option<PathBuf> {
        if let Some(rest) = self.path.strip_prefix(':') {
            let letter = self
                .id_media
                .and_then(|id| drives.get(&id).copied())
                .map(|count| char::from(b'A' + count.clamp(0, 25) as u8))
                .or_else(|| drive_letter(home))
                .unwrap_or('C');
            return Some(PathBuf::from(format!("{letter}:{rest}")));
        }
        // Anything else has to be a path that stands on its own.
        let path = Path::new(&self.path);
        matches!(path.components().next()?, Component::Prefix(_)).then(|| path.to_path_buf())
    }
}

fn seconds_apart(wanted: u64, their_ms: i64) -> u64 {
    wanted.abs_diff(their_ms.max(0) as u64 / 1000)
}

/// The letter of the drive `path` is on, for a path on a drive of its own.
fn drive_letter(path: &Path) -> Option<char> {
    match path.components().next()? {
        Component::Prefix(prefix) => prefix
            .as_os_str()
            .to_string_lossy()
            .chars()
            .next()
            .filter(|letter| letter.is_ascii_alphabetic()),
        _ => None,
    }
}

/// A name with everything taken out that two spellings of it differ in: case,
/// and all that is not a letter or a digit.
fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.extend(ch.to_lowercase());
        } else {
            space = true;
        }
    }
    out
}

fn unreadable(error: rusqlite::Error) -> Error {
    Error::internal(format!("MediaMonkey's library could not be read: {error}"))
}

/// Copies of libraries made so far, so that two made at once do not share a name.
static COPIES: AtomicU64 = AtomicU64::new(0);

/// A copy of the library in the temp folder, thrown away with the guard.
struct Copy {
    path: PathBuf,
}

impl Copy {
    fn new(database: &Path) -> Result<Self> {
        // A rollback journal beside the library means MediaMonkey is in the
        // middle of a write, or was cut off in one: the file may hold half a
        // transaction, and copying it would only freeze that half.
        let mut journal = database.as_os_str().to_owned();
        journal.push("-journal");
        if Path::new(&journal).exists() {
            return Err(Error::unavailable(
                "MediaMonkey is writing its library; it cannot be asked right now.",
            ));
        }
        Self::sweep();
        let path = std::env::temp_dir().join(format!(
            "ritsu-mediamonkey-{}-{}.db",
            std::process::id(),
            COPIES.fetch_add(1, Ordering::Relaxed)
        ));
        if let Err(error) = fs::copy(database, &path) {
            // Half a library is no library, and is nobody's to find later.
            let _ = fs::remove_file(&path);
            return Err(Error::internal(format!(
                "MediaMonkey's library could not be copied: {error}"
            )));
        }
        Ok(Self { path })
    }

    /// Takes away the copies that a start which did not end tidily left in
    /// the temp folder: nobody's copy lives as long as these.
    fn sweep() {
        let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
            return;
        };
        for entry in entries.flatten() {
            let is_copy = entry
                .file_name()
                .to_string_lossy()
                .starts_with("ritsu-mediamonkey-")
                && entry.path().extension().is_some_and(|ext| ext == "db");
            if !is_copy {
                continue;
            }
            let stale = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|written| written.elapsed().is_ok_and(|age| age > STALE_COPY_AFTER));
            if stale {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

impl Drop for Copy {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// A track of a made-up library, for tests. What is left out is empty.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MadeUpTrack<'a> {
    pub title: &'a str,
    pub artist: &'a str,
    pub album_artist: &'a str,
    pub album: &'a str,
    /// In milliseconds; 0 for none.
    pub length_ms: i64,
    /// Without its drive letter, as the player keeps it.
    pub path: String,
    /// The video the file says it came from, kept by the player as it keeps
    /// Ritsu's frame.
    pub source: &'a str,
    /// What the player kept of the file's other tags, written as it keeps
    /// them; when set, in place of the frame above.
    pub extended: String,
}

/// A library shaped like MediaMonkey's, for tests: with the collations only
/// MediaMonkey has, and an index sorted by one of them. It replaces whatever
/// is at `path`.
#[cfg(test)]
pub(crate) fn make_library(path: &Path, tracks: &[MadeUpTrack<'_>]) {
    let _ = fs::remove_file(path);
    let conn = Connection::open(path).unwrap();
    conn.create_collation("IUNICODE", |a, b| a.to_lowercase().cmp(&b.to_lowercase()))
        .unwrap();
    conn.execute_batch(
        "CREATE TABLE Songs (
             ID INTEGER PRIMARY KEY,
             SongTitle TEXT COLLATE IUNICODE,
             Artist TEXT COLLATE IUNICODE,
             AlbumArtist TEXT COLLATE IUNICODE,
             Album TEXT COLLATE IUNICODE,
             SongLength INTEGER,
             SongPath TEXT COLLATE IUNICODE,
             IDMedia INTEGER,
             ExtendedTags TEXT COLLATE IUNICODE
         );
         CREATE INDEX SongsTitle ON Songs(SongTitle COLLATE IUNICODE);
         CREATE TABLE Medias (IDMedia INTEGER PRIMARY KEY, DriveLetter INTEGER);
         INSERT INTO Medias VALUES (7, 2);",
    )
    .unwrap();
    for track in tracks {
        let extended = if !track.extended.is_empty() {
            track.extended.clone()
        } else if track.source.is_empty() {
            String::new()
        } else {
            serde_json::json!([{ "title": SOURCE_FRAME, "value": track.source }]).to_string()
        };
        conn.execute(
            "INSERT INTO Songs (SongTitle, Artist, AlbumArtist, Album, SongLength, SongPath, IDMedia, ExtendedTags)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 7, ?7)",
            rusqlite::params![
                track.title,
                track.artist,
                track.album_artist,
                track.album,
                (track.length_ms > 0).then_some(track.length_ms),
                track.path,
                (!extended.is_empty()).then_some(extended),
            ],
        )
        .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use std::time::SystemTime;

    use tempfile::TempDir;

    use super::*;
    use crate::model::{JobSource, JobStatus};

    /// A download of a video that was filed at `file`, relative to the music folder.
    fn download(
        video_id: &str,
        title: &str,
        artist: &str,
        album: &str,
        length: Option<u64>,
        file: &str,
    ) -> Job {
        let mut job = Job::new(format!("https://youtu.be/{video_id}"), JobSource::Extension);
        job.video_id = video_id.into();
        job.track.title = title.into();
        job.track.artist = artist.into();
        job.track.album = album.into();
        job.duration_sec = length;
        job.file_path = Some(file.into());
        job.set_status(JobStatus::Done);
        job
    }

    /// The path as the player keeps it: without its drive letter.
    fn as_kept(path: &Path) -> String {
        let text = path.to_string_lossy();
        let rest = text.split_once(':').map_or(text.as_ref(), |(_, rest)| rest);
        format!(":{rest}")
    }

    fn filed(root: &Path, relative: &str) -> PathBuf {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"ID3").unwrap();
        path
    }

    #[test]
    fn the_library_is_read_despite_the_collations_only_media_monkey_has() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("MM5.DB");
        make_library(&path, &[MadeUpTrack::default()]);

        // A connection that knows nothing of them cannot even count the songs.
        let plain = Connection::open(&path).unwrap();
        assert!(plain
            .query_row("SELECT COUNT(*) FROM Songs", [], |row| row.get::<_, i64>(0))
            .is_err());

        let monkey = MediaMonkey::read(&path).unwrap();
        assert_eq!(monkey.track_count(), 1);
    }

    #[test]
    fn a_file_is_found_again_by_the_video_it_says_it_came_from() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        let moved = filed(dir.path(), "Music/Artist/Album/01 - Retitled.mp3");
        let kept = as_kept(&moved);
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[MadeUpTrack {
                // Retitled and put under another artist since Ritsu saved it.
                title: "Retitled",
                artist: "Someone Else",
                album: "Another Album",
                length_ms: 210_000,
                path: kept,
                source: "https://www.youtube.com/watch?v=abc",
                ..MadeUpTrack::default()
            }],
        );

        let job = download(
            "abc",
            "Old Title",
            "Artist",
            "Album",
            Some(189),
            "Artist/Album/01 - Old Title.mp3",
        );
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            Some(moved)
        );

        // Another video's file, and a download that never said which video it came from.
        let other = download(
            "def",
            "Old Title",
            "Artist",
            "Album",
            None,
            "Artist/Album/02 - Old Title.mp3",
        );
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&other, &home, &|_| false),
            None
        );
        let mut mute = download("abc", "Nothing Alike", "Nobody", "Nothing", None, "x.mp3");
        mute.video_id.clear();
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&mute, &home, &|_| false),
            None
        );
    }

    #[test]
    fn a_file_is_known_by_ritsus_frame_alone_however_the_player_keeps_it() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        // The file that says it: gone from the disk. Another tagger's frame
        // with the same address in it: a file that is there, which would win
        // if the address alone counted.
        let said = dir.path().join("Music/Artist/Album/01 - Retitled.mp3");
        let there = filed(dir.path(), "Music/Other/01 - Other.mp3");
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[
                MadeUpTrack {
                    path: as_kept(&there),
                    title: "Other",
                    artist: "Other",
                    extended: r#"[{"title":"DOWNLOAD SITE","value":"https://www.youtube.com/watch?v=abc"}]"#.into(),
                    ..MadeUpTrack::default()
                },
                MadeUpTrack {
                    path: as_kept(&said),
                    title: "Retitled",
                    extended: r#"[{"title":"SOMETHING ELSE","value":"x"},{"title":"ritsu_url","value":" https://www.youtube.com/watch?v=abc "}]"#.into(),
                    ..MadeUpTrack::default()
                },
                // A list that is not one, and says nothing.
                MadeUpTrack {
                    path: ":\\Music\\Broken\\01 - Broken.mp3".into(),
                    title: "Broken",
                    extended: "not a list, RITSU_URL".into(),
                    ..MadeUpTrack::default()
                },
            ],
        );

        let job = download("abc", "Nothing Alike", "Nobody", "Nothing", None, "x.mp3");
        let monkey = MediaMonkey::read(&path).unwrap();
        assert_eq!(monkey.track_count(), 3);
        assert_eq!(monkey.locate(&job, &home, &|_| false), Some(said));
    }

    #[test]
    fn a_file_from_before_it_said_so_is_found_by_its_tags_and_its_length() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        let moved = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        let kept = as_kept(&moved);
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[
                // The artist was renamed in the player, the album stayed.
                MadeUpTrack {
                    title: "song",
                    artist: "Artist, The",
                    album: "Album",
                    length_ms: 189_167,
                    path: kept,
                    ..MadeUpTrack::default()
                },
                // A live version of the song: the same names, another length.
                MadeUpTrack {
                    title: "Song",
                    artist: "Artist",
                    album: "Live",
                    length_ms: 253_000,
                    path: ":\\Music\\Artist\\Live\\01 - Song.mp3".into(),
                    ..MadeUpTrack::default()
                },
                // Another song of the same title by someone else.
                MadeUpTrack {
                    title: "Song",
                    artist: "Somebody",
                    album: "Album of Somebody",
                    length_ms: 188_000,
                    path: ":\\Music\\Somebody\\01 - Song.mp3".into(),
                    ..MadeUpTrack::default()
                },
            ],
        );

        let job = download(
            "abc",
            "Song!",
            "Artist",
            "Album",
            Some(189),
            "Artist/Album/01 - Song.mp3",
        );
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            Some(moved.clone())
        );

        // With no length to go by, the names alone have to do.
        let mut unmeasured = job.clone();
        unmeasured.duration_sec = None;
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&unmeasured, &home, &|_| false),
            Some(moved.clone())
        );

        // A retitled track is not known again.
        let mut retitled = job.clone();
        retitled.track.title = "Totally Different".into();
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&retitled, &home, &|_| false),
            None
        );
        // Nor is one whose length is seconds away from every track of its name.
        let mut longer = job;
        longer.duration_sec = Some(240);
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&longer, &home, &|_| false),
            None
        );
    }

    #[test]
    fn of_two_that_answer_the_file_that_is_there_wins_then_the_one_still_in_ritsus_folder() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        let there = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        // The library still lists a copy that was deleted from the disk since.
        let gone = dir.path().join("Music/Artist/Deleted/01 - Song.mp3");
        let song = |path: &Path| MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            length_ms: 189_400,
            path: as_kept(path),
            ..MadeUpTrack::default()
        };
        let job = download(
            "abc",
            "Song",
            "Artist",
            "Album",
            Some(189),
            "Artist/Album/01 - Renamed.mp3",
        );

        let path = dir.path().join("MM5.DB");
        make_library(&path, &[song(&gone), song(&there)]);
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            Some(there.clone())
        );

        // Both there: the one that has not left Ritsu's folder is its file.
        let copied = filed(&home, "Artist/Album/01 - Song.mp3");
        let path = dir.path().join("MM5.DB");
        make_library(&path, &[song(&there), song(&copied)]);
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            Some(copied)
        );
    }

    #[test]
    fn a_library_that_cannot_be_asked_says_so() {
        let dir = TempDir::new().unwrap();

        // Not there.
        assert!(MediaMonkey::read(&dir.path().join("nowhere.db")).is_err());

        // Of another shape.
        let mut other = dir.path().join("MM.DB");
        Connection::open(&other).unwrap().execute_batch(
            "CREATE TABLE Songs (ID INTEGER); CREATE TABLE Medias (IDMedia INTEGER, DriveLetter INTEGER);",
        ).unwrap();
        assert!(MediaMonkey::read(&other).is_err());
        other = dir.path().join("empty.db");
        assert!(MediaMonkey::read(&other).is_err());

        // Being written to. It gets a folder of its own, so that what is
        // counted below is only what asking leaves behind.
        let own = dir.path().join("live");
        fs::create_dir(&own).unwrap();
        let path = own.join("MM5.DB");
        make_library(&path, &[MadeUpTrack::default()]);
        fs::write(own.join("MM5.DB-journal"), b"").unwrap();
        assert!(MediaMonkey::read(&path).is_err());
        fs::remove_file(own.join("MM5.DB-journal")).unwrap();

        // Asking leaves the library's folder as it was, and takes its copy away again.
        MediaMonkey::read(&path).unwrap();
        assert_eq!(
            fs::read_dir(&own).unwrap().count(),
            1,
            "only the library should be in its folder afterwards"
        );
        let copy = Copy::new(&path).unwrap();
        let copied = copy.path.clone();
        assert!(copied.exists());
        drop(copy);
        assert!(!copied.exists());

        // A copy left in the temp folder by a start that did not end tidily
        // is taken away on the way; one made today is left alone.
        let left = |name: &str| {
            std::env::temp_dir().join(format!(
                "ritsu-mediamonkey-{}-{name}.db",
                std::process::id()
            ))
        };
        let (stale, fresh) = (left("stale"), left("fresh"));
        fs::File::create(&stale)
            .unwrap()
            .set_modified(SystemTime::now() - 2 * STALE_COPY_AFTER)
            .unwrap();
        fs::File::create(&fresh).unwrap();
        MediaMonkey::read(&path).unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists());
        fs::remove_file(&fresh).unwrap();
    }

    #[test]
    fn the_drive_comes_from_the_library_and_failing_that_from_ritsus_folder() {
        let home = Path::new("D:\\Music\\Ritsu Downloads");
        let drives = HashMap::from([(7i64, 2i64), (8, 4)]);
        let song = |path: &'static str, id_media: Option<i64>| Song {
            path: path.into(),
            id_media,
            title: String::new(),
            names: Vec::new(),
            album: String::new(),
            length_ms: None,
            source: String::new(),
        };
        assert_eq!(
            song(":\\Music\\A.mp3", Some(7)).absolute_path(home, &drives),
            Some(PathBuf::from("C:\\Music\\A.mp3"))
        );
        assert_eq!(
            song(":\\Apps\\A.mp3", Some(8)).absolute_path(home, &drives),
            Some(PathBuf::from("E:\\Apps\\A.mp3"))
        );
        // A media the library does not name: the drive Ritsu's folder is on.
        assert_eq!(
            song(":\\Music\\A.mp3", Some(99)).absolute_path(home, &drives),
            Some(PathBuf::from("D:\\Music\\A.mp3"))
        );
        // Already a path of its own.
        assert_eq!(
            song("\\\\server\\share\\A.mp3", None).absolute_path(home, &drives),
            Some(PathBuf::from("\\\\server\\share\\A.mp3"))
        );
        // One that does not say where it is could be anywhere, which is nowhere.
        assert_eq!(
            song("Music\\A.mp3", Some(7)).absolute_path(home, &drives),
            None
        );
        assert_eq!(song("", None).absolute_path(home, &drives), None);
    }

    /// A download of "Song" by Artist from the video `abc`, 3:09 long, filed
    /// as `Artist/Album/01 - Song.mp3`.
    fn the_download() -> Job {
        download(
            "abc",
            "Song",
            "Artist",
            "Album",
            Some(189),
            "Artist/Album/01 - Song.mp3",
        )
    }

    #[test]
    fn a_track_that_says_it_came_from_another_video_is_not_the_download_s_file() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        // The same recording, downloaded from another video, and listed first
        // so that it would win a tie.
        let other = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        let unframed = filed(dir.path(), "Music/Artist/Album/02 - Song.mp3");
        let song = |path: &Path, source: &'static str| MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            length_ms: 189_000,
            path: as_kept(path),
            source,
            ..MadeUpTrack::default()
        };
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[
                song(&other, "https://www.youtube.com/watch?v=def"),
                // A file from before files said which video they came from.
                song(&unframed, ""),
            ],
        );
        let job = the_download();
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            Some(unframed)
        );

        // With nothing else answering, the file is nowhere, not there.
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[song(&other, "https://www.youtube.com/watch?v=def")],
        );
        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&job, &home, &|_| false),
            None
        );
    }

    #[test]
    fn of_two_that_answer_by_their_tags_the_one_on_the_download_s_album_wins() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        // Another download of the same recording, still in the music folder
        // but under another album, against the download's own file, which the
        // player has taken out of it.
        let sibling = filed(&home, "Artist/Another Album/01 - Song.mp3");
        let own = filed(dir.path(), "Music/Artist/Album/01 - Artist - Song.mp3");
        let song = |path: &Path, album: &'static str| MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album,
            length_ms: 189_000,
            path: as_kept(path),
            ..MadeUpTrack::default()
        };
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[song(&sibling, "Another Album"), song(&own, "Album")],
        );

        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&the_download(), &home, &|_| false),
            Some(own)
        );
    }

    #[test]
    fn a_track_whose_length_is_unknown_ranks_behind_one_that_measures_up() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        let unmeasured = filed(dir.path(), "Music/Artist/Album/02 - Song.mp3");
        let measured = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        let song = |path: &Path, length_ms: i64| MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            length_ms,
            path: as_kept(path),
            ..MadeUpTrack::default()
        };
        let path = dir.path().join("MM5.DB");
        make_library(&path, &[song(&unmeasured, 0), song(&measured, 189_300)]);

        assert_eq!(
            MediaMonkey::read(&path)
                .unwrap()
                .locate(&the_download(), &home, &|_| false),
            Some(measured)
        );
    }

    #[test]
    fn a_file_another_download_is_recorded_at_is_not_taken() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        // Two downloads of the same recording, alike in every way.
        let first = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        let second = filed(dir.path(), "Music/Artist/Album/02 - Song.mp3");
        let song = |path: &Path| MadeUpTrack {
            title: "Song",
            artist: "Artist",
            album: "Album",
            length_ms: 189_000,
            path: as_kept(path),
            ..MadeUpTrack::default()
        };
        let path = dir.path().join("MM5.DB");
        make_library(&path, &[song(&first), song(&second)]);
        let monkey = MediaMonkey::read(&path).unwrap();
        let job = the_download();

        assert_eq!(monkey.locate(&job, &home, &|_| false), Some(first.clone()));
        assert_eq!(
            monkey.locate(&job, &home, &|path| path == first.as_path()),
            Some(second.clone())
        );
        // Nothing left that is not spoken for: nowhere.
        assert_eq!(monkey.locate(&job, &home, &|_| true), None);
    }

    #[test]
    fn a_track_kept_in_an_unexpected_shape_costs_no_others() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("Ritsu Downloads");
        let own = filed(dir.path(), "Music/Artist/Album/01 - Song.mp3");
        let path = dir.path().join("MM5.DB");
        make_library(
            &path,
            &[MadeUpTrack {
                title: "Song",
                artist: "Artist",
                album: "Album",
                length_ms: 189_000,
                path: as_kept(&own),
                ..MadeUpTrack::default()
            }],
        );
        // A row as Ritsu never saw one: a number for a title, a text for a length.
        let conn = Connection::open(&path).unwrap();
        conn.create_collation("IUNICODE", |a, b| a.to_lowercase().cmp(&b.to_lowercase()))
            .unwrap();
        conn.execute(
            "INSERT INTO Songs (SongTitle, Artist, AlbumArtist, Album, SongLength, SongPath, IDMedia, ExtendedTags)
             VALUES (123, NULL, 'Artist', 'Album', 'no length', 7, 7, NULL)",
            [],
        )
        .unwrap();
        drop(conn);

        let monkey = MediaMonkey::read(&path).unwrap();
        assert_eq!(monkey.track_count(), 2);
        assert_eq!(monkey.locate(&the_download(), &home, &|_| false), Some(own));
    }

    #[test]
    fn names_are_compared_without_case_or_punctuation() {
        assert_eq!(fold("  A.n.K.h! "), "a n k h");
        assert_eq!(fold("Björk"), "björk");
        assert_eq!(fold("狂乱 Hey Kids!!"), "狂乱 hey kids");
        assert_eq!(fold("…"), "");
    }
}
