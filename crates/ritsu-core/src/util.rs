//! Small helpers with no home of their own.

use std::cmp::Ordering;
use std::path::{Component, Path};
use std::time::{SystemTime, UNIX_EPOCH};

use url::Url;

use crate::error::{Error, Result};

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Trims and collapses runs of whitespace, including line breaks.
pub fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for word in s.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Cuts a string to at most `max` characters, never splitting one.
pub fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    while out.ends_with([' ', '.', '-']) {
        out.pop();
    }
    out
}

fn strip_zeros(s: &str) -> &str {
    s.trim_start_matches('0')
}

/// Case-insensitive sort that orders "Track 2" before "Track 10".
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut ai, mut bi) = (0, 0);
    let lower_a: Vec<char> = a.to_lowercase().chars().collect();
    let lower_b: Vec<char> = b.to_lowercase().chars().collect();
    while ai < lower_a.len() && bi < lower_b.len() {
        let (ca, cb) = (lower_a[ai], lower_b[bi]);
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let start_a = ai;
            let start_b = bi;
            while ai < lower_a.len() && lower_a[ai].is_ascii_digit() {
                ai += 1;
            }
            while bi < lower_b.len() && lower_b[bi].is_ascii_digit() {
                bi += 1;
            }
            let num_a: String = lower_a[start_a..ai].iter().collect();
            let num_b: String = lower_b[start_b..bi].iter().collect();
            // Leading zeros do not matter, so compare by digit count first.
            let a = strip_zeros(&num_a);
            let b = strip_zeros(&num_b);
            match a.len().cmp(&b.len()).then_with(|| a.cmp(b)) {
                Ordering::Equal => continue,
                other => return other,
            }
        }
        if ca != cb {
            return ca.cmp(&cb);
        }
        ai += 1;
        bi += 1;
    }
    (lower_a.len() - ai).cmp(&(lower_b.len() - bi))
}

pub const YOUTUBE_HOSTS: &[&str] = &[
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "youtu.be",
    "www.youtu.be",
];

pub const SOUNDCLOUD_HOSTS: &[&str] = &[
    "soundcloud.com",
    "www.soundcloud.com",
    "m.soundcloud.com",
    "on.soundcloud.com",
];

pub fn is_youtube_host(host: &str) -> bool {
    YOUTUBE_HOSTS.contains(&host.to_ascii_lowercase().trim_end_matches('.'))
}

/// The sites Ritsu knows its way around.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Site {
    YouTube,
    SoundCloud,
}

/// The site a link leads to, from its host; `None` for any other.
pub fn site_of(url: &Url) -> Option<Site> {
    let host = url.host_str()?.to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    if is_youtube_host(host) {
        Some(Site::YouTube)
    } else if SOUNDCLOUD_HOSTS.contains(&host) {
        Some(Site::SoundCloud)
    } else {
        None
    }
}

/// What kind of page a URL points at, decided from the URL alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlKind {
    /// A single track: a YouTube video, or a SoundCloud track. A SoundCloud
    /// short link passes for one until it has been looked up.
    Track,
    /// A playlist page (`/playlist?list=...`), or a SoundCloud set
    /// (`/<user>/sets/<title>`), which is where SoundCloud keeps its albums.
    Playlist,
    /// Anything else: another site yt-dlp may or may not support, or a page of
    /// YouTube's or SoundCloud's that is neither of the above.
    Other,
}

pub fn classify_url(url: &Url) -> UrlKind {
    let Some(host) = url.host_str() else {
        return UrlKind::Other;
    };
    let path = url.path().trim_end_matches('/');
    match site_of(url) {
        Some(Site::YouTube) => classify_youtube(url, host, path),
        Some(Site::SoundCloud) => classify_soundcloud(host, path),
        None => UrlKind::Other,
    }
}

