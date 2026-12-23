//! The music library: turning tags into a folder layout, and reading the
//! layout back.
//!
//! Finished files live at `<library>/<layout template>`, by default
//! `Album Artist/Album/NN - Title.mp3`: the album is what the library is
//! organised by, so its tracks stay together whoever of them made a track.
//! Downloads are staged in a hidden folder inside the library itself so that
//! the final move is an atomic rename.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::covers::{CoverSource, CoverTarget};
use crate::error::{Error, Result};
use crate::model::{first_value, TrackMeta};
use crate::tags::CoverMark;
use crate::util::{collapse_ws, natural_cmp, truncate_chars};

pub const STAGING_DIR: &str = ".ritsu-staging";
pub const DEFAULT_TEMPLATE: &str = "{album_artist}/{album}/{track} - {title}";
/// The default until albums were filed under their artist rather than each
/// track's. A settings file still holding it is moved to the new default.
pub const LEGACY_DEFAULT_TEMPLATE: &str = "{artist}/{album}/{track} - {title}";
pub const TOKENS: &[&str] = &["artist", "album", "album_artist", "title", "track", "year"];
const NO_ALBUM: &str = "(no album)";
const MAX_COMPONENT_CHARS: usize = 120;
/// Stays under the classic 260-character Windows path limit with room to
/// spare, so the library works on machines without long paths enabled.
const MAX_PATH_CHARS: usize = 240;
/// What an album's cover is saved as in its folder, when that is wanted.
/// Players and Windows look for a file of this name; MediaMonkey finds the
/// embedded covers without it.
pub const COVER_FILE: &str = "cover.jpg";

/// Changes applied to every track of an album. A field that is `None` is
/// left alone; an empty string (or a year of 0) clears it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AlbumPatch {
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    /// What every track is to say about being a cover. `None` leaves each
    /// track's mark alone; a mark that is not a cover takes it off them all.
    pub cover: Option<CoverMark>,
}

impl AlbumPatch {
    /// Checks the new values, the way a single track's tags are checked.
    pub fn validate(&self) -> Result<()> {
        for (name, value) in [
            ("album", &self.album),
            ("album artist", &self.album_artist),
            ("genre", &self.genre),
        ] {
            if value.as_ref().is_some_and(|v| v.chars().count() > 500) {
                return Err(Error::invalid_request(format!(
                    "The {name} is too long (500 characters at most)."
                )));
            }
        }
        if self.year.is_some_and(|year| year > 9999) {
            return Err(Error::invalid_request("The year is too large."));
        }
        if let Some(cover) = &self.cover {
            cover.validate()?;
        }
        Ok(())
    }

    /// Whether there is nothing to change.
    pub fn is_empty(&self) -> bool {
        self.album.is_none()
            && self.album_artist.is_none()
            && self.year.is_none()
            && self.genre.is_none()
            && self.cover.is_none()
    }

    /// The tags of one track with these changes applied.
    pub fn apply_to(&self, mut meta: TrackMeta) -> TrackMeta {
        if let Some(album) = &self.album {
            meta.album = clean_tag_value(album);
        }
        if let Some(artist) = &self.album_artist {
            meta.album_artist = clean_tag_value(artist);
        }
        if let Some(year) = self.year {
            // Zero is how a cleared year is said.
            meta.year = (year != 0).then_some(year);
        }
        if let Some(genre) = &self.genre {
            meta.genre = clean_tag_value(genre);
        }
        meta
    }
}

const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "m4a", "mp4", "aac", "flac", "ogg", "opus", "wav", "wma",
];

static TRACK_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*\d{1,3}\s*[-_.)]\s*").expect("valid regex"));

pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Text as it goes into a tag: single line, single spaces, bounded length.
pub fn clean_tag_value(s: &str) -> String {
    let single_line: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    truncate_chars(&collapse_ws(&single_line), 500)
}

/// A name that is safe to use as a file or folder name on Windows.
pub fn sanitize_component(name: &str) -> String {
    let name = clean_tag_value(name).replace(": ", " - ");
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        if matches!(ch, '<' | '>' | '"' | ':' | '/' | '\\' | '|' | '?' | '*') {
            if !out.ends_with('_') {
                out.push('_');
            }
        } else {
            out.push(ch);
        }
    }
    // Windows silently drops trailing dots and spaces, so drop them here too
    // to keep the name we show identical to the name on disk.
    let mut out = out.trim_matches([' ', '.']).to_string();
    out = truncate_chars(&out, MAX_COMPONENT_CHARS)
        .trim_matches([' ', '.'])
        .to_string();
    if out.is_empty() {
        return "Untitled".to_string();
    }
    if is_reserved_name(&out) {
        return format!("_{out}");
    }
    out
}

fn is_reserved_name(name: &str) -> bool {
    // Windows also reserves COM¹, COM², COM³ and their LPT counterparts.
    let stem: String = name
        .split('.')
        .next()
        .unwrap_or(name)
        .chars()
        .map(|c| match c {
            '¹' => '1',
            '²' => '2',
            '³' => '3',
            other => other,
        })
        .collect();
    let stem = stem.to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let numbered = ["COM", "LPT"]
        .iter()
        .find_map(|prefix| stem.strip_prefix(prefix))
        .map(str::to_string)
        .unwrap_or_default();
    matches!(
        numbered.as_str(),
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Literal(String),
    Token(String),
}

fn parse_parts(segment: &str) -> std::result::Result<Vec<Part>, String> {
    let mut parts = Vec::new();
    let mut literal = String::new();
    let mut chars = segment.chars();
    while let Some(c) = chars.next() {
        if c != '{' {
            literal.push(c);
            continue;
        }
        let mut name = String::new();
        let mut closed = false;
        for c in chars.by_ref() {
            if c == '}' {
                closed = true;
                break;
            }
            name.push(c);
            if name.chars().count() > 20 {
                break;
            }
        }
        if !closed {
            return Err("a \"{\" has no matching \"}\"".into());
        }
        if !TOKENS.contains(&name.as_str()) {
            return Err(format!("\"{{{name}}}\" is not a known placeholder"));
        }
        if !literal.is_empty() {
            parts.push(Part::Literal(std::mem::take(&mut literal)));
        }
        parts.push(Part::Token(name));
    }
    if !literal.is_empty() {
        parts.push(Part::Literal(literal));
    }
    Ok(parts)
}

fn token_value(token: &str, meta: &TrackMeta) -> String {
    match token {
        // A field that lists several artists names a folder by the first of
        // them, as a player files an album under its album artist.
        "artist" => first_value(&meta.artist).to_string(),
        "album" => meta.album.clone(),
        // The album's artist, and the track's own when the album has none: a
        // track without an album artist must not fall out of the layout.
        "album_artist" => {
            let artist = first_value(&meta.album_artist);
            if artist.is_empty() {
                first_value(&meta.artist).to_string()
            } else {
                artist.to_string()
            }
        }
        "title" => meta.title.clone(),
        "track" => meta
            .track_number
            .map(|n| format!("{n:02}"))
            .unwrap_or_default(),
        "year" => meta.year.map(|y| y.to_string()).unwrap_or_default(),
        _ => String::new(),
    }
}

/// Renders one path segment. Text sitting between two placeholders is kept
/// only when both of them have a value, so `{track} - {title}` becomes
/// `01 - Song` or just `Song`, never ` - Song`.
fn render_segment(parts: &[Part], meta: &TrackMeta) -> String {
    let mut out = String::new();
    let mut literal = String::new();
    // `None` until the first token has been rendered.
    let mut previous_had_value: Option<bool> = None;
    for part in parts {
        match part {
            Part::Literal(text) => literal.push_str(text),
            Part::Token(name) => {
                let value = token_value(name, meta);
                let has_value = !value.is_empty();
                let keep_literal = match previous_had_value {
                    // A leading literal belongs to the first token.
                    None => has_value,
                    Some(previous) => previous && has_value,
                };
                if keep_literal {
                    out.push_str(&literal);
                }
                literal.clear();
                out.push_str(&value);
                previous_had_value = Some(has_value);
            }
        }
    }
    if previous_had_value == Some(true) {
        out.push_str(&literal);
    }
    out
}

/// Checks a layout template, describing the first problem in plain words.
pub fn validate_template(template: &str) -> std::result::Result<(), String> {
    let template = template.trim();
    if template.is_empty() {
        return Err("the layout cannot be empty".into());
    }
    if template.starts_with('/') || template.ends_with('/') || template.contains("//") {
        return Err("the layout cannot start or end with \"/\" or contain \"//\"".into());
    }
    if template.contains('\\') {
        return Err("use \"/\" to separate folders".into());
    }
    let segments: Vec<&str> = template.split('/').collect();
    if segments.len() > 6 {
        return Err("use at most 6 folder levels".into());
    }
    for segment in &segments {
        if matches!(*segment, "." | "..") {
            return Err("\".\" and \"..\" cannot be used as names".into());
        }
        let parts = parse_parts(segment)?;
        if !parts.iter().any(|p| matches!(p, Part::Token(_))) {
            return Err(format!(
                "\"{segment}\" has no placeholder, so every file would get the same name"
            ));
        }
    }
    let last = segments.last().expect("not empty");
    let last_is_title = parse_parts(last)?
        .iter()
        .any(|p| matches!(p, Part::Token(t) if t == "title"));
    if !last_is_title {
        return Err("the last part must contain {title}".into());
    }
    Ok(())
}

/// The relative path (without extension) a track belongs at.
pub fn render_template(template: &str, meta: &TrackMeta) -> std::result::Result<PathBuf, String> {
    validate_template(template)?;
    let mut components: Vec<String> = Vec::new();
    for segment in template.split('/') {
        let rendered = render_segment(&parse_parts(segment)?, meta);
        if rendered.trim().is_empty() {
            continue;
        }
        components.push(sanitize_component(&rendered));
    }
    fit_length(&mut components);
    Ok(components.iter().collect())
}

/// Shortens the longest names until the whole path fits a sensible length.
fn fit_length(components: &mut [String]) {
    let budget = MAX_PATH_CHARS.saturating_sub(60);
    let total = |parts: &[String]| parts.iter().map(|p| p.chars().count() + 1).sum::<usize>();
    while total(components) > budget {
        let longest = components
            .iter_mut()
            .max_by_key(|p| p.chars().count())
            .expect("at least one component");
        let len = longest.chars().count();
        if len <= 24 {
            break;
        }
        *longest = truncate_chars(longest, len * 85 / 100);
    }
}

/// `path` itself, or the first `name (2)`, `name (3)`… that is free.
pub fn unique_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    (2..10_000)
        .map(|n| path.with_file_name(format!("{stem} ({n}){ext}")))
        .find(|candidate| !candidate.exists())
        .unwrap_or_else(|| path.with_file_name(format!("{stem} (copy){ext}")))
}

