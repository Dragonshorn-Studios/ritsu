//! Reading and writing tags and cover art, through `lofty`.
//!
//! Ritsu is the only thing that writes tags into the library, so a file's
//! tags and its place in the folder layout never disagree. A player may move
//! the file all the same, which is why each says which video it came from
//! ([`SOURCE_FRAME`]).

use std::fs;
use std::io::{Cursor, ErrorKind, Read};
use std::path::{Path, PathBuf};

use lofty::config::{ParseOptions, WriteOptions};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::id3::v2::{ExtendedTextFrame, Frame, Id3v2Tag};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::Accessor;
use lofty::probe::Probe;
use lofty::tag::items::Timestamp;
use lofty::tag::{ItemKey, ItemValue, Tag, TagItem, TagType};
use lofty::TextEncoding;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::model::{join_values, split_values, TrackMeta};
use crate::util::collapse_ws;

/// ID3v2's predefined genre for a cover, which players that know the keyword
/// show as "Cover". `lofty` turns it into that word when it reads a tag.
const COVER_GENRE: &str = "CR";

/// The name of the frame in which a file says which video it was downloaded
/// from: a text frame of Ritsu's own (`TXXX`). MediaMonkey keeps such frames
/// in its library, so a file stays known once the player has moved it and
/// changed its tags. The frame ID3v2 names for a track's webpage, `WOAS`, is
/// left out of the library.
pub(crate) const SOURCE_FRAME: &str = "RITSU_URL";

/// The longest original artist a mark may name, as for a tag's text.
const MAX_ORIGINAL_ARTIST: usize = 500;

/// What says a track is a cover of someone else's song.
///
/// ID3v2 has no frame for it, so it is said the way the specification
/// offers: the `CR` genre keyword beside the track's own genre, and `TOPE`,
/// the original artist, when it is known.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverMark {
    pub is_cover: bool,
    /// Whom the song was originally by, empty when it is not known.
    pub original_artist: String,
}

impl CoverMark {
    /// Both marks together: a cover if either says so, and the original
    /// artist from whichever names one.
    pub fn merged(&self, other: &Self) -> Self {
        Self {
            is_cover: self.is_cover || other.is_cover,
            original_artist: if self.original_artist.trim().is_empty() {
                other.original_artist.trim().to_string()
            } else {
                self.original_artist.trim().to_string()
            },
        }
    }

    /// A mark as it is kept and written: single spaces, and no original
    /// artist when it is not a cover, as there is no one for it to be
    /// originally by.
    pub fn normalized(&self) -> Self {
        Self {
            is_cover: self.is_cover,
            original_artist: if self.is_cover {
                collapse_ws(self.original_artist.trim())
            } else {
                String::new()
            },
        }
    }

