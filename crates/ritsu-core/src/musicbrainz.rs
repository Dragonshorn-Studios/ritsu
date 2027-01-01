//! Looking a track up in MusicBrainz, the open music database: how it is
//! asked, how its answers are read, and which match comes first.
//!
//! Only the app asks; the browser extension never talks to MusicBrainz
//! itself. MusicBrainz has each client make one request a second, so every
//! request the app makes waits its turn, whichever thread it comes from.

use std::cmp::Reverse;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::error::{Error, Result};
use crate::library::data_url;
use crate::model::{first_value, join_values, split_values};
use crate::util::collapse_ws;

const API: &str = "https://musicbrainz.org/ws/2";
/// The Cover Art Archive, which holds the covers of MusicBrainz's releases,
/// and the only place a download's cover may come from.
pub const COVER_ARCHIVE: &str = "https://coverartarchive.org/";
/// The cover a form shows, 500 pixels to a side; the file gets the whole one.
const PREVIEW: &str = "front-500";
const TIMEOUT: Duration = Duration::from_secs(15);
/// How long a form is kept waiting for a cover: with what MusicBrainz may
/// take, it stays well within the time a browser extension gives a request.
const COVER_TIMEOUT: Duration = Duration::from_secs(10);
/// How many recordings a search that names the artist is asked for at most.
const SEARCH_LIMIT: u8 = 40;
/// How many a search for the title alone is asked for: it answers any
/// artist's recording, and there are more of those than one answer holds.
const WIDE_LIMIT: u8 = 100;
/// How many releases a search for an album is asked for at most.
const ALBUM_LIMIT: u8 = 25;
/// How many editions of one release group one ask is answered with.
const GROUP_LIMIT: u8 = 100;
/// How many releases a form lists as the album a list may be.
pub const TOP_ALBUMS: usize = 6;
/// The most tracks a release is read as holding, as the protocol says of one.
const MOST_TRACKS: usize = 2000;
/// How many matches a form lists.
pub const TOP_MATCHES: usize = 8;
/// MusicBrainz has a client make one request a second.
const GAP: Duration = Duration::from_secs(1);
/// A busy MusicBrainz answers 503 and says when to come back. It is asked
/// again two seconds later, or sooner when it says to come back sooner, until
/// it has answered so twelve times or fifteen seconds have gone by since the
/// first ask: then the lookup is given up.
const BUSY_TRIES: usize = 12;
const BUSY_WAIT: Duration = Duration::from_secs(2);
const BUSY_LIMIT: Duration = Duration::from_secs(15);
/// What the one who asked is told when MusicBrainz cannot be asked. What
/// kept it from answering is written to the log.
const TOOK_TOO_LONG: &str = "MusicBrainz did not answer in time. Try again.";
const UNREACHABLE: &str = "MusicBrainz could not be reached. Check the connection.";
const UNKNOWN_SHAPE: &str = "MusicBrainz answered in a shape Ritsu does not know.";
/// How far a recording's length may be from the video's to be the same take.
const NEAR: u64 = 5;
/// The most characters a form's field holds, as the protocol says of a
/// track's title, its artists and its album. A recording that says more than
/// that would be refused by a form, so it is not offered to one.
const FIELD_CHARS: usize = 500;
/// The most genres an album's details name, and the most characters a genre
/// may be, as the protocol says.
const MOST_GENRES: usize = 50;
const GENRE_CHARS: usize = 200;
/// What a title or an album says of a recording that is another take of the
/// song than the plain one.
const VERSION_WORDS: &[&str] = &[
    "live",
    "demo",
    "remix",
    "instrumental",
    "acoustic",
    "karaoke",
    "a cappella",
    "acapella",
    "edit",
    "version",
    "sped up",
    "slowed",
    "reprise",
    "commentary",
    "medley",
    "mashup",
    "mash-up",
];
/// Genres MusicBrainz writes in lower case that are an abbreviation, kept
/// whole in a tag.
const ABBREVIATIONS: &[&str] = &["uk", "us", "dj", "mc", "edm", "idm", "r&b"];

/// The kind of release a track is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseType {
    Album,
    Ep,
    Single,
    Other,
}

/// A recording MusicBrainz holds that may be the track, on the release that
/// says most about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMatch {
    pub recording_id: String,
    pub title: String,
    /// The artists, `;` between them, as every artist field is written.
    pub artists: String,
    /// What MusicBrainz adds to tell a recording from another of the same title.
    pub disambiguation: Option<String>,
    /// The release the track is on.
    pub album: String,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    /// How many tracks the disc with this one on it has.
    pub track_count: Option<u32>,
    pub release_type: ReleaseType,
    /// Where the release came out, as its ISO code; `XW` is the whole world.
    pub country: Option<String>,
    pub release_id: String,
    pub release_group_id: String,
    pub length_sec: Option<u64>,
    /// How well MusicBrainz finds that the recording fits the search, 0 to 100.
    pub score: u32,
}

/// What the album of a match says about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseDetails {
    /// The album's artists, `;` between them; empty when it names none.
    pub album_artists: String,
    /// From the most agreed upon to the least.
    pub genres: Vec<String>,
    /// A small copy of the album's cover, as a JPEG `data:` URL for a form to
    /// show.
    pub cover: Option<String>,
    /// Where the whole cover is, for the file; it is fetched when the file
    /// is tagged.
    pub cover_url: Option<String>,
}

/// A release MusicBrainz holds that may be the album a list is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumMatch {
    pub release_id: String,
    pub release_group_id: String,
    pub title: String,
    /// The artists the release is credited to, `;` between them.
    pub artists: String,
    pub year: Option<u32>,
    pub release_type: ReleaseType,
    /// How many tracks the release has on all its discs; `None` when
    /// MusicBrainz does not say.
    pub track_count: Option<u32>,
}

/// One track of a release, in the order the release has them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumTrack {
    pub title: String,
    /// The artists the track is credited to, `;` between them; the release's
    /// own where the track names none.
    pub artists: String,
    pub length_sec: Option<u64>,
}

/// A release for a list's tags to be filled from: its tracks, and what the
/// album says about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumRelease {
    pub title: String,
    pub year: Option<u32>,
    pub tracks: Vec<AlbumTrack>,
    #[serde(flatten)]
    pub details: ReleaseDetails,
}

// ---------------------------------------------------------------------------
// Reading an answer
// ---------------------------------------------------------------------------

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

/// A text with what MusicBrainz writes for show, the dashes and quotes of a
/// printed page, replaced by the plain characters a tag is written with.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        out.push(match ch {
            '\u{2010}'..='\u{2014}' | '\u{2212}' => '-',
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{201C}' | '\u{201D}' => '"',
            '\u{00A0}' | '\u{2007}' | '\u{2009}' | '\u{202F}' => ' ',
            other => other,
        });
    }
    collapse_ws(&out)
}

/// What is left of a text once everything two spellings of it differ in is
/// taken out: case, spaces and punctuation.
fn loose(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

/// The words of a title: what is left of it once punctuation is taken out.
fn words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            word.extend(ch.to_lowercase());
        } else if !word.is_empty() {
            out.push(std::mem::take(&mut word));
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

/// Whether a text says a word as a word: "live" is in "Live at Milton
/// Keynes" and not in "delivered".
fn says(text: &str, word: &str) -> bool {
    let text = text.to_lowercase();
    text.match_indices(word).any(|(at, found)| {
        let before = text[..at].chars().next_back();
        let after = text[at + found.len()..].chars().next();
        !before.is_some_and(|ch| ch.is_alphanumeric())
            && !after.is_some_and(|ch| ch.is_alphanumeric())
    })
}

/// Whether a title has a word of the one looked for, as that word or as the
/// start of a longer one.
fn has_word(title: &str, word: &str) -> bool {
    words(title)
        .iter()
        .any(|candidate| candidate.contains(word))
}

/// The artists a credit names. A credit is a list of names with what is
/// written between them; what is written joins two names only when it is
/// something, so " / " makes two artists of "Jay-Z / Linkin Park" and nothing
/// at all keeps one name that is written in two parts.
fn credited(credit: &Value) -> Vec<String> {
    let mut names = Vec::new();
    let mut name = String::new();
    for entry in credit.as_array().into_iter().flatten() {
        name.push_str(text(entry, "name"));
        if !text(entry, "joinphrase").trim().is_empty() {
            names.push(plain(&name));
            name.clear();
        }
    }
    if !name.trim().is_empty() {
        names.push(plain(&name));
    }
    names.retain(|name| !name.is_empty());
    names
}

/// The year of a date as MusicBrainz writes it: "2004", "2004-11" or
/// "2004-11-30".
fn year_of(date: &str) -> Option<u32> {
    date.get(..4)?.parse().ok()
}

/// The number of a track on its disc, when the disc numbers its tracks.
fn number_of(track: &Value) -> Option<u32> {
    text(track, "number").parse().ok()
}

/// Whether a form's field holds a text.
fn held(text: &str) -> bool {
    text.chars().count() <= FIELD_CHARS
}

/// The first `most` characters of a text: all a form's field holds of it.
fn cut(text: &str, most: usize) -> String {
    match text.char_indices().nth(most) {
        Some((at, _)) => text[..at].to_string(),
        None => text.to_string(),
    }
}

/// Whether a disc only plays a video of the track, as a DVD does.
fn is_video_disc(format: &str) -> bool {
    let format = format.to_lowercase();
    ["dvd", "blu", "vhs", "laserdisc", "umd"]
        .iter()
        .any(|start| format.starts_with(start))
}

/// A release a recording is on, with what is taken from it.
struct OnRelease {
    album: String,
    year: Option<u32>,
    track_number: Option<u32>,
    track_count: Option<u32>,
    /// How long the track is on this release, for a recording with no length of its own.
    length_sec: Option<u64>,
    release_type: ReleaseType,
    country: Option<String>,
    release_id: String,
    release_group_id: String,
    /// Official, then a promotion, then the rest.
    status: u8,
    /// The release is a compilation, which gathers other releases' tracks.
    compilation: bool,
}

/// The kind of release a release group is.
fn release_type_of(group: &Value) -> ReleaseType {
    match text(group, "primary-type") {
        "Album" => ReleaseType::Album,
        "EP" => ReleaseType::Ep,
        "Single" => ReleaseType::Single,
        _ => ReleaseType::Other,
    }
}

/// What puts one kind of release before another: an album, then an EP, then
/// a single.
fn kind_of(release_type: ReleaseType) -> u8 {
    match release_type {
        ReleaseType::Album => 0,
        ReleaseType::Ep => 1,
        ReleaseType::Single => 2,
        ReleaseType::Other => 3,
    }
}

/// The release of a recording that says most about the track: an official
/// one; an album, then an EP, then a single, and a compilation after them
/// all; one that says where on it the track is, and when it came out; and
/// of those the earliest. A release without a release group is passed over,
/// as nothing more can be asked about it.
fn on_release(recording: &Value) -> Option<OnRelease> {
    let first_year = year_of(text(recording, "first-release-date"));
    recording
        .get("releases")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|release| {
            let group = release.get("release-group")?;
            let group_id = text(group, "id");
            if group_id.is_empty() {
                return None;
            }
            let release_type = release_type_of(group);
            let compilation = group
                .get("secondary-types")
                .and_then(Value::as_array)
                .is_some_and(|types| {
                    types
                        .iter()
                        .any(|kind| kind.as_str() == Some("Compilation"))
                });
            let kind = kind_of(release_type);
            let kind = if compilation { 4 } else { kind };
            let status = match text(release, "status") {
                "Official" => 0,
                "Promotion" => 1,
                _ => 2,
            };
            // Where the track is on the release: on a disc that plays it,
            // before one that only holds a video of it.
            let places: Vec<(u8, u32, Option<u32>, Option<u64>)> = release
                .get("media")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|medium| {
                    let track = medium
                        .get("track")
                        .and_then(Value::as_array)?
                        .iter()
                        .find(|track| number_of(track).is_some())?;
                    Some((
                        u8::from(is_video_disc(text(medium, "format"))),
                        number_of(track)?,
                        medium
                            .get("track-count")
                            .and_then(Value::as_u64)
                            .map(|count| count as u32),
                        track
                            .get("length")
                            .and_then(Value::as_u64)
                            .map(|ms| ms / 1000),
                    ))
                })
                .collect();
            let place = places.into_iter().min();
            let date = text(release, "date").to_string();
            let rank = (
                status,
                kind,
                place.as_ref().map_or(2, |place| place.0),
                u8::from(date.is_empty()),
                date.clone(),
            );
            Some((
                rank,
                OnRelease {
                    album: plain(text(release, "title")),
                    year: year_of(&date).or(first_year),
                    track_number: place.as_ref().map(|place| place.1),
                    track_count: place.as_ref().and_then(|place| place.2),
                    length_sec: place.as_ref().and_then(|place| place.3),
                    release_type,
                    country: Some(text(release, "country"))
                        .filter(|country| !country.is_empty())
                        .map(str::to_string),
                    release_id: text(release, "id").to_string(),
                    release_group_id: group_id.to_string(),
                    status,
                    compilation,
                },
            ))
        })
        .min_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, on)| on)
}

/// What puts one candidate before another, the most telling first: how near
/// its title is to the one looked for; how many of the artists named are
/// credited; how near its length is to the video's; whether it is another take
/// of the song; what kind of release it is on, and whether that release is
/// the song's own or a compilation that gathered it; and then what
/// MusicBrainz makes of it, how many releases share it, and its own name, so
/// that the order never depends on the order of the answer.
type Rank = (
    u8,
    Reverse<u8>,
    u8,
    u8,
    u8,
    u8,
    Reverse<u32>,
    Reverse<usize>,
    String,
    String,
    String,
);

/// A recording as a candidate for the track, with what puts it in its place.
struct Candidate {
    r#match: TrackMatch,
    /// The title is the one looked for, has all its words, or only some.
    title: u8,
    /// How many of the artists named are among those credited: all, some or
    /// none.
    overlap: u8,
    /// How many seconds the length is from the video's, up to the distance
    /// that makes it another take; one more when a length is not known.
    length: u8,
    /// The recording is a live take, a remix or another version, where the
    /// track looked for is not.
    version: bool,
    /// The release it is on is official, a promotion or the rest.
    status: u8,
    /// The release it is on is a compilation, where the same recording is
    /// also on a release of its own.
    compilation: bool,
    /// How many releases the recording is on: one that many releases share
    /// is the recording meant.
    releases: usize,
}

