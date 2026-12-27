//! Data types that cross a boundary as JSON.
//!
//! Every struct here mirrors a schema in `packages/protocol/src/index.ts` and
//! serializes to camelCase. The fixtures in `packages/protocol/fixtures` are
//! decoded by tests in both languages to keep the two in step.

use serde::{Deserialize, Serialize};

use crate::error::{Error, ErrorCode, Result};
use crate::tags::CoverMark;
use crate::util::{collapse_ws, now_secs};

const MAX_TEXT: usize = 500;

/// What separates several artists in the text of a field, as it does in
/// MediaMonkey: "Linkin Park; Jay-Z" names two artists. Nothing else separates
/// them, so "Earth, Wind & Fire" and "AC/DC" are one name each.
const LIST_SEPARATOR: char = ';';
const LIST_JOINED: &str = "; ";

/// The names a field lists: trimmed, and without the empty ones.
pub fn split_values(text: &str) -> Vec<String> {
    text.split(LIST_SEPARATOR)
        .map(collapse_ws)
        .filter(|value| !value.is_empty())
        .collect()
}

/// Several names as the text of a field, in order and without the empty ones.
pub fn join_values<S: AsRef<str>>(values: impl IntoIterator<Item = S>) -> String {
    values
        .into_iter()
        .map(|value| collapse_ws(value.as_ref()))
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(LIST_JOINED)
}

/// The first of the names a field lists, which is the one that names a folder.
pub fn first_value(text: &str) -> &str {
    text.split(LIST_SEPARATOR)
        .map(str::trim)
        .find(|value| !value.is_empty())
        .unwrap_or("")
}

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMeta {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub album_artist: String,
    #[serde(default)]
    pub track_number: Option<u32>,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub genre: String,
}

impl TrackMeta {
    pub const UNKNOWN_ARTIST: &'static str = "Unknown Artist";

    /// What a job looks like before its video has been looked up.
    pub fn pending() -> Self {
        Self {
            title: "Looking up title…".into(),
            artist: Self::UNKNOWN_ARTIST.into(),
            album: String::new(),
            album_artist: String::new(),
            track_number: None,
            year: None,
            genre: String::new(),
        }
    }

    /// Trims and tidies every field. Empty optional fields become empty
    /// strings rather than stray whitespace, and the artists of a field that
    /// lists several come out as "one; two", however they were spaced.
    pub fn normalized(&self) -> Self {
        Self {
            title: collapse_ws(&self.title),
            artist: join_values(split_values(&self.artist)),
            album: collapse_ws(&self.album),
            album_artist: join_values(split_values(&self.album_artist)),
            track_number: self.track_number,
            year: self.year,
            genre: collapse_ws(&self.genre),
        }
    }

    /// A copy with text prepared for file names and ID3 tags.
    pub fn for_disk(&self) -> Self {
        Self {
            title: crate::library::clean_tag_value(&self.title),
            artist: crate::library::clean_tag_value(&self.artist),
            album: crate::library::clean_tag_value(&self.album),
            album_artist: crate::library::clean_tag_value(&self.album_artist),
            track_number: self.track_number,
            year: self.year,
            genre: crate::library::clean_tag_value(&self.genre),
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.title.trim().is_empty() {
            return Err(Error::invalid_request("The track needs a title."));
        }
        if split_values(&self.artist).is_empty() {
            return Err(Error::invalid_request("The track needs an artist."));
        }
        for (name, value) in [
            ("title", &self.title),
            ("artist", &self.artist),
            ("album", &self.album),
            ("album artist", &self.album_artist),
        ] {
            if value.chars().count() > MAX_TEXT {
                return Err(Error::invalid_request(format!(
                    "The {name} is too long (500 characters at most)."
                )));
            }
        }
        if self.genre.chars().count() > 200 {
            return Err(Error::invalid_request("The genre is too long."));
        }
        if self.track_number.is_some_and(|n| n > 9999) {
            return Err(Error::invalid_request("The track number is too large."));
        }
        if self.year.is_some_and(|y| y > 9999) {
            return Err(Error::invalid_request("The year is too large."));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

/// What the titles say, or what someone confirmed, about a track being a
/// cover of someone else's song.
///
/// Carried beside the tags rather than in them: it is a hint for whoever is
/// about to download, and the file is marked from the same titles, or from
/// what was confirmed, when it is written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverHint {
    /// Whom the song was originally by; `None` when it is not known.
    #[serde(default)]
    pub original_artist: Option<String>,
}

impl CoverHint {
    /// The hint a confirmed mark gives.
    pub fn of(mark: &CoverMark) -> Option<Self> {
        mark.is_cover.then(|| Self {
            original_artist: Some(mark.original_artist.trim().to_string())
                .filter(|artist| !artist.is_empty()),
        })
    }
}

/// A video of a song, as a candidate for whom it was originally by.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalArtistCandidate {
    /// The artist, as the video's title or channel names them.
    pub artist: String,
    /// The video's title, to tell one candidate from another.
    pub title: String,
    #[serde(default)]
    pub channel: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobStatus {
    Queued,
    Probing,
    Downloading,
    Tagging,
    Done,
    Failed,
    Cancelled,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Probing => "probing",
            Self::Downloading => "downloading",
            Self::Tagging => "tagging",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "queued" => Self::Queued,
            "probing" => Self::Probing,
            "downloading" => Self::Downloading,
            "tagging" => Self::Tagging,
            "done" => Self::Done,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }

    /// Queued or being worked on right now.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Queued | Self::Probing | Self::Downloading | Self::Tagging
        )
    }

