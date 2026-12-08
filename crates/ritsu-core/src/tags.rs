//! Reading and writing tags and cover art, through `lofty`.
//!
//! Ritsu is the only thing that writes tags into the library, so a file's
//! tags and its place in the folder layout never disagree.

use std::path::Path;

use lofty::config::{ParseOptions, WriteOptions};
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::Accessor;
use lofty::probe::Probe;
use lofty::tag::items::Timestamp;
use lofty::tag::{ItemKey, ItemValue, Tag, TagItem, TagType};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::model::TrackMeta;
use crate::util::collapse_ws;

/// ID3v2's predefined genre for a cover, which players that know the keyword
/// show as "Cover". `lofty` turns it into that word when it reads a tag.
const COVER_GENRE: &str = "CR";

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
        .map_err(|error| Error::internal(format!("Could not open {}: {error}", path.display())))?
        .options(ParseOptions::new().read_properties(with_properties))
        .read()
        .map_err(|error| {
            Error::internal(format!(
                "Could not read tags from {}: {error}",
                path.display()
            ))
        })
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

/// How tags are written.
///
/// ID3v2.3 rather than v2.4: it is what media players read most reliably
/// (MediaMonkey writes it too), and so does Windows itself.
fn write_options() -> WriteOptions {
    let mut options = WriteOptions::new();
    options.use_id3v23(true);
    options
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
            artist: text_of(tag.artist()),
            album: text_of(tag.album()),
            album_artist: tag
                .get_string(ItemKey::AlbumArtist)
                .unwrap_or_default()
                .trim()
                .to_string(),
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
    // taggers' frames), so the mark has to be carried over by hand.
    let kept_mark = match mark {
        Some(mark) => mark.clone(),
        None => pick_tag(&file).map(cover_mark_of).unwrap_or_default(),
    };

    let mut tag = Tag::new(tag_type);
    tag.set_title(meta.title.clone());
    tag.set_artist(meta.artist.clone());
    if !meta.album.is_empty() {
        tag.set_album(meta.album.clone());
    }
    // Players group an album by its album artist, and without one a player
    // may scatter a single-artist album over its tracks' artists. So when an
    // album is named but its artist is not, the track's artist stands in.
    let album_artist = if !meta.album.is_empty() && meta.album_artist.is_empty() {
        meta.artist.as_str()
    } else {
        meta.album_artist.as_str()
    };
    if !album_artist.is_empty() {
        tag.insert_text(ItemKey::AlbumArtist, album_artist.to_string());
    }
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
    file.save_to_path(path, write_options())
        .map_err(|e| Error::internal(format!("Could not write tags to {}: {e}", path.display())))?;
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
    file.save_to_path(path, write_options()).map_err(|e| {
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
    file.save_to_path(path, write_options()).map_err(|e| {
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
        tag.save_to_path(&path, write_options()).unwrap();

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