fn classify_youtube(url: &Url, host: &str, path: &str) -> UrlKind {
    if host.eq_ignore_ascii_case("youtu.be") || host.eq_ignore_ascii_case("www.youtu.be") {
        return if path.is_empty() {
            UrlKind::Other
        } else {
            UrlKind::Track
        };
    }
    if path == "/playlist" && url.query_pairs().any(|(k, _)| k == "list") {
        return UrlKind::Playlist;
    }
    if ["/watch", "/shorts", "/embed", "/live", "/clip"]
        .iter()
        .any(|prefix| path == *prefix || path.starts_with(&format!("{prefix}/")))
    {
        return UrlKind::Track;
    }
    UrlKind::Other
}

/// The pages of a SoundCloud user that are lists: what comes after their name
/// in the address is the list, not a track of theirs.
const SOUNDCLOUD_LISTS: &[&str] = &[
    "tracks",
    "albums",
    "sets",
    "reposts",
    "likes",
    "spotlight",
    "comments",
];

/// The pages of one SoundCloud track that are about it without being it.
const SOUNDCLOUD_TRACK_PAGES: &[&str] = &["albums", "sets", "recommended"];

/// What a link to SoundCloud's own site points at. A short link can lead to a
/// track or to a set, and only SoundCloud knows which, so it passes for a
/// track until it has been looked up. A radio station is neither.
fn classify_soundcloud(host: &str, path: &str) -> UrlKind {
    if host.eq_ignore_ascii_case("on.soundcloud.com") {
        return if path.is_empty() {
            UrlKind::Other
        } else {
            UrlKind::Track
        };
    }
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    // After a user's name, a list of theirs is no track of theirs.
    let is_track = |user: &str, title: &str| {
        is_slug(user) && is_slug(title) && !SOUNDCLOUD_LISTS.contains(&title)
    };
    match parts.as_slice() {
        // "<user>/sets/<title>", under a user or under SoundCloud's charts.
        [_, "sets", _, ..] => UrlKind::Playlist,
        // "<user>/<track>".
        [user, title] if is_track(user, title) => UrlKind::Track,
        // "<user>/<track>/<token>" for a private track; a page about the
        // track is no token of it.
        [user, title, token]
            if is_track(user, title) && !SOUNDCLOUD_TRACK_PAGES.contains(token) =>
        {
            UrlKind::Track
        }
        _ => UrlKind::Other,
    }
}

/// What SoundCloud puts in an address: letters, digits, `_` and `-`.
fn is_slug(part: &str) -> bool {
    !part.is_empty()
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Accepts only http(s) URLs of a sane length and returns the trimmed string.
pub fn validate_http_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::invalid_url("Enter a YouTube or SoundCloud link."));
    }
    if trimmed.len() > 4000 {
        return Err(Error::invalid_url("That link is too long."));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(Error::invalid_url("The link contains spaces."));
    }
    let parsed =
        Url::parse(trimmed).map_err(|_| Error::invalid_url("That is not a valid link."))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(Error::invalid_url(
            "Only http and https links are supported.",
        ));
    }
    Ok(trimmed.to_string())
}