    pub fn is_finished(self) -> bool {
        !self.is_active()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobSource {
    App,
    Extension,
}

impl JobSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Extension => "extension",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "app" => Self::App,
            "extension" => Self::Extension,
            _ => return None,
        })
    }
}

/// Where the file of a finished download is, as far as Ritsu could find out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileLocation {
    /// In the music folder, where the job's `file_path` says.
    Folder,
    /// Somewhere else, where the job's `moved_to` says: a player has filed it
    /// into its own library.
    Moved,
    /// Nowhere Ritsu can find it: deleted, or moved without leaving a word.
    Missing,
}

/// What taking downloads off the list came to: how many were taken off, and
/// the files that could not be deleted when their deletion was asked for.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    pub removed: usize,
    pub undeleted: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: i64,
    /// The address the track is downloaded from and known by: the one the
    /// site keeps for it once a lookup was made, whichever spelling of its
    /// link was queued.
    pub url: String,
    /// A YouTube video's id, which spells out its address on its own, and by
    /// which the library is searched for it. Empty for a SoundCloud track,
    /// whose number there tells tracks apart and nothing else: it is known by
    /// its address.
    pub video_id: String,
    /// The track's own title, kept for display.
    pub title: String,
    pub track: TrackMeta,
    /// What the titles say, or what someone confirmed, about the track
    /// being a cover. Worked out afresh from them, so it is left out when
    /// neither says so, and read as none from a job stored before it was
    /// told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<CoverHint>,
    /// What someone confirmed about the track being a cover, which wins
    /// over what the titles say when the file is written. Kept apart from
    /// `cover`, which is derived from it and the titles.
    #[serde(skip)]
    pub cover_mark: Option<CoverMark>,
    pub status: JobStatus,
    /// Fraction of the download finished, 0..1.
    pub progress: f64,
    pub speed_bps: Option<u64>,
    pub eta_sec: Option<u64>,
    pub error: Option<String>,
    /// Path of the finished file, relative to the library folder.
    pub file_path: Option<String>,
    /// Where the file was last seen outside the music folder, as an absolute
    /// path the player's library named. `None` while the file is in the music
    /// folder, and once it is nowhere to be found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_to: Option<String>,
    /// Which of the three places the file is in. Worked out by looking at the
    /// disk and at the player's library, so it is set only on a job that was
    /// looked for; left out of the others, and read as absent from an app
    /// that does not look.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_location: Option<FileLocation>,
    pub source: JobSource,
    pub batch_id: Option<String>,
    pub batch_title: Option<String>,
    pub thumbnail: Option<String>,
    pub duration_sec: Option<u64>,
    /// Unix timestamps, in seconds.
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
    /// Seconds left in a YouTube slow-mode pause before this queued job starts.
    /// Transient: never written to the database, and left out when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_sec: Option<u32>,
    /// The tags are still guesses and must be looked up before downloading.
    #[serde(skip)]
    pub probe_pending: bool,
    /// Where the whole album cover is, on the Cover Art Archive, to go into
    /// the file in place of the video's thumbnail: set when a download is
    /// queued from a form that found its cover by a lookup. It is not sent
    /// to a form, which gets the thumbnail to show.
    #[serde(skip)]
    pub cover_url: Option<String>,
}

impl Job {
    pub fn new(url: impl Into<String>, source: JobSource) -> Self {
        let now = now_secs();
        Self {
            id: 0,
            url: url.into(),
            video_id: String::new(),
            title: String::new(),
            track: TrackMeta::pending(),
            cover: None,
            cover_mark: None,
            status: JobStatus::Queued,
            progress: 0.0,
            speed_bps: None,
            eta_sec: None,
            error: None,
            file_path: None,
            moved_to: None,
            file_location: None,
            source,
            batch_id: None,
            batch_title: None,
            thumbnail: None,
            duration_sec: None,
            created_at: now,
            updated_at: now,
            finished_at: None,
            wait_sec: None,
            probe_pending: true,
            cover_url: None,
        }
    }

    /// Moves the job into `status`, stamping the time and clearing progress
    /// detail that no longer applies.
    pub fn set_status(&mut self, status: JobStatus) {
        self.status = status;
        self.updated_at = now_secs();
        if status != JobStatus::Queued {
            self.wait_sec = None;
        }
        if status.is_finished() {
            self.finished_at = Some(self.updated_at);
            self.speed_bps = None;
            self.eta_sec = None;
            if status != JobStatus::Done {
                self.progress = 0.0;
            }
        }
        if status != JobStatus::Failed {
            self.error = None;
        }
    }

    /// The track a file downloaded for this job says it came from: for a
    /// YouTube video, the one address YouTube keeps for its id, whatever
    /// spelling of the link was pasted, so that the same video is recognised
    /// from any of them; for any other track, its address as the job keeps
    /// it, but for a private SoundCloud track without the token that is the
    /// way in: a file is shared, and that is the downloader's to give.
    pub fn origin_url(&self) -> String {
        crate::util::address_shared(&crate::util::video_address(&self.video_id, &self.url))
    }

