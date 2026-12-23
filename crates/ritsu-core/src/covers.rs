//! Album art: getting an image from wherever the user has it, and putting it
//! into the form that every player understands.
//!
//! Whatever comes in (a file, the clipboard, a link, PNG, WebP...) becomes a
//! plain JPEG no larger than [`MAX_DIMENSION`]. JPEG is what players read
//! most reliably, and it has no transparency: a cover is something you print
//! on a sleeve, so any transparent areas are flattened onto white.

use std::io::Read;
use std::path::Path;

use image::{DynamicImage, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// Covers larger than this are scaled down; they only ever get shown small,
/// and each track of an album carries its own copy.
pub const MAX_DIMENSION: u32 = 1600;
/// Nothing bigger than this is even tried.
const MAX_SOURCE_BYTES: usize = 30 * 1024 * 1024;
const JPEG_QUALITY: u8 = 90;

/// An album cover, ready to be embedded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cover {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Where a new cover comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CoverSource {
    /// An image file the user picked.
    File { path: String },
    /// Whatever image is on the clipboard.
    Clipboard,
    /// An image downloaded from the web.
    Url { url: String },
    /// Take the cover away instead.
    Remove,
}

/// Whether a cover is set for one track or for every track of an album.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CoverTarget {
    /// A folder in the library; an empty path means the files loose at its root.
    Album {
        path: String,
    },
    Track {
        path: String,
    },
}

/// Turns any decoded image into a cover.
pub fn prepare(image: DynamicImage) -> Result<Cover> {
    let (width, height) = (image.width(), image.height());
    if width == 0 || height == 0 {
        return Err(Error::invalid_request("That image is empty."));
    }

    // Transparent areas become white.
    let flatten = |pixel: Rgba<u8>| {
        let alpha = u32::from(pixel.0[3]);
        let blend = |channel: u8| ((u32::from(channel) * alpha + 255 * (255 - alpha)) / 255) as u8;
        [blend(pixel.0[0]), blend(pixel.0[1]), blend(pixel.0[2])]
    };
    let mut rgb = image.to_rgba8();
    for (_x, _y, pixel) in rgb.enumerate_pixels_mut() {
        let [r, g, b] = flatten(*pixel);
        *pixel = Rgba([r, g, b, 255]);
    }

    let largest = width.max(height);
    let resized;
    let final_image: &RgbaImage = if largest > MAX_DIMENSION {
        let scale = f64::from(MAX_DIMENSION) / f64::from(largest);
        let (w, h) = (
            (f64::from(width) * scale).round().max(1.0) as u32,
            (f64::from(height) * scale).round().max(1.0) as u32,
        );
        resized = image::imageops::resize(&rgb, w, h, image::imageops::FilterType::Lanczos3);
        &resized
    } else {
        &rgb
    };

    let mut jpeg = Vec::new();
    {
        let mut encoder =
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY);
        encoder
            .encode_image(final_image)
            .map_err(|error| Error::internal(format!("The cover could not be encoded: {error}")))?;
    }
    Ok(Cover {
        jpeg,
        width: final_image.width(),
        height: final_image.height(),
    })
}

/// Reads an image out of its encoded bytes.
pub fn decode(bytes: &[u8]) -> Result<Cover> {
    let format = image::guess_format(bytes).map_err(|_| {
        Error::invalid_request("That is not an image. PNG, JPEG and WebP all work.")
    })?;
    let image = image::load_from_memory_with_format(bytes, format).map_err(|error| {
        Error::invalid_request(format!("The image could not be read: {error}."))
    })?;
    prepare(image)
}

/// Loads a cover from an image file.
pub fn from_file(path: &Path) -> Result<Cover> {
    let metadata = std::fs::metadata(path)
        .map_err(|_| Error::not_found("That image file is no longer there."))?;
    if metadata.len() as usize > MAX_SOURCE_BYTES {
        return Err(Error::invalid_request(
            "That image is too large (30 MB at most).",
        ));
    }
    decode(&std::fs::read(path)?)
}