/// Moves a file, falling back to copy-and-delete across drives.
pub fn move_file(from: &Path, to: &Path) -> Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(from, to)?;
            fs::remove_file(from)?;
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// Library tree
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackRef {
    /// Relative to the library folder, with `/` separators.
    pub path: String,
    pub file_name: String,
    /// From the file name; tags are only read when an album is opened.
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumNode {
    pub name: String,
    pub path: String,
    pub tracks: Vec<TrackRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistNode {
    pub name: String,
    pub path: String,
    pub albums: Vec<AlbumNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTree {
    pub root: String,
    pub artists: Vec<ArtistNode>,
    /// Files sitting loose in the library folder.
    pub unsorted: Vec<TrackRef>,
}

impl LibraryTree {
    pub fn track_count(&self) -> usize {
        self.unsorted.len()
            + self
                .artists
                .iter()
                .map(|a| a.albums.iter().map(|al| al.tracks.len()).sum::<usize>())
                .sum::<usize>()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackView {
    pub path: String,
    pub file_name: String,
    pub meta: TrackMeta,
    pub duration_sec: Option<u64>,
    /// Whether the file's tags say it is a cover of someone else's song.
    pub is_cover: bool,
    /// Whom it was originally by, when the tags say.
    pub original_artist: String,
}

/// What a search for covers came to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverSweep {
    /// Files that were looked at.
    pub scanned: usize,
    /// Files that were not marked as covers and are now.
    pub marked: usize,
    /// Covers that were already marked and gained or changed their original
    /// artist.
    pub updated: usize,
    /// Files that could not be read or written.
    pub failed: usize,
    /// Why the first of those failed.
    pub first_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumDetail {
    pub path: String,
    pub name: String,
    pub artist: String,
    pub year: Option<u32>,
    pub genre: String,
    /// A `data:` URL of the front cover, when one of the tracks has it.
    pub cover: Option<String>,
    pub tracks: Vec<TrackView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rewritten {
    pub old_path: String,
    pub new_path: String,
    pub file_name: String,
}

/// What a reordering ended up as.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderOutcome {
    /// Where each renamed file came from and ended up, in the new order.
    pub rewritten: Vec<Rewritten>,
    /// Tracks that could not be renamed; their tags are renumbered, and they
    /// sit beside their old names rather than at them — the history follows
    /// them here.
    pub misplaced: Vec<Rewritten>,
    /// How many of the tracks above could not be renamed.
    pub failed_renames: usize,
}

/// Albums by lower-cased folder name: display name and the tracks inside.
type Albums = BTreeMap<String, (String, Vec<TrackRef>)>;

/// Artists by lower-cased folder name: display name and their albums.
type Artists = BTreeMap<String, (String, Albums)>;

pub struct Library {
    pub root: PathBuf,
}

impl Library {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn relative_string(&self, absolute: &Path) -> Result<String> {
        let rel = absolute
            .strip_prefix(&self.root)
            .map_err(|_| Error::internal("A path ended up outside the music folder."))?;
        Ok(rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/"))
    }

    /// Resolves a client-supplied relative path, refusing anything that would
    /// leave the library.
    pub fn resolve(&self, relative: &str) -> Result<PathBuf> {
        let relative = relative.trim();
        if relative.is_empty() {
            return Err(Error::invalid_request("No file was given."));
        }
        let rel = Path::new(relative);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
            || rel
                .components()
                .any(|c| c.as_os_str().to_string_lossy().starts_with(STAGING_DIR))
        {
            return Err(Error::invalid_request(
                "That path is outside the music folder.",
            ));
        }
        // Rebuilt from its components so the result uses native separators,
        // whatever the caller used.
        let full = self.root.join(rel.components().collect::<PathBuf>());
        // When the file exists, compare real paths too, which resolves
        // symlinks and junctions inside the library.
        if full.exists() {
            let (canon, root) = (fs::canonicalize(&full)?, fs::canonicalize(&self.root)?);
            if !canon.starts_with(&root) {
                return Err(Error::invalid_request(
                    "That path is outside the music folder.",
                ));
            }
        }
        Ok(full)
    }

    pub fn staging_dir(&self, job_id: i64) -> PathBuf {
        self.root.join(STAGING_DIR).join(job_id.to_string())
    }

    /// Tags a finished download, records in it which video it came from, and
    /// moves it to its place in the layout. Returns the file's path relative
    /// to the library folder.
    #[allow(clippy::too_many_arguments)]
    pub fn finalize(
        &self,
        job_id: i64,
        staged_file: &Path,
        cover: Option<&[u8]>,
        meta: &TrackMeta,
        template: &str,
        mark: &CoverMark,
        source: &str,
    ) -> Result<String> {
        let meta = meta.for_disk();
        meta.validate()?;
        crate::tags::write(staged_file, &meta, cover, Some(mark))?;
        // The file says which video it came from, so that Ritsu knows it
        // again wherever a player takes it, whatever it does to its tags.
        crate::tags::set_source(staged_file, source)?;

        let extension = staged_file
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp3")
            .to_ascii_lowercase();
        let relative = with_file_extension(
            render_template(template, &meta)
                .map_err(|reason| Error::internal(format!("Folder layout: {reason}")))?,
            &extension,
        );
        let target = unique_path(&self.root.join(&relative));
        move_file(staged_file, &target)?;
        let _ = fs::remove_dir_all(self.staging_dir(job_id));
        self.relative_string(&target)
    }

    /// Indexes the library from its folder structure alone; tags are read
    /// later, one album at a time.
    pub fn scan(&self) -> Result<LibraryTree> {
        fs::create_dir_all(&self.root)?;
        let root = self.root.to_string_lossy().to_string();
        // An interrupted reordering leaves its parked files behind; the walk
        // below skips hidden names, so they go back first. The rename is to
        // a free form of the embedded original name, and one that cannot be
        // restored is left (and stays hidden) rather than overwriting
        // anything.
        for entry in WalkDir::new(&self.root)
            .min_depth(1)
            // A layout may be six folders deep; the walk for leftovers goes
            // deep enough to reach any of them.
            .max_depth(8)
            .follow_links(false)
            .into_iter()
            .filter_map(|entry| entry.ok())
        {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some((index, original)) = name
                .strip_prefix(".ritsu-")
                .and_then(|rest| rest.split_once('.'))
            else {
                continue;
            };
            if index.trim().is_empty() || !index.chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            if !is_audio_file(&entry.path().with_file_name(original)) {
                // Not one of ours (a foreign ".ritsu-notes.txt"), or its
                // original name is not an audio file's.
                continue;
            }
            let back = entry
                .path()
                .parent()
                .map(|parent| parent.join(unique_path(&parent.join(original))))
                .unwrap_or_else(|| entry.path().to_path_buf());
            let _ = move_file(entry.path(), &back);
        }

        let mut unsorted: Vec<TrackRef> = Vec::new();
        // Lower-cased folder name -> (display name, albums).
        let mut artists: Artists = BTreeMap::new();

        let entries = WalkDir::new(&self.root)
            .min_depth(1)
            .max_depth(4)
            .follow_links(false)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                e.depth() == 0 || !(name.starts_with('.') || name == STAGING_DIR)
            });

        for entry in entries {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if !entry.file_type().is_file() || !is_audio_file(path) {
                continue;
            }
            let relative = match self.relative_string(path) {
                Ok(relative) => relative,
                Err(_) => continue,
            };
            let file_name = entry.file_name().to_string_lossy().to_string();
            let track = TrackRef {
                path: relative.clone(),
                title: title_from_file_name(&file_name),
                file_name,
            };
            let parts: Vec<String> = relative.split('/').map(str::to_string).collect();
            // parts = [artist?, album?, file]
            match parts.len() {
                0 | 1 => unsorted.push(track),
                _ => {
                    let artist_key = parts[0].to_lowercase();
                    let album_key = if parts.len() == 2 {
                        String::new()
                    } else {
                        parts[1].to_lowercase()
                    };
                    let album_name = if album_key.is_empty() {
                        NO_ALBUM.to_string()
                    } else {
                        parts[1].clone()
                    };
                    let artist = artists
                        .entry(artist_key)
                        .or_insert_with(|| (parts[0].clone(), BTreeMap::new()));
                    artist
                        .1
                        .entry(album_key)
                        .or_insert_with(|| (album_name, Vec::new()))
                        .1
                        .push(track);
                }
            }
        }

        let by_title = |a: &TrackRef, b: &TrackRef| natural_cmp(&a.file_name, &b.file_name);
        unsorted.sort_by(by_title);

        let artists = artists
            .into_iter()
            .map(|(_, (name, albums))| ArtistNode {
                path: name.clone(),
                albums: albums
                    .into_iter()
                    .map(|(_, (album_name, mut tracks))| {
                        tracks.sort_by(by_title);
                        let path = if album_name == NO_ALBUM {
                            name.clone()
                        } else {
                            format!("{name}/{album_name}")
                        };
                        AlbumNode {
                            path,
                            name: album_name,
                            tracks,
                        }
                    })
                    .collect(),
                name,
            })
            .collect();

        Ok(LibraryTree {
            root,
            artists,
            unsorted,
        })
    }

    /// Lists an album folder (or the loose files at the root) with full tags.
    pub fn album(&self, relative_dir: &str) -> Result<AlbumDetail> {
        let dir = self.folder(relative_dir)?;
        let tracks = Self::audio_files_in(&dir);

        let mut views = Vec::new();
        let mut cover = None;
        for (file_name, path) in &tracks {
            let tags = crate::tags::read(path).unwrap_or_else(|_| crate::tags::TrackTags {
                meta: TrackMeta {
                    title: title_from_file_name(file_name),
                    ..TrackMeta::pending()
                },
                duration_sec: None,
                cover: CoverMark::default(),
            });
            if cover.is_none() {
                cover = crate::tags::read_cover(path)
                    .ok()
                    .flatten()
                    .map(|(mime, data)| data_url(&mime, &data));
            }
            let meta = if tags.meta.title.trim().is_empty() {
                TrackMeta {
                    title: title_from_file_name(file_name),
                    ..tags.meta
                }
            } else {
                tags.meta
            };
            views.push(TrackView {
                path: self.relative_string(path)?,
                meta,
                duration_sec: tags.duration_sec,
                file_name: file_name.clone(),
                is_cover: tags.cover.is_cover,
                original_artist: tags.cover.original_artist,
            });
        }

        let unsorted = dir == self.root;
        // A folder directly inside the library is an artist whose tracks
        // have no album; one level deeper, it is an album.
        let artist_folder = dir.parent().is_some_and(|parent| parent == self.root);
        let folder_name = || {
            dir.file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default()
        };
        let (name, artist) = if unsorted {
            ("Unsorted".to_string(), String::new())
        } else if artist_folder {
            (NO_ALBUM.to_string(), folder_name())
        } else {
            (
                folder_name(),
                dir.parent()
                    .and_then(|parent| parent.file_name())
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_default(),
            )
        };
        // Album-level values come from the first track that has them.
        let year = views.iter().find_map(|v| v.meta.year);
        let genre = views
            .iter()
            .map(|v| v.meta.genre.trim().to_string())
            .find(|g| !g.is_empty())
            .unwrap_or_default();
        Ok(AlbumDetail {
            path: self.relative_string(&dir).unwrap_or_default(),
            name,
            artist,
            year,
            genre,
            cover,
            tracks: views,
        })
    }

    /// A folder of the library: an album's, or the root itself for "".
    fn folder(&self, relative_dir: &str) -> Result<PathBuf> {
        let dir = if relative_dir.trim().is_empty() {
            self.root.clone()
        } else {
            self.resolve(relative_dir)?
        };
        if !dir.is_dir() {
            return Err(Error::not_found("That folder is no longer in the library."));
        }
        Ok(dir)
    }

    /// The audio files directly inside a folder, in name order.
    fn audio_files_in(dir: &Path) -> Vec<(String, PathBuf)> {
        let mut tracks: Vec<(String, PathBuf)> = Vec::new();
        for entry in WalkDir::new(dir).min_depth(1).max_depth(1) {
            let Ok(entry) = entry else {
                continue;
            };
            let name = entry.file_name().to_string_lossy();
            // Names starting with a dot are the library's own (staging, a
            // renumbering's parked files) and are not shown anywhere.
            if entry.file_type().is_file() && !name.starts_with('.') && is_audio_file(entry.path())
            {
                tracks.push((name.to_string(), entry.path().to_path_buf()));
            }
        }
        tracks.sort_by(|a, b| natural_cmp(&a.0, &b.0));
        tracks
    }

    /// Gives a track, or every track of an album, a new cover, or takes it
    /// away. Embedding the cover in each file is what players rely on;
    /// MediaMonkey, for one, shows one cover for an album when all of its
    /// tracks carry the same one.
    ///
    /// Returns how many files were changed.
    pub fn set_cover(
        &self,
        target: &CoverTarget,
        source: &CoverSource,
        also_save_file: bool,
    ) -> Result<usize> {
        let (folder, files) = match target {
            CoverTarget::Album { path } => {
                let folder = self.folder(path)?;
                let files = Self::audio_files_in(&folder)
                    .into_iter()
                    .map(|(_, path)| path)
                    .collect();
                // The library root is no place for a cover file: it holds everything.
                ((!path.trim().is_empty()).then_some(folder), files)
            }
            CoverTarget::Track { path } => (None, vec![self.resolve(path)?]),
        };
        if files.is_empty() {
            return Err(Error::not_found(
                "There are no audio files here to give a cover.",
            ));
        }
        for file in &files {
            if !file.is_file() {
                return Err(Error::not_found("That file is no longer in the library."));
            }
        }

        let cover = crate::covers::load(source)?;
        let mut changed = 0;
        let mut first_failure = None;
        for file in &files {
            let result =
                crate::tags::set_cover(file, cover.as_ref().map(|cover| cover.jpeg.as_slice()));
            match result {
                Ok(()) => changed += 1,
                Err(error) => {
                    first_failure.get_or_insert(error);
                }
            }
        }

        if let Some(folder) = &folder {
            let copy = folder.join(COVER_FILE);
            match &cover {
                // A file next to the tracks, for players that look for one
                // there and for Windows' folder pictures.
                Some(cover) if also_save_file => std::fs::write(&copy, &cover.jpeg)?,
                None => {
                    let _ = std::fs::remove_file(&copy);
                }
                Some(_) => {}
            }
        }

        match first_failure {
            None => Ok(changed),
            Some(error) => Err(Error::internal(format!(
                "The cover was set on {changed} of {} tracks; the rest failed: {error}",
                files.len()
            ))),
        }
    }

    /// Marks the tracks whose title says they are covers, in one folder or in
    /// the whole library. `source_titles` gives the video title each file was
    /// downloaded from, by its path relative to the library; a file the
    /// history knows nothing about is read by its own title.
    ///
    /// Only marks are added: a track that is already marked stays marked even
    /// when nothing in its title says "cover" any more, and a file that
    /// cannot be read or written is counted rather than stopping the rest.
    pub fn mark_covers(
        &self,
        relative_dir: Option<&str>,
        source_titles: &HashMap<String, String>,
    ) -> Result<CoverSweep> {
        let files: Vec<PathBuf> = match relative_dir {
            Some(dir) => {
                let folder = self.folder(dir)?;
                Self::audio_files_in(&folder)
                    .into_iter()
                    .map(|(_, path)| path)
                    .collect()
            }
            None => {
                let tree = self.scan()?;
                tree.unsorted
                    .iter()
                    .chain(
                        tree.artists
                            .iter()
                            .flat_map(|artist| artist.albums.iter())
                            .flat_map(|album| album.tracks.iter()),
                    )
                    .map(|track| self.root.join(&track.path))
                    .collect()
            }
        };

        let mut sweep = CoverSweep::default();
        for path in files {
            sweep.scanned += 1;
            let tags = match crate::tags::read(&path) {
                Ok(tags) => tags,
                Err(error) => {
                    sweep.failed += 1;
                    sweep.first_error.get_or_insert(error.message);
                    continue;
                }
            };
            let relative = self.relative_string(&path).unwrap_or_default();
            let downloaded_from = source_titles.get(&relative).map(String::as_str);
            // The video's own title is what said "(Cover)"; the file's title
            // has usually had that stripped, but a title typed by hand may
            // still carry it.
            let wanted =
                crate::metadata::cover_mark(downloaded_from.unwrap_or_default(), &tags.meta.title);
            if !wanted.is_cover {
                continue;
            }
            let names_an_artist = !wanted.original_artist.is_empty()
                && wanted.original_artist != tags.cover.original_artist;
            if tags.cover.is_cover && !names_an_artist {
                continue;
            }
            match crate::tags::mark_cover(&path, &wanted) {
                Ok(()) if tags.cover.is_cover => sweep.updated += 1,
                Ok(()) => sweep.marked += 1,
                Err(error) => {
                    sweep.failed += 1;
                    sweep.first_error.get_or_insert(error.message);
                }
            }
        }
        Ok(sweep)
    }

    /// Changes what makes the tracks in a folder an album (its name, its
    /// artist, year and genre, and whether they are covers) for every
    /// track, and re-files each one where the folder layout puts it now.
    /// Returns where each file ended up.
    pub fn edit_album(
        &self,
        relative_dir: &str,
        patch: &AlbumPatch,
        template: &str,
    ) -> Result<Vec<Rewritten>> {
        patch.validate()?;
        let folder = self.folder(relative_dir)?;
        let files = Self::audio_files_in(&folder);
        if files.is_empty() {
            return Err(Error::not_found("There are no audio files here."));
        }

        let mut rewritten = Vec::new();
        for (file_name, path) in &files {
            let current = crate::tags::read(path)
                .map(|tags| tags.meta)
                .unwrap_or_else(|_| TrackMeta {
                    title: title_from_file_name(file_name),
                    artist: TrackMeta::UNKNOWN_ARTIST.to_string(),
                    ..TrackMeta::pending()
                });
            let merged = patch.apply_to(current);
            let relative = self.relative_string(path)?;
            match self.write_tags(&relative, &merged, template, patch.cover.as_ref()) {
                Ok(entry) => rewritten.push(entry),
                Err(error) => {
                    return Err(Error::internal(format!(
                        "{} of {} tracks were updated; the rest were left alone: {error}",
                        rewritten.len(),
                        files.len()
                    )));
                }
            }
        }

        // The files may all have moved on to another folder.
        prune_empty_folders(&self.root, &folder);
        Ok(rewritten)
    }

    /// The front cover of one file as a `data:` URL.
    pub fn cover(&self, relative_file: &str) -> Result<Option<String>> {
        let path = self.resolve(relative_file)?;
        Ok(crate::tags::read_cover(&path)?.map(|(mime, data)| data_url(&mime, &data)))
    }

    /// Rewrites a file's tags and moves it to where the layout says it
    /// belongs now.
    ///
    /// `mark` says whether the track is a cover. Left out, the file keeps
    /// what it says already, so that editing a track's tags never loses the
    /// mark; given, it is what the file says afterwards, down to no mark at
    /// all.
    pub fn write_tags(
        &self,
        relative_file: &str,
        meta: &TrackMeta,
        template: &str,
        mark: Option<&CoverMark>,
    ) -> Result<Rewritten> {
        let path = self.resolve(relative_file)?;
        if !path.is_file() {
            return Err(Error::not_found("That file is no longer in the library."));
        }
        let meta = meta.for_disk();
        meta.validate()?;
        if let Some(mark) = mark {
            mark.validate()?;
        }
        let old_path = self.relative_string(&path)?;

        crate::tags::write(&path, &meta, None, mark)?;

        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp3")
            .to_ascii_lowercase();
        let relative = with_file_extension(
            render_template(template, &meta)
                .map_err(|reason| Error::internal(format!("Folder layout: {reason}")))?,
            &extension,
        );
        let wanted = self.root.join(&relative);
        let target = if same_path(&wanted, &path) {
            path.clone()
        } else {
            let target = unique_path(&wanted);
            move_file(&path, &target)?;
            target
        };
        let new_path = self.relative_string(&target)?;
        let file_name = target
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        Ok(Rewritten {
            old_path,
            new_path,
            file_name,
        })
    }

    /// Numbers a folder's tracks in the order given, 1 onward, and renames
    /// the files where the layout has the number in their names. `order`
    /// names every audio file of the folder exactly once, by its path
    /// relative to the library. Returns where each file came from and ended
    /// up, in the new order, and how many renames failed.
    pub fn reorder(
        &self,
        relative_dir: &str,
        order: &[String],
        template: &str,
    ) -> Result<ReorderOutcome> {
        if relative_dir.trim().is_empty() {
            return Err(Error::invalid_request(
                "The loose files at the top of the music folder are not an album to put in order.",
            ));
        }
        let folder = self.folder(relative_dir)?;
        // Files left parked by a reorder that was interrupted (a crash, a
        // power cut) go back to the names they came from, so that the album
        // is whole again before anything else happens. Their name says where
        // that was: ".ritsu-2.01 - Song.mp3" came from "01 - Song.mp3". To a
        // free form of the name: another track may have taken the original
        // meanwhile, and a leftover must not clobber it.
        let mut unrestored = 0;
        for entry in WalkDir::new(&folder).min_depth(1).max_depth(1) {
            let Ok(entry) = entry else { continue };
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(original) = name
                .strip_prefix(".ritsu-")
                .and_then(|rest| rest.split_once('.'))
            else {
                continue;
            };
            if original.1.is_empty() || !is_audio_file(&folder.join(original.1)) {
                // Not one of ours (a foreign ".ritsu-notes.txt"), or its
                // original name is not an audio file's.
                continue;
            }
            let back = folder.join(unique_path(&folder.join(original.1)));
            if move_file(entry.path(), &back).is_err() {
                unrestored += 1;
            }
        }
        if unrestored > 0 {
            return Err(Error::internal(format!(
                "{unrestored} track(s) are left under a name starting with \".ritsu-\" in the \
                 album's folder and could not be restored; move them back by hand and try again"
            )));
        }
        let files = Self::audio_files_in(&folder);
        if files.is_empty() {
            return Err(Error::not_found("There are no audio files here."));
        }
        // Every file of the folder once, and nothing else.
        let mut tracks: Vec<PathBuf> = Vec::new();
        for relative in order {
            let path = self.resolve(relative)?;
            if path.parent() != Some(folder.as_path()) {
                return Err(Error::invalid_request(
                    "Only the tracks of this album can be put in order.",
                ));
            }
            if !tracks.iter().any(|seen| same_path(seen, &path)) {
                tracks.push(path);
            }
        }
        if tracks.len() != files.len() {
            return Err(Error::invalid_request(
                "Name every track of the album once.",
            ));
        }

        // The numbers go into the tags first — every file read and checked
        // before any of them is written, so that a file whose tags cannot be
        // renamed stops the lot before anything has changed. The file is
        // named in the error; the album view shows such a file by its name,
        // so the title can be filled in and the order tried again. The tags
        // as they are now are kept, so that a failure later can put them
        // back along with the file names.
        let mut original_metas = Vec::with_capacity(tracks.len());
        let mut metas = Vec::with_capacity(tracks.len());
        for (index, path) in tracks.iter().enumerate() {
            let file_name = file_name_of(path);
            let original = crate::tags::read(path)
                .map(|tags| tags.meta)
                .unwrap_or_else(|_| TrackMeta {
                    title: title_from_file_name(&file_name),
                    artist: TrackMeta::UNKNOWN_ARTIST.to_string(),
                    ..TrackMeta::pending()
                });
            let mut numbered = original.clone();
            numbered.track_number = Some(index as u32 + 1);
            let numbered = numbered.for_disk();
            if let Err(error) = numbered.validate() {
                return Err(Error::invalid_request(format!(
                    "\"{file_name}\" cannot be put in order: {}",
                    error.message
                )));
            }
            original_metas.push(original);
            metas.push(numbered);
        }
        let mut write_failures = 0;
        let mut first_write_failure = None;
        for (path, meta) in tracks.iter().zip(&metas) {
            if let Err(error) = crate::tags::write(path, meta, None, None) {
                write_failures += 1;
                first_write_failure.get_or_insert(error);
            }
        }
        if write_failures > 0 {
            // Put the tags of the files that were written back, and leave
            // the file names alone.
            for (path, meta) in tracks.iter().zip(&original_metas) {
                let _ = crate::tags::write(path, meta, None, None);
            }
            return Err(Error::internal(format!(
                "{} of {} tracks could not be renumbered{}: {}",
                write_failures,
                tracks.len(),
                first_write_failure
                    .map(|error| format!(" (\"{error}\")"))
                    .unwrap_or_default(),
                "the album was left as it was"
            )));
        }

        // Then the files. A number's name may still be taken by the track
        // that is giving it up, so every file that moves is parked under a
        // name of its own first; the library leaves names starting with a
        // dot alone. The album is put in order, not moved: whatever the
        // layout renders for a single track, it stays in this folder —
        // otherwise a mere renumbering would scatter an album whose tracks
        // carry differing artists.
        let parked_at = |index: usize, path: &Path| {
            folder.join(format!(".ritsu-{index}.{}", file_name_of(path)))
        };
        // Where each moving file is now, where it came from, and where it is
        // going; the middle entry is what a rollback restores.
        let mut parked: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::with_capacity(tracks.len());
        for (index, (path, meta)) in tracks.iter().zip(&metas).enumerate() {
            let wanted = self.place_of(&folder, path, meta, template)?;
            if same_path(&wanted, path) {
                parked.push((path.clone(), path.clone(), wanted));
                continue;
            }
            let parked_path = parked_at(index, path);
            if let Err(error) = move_file(path, &parked_path) {
                // Everything parked so far goes back to where it came from,
                // with the tags it had, so that the album is exactly as it
                // was. A restore that fails itself is reported, not
                // swallowed: the user then has a hidden file to look at
                // rather than a quietly wrong library.
                let mut unrestored = 0;
                for (from, _, original) in parked.iter() {
                    if move_file(from, original).is_err() {
                        unrestored += 1;
                    }
                }
                // Every track's tags go back too — including the tracks that
                // were never parked, whose numbers were rewritten with all
                // the others.
                for (path, meta) in tracks.iter().zip(&original_metas) {
                    if crate::tags::write(path, meta, None, None).is_err() {
                        unrestored += 1;
                    }
                }
                let mut message = format!("The tracks could not be put in order: {error}");
                if unrestored > 0 {
                    message.push_str(&format!(", and {unrestored} file(s) had to be left under a name starting with \".ritsu-\" in the album's folder"));
                }
                return Err(Error::internal(message));
            }
            parked.push((parked_path, path.clone(), wanted.clone()));
        }

        let mut rewritten = Vec::with_capacity(parked.len());
        let mut misplaced = Vec::new();
        let mut failed_renames = 0;
        for (where_it_is, original, wanted) in parked {
            let mut final_path = wanted;
            // A file that needs no move is already in its new place, tags
            // and all.
            if !same_path(&where_it_is, &final_path) {
                let target = unique_path(&final_path);
                if let Err(error) = move_file(&where_it_is, &target) {
                    // Back to a free form of the name it came from, with its
                    // new number in the tags; the files that did move keep
                    // their new place, and the history follows them there —
                    // which is why this file is reported below, not lost.
                    // If even that move cannot be had, the file stays parked
                    // (hidden), and the failure is counted so the reorder is
                    // reported either way.
                    let side_spot = unique_path(&original);
                    let moved = move_file(&where_it_is, &side_spot);
                    let final_spot = if moved.is_ok() {
                        side_spot
                    } else {
                        unique_path(&where_it_is)
                    };
                    misplaced.push(Rewritten {
                        old_path: self.relative_string(&original)?,
                        new_path: self.relative_string(&final_spot)?,
                        file_name: file_name_of(&final_spot),
                    });
                    failed_renames += 1;
                    log::warn!("a track could not be renamed: {error}");
                    continue;
                }
                final_path = target;
            }
            rewritten.push(Rewritten {
                old_path: self.relative_string(&original)?,
                new_path: self.relative_string(&final_path)?,
                file_name: file_name_of(&final_path),
            });
        }
        Ok(ReorderOutcome {
            rewritten,
            misplaced,
            failed_renames,
        })
    }

    /// Where a renumbered file belongs: its folder, with the name the layout
    /// renders for it. The folder the album lives in does not follow the
    /// layout here — putting an album in order must not move it.
    fn place_of(
        &self,
        folder: &Path,
        path: &Path,
        meta: &TrackMeta,
        template: &str,
    ) -> Result<PathBuf> {
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp3")
            .to_ascii_lowercase();
        let rendered = with_file_extension(
            render_template(template, meta)
                .map_err(|reason| Error::internal(format!("Folder layout: {reason}")))?,
            &extension,
        );
        let name = rendered
            .file_name()
            .map(|name| name.to_os_string())
            .unwrap_or_default();
        Ok(folder.join(name))
    }
}

/// Puts the extension after the whole rendered name. `Path::with_extension`
/// would replace everything from the last dot of the name, and a title such
/// as "Here We Go (feat. kyOresu)" or "Mr. Brightside" has one that is not
/// an extension at all.
fn with_file_extension(rendered: PathBuf, extension: &str) -> PathBuf {
    // A layout of the user's own may already end in the extension written
    // out; that one is kept rather than doubled.
    let tail = format!(".{extension}");
    if rendered
        .as_os_str()
        .to_string_lossy()
        .to_lowercase()
        .ends_with(&tail.to_lowercase())
    {
        return rendered;
    }
    let mut named = rendered.into_os_string();
    named.push(tail);
    PathBuf::from(named)
}

/// The file's name, as text.
fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Removes a folder and, going up, any of its ancestors that it leaves
/// empty, up to (not including) `root`.
pub fn prune_empty_folders(root: &Path, folder: &Path) {
    for dir in folder.ancestors() {
        if dir == root || std::fs::remove_dir(dir).is_err() {
            break;
        }
    }
}

/// Whether two paths name the same file, allowing for `/` versus `\` and
/// for Windows being case-insensitive.
fn same_path(a: &Path, b: &Path) -> bool {
    fn text(part: Component<'_>) -> String {
        part.as_os_str().to_string_lossy().to_string()
    }
    let (a, b) = (
        a.components().collect::<Vec<_>>(),
        b.components().collect::<Vec<_>>(),
    );
    a.len() == b.len()
        && a.iter()
            .zip(&b)
            .all(|(x, y)| text(*x).eq_ignore_ascii_case(&text(*y)))
}

pub(crate) fn data_url(mime: &str, data: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

/// `03 - Song.mp3` becomes `Song`.
pub fn title_from_file_name(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let cleaned = TRACK_PREFIX.replace(stem, "");
    collapse_ws(&cleaned)
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    fn meta() -> TrackMeta {
        TrackMeta {
            title: "Song".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            album_artist: String::new(),
            track_number: Some(1),
            year: None,
            genre: String::new(),
        }
    }

    #[test]
    fn sanitizes_windows_file_names() {
        assert_eq!(sanitize_component("AC/DC"), "AC_DC");
        assert_eq!(sanitize_component("Song: Part 2"), "Song - Part 2");
        assert_eq!(sanitize_component("a<b>c\"d|e?f*g"), "a_b_c_d_e_f_g");
        assert_eq!(sanitize_component("  trailing dots... "), "trailing dots");
        assert_eq!(sanitize_component("   "), "Untitled");
        assert_eq!(sanitize_component("con"), "_con");
        assert_eq!(sanitize_component("LPT1.log"), "_LPT1.log");
        assert_eq!(sanitize_component("COM0"), "COM0");
        assert_eq!(
            sanitize_component("Chapter 1\nChapter 2"),
            "Chapter 1 Chapter 2"
        );
        assert_eq!(
            sanitize_component(&"x".repeat(500)).chars().count(),
            MAX_COMPONENT_CHARS
        );
    }

    #[test]
    fn clean_tag_value_is_a_single_bounded_line() {
        assert_eq!(clean_tag_value(" a \n b\t\tc "), "a b c");
        assert_eq!(clean_tag_value(&"é".repeat(600)).chars().count(), 500);
    }

    #[test]
    fn template_validation_reports_problems() {
        assert!(validate_template(DEFAULT_TEMPLATE).is_ok());
        assert!(validate_template("{artist}/{title}").is_ok());
        assert_eq!(
            validate_template("{artist}/{name}").unwrap_err(),
            "\"{name}\" is not a known placeholder"
        );
        assert!(validate_template("{artist}/{title").is_err());
        assert!(
            validate_template("{artist}/{album}").is_err(),
            "must end in title"
        );
        assert!(validate_template("/{artist}/{title}").is_err());
        assert!(validate_template("{artist}//{title}").is_err());
        assert!(validate_template("{artist}\\{title}").is_err());
        assert!(
            validate_template("{artist}/songs/{title}").is_err(),
            "literal-only segment"
        );
        assert!(validate_template("").is_err());
    }

    #[test]
    fn layout_drops_empty_folders_and_separators() {
        let mut m = meta();
        m.album = String::new();
        m.track_number = None;
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Artist/Song")
        );

        let mut m = meta();
        m.track_number = Some(3);
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Artist/Album/03 - Song")
        );

        let mut m = meta();
        m.year = None;
        assert_eq!(
            render_template("{artist}/[{year}] {album}/{track}. {title}", &m).unwrap(),
            PathBuf::from("Artist/Album/01. Song")
        );
        m.year = Some(1994);
        assert_eq!(
            render_template("{artist}/[{year}] {album}/{track}. {title}", &m).unwrap(),
            PathBuf::from("Artist/[1994] Album/01. Song")
        );
    }

    #[test]
    fn a_layout_that_names_the_extension_is_not_doubled() {
        let mut m = meta();
        m.title = "Song".into();
        assert_eq!(
            with_file_extension(
                render_template("{artist}/{album}/{track} - {title}.mp3", &m).unwrap(),
                "mp3"
            ),
            PathBuf::from("Artist/Album/01 - Song.mp3")
        );
        // The check is not case-sensitive.
        assert_eq!(
            with_file_extension(render_template("{artist}/{title}.MP3", &m).unwrap(), "mp3"),
            PathBuf::from("Artist/Song.MP3")
        );
        // A different extension is replaced by the file's own, as before.
        assert_eq!(
            with_file_extension(render_template("{artist}/{title}.flac", &m).unwrap(), "mp3"),
            PathBuf::from("Artist/Song.flac.mp3")
        );
    }

    #[test]
    fn a_title_with_a_dot_keeps_its_whole_name() {
        let m = meta();
        let named = |title: &str, extension: &str| {
            let mut meta = m.clone();
            meta.title = title.into();
            with_file_extension(render_template(DEFAULT_TEMPLATE, &meta).unwrap(), extension)
        };
        assert_eq!(
            named("Here We Go (feat. kyOresu)", "mp3"),
            PathBuf::from("Artist/Album/01 - Here We Go (feat. kyOresu).mp3")
        );
        assert_eq!(
            named("Mr. Brightside", "mp3"),
            PathBuf::from("Artist/Album/01 - Mr. Brightside.mp3")
        );
        // The extension the file already had is kept as it is.
        assert_eq!(
            named("Song", "MP3"),
            PathBuf::from("Artist/Album/01 - Song.MP3")
        );
    }

    #[test]
    fn the_album_artist_decides_the_folder_and_the_artist_stands_in_when_there_is_none() {
        let mut m = meta();
        m.artist = "Alohaii, Kyoresu".into();
        // No album artist: the track keeps its own artist's folder.
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Alohaii, Kyoresu/Album/01 - Song")
        );
        m.album_artist = "Alohaii".into();
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Alohaii/Album/01 - Song")
        );
        // The layout before albums were filed under their artist.
        assert_eq!(
            render_template(LEGACY_DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Alohaii, Kyoresu/Album/01 - Song")
        );
    }

    #[test]
    fn a_field_with_several_artists_names_the_folder_by_the_first() {
        let mut m = meta();
        m.artist = "Linkin Park; Jay-Z".into();
        m.album_artist.clear();
        // All of them stand in for the album artist, and the first names the folder.
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Linkin Park/Album/01 - Song")
        );
        assert_eq!(
            render_template(LEGACY_DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Linkin Park/Album/01 - Song")
        );
        m.album_artist = "Jay-Z; Linkin Park".into();
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Jay-Z/Album/01 - Song")
        );
        // A name with other punctuation is one name, separators that name nobody count for nothing.
        m.album_artist = " ;Earth, Wind & Fire; ".into();
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("Earth, Wind & Fire/Album/01 - Song")
        );
    }

    #[test]
    fn layout_sanitizes_each_folder() {
        let mut m = meta();
        m.artist = "AC/DC".into();
        m.album = "Who Made Who: The Movie".into();
        m.title = "Who Made Who?".into();
        assert_eq!(
            render_template(DEFAULT_TEMPLATE, &m).unwrap(),
            PathBuf::from("AC_DC/Who Made Who - The Movie/01 - Who Made Who_")
        );
    }

    #[test]
    fn very_long_names_are_shortened_to_fit() {
        let mut m = meta();
        m.artist = "A".repeat(500);
        m.album = "B".repeat(500);
        m.title = "C".repeat(500);
        let rendered = render_template(DEFAULT_TEMPLATE, &m).unwrap();
        let total: usize = rendered.components().map(|c| c.as_os_str().len()).sum();
        assert!(total <= MAX_PATH_CHARS - 60 + 2, "path was {total} chars");
    }

    #[test]
    fn unique_path_appends_a_counter() {
        let dir = TempDir::new().unwrap();
        let first = dir.path().join("Song.mp3");
        assert_eq!(unique_path(&first), first);
        fs::write(&first, b"x").unwrap();
        assert_eq!(unique_path(&first), dir.path().join("Song (2).mp3"));
        fs::write(dir.path().join("Song (2).mp3"), b"x").unwrap();
        assert_eq!(unique_path(&first), dir.path().join("Song (3).mp3"));
    }

    #[test]
    fn resolve_refuses_to_leave_the_library() {
        let dir = TempDir::new().unwrap();
        let library = Library::new(dir.path());
        assert!(library.resolve("Artist/Album/01 - Song.mp3").is_ok());
        assert!(library.resolve("../outside.mp3").is_err());
        assert!(library.resolve("Artist/../../outside.mp3").is_err());
        assert!(library.resolve("C:/Windows/win.ini").is_err());
        assert!(library.resolve("").is_err());
    }

    #[test]
    fn finalize_tags_and_moves_into_place() {
        const VIDEO: &str = "https://www.youtube.com/watch?v=abc";

        let dir = TempDir::new().unwrap();
        let library = Library::new(dir.path());
        let staging = library.staging_dir(7);
        fs::create_dir_all(&staging).unwrap();
        let staged = staging.join("abc.mp3");
        fs::write(&staged, b"not really audio").unwrap();
        // Tagging a non-audio file must fail rather than move it.
        assert!(library
            .finalize(
                7,
                &staged,
                None,
                &meta(),
                DEFAULT_TEMPLATE,
                &CoverMark::default(),
                VIDEO
            )
            .is_err());
        assert!(staged.exists());

        // A real one is tagged, filed where the layout says, and says which
        // video it came from.
        fs::write(&staged, sample_mp3()).unwrap();
        let file = library
            .finalize(
                7,
                &staged,
                None,
                &meta(),
                DEFAULT_TEMPLATE,
                &CoverMark::default(),
                VIDEO,
            )
            .unwrap();
        assert_eq!(file, "Artist/Album/01 - Song.mp3");
        assert!(!staging.exists());
        let filed = library.resolve(&file).unwrap();
        assert_eq!(
            crate::tags::read_source(&filed).unwrap().as_deref(),
            Some(VIDEO)
        );
        let tags = crate::tags::read(&filed).unwrap();
        assert_eq!(tags.meta.title, "Song");
        assert_eq!(tags.meta.track_number, Some(1));
    }

    #[test]
    fn title_comes_from_the_file_name_without_its_track_number() {
        assert_eq!(title_from_file_name("03 - Song.mp3"), "Song");
        assert_eq!(title_from_file_name("12. Song.flac"), "Song");
        assert_eq!(title_from_file_name("1) Song.mp3"), "Song");
        assert_eq!(title_from_file_name("1999.mp3"), "1999");
        assert_eq!(title_from_file_name("Song.mp3"), "Song");
    }

    #[test]
    fn scan_heals_the_leftovers_of_an_interrupted_reorder() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let album = root.join("Artist/Album");
        fs::create_dir_all(&album).unwrap();
        fs::write(album.join("01 - One.mp3"), sample_mp3()).unwrap();
        // Parked by a reorder that was interrupted, six folders deep or one.
        let parked = album.join(".ritsu-1.02 - Two.mp3");
        fs::write(&parked, sample_mp3()).unwrap();

        let tree = library_at(root).scan().unwrap();
        // The leftover is back at its original name, and listed.
        assert!(!parked.exists());
        assert_eq!(tree.artists.len(), 1);
        assert_eq!(tree.artists[0].albums[0].tracks.len(), 2);

        // A foreign hidden file is left alone.
        fs::write(album.join(".ritsu-notes.txt"), b"notes").unwrap();
        let tree = library_at(root).scan().unwrap();
        assert!(album.join(".ritsu-notes.txt").exists());
        assert_eq!(tree.artists[0].albums[0].tracks.len(), 2);
    }

    #[test]
    fn scan_groups_by_artist_and_album() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        for file in [
            "Queen/A Night At The Opera/02 - Song.mp3",
            "Queen/A Night At The Opera/10 - Song Ten.mp3",
            "Queen/Loose Track.mp3",
            "acdc/Back In Black/05 - Song.mp3",
            "Loose.mp3",
            ".ritsu-staging/1/x.mp3",
            "Queen/cover.jpg",
        ] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"x").unwrap();
        }

        let tree = library_at(root).scan().unwrap();
        assert_eq!(tree.track_count(), 5);
        assert_eq!(tree.artists.len(), 2);
        // Case-insensitive grouping, so "Queen" and "queen" share one artist.
        assert_eq!(tree.artists[0].name, "acdc");
        assert_eq!(tree.artists[1].name, "Queen");
        let queen = &tree.artists[1];
        assert_eq!(queen.albums.len(), 2);
        assert_eq!(queen.albums[0].name, "(no album)");
        assert_eq!(queen.albums[1].path, "Queen/A Night At The Opera");
        let tracks = &queen.albums[1].tracks;
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].title, "Song");
        assert_eq!(tracks[1].title, "Song Ten");
        assert_eq!(tracks[0].path, "Queen/A Night At The Opera/02 - Song.mp3");
        assert_eq!(tree.unsorted[0].title, "Loose");
    }

    fn library_at(root: &Path) -> Library {
        Library::new(root)
    }

    #[test]
    fn album_reads_tags_and_falls_back_to_file_names() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let album_dir = root.join("Artist/Album");
        fs::create_dir_all(&album_dir).unwrap();
        fs::write(album_dir.join("01 - From Name.mp3"), b"broken audio").unwrap();
        let tagged = album_dir.join("02 - Tagged.mp3");
        fs::write(&tagged, sample_mp3()).unwrap();
        let mut m = meta();
        m.title = "Real Title".into();
        m.year = Some(2001);
        crate::tags::write(&tagged, &m, None, None).unwrap();

        let detail = Library::new(root).album("Artist/Album").unwrap();
        assert_eq!(detail.name, "Album");
        assert_eq!(detail.artist, "Artist");
        assert_eq!(detail.year, Some(2001));
        assert_eq!(detail.tracks.len(), 2);
        assert_eq!(detail.tracks[0].meta.title, "From Name");
        assert_eq!(detail.tracks[1].meta.title, "Real Title");
        assert_eq!(detail.tracks[1].path, "Artist/Album/02 - Tagged.mp3");
        assert_eq!(detail.cover, None);
    }

    #[test]
    fn an_artist_folder_reads_as_tracks_without_an_album() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("Artist")).unwrap();
        fs::write(root.join("Artist/Loose.mp3"), b"not audio").unwrap();

        let detail = Library::new(root).album("Artist").unwrap();
        assert_eq!(detail.name, "(no album)");
        assert_eq!(detail.artist, "Artist");
        assert_eq!(detail.tracks[0].meta.title, "Loose");

        let loose = Library::new(root).album("").unwrap();
        assert_eq!(loose.name, "Unsorted");
    }

    #[test]
    fn the_album_view_says_which_tracks_are_covers() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let album_dir = root.join("Artist/Album");
        fs::create_dir_all(&album_dir).unwrap();
        let mut m = meta();
        m.genre = "Pop".into();
        for (name, mark) in [
            ("01 - Plain.mp3", CoverMark::default()),
            (
                "02 - Cover.mp3",
                CoverMark {
                    is_cover: true,
                    original_artist: "The Beatles".into(),
                },
            ),
        ] {
            let path = album_dir.join(name);
            fs::write(&path, sample_mp3()).unwrap();
            crate::tags::write(&path, &m, None, Some(&mark)).unwrap();
        }

        let detail = Library::new(root).album("Artist/Album").unwrap();
        let covers: Vec<(bool, &str)> = detail
            .tracks
            .iter()
            .map(|track| (track.is_cover, track.original_artist.as_str()))
            .collect();
        assert_eq!(covers, vec![(false, ""), (true, "The Beatles")]);
        // The keyword is not shown as a genre of its own.
        assert_eq!(detail.tracks[1].meta.genre, "Pop");
        assert_eq!(detail.genre, "Pop");
    }

    /// A library with one album of tagged files, and the video titles the
    /// history knows them by.
    fn library_with_covers() -> (TempDir, Library, HashMap<String, String>) {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let album = root.join("Artist/Album");
        fs::create_dir_all(&album).unwrap();
        for (name, title) in [
            ("01 - Yesterday.mp3", "Yesterday"),
            ("02 - Something.mp3", "Something"),
            ("03 - Plain.mp3", "Plain"),
            ("04 - Hand Typed.mp3", "Hand Typed (Cover)"),
        ] {
            let path = album.join(name);
            fs::write(&path, sample_mp3()).unwrap();
            let mut m = meta();
            m.title = title.into();
            crate::tags::write(&path, &m, None, None).unwrap();
        }
        let mut titles = HashMap::new();
        titles.insert(
            "Artist/Album/01 - Yesterday.mp3".to_string(),
            "Someone - Yesterday (Cover)".to_string(),
        );
        titles.insert(
            "Artist/Album/02 - Something.mp3".to_string(),
            "Someone - Something (originally by The Beatles)".to_string(),
        );
        titles.insert(
            "Artist/Album/03 - Plain.mp3".to_string(),
            "Someone - Plain (Official Video)".to_string(),
        );
        (dir, library, titles)
    }

    #[test]
    fn marking_covers_reads_the_title_a_track_was_downloaded_from() {
        let (_dir, library, mut titles) = library_with_covers();

        let sweep = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(
            sweep,
            CoverSweep {
                scanned: 4,
                marked: 3,
                updated: 0,
                failed: 0,
                first_error: None,
            }
        );

        let detail = library.album("Artist/Album").unwrap();
        let covers: Vec<(bool, &str)> = detail
            .tracks
            .iter()
            .map(|track| (track.is_cover, track.original_artist.as_str()))
            .collect();
        // The third track's video title says nothing about a cover, and the
        // fourth is known to no history but says so in its own title.
        assert_eq!(
            covers,
            vec![(true, ""), (true, "The Beatles"), (false, ""), (true, "")]
        );

        // Running it again finds nothing new to do.
        let again = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(again.marked, 0);
        assert_eq!(again.updated, 0);

        // A cover that learns whom it was by is updated, not marked again.
        titles.insert(
            "Artist/Album/01 - Yesterday.mp3".to_string(),
            "Someone - Yesterday (The Beatles cover)".to_string(),
        );
        let updated = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(updated.marked, 0);
        assert_eq!(updated.updated, 1);
        let detail = library.album("Artist/Album").unwrap();
        assert_eq!(detail.tracks[0].original_artist, "The Beatles");
        // Still one keyword, beside the track's own genre.
        let tags = crate::tags::read(&library.resolve("Artist/Album/01 - Yesterday.mp3").unwrap())
            .unwrap();
        assert_eq!(tags.meta.title, "Yesterday");
    }

    #[test]
    fn marking_covers_only_touches_the_folder_it_is_given() {
        let (_dir, library, mut titles) = library_with_covers();
        let other = library.root.join("Other/Album");
        fs::create_dir_all(&other).unwrap();
        let path = other.join("01 - Else.mp3");
        fs::write(&path, sample_mp3()).unwrap();
        crate::tags::write(&path, &meta(), None, None).unwrap();
        titles.insert(
            "Other/Album/01 - Else.mp3".to_string(),
            "Someone - Else (Cover)".to_string(),
        );

        let folder = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(folder.scanned, 4);
        assert_eq!(folder.marked, 3);
        assert!(!library.album("Other/Album").unwrap().tracks[0].is_cover);

        // With no folder, the whole library is looked at.
        let whole = library.mark_covers(None, &titles).unwrap();
        assert_eq!(whole.scanned, 5);
        assert_eq!(whole.marked, 1);
        assert!(library.album("Other/Album").unwrap().tracks[0].is_cover);
    }

    #[test]
    fn marking_covers_counts_the_files_it_cannot_read() {
        let (_dir, library, titles) = library_with_covers();
        fs::write(
            library.root.join("Artist/Album/05 - Broken.mp3"),
            b"not audio",
        )
        .unwrap();

        let sweep = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(sweep.scanned, 5);
        assert_eq!(sweep.marked, 3);
        assert_eq!(sweep.failed, 1);
        assert!(sweep.first_error.is_some());
    }

    #[test]
    fn a_marked_track_stays_marked_when_its_title_no_longer_says_so() {
        let (_dir, library, mut titles) = library_with_covers();
        library.mark_covers(Some("Artist/Album"), &titles).unwrap();

        titles.insert(
            "Artist/Album/01 - Yesterday.mp3".to_string(),
            "Someone - Yesterday (Official Video)".to_string(),
        );
        let sweep = library.mark_covers(Some("Artist/Album"), &titles).unwrap();
        assert_eq!(sweep.marked, 0);
        assert_eq!(sweep.updated, 0);
        assert!(library.album("Artist/Album").unwrap().tracks[0].is_cover);
    }

    #[test]
    fn write_tags_retags_and_refiles() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let file = root.join("Old Artist/Old Album/01 - Old.mp3");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, sample_mp3()).unwrap();
        crate::tags::write(&file, &meta(), None, None).unwrap();

        let mut m = meta();
        m.artist = "New Artist".into();
        m.title = "New Title".into();
        m.track_number = Some(4);
        let rewritten = library
            .write_tags(
                "Old Artist/Old Album/01 - Old.mp3",
                &m,
                DEFAULT_TEMPLATE,
                None,
            )
            .unwrap();
        assert_eq!(rewritten.old_path, "Old Artist/Old Album/01 - Old.mp3");
        assert_eq!(rewritten.new_path, "New Artist/Album/04 - New Title.mp3");
        assert_eq!(rewritten.file_name, "04 - New Title.mp3");
        assert!(!file.exists());
        let tags = crate::tags::read(&root.join(&rewritten.new_path)).unwrap();
        assert_eq!(tags.meta.artist, "New Artist");

        // Writing the same tags again leaves the file where it is.
        let again = library
            .write_tags(&rewritten.new_path, &m, DEFAULT_TEMPLATE, None)
            .unwrap();
        assert_eq!(again.new_path, rewritten.new_path);
    }

    #[test]
    fn editing_a_track_sets_or_clears_its_cover_mark() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let file = root.join("Artist/Album/01 - Song.mp3");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, sample_mp3()).unwrap();
        crate::tags::write(&file, &meta(), None, None).unwrap();
        let cover_of = |path: &str| crate::tags::read(&root.join(path)).unwrap().cover;

        // Editing the tags alone leaves the file unmarked.
        library
            .write_tags(
                "Artist/Album/01 - Song.mp3",
                &meta(),
                DEFAULT_TEMPLATE,
                None,
            )
            .unwrap();
        assert_eq!(cover_of("Artist/Album/01 - Song.mp3"), CoverMark::default());

        // Saying so marks it, with the original artist.
        let named = CoverMark {
            is_cover: true,
            original_artist: "The Beatles".into(),
        };
        library
            .write_tags(
                "Artist/Album/01 - Song.mp3",
                &meta(),
                DEFAULT_TEMPLATE,
                Some(&named),
            )
            .unwrap();
        assert_eq!(cover_of("Artist/Album/01 - Song.mp3"), named);

        // A mark without a name drops the one that was there.
        let unnamed = CoverMark {
            is_cover: true,
            original_artist: String::new(),
        };
        library
            .write_tags(
                "Artist/Album/01 - Song.mp3",
                &meta(),
                DEFAULT_TEMPLATE,
                Some(&unnamed),
            )
            .unwrap();
        assert_eq!(cover_of("Artist/Album/01 - Song.mp3"), unnamed);

        // And a mark that is not a cover takes the mark away.
        library
            .write_tags(
                "Artist/Album/01 - Song.mp3",
                &meta(),
                DEFAULT_TEMPLATE,
                Some(&CoverMark::default()),
            )
            .unwrap();
        assert_eq!(cover_of("Artist/Album/01 - Song.mp3"), CoverMark::default());
        // The rest of the tags are still what was asked for; an album without
        // an album artist is filed under the track's artist.
        let tags = crate::tags::read(&file).unwrap().meta;
        assert_eq!(tags.title, meta().title);
        assert_eq!(tags.artist, meta().artist);
        assert_eq!(tags.album, meta().album);
        assert_eq!(tags.album_artist, meta().artist);

        // A name nobody could have typed is refused before the file is touched.
        let too_long = CoverMark {
            is_cover: true,
            original_artist: "x".repeat(501),
        };
        assert!(library
            .write_tags(
                "Artist/Album/01 - Song.mp3",
                &meta(),
                DEFAULT_TEMPLATE,
                Some(&too_long)
            )
            .is_err());
        assert_eq!(cover_of("Artist/Album/01 - Song.mp3"), CoverMark::default());
    }

    #[test]
    fn empty_folders_are_pruned_up_to_the_root() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("library");
        let gone = root.join("Artist/Album");
        fs::create_dir_all(&gone).unwrap();
        let kept = root.join("Artist/Other");
        fs::create_dir_all(&kept).unwrap();
        fs::write(kept.join("keep.txt"), b"x").unwrap();

        prune_empty_folders(&root, &gone);
        assert!(!gone.exists(), "the empty album folder goes");
        assert!(kept.exists(), "a folder that still has something stays");
        assert!(root.is_dir(), "the library root is never removed");

        // The root itself is left alone, and a file path is no folder to remove.
        prune_empty_folders(&root, &root);
        prune_empty_folders(&root, &kept.join("keep.txt"));
        assert!(root.is_dir());
    }

    #[test]
    fn an_album_cover_reaches_every_track_in_the_folder() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        for name in [
            "Old/Album/01 - One.mp3",
            "Old/Album/02 - Two.mp3",
            "Elsewhere/Other.mp3",
        ] {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
        }
        // The sources go through image decoding, so use a real tiny image.
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(2, 2, image::Rgba([10, 20, 30, 255]))
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let file = root.join("pick.png");
        fs::write(&file, bytes.into_inner()).unwrap();

        let changed = library
            .set_cover(
                &CoverTarget::Album {
                    path: "Old/Album".into(),
                },
                &CoverSource::File {
                    path: file.to_string_lossy().to_string(),
                },
                true,
            )
            .unwrap();
        assert_eq!(changed, 2);
        for name in ["Old/Album/01 - One.mp3", "Old/Album/02 - Two.mp3"] {
            assert!(crate::tags::read_cover(&root.join(name)).unwrap().is_some());
        }
        assert!(crate::tags::read_cover(&root.join("Elsewhere/Other.mp3"))
            .unwrap()
            .is_none());
        assert!(root.join("Old/Album/cover.jpg").is_file());

        // Removing it takes it out of every track and the folder.
        library
            .set_cover(
                &CoverTarget::Album {
                    path: "Old/Album".into(),
                },
                &CoverSource::Remove,
                true,
            )
            .unwrap();
        assert!(
            crate::tags::read_cover(&root.join("Old/Album/01 - One.mp3"))
                .unwrap()
                .is_none()
        );
        assert!(!root.join("Old/Album/cover.jpg").exists());

        // One track alone.
        library
            .set_cover(
                &CoverTarget::Track {
                    path: "Elsewhere/Other.mp3".into(),
                },
                &CoverSource::File {
                    path: file.to_string_lossy().to_string(),
                },
                false,
            )
            .unwrap();
        assert!(crate::tags::read_cover(&root.join("Elsewhere/Other.mp3"))
            .unwrap()
            .is_some());
        assert!(!root.join("Elsewhere/cover.jpg").exists(), "not asked for");
    }

    #[test]
    fn editing_an_album_retags_and_refiles_all_of_its_tracks() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        for name in [
            "Old Artist/Old Album/01 - One.mp3",
            "Old Artist/Old Album/02 - Two.mp3",
        ] {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let first = name.contains("One");
            let mut tags = meta();
            tags.title = if first { "One" } else { "Two" }.into();
            tags.track_number = Some(if first { 1 } else { 2 });
            crate::tags::write(&path, &tags, None, None).unwrap();
        }

        let patch = AlbumPatch {
            album: Some("New Album".into()),
            album_artist: Some("Someone".into()),
            year: Some(1999),
            genre: Some("Jazz".into()),
            cover: None,
        };
        let rewritten = library
            .edit_album("Old Artist/Old Album", &patch, DEFAULT_TEMPLATE)
            .unwrap();
        assert_eq!(rewritten.len(), 2);
        // The album follows its artist, not the artist of either track.
        assert_eq!(rewritten[1].new_path, "Someone/New Album/02 - Two.mp3");
        assert!(
            !root.join("Old Artist/Old Album").exists(),
            "the empty folder goes"
        );
        let tags = crate::tags::read(&root.join(&rewritten[0].new_path))
            .unwrap()
            .meta;
        assert_eq!(tags.album, "New Album");
        assert_eq!(tags.album_artist, "Someone");
        assert_eq!(tags.year, Some(1999));
        assert_eq!(tags.genre, "Jazz");
        // Track numbers and titles are untouched.
        assert_eq!(tags.track_number, Some(1));
        assert_eq!(tags.title, "One");

        // Clearing, and leaving alone.
        let patch = AlbumPatch {
            year: Some(0),
            genre: Some(String::new()),
            ..AlbumPatch::default()
        };
        library
            .edit_album("Someone/New Album", &patch, DEFAULT_TEMPLATE)
            .unwrap();
        let tags = crate::tags::read(&root.join("Someone/New Album/01 - One.mp3"))
            .unwrap()
            .meta;
        assert_eq!(tags.year, None);
        assert_eq!(tags.genre, "");
        assert_eq!(tags.album, "New Album");

        assert!(library
            .edit_album("Does Not Exist", &AlbumPatch::default(), DEFAULT_TEMPLATE)
            .is_err());
    }

    #[test]
    fn an_album_edit_marks_or_clears_every_track() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        // Track numbers that match the file names, so that the album edit
        // re-files nothing and the names below stay true.
        for (name, number, title) in [("01 - One.mp3", 1, "One"), ("02 - Two.mp3", 2, "Two")] {
            let path = root.join(format!("Artist/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let mut tags = meta();
            tags.title = title.into();
            tags.track_number = Some(number);
            crate::tags::write(&path, &tags, None, None).unwrap();
        }
        let mark_of = |name: &str| {
            crate::tags::read(&root.join(format!("Artist/Album/{name}")))
                .unwrap()
                .cover
        };
        let named = CoverMark {
            is_cover: true,
            original_artist: "The Beatles".into(),
        };

        // Saying nothing about covers leaves each track as it was.
        library
            .edit_album(
                "Artist/Album",
                &AlbumPatch {
                    year: Some(1999),
                    ..AlbumPatch::default()
                },
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(mark_of("01 - One.mp3"), CoverMark::default());

        // Marking them all gives every one the same original artist.
        library
            .edit_album(
                "Artist/Album",
                &AlbumPatch {
                    cover: Some(named.clone()),
                    ..AlbumPatch::default()
                },
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(mark_of("01 - One.mp3"), named);
        assert_eq!(mark_of("02 - Two.mp3"), named);

        // And a mark that is not a cover takes the mark off them all.
        library
            .edit_album(
                "Artist/Album",
                &AlbumPatch {
                    cover: Some(CoverMark::default()),
                    ..AlbumPatch::default()
                },
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(mark_of("01 - One.mp3"), CoverMark::default());
        assert_eq!(mark_of("02 - Two.mp3"), CoverMark::default());
        // The other tags are still there.
        assert_eq!(
            crate::tags::read(&root.join("Artist/Album/01 - One.mp3"))
                .unwrap()
                .meta
                .year,
            Some(1999)
        );
    }

    #[test]
    fn leftovers_of_an_interrupted_reorder_are_restored_and_ordered() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let write = |name: &str, title: &str, number: u32| {
            let path = root.join(format!("Artist/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let mut tags = meta();
            tags.title = title.into();
            tags.track_number = Some(number);
            crate::tags::write(&path, &tags, None, None).unwrap();
        };
        write("01 - One.mp3", "One", 1);
        write("02 - Two.mp3", "Two", 2);
        // A track parked under a hidden name, as a killed reorder leaves it.
        let parked = root.join("Artist/Album/.ritsu-1.03 - Three.mp3");
        fs::write(&parked, sample_mp3()).unwrap();
        let mut tags = meta();
        tags.title = "Three".into();
        tags.track_number = Some(3);
        crate::tags::write(&parked, &tags, None, None).unwrap();
        let path_of = |name: &str| format!("Artist/Album/{name}");
        let names_in = |dir: &Path| -> Vec<String> {
            let mut names = WalkDir::new(dir)
                .min_depth(1)
                .max_depth(1)
                .into_iter()
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect::<Vec<_>>();
            names.sort();
            names
        };

        // The next reorder puts it back first, and orders the whole album.
        let outcome = library
            .reorder(
                "Artist/Album",
                &[
                    path_of("01 - One.mp3"),
                    path_of("02 - Two.mp3"),
                    // The restored file, by the name it came from.
                    path_of("03 - Three.mp3"),
                ],
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(outcome.failed_renames, 0);
        assert_eq!(outcome.rewritten.len(), 3);
        let album = root.join("Artist/Album");
        assert_eq!(
            names_in(&album),
            ["01 - One.mp3", "02 - Two.mp3", "03 - Three.mp3"]
        );
        assert!(!parked.exists());
        let tags = crate::tags::read(&album.join("03 - Three.mp3"))
            .unwrap()
            .meta;
        assert_eq!(tags.track_number, Some(3));
    }

    #[test]
    fn the_album_view_does_not_show_the_librarys_own_hidden_names() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let album = root.join("Artist/Album");
        fs::create_dir_all(&album).unwrap();
        fs::write(album.join("01 - One.mp3"), sample_mp3()).unwrap();
        fs::write(album.join(".ritsu-0.01 - One.mp3"), sample_mp3()).unwrap();

        let detail = library.album("Artist/Album").unwrap();
        assert_eq!(detail.tracks.len(), 1);
        assert_eq!(detail.tracks[0].file_name, "01 - One.mp3");
    }

    #[test]
    fn putting_an_album_in_order_renumbers_it_and_renames_the_files() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let write = |name: &str, title: &str, number: u32| {
            let path = root.join(format!("Artist/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let mut tags = meta();
            tags.title = title.into();
            tags.track_number = Some(number);
            crate::tags::write(&path, &tags, None, None).unwrap();
        };
        let path_of = |name: &str| format!("Artist/Album/{name}");
        let names_in = |dir: &Path| -> Vec<String> {
            let mut names = WalkDir::new(dir)
                .min_depth(1)
                .max_depth(1)
                .into_iter()
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect::<Vec<_>>();
            names.sort();
            names
        };

        write("01 - One.mp3", "One", 1);
        write("02 - Two.mp3", "Two", 2);
        write("03 - Three.mp3", "Three", 3);
        let album = root.join("Artist/Album");

        // Three, One, Two is the order now.
        let outcome = library
            .reorder(
                "Artist/Album",
                &[
                    path_of("03 - Three.mp3"),
                    path_of("01 - One.mp3"),
                    path_of("02 - Two.mp3"),
                ],
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(outcome.failed_renames, 0);
        let rewritten = &outcome.rewritten;
        assert_eq!(
            rewritten
                .iter()
                .map(|entry| (entry.old_path.as_str(), entry.new_path.as_str()))
                .collect::<Vec<_>>(),
            [
                ("Artist/Album/03 - Three.mp3", "Artist/Album/01 - Three.mp3"),
                ("Artist/Album/01 - One.mp3", "Artist/Album/02 - One.mp3"),
                ("Artist/Album/02 - Two.mp3", "Artist/Album/03 - Two.mp3"),
            ]
        );
        // Nothing is left behind under a parked name.
        assert_eq!(
            names_in(&album),
            ["01 - Three.mp3", "02 - One.mp3", "03 - Two.mp3"]
        );
        let tags = crate::tags::read(&album.join("01 - Three.mp3"))
            .unwrap()
            .meta;
        assert_eq!(tags.track_number, Some(1));
        assert_eq!(tags.title, "Three");

        // Tracks with the same title: a number's name is still taken when the
        // track taking it over is renamed.
        fs::remove_file(album.join("02 - One.mp3")).unwrap();
        fs::remove_file(album.join("03 - Two.mp3")).unwrap();
        write("02 - Same.mp3", "Same", 2);
        let outcome = library
            .reorder(
                "Artist/Album",
                &[path_of("02 - Same.mp3"), path_of("01 - Three.mp3")],
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(outcome.failed_renames, 0);
        assert_eq!(outcome.rewritten[0].new_path, "Artist/Album/01 - Same.mp3");
        assert_eq!(outcome.rewritten[1].new_path, "Artist/Album/02 - Three.mp3");
        assert_eq!(names_in(&album), ["01 - Same.mp3", "02 - Three.mp3"]);

        // Every track once, and only this album's.
        let error = library
            .reorder(
                "Artist/Album",
                &[path_of("01 - Same.mp3")],
                DEFAULT_TEMPLATE,
            )
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::InvalidRequest);
        let error = library
            .reorder(
                "Artist/Album",
                &[
                    path_of("01 - Same.mp3"),
                    "Artist/Album/../02 - Three.mp3".to_string(),
                ],
                DEFAULT_TEMPLATE,
            )
            .unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::InvalidRequest);
        let error = library.reorder("", &[path_of("01 - Same.mp3")], DEFAULT_TEMPLATE);
        assert!(error.is_err());
    }

    #[test]
    fn a_renumbering_keeps_the_folder_even_where_the_fallback_would_move_it() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        // The second track has no album artist, so the layout's fallback
        // ({artist}) renders a folder of its own — one a renumbering must
        // not move it into.
        let write = |name: &str, title: &str, artist: &str, album_artist: &str| {
            let path = root.join(format!("Alohaii/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let mut tags = meta();
            tags.title = title.into();
            tags.artist = artist.into();
            tags.album_artist = album_artist.into();
            crate::tags::write(&path, &tags, None, None).unwrap();
        };
        write("01 - First.mp3", "First", "Alohaii", "Alohaii");
        write("02 - Second.mp3", "Second", "Alohaii, Kyoresu", "");

        let outcome = library
            .reorder(
                "Alohaii/Album",
                &[
                    "Alohaii/Album/02 - Second.mp3".into(),
                    "Alohaii/Album/01 - First.mp3".into(),
                ],
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        assert_eq!(outcome.failed_renames, 0);
        assert_eq!(
            outcome.rewritten[0].new_path,
            "Alohaii/Album/01 - Second.mp3"
        );
        assert_eq!(
            outcome.rewritten[1].new_path,
            "Alohaii/Album/02 - First.mp3"
        );
        assert!(root.join("Alohaii/Album/01 - Second.mp3").is_file());
        assert!(root.join("Alohaii/Album/02 - First.mp3").is_file());
    }

    #[test]
    fn putting_a_multi_artist_album_in_order_keeps_it_in_its_folder() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let library = Library::new(root);
        let write = |name: &str, title: &str, artist: &str| {
            let path = root.join(format!("Alohaii/Album/{name}"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, sample_mp3()).unwrap();
            let mut tags = meta();
            tags.title = title.into();
            tags.artist = artist.into();
            tags.album_artist = "Alohaii".into();
            crate::tags::write(&path, &tags, None, None).unwrap();
        };
        write("01 - First.mp3", "First", "Alohaii");
        write("02 - Second.mp3", "Second", "Alohaii, Kyoresu");

        let outcome = library
            .reorder(
                "Alohaii/Album",
                &[
                    "Alohaii/Album/02 - Second.mp3".into(),
                    "Alohaii/Album/01 - First.mp3".into(),
                ],
                DEFAULT_TEMPLATE,
            )
            .unwrap();
        // Both stay in the album's folder, whoever sings them: a renumbering
        // is not a refiling.
        assert_eq!(outcome.failed_renames, 0);
        assert_eq!(
            outcome.rewritten[0].new_path,
            "Alohaii/Album/01 - Second.mp3"
        );
        assert_eq!(
            outcome.rewritten[1].new_path,
            "Alohaii/Album/02 - First.mp3"
        );
        assert!(root.join("Alohaii/Album/01 - Second.mp3").is_file());
    }

    fn sample_mp3() -> Vec<u8> {
        let mut frame = vec![0xFF, 0xFB, 0x90, 0x64];
        frame.resize(417, 0);
        frame.repeat(4)
    }
}
