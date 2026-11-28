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
use lofty::tag::{ItemKey, Tag, TagType};

use crate::error::{Error, Result};
use crate::model::TrackMeta;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackTags {
    pub meta: TrackMeta,
    pub duration_sec: Option<u64>,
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
            genre: text_of(tag.genre()),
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
pub fn write(path: &Path, meta: &TrackMeta, cover: Option<&[u8]>) -> Result<()> {
    let tag_type = tag_type_for(path).ok_or_else(|| {
        Error::invalid_request(format!(
            "{} is not a format Ritsu can tag (mp3, flac and m4a are).",
            path.display()
        ))
    })?;
    let mut file = open(path, false)?;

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

        write(&path, &meta(), Some(&[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])).unwrap();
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
        write(&path, &meta(), Some(&[0xFF, 0xD8, 9])).unwrap();

        let sparse = TrackMeta {
            title: "New Title".into(),
            artist: "Other".into(),
            album: String::new(),
            album_artist: String::new(),
            track_number: None,
            year: None,
            genre: String::new(),
        };
        write(&path, &sparse, None).unwrap();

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
        write(&path, &meta(), Some(&[0xFF, 0xD8, 1])).unwrap();
        assert_eq!(id3_version(&path), 3);
    }

    #[test]
    fn a_named_album_without_an_album_artist_gets_the_artist() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        let mut tags = meta();
        tags.album_artist = String::new();
        write(&path, &tags, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "Artist");

        // Without an album there is nothing to group, so nothing is invented.
        tags.album = String::new();
        write(&path, &tags, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "");

        // An album artist of its own is left alone.
        tags.album = "Album".into();
        tags.album_artist = "Someone Else".into();
        write(&path, &tags, None).unwrap();
        assert_eq!(read(&path).unwrap().meta.album_artist, "Someone Else");
    }

    #[test]
    fn setting_a_cover_leaves_the_other_tags_alone() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("song.mp3");
        sample(&path);
        write(&path, &meta(), None).unwrap();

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
        assert!(write(Path::new("a.wav"), &meta(), None).is_err());
    }
}