/// Takes whatever image is on the clipboard.
pub fn from_clipboard() -> Result<Cover> {
    let mut clipboard = arboard::Clipboard::new()
        .map_err(|error| Error::unavailable(format!("Could not read the clipboard: {error}")))?;
    let image = clipboard.get_image().map_err(|_| {
        Error::invalid_request(
            "The clipboard does not hold an image. Copy an image first (a screenshot works too).",
        )
    })?;
    let buffer = RgbaImage::from_raw(
        image.width as u32,
        image.height as u32,
        image.bytes.into_owned(),
    )
    .ok_or_else(|| Error::invalid_request("The image on the clipboard could not be read."))?;
    prepare(DynamicImage::ImageRgba8(buffer))
}

/// Downloads a cover from the web, for a user who named where it is and for
/// a download's file: an address with nothing at it fails as much as one
/// that cannot be asked.
pub fn from_url(url: &str) -> Result<Cover> {
    from_url_within(url, std::time::Duration::from_secs(30))?
        .ok_or_else(|| Error::unavailable("Could not download the image (HTTP 404 Not Found)."))
}

/// [`from_url`], giving up after `timeout`, and `Ok(None)` when there is
/// nothing at the address: most releases have no cover where a lookup looks
/// for one, which is nobody's failure.
pub fn from_url_within(url: &str, timeout: std::time::Duration) -> Result<Option<Cover>> {
    let url = crate::util::validate_http_url(url)?;
    let response = reqwest::blocking::Client::builder()
        .user_agent(concat!("ritsu/", env!("CARGO_PKG_VERSION")))
        .timeout(timeout)
        .build()?
        .get(&url)
        .send()
        .map_err(|error| Error::unavailable(format!("Could not download the image: {error}")))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(Error::unavailable(format!(
            "Could not download the image (HTTP {}).",
            response.status()
        )));
    }
    if response
        .content_length()
        .is_some_and(|len| len as usize > MAX_SOURCE_BYTES)
    {
        return Err(Error::invalid_request(
            "That image is too large (30 MB at most).",
        ));
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_SOURCE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err(Error::invalid_request(
            "That image is too large (30 MB at most).",
        ));
    }
    decode(&bytes).map(Some)
}