    /// Brings the cover hint in line with what was confirmed about the
    /// track, or with the titles it is worked out from when nothing was.
    /// Call it whenever the mark, the video's title or the track's changes.
    pub fn refresh_cover(&mut self) {
        self.cover = match &self.cover_mark {
            Some(mark) => CoverHint::of(mark),
            None => crate::metadata::cover_hint(&self.title, &self.track.title),
        };
    }
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

/// Tags left to the app: an entry sent without any.
fn unset_track() -> TrackMeta {
    TrackMeta {
        title: String::new(),
        artist: String::new(),
        ..TrackMeta::pending()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub url: String,
    pub title: String,
    pub channel: Option<String>,
    pub duration_sec: Option<u64>,
    /// What Ritsu would tag the track with going by its title alone. The
    /// app fills it in for every entry it lists, so that it can be checked
    /// before downloading; sent back with a title, the tags are what was
    /// seen, and the track is not looked up again.
    #[serde(default = "unset_track")]
    pub track: TrackMeta,
    /// What a YouTube video's title says about the track being a cover. The
    /// app fills it in for every entry it lists; read as none from an app
    /// that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<CoverHint>,
    /// Where the picture of the track is, when the listing knows: the artwork
    /// of a SoundCloud track, which is the cover its file is given. Left out
    /// when it is unknown, and by an app that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    /// Why the track cannot be downloaded, when it cannot: SoundCloud offers
    /// only a preview of a track that needs Go+, and cannot always say what a
    /// track of a set is, or says that it needs Go+, that the machine has
    /// asked too often, that SoundCloud has nothing at its address, or that
    /// yt-dlp is too old for it. Such an entry is shown and left out of a
    /// download.
    /// Left out when the track can be had, and by an app that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Where the whole album cover is, on the Cover Art Archive, to go into
    /// the file in place of the video's thumbnail: what a review sends once
    /// an album was looked up on MusicBrainz. Left out otherwise, and read as
    /// none from an app that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    /// Whether an album lookup on MusicBrainz placed this entry on the release
    /// chosen: what a review sets once an album was looked up. The app acts on
    /// none of it: a review leaves unmatched tracks out before it sends. Left
    /// out otherwise, and read as none from an app that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<bool>,
}

impl PlaylistEntry {
    /// `true` when `track` holds tags someone saw and sent back.
    pub fn is_tagged(&self) -> bool {
        !self.track.title.trim().is_empty()
    }

    /// `true` when the track can be downloaded: nothing is said against it,
    /// and there is an address to download it from.
    pub fn is_available(&self) -> bool {
        self.unavailable_reason.is_none() && !self.url.trim().is_empty()
    }
}

/// A playlist someone asked about.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistInfo {
    pub url: String,
    pub title: String,
    pub count: u32,
    /// True when `entries` was capped and holds fewer items than `count`.
    pub truncated: bool,
    pub entries: Vec<PlaylistEntry>,
    /// What SoundCloud calls one of its sets: an album, an EP or a playlist.
    /// Left out for a YouTube playlist, whose address says what it is, and
    /// by an app that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ProbeResult {
    #[serde(rename_all = "camelCase")]
    Track {
        url: String,
        video_id: String,
        title: String,
        /// Boxed to keep the enum small: with the tags inline, this variant
        /// is several times the size of a playlist's.
        track: Box<TrackMeta>,
        /// What the video's title says about the track being a cover; read
        /// as none from an app that predates it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cover: Option<CoverHint>,
        duration_sec: Option<u64>,
        thumbnail: Option<String>,
        channel: Option<String>,
        /// The playlist the link named besides the video, when it named one:
        /// a link to a video inside a playlist offers both to download. It is
        /// `None` for a link to a video alone, and when the playlist could
        /// not be read, as a private one cannot. Kept apart, so that the
        /// answer for a video alone stays small.
        #[serde(default)]
        playlist: Option<Box<PlaylistInfo>>,
        /// The address of the SoundCloud set a track was opened from, when
        /// the link named one. The set is not read with the track: reading
        /// one costs three requests of SoundCloud for each of its tracks, so
        /// it is looked up when asked for, by this address. `None` for a
        /// track alone, and from an app that predates it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        set_beside: Option<String>,
    },
    Playlist {
        #[serde(flatten)]
        info: PlaylistInfo,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueItem {
    pub url: String,
    /// `None` lets the app derive the tags from the video's metadata.
    pub track: Option<TrackMeta>,
    /// What the caller says about the track being a cover, which wins over
    /// what the titles say when the file is written; `None` leaves it to
    /// them.
    #[serde(default)]
    pub cover: Option<CoverMark>,
    /// What the caller already knows about the video, for display.
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub duration_sec: Option<u64>,
    /// Where the whole album cover is, on the Cover Art Archive and nowhere
    /// else, to go into the file in place of the video's thumbnail. It is
    /// fetched when the file is tagged, and when it cannot be, the thumbnail
    /// is used after all.
    #[serde(default)]
    pub cover_url: Option<String>,
}

// ---------------------------------------------------------------------------
// Native messaging
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum NativeRequest {
    Ping {
        id: u64,
    },
    Probe {
        id: u64,
        url: String,
    },
    #[serde(rename_all = "camelCase")]
    Enqueue {
        id: u64,
        items: Vec<EnqueueItem>,
        /// What the tracks are together, when they are a playlist's or an
        /// album's: they are queued as one batch, as the window queues a
        /// playlist, so that the queue lists them under one name. Left out by
        /// an extension that predates it, and for tracks sent one by one.
        #[serde(default)]
        batch_title: Option<String>,
    },
    Jobs {
        id: u64,
        ids: Vec<i64>,
    },
    /// What became of each of these videos: the download waiting or running
    /// for it, if any, and the newest one whose file is still there.
    History {
        id: u64,
        urls: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        id: u64,
        job_id: i64,
    },
    /// Videos of a song, for finding whom it was originally by.
    FindOriginal {
        id: u64,
        title: String,
    },
    /// Tracks MusicBrainz holds that may be this one, the ones that say most
    /// about them first: [`musicbrainz::TrackMatch`]es. The length of the
    /// video tells one recording of a song from another.
    #[serde(rename_all = "camelCase")]
    Lookup {
        id: u64,
        title: String,
        #[serde(default)]
        artist: Option<String>,
        #[serde(default)]
        duration_sec: Option<u64>,
    },
    /// What the album of a match says about itself, asked for once the match
    /// is chosen: [`musicbrainz::ReleaseDetails`].
    #[serde(rename_all = "camelCase")]
    LookupRelease {
        id: u64,
        release_id: String,
        #[serde(default)]
        release_group_id: Option<String>,
    },
    /// The releases MusicBrainz holds that may be the album a list of so many
    /// tracks is, the likeliest first: [`musicbrainz::AlbumMatch`]es.
    #[serde(rename_all = "camelCase")]
    LookupAlbum {
        id: u64,
        title: String,
        track_count: usize,
    },
    /// A release's tracks, and what the album says about itself, asked for
    /// once a release is chosen: [`musicbrainz::AlbumRelease`].
    #[serde(rename_all = "camelCase")]
    LookupAlbumRelease {
        id: u64,
        release_id: String,
        #[serde(default)]
        release_group_id: Option<String>,
    },
    Show {
        id: u64,
    },
}

impl NativeRequest {
    pub fn id(&self) -> u64 {
        match self {
            Self::Ping { id }
            | Self::Probe { id, .. }
            | Self::Enqueue { id, .. }
            | Self::Jobs { id, .. }
            | Self::History { id, .. }
            | Self::Cancel { id, .. }
            | Self::FindOriginal { id, .. }
            | Self::Lookup { id, .. }
            | Self::LookupRelease { id, .. }
            | Self::LookupAlbum { id, .. }
            | Self::LookupAlbumRelease { id, .. }
            | Self::Show { id } => *id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pong {
    pub version: String,
    /// The Windows accent color as `#rrggbb`, when one can be read.
    pub accent: Option<String>,
    pub dev: bool,
    /// The sites the app knows, by name. One from before a site was added
    /// says nothing of it, and would read a link of that site as it reads any
    /// other site's; the extension asks here before it trusts the app with one.
    pub sites: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
}

impl From<&Error> for ErrorBody {
    fn from(value: &Error) -> Self {
        Self {
            code: value.code,
            message: value.message.clone(),
        }
    }
}

/// One answer per request. On success `data` is always present, even when it
/// is `null`; on failure only `error` is.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeResponse {
    pub id: Option<u64>,
    pub ok: bool,
    #[serde(default)]
    pub data: serde_json::Value,
    #[serde(default)]
    pub error: Option<ErrorBody>,
}

impl Serialize for NativeResponse {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("ok", &self.ok)?;
        if self.ok {
            map.serialize_entry("data", &self.data)?;
        } else if let Some(error) = &self.error {
            map.serialize_entry("error", error)?;
        }
        map.end()
    }
}

impl NativeResponse {
    pub fn success(id: Option<u64>, data: impl Into<serde_json::Value>) -> Self {
        Self {
            id,
            ok: true,
            data: data.into(),
            error: None,
        }
    }

    pub fn failure(id: Option<u64>, error: &Error) -> Self {
        Self {
            id,
            ok: false,
            data: serde_json::Value::Null,
            error: Some(ErrorBody::from(error)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NativeEvent {
    pub event: String,
    pub data: serde_json::Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> serde_json::Value {
        let path = format!(
            "{}/../../packages/protocol/fixtures/{}",
            env!("CARGO_MANIFEST_DIR"),
            name
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixture exists"))
            .expect("fixture is valid JSON")
    }

    #[test]
    fn protocol_request_fixtures_decode() {
        for raw in fixture("native-requests.json").as_array().unwrap() {
            let text = serde_json::to_string(raw).unwrap();
            let request: NativeRequest = serde_json::from_str(&text)
                .unwrap_or_else(|e| panic!("request {text} should decode: {e}"));
            match &request {
                NativeRequest::Enqueue {
                    items,
                    batch_title: Some(title),
                    ..
                } => {
                    // An album's tracks as the popup's review sends them:
                    // tagged as a review suggests, and under the album's name,
                    // which makes them one batch.
                    assert_eq!(title, "Soulhack");
                    assert_eq!(items.len(), 2);
                    let numbered: Vec<Option<u32>> = items
                        .iter()
                        .map(|item| item.track.as_ref().and_then(|track| track.track_number))
                        .collect();
                    assert_eq!(numbered, [Some(1), Some(2)]);
                    assert!(items.iter().all(|item| {
                        item.track.as_ref().is_some_and(|track| {
                            track.album == "Soulhack"
                                && track.album_artist == "Forss"
                                && item.title.is_some()
                        })
                    }));
                    assert_eq!(items[1].url, "https://soundcloud.com/forss/soulhack");
                }
                NativeRequest::Enqueue {
                    items, batch_title, ..
                } => {
                    // Tracks sent one by one are no batch.
                    assert!(batch_title.is_none());
                    assert_eq!(items.len(), 2);
                    assert!(items[0].track.is_some());
                    assert!(items[1].track.is_none());
                    // What the caller says about the track being a cover.
                    assert_eq!(
                        items[0].cover,
                        Some(CoverMark {
                            is_cover: false,
                            original_artist: String::new()
                        })
                    );
                    assert_eq!(
                        items[1].cover,
                        Some(CoverMark {
                            is_cover: true,
                            original_artist: "The Beatles".into()
                        })
                    );
                    // Where the first download's album cover is, in full.
                    assert_eq!(
                        items[0].cover_url.as_deref(),
                        Some("https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front")
                    );
                    assert_eq!(items[1].cover_url, None);
                }
                NativeRequest::Cancel { job_id, .. } => assert_eq!(*job_id, 7),
                NativeRequest::FindOriginal { title, .. } => assert_eq!(title, "Here We Go"),
                NativeRequest::Lookup {
                    title,
                    artist,
                    duration_sec,
                    ..
                } => {
                    assert_eq!(title, "Numb/Encore");
                    assert_eq!(artist.as_deref(), Some("Linkin Park; Jay-Z"));
                    assert_eq!(*duration_sec, Some(205));
                }
                NativeRequest::LookupRelease {
                    release_id,
                    release_group_id,
                    ..
                } => {
                    assert_eq!(release_id, "75886e2f-929f-4490-b1b1-bcf6ceec5714");
                    assert_eq!(
                        release_group_id.as_deref(),
                        Some("8ef859e3-feb2-4dd1-93da-22b91280d768")
                    );
                }
                NativeRequest::History { urls, .. } => {
                    assert_eq!(urls.len(), 2);
                    assert!(urls[0].starts_with("https://"));
                }
                _ => {}
            }
        }
    }

    #[test]
    fn protocol_response_fixtures_round_trip() {
        for raw in fixture("native-responses.json").as_array().unwrap() {
            let response: NativeResponse = serde_json::from_value(raw.clone()).unwrap();
            // A successful response always carries `data`, even when null.
            let encoded = serde_json::to_value(&response).unwrap();
            assert_eq!(encoded, *raw);
        }
    }

    #[test]
    fn a_lookup_s_answer_decodes_as_what_the_forms_are_sent() {
        let responses = fixture("native-responses.json");
        let data = |id: i64| {
            responses
                .as_array()
                .unwrap()
                .iter()
                .find(|response| response["id"] == id)
                .unwrap_or_else(|| panic!("the fixture answers request {id}"))["data"]
                .clone()
        };

        let found: Vec<crate::musicbrainz::TrackMatch> = serde_json::from_value(data(10)).unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].title, "Numb / Encore");
        assert_eq!(found[0].release_type, crate::musicbrainz::ReleaseType::Ep);
        assert_eq!(
            found[1].disambiguation.as_deref(),
            Some("live, 2008-06-29 - National Bowl, Milton Keynes, UK")
        );

        let details: crate::musicbrainz::ReleaseDetails = serde_json::from_value(data(11)).unwrap();
        assert_eq!(details.album_artists, "Linkin Park");
        assert_eq!(details.genres, ["Alternative metal", "Nu metal"]);
        assert_eq!(
            details.cover_url.as_deref(),
            Some("https://coverartarchive.org/release/75886e2f-929f-4490-b1b1-bcf6ceec5714/front")
        );
        assert!(details
            .cover
            .as_deref()
            .is_some_and(|cover| cover.starts_with("data:image/jpeg;base64,")));
    }

    #[test]
    fn an_album_s_answers_decode_as_a_review_is_sent() {
        let responses = fixture("native-responses.json");
        let data = |id: i64| {
            responses
                .as_array()
                .unwrap()
                .iter()
                .find(|response| response["id"] == id)
                .unwrap_or_else(|| panic!("the fixture answers request {id}"))["data"]
                .clone()
        };

        let found: Vec<crate::musicbrainz::AlbumMatch> = serde_json::from_value(data(13)).unwrap();
        assert_eq!(found.len(), 3);
        assert_eq!(
            found[0].title,
            "Clair Obscur: Expedition 33 (Original Soundtrack)"
        );
        assert_eq!(found[0].artists, "Lorien Testard; Alice Duport-Percier");
        assert_eq!(found[0].track_count, Some(179));
        assert_eq!(found[1].track_count, Some(154));
        assert_eq!(found[2].release_type, crate::musicbrainz::ReleaseType::Ep);
        assert_eq!(found[2].track_count, Some(4));

        let release: crate::musicbrainz::AlbumRelease = serde_json::from_value(data(14)).unwrap();
        assert_eq!(
            release.title,
            "Clair Obscur: Expedition 33: Original Soundtrack"
        );
        assert_eq!(release.year, Some(2025));
        assert_eq!(release.tracks.len(), 3);
        assert_eq!(release.tracks[0].title, "Alicia");
        assert_eq!(release.tracks[0].length_sec, Some(170));
        // A track may say nothing of its length.
        assert_eq!(release.tracks[2].length_sec, None);
        assert_eq!(release.details.album_artists, "Lorien Testard");
        assert_eq!(release.details.genres, ["Soundtrack"]);
        assert_eq!(
            release.details.cover_url.as_deref(),
            Some("https://coverartarchive.org/release/e07a1cd6-c286-4f81-a770-5cbcdb57f370/front")
        );
    }

    #[test]
    fn response_shapes_match_the_typescript_union() {
        let ok = serde_json::to_value(NativeResponse::success(Some(6), serde_json::Value::Null))
            .unwrap();
        assert_eq!(ok, serde_json::json!({ "id": 6, "ok": true, "data": null }));

        let error = Error::engine_missing("yt-dlp is not installed yet.");
        let failed = serde_json::to_value(NativeResponse::failure(Some(2), &error)).unwrap();
        assert_eq!(
            failed,
            serde_json::json!({
                "id": 2,
                "ok": false,
                "error": { "code": "engine_missing", "message": "yt-dlp is not installed yet." }
            })
        );
    }

    #[test]
    fn probe_fixtures_decode() {
        let track: ProbeResult = serde_json::from_value(fixture("probe-track.json")).unwrap();
        // A fixture from before links carried playlists: the absent field reads as none.
        assert!(matches!(track, ProbeResult::Track { playlist: None, .. }));

        let raw = fixture("probe-playlist.json");
        let playlist: ProbeResult = serde_json::from_value(raw.clone()).unwrap();
        match &playlist {
            ProbeResult::Playlist {
                info: PlaylistInfo {
                    entries, truncated, ..
                },
            } => {
                assert_eq!(entries.len(), 2);
                assert!(!truncated);
                assert_eq!(entries[1].channel, None);
            }
            _ => panic!("expected a playlist"),
        }
        // The playlist's own fields come out flat, beside the kind, as before.
        assert_eq!(serde_json::to_value(&playlist).unwrap(), raw);
    }

    #[test]
    fn soundcloud_probe_fixtures_decode_and_come_out_as_they_went_in() {
        // Two answers of 2026-12-23, as the debug build gave them: a track
        // and a set. What an entry does not have, a reason it cannot be had,
        // is left out rather than said to be absent.
        for name in ["probe-soundcloud-track.json", "probe-soundcloud-set.json"] {
            let raw = fixture(name);
            let probe: ProbeResult = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(&probe).unwrap(), raw, "{name}");
        }
    }

    #[test]
    fn a_track_opened_from_a_set_names_the_set_without_it_being_read() {
        // As the app answers a track opened from a set: what it says of the
        // track, and the set's address beside it. Nothing of the set is read,
        // so no playlist comes with it.
        let raw = fixture("probe-soundcloud-track-in-set.json");
        let probe: ProbeResult = serde_json::from_value(raw.clone()).unwrap();
        assert!(matches!(
            &probe,
            ProbeResult::Track { set_beside, playlist: None, .. }
                if set_beside.as_deref() == Some("https://soundcloud.com/forss/sets/soulhack")
        ));
        assert_eq!(serde_json::to_value(&probe).unwrap(), raw);
        // From an app that predates it, a track that names no set reads as one.
        let alone = fixture("probe-soundcloud-track.json");
        let probe: ProbeResult = serde_json::from_value(alone.clone()).unwrap();
        assert!(matches!(
            &probe,
            ProbeResult::Track {
                set_beside: None,
                ..
            }
        ));
        assert_eq!(serde_json::to_value(&probe).unwrap(), alone);
    }

    #[test]
    fn an_entry_that_cannot_be_had_says_why_and_is_left_out_of_a_download() {
        let raw = serde_json::json!({
            "url": "",
            "title": "",
            "channel": null,
            "durationSec": null,
            "track": { "title": "", "artist": "", "album": "", "albumArtist": "", "trackNumber": null, "year": null, "genre": "" },
            "thumbnail": "https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg",
            "unavailableReason": "SoundCloud offers only a 30-second preview of this track"
        });
        let entry: PlaylistEntry = serde_json::from_value(raw.clone()).unwrap();
        assert!(!entry.is_available());
        assert_eq!(
            entry.unavailable_reason.as_deref(),
            Some("SoundCloud offers only a 30-second preview of this track")
        );
        assert_eq!(
            entry.thumbnail.as_deref(),
            Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg")
        );
        assert_eq!(serde_json::to_value(&entry).unwrap(), raw);

        // An entry from before either was said reads as a track that can be had, with no picture.
        let old = serde_json::json!({ "url": "https://soundcloud.com/forss/flickermood", "title": "Flickermood", "channel": "Forss", "durationSec": 214, "track": { "title": "Flickermood", "artist": "Forss", "album": "", "albumArtist": "", "trackNumber": null, "year": 2003, "genre": "Electronic" } });
        let entry: PlaylistEntry = serde_json::from_value(old.clone()).unwrap();
        assert!(entry.is_available());
        assert_eq!(entry.thumbnail, None);
        assert_eq!(entry.matched, None);
        assert_eq!(serde_json::to_value(&entry).unwrap(), old);

        // An entry marked as matched by an album lookup round-trips its mark.
        let mut marked = old.clone();
        marked["matched"] = serde_json::json!(true);
        let entry: PlaylistEntry = serde_json::from_value(marked.clone()).unwrap();
        assert_eq!(entry.matched, Some(true));
        assert_eq!(serde_json::to_value(&entry).unwrap(), marked);
    }

    #[test]
    fn a_video_inside_a_playlist_carries_it() {
        let entries = vec![PlaylistEntry {
            url: "https://www.youtube.com/watch?v=bbb".into(),
            title: "Second".into(),
            channel: None,
            duration_sec: None,
            track: TrackMeta::pending(),
            cover: None,
            thumbnail: None,
            unavailable_reason: None,
            cover_url: None,
            matched: None,
        }];
        let playlist = PlaylistInfo {
            url: "https://www.youtube.com/playlist?list=OLAK5uy_abc".into(),
            title: "An album".into(),
            count: 1,
            truncated: false,
            entries,
            album_type: None,
        };
        let mut track: ProbeResult = serde_json::from_value(fixture("probe-track.json")).unwrap();
        let ProbeResult::Track { playlist: slot, .. } = &mut track else {
            panic!("expected a track");
        };
        *slot = Some(Box::new(playlist));
        let json = serde_json::to_value(&track).unwrap();
        assert_eq!(json["kind"], "track");
        assert_eq!(json["playlist"]["kind"], serde_json::Value::Null);
        assert_eq!(json["playlist"]["title"], "An album");
        assert_eq!(
            json["playlist"]["entries"][0]["url"],
            "https://www.youtube.com/watch?v=bbb"
        );
        let back: ProbeResult = serde_json::from_value(json).unwrap();
        assert_eq!(back, track);
    }

    #[test]
    fn job_fixture_round_trips() {
        let raw = fixture("native-responses.json");
        let job: Job = serde_json::from_value(raw[2]["data"][0].clone()).unwrap();
        assert_eq!(job.status, JobStatus::Queued);
        assert_eq!(job.track.track_number, Some(1));
        let encoded = serde_json::to_value(&job).unwrap();
        assert_eq!(encoded, raw[2]["data"][0]);
    }

    #[test]
    fn a_job_carries_what_the_titles_say_about_a_cover() {
        let raw = fixture("native-responses.json");
        let job: Job = serde_json::from_value(raw[7]["data"][0].clone()).unwrap();
        assert_eq!(
            job.cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        assert_eq!(serde_json::to_value(&job).unwrap(), raw[7]["data"][0]);
    }

    #[test]
    fn the_tracks_of_one_album_come_back_as_one_batch() {
        let raw = fixture("native-responses.json");
        let answer = raw
            .as_array()
            .unwrap()
            .iter()
            .find(|response| response["id"] == 12)
            .expect("the fixture answers request 12");
        let jobs: Vec<Job> = serde_json::from_value(answer["data"].clone()).unwrap();
        assert_eq!(jobs.len(), 2);
        // Every track of the album says which batch it is of, the id the
        // window groups them by, and the batch's name, which it lists them under.
        for job in &jobs {
            assert_eq!(
                job.batch_id.as_deref(),
                Some("6d1b8f3e-2c4a-4b7e-9f0d-1a2b3c4d5e6f")
            );
            assert_eq!(job.batch_title.as_deref(), Some("Soulhack"));
        }
        // One got through, and one did not: an album is not all or nothing.
        assert!(matches!(jobs[0].status, JobStatus::Done));
        assert!(matches!(jobs[1].status, JobStatus::Failed));
        // And they go back as they came.
        assert_eq!(serde_json::to_value(&jobs).unwrap(), answer["data"]);
    }

    #[test]
    fn answers_from_before_the_hint_read_as_none() {
        let track: ProbeResult = serde_json::from_value(fixture("probe-track.json")).unwrap();
        let ProbeResult::Track { cover, .. } = &track else {
            panic!("expected a track");
        };
        assert_eq!(*cover, None);

        let raw = fixture("native-responses.json");
        let job: Job = serde_json::from_value(raw[2]["data"][0].clone()).unwrap();
        assert_eq!(job.cover, None);
        // And nothing is added to them on the way out.
        assert!(serde_json::to_value(&job).unwrap().get("cover").is_none());

        let cover: ProbeResult = serde_json::from_value(fixture("probe-cover.json")).unwrap();
        let ProbeResult::Track { cover, .. } = &cover else {
            panic!("expected a track");
        };
        assert_eq!(
            *cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
    }

    #[test]
    fn a_confirmed_mark_says_what_the_hint_does_over_the_titles() {
        let mut job = Job::new("https://youtu.be/abc", JobSource::Extension);
        job.title = "Alohaii - Here We Go (The Beatles cover)".into();
        job.track.title = "Here We Go".into();
        job.refresh_cover();
        assert_eq!(
            job.cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );

        // Said outright not to be a cover, whatever the title says.
        job.cover_mark = Some(CoverMark::default());
        job.refresh_cover();
        assert_eq!(job.cover, None);
        // Another artist than the one the title names.
        job.cover_mark = Some(CoverMark {
            is_cover: true,
            original_artist: " The Rolling Stones ".into(),
        });
        job.refresh_cover();
        assert_eq!(
            job.cover,
            Some(CoverHint {
                original_artist: Some("The Rolling Stones".into())
            })
        );
        // A cover with nobody named.
        job.cover_mark = Some(CoverMark {
            is_cover: true,
            original_artist: String::new(),
        });
        job.refresh_cover();
        assert_eq!(
            job.cover,
            Some(CoverHint {
                original_artist: None
            })
        );
        // The mark is no part of what a job says about itself on the wire.
        assert!(serde_json::to_value(&job)
            .unwrap()
            .get("coverMark")
            .is_none());
    }

    #[test]
    fn a_job_names_one_address_for_the_video_its_file_came_from() {
        let mut job = Job::new("https://youtu.be/abc?t=3", JobSource::Extension);
        // No id to go by: the link as it was pasted.
        assert_eq!(job.origin_url(), "https://youtu.be/abc?t=3");
        job.video_id = "abc".into();
        assert_eq!(job.origin_url(), "https://www.youtube.com/watch?v=abc");
    }

    #[test]
    fn a_private_track_s_file_does_not_carry_the_way_in() {
        // The job keeps the secret link, as it is how the track is reached;
        // what it says of where its file came from leaves the token out.
        let job = Job::new(
            "https://soundcloud.com/forss/flickermood/s-VnXgH",
            JobSource::App,
        );
        assert_eq!(job.url, "https://soundcloud.com/forss/flickermood/s-VnXgH");
        assert_eq!(job.origin_url(), "https://soundcloud.com/forss/flickermood");
        // A public track's address is said as it is.
        let job = Job::new("https://soundcloud.com/forss/city-ports", JobSource::App);
        assert_eq!(job.origin_url(), "https://soundcloud.com/forss/city-ports");
    }

    #[test]
    fn where_the_file_is_is_said_only_once_it_was_looked_for() {
        let mut job = Job::new("https://youtu.be/abc", JobSource::Extension);
        job.file_path = Some("A/01.mp3".into());
        // Not looked for: nothing is said, as from an app that never looked.
        let json = serde_json::to_value(&job).unwrap();
        assert!(json.get("fileLocation").is_none());
        assert!(json.get("movedTo").is_none());

        job.moved_to = Some("C:\\Music\\A\\01.mp3".into());
        job.file_location = Some(FileLocation::Moved);
        let json = serde_json::to_value(&job).unwrap();
        assert_eq!(json["fileLocation"], "moved");
        assert_eq!(json["movedTo"], "C:\\Music\\A\\01.mp3");
        // And read back, it says the same.
        let back = serde_json::from_value::<Job>(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(back).unwrap(), json);
    }

    #[test]
    fn a_job_says_where_its_file_was_found() {
        let raw = fixture("native-responses.json");
        let followed: Job = serde_json::from_value(raw[8]["data"][0].clone()).unwrap();
        assert_eq!(followed.file_location, Some(FileLocation::Moved));
        assert_eq!(
            followed.moved_to.as_deref(),
            Some("C:\\Users\\me\\Music\\Rick Astley\\Whenever You Need Somebody\\01 Rick Astley - Never Gonna Give You Up.mp3")
        );
        assert_eq!(serde_json::to_value(&followed).unwrap(), raw[8]["data"][0]);

        let gone: Job = serde_json::from_value(raw[8]["data"][1].clone()).unwrap();
        assert_eq!(gone.file_location, Some(FileLocation::Missing));
        assert!(gone.moved_to.is_none());
        assert_eq!(serde_json::to_value(&gone).unwrap(), raw[8]["data"][1]);
    }

    #[test]
    fn unknown_request_fields_are_rejected() {
        let err = serde_json::from_str::<NativeRequest>(r#"{"id": 1, "type": "ping", "x": 1}"#);
        assert!(err.is_err());
    }

    #[test]
    fn setting_a_finished_status_stamps_the_time() {
        let mut job = Job::new("https://youtu.be/abc", JobSource::App);
        job.progress = 0.5;
        job.speed_bps = Some(10);
        job.set_status(JobStatus::Failed);
        assert!(job.finished_at.is_some());
        assert_eq!(job.progress, 0.0);
        assert_eq!(job.speed_bps, None);
    }

    #[test]
    fn track_validation_rejects_blank_titles() {
        let mut meta = TrackMeta::pending();
        meta.title = "  ".into();
        assert!(meta.validate().is_err());
        meta.title = "Song".into();
        assert!(meta.validate().is_ok());
    }

    #[test]
    fn a_field_lists_its_names_between_semicolons() {
        assert_eq!(split_values("Linkin Park; Jay-Z"), ["Linkin Park", "Jay-Z"]);
        // Anything else is part of a name.
        assert_eq!(split_values("Earth, Wind & Fire"), ["Earth, Wind & Fire"]);
        assert_eq!(split_values("AC/DC"), ["AC/DC"]);
        assert_eq!(split_values(" Simon   & Garfunkel "), ["Simon & Garfunkel"]);
        // Separators that name nothing are dropped.
        assert_eq!(split_values(" ;A;; B; "), ["A", "B"]);
        assert!(split_values(";").is_empty());

        assert_eq!(join_values(["A", " B ", "", "C"]), "A; B; C");
        assert_eq!(join_values(split_values("A;B")), "A; B");

        assert_eq!(first_value("A; B"), "A");
        assert_eq!(first_value(" ; A ; B"), "A");
        assert_eq!(first_value("Earth, Wind & Fire"), "Earth, Wind & Fire");
        assert_eq!(first_value(""), "");
    }

    #[test]
    fn a_track_needs_one_artist_however_many_there_are() {
        let mut meta = TrackMeta::pending();
        meta.artist = " ; ".into();
        assert!(meta.validate().is_err());
        meta.artist = "A; B".into();
        assert!(meta.validate().is_ok());

        // Several artists come out as "one; two", however they were spaced.
        meta.album_artist = "X;Y".into();
        let even = TrackMeta {
            artist: "A ;  B".into(),
            ..meta.clone()
        }
        .normalized();
        assert_eq!(even.artist, "A; B");
        assert_eq!(even.album_artist, "X; Y");
    }
}