impl Candidate {
    /// What puts this candidate in its place.
    fn key(&self) -> Rank {
        let r#match = &self.r#match;
        (
            self.title,
            Reverse(self.overlap),
            self.length,
            u8::from(self.version),
            self.status,
            u8::from(self.compilation),
            Reverse(r#match.score),
            Reverse(self.releases),
            loose(&r#match.title),
            loose(&r#match.artists),
            r#match.album.clone(),
        )
    }

    /// Whether another candidate is the same song on the same release, as a
    /// clean and an explicit take are: only the better of the two is listed.
    fn same_as(&self, other: &Candidate) -> bool {
        let (a, b) = (&self.r#match, &other.r#match);
        loose(&a.title) == loose(&b.title)
            && loose(&a.artists) == loose(&b.artists)
            && a.album == b.album
            && a.year == b.year
    }
}

/// The recordings in a search's answer that may be the track, the ones that
/// say most about it first.
pub fn matches(
    search: &Value,
    title: &str,
    artist: &str,
    duration_sec: Option<u64>,
) -> Vec<TrackMatch> {
    let wanted = loose(title);
    let words = words(title);
    let names: Vec<String> = split_values(artist)
        .iter()
        .map(|name| loose(name))
        .collect();
    let wanted_version = VERSION_WORDS.iter().any(|word| says(title, word));
    let mut candidates = Vec::new();
    for recording in search
        .get("recordings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        // MusicBrainz keeps a recording's video beside it; the tags are the recording's.
        if recording.get("video").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        // A form tells its matches apart by the recording's id.
        let id = text(recording, "id");
        if id.is_empty() {
            continue;
        }
        let Some(on) = on_release(recording) else {
            continue;
        };

        let recording_title = plain(text(recording, "title"));
        let names_on = credited(recording.get("artist-credit").unwrap_or(&Value::Null));
        let artists = join_values(&names_on);
        // No form holds what this recording says, so none is offered it.
        if !(held(&recording_title) && held(&artists) && held(&on.album)) {
            continue;
        }
        let title_rank = if loose(&recording_title) == wanted {
            0
        } else if words.iter().all(|word| has_word(&recording_title, word)) {
            1
        } else {
            2
        };
        let credited_loose: Vec<String> = names_on.iter().map(|name| loose(name)).collect();
        let found = names
            .iter()
            .filter(|name| {
                credited_loose
                    .iter()
                    .any(|other| other.contains(name.as_str()) || name.contains(other.as_str()))
            })
            .count();
        let overlap = if names.is_empty() {
            1
        } else if found == names.len() {
            2
        } else if found > 0 {
            1
        } else {
            0
        };
        let length_sec = recording
            .get("length")
            .and_then(Value::as_u64)
            .map(|ms| ms / 1000)
            .or(on.length_sec);
        // How far the recording is from the video, in seconds, up to the
        // distance that makes it another take; a length not known is neither.
        let length = match (duration_sec, length_sec) {
            (Some(video), Some(recording)) => video.abs_diff(recording).min(NEAR + 1) as u8,
            // A length that is not known is neither near nor far.
            _ => (NEAR + 2) as u8,
        };
        let disambiguation = Some(cut(&plain(text(recording, "disambiguation")), FIELD_CHARS))
            .filter(|said| !said.is_empty());
        let said = format!(
            "{recording_title} {} {}",
            disambiguation.as_deref().unwrap_or(""),
            on.album
        );
        let version = !wanted_version && VERSION_WORDS.iter().any(|word| says(&said, word));

        candidates.push(Candidate {
            r#match: TrackMatch {
                recording_id: id.to_string(),
                title: recording_title,
                artists,
                disambiguation,
                album: on.album,
                year: on.year,
                track_number: on.track_number,
                track_count: on.track_count,
                release_type: on.release_type,
                country: on.country,
                release_id: on.release_id,
                release_group_id: on.release_group_id,
                length_sec,
                score: recording.get("score").and_then(Value::as_u64).unwrap_or(0) as u32,
            },
            title: title_rank,
            overlap,
            length,
            version,
            status: on.status,
            compilation: on.compilation,
            releases: recording
                .get("releases")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0),
        });
    }
    candidates.sort_by_key(Candidate::key);
    // A bootleg's album, year and track number are nobody's to file a song by,
    // so one is listed only when it is all MusicBrainz has.
    if candidates.iter().any(|candidate| candidate.status < 2) {
        candidates.retain(|candidate| candidate.status < 2);
    }

    // A recording is listed once, under the entry that says most about the
    // track; and the same song on the same release is listed once.
    let mut kept: Vec<Candidate> = Vec::new();
    for candidate in candidates {
        if kept.len() == TOP_MATCHES {
            break;
        }
        let known = kept.iter().any(|other| {
            other.r#match.recording_id == candidate.r#match.recording_id
                || other.same_as(&candidate)
        });
        if !known {
            kept.push(candidate);
        }
    }
    kept.into_iter()
        .map(|candidate| candidate.r#match)
        .collect()
}

/// Takes out the matches that have only some of the title's words in theirs.
/// A search for the title alone answers any artist's recording, and one that
/// shares a word with the song looked for is nobody's match.
pub fn whole_title_only(found: Vec<TrackMatch>, title: &str) -> Vec<TrackMatch> {
    let words = words(title);
    found
        .into_iter()
        .filter(|found| words.iter().all(|word| has_word(&found.title, word)))
        .collect()
}

/// Who made an album and what music it is, from what MusicBrainz says of its
/// release group. The genres come from the most agreed upon to the least.
pub fn release_details(group: &Value) -> (String, Vec<String>) {
    let names = credited(group.get("artist-credit").unwrap_or(&Value::Null));
    let artists = join_values(&names);
    // An album's artists no form holds are left unsaid: the track's own stand
    // in, as they do for an album that names none.
    let artists = if held(&artists) {
        artists
    } else {
        String::new()
    };
    let mut genres: Vec<(u64, String)> = group
        .get("genres")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|genre| {
            let count = genre.get("count").and_then(Value::as_u64).unwrap_or(0);
            let name = plain(text(genre, "name"));
            (!name.is_empty()).then_some((count, name))
        })
        .collect();
    genres.sort_by(|a, b| Reverse(a.0).cmp(&Reverse(b.0)).then_with(|| a.1.cmp(&b.1)));
    let mut tags: Vec<String> = Vec::new();
    for (_, name) in genres {
        let tag = cut(&genre_tag(&name), GENRE_CHARS);
        if !tags.iter().any(|kept| kept.eq_ignore_ascii_case(&tag)) {
            tags.push(tag);
        }
    }
    tags.truncate(MOST_GENRES);
    (artists, tags)
}

/// How many tracks a release has on all its discs. A search's answer says of
/// the release; a release's own answer says of each of its discs.
fn track_count_of(release: &Value) -> Option<u32> {
    let count = release
        .get("track-count")
        .and_then(Value::as_u64)
        .or_else(|| {
            release.get("media").and_then(Value::as_array).map(|media| {
                media
                    .iter()
                    .filter_map(|medium| medium.get("track-count").and_then(Value::as_u64))
                    .sum::<u64>()
            })
        })?;
    u32::try_from(count).ok()
}

/// What puts one release before another as the album a list may be: compared
/// field by field, in the order they are written here.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct AlbumRank {
    /// Whether the release is titled otherwise than the list is, however either is written.
    titled_otherwise: u8,
    /// `0` an official release, `1` a promotion, `2` any other, a bootleg included.
    standing: u8,
    /// `0` an album, `1` an EP, `2` a single, `3` anything else.
    kind: u8,
    /// How far the release's number of tracks is from the list's own. A
    /// release that does not say how many it has stands after all that do;
    /// where the list says none, every release stands alike.
    from_list_count: u32,
    /// Whether the release says no date.
    undated: u8,
    /// The date it came out, as far as it says it: the earliest first.
    date: String,
    /// Its id, so that two alike in every other way keep one order.
    id: String,
}

/// The release group a release's own answer says it is an edition of, where
/// it says one.
fn group_of(release: &Value) -> Option<String> {
    let id = text(release.get("release-group").unwrap_or(&Value::Null), "id");
    (!id.is_empty()).then(|| id.to_string())
}

/// One release of a search's answer that a form could be offered, with what
/// puts it before another: `None` for one no form could hold, or that says
/// no release group, as nothing more could be asked about it. `title`, where
/// one is named, is what the list calls the album, and `track_count` how many
/// tracks the list has.
fn release_in(
    release: &Value,
    title: Option<&str>,
    track_count: Option<u32>,
) -> Option<(AlbumRank, AlbumMatch)> {
    let group = release.get("release-group").unwrap_or(&Value::Null);
    let (id, group_id) = (text(release, "id"), text(group, "id"));
    if id.is_empty() || group_id.is_empty() {
        return None;
    }
    let release_title = plain(text(release, "title"));
    let credited = credited(release.get("artist-credit").unwrap_or(&Value::Null));
    let artists = join_values(&credited);
    // No form holds what this release says, so none is offered it.
    if !(held(&release_title) && held(&artists)) {
        return None;
    }
    let release_type = release_type_of(group);
    let date = text(release, "date");
    let count = track_count_of(release);
    let key = AlbumRank {
        titled_otherwise: u8::from(
            title.is_some_and(|title| loose(&release_title) != loose(title)),
        ),
        standing: match text(release, "status") {
            "Official" => 0,
            "Promotion" => 1,
            _ => 2,
        },
        kind: kind_of(release_type),
        from_list_count: match (count, track_count) {
            (Some(count), Some(list_count)) => count.abs_diff(list_count),
            (Some(_), None) => 0,
            (None, _) => u32::MAX,
        },
        undated: u8::from(date.is_empty()),
        date: date.to_string(),
        id: id.to_string(),
    };
    Some((
        key,
        AlbumMatch {
            release_id: id.to_string(),
            release_group_id: group_id.to_string(),
            title: release_title,
            artists,
            year: year_of(date),
            release_type,
            track_count: count,
        },
    ))
}

/// The releases a search's answer holds that a form could be offered, in the
/// order their rank puts them: none but the official where there are any, each
/// title, credit and number of tracks once, and no more than `most`. The same
/// album is held again for each format, country and year it came out in.
fn offered(found: Vec<(AlbumRank, AlbumMatch)>, most: usize) -> Vec<AlbumMatch> {
    let mut found = found;
    found.sort_by(|a, b| a.0.cmp(&b.0));
    if found.iter().any(|(key, _)| key.standing == 0) {
        found.retain(|(key, _)| key.standing == 0);
    }
    let mut kept: Vec<AlbumMatch> = Vec::new();
    for (_, r#match) in found {
        if kept.len() == most {
            break;
        }
        let known = kept.iter().any(|other| {
            loose(&other.title) == loose(&r#match.title)
                && other.artists == r#match.artists
                && other.track_count == r#match.track_count
        });
        if !known {
            kept.push(r#match);
        }
    }
    kept
}

fn read_releases(
    search: &Value,
    title: Option<&str>,
    track_count: Option<u32>,
) -> Vec<(AlbumRank, AlbumMatch)> {
    search
        .get("releases")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|release| release_in(release, title, track_count))
        .collect()
}

/// The editions MusicBrainz holds of one release group, as a search by the
/// group's id answers it: the official ones where there are any, an album
/// before an EP before a single, the dated before the undated and the earliest
/// of those first, each title, credit and number of tracks once. None is cut
/// for number, as the group was named.
pub fn group_releases(search: &Value) -> Vec<AlbumMatch> {
    offered(read_releases(search, None, None), usize::MAX)
}

/// The releases in a search's answer that may be the album a list of
/// `track_count` tracks is, the likeliest first: one titled as the list is,
/// however that is written; an official one; an album, then an EP, then a
/// single; the one with nearest to the list's own number of tracks, where the
/// list says one; and the earliest of those. MusicBrainz holds the same album
/// again for each format, country and year it came out in, so a release is
/// listed once for each title, credit and number of tracks. One with no
/// release group is passed over, as nothing more can be asked about it; so is
/// every one but the official where there are any.
pub fn album_matches(search: &Value, title: &str, track_count: Option<u32>) -> Vec<AlbumMatch> {
    offered(read_releases(search, Some(title), track_count), TOP_ALBUMS)
}

/// The tracks of a release as its own answer lists them: those on the discs
/// that play them, one disc after another, each titled as the release
/// titles it and credited as the release credits it, a track that names no
/// artists of its own being the release's. No more are read than the
/// protocol says a release holds, and a track whose title no form holds is
/// left out, as none would know it for its own.
pub fn album_tracks(release: &Value) -> Vec<AlbumTrack> {
    let release_credit = credited(release.get("artist-credit").unwrap_or(&Value::Null));
    let release_artists = cut(&join_values(&release_credit), FIELD_CHARS);
    release
        .get("media")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|medium| !is_video_disc(text(medium, "format")))
        .flat_map(|medium| {
            medium
                .get("tracks")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(|track| {
            let recording = track.get("recording").unwrap_or(&Value::Null);
            // MusicBrainz keeps a recording's video beside it; the tracks are the recordings'.
            if recording.get("video").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            let title = plain(text(track, "title"));
            if title.is_empty() || !held(&title) {
                return None;
            }
            let credit = credited(track.get("artist-credit").unwrap_or(&Value::Null));
            let artists = cut(&join_values(&credit), FIELD_CHARS);
            Some(AlbumTrack {
                title,
                artists: if artists.is_empty() {
                    release_artists.clone()
                } else {
                    artists
                },
                length_sec: track
                    .get("length")
                    .and_then(Value::as_u64)
                    .or_else(|| recording.get("length").and_then(Value::as_u64))
                    .map(|ms| ms / 1000),
            })
        })
        .take(MOST_TRACKS)
        .collect()
}

/// A genre as it goes into a tag. MusicBrainz's are written in lower case
/// ("rock", "hip hop", "r&b"); a tag starts with a capital, and an
/// abbreviation is kept whole.
fn genre_tag(name: &str) -> String {
    let mut out = String::new();
    for (at, word) in name.split(' ').enumerate() {
        if at > 0 {
            out.push(' ');
        }
        if ABBREVIATIONS.contains(&word.to_lowercase().as_str()) {
            out.push_str(&word.to_uppercase());
        } else if at == 0 {
            let mut chars = word.chars();
            out.extend(
                chars
                    .next()
                    .map(|first| first.to_uppercase())
                    .into_iter()
                    .flatten(),
            );
            out.push_str(chars.as_str());
        } else {
            out.push_str(word);
        }
    }
    out
}

/// Whether a text is an id of MusicBrainz. It is put into an address, so it
/// may hold nothing but what one is made of.
fn is_id(text: &str) -> bool {
    text.len() == 36 && text.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
}

/// Whether an address is one of the Cover Art Archive's, the only place a
/// download's cover is fetched from.
pub fn is_cover_address(address: &str) -> bool {
    address.starts_with(COVER_ARCHIVE)
}

/// An address under `archive`, which is the archive's, ending in a slash.
fn cover_address(archive: &str, kind: &str, id: &str, size: &str) -> String {
    format!("{archive}{kind}/{id}/{size}")
}

/// Where the cover of a match is on the Cover Art Archive at `archive`: a
/// small one for a form and the whole one for the file. The release's is
/// named first; a release group's stands in for a release that has no cover
/// of its own.
fn cover_addresses(
    archive: &str,
    release_id: &str,
    release_group_id: Option<&str>,
) -> Vec<(String, String)> {
    let groups = [
        (is_id(release_id), "release", release_id),
        (
            release_group_id.is_some_and(is_id),
            "release-group",
            release_group_id.unwrap_or_default(),
        ),
    ];
    groups
        .into_iter()
        .filter(|(known, _, _)| *known)
        .map(|(_, kind, id)| {
            (
                cover_address(archive, kind, id, PREVIEW),
                cover_address(archive, kind, id, "front"),
            )
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

/// What the search server is asked for a track. The words of the title are
/// looked for one by one, not as a phrase: MusicBrainz holds the same title
/// with and without the spaces around a slash ("Numb / Encore" and
/// "Numb/Encore"), and a phrase finds only one of the two. Only the first
/// artist is named, so that a collaboration is found by whichever of its
/// names comes first.
pub fn search_query(title: &str, artist: Option<&str>) -> Option<String> {
    let words = words(title);
    if words.is_empty() {
        return None;
    }
    let mut query = format!("recording:({})", words.join(" OR "));
    query.push_str(&artist_clause(artist));
    Some(query)
}

/// ` AND artistname:"..."`: the first of the artists named, so that a
/// collaboration is found by whichever of its names comes first. Nothing
/// when none is named.
fn artist_clause(artist: Option<&str>) -> String {
    match artist.map(first_value).filter(|name| !name.is_empty()) {
        Some(name) => format!(
            " AND artistname:\"{}\"",
            name.replace('\\', "\\\\").replace('"', "\\\"")
        ),
        None => String::new(),
    }
}

/// What the search server is asked for a track on its own, once nothing by
/// the artist was found. Any artist's recording with the title's words is
/// answered then, and there are more of those than one answer holds, so a
/// recording as long as the video is asked for when that is known: one of
/// the same length is far likelier to be the same recording.
fn title_query(title: &str, duration_sec: Option<u64>) -> Option<String> {
    let mut query = search_query(title, None)?;
    if let Some(seconds) = duration_sec {
        let from = seconds.saturating_sub(NEAR) * 1000;
        let to = (seconds + NEAR) * 1000;
        query.push_str(&format!(" AND dur:[{from} TO {to}]"));
    }
    Some(query)
}

/// What the search server is asked for an album: the words of its title, each
/// of them, since the same album is titled with and without the colon and
/// the brackets; and, where the album's artist is named, the artist too, as
/// a title many albums share is told apart by whom it is by.
pub fn album_query(title: &str, artist: Option<&str>) -> Option<String> {
    let words = words(title);
    if words.is_empty() {
        return None;
    }
    let mut query = format!("release:({})", words.join(" AND "));
    query.push_str(&artist_clause(artist));
    Some(query)
}

/// What the search server is asked for every edition of one release group.
fn group_query(release_group_id: &str) -> String {
    format!("rgid:{release_group_id}")
}

/// Keeps to one request a second, whichever threads ask.
struct Pace {
    next: Mutex<Instant>,
    gap: Duration,
}

impl Pace {
    fn new(gap: Duration) -> Self {
        Self {
            next: Mutex::new(Instant::now()),
            gap,
        }
    }

    /// The moment the caller may send its request: now, or just after the
    /// one before it.
    fn turn(&self) -> Instant {
        let mut next = self.next.lock().expect("the pace lock");
        let at = Instant::now().max(*next);
        *next = at + self.gap;
        at
    }
}

static PACE: OnceLock<Arc<Pace>> = OnceLock::new();

/// The pace every request the app makes keeps to, whichever thread asks.
fn pace() -> Arc<Pace> {
    Arc::clone(PACE.get_or_init(|| Arc::new(Pace::new(GAP))))
}

/// What one request to MusicBrainz came to.
enum Answer {
    Got(Value),
    /// MusicBrainz is busy, and says when to come back when it says.
    Busy(Option<Duration>),
    Failed(Error),
}

/// Asks until MusicBrainz answers, while it keeps saying that it is busy.
fn asked(sleep: &mut impl FnMut(Duration), mut ask: impl FnMut() -> Answer) -> Result<Value> {
    let started = Instant::now();
    let mut tries = 0;
    loop {
        match ask() {
            Answer::Got(value) => return Ok(value),
            Answer::Failed(error) => return Err(error),
            Answer::Busy(after) => {
                tries += 1;
                let wait = after.unwrap_or(BUSY_WAIT).min(BUSY_WAIT);
                if tries >= BUSY_TRIES || started.elapsed() + wait > BUSY_LIMIT {
                    return Err(Error::unavailable(
                        "MusicBrainz is busy right now. Try again in a moment.",
                    ));
                }
                sleep(wait);
            }
        }
    }
}

/// The app's side of talking to MusicBrainz.
pub struct Lookup {
    client: reqwest::blocking::Client,
    /// Where MusicBrainz is asked, ending in no slash, and where the covers
    /// of its releases are kept, ending in one: the app's addresses, except
    /// in a test, which puts a stand-in in their place.
    api: String,
    archive: String,
    /// Waited with before every request, so that the app keeps to one a
    /// second whichever of its threads asks.
    pace: Arc<Pace>,
}

impl Lookup {
    /// `version` is the app's, which MusicBrainz asks a client to tell.
    pub fn new(version: &str) -> Result<Self> {
        Self::toward(version, API, COVER_ARCHIVE, pace(), TIMEOUT)
    }

    /// [`Lookup::new`], asking the services at `api` and `archive`, keeping
    /// to `pace`, and giving up on an answer that stays out longer than
    /// `timeout`. The addresses end as the app's do: `api` with no slash,
    /// `archive` with one.
    fn toward(
        version: &str,
        api: &str,
        archive: &str,
        pace: Arc<Pace>,
        timeout: Duration,
    ) -> Result<Self> {
        let client = reqwest::blocking::Client::builder()
            .user_agent(format!(
                "Ritsu/{version} ( https://github.com/Dragonshorn-Studios/ritsu )"
            ))
            .timeout(timeout)
            .build()
            .map_err(|error| Error::internal(format!("MusicBrainz could not be asked: {error}")))?;
        Ok(Self {
            client,
            api: api.to_string(),
            archive: archive.to_string(),
            pace,
        })
    }

    /// The recordings MusicBrainz holds that may be this track, the ones
    /// that say most about it first.
    pub fn search(
        &self,
        title: &str,
        artist: Option<&str>,
        duration_sec: Option<u64>,
    ) -> Result<Vec<TrackMatch>> {
        let artist = artist.map(collapse_ws);
        let named = artist.as_deref().filter(|name| !name.is_empty());
        let query = search_query(title, named)
            .ok_or_else(|| Error::invalid_request("Name the song to look up."))?;
        let mut found = self.matches_of(
            &query,
            title,
            named.unwrap_or(""),
            duration_sec,
            SEARCH_LIMIT,
        )?;
        if found.is_empty() && named.is_some() {
            // Nothing by that artist: the title on its own may find it, under
            // another spelling of the name. Any artist's recording is answered
            // then, so one with only some of the title's words is nobody's.
            let query = title_query(title, duration_sec).expect("a title with words has a query");
            found = whole_title_only(
                self.matches_of(&query, title, named.unwrap_or(""), duration_sec, WIDE_LIMIT)?,
                title,
            );
        }
        Ok(found)
    }

    fn matches_of(
        &self,
        query: &str,
        title: &str,
        artist: &str,
        duration_sec: Option<u64>,
        limit: u8,
    ) -> Result<Vec<TrackMatch>> {
        let url = self.search_url("recording", query, limit);
        Ok(matches(&self.get(&url)?, title, artist, duration_sec))
    }

    /// The releases MusicBrainz holds that may be the album a list of
    /// `track_count` tracks is, the likeliest first. The title is asked for
    /// as a form holds it; where the list says no number, the releases are
    /// not ranked by theirs. Where `artist` is named it is asked for with the
    /// title first, as a title many albums share is told apart by whom it is
    /// by; the title alone is asked for only when nothing by that artist was
    /// found, as a soundtrack's artist is not who uploaded its videos.
    pub fn albums(
        &self,
        title: &str,
        track_count: Option<u32>,
        artist: Option<&str>,
    ) -> Result<Vec<AlbumMatch>> {
        let title = cut(title.trim(), FIELD_CHARS);
        let alone = album_query(&title, None)
            .ok_or_else(|| Error::invalid_request("Name the album to look up."))?;
        // Of several artists the first is asked for; one that is none, as a
        // name of separators only is, would ask for the title alone, which is
        // asked for below when nothing is found by the artist.
        let artist = artist.map(collapse_ws);
        let named = artist
            .as_deref()
            .map(first_value)
            .filter(|name| !name.is_empty());
        let mut found = Vec::new();
        if let Some(artist) = named {
            let query = album_query(&title, Some(artist)).expect("a title with words has a query");
            let url = self.search_url("release", &query, ALBUM_LIMIT);
            found = album_matches(&self.get(&url)?, &title, track_count);
        }
        if found.is_empty() {
            let url = self.search_url("release", &alone, ALBUM_LIMIT);
            found = album_matches(&self.get(&url)?, &title, track_count);
        }
        log::info!(
            "MusicBrainz was asked for the album \"{title}\" by {}, a list of {} tracks: {} release{} offered",
            named.unwrap_or("no one named"),
            track_count.map_or(String::from("no number of"), |count| count.to_string()),
            found.len(),
            if found.len() == 1 { "" } else { "s" }
        );
        Ok(found)
    }

    /// The editions MusicBrainz holds of the release group `release_group_id`
    /// names, listed as [`Lookup::albums`] lists releases, none cut for number.
    pub fn release_group(&self, release_group_id: &str) -> Result<Vec<AlbumMatch>> {
        if !is_id(release_group_id) {
            return Err(Error::invalid_request(
                "That is not a release group MusicBrainz knows.",
            ));
        }
        let url = self.search_url("release", &group_query(release_group_id), GROUP_LIMIT);
        let found = group_releases(&self.get(&url)?);
        log::info!(
            "MusicBrainz was asked for the editions of release group {release_group_id}: {} found",
            found.len()
        );
        Ok(found)
    }

    /// A release with its tracks, and what the album says about itself: its
    /// artists, its genres and its cover. A release named without its group,
    /// as the link to its page names it, is asked for the group too: what
    /// the album says of itself is known by the group.
    pub fn album(&self, release_id: &str, release_group_id: Option<&str>) -> Result<AlbumRelease> {
        if !is_id(release_id) || release_group_id.is_some_and(|id| !is_id(id)) {
            return Err(Error::invalid_request(
                "That is not a release MusicBrainz knows.",
            ));
        }
        // What the album says of itself by the group as it was named.
        let named = release_group_id
            .map(|group| self.release(release_id, Some(group)))
            .transpose()?;
        let url = format!(
            "{}/release/{release_id}?inc=recordings+artist-credits{}&fmt=json",
            self.api,
            if named.is_some() {
                ""
            } else {
                "+release-groups"
            }
        );
        let answer = self.get(&Url::parse(&url).expect("an address of MusicBrainz's own"))?;
        let date = text(&answer, "date");
        let title = plain(text(&answer, "title"));
        let tracks = album_tracks(&answer);
        if tracks.is_empty() {
            // Nothing could be filled from it, and a form would only say that no track is on it.
            return Err(Error::not_found(
                "MusicBrainz says nothing of that release's tracks.",
            ));
        }
        let details = match named {
            Some(details) => details,
            None => self.release(release_id, group_of(&answer).as_deref())?,
        };
        Ok(AlbumRelease {
            // No form holds a longer title; the list keeps the album as it was named.
            title: if held(&title) { title } else { String::new() },
            year: year_of(date),
            tracks,
            details,
        })
    }

    /// Where the search server is asked for `limit` of what `query` names
    /// under `resource`.
    fn search_url(&self, resource: &str, query: &str, limit: u8) -> Url {
        let mut url = Url::parse(&self.api).expect("an address of MusicBrainz's own");
        url.path_segments_mut()
            .expect("an address that takes a path")
            .pop_if_empty()
            .push(resource);
        url.query_pairs_mut()
            .append_pair("query", query)
            .append_pair("limit", &limit.to_string())
            .append_pair("fmt", "json");
        url
    }

    /// What the album of a match says about itself: its artists, its genres
    /// and its cover.
    pub fn release(
        &self,
        release_id: &str,
        release_group_id: Option<&str>,
    ) -> Result<ReleaseDetails> {
        if !is_id(release_id) || release_group_id.is_some_and(|id| !is_id(id)) {
            return Err(Error::invalid_request(
                "That is not a release MusicBrainz knows.",
            ));
        }
        let mut details = ReleaseDetails {
            album_artists: String::new(),
            genres: Vec::new(),
            cover: None,
            cover_url: None,
        };
        if let Some(group) = release_group_id {
            // Asked for its artists too: without them the answer has no one to name.
            let url = format!(
                "{}/release-group/{group}?inc=artists+genres&fmt=json",
                self.api
            );
            let answer = self.get(&Url::parse(&url).expect("an address of MusicBrainz's own"))?;
            (details.album_artists, details.genres) = release_details(&answer);
        }
        for (preview, whole) in cover_addresses(&self.archive, release_id, release_group_id) {
            match crate::covers::from_url_within(&preview, COVER_TIMEOUT) {
                Ok(Some(cover)) => {
                    details.cover = Some(data_url("image/jpeg", &cover.jpeg));
                    details.cover_url = Some(whole);
                    break;
                }
                // A cover is the least of it: the video's thumbnail goes into
                // the file instead. Most releases have no cover there, which
                // is nobody's failure; an archive that cannot be asked is.
                Ok(None) => log::debug!("there is no cover at {preview}"),
                Err(error) => log::warn!(
                    "the cover at {preview} could not be fetched: {}",
                    error.message
                ),
            }
        }
        Ok(details)
    }

    /// One request, waiting for its turn and for a busy MusicBrainz.
    fn get(&self, url: &Url) -> Result<Value> {
        asked(&mut |wait| std::thread::sleep(wait), || {
            let turn = self.pace.turn();
            std::thread::sleep(turn.saturating_duration_since(Instant::now()));
            answer_to(self.client.get(url.clone()).send(), url.path())
        })
    }
}

/// What one request to MusicBrainz came to. Whatever came to nothing is
/// written to the log with what caused it; the one who asked is told only
/// what to do about it. `path` says which request it was.
fn answer_to(sent: reqwest::Result<reqwest::blocking::Response>, path: &str) -> Answer {
    let failed = |message: &str, cause: &dyn std::error::Error| {
        log::warn!(
            "the request to MusicBrainz for {path} came to nothing. {message} Cause: {}",
            causes(cause)
        );
        Answer::Failed(Error::unavailable(message))
    };
    match sent {
        Ok(response) if is_busy(response.status()) => Answer::Busy(retry_after(&response)),
        Ok(response) if response.status().is_success() => match response.json::<Value>() {
            Ok(value) => Answer::Got(value),
            Err(error) => failed(why_unread(&error), &error),
        },
        Ok(response) => {
            let status = response.status();
            // What MusicBrainz says of it: a request it refuses, it explains.
            let explained = response.text().unwrap_or_default();
            log::warn!(
                "MusicBrainz answered {status} to the request for {path}: {}",
                excerpt(&explained)
            );
            // An id MusicBrainz knows by nothing is a failure of its own, as
            // the window goes on from it to ask for something else by that id.
            Answer::Failed(if status == reqwest::StatusCode::NOT_FOUND {
                Error::not_found("MusicBrainz no longer knows that release.")
            } else {
                Error::unavailable(format!("MusicBrainz answered HTTP {}.", status.as_u16()))
            })
        }
        Err(error) => failed(
            if error.is_timeout() {
                TOOK_TOO_LONG
            } else {
                UNREACHABLE
            },
            &error,
        ),
    }
}

/// Why an answer that began to come could not be read. The library calls
/// that a failure to decode whether the answer stopped coming or was not
/// JSON once it had, so it is told by what caused the error: only JSON that
/// was read whole and made no sense fails to parse.
fn why_unread(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return TOOK_TOO_LONG;
    }
    let mut cause = std::error::Error::source(error);
    while let Some(this) = cause {
        if this.is::<serde_json::Error>() {
            return UNKNOWN_SHAPE;
        }
        cause = this.source();
    }
    UNREACHABLE
}

/// An error and what caused it, each after the last: a library's own word
/// for what went wrong is usually the last of them. One that says its cause
/// itself is not made to say it twice.
fn causes(error: &dyn std::error::Error) -> String {
    let mut said = error.to_string();
    let mut cause = error.source();
    while let Some(this) = cause {
        let word = this.to_string();
        if !said.contains(&word) {
            said.push_str(": ");
            said.push_str(&word);
        }
        cause = this.source();
    }
    said
}

/// The first words of what was said, on one line, for the log.
fn excerpt(said: &str) -> String {
    let said = collapse_ws(said);
    let end = said
        .char_indices()
        .nth(200)
        .map_or(said.len(), |(at, _)| at);
    said[..end].to_string()
}

fn is_busy(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::SERVICE_UNAVAILABLE
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// How long MusicBrainz asks to be left before it is asked again.
fn retry_after(response: &reqwest::blocking::Response) -> Option<Duration> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|seconds| seconds.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::*;
    use crate::error::ErrorCode;
    use crate::stand_in::{asked_of, query_of, stand_in, Reply, StandIn};

    const RELEASE: &str = "a09e24b5-e50c-4129-bc00-ff56a198dbbf";
    const GROUP: &str = "a580c858-69a5-4afd-9541-48ec1322caa4";

    fn fixture(name: &str) -> Value {
        let path = format!(
            "{}/../../packages/protocol/fixtures/{name}",
            env!("CARGO_MANIFEST_DIR")
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("the fixture is there"))
            .expect("the fixture is JSON")
    }

    /// A recording as the search answers it, on the releases given.
    fn recording(id: &str, title: &str, artists: &[&str], releases: Vec<Value>) -> Value {
        json!({
            "id": id,
            "score": 50,
            "title": title,
            "length": null,
            "video": null,
            "artist-credit": artists
                .iter()
                .map(|name| json!({ "name": name, "joinphrase": " & " }))
                .collect::<Vec<_>>(),
            "releases": releases,
        })
    }

    /// A release as the search answers it, with the track on one disc.
    #[allow(clippy::too_many_arguments)]
    fn release(
        id: &str,
        album: &str,
        status: &str,
        kind: &str,
        date: &str,
        number: &str,
        format: &str,
    ) -> Value {
        json!({
            "id": id,
            "title": album,
            "status": status,
            "date": date,
            "country": "US",
            "track-count": 10,
            "release-group": {
                "id": format!("group of {id}"),
                "title": album,
                "primary-type": kind,
                "secondary-types": [],
            },
            "media": [{
                "format": format,
                "position": 1,
                "track-count": 10,
                "track": [{ "number": number, "title": "the track", "length": 123000 }],
            }],
        })
    }

    fn ids(found: &[TrackMatch]) -> Vec<&str> {
        found
            .iter()
            .map(|found| found.recording_id.as_str())
            .collect()
    }

    fn titles(found: &[TrackMatch]) -> Vec<&str> {
        found.iter().map(|found| found.title.as_str()).collect()
    }

    fn strings(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn the_search_asks_for_the_words_of_a_title_and_the_first_artist() {
        // Word by word: a phrase finds "Numb/Encore" or "Numb / Encore", never both.
        assert_eq!(
            search_query("Numb/Encore", Some("Linkin Park; Jay-Z")).as_deref(),
            Some(r#"recording:(numb OR encore) AND artistname:"Linkin Park""#)
        );
        assert_eq!(
            search_query("紅蓮華", Some(" ")).as_deref(),
            Some("recording:(紅蓮華)")
        );
        assert_eq!(
            search_query("Say \"Hi\"", Some("A \"B\"")).as_deref(),
            Some(r#"recording:(say OR hi) AND artistname:"A \"B\"""#)
        );
        assert_eq!(search_query("---", Some("A")), None);

        // For the title alone, a recording as long as the video is asked for.
        assert_eq!(
            title_query("Numb/Encore", Some(205)).as_deref(),
            Some("recording:(numb OR encore) AND dur:[200000 TO 210000]")
        );
        assert_eq!(
            title_query("Numb/Encore", None).as_deref(),
            Some("recording:(numb OR encore)")
        );
        // However short the video: no length below none.
        assert_eq!(
            title_query("Song", Some(3)).as_deref(),
            Some("recording:(song) AND dur:[0 TO 8000]")
        );
        assert_eq!(title_query("---", Some(3)), None);
    }

    #[test]
    fn the_matches_that_say_most_about_the_track_come_first() {
        let found = matches(
            &fixture("musicbrainz-search.json"),
            "Numb/Encore",
            "Linkin Park; Jay-Z",
            Some(205),
        );

        // The studio recording on its EP, with both artists and the video's
        // length; versions of the song after it; a song with one word of the
        // title last.
        assert_eq!(
            titles(&found),
            [
                "Numb / Encore",
                "Numb/Encore (instrumental)",
                "Numb/Encore (live version)",
                "Numb"
            ]
        );
        let first = &found[0];
        assert_eq!(first.artists, "Jay-Z; Linkin Park");
        assert_eq!(first.disambiguation.as_deref(), Some("explicit"));
        // The EP of 2004, with the track's place on it, rather than a
        // compilation of 2024, a promotional disc or a DVD of its video.
        assert_eq!(
            first.album,
            "MTV Ultimate Mash-Ups Presents: Collision Course"
        );
        assert_eq!(first.release_type, ReleaseType::Ep);
        assert_eq!(
            (first.year, first.track_number, first.track_count),
            (Some(2004), Some(4), Some(7))
        );
        assert_eq!(first.country.as_deref(), Some("US"));
        assert_eq!(first.length_sec, Some(205));
        assert!(is_id(&first.release_id) && is_id(&first.release_group_id));
        assert!(found.len() <= TOP_MATCHES);
    }

    #[test]
    fn a_bootleg_is_offered_only_when_it_is_all_there_is() {
        let search = fixture("musicbrainz-search.json");
        // MusicBrainz gives the bootleg the top score; it is still not
        // offered beside an official release.
        let bootlegs: Vec<Value> = search["recordings"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|recording| recording["releases"][0]["status"] == "Bootleg")
            .cloned()
            .collect();
        assert_eq!(bootlegs.len(), 1);
        assert!(
            !titles(&matches(&search, "Numb/Encore", "Linkin Park", None)).contains(&"Numb Encore")
        );

        let only = json!({ "recordings": bootlegs });
        assert_eq!(
            titles(&matches(&only, "Numb/Encore", "Linkin Park", None)),
            ["Numb Encore"]
        );
    }

    #[test]
    fn the_same_recording_on_a_compilation_comes_after_it_on_its_own_release() {
        let own = recording(
            "own",
            "Song",
            &["Someone"],
            vec![release("e", "Song EP", "Official", "EP", "2001", "1", "CD")],
        );
        // The same song as a compilation gathered it, with more releases and
        // a better score: still not where its tags are taken from.
        let mut hits = release("h", "Now 2001", "Official", "Album", "2001", "14", "CD");
        hits["release-group"]["secondary-types"] = json!(["Compilation"]);
        let mut gathered = recording("gathered", "Song", &["Someone"], vec![hits.clone(), hits]);
        gathered["score"] = json!(100);
        let search = json!({ "recordings": [gathered, own] });
        assert_eq!(
            ids(&matches(&search, "Song", "Someone", None)),
            ["own", "gathered"]
        );
    }

    #[test]
    fn a_search_for_the_title_alone_offers_only_recordings_with_all_of_it() {
        let search = fixture("musicbrainz-search.json");
        // "Numb" has one of "Numb/Encore"'s two words: offered last by a search
        // that named the artist, and not at all by one for the title alone.
        assert_eq!(
            titles(&matches(&search, "Numb/Encore", "", None)).last(),
            Some(&"Numb")
        );
        let whole = whole_title_only(matches(&search, "Numb/Encore", "", None), "Numb/Encore");
        assert!(!titles(&whole).contains(&"Numb"));
        assert_eq!(titles(&whole)[0], "Numb / Encore");
        // A recording with a word of the title in it is not the song.
        assert!(whole_title_only(
            matches(&search, "zzqx jkvwv numb", "", None),
            "zzqx jkvwv numb"
        )
        .is_empty());
        // A title written another way is still the whole of it.
        assert_eq!(
            titles(&whole_title_only(
                matches(&search, "Numb / Encore", "", None),
                "Numb / Encore"
            )),
            [
                "Numb / Encore",
                "Numb/Encore (instrumental)",
                "Numb/Encore (live version)"
            ]
        );
    }

    #[test]
    fn the_same_song_on_the_same_release_is_listed_once() {
        // MusicBrainz holds a clean and an explicit recording of a song
        // apart, on two editions of one album in one year: they fill the
        // tags alike, so the better-ranked one stands for both. An edition
        // years later is a match of its own.
        let on =
            |id: &str, date: &str| vec![release(id, "Album", "Official", "Album", date, "7", "CD")];
        let mut clean = recording("clean", "Song", &["Someone"], on("c", "2000"));
        clean["score"] = json!(60);
        let explicit = recording("explicit", "Song", &["Someone"], on("e", "2000"));
        let reissue = recording("reissue", "Song", &["Someone"], on("r", "2010"));
        let search = json!({ "recordings": [explicit, clean, reissue] });

        assert_eq!(
            ids(&matches(&search, "Song", "Someone", None)),
            ["clean", "reissue"]
        );
    }

    #[test]
    fn the_video_s_length_tells_one_take_from_another() {
        let search = fixture("musicbrainz-search.json");
        // A video of the live take is 183 seconds long; of the instrumental, 205.
        assert_eq!(
            titles(&matches(&search, "Numb/Encore", "Linkin Park", Some(183)))[1],
            "Numb/Encore (live version)"
        );
        assert_eq!(
            titles(&matches(&search, "Numb/Encore", "Linkin Park", Some(205)))[1],
            "Numb/Encore (instrumental)"
        );
    }

    #[test]
    fn the_recording_nearest_the_video_s_length_comes_first() {
        // Four recordings of one song, each on its own release, and no word
        // from the artist to tell them apart.
        let takes = |lengths: [Option<u64>; 4]| {
            let recordings: Vec<Value> = lengths
                .iter()
                .enumerate()
                .map(|(at, length)| {
                    let disc = format!("Disc {at}");
                    let mut take = recording(
                        &format!("take{at}"),
                        "Song",
                        &["Someone"],
                        vec![release(
                            &disc, &disc, "Official", "Album", "2000", "1", "CD",
                        )],
                    );
                    take["length"] = json!(length.map(|seconds| seconds * 1000));
                    take
                })
                .collect();
            json!({ "recordings": recordings })
        };
        // A video of 189 seconds: the recording of 189, then 191; then one of
        // 195, which is another take but says something; then the one whose
        // length is not known, which says nothing.
        let search = takes([Some(191), Some(195), None, Some(189)]);
        assert_eq!(
            ids(&matches(&search, "Song", "Somebody", Some(189))),
            ["take3", "take0", "take1", "take2"]
        );
        // Without the video's length they are all alike, and the answer's order stands.
        assert_eq!(
            ids(&matches(&search, "Song", "Somebody", None)),
            ["take0", "take1", "take2", "take3"]
        );
    }

    #[test]
    fn an_artist_s_other_spelling_is_still_that_artist() {
        // "Jay‐Z", with the dash of a printed page, and "JAY Z" are "Jay-Z".
        let found = matches(
            &fixture("musicbrainz-search.json"),
            "Numb / Encore",
            "Jay Z",
            None,
        );
        assert_eq!(found[0].artists, "Jay-Z; Linkin Park");
    }

    #[test]
    fn a_recording_credited_to_every_artist_named_comes_first() {
        let disc = |id: &str| release(id, "Album", "Official", "Album", "2000", "1", "CD");
        // The same song, credited to A alone and to A and B; looked for as "A; B".
        let both = recording("ab", "Song", &["A", "B"], vec![disc("r1")]);
        let alone = recording("a", "Song", &["A"], vec![disc("r2")]);
        let search = json!({ "recordings": [alone, both] });
        assert_eq!(ids(&matches(&search, "Song", "A; B", None)), ["ab", "a"]);
        // However either is spelled.
        let both = recording("ab", "Song", &["Jay-Z", "Linkin Park"], vec![disc("r1")]);
        let alone = recording("a", "Song", &["JAY Z"], vec![disc("r2")]);
        let search = json!({ "recordings": [alone, both] });
        assert_eq!(
            ids(&matches(&search, "Song", "jay z; Linkinpark", None)),
            ["ab", "a"]
        );
    }

    #[test]
    fn a_take_the_title_says_is_not_held_against_the_match() {
        let disc =
            |id: &str, album: &str| release(id, album, "Official", "Album", "2000", "1", "CD");
        let mut live = recording("live", "Song", &["Someone"], vec![disc("r1", "Live Album")]);
        live["disambiguation"] = json!("live");
        live["score"] = json!(90);
        let plain = recording("plain", "Song", &["Someone"], vec![disc("r2", "Album")]);
        let search = json!({ "recordings": [live.clone(), plain] });

        // A song looked for as it is: a live take of it comes second.
        assert_eq!(
            ids(&matches(&search, "Song", "Someone", None)),
            ["plain", "live"]
        );
        // Looked for as a live take: that is no longer what tells them apart.
        assert_eq!(
            ids(&matches(&search, "Song (live)", "Someone", None))[0],
            "live"
        );
    }

    #[test]
    fn the_release_named_is_the_one_that_says_most_about_the_track() {
        // An album before an EP and a single, a compilation after them all;
        // an official release before a promotional one; of those the earliest.
        // The compilation came out first, and would be named without its rule.
        let mut compilation = release("c", "Hits", "Official", "Album", "1997", "3", "CD");
        compilation["release-group"]["secondary-types"] = json!(["Compilation"]);
        let single = release("s", "Song", "Official", "Single", "1998-05", "1", "CD");
        let later = release("a2", "Album", "Official", "Album", "2007", "7", "CD");
        let promo = release("p", "Album", "Promotion", "Album", "1998", "7", "CD");
        let album = release("a", "Album", "Official", "Album", "1998", "7", "CD");
        let search = json!({ "recordings": [recording(
            "id", "Song", &["Someone"],
            vec![compilation, single, later, promo, album],
        )] });
        let found = matches(&search, "Song", "Someone", None);
        assert_eq!(found[0].album, "Album");
        assert_eq!(found[0].release_type, ReleaseType::Album);
        assert_eq!(
            (found[0].year, found[0].track_number, found[0].track_count),
            (Some(1998), Some(7), Some(10))
        );
        assert_eq!(
            (
                found[0].release_id.as_str(),
                found[0].release_group_id.as_str()
            ),
            ("a", "group of a")
        );

        // A disc that plays the track before a DVD of its video.
        let dvd = release(
            "v",
            "Video",
            "Official",
            "Single",
            "2001",
            "16",
            "DVD-Video",
        );
        let cd = release("d", "Disc", "Official", "EP", "2001", "4", "CD");
        let search =
            json!({ "recordings": [recording("id", "Song", &["Someone"], vec![dvd, cd])] });
        let found = matches(&search, "Song", "Someone", None);
        assert_eq!(
            (found[0].album.as_str(), found[0].track_number),
            ("Disc", Some(4))
        );

        // A release without a date: the recording says when it first came
        // out. A side's letter is no track number.
        let vinyl = release("u", "Vinyl", "Official", "Album", "", "A1", "12\" Vinyl");
        let mut vinyl = recording("id", "Song", &["Someone"], vec![vinyl]);
        vinyl["first-release-date"] = json!("1975-03-01");
        let found = matches(&json!({ "recordings": [vinyl] }), "Song", "Someone", None);
        assert_eq!(
            (found[0].year, found[0].track_number, found[0].length_sec),
            (Some(1975), None, None)
        );
    }

    #[test]
    fn a_video_and_a_recording_nowhere_are_left_out() {
        let video = json!({
            "id": "v", "title": "Song", "video": true, "score": 100,
            "artist-credit": [{"name": "Someone"}],
            "releases": [release("x", "Album", "Official", "Album", "2000", "1", "CD")],
        });
        let nowhere = recording("n", "Song", &["Someone"], vec![]);
        let mut ungrouped = release("x", "Album", "Official", "Album", "2000", "1", "CD");
        ungrouped["release-group"] = Value::Null;
        let loose_end = recording("u", "Song", &["Someone"], vec![ungrouped]);
        let kept = recording(
            "k",
            "Song",
            &["Someone"],
            vec![release(
                "a", "Album", "Official", "Album", "2000", "1", "CD",
            )],
        );
        // The same recording again, on a later edition of its album: listed
        // once, under the entry that ranks first, not the one named first.
        let mut later = kept.clone();
        later["score"] = json!(40);
        later["releases"] = json!([release(
            "b", "Album", "Official", "Album", "2001", "1", "CD"
        )]);
        // A recording without an id: a form could not tell it apart.
        let nameless = recording(
            "",
            "Another",
            &["Someone"],
            vec![release(
                "z",
                "Other album",
                "Official",
                "Album",
                "2000",
                "1",
                "CD",
            )],
        );
        let search = json!({ "recordings": [video, nowhere, loose_end, nameless, later, kept.clone(), kept] });

        let found = matches(&search, "Song", "Someone", None);
        assert_eq!(ids(&found), ["k"]);
        assert_eq!(found[0].year, Some(2000));
        assert!(matches(&json!({}), "Song", "Someone", None).is_empty());
        assert!(matches(&json!({ "recordings": [] }), "Song", "Someone", None).is_empty());
    }

    #[test]
    fn names_are_written_as_tags_write_them() {
        // The dash and the quotes of a printed page, and a space that is not one.
        assert_eq!(
            plain("Jay\u{2010}Z \u{201C}Live\u{201D}\u{00A0} 2004"),
            "Jay-Z \"Live\" 2004"
        );
        // Two names where something is written between them; one name that
        // is written in two parts where nothing is.
        let credit = json!([
            { "name": "Jay\u{2010}Z", "joinphrase": " / " },
            { "name": "Linkin", "joinphrase": "" },
            { "name": " Park", "joinphrase": "" },
        ]);
        assert_eq!(credited(&credit), ["Jay-Z", "Linkin Park"]);
        assert!(credited(&Value::Null).is_empty());
    }

    #[test]
    fn a_version_word_counts_as_a_word() {
        // "live" is said by "Live at Milton Keynes" and not by "delivered".
        assert!(says("Road to Revolution: Live at Milton Keynes", "live"));
        assert!(says("ACOUSTIC", "acoustic"));
        assert!(!says("Delivered", "live"));
        assert!(!says("Remixed", "remix"));
        assert!(!says("Editors", "edit"));
        assert!(!says("Alive", "live"));
        // Nothing cannot be said.
        assert!(!says("anything", ""));
    }

    #[test]
    fn the_details_name_the_album_s_artists_and_the_genres_most_agreed_on() {
        let group = fixture("musicbrainz-release-group.json");
        assert_eq!(
            release_details(&group),
            (
                "Linkin Park".to_string(),
                strings(&[
                    "Alternative metal",
                    "Alternative rock",
                    "Electronic",
                    "Industrial hip hop",
                    "Industrial rock",
                    "Jungle",
                    "Metal",
                    "Nu metal",
                    "Pop rock",
                    "Rap metal",
                    "Rap rock",
                    "Rock",
                    "Turntablism",
                ])
            )
        );

        let voted = json!({
            "artist-credit": [{ "name": "A", "joinphrase": " & " }, { "name": "B" }],
            "genres": [
                { "count": 5, "name": "rock" },
                { "count": 9, "name": "pop" },
                { "count": 1, "name": "r&b" },
                { "count": 1, "name": "uk garage" },
                { "count": 1, "name": "" },
                { "name": "drum and bass" },
                { "count": 0, "name": "hip\u{00A0}hop" },
                { "count": 0, "name": "Pop" },
            ],
        });
        assert_eq!(
            release_details(&voted),
            (
                "A; B".to_string(),
                strings(&[
                    "Pop",
                    "Rock",
                    "R&B",
                    "UK garage",
                    "Drum and bass",
                    "Hip hop"
                ])
            )
        );
        assert_eq!(release_details(&json!({})), (String::new(), Vec::new()));
    }

    #[test]
    fn the_cover_comes_from_the_release_first_and_its_group_second() {
        let addresses = cover_addresses(COVER_ARCHIVE, RELEASE, Some(GROUP));
        assert_eq!(
            addresses,
            vec![
                (
                    format!("https://coverartarchive.org/release/{RELEASE}/front-500"),
                    format!("https://coverartarchive.org/release/{RELEASE}/front"),
                ),
                (
                    format!("https://coverartarchive.org/release-group/{GROUP}/front-500"),
                    format!("https://coverartarchive.org/release-group/{GROUP}/front"),
                ),
            ]
        );
        assert_eq!(cover_addresses(COVER_ARCHIVE, RELEASE, None).len(), 1);
        // An id is put into an address, so it may be nothing but one: one that
        // is not names no cover, and the other still does.
        assert!(is_id(RELEASE) && !is_id("not an id"));
        assert!(cover_addresses(COVER_ARCHIVE, "../..", None).is_empty());
        let addresses = cover_addresses(COVER_ARCHIVE, "../..", Some(GROUP));
        assert_eq!(addresses.len(), 1);
        assert!(addresses[0].0.contains("/release-group/"));
    }

    #[test]
    fn a_recording_no_form_could_hold_is_not_offered() {
        // A credit of more artists than the artist field holds characters, a
        // title past its field's end and an album named past its own.
        let on = || {
            vec![release(
                "a", "Album", "Official", "Album", "2000", "1", "CD",
            )]
        };
        let names: Vec<String> = (0..30)
            .map(|_| "A very long artist name".to_string())
            .collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let posse = recording("posse", "Song", &names, on());
        let long_title = recording("title", &"A".repeat(FIELD_CHARS + 1), &["Someone"], on());
        let named_long = release(
            "b",
            &"B".repeat(FIELD_CHARS + 1),
            "Official",
            "Album",
            "2000",
            "1",
            "CD",
        );
        let long_album = recording("album", "Song", &["Someone"], vec![named_long]);
        let mut said_long = recording("said", "Song", &["Someone"], on());
        said_long["disambiguation"] = json!("d".repeat(FIELD_CHARS + 100));
        let search = json!({ "recordings": [posse, long_title, long_album, said_long] });

        let found = matches(&search, "Song", "Someone", None);
        assert_eq!(ids(&found), ["said"]);
        // What the field holds of a long disambiguation.
        assert_eq!(
            found[0]
                .disambiguation
                .as_deref()
                .map(|said| said.chars().count()),
            Some(FIELD_CHARS)
        );
    }

    #[test]
    fn an_album_whose_artists_no_form_could_hold_names_none() {
        let names: Vec<Value> = (0..30)
            .map(|_| json!({ "name": "A very long artist name", "joinphrase": "; " }))
            .collect();
        let mut genres: Vec<Value> = (0..MOST_GENRES + 10)
            .map(|at| json!({ "count": 1, "name": format!("genre {at}") }))
            .collect();
        // A genre named past its field's end, and the most agreed on.
        genres.push(json!({ "count": 9, "name": "x".repeat(GENRE_CHARS + 1) }));

        let (artists, genres) =
            release_details(&json!({ "artist-credit": names, "genres": genres }));
        // The track's own artists stand in, as they do for an album that names none.
        assert_eq!(artists, "");
        // The most a form holds, from the most agreed on, and of each genre
        // what its field holds.
        assert_eq!(genres.len(), MOST_GENRES);
        assert_eq!(genres[0].chars().count(), GENRE_CHARS);
        assert_eq!(genres[1], "Genre 0");
        assert!(!genres.contains(&"Genre 59".to_string()));
    }

    #[test]
    fn a_cover_is_fetched_from_the_cover_archive_alone() {
        assert!(is_cover_address(
            "https://coverartarchive.org/release/x/front"
        ));
        assert!(!is_cover_address(
            "https://coverartarchive.org.evil.example/x"
        ));
        assert!(!is_cover_address(
            "https://coverartarchive.org@evil.example/x"
        ));
        assert!(!is_cover_address(
            "http://coverartarchive.org/release/x/front"
        ));
        assert!(!is_cover_address(
            "https://i.ytimg.com/vi/x/maxresdefault.jpg"
        ));
    }

    #[test]
    fn one_request_a_second_whichever_thread_asks() {
        assert!(GAP >= Duration::from_secs(1));

        let gap = Duration::from_millis(30);
        let pace = Arc::new(Pace::new(gap));
        let turns = Arc::new(Mutex::new(Vec::new()));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let (pace, turns) = (Arc::clone(&pace), Arc::clone(&turns));
                std::thread::spawn(move || {
                    for _ in 0..3 {
                        turns.lock().unwrap().push(pace.turn());
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let mut turns = turns.lock().unwrap().clone();
        turns.sort();
        assert_eq!(turns.len(), 6);
        assert!(turns.windows(2).all(|pair| pair[1] - pair[0] >= gap));
        assert!(turns[0] <= Instant::now());

        // Once its moment has gone by, the next request still waits its turn.
        std::thread::sleep(turns[5].saturating_duration_since(Instant::now()));
        assert!(pace.turn() <= Instant::now() + gap);
    }

    #[test]
    fn a_busy_musicbrainz_is_asked_again_until_it_answers() {
        let mut waits = Vec::new();
        let mut asks = 0;
        let answer = asked(&mut |wait| waits.push(wait), || {
            asks += 1;
            if asks < 3 {
                Answer::Busy(Some(Duration::from_millis(1)))
            } else {
                Answer::Got(json!({ "answer": true }))
            }
        })
        .unwrap();
        assert_eq!(answer, json!({ "answer": true }));
        assert_eq!(asks, 3);
        // As long as it asks to be left.
        assert_eq!(waits, vec![Duration::from_millis(1); 2]);
    }

    #[test]
    fn a_musicbrainz_that_stays_busy_or_fails_is_given_up_plainly() {
        let mut waits = Vec::new();
        let mut asks = 0;
        let error = asked(&mut |wait| waits.push(wait), || {
            asks += 1;
            Answer::Busy(None)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unavailable);
        assert_eq!(
            error.message,
            "MusicBrainz is busy right now. Try again in a moment."
        );
        assert_eq!(asks, BUSY_TRIES);
        // Two seconds at a time, and never as long as it asks to be left.
        assert_eq!(waits, vec![BUSY_WAIT; BUSY_TRIES - 1]);
        let mut waits = Vec::new();
        asked(&mut |wait| waits.push(wait), || {
            Answer::Busy(Some(Duration::from_secs(30)))
        })
        .unwrap_err();
        assert!(waits.iter().all(|wait| *wait == BUSY_WAIT));

        // A failure is passed on as it is, without another try.
        let error = asked(&mut |_| panic!("nothing to wait for"), || {
            Answer::Failed(Error::unavailable(
                "MusicBrainz did not answer in time. Try again.",
            ))
        })
        .unwrap_err();
        assert_eq!(
            error.message,
            "MusicBrainz did not answer in time. Try again."
        );
    }

    #[test]
    fn a_match_is_sent_as_the_forms_expect() {
        let found = matches(
            &fixture("musicbrainz-search.json"),
            "Numb/Encore",
            "Linkin Park",
            Some(205),
        );
        let sent = serde_json::to_value(&found[0]).unwrap();
        assert_eq!(sent["releaseType"], "ep");
        assert_eq!(sent["trackNumber"], 4);
        assert_eq!(sent["releaseGroupId"], found[0].release_group_id);
        assert!(sent.get("recording_id").is_none());

        let details = ReleaseDetails {
            album_artists: "A; B".into(),
            genres: vec!["Pop".into()],
            cover: Some("data:image/jpeg;base64,/9j/".into()),
            cover_url: Some("https://coverartarchive.org/release/x/front".into()),
        };
        let sent = serde_json::to_value(&details).unwrap();
        assert_eq!(
            sent["coverUrl"],
            "https://coverartarchive.org/release/x/front"
        );
        assert_eq!(
            serde_json::from_value::<ReleaseDetails>(sent).unwrap(),
            details
        );
    }

    #[test]
    fn a_lookup_needs_a_title_with_a_word_in_it_and_an_id_that_is_one() {
        // Refused before anything is asked of MusicBrainz.
        let lookup = Lookup::new("0.1.10").unwrap();
        let refused = lookup.search("---", Some("A"), None).unwrap_err();
        assert_eq!(refused.code, ErrorCode::InvalidRequest);
        assert_eq!(
            lookup.release("../..", None).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            lookup.release(RELEASE, Some("not an id")).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
    }

    /// A lookup asking stand-ins in place of MusicBrainz and the Cover Art
    /// Archive: they keep no pace, and it gives up on them quickly.
    fn lookup_toward(musicbrainz: &StandIn, archive: &StandIn) -> Lookup {
        Lookup::toward(
            "test",
            &format!("{}/ws/2", musicbrainz.at),
            &format!("{}/", archive.at),
            Arc::new(Pace::new(Duration::ZERO)),
            Duration::from_secs(2),
        )
        .unwrap()
    }

    /// A stand-in that is never asked anything.
    fn nowhere() -> StandIn {
        stand_in(Vec::new())
    }

    /// One request of a lookup's own, to whatever answers at `musicbrainz`.
    fn ask(lookup: &Lookup, musicbrainz: &StandIn) -> Result<Value> {
        lookup.get(&Url::parse(&format!("{}/ws/2/release/{RELEASE}", musicbrainz.at)).unwrap())
    }

    /// A cover as the archive holds it.
    fn jpeg() -> Vec<u8> {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new(&mut bytes)
            .encode_image(&image::RgbImage::from_pixel(
                500,
                500,
                image::Rgb([90, 30, 40]),
            ))
            .expect("a JPEG is writable");
        bytes.into_inner()
    }

    fn group_answer() -> Vec<u8> {
        fixture("musicbrainz-release-group.json")
            .to_string()
            .into_bytes()
    }

    #[test]
    fn a_search_is_sent_as_its_query_says_and_its_answer_read() {
        let musicbrainz = stand_in(vec![Reply::ok(
            fixture("musicbrainz-search.json").to_string(),
        )]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .search("Numb/Encore", Some("Linkin Park; Jay-Z"), Some(205))
            .unwrap();
        // A search that names the artist is the one request it takes.
        let asked = musicbrainz.asked();
        assert_eq!(asked.len(), 1);
        let sent = asked_of(&asked[0]);
        assert_eq!(sent.path(), "/ws/2/recording");
        assert_eq!(
            query_of(&sent),
            strings_of(&[
                (
                    "query",
                    r#"recording:(numb OR encore) AND artistname:"Linkin Park""#
                ),
                ("limit", "40"),
                ("fmt", "json"),
            ])
        );
        assert_eq!(titles(&found)[0], "Numb / Encore");
        assert_eq!(found[0].artists, "Jay-Z; Linkin Park");
    }

    #[test]
    fn nothing_by_the_artist_has_the_title_looked_for_on_its_own() {
        let musicbrainz = stand_in(vec![
            Reply::ok(r#"{"count": 0, "recordings": []}"#),
            Reply::ok(fixture("musicbrainz-search.json").to_string()),
        ]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .search("Numb/Encore", Some("Nobody in particular"), Some(205))
            .unwrap();
        let asked = musicbrainz.asked();
        assert_eq!(asked.len(), 2);
        // For the title alone, as long as the video, and more widely.
        let again = asked_of(&asked[1]);
        assert_eq!(again.path(), "/ws/2/recording");
        assert_eq!(
            query_of(&again),
            strings_of(&[
                (
                    "query",
                    "recording:(numb OR encore) AND dur:[200000 TO 210000]"
                ),
                ("limit", "100"),
                ("fmt", "json"),
            ])
        );
        // Any artist's "Numb" is nobody's "Numb/Encore".
        assert!(!titles(&found).contains(&"Numb"));
        assert_eq!(titles(&found)[0], "Numb / Encore");
    }

    #[test]
    fn a_release_is_asked_of_musicbrainz_and_its_cover_of_the_archive() {
        let musicbrainz = stand_in(vec![Reply::ok(group_answer())]);
        let archive = stand_in(vec![Reply::ok(jpeg())]);
        let details = lookup_toward(&musicbrainz, &archive)
            .release(RELEASE, Some(GROUP))
            .unwrap();
        assert_eq!(
            musicbrainz.asked(),
            [format!(
                "GET /ws/2/release-group/{GROUP}?inc=artists+genres&fmt=json HTTP/1.1"
            )]
        );
        assert_eq!(
            archive.asked(),
            [format!("GET /release/{RELEASE}/front-500 HTTP/1.1")]
        );
        assert_eq!(details.album_artists, "Linkin Park");
        assert_eq!(details.genres[0], "Alternative metal");
        let whole = format!("{}/release/{RELEASE}/front", archive.at);
        assert_eq!(details.cover_url.as_deref(), Some(whole.as_str()));
        assert!(
            details
                .cover
                .as_deref()
                .unwrap()
                .starts_with("data:image/jpeg;base64,/9j/"),
            "the small copy of the cover goes to the form"
        );
    }

    #[test]
    fn a_release_without_a_cover_of_its_own_takes_its_group_s() {
        let musicbrainz = stand_in(vec![Reply::ok(group_answer())]);
        let archive = stand_in(vec![Reply::status(404), Reply::ok(jpeg())]);
        let details = lookup_toward(&musicbrainz, &archive)
            .release(RELEASE, Some(GROUP))
            .unwrap();
        assert_eq!(
            archive.asked(),
            [
                format!("GET /release/{RELEASE}/front-500 HTTP/1.1"),
                format!("GET /release-group/{GROUP}/front-500 HTTP/1.1"),
            ]
        );
        let whole = format!("{}/release-group/{GROUP}/front", archive.at);
        assert_eq!(details.cover_url.as_deref(), Some(whole.as_str()));
        assert!(details.cover.is_some());
        assert_eq!(musicbrainz.asked().len(), 1);

        // With no cover anywhere, the album is still known and no cover is shown.
        let musicbrainz = stand_in(vec![Reply::ok(group_answer())]);
        let archive = stand_in(vec![Reply::status(404), Reply::status(404)]);
        let details = lookup_toward(&musicbrainz, &archive)
            .release(RELEASE, Some(GROUP))
            .unwrap();
        assert_eq!((details.cover, details.cover_url), (None, None));
        assert_eq!(details.album_artists, "Linkin Park");
        assert_eq!(archive.asked().len(), 2);

        // Without a group there is one place to look, and nothing else asked.
        let archive = stand_in(vec![Reply::status(404)]);
        let details = lookup_toward(&nowhere(), &archive)
            .release(RELEASE, None)
            .unwrap();
        assert_eq!(
            archive.asked(),
            [format!("GET /release/{RELEASE}/front-500 HTTP/1.1")]
        );
        assert_eq!(
            (details.album_artists, details.cover),
            (String::new(), None)
        );
    }

    #[test]
    fn a_busy_musicbrainz_is_asked_again_until_it_answers_or_is_given_up() {
        let musicbrainz = stand_in(vec![
            Reply::status(503).header("Retry-After: 0"),
            Reply::status(429).header("Retry-After: 0"),
            Reply::ok(r#"{"answer": true}"#),
        ]);
        let answer = ask(&lookup_toward(&musicbrainz, &nowhere()), &musicbrainz).unwrap();
        assert_eq!(answer, json!({"answer": true}));
        assert_eq!(musicbrainz.asked().len(), 3);

        // Until it has said so twelve times, and not once more.
        let musicbrainz = stand_in(vec![
            Reply::status(503).header("Retry-After: 0");
            BUSY_TRIES
        ]);
        let error = ask(&lookup_toward(&musicbrainz, &nowhere()), &musicbrainz).unwrap_err();
        assert_eq!(
            error.message,
            "MusicBrainz is busy right now. Try again in a moment."
        );
        assert_eq!(musicbrainz.asked().len(), BUSY_TRIES);
    }

    #[test]
    fn a_request_that_came_to_nothing_is_blamed_on_what_kept_it() {
        let musicbrainz = stand_in(vec![
            Reply::status(404),
            Reply::status(500),
            Reply::status(400).header("Content-Type: application/json"),
            // A page where JSON should be.
            Reply::ok("<html>Maintenance</html>"),
            // An answer that stops before it is complete.
            Reply::ok(r#"{"count": 1, "recordings": [{"id": "a09e24b5""#).cut_short(400),
        ]);
        let lookup = lookup_toward(&musicbrainz, &nowhere());
        let blame = || ask(&lookup, &musicbrainz).unwrap_err().message;
        assert_eq!(blame(), "MusicBrainz no longer knows that release.");
        assert_eq!(blame(), "MusicBrainz answered HTTP 500.");
        assert_eq!(blame(), "MusicBrainz answered HTTP 400.");
        // Only an answer that came whole and made no sense is a shape Ritsu
        // does not know; one that stopped is MusicBrainz not reached.
        assert_eq!(blame(), UNKNOWN_SHAPE);
        assert_eq!(blame(), UNREACHABLE);
        assert_eq!(musicbrainz.asked().len(), 5);

        // An id MusicBrainz knows by nothing is told apart from a server that
        // failed: the window goes on from the one, and not from the other.
        let codes = stand_in(vec![Reply::status(404), Reply::status(500)]);
        let lookup = lookup_toward(&codes, &nowhere());
        let code = || ask(&lookup, &codes).unwrap_err().code;
        assert_eq!(code(), ErrorCode::NotFound);
        assert_eq!(code(), ErrorCode::Unavailable);

        // One that never starts coming.
        let musicbrainz = stand_in(vec![Reply::ok("{}").held_for(Duration::from_secs(30))]);
        assert_eq!(
            ask(&lookup_toward(&musicbrainz, &nowhere()), &musicbrainz)
                .unwrap_err()
                .message,
            TOOK_TOO_LONG
        );
        // And one whose head comes and whose body never does, which the
        // library calls a failure to decode too.
        let musicbrainz = stand_in(vec![Reply::ok("{}").body_held_for(Duration::from_secs(30))]);
        assert_eq!(
            ask(&lookup_toward(&musicbrainz, &nowhere()), &musicbrainz)
                .unwrap_err()
                .message,
            TOOK_TOO_LONG
        );

        // One that cannot be sent for any other reason: MusicBrainz not
        // reached. A port nobody listens on would say it better, but systems
        // differ in whether a connection to one is refused at once or left
        // until it times out.
        let unsent = Url::parse("ftp://127.0.0.1/ws/2/release").unwrap();
        assert_eq!(lookup.get(&unsent).unwrap_err().message, UNREACHABLE);
    }

    #[test]
    fn an_error_is_followed_by_what_caused_it_once() {
        #[derive(Debug)]
        struct Outside(Inside);
        #[derive(Debug)]
        struct Inside;
        impl std::fmt::Display for Outside {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("could not be asked")
            }
        }
        impl std::error::Error for Outside {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        impl std::fmt::Display for Inside {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("the door was closed")
            }
        }
        impl std::error::Error for Inside {}
        assert_eq!(
            causes(&Outside(Inside)),
            "could not be asked: the door was closed"
        );

        // An error that says its cause itself does not say it twice.
        let wrapped = std::io::Error::other(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "connection reset",
        ));
        assert_eq!(causes(&wrapped), "connection reset");
    }

    #[test]
    fn what_musicbrainz_says_of_a_refused_request_is_kept_to_its_first_words_on_one_line() {
        let kept = excerpt(&"Not\na valid UUID. ".repeat(100));
        assert!(kept.starts_with("Not a valid UUID. Not a valid UUID."));
        assert!(!kept.contains('\n'));
        assert_eq!(kept.chars().count(), 200);
        assert_eq!(excerpt("  short  "), "short");
        assert_eq!(excerpt(""), "");
    }

    #[test]
    fn a_lookup_keeps_to_the_pace_whatever_it_is() {
        let musicbrainz = stand_in(vec![Reply::ok("{}"); 3]);
        let lookup = Lookup::toward(
            "test",
            &format!("{}/ws/2", musicbrainz.at),
            "",
            Arc::new(Pace::new(Duration::from_millis(150))),
            Duration::from_secs(2),
        )
        .unwrap();
        let started = Instant::now();
        for _ in 0..3 {
            ask(&lookup, &musicbrainz).unwrap();
        }
        // The first request goes at once; each one after waits for the gap.
        assert!(started.elapsed() >= Duration::from_millis(300));
        assert_eq!(musicbrainz.asked().len(), 3);
    }

    /// Pairs of `&str` as a query comes out of an address.
    fn strings_of(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    // A track of a release as its own answer lists it.
    fn on_disc(title: &str, length_ms: u64, artists: Option<&[&str]>, video: bool) -> Value {
        let mut track = json!({
            "number": "1",
            "title": title,
            "length": length_ms,
            "recording": { "id": format!("recording of {title}"), "title": title, "length": length_ms, "video": video },
        });
        if let Some(artists) = artists {
            track["artist-credit"] = json!(artists
                .iter()
                .map(|name| json!({ "name": name, "joinphrase": "; " }))
                .collect::<Vec<_>>());
        }
        track
    }

    /// A release as a search for an album answers it.
    fn release_found(
        id: &str,
        title: &str,
        status: &str,
        kind: &str,
        date: &str,
        count: u64,
        artists: &[&str],
    ) -> Value {
        json!({
            "id": id,
            "title": title,
            "status": status,
            "date": date,
            "country": "XW",
            "track-count": count,
            "artist-credit": artists
                .iter()
                .map(|name| json!({ "name": name, "joinphrase": "; " }))
                .collect::<Vec<_>>(),
            "release-group": { "id": format!("group of {id}"), "title": title, "primary-type": kind },
            "media": [],
        })
    }

    fn ids_of(found: &[AlbumMatch]) -> Vec<&str> {
        found
            .iter()
            .map(|found| found.release_id.as_str())
            .collect()
    }

    #[test]
    fn an_album_is_asked_for_by_the_words_of_its_title_and_its_answer_read() {
        // What MusicBrainz answered on 2026-12-26 for the soundtrack of Clair
        // Obscur: Expedition 33, cut to what the reading goes by.
        let digital = "e07a1cd6-c286-4f81-a770-5cbcdb57f370";
        let discs = "280a40fe-dd69-4b09-ad01-1290e0eeb8f8";
        let answer = json!({ "count": 3, "releases": [
        release_found(discs, "Clair Obscur: Expedition 33 (Original Soundtrack)", "Official", "Album", "2026-02", 179, &["Lorien Testard", "Alice Duport-Percier"]),
        release_found(digital, "Clair Obscur: Expedition 33: Original Soundtrack", "Official", "Album", "2025-04-24", 154, &["Lorien Testard"]),
        release_found("1e98cd14-cbe8-4b78-bc9c-d829d8820a72", "Clair Obscur: Expedition 33: Original Soundtrack", "Withdrawn", "Album", "2025-04-24", 154, &["Lorien Testard"]),
    ]})
    .to_string();
        let musicbrainz = stand_in(vec![Reply::ok(answer)]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .albums(
                "Clair Obscur: Expedition 33 (Original Soundtrack)",
                Some(174),
                None,
            )
            .unwrap();
        // The words of the title, each of them, whatever punctuation they were written with.
        assert_eq!(
        musicbrainz.asked(),
        ["GET /ws/2/release?query=release%3A%28clair+AND+obscur+AND+expedition+AND+33+AND+original+AND+soundtrack%29&limit=25&fmt=json HTTP/1.1"]
    );
        // Nearest to the list's 174 tracks comes first; the withdrawn one is not listed where there are official ones.
        assert_eq!(ids_of(&found), [discs, digital]);
        assert_eq!(
            (
                found[0].title.as_str(),
                found[0].artists.as_str(),
                found[0].year,
                found[0].track_count
            ),
            (
                "Clair Obscur: Expedition 33 (Original Soundtrack)",
                "Lorien Testard; Alice Duport-Percier",
                Some(2026),
                Some(179)
            )
        );
        assert_eq!(found[1].release_group_id, format!("group of {digital}"));
        assert_eq!(found[1].release_type, ReleaseType::Album);

        // A name longer than a form holds is asked for as the form holds it,
        // with no blank at either end.
        let musicbrainz = stand_in(vec![Reply::ok(
            json!({ "count": 0, "releases": [] }).to_string(),
        )]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .albums(&format!(" {} ", "x".repeat(FIELD_CHARS + 5)), Some(1), None)
            .unwrap();
        assert!(found.is_empty());
        let asked = musicbrainz.asked();
        assert_eq!(
            asked,
            [format!(
                "GET /ws/2/release?query=release%3A%28{}%29&limit=25&fmt=json HTTP/1.1",
                "x".repeat(FIELD_CHARS)
            )]
        );
    }

    #[test]
    fn an_album_is_asked_for_by_its_title_and_artist_and_by_the_title_alone_when_nothing_by_that_artist_is_found(
    ) {
        // What MusicBrainz answered on 2027-01-01 for "Mirror Mirror" by
        // Hakos Baelz: a title 2,872 releases share, two of them hers.
        let digital = "b0fe63b8-32ba-444a-a6d3-e75470a0cc49";
        let disc = "e58ae543-72e2-4a50-8cbf-6304f7d08594";
        let by_artist = json!({ "count": 2, "releases": [
            release_found(disc, "Mirror Mirror", "Official", "Album", "", 10, &["Hakos Baelz"]),
            release_found(digital, "Mirror Mirror", "Official", "Album", "2026-11-02", 8, &["Hakos Baelz"]),
        ]})
        .to_string();
        let musicbrainz = stand_in(vec![Reply::ok(by_artist)]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .albums("Mirror Mirror", Some(8), Some(" Hakos  Baelz "))
            .unwrap();
        // The artist is named with the title, once, and nothing else is asked for.
        assert_eq!(
            musicbrainz.asked(),
            ["GET /ws/2/release?query=release%3A%28mirror+AND+mirror%29+AND+artistname%3A%22Hakos+Baelz%22&limit=25&fmt=json HTTP/1.1"]
        );
        // A list of 8 tracks: the digital release comes first.
        assert_eq!(ids_of(&found), [digital, disc]);

        // Nothing by that artist: the title alone is asked for, as it was before.
        let alone = json!({ "count": 2872, "releases": [
            release_found("tencc", "Mirror Mirror", "Official", "Album", "1995", 15, &["10cc"]),
        ]})
        .to_string();
        let musicbrainz = stand_in(vec![
            Reply::ok(json!({ "count": 0, "releases": [] }).to_string()),
            Reply::ok(alone),
        ]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .albums("Mirror Mirror", Some(15), Some("Sandfall Interactive"))
            .unwrap();
        assert_eq!(
            musicbrainz.asked(),
            [
                "GET /ws/2/release?query=release%3A%28mirror+AND+mirror%29+AND+artistname%3A%22Sandfall+Interactive%22&limit=25&fmt=json HTTP/1.1",
                "GET /ws/2/release?query=release%3A%28mirror+AND+mirror%29&limit=25&fmt=json HTTP/1.1",
            ]
        );
        assert_eq!(ids_of(&found), ["tencc"]);

        // With no artist named, the title alone, once.
        let musicbrainz = stand_in(vec![Reply::ok(
            json!({ "count": 0, "releases": [] }).to_string(),
        )]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .albums("Mirror Mirror", Some(8), Some("  "))
            .unwrap();
        assert!(found.is_empty());
        assert_eq!(
            musicbrainz.asked(),
            ["GET /ws/2/release?query=release%3A%28mirror+AND+mirror%29&limit=25&fmt=json HTTP/1.1"]
        );

        // An artist that is nothing but separators names no one: the title
        // alone is asked for, once, and not a second time for being empty.
        let musicbrainz = stand_in(vec![Reply::ok(
            json!({ "count": 0, "releases": [] }).to_string(),
        )]);
        lookup_toward(&musicbrainz, &nowhere())
            .albums("Mirror Mirror", Some(8), Some(" ; "))
            .unwrap();
        assert_eq!(
            musicbrainz.asked(),
            ["GET /ws/2/release?query=release%3A%28mirror+AND+mirror%29&limit=25&fmt=json HTTP/1.1"]
        );

        // Of several artists named, the first is asked for; a quote or a
        // backslash in a name is escaped; a name that is none names no one.
        assert_eq!(
            album_query("Mirror Mirror", Some("Lone Alpha; kyOresu")).unwrap(),
            "release:(mirror AND mirror) AND artistname:\"Lone Alpha\""
        );
        assert_eq!(
            album_query("Mirror Mirror", Some(r#"She "sings"\"#)).unwrap(),
            r#"release:(mirror AND mirror) AND artistname:"She \"sings\"\\""#
        );
        assert_eq!(
            album_query("Mirror Mirror", Some(" ; ")).unwrap(),
            "release:(mirror AND mirror)"
        );
        assert_eq!(album_query(" … ", Some("Someone")), None);
    }

    #[test]
    fn every_edition_of_a_release_group_is_listed_as_the_album_a_list_may_be() {
        let digital = release_found(
            "digital",
            "Mirror Mirror",
            "Official",
            "Album",
            "2026-11-02",
            8,
            &["Hakos Baelz"],
        );
        let disc = release_found(
            "disc",
            "Mirror Mirror",
            "Official",
            "Album",
            "",
            10,
            &["Hakos Baelz"],
        );
        let again = release_found(
            "again",
            "Mirror Mirror",
            "Official",
            "Album",
            "2026-11-03",
            8,
            &["Hakos Baelz"],
        );
        let bootleg = release_found(
            "bootleg",
            "Mirror Mirror",
            "Bootleg",
            "Album",
            "2026",
            12,
            &["Someone"],
        );
        let search = json!({ "count": 4, "releases": [bootleg, disc, again, digital] });

        // The official ones where there are any; the dated before the undated;
        // the same edition, by title, credit and number of tracks, once.
        assert_eq!(ids_of(&group_releases(&search)), ["digital", "disc"]);

        // All of them, where a search for an album lists six.
        let many: Vec<Value> = (1..=8)
            .map(|count| {
                release_found(
                    &format!("edition {count}"),
                    "Mirror Mirror",
                    "Official",
                    "Album",
                    "2026-11-02",
                    count,
                    &["Hakos Baelz"],
                )
            })
            .collect();
        assert_eq!(group_releases(&json!({ "releases": many })).len(), 8);
        assert_eq!(
            album_matches(&json!({ "releases": many }), "Mirror Mirror", None).len(),
            TOP_ALBUMS
        );

        // Asked for by the group's id, and read as a search's answer is.
        let musicbrainz = stand_in(vec![Reply::ok(search.to_string())]);
        let found = lookup_toward(&musicbrainz, &nowhere())
            .release_group("ade89697-f17a-4fef-a0fd-1913e21b2729")
            .unwrap();
        assert_eq!(
            musicbrainz.asked(),
            ["GET /ws/2/release?query=rgid%3Aade89697-f17a-4fef-a0fd-1913e21b2729&limit=100&fmt=json HTTP/1.1"]
        );
        assert_eq!(ids_of(&found), ["digital", "disc"]);
        assert_eq!(
            (
                found[0].artists.as_str(),
                found[0].year,
                found[0].track_count
            ),
            ("Hakos Baelz", Some(2026), Some(8))
        );

        // What is not an id is refused before anything is asked.
        let musicbrainz = stand_in(vec![]);
        let refused = lookup_toward(&musicbrainz, &nowhere())
            .release_group("../../release")
            .unwrap_err();
        assert_eq!(refused.code, ErrorCode::InvalidRequest);
        assert!(musicbrainz.asked().is_empty());
    }

    #[test]
    fn releases_are_listed_as_the_album_a_list_may_be() {
        let digital = release_found(
            "digital",
            "Clair Obscur: Expedition 33: Original Soundtrack",
            "Official",
            "Album",
            "2025-04-24",
            154,
            &["Lorien Testard"],
        );
        let again = release_found(
            "again",
            "Clair Obscur Expedition 33 (Original Soundtrack)",
            "Official",
            "Album",
            "2025-07-24",
            154,
            &["Lorien Testard"],
        );
        let discs = release_found(
            "discs",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Official",
            "Album",
            "2026-02",
            179,
            &["Lorien Testard"],
        );
        let vinyl = release_found(
            "vinyl",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Official",
            "Album",
            "2026-02",
            20,
            &["Lorien Testard"],
        );
        let ep = release_found(
            "ep",
            "Clair Obscur: Expedition 33: Original Soundtrack (Gustave Edition)",
            "Official",
            "EP",
            "2025-01-24",
            4,
            &["Lorien Testard"],
        );
        let single = release_found(
            "single",
            "Alicia",
            "Official",
            "Single",
            "2025-02-17",
            1,
            &["Lorien Testard"],
        );
        let bootleg = release_found(
            "bootleg",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Bootleg",
            "Album",
            "2025",
            63,
            &["Someone"],
        );
        let promotion = release_found(
            "promotion",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Promotion",
            "Album",
            "2025",
            12,
            &["Lorien Testard"],
        );
        let mut no_group = release_found(
            "no group",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Official",
            "Album",
            "2025",
            12,
            &["Lorien Testard"],
        );
        no_group.as_object_mut().unwrap().remove("release-group");
        let search = json!({ "releases": [
            vinyl, ep, bootleg, again, single, no_group, discs, promotion, digital,
        ]});

        // A list of 154 tracks: the one with as many, the earliest of the two that
        // have them, written however; then the others by how near they are.
        let found = album_matches(
            &search,
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            Some(154),
        );
        assert_eq!(
            ids_of(&found),
            ["digital", "discs", "vinyl", "ep", "single"]
        );
        // A list of 174: the discs with 179 come first.
        let found = album_matches(
            &search,
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            Some(174),
        );
        assert_eq!(
            ids_of(&found),
            ["discs", "digital", "vinyl", "ep", "single"]
        );

        // A release titled otherwise than the list goes after them all,
        // however near its number of tracks and early its date; one that says
        // no number of tracks goes after those that say one; and a list that
        // says none of its own does not rank the releases by theirs: by their
        // dates they go then, and the discs with 179 are no longer first.
        let titled = "Clair Obscur: Expedition 33: Original Soundtrack";
        let other = release_found(
            "other",
            "Gustave",
            "Official",
            "Album",
            "2024-01-01",
            154,
            &["Lorien Testard"],
        );
        let mut uncounted = release_found(
            "uncounted",
            titled,
            "Official",
            "Album",
            "2025-04-24",
            0,
            &["Lorien Testard"],
        );
        uncounted.as_object_mut().unwrap().remove("track-count");
        uncounted.as_object_mut().unwrap().remove("media");
        let search = json!({ "releases": [
            other, uncounted, vinyl.clone(), again.clone(), discs.clone(), digital.clone(),
        ]});
        let found = album_matches(&search, titled, Some(174));
        assert_eq!(
            ids_of(&found),
            ["discs", "digital", "vinyl", "uncounted", "other"]
        );
        assert_eq!(found[3].track_count, None);
        assert_eq!(
            ids_of(&album_matches(&search, titled, None)),
            ["digital", "discs", "vinyl", "uncounted", "other"]
        );

        // Two credited differently are two releases, listed once each; one
        // that says no date goes after those that do, credited as it is.
        let other_credit = release_found(
            "other credit",
            titled,
            "Official",
            "Album",
            "2025-04-24",
            154,
            &["Alice Duport-Percier"],
        );
        let mut undated = release_found(
            "undated",
            "Clair Obscur: Expedition 33 (Original Soundtrack)",
            "Official",
            "Album",
            "",
            20,
            &["Lorien Testard"],
        );
        undated["artist-credit"] = json!([{ "name": "Lorien Testard", "joinphrase": "; " }, { "name": "Alice Duport-Percier", "joinphrase": "" }]);
        let search = json!({ "releases": [
            other_credit, undated, vinyl.clone(), again.clone(), digital.clone(), discs.clone(),
        ]});
        assert_eq!(
            ids_of(&album_matches(&search, titled, Some(154))),
            ["digital", "other credit", "discs", "vinyl", "undated"]
        );

        // A release whose title or credit is more than a form holds is not
        // offered; what it is titled is said as a form spells it, whatever
        // dashes and quotes it was written with.
        let long = release_found(
            "long",
            &"x".repeat(FIELD_CHARS + 1),
            "Official",
            "Album",
            "2025",
            154,
            &["Someone"],
        );
        assert!(album_matches(&json!({ "releases": [long] }), "x", Some(154)).is_empty());
        let long_credit = release_found(
            "long credit",
            titled,
            "Official",
            "Album",
            "2025",
            154,
            &["Someone"],
        );
        let mut long_credit = long_credit;
        long_credit["artist-credit"] =
            json!([{ "name": "y".repeat(FIELD_CHARS + 1), "joinphrase": "" }]);
        assert!(album_matches(&json!({ "releases": [long_credit] }), titled, Some(154)).is_empty());
        let quoted = release_found(
            "quoted",
            "Lumière\u{2019}s \u{2010} Opera",
            "Official",
            "Album",
            "2025",
            12,
            &["Someone"],
        );
        let found = album_matches(
            &json!({ "releases": [quoted] }),
            "Lumière's Opera",
            Some(12),
        );
        assert_eq!(found[0].title, "Lumière's - Opera");

        // A search that says nothing of a release's own number of tracks is
        // read from its discs'; a disc that says none adds nothing.
        let mut by_discs = release_found(
            "by discs",
            "Album",
            "Official",
            "Album",
            "2025",
            0,
            &["Someone"],
        );
        by_discs.as_object_mut().unwrap().remove("track-count");
        by_discs["media"] = json!([
            { "track-count": 100 },
            { "track-count": 54 },
            { "format": "DVD-Video" }
        ]);
        let found = album_matches(&json!({ "releases": [by_discs] }), "Album", Some(154));
        assert_eq!(found[0].track_count, Some(154));

        // Where the official ones are not, the rest are listed, a promotion
        // first, though the bootleg has as many tracks as the list.
        let search = json!({ "releases": [bootleg.clone(), promotion.clone()] });
        assert_eq!(
            ids_of(&album_matches(&search, "x", Some(63))),
            ["promotion", "bootleg"]
        );
        // Of two titled alike, with as many tracks and the same date, an
        // album is offered before an EP, whatever their ids would say.
        let ep_alike = release_found(
            "aardvark",
            titled,
            "Official",
            "EP",
            "2025-04-24",
            154,
            &["Someone Else"],
        );
        let search = json!({ "releases": [ep_alike, digital.clone()] });
        let found = album_matches(&search, titled, Some(154));
        assert_eq!(ids_of(&found), ["digital", "aardvark"]);
        assert_eq!(found[1].release_type, ReleaseType::Ep);
        // And at most as many as a form lists.
        let many: Vec<Value> = (0..10)
            .map(|at| {
                release_found(
                    &format!("r{at}"),
                    "Album",
                    "Official",
                    "Album",
                    "2025",
                    at,
                    &["Someone"],
                )
            })
            .collect();
        assert_eq!(
            album_matches(&json!({ "releases": many }), "Album", Some(0)).len(),
            TOP_ALBUMS
        );
        // A release MusicBrainz says nothing of the kind of is another kind, listed after the rest.
        let mut unkind = release_found(
            "unkind",
            "Album",
            "Official",
            "Album",
            "2025",
            0,
            &["Someone"],
        );
        unkind["release-group"]["primary-type"] = json!("");
        let found = album_matches(
            &json!({ "releases": [unkind, single.clone()] }),
            "Alicia",
            Some(1),
        );
        assert_eq!(ids_of(&found), ["single", "unkind"]);
        assert_eq!(found[1].release_type, ReleaseType::Other);
    }

    #[test]
    fn a_release_s_tracks_are_read_from_its_own_answer() {
        let answer = json!({
            "title": "Clair Obscur: Expedition 33: Original Soundtrack",
            "date": "2025-04-24",
            "artist-credit": [{ "name": "Lorien Testard", "joinphrase": "" }],
            "media": [
                {
                    "format": "Digital Media",
                    "title": "Act I",
                    "tracks": [
                        on_disc("Alicia", 170_000, Some(&["Lorien Testard", "Alice Duport-Percier"]), false),
                        on_disc("Gustave", 228_000, None, false),
                        on_disc("Alicia (video)", 170_000, None, true),
                    ],
                },
                { "format": "DVD-Video", "tracks": [on_disc("On the DVD", 1_000, None, false)] },
            ],
        });
        assert_eq!(
            album_tracks(&answer),
            [
                AlbumTrack {
                    title: "Alicia".to_string(),
                    artists: "Lorien Testard; Alice Duport-Percier".to_string(),
                    length_sec: Some(170)
                },
                // Credited to nobody of its own: the release's artists.
                AlbumTrack {
                    title: "Gustave".to_string(),
                    artists: "Lorien Testard".to_string(),
                    length_sec: Some(228)
                },
            ]
        );
        assert!(album_tracks(&json!({})).is_empty());

        // A track with no title is not read, nor one whose title no form
        // holds; one whose length the track does not say takes its
        // recording's; and what a track is credited with is cut to what a
        // form holds, never the track left out over it.
        let many = "Someone; ".repeat(90);
        let bounded = json!({
            "title": "Long",
            "artist-credit": [{ "name": "Lorien Testard", "joinphrase": "" }],
            "media": [{ "format": "CD", "tracks": [
                on_disc("", 1_000, None, false),
                on_disc(&"x".repeat(FIELD_CHARS + 1), 1_000, None, false),
                {
                    "number": "3",
                    "title": "By recording",
                    "recording": { "title": "By recording", "length": 255_000, "video": false },
                },
                on_disc("Many artists", 1_000, Some(&[many.trim_end()]), false),
                on_disc("Long credit", 1_000, None, false),
            ] }],
        });
        let read = album_tracks(&bounded);
        assert_eq!(
            read,
            [
                AlbumTrack {
                    title: "By recording".to_string(),
                    artists: "Lorien Testard".to_string(),
                    length_sec: Some(255)
                },
                AlbumTrack {
                    title: "Many artists".to_string(),
                    artists: cut(many.trim_end(), FIELD_CHARS),
                    length_sec: Some(1)
                },
                AlbumTrack {
                    title: "Long credit".to_string(),
                    artists: "Lorien Testard".to_string(),
                    length_sec: Some(1)
                },
            ]
        );

        // No more tracks are read than the protocol says a release holds, the first of them.
        let tracks: Vec<Value> = (0..MOST_TRACKS + 5)
            .map(|at| on_disc(&format!("Track {at}"), 1_000, None, false))
            .collect();
        let read = album_tracks(&json!({ "media": [{ "format": "CD", "tracks": tracks }] }));
        assert_eq!(read.len(), MOST_TRACKS);
        assert_eq!(
            read.last().map(|track| track.title.as_str()),
            Some("Track 1999")
        );
    }

    #[test]
    fn a_release_is_asked_for_its_tracks_and_for_what_its_album_says() {
        let tracks = json!({
        "title": "Collision Course",
        "date": "2004-11-30",
        "media": [{ "format": "CD", "tracks": [on_disc("Numb / Encore", 255_000, None, false)] }],
    })
    .to_string();
        let musicbrainz = stand_in(vec![Reply::ok(group_answer()), Reply::ok(tracks)]);
        let archive = stand_in(vec![Reply::ok(jpeg())]);
        let release = lookup_toward(&musicbrainz, &archive)
            .album(RELEASE, Some(GROUP))
            .unwrap();
        // What the album says of itself, then its tracks.
        assert_eq!(
            musicbrainz.asked(),
            [
                format!("GET /ws/2/release-group/{GROUP}?inc=artists+genres&fmt=json HTTP/1.1"),
                format!(
                    "GET /ws/2/release/{RELEASE}?inc=recordings+artist-credits&fmt=json HTTP/1.1"
                ),
            ]
        );
        assert_eq!(release.title, "Collision Course");
        assert_eq!(release.year, Some(2004));
        assert_eq!(release.tracks.len(), 1);
        assert_eq!(release.tracks[0].length_sec, Some(255));
        assert_eq!(release.details.album_artists, "Linkin Park");
        assert!(release.details.cover.is_some());
        // The same answer on the wire as a form's schema says: the album's details among the release's own fields.
        let wire = serde_json::to_value(&release).unwrap();
        assert_eq!(wire["albumArtists"], "Linkin Park");
        assert_eq!(wire["tracks"][0]["title"], "Numb / Encore");
        assert!(wire.get("details").is_none());
    }

    #[test]
    fn a_release_named_without_its_group_is_asked_for_it() {
        // As the link to a release's page names it: the release, and no group.
        let tracks = json!({
            "title": "Collision Course",
            "date": "2004-11-30",
            "release-group": { "id": GROUP, "primary-type": "Album" },
            "media": [{ "format": "CD", "tracks": [on_disc("Numb / Encore", 255_000, None, false)] }],
        })
        .to_string();
        let musicbrainz = stand_in(vec![Reply::ok(tracks), Reply::ok(group_answer())]);
        let archive = stand_in(vec![Reply::ok(jpeg())]);
        let release = lookup_toward(&musicbrainz, &archive)
            .album(RELEASE, None)
            .unwrap();
        // Its tracks, asked so as to say its group; then what the album says
        // of itself, by that group.
        assert_eq!(
            musicbrainz.asked(),
            [
                format!(
                    "GET /ws/2/release/{RELEASE}?inc=recordings+artist-credits+release-groups&fmt=json HTTP/1.1"
                ),
                format!("GET /ws/2/release-group/{GROUP}?inc=artists+genres&fmt=json HTTP/1.1"),
            ]
        );
        assert_eq!(release.tracks.len(), 1);
        assert_eq!(release.details.album_artists, "Linkin Park");
        assert!(release.details.cover.is_some());
    }

    #[test]
    fn a_release_is_bounded_by_what_a_form_holds_and_one_without_tracks_is_refused() {
        let long = json!({
            "title": "x".repeat(FIELD_CHARS + 1),
            "date": "2004",
            "media": [{ "format": "CD", "tracks": [on_disc("Numb / Encore", 255_000, None, false)] }],
        })
        .to_string();
        // Only a video of a track, which is no track to fill a list with.
        let silent = json!({
            "title": "Collision Course",
            "media": [{ "format": "DVD-Video", "tracks": [on_disc("On the DVD", 1_000, None, false)] }],
        })
        .to_string();
        let musicbrainz = stand_in(vec![
            Reply::ok(group_answer()),
            Reply::ok(long),
            Reply::ok(group_answer()),
            Reply::ok(silent),
        ]);
        let archive = stand_in(vec![Reply::ok(jpeg()), Reply::ok(jpeg())]);
        let lookup = lookup_toward(&musicbrainz, &archive);
        // A title no form holds is left out rather than the release refused over it; the list keeps its own album.
        let release = lookup.album(RELEASE, Some(GROUP)).unwrap();
        assert_eq!(release.title, "");
        assert_eq!(release.tracks.len(), 1);
        let refused = lookup.album(RELEASE, Some(GROUP)).unwrap_err();
        assert_eq!(refused.code, ErrorCode::NotFound);
        assert_eq!(
            refused.message,
            "MusicBrainz says nothing of that release's tracks."
        );
    }

    #[test]
    fn an_album_is_refused_before_musicbrainz_is_asked() {
        let musicbrainz = nowhere();
        let lookup = lookup_toward(&musicbrainz, &nowhere());
        let unnamed = lookup.albums(" … ", Some(10), Some("Someone")).unwrap_err();
        assert_eq!(unnamed.code, ErrorCode::InvalidRequest);
        assert_eq!(unnamed.message, "Name the album to look up.");
        assert!(lookup.album("not an id", None).is_err());
        assert!(musicbrainz.asked().is_empty());
        assert_eq!(album_query(" … ", None), None);
        assert_eq!(
            album_query("Numb / Encore", None),
            Some("release:(numb AND encore)".to_string())
        );
    }
}