/// Brings a cover in from wherever it comes from; `None` when it is to be removed.
pub fn load(source: &CoverSource) -> Result<Option<Cover>> {
    Ok(match source {
        CoverSource::Remove => None,
        CoverSource::File { path } => Some(from_file(Path::new(path))?),
        CoverSource::Clipboard => Some(from_clipboard()?),
        CoverSource::Url { url } => Some(from_url(url)?),
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::time::Duration;

    use image::ImageFormat;

    use super::*;
    use crate::stand_in::{stand_in, Reply};

    fn png(width: u32, height: u32, color: Rgba<u8>) -> Vec<u8> {
        let image = RgbaImage::from_pixel(width, height, color);
        let mut bytes = Cursor::new(Vec::new());
        image
            .write_to(&mut bytes, ImageFormat::Png)
            .expect("png is writable");
        bytes.into_inner()
    }

    #[test]
    fn turns_an_image_into_a_jpeg_of_the_same_size() {
        let cover = decode(&png(64, 48, Rgba([200, 30, 40, 255]))).unwrap();
        assert_eq!((cover.width, cover.height), (64, 48));
        // JPEG magic.
        assert_eq!(&cover.jpeg[..2], &[0xFF, 0xD8]);
        assert_eq!(&cover.jpeg[cover.jpeg.len() - 2..], &[0xFF, 0xD9]);
    }

    #[test]
    fn flattens_transparency_onto_white() {
        let cover = decode(&png(8, 8, Rgba([0, 0, 0, 0]))).unwrap();
        let decoded = image::load_from_memory(&cover.jpeg).unwrap().to_rgb8();
        let pixel = decoded.get_pixel(4, 4).0;
        assert!(
            pixel.iter().all(|channel| *channel > 240),
            "a fully transparent image should come out white, got {pixel:?}"
        );
    }

    #[test]
    fn scales_large_images_down_and_keeps_their_shape() {
        let cover = decode(&png(3200, 1600, Rgba([10, 200, 10, 255]))).unwrap();
        assert_eq!((cover.width, cover.height), (1600, 800));
    }

    #[test]
    fn refuses_what_is_not_an_image() {
        assert!(decode(b"not an image at all").is_err());
        assert!(decode(&[]).is_err());
    }

    #[test]
    fn loads_a_file_and_explains_a_missing_one() {
        let dir = tempfile::TempDir::new().unwrap();
        let file = dir.path().join("cover.png");
        std::fs::write(&file, png(10, 10, Rgba([1, 2, 3, 255]))).unwrap();
        assert_eq!(from_file(&file).unwrap().width, 10);

        let missing = from_file(&dir.path().join("gone.png")).unwrap_err();
        assert_eq!(missing.code, crate::error::ErrorCode::NotFound);
    }

    #[test]
    fn a_url_that_is_not_http_is_refused_before_anything_is_downloaded() {
        assert!(from_url("file:///C:/Windows/win.ini").is_err());
    }

    #[test]
    fn a_cover_that_is_not_there_is_told_from_one_that_cannot_be_fetched() {
        let within = |reply| {
            let service = stand_in(vec![reply]);
            from_url_within(&format!("{}/front-500", service.at), Duration::from_secs(2))
        };
        // Nothing at the address: not a failure for a lookup, which tries
        // the next place a cover may be.
        assert!(within(Reply::status(404)).unwrap().is_none());
        // An archive that cannot be asked is.
        let error = within(Reply::status(503)).unwrap_err();
        assert_eq!(
            error.message,
            "Could not download the image (HTTP 503 Service Unavailable)."
        );
        assert_eq!(error.code, crate::error::ErrorCode::Unavailable);

        // To one who named the address, both are failures, said as before.
        let service = stand_in(vec![Reply::status(404)]);
        let error = from_url(&format!("{}/front", service.at)).unwrap_err();
        assert_eq!(
            error.message,
            "Could not download the image (HTTP 404 Not Found)."
        );

        // And what is there is had, by either.
        let service = stand_in(vec![Reply::ok(png(10, 10, Rgba([1, 2, 3, 255])))]);
        assert_eq!(
            from_url(&format!("{}/front", service.at)).unwrap().width,
            10
        );
        let service = stand_in(vec![Reply::ok(png(12, 10, Rgba([1, 2, 3, 255])))]);
        assert_eq!(
            from_url_within(&format!("{}/front", service.at), Duration::from_secs(2))
                .unwrap()
                .unwrap()
                .width,
            12
        );
    }

    #[test]
    #[ignore = "replaces whatever is on the clipboard; run by hand with --ignored"]
    fn reads_an_image_from_the_clipboard() {
        let mut clipboard = arboard::Clipboard::new().expect("a clipboard");
        clipboard
            .set_image(arboard::ImageData {
                width: 6,
                height: 4,
                bytes: std::borrow::Cow::Owned(vec![90; 6 * 4 * 4]),
            })
            .expect("the clipboard takes an image");
        let cover = from_clipboard().unwrap();
        assert_eq!((cover.width, cover.height), (6, 4));
    }

    #[test]
    fn cover_requests_name_their_kind() {
        let target: CoverTarget =
            serde_json::from_str(r#"{"kind":"album","path":"Artist/Album"}"#).unwrap();
        assert_eq!(
            target,
            CoverTarget::Album {
                path: "Artist/Album".into()
            }
        );
        let source: CoverSource = serde_json::from_str(r#"{"kind":"clipboard"}"#).unwrap();
        assert_eq!(source, CoverSource::Clipboard);
        assert!(serde_json::from_str::<CoverSource>(r#"{"kind":"nope"}"#).is_err());
    }
}
