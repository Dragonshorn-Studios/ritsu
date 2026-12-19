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

pub fn is_youtube_host(host: &str) -> bool {
    YOUTUBE_HOSTS.contains(&host.to_ascii_lowercase().trim_end_matches('.'))
}

/// What kind of page a URL points at, decided from the URL alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlKind {
    /// A single video.
    Track,
    /// A playlist page (`/playlist?list=...`).
    Playlist,
    /// Anything else: another site yt-dlp may or may not support, or a YouTube
    /// page that is not a video.
    Other,
}

pub fn classify_url(url: &Url) -> UrlKind {
    let Some(host) = url.host_str() else {
        return UrlKind::Other;
    };
    if !is_youtube_host(host) {
        return UrlKind::Other;
    }
    let path = url.path().trim_end_matches('/');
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

/// Accepts only http(s) URLs of a sane length and returns the trimmed string.
pub fn validate_http_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::invalid_url("Enter a video link."));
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

/// The one address of a video, whichever spelling of its link was pasted, so
/// that the same video is known from each of them; the link itself when the
/// video has no id.
pub fn video_address(video_id: &str, url: &str) -> String {
    if video_id.is_empty() {
        return url.to_string();
    }
    format!("https://www.youtube.com/watch?v={video_id}")
}

/// The playlist a link to a video names besides the video, at the address
/// YouTube keeps for playlists. YouTube puts a `list` on most links to videos
/// opened from a playlist, an album or an "up next" mix, so such a link is
/// both: the video, and a way into the playlist.
pub fn playlist_in_link(url: &Url) -> Option<String> {
    if classify_url(url) != UrlKind::Track {
        return None;
    }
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
