//! Turning yt-dlp's metadata into tidy track tags.
//!
//! YouTube Music uploads carry real `track` / `artist` / `album` fields. Plain
//! videos do not, so their titles ("Artist - Song (Official Video)") and
//! channel names have to be interpreted. SoundCloud names the track and its
//! uploader but no album, and says whether a track can be had whole. A
//! SoundCloud set is an album, an EP or a playlist, and says which; its
//! tracks are looked up one by one.
//! Everything here is pure and tested.

use std::iter::once;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;
use url::Url;

use crate::error::{Error, Result};
use crate::model::{
    join_values, CoverHint, OriginalArtistCandidate, PlaylistEntry, PlaylistInfo, ProbeResult,
    TrackMeta,
};
use crate::tags::CoverMark;
use crate::util::{
    collapse_ws, is_soundcloud_artwork, is_soundcloud_secret_link, site_of, soundcloud_address,
    Site,
};

/// Bracketed groups made only of these words say nothing about the song and
/// are stripped from titles: "(Official Video)", "[4K]", "(Cover)", "(Lyrics)".
const JUNK_WORDS: &[&str] = &[
    "official",
    "music",
    "video",
    "videos",
    "lyric",
    "lyrics",
    "audio",
    "visualizer",
    "visualiser",
    "hd",
    "hq",
    "hdr",
    "fps",
    "4k",
    "8k",
    "mv",
    "videoclip",
    "videoclipe",
    "oficial",
    "videooclip",
    "only",
    "lyrical",
    "cover",
    "covers",
    "remaster",
    "remastered",
    "remasterizado",
    "sub",
    "subtitulado",
    "subtitulada",
    "subtitulos",
    "legendado",
    "legendada",
    "traducao",
    "tradução",
    "traduction",
    "translation",
    "translated",
    "espanol",
    "español",
    "spanish",
    "english",
    "ingles",
    "inglés",
    "portugues",
    "português",
];

/// A group is junk only if it contains at least one of these; "(Music)" alone
/// stays.
const JUNK_MARKERS: &[&str] = &[
    "official",
    "video",
    "videos",
    "lyric",
    "lyrics",
    "audio",
    "visualizer",
    "visualiser",
    "hd",
    "hq",
    "4k",
    "8k",
    "mv",
    "videoclip",
    "videoclipe",
    "oficial",
    "videooclip",
    "lyrical",
    "cover",
    "covers",
    "remaster",
    "remastered",
    "remasterizado",
    "sub",
    "subtitulado",
    "subtitulada",
    "subtitulos",
    "legendado",
    "legendada",
    "traducao",
    "tradução",
    "traduction",
    "translation",
    "translated",
];

/// "1080p", "60fps", "320kbps": a quality, never part of a song's name.
static QUALITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+(?:p|fps|k|kbps|bit|khz|hz)$").expect("valid regex"));

/// "M/V" is written "M/V", and reads as one word.
static SLASHED_MV: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bm\s*[/.,]\s*v\b").expect("valid regex"));

/// The brackets YouTube titles put decorations in: the ASCII ones, the
/// full-width ones and the CJK ones.
const BRACKETS: [(&str, &str); 10] = [
    ("(", ")"),
    ("[", "]"),
    ("{", "}"),
    ("（", "）"),
    ("「", "」"),
    ("『", "』"),
    ("【", "】"),
    ("〈", "〉"),
    ("《", "》"),
    ("〔", "〕"),
];

static BRACKET_GROUP: LazyLock<Regex> = LazyLock::new(|| {
    let alternatives: Vec<String> = BRACKETS
        .iter()
        .map(|(open, close)| {
            format!(
                r"{open}[^{open}{close}]{{0,80}}{close}",
                open = regex::escape(open),
                close = regex::escape(close)
            )
        })
        .collect();
    Regex::new(&alternatives.join("|")).expect("valid regex")
});

static EDGE_SEPARATORS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\s*[-–—|/]\s*)|(?:\s*[-–—|/]\s*)$").expect("valid regex"));

/// Removes "[Official Video]"-style decorations from a video title. A title
/// that is nothing but decorations is kept as it is: something to edit beats
/// nothing.
pub fn clean_title(title: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    for group in BRACKET_GROUP.find_iter(title) {
        let text = group.as_str();
        // The brackets may take more than one byte each, as the CJK ones do.
        let open = text.chars().next().map_or(0, char::len_utf8);
        let close = text.chars().next_back().map_or(0, char::len_utf8);
        if is_junk(&text[open..text.len() - close]) {
            out.push_str(&title[last..group.start()]);
            last = group.end();
        }
    }
    out.push_str(&title[last..]);
    let out = EDGE_SEPARATORS.replace_all(&out, "");
    let cleaned = collapse_ws(&out);
    if cleaned.is_empty() {
        collapse_ws(title)
    } else {
        cleaned
    }
}

fn is_junk(inner: &str) -> bool {
    let inner = SLASHED_MV.replace_all(inner, "mv");
    let words: Vec<String> = inner
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        // Not only the ASCII letters: "ESPAÑOL" is "español" too.
        .map(str::to_lowercase)
        .collect();
    if words.is_empty() {
        return false;
    }
    words.iter().all(|w| {
        JUNK_WORDS.contains(&w.as_str())
            || w.chars().all(|c| c.is_ascii_digit())
            || QUALITY.is_match(w)
    }) && words
        .iter()
        .any(|w| JUNK_MARKERS.contains(&w.as_str()) || QUALITY.is_match(w))
}

/// Lower-cases and keeps only letters and digits, so "AC/DC" and "ACDC"
/// compare equal.
fn squish(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn mentions(channel: &str, candidate: &str) -> bool {
    let (channel, candidate) = (squish(channel), squish(candidate));
    if candidate.is_empty() || channel.is_empty() {
        return false;
    }
    if channel == candidate {
        return true;
    }
    // Short strings such as "u2" are contained in too much to trust as a
    // substring match; an exact match above already handled that case.
    candidate.len() >= 4 && (channel.contains(&candidate) || candidate.contains(&channel))
}

/// Splits "Artist - Song" when the left part plausibly names the channel.
pub fn split_artist_title(title: &str, channel: &str) -> Option<(String, String)> {
    let (left, right) = title.split_once(" - ")?;
    let (left, right) = (left.trim(), right.trim());
    if left.is_empty() || right.is_empty() || !mentions(channel, left) {
        return None;
    }
    let title = clean_title(right);
    if title.is_empty() {
        return None;
    }
    Some((collapse_ws(left), title))
}

fn text<'a>(info: &'a Value, key: &str) -> Option<&'a str> {
    info.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn number(info: &Value, key: &str) -> Option<f64> {
    match info.get(key) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s
            .trim()
            .split(['/', ':'])
            .next()
            .and_then(|s| s.trim().parse().ok()),
        _ => None,
    }
}

/// The release year, falling back to the upload date.
fn year(info: &Value) -> Option<u32> {
    if let Some(y) = number(info, "release_year").filter(|y| *y >= 0.0) {
        return Some(y as u32);
    }
    for key in ["release_date", "upload_date"] {
        let Some(value) = text(info, key) else {
            continue;
        };
        let digits: String = value.chars().filter(char::is_ascii_digit).take(4).collect();
        if digits.len() == 4 {
            return digits.parse().ok();
        }
    }
    None
}

/// The artists yt-dlp lists for a recording, one entry each and joined as
/// every artist field is; `None` when it lists none. yt-dlp makes its
/// `artist` string from this list, and swaps a comma inside one artist's
/// name for a full-width "，", so the list is read rather than that string.
fn listed_artists(info: &Value) -> Option<String> {
    let names: Vec<String> = info
        .get("artists")?
        .as_array()?
        .iter()
        .filter_map(|name| name.as_str())
        .map(collapse_ws)
        .filter(|name| !name.is_empty())
        .collect();
    (!names.is_empty()).then(|| join_values(names))
}

/// Derives tags from a single track's yt-dlp info dict.
pub fn track_from_info(info: &Value) -> TrackMeta {
    let title = text(info, "title").unwrap_or_default();
    let channel = ["uploader", "channel", "creator"]
        .iter()
        .find_map(|key| text(info, key))
        .unwrap_or_default();

    let split = split_artist_title(title, channel);
    // A track name that only repeats the title says nothing of its own, as
    // SoundCloud's does: the title is read for the artist and the song then.
    let track_title = text(info, "track")
        .filter(|track| *track != title)
        .map(str::to_string)
        .or_else(|| split.as_ref().map(|(_, t)| t.clone()))
        .unwrap_or_else(|| clean_title(title));
    // Whoever the publisher names, else whoever the title says, else whoever
    // uploaded the track. A name of yt-dlp's own making gets its commas back.
    let artist = listed_artists(info)
        .or_else(|| text(info, "artist").map(|artist| artist.replace('，', ",")))
        .or_else(|| split.as_ref().map(|(a, _)| a.clone()))
        .unwrap_or_else(|| collapse_ws(channel));
    // Whoever the title or the artist's name credits joins the artists.
    let (artist, track_title) = with_featured(&artist, &track_title);

    TrackMeta {
        title: track_title,
        artist: if artist.is_empty() {
            TrackMeta::UNKNOWN_ARTIST.to_string()
        } else {
            artist
        },
        album: text(info, "album").unwrap_or_default().to_string(),
        album_artist: text(info, "album_artist").unwrap_or_default().to_string(),
        track_number: number(info, "track_number")
            .filter(|n| *n >= 0.0)
            .map(|n| n as u32),
        year: year(info),
        genre: text(info, "genre").unwrap_or_default().to_string(),
    }
    .normalized()
}

/// Whether an answer of yt-dlp's is SoundCloud's: its extractor is named after
/// the site, or it says the page is there.
fn is_soundcloud(info: &Value) -> bool {
    ["extractor_key", "ie_key"]
        .iter()
        .any(|key| text(info, key).is_some_and(|name| name.starts_with("Soundcloud")))
        || text(info, "webpage_url")
            .and_then(|page| Url::parse(page).ok())
            .is_some_and(|page| site_of(&page) == Some(Site::SoundCloud))
}