/// YouTube's video id from a URL, when there is one.
pub fn youtube_video_id(url: &Url) -> Option<String> {
    let host = url.host_str()?;
    if !is_youtube_host(host) {
        return None;
    }
    let path = url.path();
    if host.eq_ignore_ascii_case("youtu.be") || host.eq_ignore_ascii_case("www.youtu.be") {
        let id = path.trim_matches('/');
        return (!id.is_empty() && !id.contains('/')).then(|| id.to_string());
    }
    for (key, value) in url.query_pairs() {
        if key == "v" && !value.is_empty() {
            return Some(value.trim_end_matches('/').to_string());
        }
    }
    for prefix in ["/shorts/", "/embed/", "/live/", "/clip/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            let id = rest.split('/').next().unwrap_or_default();
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

/// Whether `path` lies inside `folder`, allowing for Windows not caring
/// whether letters are capitals.
pub fn lies_inside(path: &Path, folder: &Path) -> bool {
    fn text(part: Component<'_>) -> String {
        part.as_os_str().to_string_lossy().into_owned()
    }
    let mut parts = path.components();
    folder.components().next().is_some()
        && folder.components().all(|part| {
            parts
                .next()
                .is_some_and(|own| text(own).eq_ignore_ascii_case(&text(part)))
        })
}

/// The sites Ritsu takes links from, by name, as the app says of itself to
/// the extension; an app that predates a site says nothing of it.
pub const SITES: &[&str] = &["youtube", "soundcloud"];

/// The one address of a track, whichever spelling of its link was pasted, so
/// that the same track is known from each of them. A YouTube video has one
/// from its id alone. A SoundCloud track's number means nothing outside
/// SoundCloud, so its address is kept as it was given: in the one spelling
/// [`soundcloud_address`] gives where it can, or as SoundCloud itself spelled
/// it when a lookup was made.
pub fn video_address(video_id: &str, url: &str) -> String {
    let youtube = Url::parse(url).is_ok_and(|parsed| site_of(&parsed) == Some(Site::YouTube));
    if video_id.is_empty() || !youtube {
        return url.to_string();
    }
    format!("https://www.youtube.com/watch?v={video_id}")
}

/// The one spelling of a SoundCloud address: without `www.` or `m.`, and
/// without what follows the address, as the `?in=<set>` SoundCloud adds to a
/// track opened from a set and the `utm_` marks of a share. A private track
/// keeps its token, which is part of the path. A short link cannot be spelled
/// out without asking SoundCloud, so it has none here: `None` for it, and for
/// any other address.
pub fn soundcloud_address(url: &Url) -> Option<String> {
    if url.host_str()?.eq_ignore_ascii_case("on.soundcloud.com")
        || site_of(url) != Some(Site::SoundCloud)
    {
        return None;
    }
    Some(format!(
        "https://soundcloud.com{}",
        url.path().trim_end_matches('/')
    ))
}

/// Whether an address is where SoundCloud keeps a track's own artwork, rather
/// than the uploader's avatar or a picture from anywhere else.
pub fn is_soundcloud_artwork(address: &str) -> bool {
    let Ok(url) = Url::parse(address) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default();
    (host.eq_ignore_ascii_case("sndcdn.com") || host.to_ascii_lowercase().ends_with(".sndcdn.com"))
        && url.path().starts_with("/artworks-")
}

/// Whether a link reaches a SoundCloud track by the secret token at the end
/// of its address, which is how a private track is reached at all.
pub fn is_soundcloud_secret_link(url: &Url) -> bool {
    if soundcloud_address(url).is_none() || classify_url(url) != UrlKind::Track {
        return false;
    }
    url.path()
        .trim_end_matches('/')
        .split('/')
        .filter(|part| !part.is_empty())
        .count()
        == 3
}

/// The address of a private track without the secret token at its end, which
/// is the way in: what a file may say of where it came from, as a file is
/// shared and the way in is the downloader's to give. `None` for any other
/// address.
pub fn soundcloud_address_without_secret(url: &Url) -> Option<String> {
    if !is_soundcloud_secret_link(url) {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    let (track, _) = path.rsplit_once('/')?;
    Some(format!("https://soundcloud.com{track}"))
}

/// An address as a file may say its track came from: the same, but for a
/// private SoundCloud track, the one without the way in.
pub fn address_shared(address: &str) -> String {
    Url::parse(address)
        .ok()
        .and_then(|parsed| soundcloud_address_without_secret(&parsed))
        .unwrap_or_else(|| address.to_string())
}

/// Whether a link is one of SoundCloud's short links with something after its
/// name, as **Share** copies: it says nothing of what it leads to until it is
/// followed.
pub fn is_soundcloud_short_link(url: &Url) -> bool {
    url.host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("on.soundcloud.com"))
        && !url.path().trim_matches('/').is_empty()
}

/// Whether an address leads to SoundCloud, as far as it says.
pub fn is_soundcloud_link(address: &str) -> bool {
    Url::parse(address).is_ok_and(|parsed| site_of(&parsed) == Some(Site::SoundCloud))
}

/// Whether a link leads to YouTube, as far as its address says.
pub fn is_youtube_link(address: &str) -> bool {
    Url::parse(address).is_ok_and(|parsed| site_of(&parsed) == Some(Site::YouTube))
}

/// The playlist a link to a track names besides the track, at the address the
/// site keeps for playlists. YouTube puts a `list` on most links to videos
/// opened from a playlist, an album or an "up next" mix, and SoundCloud an
/// `in=<user>/sets/<title>` on tracks opened from a set, so such a link is
/// both: the track, and a way into the playlist.
pub fn playlist_in_link(url: &Url) -> Option<String> {
    if classify_url(url) != UrlKind::Track {
        return None;
    }
    match site_of(url)? {
        Site::YouTube => playlist_beside_youtube(url),
        Site::SoundCloud => set_beside_soundcloud(url),
    }
}

fn playlist_beside_youtube(url: &Url) -> Option<String> {
    let is_list_id = |value: &str| {
        !value.is_empty()
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    };
    let id = url
        .query_pairs()
        .find(|(key, value)| key == "list" && is_list_id(value))
        .map(|(_, value)| value.into_owned())?;
    Some(format!("https://www.youtube.com/playlist?list={id}"))
}

fn set_beside_soundcloud(url: &Url) -> Option<String> {
    let named = url
        .query_pairs()
        .find(|(key, _)| key == "in")
        .map(|(_, value)| value.into_owned())?;
    let (user, title) = named.split_once("/sets/")?;
    (is_slug(user) && is_slug(title)).then(|| format!("https://soundcloud.com/{user}/sets/{title}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapse_ws_removes_inner_runs() {
        assert_eq!(collapse_ws("  a   b \n c "), "a b c");
        assert_eq!(collapse_ws("   "), "");
    }

    #[test]
    fn truncate_chars_respects_char_boundaries() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("hello - you", 7), "hello");
        assert_eq!(truncate_chars("łąćź", 3), "łąć");
    }

    #[test]
    fn natural_cmp_orders_numbers_numerically() {
        let mut names = [
            "10 - Ten.mp3",
            "2 - Two.mp3",
            "1 - One.mp3",
            "B.mp3",
            "a.mp3",
        ];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            names,
            [
                "1 - One.mp3",
                "2 - Two.mp3",
                "10 - Ten.mp3",
                "a.mp3",
                "B.mp3"
            ]
        );
    }

    #[test]
    fn classifies_youtube_urls() {
        let kind = |s: &str| classify_url(&Url::parse(s).unwrap());
        assert_eq!(kind("https://www.youtube.com/watch?v=abc"), UrlKind::Track);
        assert_eq!(kind("https://youtu.be/abc?t=3"), UrlKind::Track);
        assert_eq!(kind("https://www.youtube.com/shorts/abc"), UrlKind::Track);
        assert_eq!(
            kind("https://music.youtube.com/watch?v=abc"),
            UrlKind::Track
        );
        assert_eq!(
            kind("https://www.youtube.com/watch?v=abc&list=XYZ"),
            UrlKind::Track
        );
        assert_eq!(
            kind("https://www.youtube.com/playlist?list=XYZ"),
            UrlKind::Playlist
        );
        assert_eq!(kind("https://www.youtube.com/"), UrlKind::Other);
        assert_eq!(kind("https://example.com/watch?v=abc"), UrlKind::Other);
        assert_eq!(kind("https://youtu.be/"), UrlKind::Other);
    }

    #[test]
    fn extracts_video_ids() {
        let id = |s: &str| youtube_video_id(&Url::parse(s).unwrap());
        assert_eq!(
            id("https://www.youtube.com/watch?v=abc123&t=1").as_deref(),
            Some("abc123")
        );
        assert_eq!(id("https://youtu.be/abc123").as_deref(), Some("abc123"));
        assert_eq!(id("https://youtu.be/abc123/").as_deref(), Some("abc123"));
        assert_eq!(id("https://youtu.be/abc123/extra").as_deref(), None);
        assert_eq!(
            id("https://www.youtube.com/shorts/abc123").as_deref(),
            Some("abc123")
        );
        assert_eq!(id("https://www.youtube.com/playlist?list=XYZ"), None);
        // A SoundCloud track's number is no id of YouTube's, wherever it is said.
        assert_eq!(id("https://soundcloud.com/watch?v=abc123"), None);
        assert_eq!(id("https://soundcloud.com/forss/shorts/abc123"), None);
        assert_eq!(id("https://soundcloud.com/forss/flickermood"), None);
    }

    #[test]
    fn finds_the_playlist_a_video_link_names() {
        let list = |s: &str| playlist_in_link(&Url::parse(s).unwrap());
        assert_eq!(
            list("https://www.youtube.com/watch?v=hglIP9J1wSQ&list=OLAK5uy_kGs7M2gVjUJtpQZncZvMUoAtgTCej_WYU").as_deref(),
            Some("https://www.youtube.com/playlist?list=OLAK5uy_kGs7M2gVjUJtpQZncZvMUoAtgTCej_WYU")
        );
        assert_eq!(
            list("https://youtu.be/abc123?list=RDabc123").as_deref(),
            Some("https://www.youtube.com/playlist?list=RDabc123")
        );
        // A video on its own, a playlist page, an empty list, and anything that
        // is not an id YouTube would use.
        for none in [
            "https://www.youtube.com/watch?v=abc123",
            "https://www.youtube.com/playlist?list=PL123",
            "https://www.youtube.com/watch?v=abc123&list=",
            "https://www.youtube.com/watch?v=abc123&list=a%20b",
            "https://example.com/watch?v=abc123&list=PL123",
        ] {
            assert_eq!(list(none), None, "{none}");
        }
    }

    #[test]
    fn a_soundcloud_track_names_the_set_it_was_opened_from() {
        let set = |s: &str| playlist_in_link(&Url::parse(s).unwrap());
        assert_eq!(
            set("https://soundcloud.com/forss/city-ports?in=forss%2Fsets%2Fsoulhack").as_deref(),
            Some("https://soundcloud.com/forss/sets/soulhack")
        );
        assert_eq!(
            set("https://m.soundcloud.com/forss/city-ports/?in=forss/sets/soulhack&utm_source=clipboard").as_deref(),
            Some("https://soundcloud.com/forss/sets/soulhack")
        );
        // A track on its own, one opened from a list that is no set, a set
        // itself, and a short link, which says nothing until it is followed.
        for none in [
            "https://soundcloud.com/forss/city-ports",
            "https://soundcloud.com/forss/city-ports?in=forss%2Flikes",
            "https://soundcloud.com/forss/city-ports?in=forss%2Fsets%2F",
            "https://soundcloud.com/forss/city-ports?in=",
            "https://soundcloud.com/forss/sets/soulhack",
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
        ] {
            assert_eq!(set(none), None, "{none}");
        }
    }

    #[test]
    fn a_private_track_is_known_by_the_secret_token_at_the_end_of_its_address() {
        let secret = |s: &str| is_soundcloud_secret_link(&Url::parse(s).unwrap());
        for yes in [
            "https://soundcloud.com/forss/flickermood/s-VnXgH",
            "https://m.soundcloud.com/forss/flickermood/s-VnXgH/",
            "https://soundcloud.com/forss/flickermood/s-VnXgH?in=forss/sets/soulhack",
        ] {
            assert!(secret(yes), "{yes}");
        }
        // A track alone, a page about one, a set, another site, and a short
        // link, whose token is the whole address.
        for no in [
            "https://soundcloud.com/forss/flickermood",
            "https://soundcloud.com/forss/city-ports/albums",
            "https://soundcloud.com/forss/sets/soulhack/s-VnXgH",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
        ] {
            assert!(!secret(no), "{no}");
        }
    }

    #[test]
    fn a_private_track_says_where_it_came_from_without_the_way_in() {
        let shared = |s: &str| soundcloud_address_without_secret(&Url::parse(s).unwrap());
        for (spelling, said) in [
            (
                "https://soundcloud.com/forss/flickermood/s-VnXgH",
                "https://soundcloud.com/forss/flickermood",
            ),
            (
                "https://m.soundcloud.com/forss/flickermood/s-VnXgH/?in=forss/sets/soulhack",
                "https://soundcloud.com/forss/flickermood",
            ),
        ] {
            assert_eq!(shared(spelling).as_deref(), Some(said), "{spelling}");
            assert_eq!(address_shared(spelling), said, "{spelling}");
        }
        // Any other address is said as it is: nothing is taken off it.
        for other in [
            "https://soundcloud.com/forss/flickermood",
            "https://soundcloud.com/forss/sets/soulhack",
            "https://youtu.be/abc?t=3",
            "https://example.com/a/b/s-VnXgH",
        ] {
            assert_eq!(shared(other), None, "{other}");
            assert_eq!(address_shared(other), other, "{other}");
        }
    }

    #[test]
    fn a_short_link_is_known_by_its_host_and_nothing_else() {
        let short = |s: &str| is_soundcloud_short_link(&Url::parse(s).unwrap());
        for yes in [
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
            "https://ON.soundcloud.com/qdzBWHKcafdYwHWW7/",
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7?ref=share",
        ] {
            assert!(short(yes), "{yes}");
        }
        // The host alone is no link to anything, and the same path on another
        // of SoundCloud's hosts is no short link.
        for no in [
            "https://on.soundcloud.com",
            "https://on.soundcloud.com/",
            "https://soundcloud.com/qdzBWHKcafdYwHWW7",
            "https://youtu.be/qdzBWHKcafdYwHWW7",
        ] {
            assert!(!short(no), "{no}");
        }
    }

    #[test]
    fn a_soundcloud_track_has_one_address_whatever_spelling_was_pasted() {
        let one = |s: &str| soundcloud_address(&Url::parse(s).unwrap());
        for spelling in [
            "https://soundcloud.com/forss/city-ports",
            "https://www.soundcloud.com/forss/city-ports",
            "https://m.soundcloud.com/forss/city-ports/",
            "https://soundcloud.com/forss/city-ports/?in=forss/sets/soulhack&utm_source=clipboard#t=0:30",
        ] {
            assert_eq!(
                one(spelling).as_deref(),
                Some("https://soundcloud.com/forss/city-ports"),
                "{spelling}"
            );
        }
        // A private track keeps its token, and a set is spelled out the same.
        assert_eq!(
            one("https://m.soundcloud.com/forss/flickermood/s-VnXgH").as_deref(),
            Some("https://soundcloud.com/forss/flickermood/s-VnXgH")
        );
        assert_eq!(
            one("https://www.soundcloud.com/forss/sets/soulhack").as_deref(),
            Some("https://soundcloud.com/forss/sets/soulhack")
        );
        // A short link and another site have none.
        assert_eq!(one("https://on.soundcloud.com/qdzBWHKcafdYwHWW7"), None);
        assert_eq!(one("https://youtu.be/abc123"), None);
    }

    #[test]
    fn a_youtube_address_is_never_made_for_a_track_that_is_not_one() {
        // A SoundCloud track's number is not a YouTube id.
        assert_eq!(
            video_address("293", "https://soundcloud.com/forss/city-ports"),
            "https://soundcloud.com/forss/city-ports"
        );
        assert_eq!(
            video_address("293", "https://on.soundcloud.com/qdzBWHKcafdYwHWW7"),
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7"
        );
        assert_eq!(
            video_address("", "https://example.com/a"),
            "https://example.com/a"
        );
        assert_eq!(
            video_address("abc123", "https://youtu.be/abc123?t=3"),
            "https://www.youtube.com/watch?v=abc123"
        );
    }

    #[test]
    fn a_soundcloud_picture_is_known_for_artwork() {
        assert!(is_soundcloud_artwork(
            "https://i1.sndcdn.com/artworks-000067273316-smsiqx-original.jpg"
        ));
        // The uploader's avatar, which yt-dlp names when a track has no artwork.
        assert!(!is_soundcloud_artwork(
            "https://i1.sndcdn.com/avatars-000067273316-smsiqx-original.jpg"
        ));
        // The same word from another site, and nothing of the kind.
        assert!(!is_soundcloud_artwork(
            "https://sndcdn.com.example.org/artworks-1-original.jpg"
        ));
        assert!(!is_soundcloud_artwork(
            "https://i.ytimg.com/vi/abc/maxresdefault.jpg"
        ));
        assert!(!is_soundcloud_artwork("not an address"));
    }

    #[test]
    fn classifies_soundcloud_links() {
        let kind = |s: &str| classify_url(&Url::parse(s).unwrap());
        for track in [
            "https://soundcloud.com/forss/flickermood",
            "https://www.soundcloud.com/forss/flickermood",
            "https://m.soundcloud.com/forss/flickermood",
            "https://soundcloud.com/forss/city-ports?in=forss/sets/soulhack",
            // A private track, by its secret link.
            "https://soundcloud.com/forss/flickermood/s-VnXgH",
            // A short link leads to a track or to a set; only a lookup tells.
            "https://on.soundcloud.com/qdzBWHKcafdYwHWW7",
        ] {
            assert_eq!(kind(track), UrlKind::Track, "{track}");
        }
        for set in [
            "https://soundcloud.com/forss/sets/soulhack",
            "https://m.soundcloud.com/forss/sets/soulhack/",
            "https://soundcloud.com/forss/sets/soulhack/s-VnXgH",
            "https://soundcloud.com/discover/sets/charts-top:all-music:de",
        ] {
            assert_eq!(kind(set), UrlKind::Playlist, "{set}");
        }
        // A profile and its lists, a track's own pages, a station, the site's
        // own pages, a short link with nothing after it, and another site.
        for other in [
            "https://soundcloud.com/",
            "https://soundcloud.com/forss",
            "https://soundcloud.com/forss/tracks",
            "https://soundcloud.com/forss/albums",
            "https://soundcloud.com/forss/sets",
            "https://soundcloud.com/forss/reposts",
            "https://soundcloud.com/forss/likes",
            "https://soundcloud.com/forss/spotlight",
            "https://soundcloud.com/forss/comments",
            "https://soundcloud.com/forss/city-ports/sets",
            "https://soundcloud.com/forss/city-ports/albums",
            "https://soundcloud.com/forss/city-ports/recommended",
            "https://soundcloud.com/forss/tracks/city-ports",
            "https://soundcloud.com/stations/track/forss/city-ports",
            "https://soundcloud.com/stream",
            "https://soundcloud.com/search?q=forss",
            // Nothing SoundCloud puts in an address.
            "https://soundcloud.com/f%C3%B6rss/city-ports",
            "https://soundcloud.com/forss/city%20ports",
            "https://on.soundcloud.com/",
            "https://soundcloud.com.example.org/forss/flickermood",
            "https://notsoundcloud.com/forss/flickermood",
        ] {
            assert_eq!(kind(other), UrlKind::Other, "{other}");
        }
    }

    #[test]
    fn knows_the_site_from_the_host() {
        let site = |s: &str| site_of(&Url::parse(s).unwrap());
        assert_eq!(site("https://youtu.be/abc123"), Some(Site::YouTube));
        assert_eq!(site("https://music.youtube.com/"), Some(Site::YouTube));
        assert_eq!(
            site("https://on.soundcloud.com/qdzBWHKcafdYwHWW7"),
            Some(Site::SoundCloud)
        );
        assert_eq!(
            site("https://www.soundcloud.com/forss"),
            Some(Site::SoundCloud)
        );
        assert_eq!(site("https://example.com/"), None);
        assert_eq!(site("https://notsoundcloud.com/forss"), None);
    }

    #[test]
    fn a_path_is_known_to_lie_in_a_folder_whatever_its_case() {
        let home = Path::new("C:\\Users\\me\\Music\\Ritsu Downloads");
        assert!(lies_inside(
            Path::new("c:\\users\\me\\music\\ritsu downloads\\A\\01.mp3"),
            home
        ));
        // A folder whose name merely starts the same, and another drive.
        assert!(!lies_inside(
            Path::new("C:\\Users\\me\\Music\\Ritsu Downloads Other\\A.mp3"),
            home
        ));
        assert!(!lies_inside(
            Path::new("D:\\Users\\me\\Music\\Ritsu Downloads\\A.mp3"),
            home
        ));
        // Nothing can lie in no folder.
        assert!(!lies_inside(home, Path::new("")));
    }

    #[test]
    fn validate_http_url_rejects_other_schemes() {
        assert!(validate_http_url("https://example.com/a").is_ok());
        assert!(validate_http_url("file:///C:/Windows").is_err());
        assert!(validate_http_url("  ").is_err());
        assert!(validate_http_url("javascript:alert(1)").is_err());
    }
}