    /// Checks a mark someone typed, the way a track's tags are checked.
    pub fn validate(&self) -> Result<()> {
        if self.original_artist.chars().count() > MAX_ORIGINAL_ARTIST {
            return Err(Error::invalid_request(format!(
                "The original artist is too long ({MAX_ORIGINAL_ARTIST} characters at most)."
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackTags {
    pub meta: TrackMeta,
    pub duration_sec: Option<u64>,
    pub cover: CoverMark,
}

fn open(path: &Path, with_properties: bool) -> Result<lofty::file::TaggedFile> {
    Probe::open(path)
        .map_err(|error| could_not("open", path, &error))?
        .options(ParseOptions::new().read_properties(with_properties))
        .read()
        .map_err(|error| could_not("read tags from", path, &error))
}

/// Why a file's tags could not be reached, in words. A file another program
/// is holding, as a player holds one that is playing, is "unavailable" rather
/// than broken: it lets go in time.
fn could_not(what: &str, path: &Path, error: &(impl std::error::Error + 'static)) -> Error {
    if held_elsewhere(error) {
        return in_use(path);
    }
    Error::internal(format!("Could not {what} {}: {error}", path.display()))
}

fn in_use(path: &Path) -> Error {
    Error::unavailable(format!("{} is in use by another program.", path.display()))
}

/// Whether an error comes from another program holding the file without
/// leaving room to write to it.
fn held_elsewhere(error: &(impl std::error::Error + 'static)) -> bool {
    let mut cause = Some(error as &dyn std::error::Error);
    while let Some(error) = cause {
        if let Some(io) = error.downcast_ref::<std::io::Error>() {
            return matches!(io.raw_os_error(), Some(32) | Some(33));
        }
        cause = error.source();
    }
    false
}

/// The ID3v2 tag when there is one, otherwise whatever the file has.
fn pick_tag(file: &lofty::file::TaggedFile) -> Option<&Tag> {
    file.tag(TagType::Id3v2)
        .or_else(|| file.primary_tag())
        .or_else(|| file.first_tag())
}

fn text_of(value: Option<std::borrow::Cow<'_, str>>) -> String {
    value.map(|v| v.trim().to_string()).unwrap_or_default()
}

/// The ID3v2 tag of a file with every frame it has; `None` when it has none.
///
/// The tag library's common tag holds only what it has a name for and keeps
/// the rest aside, frame by frame. A frame of Ritsu's own is among those, so
/// it is only to be found by going back to the frames.
fn frames_of(file: &lofty::file::TaggedFile) -> Option<Id3v2Tag> {
    file.tag(TagType::Id3v2).cloned().map(Id3v2Tag::from)
}

/// Which video the file says it was downloaded from.
fn source_in(file: &lofty::file::TaggedFile) -> Option<String> {
    let frames = frames_of(file)?;
    let source = frames.get_user_text(SOURCE_FRAME)?.trim();
    (!source.is_empty()).then(|| source.to_string())
}

/// The tag with the video the file came from said in it. Only ID3v2 has the
/// frame, so in any other format it goes unsaid.
fn saying_source(tag: Tag, source: &str) -> Tag {
    if tag.tag_type() != TagType::Id3v2 {
        return tag;
    }
    let mut frames = Id3v2Tag::from(tag);
    frames.insert(source_frame(source));
    frames.into()
}

/// The ID3v2 frames with the video the file came from said in them.
fn saying_source_in(frames: Id3v2Tag, source: &str) -> Id3v2Tag {
    let mut frames = frames;
    frames.insert(source_frame(source));
    frames
}

/// The frame that says which video a file came from. A video's address is
/// plain ASCII, for which Latin-1 is the encoding every reader of ID3v2
/// takes, MediaMonkey among them; anything wider needs UTF-16.
fn source_frame(url: &str) -> Frame<'static> {
    let encoding = if url.is_ascii() {
        TextEncoding::Latin1
    } else {
        TextEncoding::UTF16
    };
    Frame::UserText(ExtendedTextFrame::new(
        encoding,
        SOURCE_FRAME,
        url.to_string(),
    ))
}

/// Whether a genre value is the cover keyword. `lofty` reads ID3's `CR` back
/// as "Cover", so both spellings have to be recognised.
fn is_cover_genre(value: &str) -> bool {
    let value = value.trim();
    value.eq_ignore_ascii_case(COVER_GENRE) || value.eq_ignore_ascii_case("cover")
}

/// The genres a tag lists, in order.
fn genres_of(tag: &Tag) -> impl Iterator<Item = &str> {
    tag.get_items(ItemKey::Genre)
        .filter_map(|item| item.value().text())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// The track's own genre: the first one that is not the cover keyword, which
/// is not a genre and is reported as part of `cover` instead.
fn genre_of(tag: &Tag) -> String {
    genres_of(tag)
        .find(|value| !is_cover_genre(value))
        .unwrap_or_default()
        .to_string()
}

fn cover_mark_of(tag: &Tag) -> CoverMark {
    CoverMark {
        is_cover: genres_of(tag).any(is_cover_genre),
        original_artist: tag
            .get_string(ItemKey::OriginalArtist)
            .unwrap_or_default()
            .trim()
            .to_string(),
    }
}

/// Puts the mark into a tag: the keyword beside the genres already there,
/// and the original artist when there is one.
fn apply_mark(tag: &mut Tag, mark: &CoverMark) {
    if !mark.is_cover {
        return;
    }
    if !genres_of(tag).any(is_cover_genre) {
        tag.push(TagItem::new(
            ItemKey::Genre,
            ItemValue::Text(COVER_GENRE.to_string()),
        ));
    }
    let original_artist = mark.original_artist.trim();
    if !original_artist.is_empty() {
        tag.insert_text(ItemKey::OriginalArtist, original_artist.to_string());
    }
}

/// Whether a format keeps several values of one field apart from each other
/// when it stores them.
fn keeps_values_apart(tag_type: TagType) -> bool {
    matches!(tag_type, TagType::Id3v2 | TagType::VorbisComments)
}

/// Writes the names a field lists, as the format can hold them.
///
/// ID3v2 and FLAC keep the names apart, so a player that knows several
/// artists (MediaMonkey among them) shows the track under each of them.
/// ID3v2 does it with the names in one frame, separated by the null
/// character, which is how the specification defines a list and how other
/// taggers write it. A format that holds one value (an M4A's atoms do) gets
/// the names as they were typed. A field that names no one, empty or
/// separators alone, is left out.
fn set_values(tag: &mut Tag, key: ItemKey, text: &str) {
    if split_values(text).is_empty() {
        return;
    }
    let names: Vec<String> = if keeps_values_apart(tag.tag_type()) {
        split_values(text)
    } else {
        vec![collapse_ws(text)]
    };
    // `insert` removes what the field held; the names that follow are added.
    tag.insert(TagItem::new(key, ItemValue::Text(names[0].clone())));
    for name in &names[1..] {
        tag.push(TagItem::new(key, ItemValue::Text(name.clone())));
    }
}

/// The names a field lists, as the text of a field.
fn listed(tag: &Tag, key: ItemKey) -> String {
    join_values(tag.get_strings(key))
}

/// How tags are written.
///
/// ID3v2.3 rather than v2.4: it is what media players read most reliably
/// (MediaMonkey writes it too), and so does Windows itself. One kind of file
/// is the exception, written as ID3v2.4: ID3v2.3 has no way to say that a
/// field holds several values, and ID3v2.4 has, the names separated by the
/// null character, which MediaMonkey reads as the names of several artists.
/// So a file that names several artists gets `use_id3v23` false; see
/// [`lists_artists`].
fn write_options(use_id3v23: bool) -> WriteOptions {
    let mut options = WriteOptions::new();
    options.use_id3v23(use_id3v23);
    options
}

/// Whether a track names several artists or several album artists, which
/// only an ID3v2.4 tag can say.
fn lists_artists(meta: &TrackMeta) -> bool {
    split_values(&meta.artist).len() > 1 || split_values(&meta.album_artist).len() > 1
}

/// How to write a change that touches part of a file's tag: with the ID3v2
/// version the file has. A file written as ID3v2.4 for its several artists
/// must not come back as ID3v2.3, which cannot say them; so where the file
/// cannot be read to tell, nothing is written at all.
fn options_as_written(path: &Path) -> Result<WriteOptions> {
    Ok(write_options(id3_version_of(path)? != Some(4)))
}

/// The major version of the ID3v2 tag a file starts with; `None` without
/// one. A file that cannot be read to tell is an error, and not a file
/// without one: to take it for that would write an ID3v2.4 file back as
/// ID3v2.3.
fn id3_version_of(path: &Path) -> Result<Option<u8>> {
    let mut header = [0u8; 4];
    let read = fs::File::open(path).and_then(|mut file| file.read_exact(&mut header));
    match read {
        Ok(()) => Ok(header.starts_with(b"ID3").then_some(header[3])),
        // Shorter than a tag's header: there is no tag.
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(None),
        Err(error) => Err(could_not("read the start of", path, &error)),
    }
}

/// The tag type to write for a file, chosen by extension.
pub fn tag_type_for(path: &Path) -> Option<TagType> {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("mp3") => Some(TagType::Id3v2),
        Some("flac") => Some(TagType::VorbisComments),
        Some("m4a") | Some("mp4") | Some("aac") => Some(TagType::Mp4Ilst),
        _ => None,
    }
}

/// Reads a file's tags. Fields the file does not carry come back empty.
pub fn read(path: &Path) -> Result<TrackTags> {
    let file = open(path, true)?;
    let tag = pick_tag(&file);
    let meta = match tag {
        Some(tag) => TrackMeta {
            title: text_of(tag.title()),
            artist: listed(tag, ItemKey::TrackArtist),
            album: text_of(tag.album()),
            album_artist: listed(tag, ItemKey::AlbumArtist),
            track_number: tag.track(),
            year: tag.date().map(|date| date.year as u32),
            genre: genre_of(tag),
        },
        None => TrackMeta {
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            album_artist: String::new(),
            track_number: None,
            year: None,
            genre: String::new(),
        },
    };
    Ok(TrackTags {
        meta,
        duration_sec: Some(file.properties().duration().as_secs()),
        cover: tag.map(cover_mark_of).unwrap_or_default(),
    })
}

/// Reads the front cover as `(mime type, bytes)`.
pub fn read_cover(path: &Path) -> Result<Option<(String, Vec<u8>)>> {
    let file = open(path, false)?;
    let Some(tag) = pick_tag(&file) else {
        return Ok(None);
    };
    let Some(picture) = tag
        .get_picture_type(PictureType::CoverFront)
        .or_else(|| tag.pictures().first())
    else {
        return Ok(None);
    };
    let data = picture.data();
    let mime = match picture.mime_type() {
        Some(mime) if matches!(mime, MimeType::Jpeg | MimeType::Png) => mime.to_string(),
        // Sniff the common formats in case the tag did not say.
        _ if data.starts_with(&[0xFF, 0xD8]) => "image/jpeg".to_string(),
        _ if data.starts_with(&[0x89, b'P', b'N', b'G']) => "image/png".to_string(),
        _ => return Ok(None),
    };
    Ok(Some((mime, data.to_vec())))
}

/// Replaces the file's primary tag with `meta`.
///
/// `cover` embeds a new JPEG front cover; without one the existing cover is
/// kept, so retagging a file never loses its artwork.
///
/// `mark` says whether the track is a cover. Left out, the file keeps what
/// it says already, so that editing a track's tags never loses the mark.
pub fn write(
    path: &Path,
    meta: &TrackMeta,
    cover: Option<&[u8]>,
    mark: Option<&CoverMark>,
) -> Result<()> {
    let tag_type = tag_type_for(path).ok_or_else(|| {
        Error::invalid_request(format!(
            "{} is not a format Ritsu can tag (mp3, flac and m4a are).",
            path.display()
        ))
    })?;
    let mut file = open(path, false)?;
    // A fresh tag is written, which drops whatever Ritsu does not map (other
    // taggers' frames), so the mark and the video the file came from have to
    // be carried over by hand.
    let kept_mark = match mark {
        Some(mark) => mark.clone(),
        None => pick_tag(&file).map(cover_mark_of).unwrap_or_default(),
    };
    let kept_source = source_in(&file);

    let mut tag = Tag::new(tag_type);
    tag.set_title(meta.title.clone());
    set_values(&mut tag, ItemKey::TrackArtist, &meta.artist);
    if !meta.album.is_empty() {
        tag.set_album(meta.album.clone());
    }
    // Players group an album by its album artist, and without one a player
    // may scatter a single-artist album over its tracks' artists. So when
    // an album is named but its artist is not, the track's artists stand in,
    // all of them. An artist field that holds only separators names no one,
    // as an empty one does.
    let album_artist = if !meta.album.is_empty() && split_values(&meta.album_artist).is_empty() {
        meta.artist.as_str()
    } else {
        meta.album_artist.as_str()
    };
    set_values(&mut tag, ItemKey::AlbumArtist, album_artist);
    if !meta.genre.is_empty() {
        tag.set_genre(meta.genre.clone());
    }
    if let Some(track) = meta.track_number {
        tag.set_track(track);
    }
    if let Some(year) = meta.year {
        tag.set_date(Timestamp {
            year: (year % 10000) as u16,
            ..Timestamp::default()
        });
    }
    apply_mark(&mut tag, &kept_mark);
    let mut tag = match &kept_source {
        Some(source) => saying_source(tag, source),
        None => tag,
    };

    let picture = match cover {
        Some(bytes) if !bytes.is_empty() => Some(
            Picture::unchecked(bytes.to_vec())
                .pic_type(PictureType::CoverFront)
                .mime_type(MimeType::Jpeg)
                .build(),
        ),
        _ => pick_tag(&file).and_then(|t| t.pictures().first()).cloned(),
    };
    if let Some(picture) = picture {
        tag.push_picture(picture);
    }

    file.insert_tag(tag);
    file.save_to_path(path, write_options(!lists_artists(meta)))
        .map_err(|e| Error::internal(format!("Could not write tags to {}: {e}", path.display())))?;
    Ok(())
}

/// The video a file says it was downloaded from, when it says.
///
/// It is said in a text frame of Ritsu's own ([`SOURCE_FRAME`]), which
/// MediaMonkey keeps in its library. That frame is what a file Ritsu
/// downloaded has left to be known by once a player has moved it and changed
/// its tags.
pub fn read_source(path: &Path) -> Result<Option<String>> {
    Ok(source_in(&open(path, false)?))
}

/// Records in a file which video it was downloaded from, leaving every other
/// tag as it is, and the file never half changed.
///
/// The frame goes into the room the tag keeps, so that the tag stays as long
/// as it was: the tag library then writes it in one piece where the old one
/// was. Left to itself it would make the file longer and move everything
/// after the tag, a piece at a time, which a start cut short would leave
/// between two pieces. A tag with no such room is changed in a copy of the
/// file, which then takes the file's place.
pub fn set_source(path: &Path, url: &str) -> Result<()> {
    // The frame belongs to ID3v2, which only an MP3 of the files Ritsu tags
    // has; and every download is an MP3.
    if tag_type_for(path) != Some(TagType::Id3v2) {
        return Err(Error::invalid_request(format!(
            "{} is not an MP3, the only kind of file that can say where it came from.",
            path.display()
        )));
    }
    let mut file = open(path, false)?;
    // It goes with the file's other frames; a file without any gets some.
    let tag = saying_source_in(frames_of(&file).unwrap_or_default(), url).into();
    file.insert_tag(tag);
    let use_id3v23 = id3_version_of(path)? != Some(4);
    // With no tag yet there is nothing in the file that was put there to be kept.
    let options = match tag_room(path)? {
        Some(room) => options_kept(&file, path, room, use_id3v23)?,
        None => Some(write_options(use_id3v23)),
    };
    let Some(options) = options else {
        // Too much to say for the room the tag had.
        return replaced(&file, path, use_id3v23);
    };
    file.save_to_path(path, options).map_err(|error| {
        if held_elsewhere(&error) {
            return in_use(path);
        }
        Error::internal(format!(
            "Could not record where {} was downloaded from: {error}",
            path.display()
        ))
    })?;
    Ok(())
}

/// How much of what follows the tag goes into measuring it: enough for the
/// tag library to tell what kind of file it has.
const SCRATCH_AUDIO: usize = 64 * 1024;

/// How many bytes the ID3v2 tag at the start of the file takes, with its
/// header and its footer if it has one; `None` when there is no such tag.
fn tag_room(path: &Path) -> Result<Option<usize>> {
    let mut header = [0u8; 10];
    let read = fs::File::open(path).and_then(|mut file| file.read_exact(&mut header));
    match read {
        Ok(()) if header.starts_with(b"ID3") => Ok(Some(
            10 + synchsafe(&header[6..10]) + if header[5] & 0x10 != 0 { 10 } else { 0 },
        )),
        Ok(()) => Ok(None),
        // Shorter than a tag's header: there is no tag.
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(None),
        Err(error) => Err(could_not("read the start of", path, &error)),
    }
}

/// Write options under which the tag as it stands in `file` is exactly as
/// long as the ID3v2 tag that was in the file at `path` was, `room` bytes;
/// `None` when it would not fit.
///
/// How long the tag library makes a tag can only be seen by having it write
/// one, so it writes this one to the start of the file as it lies in memory.
fn options_kept(
    file: &lofty::file::TaggedFile,
    path: &Path,
    room: usize,
    use_id3v23: bool,
) -> Result<Option<WriteOptions>> {
    let mut scratch = Vec::new();
    fs::File::open(path)
        .and_then(|mut file| {
            (&mut file)
                .take((room + SCRATCH_AUDIO) as u64)
                .read_to_end(&mut scratch)
        })
        .map_err(|error| could_not("read", path, &error))?;
    let mut scratch = Cursor::new(scratch);
    file.save_to(&mut scratch, write_options(use_id3v23))
        .map_err(|error| could_not("write the tags of", path, &error))?;
    Ok(kept_options(&scratch.into_inner(), room, use_id3v23))
}

fn kept_options(written: &[u8], room: usize, use_id3v23: bool) -> Option<WriteOptions> {
    let header = written.get(..10)?;
    if !header.starts_with(b"ID3") {
        return None;
    }
    let footer = if header[5] & 0x10 != 0 { 10 } else { 0 };
    // What the tag says, without the padding written beside it by default.
    let said = (10 + synchsafe(&header[6..10]) + footer)
        .checked_sub(WriteOptions::DEFAULT_PREFERRED_PADDING as usize)?;
    let padding = u32::try_from(room.checked_sub(said)?).ok()?;
    (padding > 0).then(|| write_options(use_id3v23).preferred_padding(padding))
}

fn synchsafe(bytes: &[u8]) -> usize {
    bytes
        .iter()
        .fold(0, |size, byte| (size << 7) | usize::from(byte & 0x7F))
}

/// Writes the tags as they stand in `file` into the file at `path` by way of
/// a copy, which then takes its place all at once: written in place, the tag
/// library would move what follows the tag a piece at a time, and a start
/// cut short would leave the file between two pieces.
fn replaced(file: &lofty::file::TaggedFile, path: &Path, use_id3v23: bool) -> Result<()> {
    let mut whole = Cursor::new(fs::read(path).map_err(|error| could_not("read", path, &error))?);
    file.save_to(&mut whole, write_options(use_id3v23))
        .map_err(|error| could_not("write the tags of", path, &error))?;
    let mut copy = path.as_os_str().to_owned();
    copy.push(".ritsu-tmp");
    let copy = PathBuf::from(copy);
    // What a start that did not get to the end left behind.
    let _ = fs::remove_file(&copy);
    let put = fs::write(&copy, whole.into_inner()).and_then(|()| fs::rename(&copy, path));
    if let Err(error) = put {
        let _ = fs::remove_file(&copy);
        return Err(
            // A file another program has open cannot be replaced: Windows says "denied" rather than "shared".
            if held_elsewhere(&error) || error.raw_os_error() == Some(5) {
                in_use(path)
            } else {
                Error::internal(format!(
                    "Could not put the changed copy of {} in its place: {error}",
                    path.display()
                ))
            },
        );
    }
    Ok(())
}

/// Marks a file as a cover, or gives one already marked its original artist.
///
/// Unlike `write`, this edits the tag the file already has, so nothing else
/// in it changes — not the genres, and not the frames of other taggers that
/// Ritsu knows nothing about.
pub fn mark_cover(path: &Path, mark: &CoverMark) -> Result<()> {
    let tag_type = tag_type_for(path).ok_or_else(|| {
        Error::invalid_request(format!(
            "{} is not a format Ritsu can tag (mp3, flac and m4a are).",
            path.display()
        ))
    })?;
    let mut file = open(path, false)?;
    // The mark goes with the file's other tags; a file without any gets some.
    if file.tag(tag_type).is_none() {
        file.insert_tag(Tag::new(tag_type));
    }
    let tag = file
        .tag_mut(tag_type)
        .ok_or_else(|| Error::internal("The file's tag vanished while it was being changed."))?;
    apply_mark(tag, mark);
    file.save_to_path(path, options_as_written(path)?)
        .map_err(|e| {
            Error::internal(format!(
                "Could not write the cover mark to {}: {e}",
                path.display()
            ))
        })?;
    Ok(())
}

/// Replaces or removes the cover, leaving every other tag as it is.
pub fn set_cover(path: &Path, cover: Option<&[u8]>) -> Result<()> {
    let tag_type = tag_type_for(path).ok_or_else(|| {
        Error::invalid_request(format!(
            "{} is not a format Ritsu can store a cover in (mp3, flac and m4a are).",
            path.display()
        ))
    })?;
    let mut file = open(path, false)?;
    // The cover goes with the file's other tags; a file without any gets some.
    if file.tag(tag_type).is_none() {
        file.insert_tag(Tag::new(tag_type));
    }
    let tag = file
        .tag_mut(tag_type)
        .ok_or_else(|| Error::internal("The file's tag vanished while it was being changed."))?;
    while !tag.pictures().is_empty() {
        tag.remove_picture(0);
    }
    if let Some(jpeg) = cover.filter(|bytes| !bytes.is_empty()) {
        tag.push_picture(
            Picture::unchecked(jpeg.to_vec())
                .pic_type(PictureType::CoverFront)
                .mime_type(MimeType::Jpeg)
                .build(),
        );
    }
    file.save_to_path(path, options_as_written(path)?)
        .map_err(|e| {
            Error::internal(format!(
                "Could not write the cover to {}: {e}",
                path.display()
            ))
        })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    /// A header for an MPEG-1 Layer III frame (128 kbps, 44.1 kHz, no padding)
    /// followed by silence: enough for a parser to recognise an MP3.
    fn mp3_frame() -> Vec<u8> {
        let mut frame = vec![0xFF, 0xFB, 0x90, 0x64];
        frame.resize(417, 0);
        frame
    }

    fn sample(path: &Path) {
        let mut bytes = Vec::new();
        for _ in 0..4 {
            bytes.extend(mp3_frame());
        }
        std::fs::write(path, bytes).unwrap();
    }

    fn meta() -> TrackMeta {
        TrackMeta {
            title: "Song".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            album_artist: "Album Artist".into(),
            track_number: Some(3),
            year: Some(1999),
            genre: "Jazz".into(),
        }
    }

    #[test]
    fn writes_and_reads_back_every_field() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("03 - Song.mp3");
        sample(&path);

        write(
            &path,
            &meta(),
            Some(&[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3]),
            None,
        )
        .unwrap();
        let tags = read(&path).unwrap();
        assert_eq!(tags.meta, meta());
        assert_eq!(tags.duration_sec, Some(0));

        let (mime, data) = read_cover(&path).unwrap().unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(data.len(), 7);
    }

    #[test]
    fn retagging_keeps_the_cover_and_clears_omitted_fields() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), Some(&[0xFF, 0xD8, 9]), None).unwrap();

        let sparse = TrackMeta {
            title: "New Title".into(),
            artist: "Other".into(),
            album: String::new(),
            album_artist: String::new(),
            track_number: None,
            year: None,
            genre: String::new(),
        };
        write(&path, &sparse, None, None).unwrap();

        let tags = read(&path).unwrap();
        assert_eq!(tags.meta, sparse);
        assert_eq!(read_cover(&path).unwrap().unwrap().1, vec![0xFF, 0xD8, 9]);
    }

    #[test]
    fn an_untagged_file_reads_as_empty_fields() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let tags = read(&path).unwrap();
        assert_eq!(tags.meta.title, "");
        assert_eq!(tags.meta.track_number, None);
    }

    fn id3_version(path: &Path) -> u8 {
        let bytes = std::fs::read(path).unwrap();
        assert_eq!(
            &bytes[..3],
            b"ID3",
            "the file should start with an ID3v2 tag"
        );
        bytes[3]
    }

    #[test]
    fn tags_are_written_as_id3v2_3() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), Some(&[0xFF, 0xD8, 1]), None).unwrap();
        assert_eq!(id3_version(&path), 3);
    }

    #[test]
    fn the_version_a_file_was_written_with_is_read_or_the_change_is_not_made() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        // A file that starts with no tag has none to keep, be it shorter
        // than a tag's header or not.
        std::fs::write(&path, []).unwrap();
        assert_eq!(id3_version_of(&path).unwrap(), None);
        sample(&path);
        assert_eq!(id3_version_of(&path).unwrap(), None);
        write(&path, &several(), None, None).unwrap();
        assert_eq!(id3_version_of(&path).unwrap(), Some(4));

        // One that cannot be read to tell is no file without a tag: a change
        // is refused rather than made as ID3v2.3, which cannot say the artists.
        let gone = dir.path().join("gone.mp3");
        let error = id3_version_of(&gone).unwrap_err();
        assert!(
            error.message.contains("read the start of"),
            "{}",
            error.message
        );
        let error = options_as_written(&gone).unwrap_err();
        assert!(
            error.message.contains("read the start of"),
            "{}",
            error.message
        );
    }

    #[test]
    fn a_named_album_without_an_album_artist_gets_the_artist() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let mut tags = meta();
        tags.album_artist = String::new();
        write(&path, &tags, None, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "Artist");

        // Without an album there is nothing to group, so nothing is invented.
        tags.album = String::new();
        write(&path, &tags, None, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "");

        // An album artist of its own is left alone.
        tags.album = "Album".into();
        tags.album_artist = "Someone Else".into();
        write(&path, &tags, None, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "Someone Else");
    }

    /// The frames of the file's ID3v2 tag, with their contents.
    fn frames(path: &Path) -> Vec<(String, Vec<u8>)> {
        let bytes = std::fs::read(path).unwrap();
        assert_eq!(
            &bytes[..3],
            b"ID3",
            "the file should start with an ID3v2 tag"
        );
        let major = bytes[3];
        let mut frames = Vec::new();
        let mut at = 10;
        while at + 10 <= bytes.len() && bytes[at..at + 4] != [0; 4] {
            // ID3v2.4 keeps its sizes free of the tag's sync pattern; ID3v2.3 does not.
            let size = if major == 4 {
                synchsafe(&bytes[at + 4..at + 8])
            } else {
                u32::from_be_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize
            };
            frames.push((
                String::from_utf8(bytes[at..at + 4].to_vec()).unwrap(),
                bytes[at + 10..at + 10 + size].to_vec(),
            ));
            at += 10 + size;
        }
        frames
    }

    fn content<'a>(frames: &'a [(String, Vec<u8>)], id: &str) -> &'a [u8] {
        &frames
            .iter()
            .find(|(name, _)| name == id)
            .expect("the frame is there")
            .1
    }

    fn count(frames: &[(String, Vec<u8>)], id: &str) -> usize {
        frames.iter().filter(|(name, _)| name == id).count()
    }

    /// A text as ID3v2.3 writes it in UTF-16: the encoding byte, the
    /// byte-order mark, then its characters, least significant byte first.
    fn utf16(text: &str) -> Vec<u8> {
        let mut out = vec![0x01, 0xFF, 0xFE];
        out.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        out
    }

    /// Names as ID3v2.4 writes a list of them in UTF-8: the encoding byte,
    /// then the names separated by the null character.
    fn utf8_list(names: &[&str]) -> Vec<u8> {
        let mut out = vec![0x03];
        for (at, name) in names.iter().enumerate() {
            if at > 0 {
                out.push(0);
            }
            out.extend(name.bytes());
        }
        out
    }

    fn several() -> TrackMeta {
        TrackMeta {
            artist: "Linkin Park; Jay-Z".into(),
            album_artist: "Linkin Park; Jay-Z".into(),
            ..meta()
        }
    }

    #[test]
    fn one_artist_is_written_as_it_was() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();

        assert_eq!(id3_version(&path), 3);
        let written = frames(&path);
        assert_eq!(content(&written, "TPE1"), utf16("Artist"));
        assert_eq!(content(&written, "TPE2"), utf16("Album Artist"));
    }

    #[test]
    fn several_artists_go_into_one_frame_apart_from_each_other() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let tags = several();
        write(&path, &tags, None, None).unwrap();

        // Only ID3v2.4 can say that a field holds several values.
        assert_eq!(id3_version(&path), 4);
        let written = frames(&path);
        // One frame for the lot, its names separated by the null character.
        assert_eq!(count(&written, "TPE1"), 1);
        assert_eq!(count(&written, "TPE2"), 1);
        assert_eq!(
            content(&written, "TPE1"),
            utf8_list(&["Linkin Park", "Jay-Z"])
        );
        assert_eq!(
            content(&written, "TPE2"),
            utf8_list(&["Linkin Park", "Jay-Z"])
        );
        assert_eq!(read(&path).unwrap().meta, tags);
    }

    #[test]
    fn several_album_artists_alone_are_written_as_id3v2_4() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let tags = TrackMeta {
            album_artist: "A; B".into(),
            ..meta()
        };
        write(&path, &tags, None, None).unwrap();

        assert_eq!(id3_version(&path), 4);
        let written = frames(&path);
        assert_eq!(content(&written, "TPE1"), utf8_list(&["Artist"]));
        assert_eq!(content(&written, "TPE2"), utf8_list(&["A", "B"]));
        assert_eq!(read(&path).unwrap().meta, tags);
    }

    /// A sample file of another format than MP3: a few hundredths of a second
    /// of silence as ffmpeg writes it, with no tags.
    fn write_sample(path: &Path, bytes: &[u8]) {
        std::fs::write(path, bytes).unwrap();
    }

    /// The names a file's tag lists under a key, in their order.
    fn listed_in(path: &Path, kind: TagType, key: ItemKey) -> Vec<String> {
        let file = lofty::read_from_path(path).unwrap();
        let tag = file.tag(kind).unwrap_or_else(|| panic!("no {kind:?} tag"));
        tag.get_strings(key)
            .map(|value| value.to_string())
            .collect()
    }

    #[test]
    fn several_artists_get_a_field_of_their_own_in_a_flac_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.flac");
        write_sample(&path, include_bytes!("../tests/data/silence.flac"));
        let tags = several();
        write(&path, &tags, None, None).unwrap();

        // FLAC keeps values apart natively: one field per name.
        assert_eq!(
            listed_in(&path, TagType::VorbisComments, ItemKey::TrackArtist),
            ["Linkin Park", "Jay-Z"]
        );
        assert_eq!(
            listed_in(&path, TagType::VorbisComments, ItemKey::AlbumArtist),
            ["Linkin Park", "Jay-Z"]
        );
        assert_eq!(read(&path).unwrap().meta, tags);
    }

    #[test]
    fn several_artists_go_into_an_m4a_file_as_they_were_typed() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.m4a");
        write_sample(&path, include_bytes!("../tests/data/silence.m4a"));
        let tags = several();
        write(&path, &tags, None, None).unwrap();

        // An M4A's atoms hold one value, so the names go in as one text, and
        // come back out as the same artists.
        assert_eq!(
            listed_in(&path, TagType::Mp4Ilst, ItemKey::TrackArtist),
            ["Linkin Park; Jay-Z"]
        );
        assert_eq!(read(&path).unwrap().meta, tags);
    }

    #[test]
    fn a_name_with_other_punctuation_is_one_artist() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let mut tags = meta();
        tags.artist = "Earth, Wind & Fire".into();
        write(&path, &tags, None, None).unwrap();

        assert_eq!(id3_version(&path), 3);
        let written = frames(&path);
        assert_eq!(content(&written, "TPE1"), utf16("Earth, Wind & Fire"));
        assert_eq!(read(&path).unwrap().meta.artist, "Earth, Wind & Fire");
    }

    #[test]
    fn an_album_without_an_album_artist_gets_all_the_artists() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let tags = TrackMeta {
            artist: "A; B".into(),
            album_artist: String::new(),
            ..meta()
        };
        write(&path, &tags, None, None).unwrap();

        assert_eq!(read(&path).unwrap().meta.album_artist, "A; B");
        let written = frames(&path);
        assert_eq!(content(&written, "TPE2"), utf8_list(&["A", "B"]));
        assert_eq!(content(&written, "TPE2"), content(&written, "TPE1"));

        // An album artist that is only separators names no one, as the album
        // editor may send: the artists stand in all the same.
        let separators = TrackMeta {
            artist: "A; B".into(),
            album_artist: " ; ".into(),
            ..meta()
        };
        write(&path, &separators, None, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "A; B");

        // With no album to stand in for, it names no one at all, in a format
        // that keeps one value as much as in one that keeps names apart.
        let alone = TrackMeta {
            artist: "A; B".into(),
            album: String::new(),
            album_artist: " ; ".into(),
            ..meta()
        };
        let check = |file: &str, kind: TagType, bytes: Option<&[u8]>| {
            let path = dir.path().join(file);
            match bytes {
                Some(bytes) => write_sample(&path, bytes),
                None => sample(&path),
            }
            write(&path, &alone, None, None).unwrap();
            assert!(
                listed_in(&path, kind, ItemKey::AlbumArtist).is_empty(),
                "{file}"
            );
            let read = read(&path).unwrap();
            assert_eq!(
                (read.meta.album_artist.as_str(), read.meta.album.as_str()),
                ("", ""),
                "{file}"
            );
        };
        check("song.mp3", TagType::Id3v2, None);
        check(
            "song.flac",
            TagType::VorbisComments,
            Some(&include_bytes!("../tests/data/silence.flac")[..]),
        );
        check(
            "song.m4a",
            TagType::Mp4Ilst,
            Some(&include_bytes!("../tests/data/silence.m4a")[..]),
        );
    }

    #[test]
    fn a_change_to_part_of_a_tag_keeps_the_version_it_was_written_with() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let tags = several();
        write(&path, &tags, None, None).unwrap();
        let list = utf8_list(&["Linkin Park", "Jay-Z"]);

        // Each of these writes the file's tag again; an ID3v2.3 one could not
        // say the artists.
        set_source(&path, VIDEO).unwrap();
        assert_eq!(id3_version(&path), 4);
        set_cover(&path, Some(&[0xFF, 0xD8, 7, 7])).unwrap();
        assert_eq!(id3_version(&path), 4);
        assert_eq!(
            read_cover(&path).unwrap().unwrap().1,
            vec![0xFF, 0xD8, 7, 7]
        );
        mark_cover(
            &path,
            &CoverMark {
                is_cover: true,
                original_artist: "Someone".into(),
            },
        )
        .unwrap();
        assert_eq!(id3_version(&path), 4);
        let written = frames(&path);
        assert_eq!(content(&written, "TPE1"), list);
        assert_eq!(content(&written, "TPE2"), list);
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        assert!(read(&path).unwrap().cover.is_cover);
        assert_eq!(read(&path).unwrap().meta, tags);

        // An ID3v2.3 tag stays one through the same changes.
        let one = dir.path().join("one.mp3");
        sample(&one);
        write(&one, &meta(), None, None).unwrap();
        set_source(&one, VIDEO).unwrap();
        set_cover(&one, Some(&[0xFF, 0xD8, 7, 7])).unwrap();
        mark_cover(&one, &CoverMark::default()).unwrap();
        assert_eq!(id3_version(&one), 3);
        assert_eq!(read(&one).unwrap().meta, meta());
    }

    #[test]
    fn setting_a_cover_leaves_the_other_tags_alone() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();

        set_cover(&path, Some(&[0xFF, 0xD8, 7, 7])).unwrap();
        assert_eq!(
            read_cover(&path).unwrap().unwrap().1,
            vec![0xFF, 0xD8, 7, 7]
        );
        assert_eq!(read(&path).unwrap().meta, meta());

        set_cover(&path, None).unwrap();
        assert_eq!(read_cover(&path).unwrap(), None);
        assert_eq!(read(&path).unwrap().meta, meta());
        assert_eq!(id3_version(&path), 3);
    }

    #[test]
    fn setting_a_cover_on_an_untagged_file_gives_it_a_tag() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        set_cover(&path, Some(&[0xFF, 0xD8, 3])).unwrap();
        assert_eq!(read_cover(&path).unwrap().unwrap().1.len(), 3);
    }

    #[test]
    fn tag_type_follows_the_extension() {
        assert_eq!(tag_type_for(Path::new("a.MP3")), Some(TagType::Id3v2));
        assert_eq!(
            tag_type_for(Path::new("a.flac")),
            Some(TagType::VorbisComments)
        );
        assert_eq!(tag_type_for(Path::new("a.m4a")), Some(TagType::Mp4Ilst));
        assert_eq!(tag_type_for(Path::new("a.wav")), None);
        assert!(write(Path::new("a.wav"), &meta(), None, None).is_err());
    }

    const VIDEO: &str = "https://www.youtube.com/watch?v=abc";

    #[test]
    fn a_file_says_which_video_it_came_from() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), Some(&[0xFF, 0xD8, 6]), None).unwrap();
        assert_eq!(read_source(&path).unwrap(), None);

        // Recording it leaves the rest of the tags alone.
        set_source(&path, VIDEO).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        assert_eq!(read(&path).unwrap().meta, meta());
        assert_eq!(read_cover(&path).unwrap().unwrap().1, vec![0xFF, 0xD8, 6]);
        assert_eq!(id3_version(&path), 3);
        // Said in a text frame of Ritsu's own, which MediaMonkey keeps, with
        // its name in Latin-1: the encoding the player reads such frames in.
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.windows(4).any(|window| window == b"TXXX"));
        assert!(
            bytes
                .windows(SOURCE_FRAME.len())
                .any(|window| window == SOURCE_FRAME.as_bytes()),
            "the frame should be named as Ritsu names it"
        );

        // An address with more than ASCII in it is said too, in UTF-16.
        let wide = "https://例え.jp/watch?v=abc";
        set_source(&path, wide).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(wide));

        // A file without any tags gets some to say it in.
        let bare = dir.path().join("bare.mp3");
        sample(&bare);
        set_source(&bare, VIDEO).unwrap();
        assert_eq!(read_source(&bare).unwrap().as_deref(), Some(VIDEO));
        assert_eq!(read(&bare).unwrap().meta.title, "");
    }

    #[test]
    fn saying_it_again_replaces_what_was_said() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        set_source(&path, VIDEO).unwrap();

        set_source(&path, "https://www.youtube.com/watch?v=next").unwrap();
        assert_eq!(
            read_source(&path).unwrap().as_deref(),
            Some("https://www.youtube.com/watch?v=next")
        );
    }

    #[test]
    fn saying_it_keeps_the_frames_of_other_taggers() {
        use lofty::id3::v2::Id3v2Tag;
        use lofty::prelude::TagExt;

        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let mut other = Id3v2Tag::new();
        other.insert_user_text("SOME_TAGGER".to_string(), "keep me".to_string());
        other.save_to_path(&path, write_options(true)).unwrap();

        set_source(&path, VIDEO).unwrap();
        let frames = open(&path, false).unwrap();
        let kept = frames_of(&frames).unwrap();
        assert_eq!(kept.get_user_text("SOME_TAGGER"), Some("keep me"));
        assert_eq!(kept.get_user_text(SOURCE_FRAME), Some(VIDEO));
    }

    /// Where the file's ID3v2 tag ends, and how long the file is.
    fn tag_end_and_length(path: &Path) -> (usize, usize) {
        let bytes = std::fs::read(path).unwrap();
        let size = synchsafe(&bytes[6..10]);
        (10 + size, bytes.len())
    }

    #[test]
    fn saying_it_takes_the_room_the_tag_kept_and_moves_nothing() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), Some(&[0xFF, 0xD8, 6]), None).unwrap();
        let (end, length) = tag_end_and_length(&path);
        let before = std::fs::read(&path).unwrap();

        set_source(&path, VIDEO).unwrap();
        let after = std::fs::read(&path).unwrap();
        assert_eq!(tag_end_and_length(&path), (end, length));
        assert_eq!(
            after[end..],
            before[end..],
            "nothing after the tag should have moved"
        );
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        assert_eq!(read(&path).unwrap().meta, meta());
        assert_eq!(read_cover(&path).unwrap().unwrap().1, vec![0xFF, 0xD8, 6]);
    }

    /// Rewrites the file's tag with one byte of room to spare, as another
    /// tagger might leave it, in the ID3v2 version given.
    fn cramped(path: &Path, id3v23: bool) {
        let mut options = WriteOptions::new();
        options.use_id3v23(id3v23);
        let options = options.preferred_padding(1);
        open(path, false)
            .unwrap()
            .save_to_path(path, options)
            .unwrap();
    }

    #[test]
    fn saying_it_in_a_tag_with_no_room_changes_a_copy_and_puts_it_in_place() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();
        cramped(&path, true);

        set_source(&path, VIDEO).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        assert_eq!(read(&path).unwrap().meta, meta());
        // Nothing is left beside it.
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn saying_it_in_an_id3v2_4_tag_with_no_room_keeps_that_version() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &several(), None, None).unwrap();
        cramped(&path, false);
        assert_eq!(id3_version(&path), 4);

        set_source(&path, VIDEO).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        // The copy that took the file's place is ID3v2.4 still, as only that
        // can say the artists.
        assert_eq!(read(&path).unwrap().meta, several());
        assert_eq!(id3_version(&path), 4);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_file_in_use_says_so() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();

        // Playing in a player, which leaves no way even to read it.
        let playing = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let error = set_source(&path, VIDEO).unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::Unavailable);
        drop(playing);
        set_source(&path, VIDEO).unwrap();

        // A tag with no room, in a file another program is reading: its
        // changed copy cannot take its place, and is not left beside it.
        let other = dir.path().join("other.mp3");
        sample(&other);
        write(&other, &meta(), None, None).unwrap();
        cramped(&other, true);
        let reading = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&other)
            .unwrap();
        let error = set_source(&other, VIDEO).unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::Unavailable);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        drop(reading);
        set_source(&other, VIDEO).unwrap();
        assert_eq!(read_source(&other).unwrap().as_deref(), Some(VIDEO));
    }

    #[test]
    fn retagging_keeps_the_video_a_file_came_from() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();
        set_source(&path, VIDEO).unwrap();

        // Editing the tags, marking a cover and changing the cover all leave it said.
        let renamed = TrackMeta {
            title: "New Title".into(),
            ..meta()
        };
        write(&path, &renamed, Some(&[0xFF, 0xD8, 2]), None).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));
        mark_cover(&path, &mark("The Beatles")).unwrap();
        set_cover(&path, None).unwrap();
        assert_eq!(read_source(&path).unwrap().as_deref(), Some(VIDEO));

        // A file that never said it still does not.
        let other = dir.path().join("other.mp3");
        sample(&other);
        write(&other, &meta(), None, None).unwrap();
        assert_eq!(read_source(&other).unwrap(), None);
    }

    fn mark(original_artist: &str) -> CoverMark {
        CoverMark {
            is_cover: true,
            original_artist: original_artist.into(),
        }
    }

    #[test]
    fn a_mark_is_kept_tidy_and_names_nobody_when_it_is_no_cover() {
        let messy = CoverMark {
            is_cover: true,
            original_artist: "  The   Beatles ".into(),
        };
        assert_eq!(messy.normalized(), mark("The Beatles"));
        // Not a cover: there is no one for it to be originally by.
        let unticked = CoverMark {
            is_cover: false,
            original_artist: "The Beatles".into(),
        };
        assert_eq!(unticked.normalized(), CoverMark::default());
    }

    /// How many genres the file's tag lists, the cover keyword included.
    fn genre_count(path: &Path) -> usize {
        let file = open(path, false).unwrap();
        pick_tag(&file).map_or(0, |tag| tag.get_items(ItemKey::Genre).count())
    }

    #[test]
    fn a_cover_mark_sits_beside_the_genre() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);

        write(&path, &meta(), None, Some(&mark("The Beatles"))).unwrap();
        let tags = read(&path).unwrap();
        // The track's own genre is untouched, and the keyword is not a genre.
        assert_eq!(tags.meta, meta());
        assert_eq!(
            tags.cover,
            CoverMark {
                is_cover: true,
                original_artist: "The Beatles".into()
            }
        );
        assert_eq!(genre_count(&path), 2);
        assert_eq!(id3_version(&path), 3);
    }

    #[test]
    fn a_cover_without_a_genre_or_an_artist_is_still_marked() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let plain = TrackMeta {
            genre: String::new(),
            ..meta()
        };

        write(&path, &plain, None, Some(&mark(""))).unwrap();
        let tags = read(&path).unwrap();
        assert_eq!(tags.meta.genre, "");
        assert_eq!(
            tags.cover,
            CoverMark {
                is_cover: true,
                original_artist: String::new()
            }
        );
        assert_eq!(genre_count(&path), 1);
    }

    #[test]
    fn retagging_keeps_the_mark_and_a_given_one_replaces_it() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, Some(&mark("The Beatles"))).unwrap();

        // Editing the track's tags does not lose what says it is a cover.
        let renamed = TrackMeta {
            title: "New Title".into(),
            ..meta()
        };
        write(&path, &renamed, None, None).unwrap();
        assert_eq!(read(&path).unwrap().cover, mark("The Beatles"));

        // A mark that is given wins, and can also take the mark away.
        write(&path, &renamed, None, Some(&mark("Someone Else"))).unwrap();
        assert_eq!(read(&path).unwrap().cover, mark("Someone Else"));
        write(&path, &renamed, None, Some(&CoverMark::default())).unwrap();
        assert_eq!(read(&path).unwrap().cover, CoverMark::default());
        assert_eq!(genre_count(&path), 1);
    }

    #[test]
    fn marking_a_file_leaves_the_rest_of_its_tags_alone() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), Some(&[0xFF, 0xD8, 5]), None).unwrap();

        mark_cover(&path, &mark("The Beatles")).unwrap();
        let tags = read(&path).unwrap();
        assert_eq!(tags.meta, meta());
        assert_eq!(tags.cover, mark("The Beatles"));
        assert_eq!(read_cover(&path).unwrap().unwrap().1, vec![0xFF, 0xD8, 5]);
        assert_eq!(id3_version(&path), 3);
    }

    #[test]
    fn marking_twice_does_not_double_the_keyword_or_the_artist() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None, None).unwrap();

        mark_cover(&path, &mark("The Beatles")).unwrap();
        mark_cover(&path, &mark("The Beatles")).unwrap();
        assert_eq!(genre_count(&path), 2);
        assert_eq!(read(&path).unwrap().cover, mark("The Beatles"));

        // A later run with a name of its own replaces the one there.
        mark_cover(&path, &mark("The Rolling Stones")).unwrap();
        assert_eq!(read(&path).unwrap().cover, mark("The Rolling Stones"));
        assert_eq!(genre_count(&path), 2);
    }

    #[test]
    fn marking_keeps_the_frames_of_other_taggers() {
        use lofty::id3::v2::{Frame, FrameId, Id3v2Tag, TextInformationFrame};
        use lofty::prelude::TagExt;
        use lofty::TextEncoding;

        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let mut tag = Id3v2Tag::new();
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::new("TIT2").unwrap(),
            TextEncoding::UTF8,
            "Song".to_string(),
        )));
        tag.insert_user_text("SOME_TAGGER".to_string(), "keep me".to_string());
        tag.insert(Frame::Text(TextInformationFrame::new(
            FrameId::new("TZZZ").unwrap(),
            TextEncoding::UTF8,
            "a frame lofty does not know".to_string(),
        )));
        tag.save_to_path(&path, write_options(true)).unwrap();

        mark_cover(&path, &mark("The Beatles")).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        for frame in [b"TXXX", b"TZZZ", b"TOPE", b"TCON"] {
            assert!(
                bytes.windows(4).any(|window| window == frame),
                "{} should still be in the file",
                String::from_utf8_lossy(frame)
            );
        }
        assert_eq!(read(&path).unwrap().cover, mark("The Beatles"));
    }
}