/// The address a SoundCloud page is at, whichever spelling of its link was
/// asked for, a short link included: SoundCloud answers with it. A private
/// track asked for by its secret link keeps the token, which is how it is
/// reached at all and which SoundCloud's own address for it may leave out.
/// Any other answer keeps the link as it was asked.
pub fn address_of(info: &Value, asked: &str) -> String {
    let said = text(info, "webpage_url")
        .and_then(|page| Url::parse(page).ok())
        .and_then(|page| soundcloud_address(&page));
    let secret = Url::parse(asked)
        .ok()
        .filter(is_soundcloud_secret_link)
        .and_then(|page| soundcloud_address(&page));
    match (said, secret) {
        // Asked for by its secret link, for a track whose address as said
        // carries no token: the link that was asked by is the way in.
        (Some(said), Some(secret))
            if !Url::parse(&said).is_ok_and(|page| is_soundcloud_secret_link(&page)) =>
        {
            secret
        }
        (Some(said), _) => said,
        (None, _) => asked.to_string(),
    }
}

/// Where the picture of a track is, for a form to show; `None` when yt-dlp
/// names none. SoundCloud's is taken only when it is the track's artwork:
/// for a track without any, yt-dlp names the uploader's avatar, which is no
/// cover of an album.
pub fn artwork_of(info: &Value) -> Option<String> {
    let thumbnail = text(info, "thumbnail")?;
    (!is_soundcloud(info) || is_soundcloud_artwork(thumbnail)).then(|| thumbnail.to_string())
}

/// Whether yt-dlp's answer for a SoundCloud track offers nothing but
/// previews: the 30 seconds SoundCloud lets be heard of a track that needs
/// Go+. A format that is one says so at the end of its id.
fn only_previews(info: &Value) -> bool {
    let Some(formats) = info.get("formats").and_then(Value::as_array) else {
        return false;
    };
    !formats.is_empty()
        && formats
            .iter()
            .all(|format| text(format, "format_id").is_some_and(|id| id.ends_with("_preview")))
}

/// What a form says of a SoundCloud track that offers nothing but a preview.
pub const PREVIEW_TRACK: &str =
    "SoundCloud offers only a 30-second preview of this track: hearing it whole needs SoundCloud Go+.";

/// What a form says of a SoundCloud set whose tracks are all previews.
pub const PREVIEW_SET: &str =
    "SoundCloud offers only 30-second previews of this set: hearing its tracks whole needs SoundCloud Go+.";

/// The most tracks of a SoundCloud set that are looked up one by one for a
/// review. Each takes yt-dlp about half a second, and three requests of the
/// six hundred or so SoundCloud takes in ten minutes.
pub const SET_TRACKS_READ: usize = 50;

/// What is said of a track of a set that yt-dlp could not say anything about.
const UNREADABLE: &str =
    "SoundCloud would not say what this track is: it may need Go+, be hidden, or be asked for too often.";

/// Builds the probe answer for a single track.
pub fn track_probe(info: &Value, url: &str) -> ProbeResult {
    let title = text(info, "title").unwrap_or_default().to_string();
    let track = track_from_info(info);
    ProbeResult::Track {
        url: address_of(info, url),
        video_id: text(info, "id").unwrap_or_default().to_string(),
        cover: cover_hint(&title, &track.title),
        title,
        track: Box::new(track),
        duration_sec: number(info, "duration").map(|d| d.round().max(0.0) as u64),
        thumbnail: artwork_of(info),
        channel: ["uploader", "channel", "creator"]
            .iter()
            .find_map(|key| text(info, key))
            .map(str::to_string),
        playlist: None,
        set_beside: None,
    }
}

/// Whether yt-dlp's answer for a SoundCloud track is one Ritsu can download:
/// not a preview alone, which it never mistakes for the track.
pub fn check_soundcloud_track(info: &Value) -> Result<()> {
    if is_soundcloud(info) && only_previews(info) {
        return Err(Error::probe_failed(PREVIEW_TRACK));
    }
    Ok(())
}

/// Builds what is known about a SoundCloud set from yt-dlp's listing of it,
/// which has looked each track up, so that the review has every track's
/// name, artist, length and genre. A track SoundCloud offers only a preview
/// of is listed with that said, and left out of a download; so is one yt-dlp
/// could not say anything about, which comes back as nothing at all. A set
/// whose every track is one of those is refused as a whole.
pub fn set_from_info(info: &Value, url: &str, max_entries: usize) -> Result<PlaylistInfo> {
    let mut entries: Vec<PlaylistEntry> = info
        .get("entries")
        .and_then(Value::as_array)
        .map(|list| list.iter().map(set_entry).collect())
        .unwrap_or_default();
    let refused = entries
        .iter()
        .any(|entry| entry.unavailable_reason.as_deref() == Some(PREVIEW_TRACK));
    if !entries.is_empty() && entries.iter().all(|entry| !entry.is_available()) {
        return Err(Error::probe_failed(if refused {
            PREVIEW_SET.to_string()
        } else {
            UNREADABLE.to_string()
        }));
    }
    let count = number(info, "playlist_count")
        .map(|c| c as u32)
        .unwrap_or(entries.len() as u32);
    entries.truncate(max_entries);
    Ok(PlaylistInfo {
        url: address_of(info, url),
        title: text(info, "title").unwrap_or("Set").to_string(),
        count,
        truncated: count as usize > entries.len(),
        entries,
        album_type: album_type_of(info).map(str::to_string),
    })
}

/// What SoundCloud calls a set: an album, an EP or a playlist. A form makes
/// a set an album's worth of tags from the first two and not from the third,
/// so a word that is none of them is left out, and the address decides.
fn album_type_of(info: &Value) -> Option<&'static str> {
    ["album", "ep", "playlist"]
        .into_iter()
        .find(|known| text(info, "album_type") == Some(known))
}

/// One track of a set as yt-dlp listed it, or the entry that says it could
/// not be read.
fn set_entry(entry: &Value) -> PlaylistEntry {
    // Its own address on the site, which a listing that has looked the track
    // up names; anything else, a stream or SoundCloud's API, is no page to
    // come back to, and is not kept in its place.
    let Some(url) = text(entry, "webpage_url")
        .and_then(|page| Url::parse(page).ok())
        .and_then(|page| soundcloud_address(&page))
    else {
        return unreadable();
    };
    let mut listed = PlaylistEntry {
        url,
        title: text(entry, "title").unwrap_or("Untitled").to_string(),
        channel: ["uploader", "channel", "creator"]
            .iter()
            .find_map(|key| text(entry, key))
            .map(str::to_string),
        duration_sec: number(entry, "duration").map(|d| d.round().max(0.0) as u64),
        track: track_from_info(entry),
        cover: None,
        thumbnail: artwork_of(entry),
        unavailable_reason: only_previews(entry).then(|| PREVIEW_TRACK.to_string()),
    };
    // So that the tags can be checked before anything is downloaded.
    listed.cover = cover_hint(&listed.title, &listed.track.title);
    listed
}

fn unreadable() -> PlaylistEntry {
    PlaylistEntry {
        url: String::new(),
        title: String::new(),
        channel: None,
        duration_sec: None,
        track: TrackMeta::pending(),
        cover: None,
        thumbnail: None,
        unavailable_reason: Some(UNREADABLE.to_string()),
    }
}

/// Builds what is known about a playlist from `--flat-playlist` output.
///
/// yt-dlp leaves private and deleted entries in the list; they are kept so the
/// count matches what YouTube shows, and fail individually when downloaded.
pub fn playlist_from_info(info: &Value, url: &str, max_entries: usize) -> PlaylistInfo {
    let entries: Vec<PlaylistEntry> = info
        .get("entries")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|entry| {
                    let id = entry.get("id").and_then(Value::as_str)?;
                    let url = entry
                        .get("url")
                        .and_then(Value::as_str)
                        .filter(|u| u.starts_with("http"))
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={id}"));
                    let mut listed = PlaylistEntry {
                        url,
                        title: text(entry, "title").unwrap_or("Untitled").to_string(),
                        channel: ["channel", "uploader", "creator"]
                            .iter()
                            .find_map(|key| text(entry, key))
                            .map(str::to_string),
                        duration_sec: number(entry, "duration").map(|d| d.round().max(0.0) as u64),
                        track: TrackMeta::pending(),
                        cover: None,
                        thumbnail: None,
                        unavailable_reason: None,
                    };
                    // So that the tags can be checked before anything is downloaded.
                    listed.track = provisional(&listed);
                    listed.cover = cover_hint(&listed.title, &listed.track.title);
                    Some(listed)
                })
                .collect()
        })
        .unwrap_or_default();

    let count = number(info, "playlist_count")
        .map(|c| c as u32)
        .unwrap_or(entries.len() as u32);
    let truncated = entries.len() > max_entries;

    PlaylistInfo {
        url: url.to_string(),
        title: text(info, "title").unwrap_or("Playlist").to_string(),
        count,
        truncated,
        entries: entries.into_iter().take(max_entries).collect(),
        album_type: None,
    }
}

/// The tags a playlist entry gets from its video's title alone: the title
/// without its decorations, split at " - " when the left part names the
/// channel, and the channel as the artist otherwise. YouTube's own channels
/// for artists are named "Artist - Topic"; that is not part of the name.
pub fn provisional(entry: &PlaylistEntry) -> TrackMeta {
    let channel = artist_of_channel(entry.channel.as_deref().unwrap_or_default());
    let (artist, title) = split_artist_title(&entry.title, &channel)
        .unwrap_or_else(|| (channel.clone(), clean_title(&entry.title)));
    // Whoever the title or the artist's name credits joins the artists.
    let (artist, title) = with_featured(&artist, &title);
    TrackMeta {
        title,
        artist: if channel.is_empty() {
            TrackMeta::UNKNOWN_ARTIST.to_string()
        } else {
            artist
        },
        album: String::new(),
        album_artist: String::new(),
        track_number: None,
        year: None,
        genre: String::new(),
    }
    .normalized()
}

/// The channel's name as an artist's name.
fn artist_of_channel(channel: &str) -> String {
    collapse_ws(
        channel
            .trim()
            .strip_suffix(" - Topic")
            .unwrap_or(channel.trim()),
    )
}

/// The name before a " - " in a title, when something follows it.
fn artist_before_dash(title: &str) -> Option<String> {
    let (left, right) = title.split_once(" - ")?;
    let (left, right) = (collapse_ws(left), collapse_ws(right));
    (!left.is_empty() && !right.is_empty()).then_some(left)
}

// ---------------------------------------------------------------------------
// Featured artists
// ---------------------------------------------------------------------------
//
// "Song (feat. Someone)" credits a second artist, and a player that knows
// several artists (MediaMonkey among them) lists the track under each of
// them. So the credit leaves the title and its names join the artist's. Only
// these words count: a comma or an ampersand may as well be one name ("Earth,
// Wind & Fire"), and never splits anything by itself.

/// A featured artist's credit: "feat", "ft" or "featuring" as a word, with or
/// without its dot.
static FEATURED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:feat|ft|featuring)\b\.?\s*").expect("valid regex"));

/// The brackets of [`BRACKETS`] that open, to tell where one starts.
static OPENS: LazyLock<String> = LazyLock::new(|| BRACKETS.iter().map(|(open, _)| *open).collect());

/// The names a credit lists, which it does with commas, ampersands and the
/// like.
fn credited_names(credit: &str) -> Vec<String> {
    credit
        .split([',', ';', '&', '+'])
        .map(collapse_ws)
        .filter(|name| !name.is_empty())
        .collect()
}

/// A text without its credits, and the names they list. It is read from a
/// title and from an artist's own name alike. A credit that starts the text is
/// not one: "Featuring You" may be the song. One that names nobody after its
/// word is no credit: "Little Feat" is a band. And the text is left as it is
/// where taking its credits would leave nothing of it, or where a bracket that
/// was never closed makes it impossible to tell where a credit ends. A credit
/// in brackets is taken first, and once one is, none is looked for outside
/// them.
fn take_credit(text: &str) -> (String, Vec<String>) {
    let groups: Vec<(usize, usize)> = BRACKET_GROUP
        .find_iter(text)
        .map(|group| (group.start(), group.end()))
        .collect();

    // In brackets, which say exactly where each credit ends. Every group that
    // is one is taken; the others stay where they are.
    let mut names = Vec::new();
    let mut rest = String::with_capacity(text.len());
    let mut at = 0;
    for (start, end) in &groups {
        rest.push_str(&text[at..*start]);
        at = *end;
        let found = credit_in_brackets(&text[*start..*end], *start > 0);
        if found.is_empty() {
            rest.push_str(&text[*start..*end]);
        } else {
            names.extend(found);
        }
    }
    rest.push_str(&text[at..]);
    if !names.is_empty() {
        return match remaining(rest) {
            Some(rest) => (rest, names),
            None => (text.to_string(), Vec::new()),
        };
    }

    // Outside brackets, as in "Song feat. Someone (Live)": up to the next
    // bracket, or the end. Where a bracket before the word is still open
    // there, the names could run on into all that follows, so the word is
    // left alone: after a bracket that was never closed, and inside a group
    // too, where the group's own bracket is open before the word.
    let Some(marker) = FEATURED.find(text) else {
        return (text.to_string(), Vec::new());
    };
    if text[..marker.start()].trim().is_empty() || unclosed_before(text, marker.start()) {
        return (text.to_string(), Vec::new());
    }
    let after = &text[marker.end()..];
    let mut end = after
        .find(|c: char| OPENS.contains(c))
        .unwrap_or(after.len());
    // A dash with a space on either side ends the names, as it ends a name;
    // "Jay-Z" does not.
    for dash in [" - ", " – ", " — "] {
        if let Some(at) = after[..end].find(dash) {
            end = at;
        }
    }
    let names = credited_names(after[..end].trim());
    if names.is_empty() {
        return (text.to_string(), Vec::new());
    }
    match remaining(format!("{} {}", &text[..marker.start()], &after[end..])) {
        Some(rest) => (rest, names),
        None => (text.to_string(), Vec::new()),
    }
}

/// The names a bracketed group credits, when it is a credit and something
/// precedes it. The brackets may take more than one byte each, as the CJK
/// ones do. A credit with a bracket of its own in it is not read: where its
/// names end cannot be told.
fn credit_in_brackets(group: &str, preceded: bool) -> Vec<String> {
    let open = group.chars().next().map_or(0, char::len_utf8);
    let close = group.chars().next_back().map_or(0, char::len_utf8);
    let inner = group[open..group.len() - close].trim();
    let Some(marker) = FEATURED
        .find(inner)
        .filter(|marker| marker.start() == 0 && preceded)
    else {
        return Vec::new();
    };
    if inner.chars().any(|ch| OPENS.contains(ch)) {
        return Vec::new();
    }
    credited_names(inner[marker.end()..].trim())
}

/// What remains of a text once its credits are gone and the separators that
/// only led to them are too; `None` when that is nothing.
fn remaining(text: String) -> Option<String> {
    let remaining = collapse_ws(&EDGE_SEPARATORS.replace_all(&text, ""));
    (!remaining.is_empty()).then_some(remaining)
}

/// Whether a bracket is still open at `upto`: one that opens before it with
/// no bracket of its kind between. What follows cannot be told from what
/// would lie inside it. A bracket counts as closed when one of its kind
/// follows it before `upto`, wherever that lies, so brackets within others
/// are no obstacle.
fn unclosed_before(text: &str, upto: usize) -> bool {
    text[..upto].char_indices().any(|(at, open)| {
        BRACKETS.iter().any(|(bracket, close)| {
            bracket.starts_with(open) && !text[at + open.len_utf8()..upto].contains(*close)
        })
    })
}

/// The artists of a recording and its title, with whoever is featured on it
/// among the artists: "Alohaii" and "Here We Go (feat. kyOresu)" come back as
/// "Alohaii; kyOresu" and "Here We Go".
pub fn with_featured(artist: &str, title: &str) -> (String, String) {
    let artist = collapse_ws(artist);
    // Without an artist, the credit in the title is all that names anyone.
    if artist.is_empty() || artist == TrackMeta::UNKNOWN_ARTIST {
        return (artist, title.to_string());
    }
    let (title, credited) = take_credit(title);

    // "A feat. B", or "A (feat. B)": the artist's own name credits someone.
    let (own_name, credited_in_name) = take_credit(&artist);
    let mut names: Vec<String> = Vec::new();
    for name in once(own_name).chain(credited_in_name) {
        keep_once(&mut names, name);
    }

    // YouTube Music lists several artists between commas, and so may one
    // name. The commas separate artists when the title credits one of the
    // names they separate.
    if names.len() == 1 && names[0].contains(',') {
        let listed: Vec<String> = artist
            .split(',')
            .map(collapse_ws)
            .filter(|name| !name.is_empty())
            .collect();
        let lists = credited
            .iter()
            .any(|credit| listed.iter().any(|name| squish(name) == squish(credit)));
        if lists {
            names = listed;
        }
    }

    for credit in credited {
        keep_once(&mut names, credit);
    }
    (join_values(names), title)
}

/// Puts a name among a track's artists unless it is already there, as
/// "A; B; A" would say A twice.
fn keep_once(names: &mut Vec<String>, name: String) {
    if !name.is_empty() && !names.iter().any(|kept| squish(kept) == squish(&name)) {
        names.push(name);
    }
}

// ---------------------------------------------------------------------------
// Covers
// ---------------------------------------------------------------------------
//
// A bare "cover" in a title says nothing — "Cover Me" and "The Cover" are
// songs — so only explicit markers count: a bracketed "(Cover)" or
// "[Acoustic Cover]", and the phrases "cover of", "cover by", "cover version"
// and "originally by". The original artist is only taken where the title
// cannot mean anything else: "originally by X", "cover of … by X" and
// "(X cover)". "Cover of X" alone names the song, and "cover by X" names
// whoever played the cover, so neither is read as the original artist.

/// Words that make a bracketed "cover" about something other than a
/// recording of the song: "(Cover Art)", "(Album cover photo)".
const NOT_A_COVER: &[&str] = &[
    "art",
    "artwork",
    "photo",
    "photos",
    "picture",
    "image",
    "thumbnail",
    "reaction",
    "review",
    "tutorial",
    "lesson",
    "tabs",
];

/// Ways of playing a song, which say nothing about whose it is: the words
/// before "cover" in "(Piano Cover)" name no artist.
const COVER_STYLES: &[&str] = &[
    "acoustic",
    "cappella",
    "banjo",
    "bass",
    "blues",
    "cello",
    "chill",
    "choir",
    "drum",
    "drums",
    "duo",
    "electric",
    "flute",
    "full",
    "guitar",
    "harp",
    "harpsichord",
    "jazz",
    "karaoke",
    "live",
    "lofi",
    "male",
    "female",
    "metal",
    "orchestral",
    "organ",
    "piano",
    "pop",
    "rock",
    "sax",
    "saxophone",
    "solo",
    "string",
    "strings",
    "synth",
    "trio",
    "trumpet",
    "ukulele",
    "unplugged",
    "violin",
    "vocal",
    "vocals",
];

/// Words that stand in for a name rather than being one.
const NOT_A_NAME: &[&str] = &[
    "song", "songs", "track", "tracks", "original", "artist", "band", "version", "versions",
    "tribute", "style", "medley", "mix", "edit", "demo", "me", "you", "it", "him", "her", "them",
    "us", "this", "that", "these", "those", "mine", "yours",
];

/// The phrases that mark a cover anywhere in a title.
static COVER_PHRASE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\bcover(?:s|ed)?\s+(?:of|by|de)\b|\bcover\s+version\b|\boriginally\s+(?:performed\s+|recorded\s+)?by\b",
    )
    .expect("valid regex")
});

/// "originally by", "originally performed by": whoever is named next made
/// the original.
static ORIGINALLY_BY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\boriginally\s+(?:performed\s+|recorded\s+)?by\b").expect("valid regex")
});

/// "cover of … by": the "by" of the song's own credit.
static COVER_OF_BY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bcover(?:s|ed)?\s+of\b[^()\[\]{}|]{0,120}?\bby\b").expect("valid regex")
});

/// A group that ends in the word "cover": "(The Beatles cover)".
static TRAILING_COVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bcover(?:s)?[\s!.)\]]*$").expect("valid regex"));

/// The letters and digits of a text, lower-cased, as words.
fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

/// The inside of every bracket group in a title, in order.
fn bracket_groups(title: &str) -> impl Iterator<Item = &str> {
    BRACKET_GROUP.find_iter(title).map(|group| {
        let text = group.as_str();
        // The brackets may take more than one byte each, as the CJK ones do.
        let open = text.chars().next().map_or(0, char::len_utf8);
        let close = text.chars().next_back().map_or(0, char::len_utf8);
        &text[open..text.len() - close]
    })
}

/// The name a title gives after "originally by" or "cover of … by", up to
/// the next bracket, pipe or dash that separates names from the rest.
fn name_after(text: &str) -> Option<String> {
    const STOPS: &[char] = &[
        '|', '(', ')', '[', ']', '{', '}', '（', '）', '「', '」', '『', '』', '【', '】', '〈',
        '〉', '《', '》', '〔', '〕',
    ];
    let mut end = text
        .find(|c: char| STOPS.contains(&c))
        .unwrap_or(text.len());
    // " - " ends a name; "AC/DC" and "Jay-Z" do not.
    for dash in [" - ", " – ", " — "] {
        if let Some(at) = text[..end].find(dash) {
            end = at;
        }
    }
    let name = collapse_ws(
        text[..end]
            .trim()
            .trim_end_matches(['.', ',', ';', ':', '!', '?', '-', '–', '—']),
    );
    let name_words = words(&name);
    if name_words.is_empty()
        || name_words.len() > 6
        || name_words
            .iter()
            .all(|w| w.chars().all(|c| c.is_ascii_digit()))
        || name_words.iter().any(|w| NOT_A_NAME.contains(&w.as_str()))
    {
        return None;
    }
    Some(name)
}

/// What a video's title says about the track being a cover.
pub fn detect_cover(title: &str) -> CoverMark {
    let mut mark = CoverMark::default();
    for group in bracket_groups(title) {
        let group_words = words(group);
        if !group_words.iter().any(|w| w == "cover" || w == "covers") {
            continue;
        }
        if group_words
            .iter()
            .any(|w| NOT_A_COVER.contains(&w.as_str()))
        {
            continue;
        }
        mark.is_cover = true;
        if mark.original_artist.is_empty() {
            mark.original_artist = artist_before_cover(group).unwrap_or_default();
        }
    }
    if COVER_PHRASE.is_match(title) {
        mark.is_cover = true;
    }
    if mark.original_artist.is_empty() {
        let named = ORIGINALLY_BY
            .find(title)
            .or_else(|| COVER_OF_BY.find(title))
            .and_then(|found| name_after(&title[found.end()..]));
        mark.original_artist = named.unwrap_or_default();
    }
    mark
}

/// "(The Beatles cover)" names the artist the song was by; "(Piano Cover)"
/// names only how it is played, and "(cover by The Beatles)" names the
/// cover's own player.
fn artist_before_cover(group: &str) -> Option<String> {
    let head = TRAILING_COVER.replace(group, "");
    let name = collapse_ws(head.trim());
    let name_words = words(&name);
    if name_words.is_empty()
        || name_words.len() > 4
        || name_words.iter().any(|w| {
            w == "cover"
                || w == "covers"
                || COVER_STYLES.contains(&w.as_str())
                || NOT_A_NAME.contains(&w.as_str())
                || NOT_A_COVER.contains(&w.as_str())
        })
    {
        return None;
    }
    Some(name)
}

/// The mark a download is given: what the video's own title says, which
/// keeps the decorations that were cleaned off the track's, and what the
/// title the track is tagged with says.
pub fn cover_mark(video_title: &str, track_title: &str) -> CoverMark {
    detect_cover(video_title).merged(&detect_cover(track_title))
}

/// What the titles say about the track being a cover, for whoever is about
/// to download it. `None` when neither marks it as one.
pub fn cover_hint(video_title: &str, track_title: &str) -> Option<CoverHint> {
    let mark = cover_mark(video_title, track_title);
    mark.is_cover.then(|| CoverHint {
        original_artist: Some(mark.original_artist).filter(|artist| !artist.is_empty()),
    })
}

/// Whom a song was originally by, going by the videos YouTube finds for its
/// title: each result's artist, as its title or channel names it. Results
/// naming the same artist are counted together, and the ones named most
/// often come first, in the order YouTube listed them among equals. A
/// result that is a cover itself is no evidence of its own artist, only of
/// the original artist its title names, when it names one.
pub fn original_artist_candidates(info: &Value, max: usize) -> Vec<OriginalArtistCandidate> {
    let mut found: Vec<(String, OriginalArtistCandidate, usize)> = Vec::new();
    for entry in info
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(title) = text(entry, "title") else {
            continue;
        };
        let channel = ["channel", "uploader", "creator"]
            .iter()
            .find_map(|key| text(entry, key))
            .unwrap_or_default();
        let mark = detect_cover(title);
        let is_cover = mark.is_cover;
        let artist = if is_cover {
            mark.original_artist
        } else {
            split_artist_title(title, channel)
                .map(|(artist, _)| artist)
                // A search result whose channel is not known, or does not
                // agree, still names its artist before the song more often
                // than not.
                .or_else(|| artist_before_dash(title))
                .unwrap_or_else(|| artist_of_channel(channel))
        };
        let channel = if is_cover { "" } else { channel };
        let key = squish(&artist);
        if key.is_empty() {
            continue;
        }
        if let Some(at) = found.iter().position(|(seen, _, _)| *seen == key) {
            found[at].2 += 1;
            continue;
        }
        found.push((
            key,
            OriginalArtistCandidate {
                artist,
                title: title.to_string(),
                channel: (!channel.is_empty()).then(|| channel.to_string()),
            },
            1,
        ));
    }
    // A stable sort: among equals, YouTube's order stands.
    found.sort_by_key(|a| std::cmp::Reverse(a.2));
    found
        .into_iter()
        .take(max)
        .map(|(_, candidate, _)| candidate)
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn strips_promotional_brackets() {
        assert_eq!(clean_title("Song (Official Video)"), "Song");
        assert_eq!(clean_title("Song [Official Music Video] [4K]"), "Song");
        assert_eq!(clean_title("Song (Lyrics)"), "Song");
        assert_eq!(clean_title("Song (Official Lyric Video)"), "Song");
        assert_eq!(clean_title("Song [Audio]"), "Song");
        assert_eq!(clean_title("Song (HD)"), "Song");
        assert_eq!(clean_title("Song (Official Video) - ",), "Song");
        assert_eq!(clean_title(" Song   (HQ)   "), "Song");
    }

    #[test]
    fn strips_covers_remasters_and_subtitles_in_any_bracket() {
        assert_eq!(clean_title("Song [Cover]"), "Song");
        assert_eq!(clean_title("Song「Cover」"), "Song");
        assert_eq!(clean_title("【Cover】Song"), "Song");
        assert_eq!(clean_title("Song（Official Video）"), "Song");
        assert_eq!(clean_title("Song 『Cover』"), "Song");
        assert_eq!(clean_title("Song [4K Remaster]"), "Song");
        assert_eq!(clean_title("Song (Remastered 2009)"), "Song");
        assert_eq!(clean_title("Song (Official Video) (1080p, 60 FPS)"), "Song");
        assert_eq!(clean_title("Song (Sub Español)"), "Song");
        assert_eq!(clean_title("Song (Legendado)"), "Song");
        assert_eq!(clean_title("Song (Lyrics/Tradução)"), "Song");
        assert_eq!(clean_title("Song (M/V)"), "Song");
        assert_eq!(clean_title("Song (Official MV)"), "Song");
    }

    #[test]
    fn strips_them_in_capitals_too() {
        assert_eq!(clean_title("Song (SUB ESPAÑOL)"), "Song");
        assert_eq!(clean_title("Song [LEGENDADO]"), "Song");
        assert_eq!(clean_title("Song (TRADUÇÃO)"), "Song");
        assert_eq!(clean_title("Song [COVER]"), "Song");
    }

    #[test]
    fn keeps_a_title_that_is_only_decorations() {
        assert_eq!(clean_title("「Cover」"), "「Cover」");
        assert_eq!(clean_title("[Official Video]"), "[Official Video]");
    }

    #[test]
    fn keeps_meaningful_brackets() {
        assert_eq!(
            clean_title("Song (Live at Wembley)"),
            "Song (Live at Wembley)"
        );
        assert_eq!(clean_title("Song (feat. Someone)"), "Song (feat. Someone)");
        assert_eq!(clean_title("Song (Acoustic)"), "Song (Acoustic)");
        assert_eq!(
            clean_title("Song (Slowed + Reverb)"),
            "Song (Slowed + Reverb)"
        );
        assert_eq!(
            clean_title("Song (Spanish Version)"),
            "Song (Spanish Version)"
        );
        assert_eq!(clean_title("Song (Karaoke)"), "Song (Karaoke)");
        assert_eq!(clean_title("Song (Instrumental)"), "Song (Instrumental)");
        assert_eq!(clean_title("Song (8D Audio)"), "Song (8D Audio)");
        assert_eq!(
            clean_title("YOASOBI「アイドル」(Official Video)"),
            "YOASOBI「アイドル」"
        );
        assert_eq!(clean_title("Bohemian Rhapsody"), "Bohemian Rhapsody");
    }

    #[test]
    fn splits_artist_and_title_when_the_channel_agrees() {
        let split = split_artist_title("Rick Astley - Never Gonna Give You Up", "Rick Astley");
        assert_eq!(
            split,
            Some(("Rick Astley".into(), "Never Gonna Give You Up".into()))
        );

        let split = split_artist_title("AC/DC - Thunderstruck (Live)", "AC/DC Official");
        assert_eq!(split, Some(("AC/DC".into(), "Thunderstruck (Live)".into())));

        let split = split_artist_title("Artist - Song (Official Video)", "artist");
        assert_eq!(split, Some(("Artist".into(), "Song".into())));

        let split = split_artist_title(
            "Rick Astley - Never Gonna Give You Up (Official Video) [4K Remaster]",
            "Rick Astley",
        );
        assert_eq!(
            split,
            Some(("Rick Astley".into(), "Never Gonna Give You Up".into()))
        );
    }

    #[test]
    fn does_not_split_unrelated_titles() {
        assert_eq!(
            split_artist_title("Top 10 Songs - Number 4", "Some Channel"),
            None
        );
        assert_eq!(split_artist_title("Mix - NCS", "NoCopyrightSounds"), None);
        assert_eq!(split_artist_title("Song without dashes", "Channel"), None);
        assert_eq!(
            split_artist_title("Ab - Song", "Abbreviation Channel"),
            None
        );
    }

    #[test]
    fn prefers_explicit_metadata_from_youtube_music() {
        let info = json!({
            "title": "Queen - Bohemian Rhapsody (Official Video Remastered)",
            "uploader": "Queen Official",
            "track": "Bohemian Rhapsody",
            "artist": "Queen",
            "album": "A Night At The Opera",
            "album_artist": "Queen",
            "track_number": "11/12",
            "release_year": 1975,
            "genre": "Rock"
        });
        let track = track_from_info(&info);
        assert_eq!(track.title, "Bohemian Rhapsody");
        assert_eq!(track.artist, "Queen");
        assert_eq!(track.album, "A Night At The Opera");
        assert_eq!(track.album_artist, "Queen");
        assert_eq!(track.track_number, Some(11));
        assert_eq!(track.year, Some(1975));
        assert_eq!(track.genre, "Rock");
    }

    #[test]
    fn falls_back_to_title_parsing_and_channel_for_plain_videos() {
        let info = json!({
            "title": "Small Artist - Demo Song (Official Audio)",
            "uploader": "Small Artist",
            "upload_date": "20210315"
        });
        let track = track_from_info(&info);
        assert_eq!(track.title, "Demo Song");
        assert_eq!(track.artist, "Small Artist");
        assert_eq!(track.album, "");
        assert_eq!(track.track_number, None);
        assert_eq!(track.year, Some(2021));
    }

    #[test]
    fn uses_the_channel_when_the_title_does_not_name_it() {
        let info = json!({ "title": "Some cover", "channel": "Cover Channel" });
        let track = track_from_info(&info);
        assert_eq!(track.title, "Some cover");
        assert_eq!(track.artist, "Cover Channel");

        let info = json!({ "title": "Untitled" });
        assert_eq!(track_from_info(&info).artist, TrackMeta::UNKNOWN_ARTIST);
    }

    #[test]
    fn release_date_takes_four_digits() {
        let info = json!({ "release_date": "1987-11-26" });
        assert_eq!(year(&info), Some(1987));
        // The year it was released rather than the year it was put online.
        let info = json!({ "release_date": "1987-11-26", "upload_date": "20210315" });
        assert_eq!(year(&info), Some(1987));
        // The year SoundCloud says comes before either date.
        let info =
            json!({ "release_year": 1999, "release_date": "20030602", "upload_date": "20210315" });
        assert_eq!(year(&info), Some(1999));
        let info = json!({});
        assert_eq!(year(&info), None);
    }

    #[test]
    fn track_probe_collects_display_fields() {
        let info = json!({
            "id": "dQw4w9WgXcQ",
            "title": "Rick Astley - Never Gonna Give You Up (Official Video)",
            "uploader": "Rick Astley",
            "duration": 212.6,
            "thumbnail": "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg"
        });
        let probe = track_probe(&info, "https://youtu.be/dQw4w9WgXcQ");
        let ProbeResult::Track {
            video_id,
            duration_sec,
            thumbnail,
            track,
            playlist,
            ..
        } = probe
        else {
            panic!("expected a track");
        };
        assert_eq!(video_id, "dQw4w9WgXcQ");
        assert_eq!(duration_sec, Some(213));
        assert!(thumbnail.unwrap().starts_with("https://i.ytimg.com/"));
        assert_eq!(track.title, "Never Gonna Give You Up");
        // The video alone was asked for; the playlist beside it, if any, is attached elsewhere.
        assert!(playlist.is_none());
    }

    #[test]
    fn playlist_probe_reads_flat_entries_and_caps_them() {
        let info = json!({
            "title": "My playlist",
            "playlist_count": 3,
            "entries": [
                { "id": "aaa", "title": "First", "uploader": "A", "duration": 100 },
                { "id": "bbb", "url": "https://www.youtube.com/watch?v=bbb", "title": "Second", "duration": null },
                null,
                { "title": "no id" }
            ]
        });
        let playlist = playlist_from_info(&info, "https://www.youtube.com/playlist?list=X", 1);
        assert_eq!(playlist.count, 3);
        assert!(playlist.truncated);
        assert_eq!(playlist.entries.len(), 1);
        assert_eq!(
            playlist.entries[0].url,
            "https://www.youtube.com/watch?v=aaa"
        );
        assert_eq!(playlist.entries[0].duration_sec, Some(100));
    }

    /// What yt-dlp said of a track on SoundCloud on 2026-12-23, as it says it
    /// of any track that can be had without signing in: the fields Ritsu
    /// reads, and nothing of the rest.
    fn soundcloud_track() -> serde_json::Value {
        json!({
            "id": "293",
            "extractor_key": "Soundcloud",
            "webpage_url": "https://soundcloud.com/forss/flickermood",
            "title": "Flickermood",
            "track": "Flickermood",
            "uploader": "Forss",
            "artist": "Forss",
            "artists": ["Forss"],
            "genre": "Electronic",
            "genres": ["Electronic"],
            "release_year": 2003,
            "release_timestamp": 1054512000,
            "timestamp": 1190472346,
            "upload_date": "20070922",
            "release_date": "20030602",
            "duration": 213.886,
            "thumbnail": "https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg",
            "formats": [
                { "format_id": "hls_aac_96k", "ext": "m4a", "protocol": "m3u8_native", "abr": 96 },
                { "format_id": "hls_aac_160k", "ext": "m4a", "protocol": "m3u8_native", "abr": 160 }
            ]
        })
    }

    /// A track as a set's listing names it once it has looked it up: at a
    /// stream where the address is otherwise, and on the set, which is its
    /// album.
    fn on_the_set(mut track: serde_json::Value) -> serde_json::Value {
        track["album"] = json!("Soulhack");
        track["album_artist"] = json!("Forss");
        track["url"] = json!(
            "https://playback.media-streaming.soundcloud.cloud/aac_160k/playlist.m3u8?Policy=x"
        );
        track
    }

    /// Tracks of a set as yt-dlp lists them, with the place it keeps for one
    /// it could not read.
    fn soundcloud_set() -> serde_json::Value {
        let mut ports = soundcloud_track();
        ports["id"] = json!("290");
        ports["webpage_url"] = json!("https://soundcloud.com/forss/city-ports");
        ports["title"] = json!("City Ports");
        ports["track"] = json!("City Ports");
        ports["duration"] = json!(142.233);
        json!({
            "id": "18",
            "extractor_key": "SoundcloudSet",
            "webpage_url": "https://soundcloud.com/forss/sets/soulhack",
            "title": "Soulhack",
            "playlist_count": 3,
            "album_type": "album",
            "entries": [on_the_set(soundcloud_track()), null, on_the_set(ports)]
        })
    }

    /// What SoundCloud gives of a track that needs Go+: 30 seconds, in names
    /// that end so.
    fn preview() -> serde_json::Value {
        json!({
            "id": "2248160819",
            "webpage_url": "https://soundcloud.com/gorillaz/the-hardest-thing-feat-tony",
            "title": "The Hardest Thing (feat. Tony Allen)",
            "track": "The Hardest Thing (feat. Tony Allen)",
            "uploader": "Gorillaz",
            "artist": "Gorillaz",
            "artists": ["Gorillaz"],
            "album": "The Mountain",
            "album_artist": "Gorillaz",
            "duration": 30.0,
            "formats": [
                { "format_id": "hls_mp3_1_0_preview" },
                { "format_id": "http_mp3_1_0_preview" }
            ]
        })
    }

    #[test]
    fn a_soundcloud_track_is_tagged_from_what_soundcloud_says_of_it() {
        let info = soundcloud_track();
        let probe = track_probe(
            &info,
            "https://m.soundcloud.com/forss/flickermood/?in=forss/sets/soulhack",
        );
        let ProbeResult::Track {
            url,
            video_id,
            title,
            duration_sec,
            thumbnail,
            channel,
            track,
            ..
        } = probe
        else {
            panic!("expected a track");
        };
        // At its own address, whichever spelling was asked for.
        assert_eq!(url, "https://soundcloud.com/forss/flickermood");
        assert_eq!(video_id, "293");
        assert_eq!(title, "Flickermood");
        assert_eq!(duration_sec, Some(214));
        assert_eq!(
            thumbnail.as_deref(),
            Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg")
        );
        assert_eq!(channel.as_deref(), Some("Forss"));
        assert_eq!(track.title, "Flickermood");
        // Whoever published it, else whoever uploaded it.
        assert_eq!(track.artist, "Forss");
        // The year its release came out, read from its date; and the genre
        // SoundCloud files it under. A track says nothing of an album.
        assert_eq!(track.year, Some(2003));
        assert_eq!(track.genre, "Electronic");
        assert_eq!(track.album, "");
        assert_eq!(track.album_artist, "");

        // A page named with the marks of a share on it is still spelled out.
        assert_eq!(
            address_of(
                &json!({ "webpage_url": "https://m.soundcloud.com/forss/flickermood/?utm_source=clipboard" }),
                "https://soundcloud.com/forss/flickermood"
            ),
            "https://soundcloud.com/forss/flickermood"
        );

        // Anywhere else the link is kept as it was asked for.
        assert_eq!(
            address_of(
                &json!({ "webpage_url": "https://www.youtube.com/watch?v=abc" }),
                "https://youtu.be/abc"
            ),
            "https://youtu.be/abc"
        );

        // A track asked about through a short link is at the address
        // SoundCloud answered with, not at the short one.
        let said = |page: &str| json!({ "webpage_url": page });
        assert_eq!(
            address_of(
                &said("https://soundcloud.com/forss/flickermood"),
                "https://on.soundcloud.com/qdzBWHKcafdYwHWW7"
            ),
            "https://soundcloud.com/forss/flickermood"
        );

        // A private track asked for by its secret link keeps the token when
        // SoundCloud's own address for it carries none, without which the
        // track could not be reached again; when it carries one, that
        // address is the one kept.
        assert_eq!(
            address_of(
                &said("https://soundcloud.com/forss/flickermood"),
                "https://m.soundcloud.com/forss/flickermood/s-VnXgH/"
            ),
            "https://soundcloud.com/forss/flickermood/s-VnXgH"
        );
        assert_eq!(
            address_of(
                &said("https://soundcloud.com/forss/flickermood/s-NEW"),
                "https://soundcloud.com/forss/flickermood/s-OLD?utm_source=clipboard"
            ),
            "https://soundcloud.com/forss/flickermood/s-NEW"
        );
    }

    #[test]
    fn a_soundcloud_track_without_a_release_date_takes_its_upload_year() {
        let mut info = soundcloud_track();
        for said in ["release_year", "release_timestamp", "release_date"] {
            info.as_object_mut().unwrap().remove(said);
        }
        info["upload_date"] = json!("20261201");
        info["timestamp"] = json!(1764547200);
        assert_eq!(track_from_info(&info).year, Some(2026));
    }

    #[test]
    fn a_track_name_that_repeats_the_title_leaves_the_title_to_be_read() {
        // SoundCloud's "track" is its title over again, so a title that names
        // the artist is read as artist and song.
        let mut info = soundcloud_track();
        info["title"] = json!("Forss - Flickermood");
        info["track"] = json!("Forss - Flickermood");
        for said in ["artist", "artists"] {
            info.as_object_mut().unwrap().remove(said);
        }
        let track = track_from_info(&info);
        assert_eq!(track.artist, "Forss");
        assert_eq!(track.title, "Flickermood");

        // A name of the track's own, as YouTube Music gives, still wins.
        info["track"] = json!("Flickermood");
        assert_eq!(track_from_info(&info).title, "Flickermood");
        info["title"] = json!("Flickermood (Official Video)");
        assert_eq!(track_from_info(&info).title, "Flickermood");
    }

    #[test]
    fn the_artists_yt_dlp_lists_are_each_an_artist() {
        let artists = |artists: serde_json::Value| {
            let mut info = json!({ "title": "Song", "uploader": "Uploader" });
            info["artists"] = artists;
            track_from_info(&info).artist
        };
        assert_eq!(artists(json!(["A", "B"])), "A; B");
        // What a publisher writes in one line stays one name: a comma by
        // itself separates nothing.
        assert_eq!(
            artists(json!(["Taylor Swift, LP Giobbi"])),
            "Taylor Swift, LP Giobbi"
        );
        // Without the list, the comma yt-dlp swaps for a full-width one
        // inside a name is the name's own.
        let info =
            json!({ "title": "Song", "uploader": "Uploader", "artist": "Earth， Wind & Fire" });
        assert_eq!(track_from_info(&info).artist, "Earth, Wind & Fire");
        // Nobody named: whoever uploaded it.
        let info = json!({ "title": "Song", "uploader": "Forss" });
        assert_eq!(track_from_info(&info).artist, "Forss");
        // A list with nothing in it names nobody either.
        assert_eq!(artists(json!([])), "Uploader");
    }

    #[test]
    fn a_soundcloud_picture_is_taken_only_when_it_is_artwork() {
        let mut info = soundcloud_track();
        // yt-dlp names the uploader's avatar when a track has no artwork.
        info["thumbnail"] = json!("https://i1.sndcdn.com/avatars-000067273316-smsiqx-original.jpg");
        let ProbeResult::Track { thumbnail, .. } =
            track_probe(&info, "https://soundcloud.com/forss/flickermood")
        else {
            panic!("expected a track");
        };
        assert_eq!(thumbnail, None);

        // An answer that says where the page is, and not which extractor read
        // it, is known for SoundCloud's by that address.
        let mut at = soundcloud_track();
        at.as_object_mut().unwrap().remove("extractor_key");
        at["thumbnail"] = json!("https://i1.sndcdn.com/avatars-000067273316-smsiqx-original.jpg");
        let ProbeResult::Track { thumbnail, .. } =
            track_probe(&at, "https://soundcloud.com/forss/flickermood")
        else {
            panic!("expected a track");
        };
        assert_eq!(thumbnail, None);

        // The other way round: said by the extractor that read it, with no page named.
        let mut by_name = soundcloud_track();
        by_name.as_object_mut().unwrap().remove("webpage_url");
        by_name["thumbnail"] =
            json!("https://i1.sndcdn.com/avatars-000067273316-smsiqx-original.jpg");
        let ProbeResult::Track { thumbnail, .. } =
            track_probe(&by_name, "https://soundcloud.com/forss/flickermood")
        else {
            panic!("expected a track");
        };
        assert_eq!(thumbnail, None);

        // Anywhere else the picture is shown as yt-dlp names it.
        let video = json!({
            "title": "Song",
            "uploader": "Uploader",
            "thumbnail": "https://i.ytimg.com/vi/abc/maxresdefault.jpg"
        });
        let ProbeResult::Track { thumbnail, .. } = track_probe(&video, "https://youtu.be/abc")
        else {
            panic!("expected a track");
        };
        assert_eq!(
            thumbnail.as_deref(),
            Some("https://i.ytimg.com/vi/abc/maxresdefault.jpg")
        );
    }

    #[test]
    fn a_soundcloud_track_that_offers_only_a_preview_is_refused() {
        let mut info = soundcloud_track();
        info["formats"] = preview()["formats"].clone();
        let error = check_soundcloud_track(&info).unwrap_err();
        assert_eq!(error.message, PREVIEW_TRACK);

        // A preview beside the whole of it is no obstacle.
        info["formats"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "format_id": "hls_aac_160k" }));
        assert!(check_soundcloud_track(&info).is_ok());

        // Only SoundCloud's formats are read for it, and an answer that names
        // none, or an empty list, says nothing of previews.
        assert!(
            check_soundcloud_track(&json!({ "extractor_key": "Soundcloud", "formats": [] }))
                .is_ok()
        );
        assert!(check_soundcloud_track(&json!({
            "extractor_key": "Youtube",
            "formats": [{ "format_id": "http_mp3_1_0_preview" }]
        }))
        .is_ok());
        assert!(check_soundcloud_track(&json!({ "extractor_key": "Soundcloud" })).is_ok());
    }

    #[test]
    fn a_soundcloud_set_is_read_track_by_track() {
        let set = set_from_info(
            &soundcloud_set(),
            "https://m.soundcloud.com/forss/sets/soulhack/",
            500,
        )
        .unwrap();
        assert_eq!(set.url, "https://soundcloud.com/forss/sets/soulhack");
        assert_eq!(set.title, "Soulhack");
        assert_eq!(set.count, 3);
        assert!(!set.truncated);
        assert_eq!(set.entries.len(), 3);
        // What SoundCloud calls the set, for a form to treat it as an album;
        // a word Ritsu does not know is left out, and the address decides.
        assert_eq!(set.album_type.as_deref(), Some("album"));
        for (said, known) in [
            ("ep", Some("ep")),
            ("playlist", Some("playlist")),
            ("compilation", None),
            ("", None),
        ] {
            let mut other = soundcloud_set();
            other["album_type"] = json!(said);
            let other =
                set_from_info(&other, "https://soundcloud.com/forss/sets/soulhack", 500).unwrap();
            assert_eq!(other.album_type.as_deref(), known, "{said}");
        }
        let flickermood = &set.entries[0];
        // At its own address, and not at the stream the listing names.
        assert_eq!(flickermood.url, "https://soundcloud.com/forss/flickermood");
        assert_eq!(flickermood.title, "Flickermood");
        assert_eq!(flickermood.channel.as_deref(), Some("Forss"));
        assert_eq!(flickermood.duration_sec, Some(214));
        assert_eq!(flickermood.track.title, "Flickermood");
        assert_eq!(flickermood.track.artist, "Forss");
        // On the set, which is the album, and by whoever uploaded it.
        assert_eq!(flickermood.track.album, "Soulhack");
        assert_eq!(flickermood.track.album_artist, "Forss");
        assert_eq!(flickermood.track.year, Some(2003));
        assert_eq!(flickermood.track.genre, "Electronic");
        assert_eq!(
            flickermood.thumbnail.as_deref(),
            Some("https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg")
        );
        assert!(flickermood.is_available());
        // A track yt-dlp could not read keeps its place, and says so.
        let unsaid = &set.entries[1];
        assert!(!unsaid.is_available());
        assert_eq!(unsaid.unavailable_reason.as_deref(), Some(UNREADABLE));
        assert!(unsaid.url.is_empty());
        assert_eq!(set.entries[2].title, "City Ports");

        // A listing that says nothing of where a track's page is, as one
        // that names SoundCloud's API or a stream in its place, has nothing
        // to come back to: the track keeps its place and says it cannot be
        // had, whatever else the listing says of it.
        let mut bare = soundcloud_set();
        bare["entries"][1] = json!({ "id": "293", "title": "Flickermood" });
        bare["entries"][2] = json!({
            "id": "290",
            "url": "https://api.soundcloud.com/tracks/290?secret_token=s-VnXgH",
            "title": "City Ports"
        });
        let listed =
            set_from_info(&bare, "https://soundcloud.com/forss/sets/soulhack", 500).unwrap();
        assert!(listed.entries[0].is_available());
        for unsaid in &listed.entries[1..] {
            assert!(!unsaid.is_available());
            assert_eq!(unsaid.unavailable_reason.as_deref(), Some(UNREADABLE));
            assert!(unsaid.url.is_empty());
        }
    }

    #[test]
    fn a_preview_among_a_set_s_tracks_is_marked_and_the_rest_kept() {
        let mut listed = soundcloud_set();
        listed["entries"][1] = preview();
        let set =
            set_from_info(&listed, "https://soundcloud.com/forss/sets/soulhack", 500).unwrap();
        assert_eq!(set.entries.len(), 3);
        assert!(set.entries[0].is_available());
        assert_eq!(
            set.entries[1].unavailable_reason.as_deref(),
            Some(PREVIEW_TRACK)
        );
        assert!(!set.entries[1].is_available());
        assert!(set.entries[2].is_available());
    }

    #[test]
    fn a_set_whose_tracks_can_none_of_them_be_had_is_refused() {
        let url = "https://soundcloud.com/gorillaz/sets/the-mountain-442495695";
        let mut listed = soundcloud_set();
        listed["entries"] = json!([preview(), preview()]);
        let error = set_from_info(&listed, url, 500).unwrap_err();
        assert_eq!(error.message, PREVIEW_SET);

        listed["entries"] = json!([null, null]);
        let error = set_from_info(&listed, url, 500).unwrap_err();
        assert_eq!(error.message, UNREADABLE);

        // Of those, a preview is the more helpful thing to say.
        listed["entries"] = json!([preview(), null]);
        assert_eq!(
            set_from_info(&listed, url, 500).unwrap_err().message,
            PREVIEW_SET
        );

        // A set with nothing in it is not one that could not be read.
        listed["entries"] = json!([]);
        assert!(set_from_info(&listed, url, 500).is_ok());
    }

    #[test]
    fn a_set_beyond_what_is_read_says_how_many_tracks_it_has() {
        let url = "https://soundcloud.com/forss/sets/soulhack";
        let mut listed = soundcloud_set();
        listed["playlist_count"] = json!(73);
        let set = set_from_info(&listed, url, 500).unwrap();
        assert_eq!(set.count, 73);
        assert!(set.truncated);

        // Read only in part, the rest are still counted.
        let part = set_from_info(&soundcloud_set(), url, 2).unwrap();
        assert_eq!(part.entries.len(), 2);
        assert_eq!(part.count, 3);
        assert!(part.truncated);

        // A listing that says nothing of how many tracks the set has is taken
        // to have the ones it lists.
        let mut unsaid = soundcloud_set();
        unsaid.as_object_mut().unwrap().remove("playlist_count");
        let whole = set_from_info(&unsaid, url, 500).unwrap();
        assert_eq!(whole.count, 3);
        assert!(!whole.truncated);
    }

    fn listed(title: &str, channel: Option<&str>) -> PlaylistEntry {
        PlaylistEntry {
            url: "https://youtu.be/x".into(),
            title: title.into(),
            channel: channel.map(str::to_string),
            duration_sec: None,
            track: TrackMeta::pending(),
            cover: None,
            thumbnail: None,
            unavailable_reason: None,
        }
    }

    #[test]
    fn provisional_tags_come_from_the_title_and_the_channel() {
        let tags = |title: &str, channel: Option<&str>| {
            let tags = provisional(&listed(title, channel));
            (tags.artist.clone(), tags.title.clone())
        };
        // "Artist - Song" when the channel agrees on the artist, decorations
        // gone, and whoever is featured among the artists.
        assert_eq!(
            tags("Alohaii - Here We Go (feat. kyOresu) [MV]", Some("Alohaii")),
            ("Alohaii; kyOresu".into(), "Here We Go".into())
        );
        assert_eq!(
            tags(
                "Alohaii & Miori Celesta - Let Me Dance (Music Video)",
                Some("Alohaii")
            ),
            ("Alohaii & Miori Celesta".into(), "Let Me Dance".into())
        );
        // No artist in the title: the channel is the artist.
        assert_eq!(
            tags("Let Me Dance (Official Video)", Some("Alohaii")),
            ("Alohaii".into(), "Let Me Dance".into())
        );
        // YouTube's own channel for an artist is "Artist - Topic".
        assert_eq!(
            tags(
                "Rick Astley - Never Gonna Give You Up (Official Video)",
                Some("Rick Astley - Topic")
            ),
            ("Rick Astley".into(), "Never Gonna Give You Up".into())
        );
        assert_eq!(
            tags("Never Gonna Give You Up", Some("Rick Astley - Topic")),
            ("Rick Astley".into(), "Never Gonna Give You Up".into())
        );
        // Nothing to go by.
        assert_eq!(
            provisional(&listed("Song", None)).artist,
            TrackMeta::UNKNOWN_ARTIST
        );
        let tags = provisional(&listed("Song", Some("Someone")));
        assert_eq!(tags.album, "");
        assert!(tags.track_number.is_none() && tags.year.is_none());
    }

    #[test]
    fn a_listed_entry_carries_the_tags_to_check() {
        let info = json!({
            "title": "An album",
            "entries": [
                { "id": "aaa", "title": "Alohaii - Here We Go (feat. kyOresu) [MV]", "uploader": "Alohaii" }
            ]
        });
        let playlist = playlist_from_info(&info, "https://www.youtube.com/playlist?list=X", 25);
        assert!(playlist.entries[0].is_tagged());
        assert_eq!(playlist.entries[0].track.artist, "Alohaii; kyOresu");
        assert_eq!(playlist.entries[0].track.title, "Here We Go");
        // The video's own title is kept for display.
        assert_eq!(
            playlist.entries[0].title,
            "Alohaii - Here We Go (feat. kyOresu) [MV]"
        );
    }

    #[test]
    fn a_featured_artist_joins_the_artists_and_leaves_the_title() {
        let credit = |title: &str, artist: &str| with_featured(artist, title);
        // In brackets, in any spelling, and in any of the brackets.
        assert_eq!(
            credit("Here We Go (feat. kyOresu)", "Alohaii"),
            ("Alohaii; kyOresu".into(), "Here We Go".into())
        );
        assert_eq!(
            credit("Song [Featuring Someone]", "A"),
            ("A; Someone".into(), "Song".into())
        );
        assert_eq!(
            credit("Song (FT. Someone)", "A"),
            ("A; Someone".into(), "Song".into())
        );
        assert_eq!(
            credit("Song（feat. Someone）", "A"),
            ("A; Someone".into(), "Song".into())
        );
        // Outside brackets, up to the next bracket.
        assert_eq!(
            credit("Song feat. Someone", "A"),
            ("A; Someone".into(), "Song".into())
        );
        assert_eq!(
            credit("Song ft. Someone (Live)", "A"),
            ("A; Someone".into(), "Song (Live)".into())
        );
        // Several names in one credit.
        assert_eq!(
            credit("Song (feat. B, C & D)", "A"),
            ("A; B; C; D".into(), "Song".into())
        );
        // In the artist's own name, in brackets or out of them.
        assert_eq!(credit("Song", "A ft. B"), ("A; B".into(), "Song".into()));
        assert_eq!(
            credit("Song", "A (feat. B)"),
            ("A; B".into(), "Song".into())
        );
        // A word that ends a name credits nobody: Little Feat is a band,
        // however YouTube names its channel.
        assert_eq!(
            credit("Dixie Chicken", "Little Feat"),
            ("Little Feat".into(), "Dixie Chicken".into())
        );
        assert_eq!(
            provisional(&listed("Dixie Chicken", Some("Little Feat - Topic"))).artist,
            "Little Feat"
        );
        // A name credited twice inside the artist's own name is named once.
        assert_eq!(credit("Song", "A feat. A"), ("A".into(), "Song".into()));
        // In brackets, with a space before the word.
        assert_eq!(
            credit("Song ( feat. B)", "A"),
            ("A; B".into(), "Song".into())
        );
        // An artist twice named is named once.
        assert_eq!(credit("Song (feat. A)", "A"), ("A".into(), "Song".into()));
        // Every group that is a credit is taken; one that is not stays.
        assert_eq!(
            credit("Song (feat. A) (feat. B)", "Main"),
            ("Main; A; B".into(), "Song".into())
        );
        assert_eq!(
            credit("Song (feat. A) (Live)", "Main"),
            ("Main; A".into(), "Song (Live)".into())
        );
        // What would be left with nothing keeps its credit, and so does a
        // title whose bracket is never closed: where the names end cannot be told.
        assert_eq!(
            credit("— (feat. B)", "Main"),
            ("Main".into(), "— (feat. B)".into())
        );
        assert_eq!(
            credit("Song (feat. A", "Main"),
            ("Main".into(), "Song (feat. A".into())
        );
        assert_eq!(
            credit("Song（feat. A", "Main"),
            ("Main".into(), "Song（feat. A".into())
        );
        assert_eq!(
            credit("Song (Live] feat. A", "Main"),
            ("Main".into(), "Song (Live] feat. A".into())
        );
        // So is a word that lies inside a group without being a credit, which
        // is to say inside a bracket still open before it.
        assert_eq!(
            credit("Song (the feat. version)", "Main"),
            ("Main".into(), "Song (the feat. version)".into())
        );
        // So is one inside a bracket that is never closed, though a shorter
        // group in it closes.
        assert_eq!(
            credit("Song (feat. A (Live))", "Main"),
            ("Main".into(), "Song (feat. A (Live))".into())
        );

        // A bracket is closed by one of its kind wherever that lies, so a
        // credit after a group that holds another, or round one, is taken as
        // anywhere else.
        assert_eq!(
            credit("Song [Remix (Radio Edit)] feat. B", "Main"),
            ("Main; B".into(), "Song [Remix (Radio Edit)]".into())
        );
        assert_eq!(
            credit("Song (Live (2019)) feat. A", "Main"),
            ("Main; A".into(), "Song (Live (2019))".into())
        );
        // And after a group longer than any that is looked inside.
        let long = format!("Song ({}) feat. B", "Live at Wembley Stadium, ".repeat(5));
        assert_eq!(
            credit(&long, "Main"),
            ("Main; B".into(), long.replace(" feat. B", ""))
        );
        // A dash with a space on either side ends the names; "Jay-Z" does not.
        assert_eq!(
            credit("Song feat. B - Live at Wembley", "Main"),
            ("Main; B".into(), "Song - Live at Wembley".into())
        );
        assert_eq!(
            credit("Song ft. Jay-Z (Live)", "Main"),
            ("Main; Jay-Z".into(), "Song (Live)".into())
        );
        // A credit with a bracket of its own in it is not read, as where its
        // names end cannot be told.
        assert_eq!(
            credit("Song (feat. B [Remix])", "Main"),
            ("Main".into(), "Song (feat. B [Remix])".into())
        );

        // A word that starts the title names no one: "Featuring You" may be the song.
        assert_eq!(
            credit("Featuring You", "A"),
            ("A".into(), "Featuring You".into())
        );
        // Also when a bracket after the names would leave something of the title.
        assert_eq!(
            credit("Featuring You (Live)", "A"),
            ("A".into(), "Featuring You (Live)".into())
        );
        assert_eq!(
            credit("(feat. A) Song", "A"),
            ("A".into(), "(feat. A) Song".into())
        );
        // A comma or an ampersand alone is part of a name.
        assert_eq!(
            credit("Song", "Earth, Wind & Fire"),
            ("Earth, Wind & Fire".into(), "Song".into())
        );
        assert_eq!(
            credit("Song (feat. B)", "Earth, Wind & Fire"),
            ("Earth, Wind & Fire; B".into(), "Song".into())
        );
        // YouTube Music's list between commas, once the title shows it is one.
        assert_eq!(
            credit("Song (feat. B)", "A, B"),
            ("A; B".into(), "Song".into())
        );
        // With no artist, the credit in the title is all that names anyone.
        assert_eq!(
            credit("Song (feat. B)", ""),
            ("".into(), "Song (feat. B)".into())
        );
        assert_eq!(
            credit("Song (feat. B)", TrackMeta::UNKNOWN_ARTIST),
            (TrackMeta::UNKNOWN_ARTIST.into(), "Song (feat. B)".into())
        );
    }

    #[test]
    fn a_bracketed_cover_marks_the_track() {
        for title in [
            "Song (Cover)",
            "Song [cover]",
            "Song (COVER)",
            "Song (Covers)",
            "Song (Acoustic Cover)",
            "Song (Piano cover) [4K]",
            "Song (Metal Cover) (Official Video)",
            "Song「Cover」",
            "Song (cover version)",
        ] {
            let mark = detect_cover(title);
            assert!(mark.is_cover, "{title} should be a cover");
            assert_eq!(mark.original_artist, "", "{title} names no artist");
        }
    }

    #[test]
    fn a_bare_cover_word_is_not_a_marker() {
        for title in [
            "Cover Me",
            "The Cover",
            "Song cover",
            "Song covers",
            "Cover",
            "Song (Cover Art)",
            "Song (Album cover photo)",
            "Song (cover reaction)",
            "Song (Guitar tabs)",
        ] {
            assert!(!detect_cover(title).is_cover, "{title} is not a cover");
        }
    }

    #[test]
    fn the_phrases_that_name_a_cover_mark_it() {
        for title in [
            "My cover of Yesterday",
            "Song (cover of Yesterday)",
            "Song - cover by Someone",
            "Song covered by Someone",
            "Song (cover de Yesterday)",
            "Song originally by The Beatles",
            "Song (originally performed by The Beatles)",
        ] {
            assert!(detect_cover(title).is_cover, "{title} should be a cover");
        }
    }

    #[test]
    fn the_original_artist_is_read_where_the_title_cannot_mean_anything_else() {
        let artist = |title: &str| detect_cover(title).original_artist;
        assert_eq!(artist("Song (originally by The Beatles)"), "The Beatles");
        assert_eq!(
            artist("Song - originally performed by The Beatles (Official Video)"),
            "The Beatles"
        );
        assert_eq!(
            artist("My cover of Yesterday by The Beatles"),
            "The Beatles"
        );
        assert_eq!(
            artist("Song (cover of 'Yesterday' by The Beatles) [4K]"),
            "The Beatles"
        );
        assert_eq!(artist("Song (The Beatles cover)"), "The Beatles");
        assert_eq!(artist("Song (Beatles cover) (Official Video)"), "Beatles");
        assert_eq!(artist("Song (originally by AC/DC)"), "AC/DC");
        assert_eq!(artist("Song (originally by Jay-Z)"), "Jay-Z");
        assert_eq!(
            artist("Song (originally by The Beatles | Official Audio)"),
            "The Beatles"
        );
    }

    #[test]
    fn an_ambiguous_or_missing_name_gives_no_original_artist() {
        let artist = |title: &str| detect_cover(title).original_artist;
        // "cover of X" names the song, "cover by X" the cover's own player.
        assert_eq!(artist("My cover of Bohemian Rhapsody"), "");
        assert_eq!(artist("Song (cover by Someone)"), "");
        assert_eq!(artist("Song (Cover)"), "");
        // How it is played, not whose it is.
        assert_eq!(artist("Song (Piano Cover)"), "");
        assert_eq!(artist("Song (Acoustic cover)"), "");
        assert_eq!(artist("Song (Full band cover)"), "");
        // Words that stand in for a name.
        assert_eq!(artist("Song (originally by the song's writer)"), "");
        assert_eq!(artist("Song (originally by)"), "");
        assert_eq!(artist("Song (cover of Yesterday by)"), "");
    }

    #[test]
    fn the_hint_is_what_either_title_says() {
        let named = |video: &str, track: &str| cover_hint(video, track);
        // The video's title keeps what was cleaned off the track's.
        assert_eq!(
            named("Alohaii - Here We Go (The Beatles cover)", "Here We Go"),
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        // A title typed by hand counts as much.
        assert_eq!(
            named("Alohaii - Here We Go", "Here We Go (Cover)"),
            Some(CoverHint {
                original_artist: None
            })
        );
        // Nothing said, nothing hinted.
        assert_eq!(named("Alohaii - Here We Go [MV]", "Here We Go"), None);
    }

    #[test]
    fn a_probe_says_when_the_video_is_a_cover() {
        let info = json!({
            "id": "abc123DEF-_",
            "title": "Alohaii - Here We Go (The Beatles cover)",
            "uploader": "Alohaii"
        });
        let ProbeResult::Track { cover, track, .. } = track_probe(&info, "https://youtu.be/abc")
        else {
            panic!("expected a track");
        };
        // A bracket that names an artist stays in the title; the hint is
        // worked out either way.
        assert_eq!(track.title, "Here We Go (The Beatles cover)");
        assert_eq!(
            cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );

        let info = json!({ "id": "dQw4w9WgXcQ", "title": "Rick Astley - Never Gonna Give You Up" });
        let ProbeResult::Track { cover, .. } = track_probe(&info, "https://youtu.be/dQw4w9WgXcQ")
        else {
            panic!("expected a track");
        };
        assert_eq!(cover, None);
    }

    #[test]
    fn a_listed_entry_says_when_its_video_is_a_cover() {
        let info = json!({
            "title": "An album",
            "entries": [
                { "id": "aaa", "title": "Alohaii - Here We Go (The Beatles cover)", "uploader": "Alohaii" },
                { "id": "bbb", "title": "Alohaii - Let Me Dance [MV]", "uploader": "Alohaii" }
            ]
        });
        let playlist = playlist_from_info(&info, "https://www.youtube.com/playlist?list=X", 25);
        assert_eq!(
            playlist.entries[0].cover,
            Some(CoverHint {
                original_artist: Some("The Beatles".into())
            })
        );
        assert_eq!(playlist.entries[1].cover, None);
    }

    #[test]
    fn original_artists_come_from_what_youtube_finds_for_a_title() {
        let info = json!({
            "entries": [
                { "title": "The Beatles - Here We Go (Official Video)", "channel": "The Beatles" },
                { "title": "Here We Go (Official Audio)", "channel": "The Beatles - Topic" },
                { "title": "Alohaii - Here We Go (The Beatles cover)", "channel": "Alohaii" },
                { "title": "Someone - Here We Go (Piano Cover)", "channel": "Someone" },
                { "title": "The Beatles - Here We Go (Live at Wembley)", "uploader": "The Beatles Official" },
                { "title": "The Beatles - Here We Go (Remastered 2009)" },
                { "title": "Here We Go (Originally by The Rolling Stones)", "channel": "A Covers Channel" },
                { "title": "[Private video]", "channel": null },
                { "title": null }
            ]
        });
        let found = original_artist_candidates(&info, 6);
        // Counted together under one name, the most often named first, with
        // YouTube's first result as the example; a cover that names nobody
        // says nothing, and an unreadable entry less still.
        assert_eq!(
            found.iter().map(|c| c.artist.as_str()).collect::<Vec<_>>(),
            ["The Beatles", "The Rolling Stones"]
        );
        assert_eq!(found[0].title, "The Beatles - Here We Go (Official Video)");
        assert_eq!(found[0].channel.as_deref(), Some("The Beatles"));
        // A cover's result names the original, and not the channel that played it.
        assert_eq!(found[1].channel, None);
        assert_eq!(original_artist_candidates(&info, 1).len(), 1);
        assert!(original_artist_candidates(&json!({ "entries": [] }), 6).is_empty());
        assert!(original_artist_candidates(&json!({}), 6).is_empty());
    }
}
