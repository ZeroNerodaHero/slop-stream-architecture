use std::io::Cursor;

use image::codecs::gif::GifDecoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngDecoder;
use image::codecs::webp::WebPDecoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{AnimationDecoder, DynamicImage, Frame, ImageDecoder, ImageFormat, ImageReader, ImageResult, Limits, RgbaImage};

use crate::webp;

pub(crate) const WEBP: &str = "image/webp";
pub(crate) const MAX_SIDE: u32 = 4096;
pub(crate) const MAX_FRAMES: usize = 1000;
pub(crate) const MAX_FRAME_PIXELS: u64 = 150_000_000;
pub(crate) const PERIODIC: usize = 8;
pub(crate) const SCENES: usize = 4;
pub(crate) const MAX_SAMPLES: usize = PERIODIC + SCENES;
pub(crate) const SAMPLE_SIDE: u32 = 640;
const SAMPLE_QUALITY: u8 = 80;
const SCENE_MIN: f32 = 0.08;
const SIGNATURE_SIDE: u32 = 16;
const MAX_ALLOC: u64 = 256 * 1024 * 1024;
const GIF_SLOW_MS: u32 = 20;
const GIF_DEFAULT_MS: u32 = 100;

pub(crate) const NOT_A_PICTURE: &str = "not a png, jpeg, gif or webp";
pub(crate) const HEIC: &str = "heic not supported here. send a jpeg";
pub(crate) const TOO_WIDE: &str = "picture too big. 4096px a side at most";
pub(crate) const TOO_MANY_FRAMES: &str = "that animation is too long or too big";
pub(crate) const UNREADABLE: &str = "could not read every frame of that picture";
pub(crate) const NOT_ENCODED: &str = "could not make that picture a webp";
pub(crate) const MAX_ANIMATED_SOURCE_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const ANIMATION_TOO_BIG: &str = "that animation is too big. 4 mb at most";
pub(crate) const ANIMATION_STORED_TOO_BIG: &str = "that animation is too big once stored. try fewer frames or a smaller one";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Format {
    Jpeg,
    Png,
    Gif,
    WebP,
}

pub(crate) fn format_of(b: &[u8]) -> Option<Format> {
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(Format::Jpeg);
    }
    if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(Format::Png);
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some(Format::Gif);
    }
    if b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        return Some(Format::WebP);
    }
    None
}

pub(crate) fn is_heic(b: &[u8]) -> bool {
    if b.len() < 12 || &b[4..8] != b"ftyp" {
        return false;
    }
    let size = u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize;
    let end = b.len().min(size.max(16));
    let brands: Vec<&[u8]> = std::iter::once(&b[8..12]).chain((16..end.saturating_sub(3)).step_by(4).map(|at| &b[at..at + 4])).collect();
    let major = brands[0];
    let heic: [&[u8]; 10] = [b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"hevm", b"hevs", b"mif1", b"msf1"];
    if !heic.contains(&major) {
        return false;
    }
    !((major == b"mif1" || major == b"msf1") && brands.iter().any(|brand| *brand == b"avif" || *brand == b"avis"))
}

pub(crate) fn unknown(b: &[u8]) -> &'static str {
    if is_heic(b) {
        HEIC
    } else {
        NOT_A_PICTURE
    }
}

pub(crate) fn mime_of(b: &[u8]) -> &'static str {
    match format_of(b) {
        Some(Format::Jpeg) => "image/jpeg",
        Some(Format::Png) => "image/png",
        Some(Format::Gif) => "image/gif",
        Some(Format::WebP) => WEBP,
        None => "application/octet-stream",
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Fit {
    Keep,
    Within(u32, u32),
    Square(u32),
    Cover(u32, u32),
}

fn cover_rect(w: u32, h: u32, aw: u32, ah: u32) -> (u32, u32, u32, u32) {
    let (cw, ch) = if u64::from(w) * u64::from(ah) > u64::from(h) * u64::from(aw) {
        (((u64::from(h) * u64::from(aw)) / u64::from(ah)).max(1) as u32, h)
    } else {
        (w, ((u64::from(w) * u64::from(ah)) / u64::from(aw)).max(1) as u32)
    };
    ((w - cw) / 2, (h - ch) / 2, cw, ch)
}

impl Fit {
    fn size(self, w: u32, h: u32) -> (u32, u32) {
        match self {
            Fit::Keep => (w, h),
            Fit::Within(mw, mh) => {
                let scale = (f64::from(mw) / f64::from(w)).min(f64::from(mh) / f64::from(h)).min(1.0);
                (((f64::from(w) * scale).round() as u32).max(1), ((f64::from(h) * scale).round() as u32).max(1))
            }
            Fit::Square(side) => (side, side),
            Fit::Cover(aw, ah) => {
                let (_, _, cw, ch) = cover_rect(w, h, aw, ah);
                Fit::Within(aw, ah).size(cw, ch)
            }
        }
    }

    fn keeps(self, w: u32, h: u32) -> bool {
        self.size(w, h) == (w, h) && !matches!(self, Fit::Square(_) | Fit::Cover(..))
    }

    fn apply(self, img: &DynamicImage, filter: FilterType) -> DynamicImage {
        let (w, h) = (img.width(), img.height());
        match self {
            Fit::Square(side) => {
                let s = w.min(h);
                img.crop_imm((w - s) / 2, (h - s) / 2, s, s).resize_exact(side, side, filter)
            }
            Fit::Cover(aw, ah) => {
                let (x, y, cw, ch) = cover_rect(w, h, aw, ah);
                let (tw, th) = self.size(w, h);
                img.crop_imm(x, y, cw, ch).resize_exact(tw, th, filter)
            }
            _ => {
                let (tw, th) = self.size(w, h);
                if (tw, th) == (w, h) {
                    img.clone()
                } else {
                    img.resize_exact(tw, th, filter)
                }
            }
        }
    }
}

#[derive(Debug)]
pub(crate) struct Stored {
    pub(crate) bytes: Vec<u8>,
    pub(crate) animated: bool,
}

pub(crate) async fn store_animation(body: axum::body::Bytes, fit: Fit, max_stored: usize) -> Result<Vec<u8>, crate::ApiError> {
    use axum::http::StatusCode;
    if body.len() > MAX_ANIMATED_SOURCE_BYTES {
        return Err(crate::ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, ANIMATION_TOO_BIG));
    }
    let stored = match tokio::task::spawn_blocking(move || to_webp(&body, fit)).await {
        Ok(Ok(stored)) => stored.bytes,
        Ok(Err(why)) => return Err(crate::ApiError::new(StatusCode::BAD_REQUEST, why)),
        Err(_) => return Err(crate::ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not read the picture")),
    };
    if stored.len() > max_stored {
        return Err(crate::ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, ANIMATION_STORED_TOO_BIG));
    }
    Ok(stored)
}

pub(crate) fn to_webp(bytes: &[u8], fit: Fit) -> Result<Stored, &'static str> {
    let format = format_of(bytes).ok_or_else(|| unknown(bytes))?;
    if crate::moderate::is_animated(bytes) {
        let (w, h) = animation_size(bytes, format)?;
        if format == Format::WebP && fit.keeps(w, h) {
            return Ok(Stored { bytes: bytes.to_vec(), animated: true });
        }
        return Ok(Stored { bytes: animate(bytes, format, fit)?, animated: true });
    }
    let img = decode_still(bytes, format)?;
    if format == Format::WebP && fit.keeps(img.width(), img.height()) {
        return Ok(Stored { bytes: bytes.to_vec(), animated: false });
    }
    Ok(Stored { bytes: encode_still(&fit.apply(&img, FilterType::Lanczos3))?, animated: false })
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    limits
}

fn image_format(format: Format) -> ImageFormat {
    match format {
        Format::Jpeg => ImageFormat::Jpeg,
        Format::Png => ImageFormat::Png,
        Format::Gif => ImageFormat::Gif,
        Format::WebP => ImageFormat::WebP,
    }
}

fn refused(err: image::ImageError) -> &'static str {
    match err {
        image::ImageError::Limits(_) => TOO_WIDE,
        _ => NOT_A_PICTURE,
    }
}

pub(crate) fn decode_still(bytes: &[u8], format: Format) -> Result<DynamicImage, &'static str> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), image_format(format));
    reader.limits(limits());
    let mut decoder = reader.into_decoder().map_err(refused)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(refused)?;
    img.apply_orientation(orientation);
    if img.width() == 0 || img.height() == 0 {
        return Err(NOT_A_PICTURE);
    }
    Ok(img)
}

pub(crate) fn encode_still(img: &DynamicImage) -> Result<Vec<u8>, &'static str> {
    encode_still_at(img, webp::QUALITY)
}

pub(crate) fn encode_still_at(img: &DynamicImage, quality: f32) -> Result<Vec<u8>, &'static str> {
    let (w, h) = (img.width(), img.height());
    let see_through = img.color().has_alpha() && img.to_rgba8().pixels().any(|p| p.0[3] < 255);
    let out = if see_through {
        webp::still_rgba(img.to_rgba8().as_raw(), w, h, quality)
    } else {
        webp::still_rgb(img.to_rgb8().as_raw(), w, h, quality)
    };
    out.ok_or(NOT_ENCODED)
}

type Frames<'a> = Box<dyn Iterator<Item = ImageResult<Frame>> + 'a>;

fn frames_of(bytes: &[u8], format: Format) -> Result<(u32, u32, Frames<'_>), &'static str> {
    let fits = |(w, h): (u32, u32)| w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE;
    match format {
        Format::Gif => {
            let mut d = GifDecoder::new(Cursor::new(bytes)).map_err(|_| UNREADABLE)?;
            d.set_limits(limits()).map_err(|_| TOO_MANY_FRAMES)?;
            let size = d.dimensions();
            if !fits(size) {
                return Err(TOO_MANY_FRAMES);
            }
            Ok((size.0, size.1, Box::new(d.into_frames())))
        }
        Format::Png => {
            let mut d = PngDecoder::new(Cursor::new(bytes)).map_err(|_| UNREADABLE)?;
            d.set_limits(limits()).map_err(|_| TOO_MANY_FRAMES)?;
            let size = d.dimensions();
            if !fits(size) {
                return Err(TOO_MANY_FRAMES);
            }
            Ok((size.0, size.1, Box::new(d.apng().map_err(|_| UNREADABLE)?.into_frames())))
        }
        Format::WebP => {
            let mut d = WebPDecoder::new(Cursor::new(bytes)).map_err(|_| UNREADABLE)?;
            d.set_limits(limits()).map_err(|_| TOO_MANY_FRAMES)?;
            let size = d.dimensions();
            if !fits(size) {
                return Err(TOO_MANY_FRAMES);
            }
            Ok((size.0, size.1, Box::new(d.into_frames())))
        }
        Format::Jpeg => Err(UNREADABLE),
    }
}

fn animation_size(bytes: &[u8], format: Format) -> Result<(u32, u32), &'static str> {
    frames_of(bytes, format).map(|(w, h, _)| (w, h))
}

struct Budget {
    frames: usize,
    pixels: u64,
    per_frame: u64,
}

impl Budget {
    fn new(w: u32, h: u32) -> Budget {
        Budget { frames: 0, pixels: 0, per_frame: u64::from(w) * u64::from(h) }
    }

    fn take(&mut self) -> Result<(), &'static str> {
        self.frames += 1;
        self.pixels += self.per_frame;
        if self.frames > MAX_FRAMES || self.pixels > MAX_FRAME_PIXELS {
            return Err(TOO_MANY_FRAMES);
        }
        Ok(())
    }
}

fn delay_ms(frame: &Frame, format: Format) -> u32 {
    let (n, d) = frame.delay().numer_denom_ms();
    let ms = if d == 0 { 0 } else { n / d };
    if format == Format::Gif && ms < GIF_SLOW_MS {
        GIF_DEFAULT_MS
    } else {
        ms.max(1)
    }
}

fn animate(bytes: &[u8], format: Format, fit: Fit) -> Result<Vec<u8>, &'static str> {
    let (w, h, frames) = frames_of(bytes, format)?;
    let (tw, th) = fit.size(w, h);
    let mut enc = webp::Animation::new(tw, th, webp::ANIMATION_QUALITY).ok_or(NOT_ENCODED)?;
    let mut budget = Budget::new(w, h);
    let mut at: i64 = 0;
    for frame in frames {
        let frame = frame.map_err(|_| UNREADABLE)?;
        budget.take()?;
        let delay = delay_ms(&frame, format);
        let drawn = if (tw, th) == (w, h) {
            frame.into_buffer()
        } else {
            fit.apply(&DynamicImage::ImageRgba8(frame.into_buffer()), FilterType::Triangle).to_rgba8()
        };
        if at > i64::from(i32::MAX) || !enc.add(drawn.as_raw(), at as i32) {
            return Err(NOT_ENCODED);
        }
        at += i64::from(delay);
    }
    if budget.frames == 0 || at > i64::from(i32::MAX) {
        return Err(UNREADABLE);
    }
    enc.finish(at as i32).ok_or(NOT_ENCODED)
}

pub(crate) fn sample_animation(bytes: &[u8]) -> Result<Vec<Vec<u8>>, &'static str> {
    let format = format_of(bytes).ok_or(NOT_A_PICTURE)?;
    let (w, h, frames) = frames_of(bytes, format)?;
    let mut budget = Budget::new(w, h);
    let mut diffs = Vec::new();
    let mut prev: Option<Vec<u8>> = None;
    for frame in frames {
        let frame = frame.map_err(|_| UNREADABLE)?;
        budget.take()?;
        let sig = signature(frame.buffer());
        diffs.push(prev.as_deref().map_or(0.0, |p| distance(p, &sig)));
        prev = Some(sig);
    }
    if diffs.is_empty() {
        return Err(UNREADABLE);
    }
    let chosen = pick(&diffs);
    let (_, _, frames) = frames_of(bytes, format)?;
    let mut out = Vec::with_capacity(chosen.len());
    for (i, frame) in frames.enumerate() {
        if out.len() == chosen.len() {
            break;
        }
        let frame = frame.map_err(|_| UNREADABLE)?;
        if chosen.binary_search(&i).is_ok() {
            out.push(sample_jpeg(frame.buffer())?);
        }
    }
    if out.len() != chosen.len() {
        return Err(UNREADABLE);
    }
    Ok(out)
}

pub(crate) fn pick(diffs: &[f32]) -> Vec<usize> {
    let n = diffs.len();
    if n <= MAX_SAMPLES {
        return (0..n).collect();
    }
    let mut chosen: Vec<usize> = (0..PERIODIC).map(|i| i * (n - 1) / (PERIODIC - 1)).collect();
    let mut scenes: Vec<usize> = (1..n).filter(|i| diffs[*i] >= SCENE_MIN).collect();
    scenes.sort_by(|a, b| diffs[*b].total_cmp(&diffs[*a]).then(a.cmp(b)));
    for i in scenes {
        if chosen.len() >= MAX_SAMPLES {
            break;
        }
        if !chosen.contains(&i) {
            chosen.push(i);
        }
    }
    chosen.sort_unstable();
    chosen.dedup();
    chosen
}

fn signature(frame: &RgbaImage) -> Vec<u8> {
    image::imageops::thumbnail(frame, SIGNATURE_SIDE, SIGNATURE_SIDE)
        .pixels()
        .map(|p| {
            let [r, g, b, a] = p.0;
            ((u32::from(r) * 299 + u32::from(g) * 587 + u32::from(b) * 114) / 1000 * u32::from(a) / 255) as u8
        })
        .collect()
}

fn distance(a: &[u8], b: &[u8]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 1.0;
    }
    let total: u32 = a.iter().zip(b).map(|(x, y)| u32::from(x.abs_diff(*y))).sum();
    total as f32 / (a.len() as f32 * 255.0)
}

pub(crate) fn sample_jpeg(frame: &RgbaImage) -> Result<Vec<u8>, &'static str> {
    let img = DynamicImage::ImageRgba8(frame.clone());
    let img = Fit::Within(SAMPLE_SIDE, SAMPLE_SIDE).apply(&img, FilterType::Triangle);
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, SAMPLE_QUALITY).encode_image(&img.to_rgb8()).map_err(|_| UNREADABLE)?;
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use image::codecs::gif::{GifEncoder, Repeat};
    use image::{Delay, Rgba};

    pub(crate) fn gif(frames: &[[u8; 3]], w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut enc = GifEncoder::new(&mut out);
            enc.set_repeat(Repeat::Infinite).unwrap();
            for c in frames {
                let buf = RgbaImage::from_pixel(w, h, Rgba([c[0], c[1], c[2], 255]));
                enc.encode_frame(Frame::from_parts(buf, 0, 0, Delay::from_numer_denom_ms(70, 1))).unwrap();
            }
        }
        out
    }

    pub(crate) fn frames_in_webp(b: &[u8]) -> Vec<u32> {
        let mut at = 12;
        let mut out = Vec::new();
        while at + 8 <= b.len() {
            let len = u32::from_le_bytes([b[at + 4], b[at + 5], b[at + 6], b[at + 7]]) as usize;
            if &b[at..at + 4] == b"ANMF" {
                let d = &b[at + 8 + 12..at + 8 + 15];
                out.push(u32::from(d[0]) | (u32::from(d[1]) << 8) | (u32::from(d[2]) << 16));
            }
            at += 8 + len + (len & 1);
        }
        out
    }

    fn colours(n: usize) -> Vec<[u8; 3]> {
        (0..n).map(|i| [(i * 37 % 256) as u8, (i * 91 % 256) as u8, (i * 53 % 256) as u8]).collect()
    }

    #[test]
    fn a_gif_becomes_an_animated_webp_with_every_frame_and_its_timing() {
        let stored = to_webp(&gif(&colours(5), 40, 30), Fit::Keep).unwrap();
        assert!(stored.animated);
        assert_eq!(format_of(&stored.bytes), Some(Format::WebP));
        assert!(crate::moderate::is_animated(&stored.bytes));
        assert_eq!(frames_in_webp(&stored.bytes), vec![70; 5]);
        let back = WebPDecoder::new(Cursor::new(&stored.bytes)).unwrap().into_frames().count();
        assert_eq!(back, 5);
    }

    #[test]
    fn a_cover_crops_to_the_shape_and_never_grows() {
        let wide = to_webp(&gif(&colours(3), 800, 400), Fit::Cover(1280, 320)).unwrap();
        assert!(wide.animated);
        assert_eq!(frames_in_webp(&wide.bytes).len(), 3);
        assert_eq!({ let i = image::load_from_memory(&wide.bytes).unwrap(); (i.width(), i.height()) }, (800, 200));
        let tall = to_webp(&gif(&colours(2), 3000, 3000), Fit::Cover(1280, 320)).unwrap();
        assert_eq!({ let i = image::load_from_memory(&tall.bytes).unwrap(); (i.width(), i.height()) }, (1280, 320));
    }

    #[tokio::test]
    async fn a_stored_animation_keeps_to_its_caps() {
        let small = store_animation(gif(&colours(4), 200, 200).into(), Fit::Square(96), 512 * 1024).await.unwrap();
        assert_eq!(frames_in_webp(&small).len(), 4);
        assert_eq!(store_animation(gif(&colours(4), 200, 200).into(), Fit::Square(96), 10).await.unwrap_err().0, axum::http::StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(store_animation(vec![0u8; MAX_ANIMATED_SOURCE_BYTES + 1].into(), Fit::Square(96), usize::MAX).await.unwrap_err().0, axum::http::StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn a_fit_shrinks_every_frame_and_a_square_crops() {
        let stored = to_webp(&gif(&colours(3), 1280, 480), Fit::Within(640, 240)).unwrap();
        let d = WebPDecoder::new(Cursor::new(&stored.bytes)).unwrap();
        assert_eq!(d.dimensions(), (640, 240));
        let square = to_webp(&gif(&colours(3), 300, 200), Fit::Square(128)).unwrap();
        assert_eq!(WebPDecoder::new(Cursor::new(&square.bytes)).unwrap().dimensions(), (128, 128));
        assert_eq!(frames_in_webp(&square.bytes).len(), 3);
    }

    #[test]
    fn an_animated_webp_that_fits_is_kept_as_it_is() {
        let once = to_webp(&gif(&colours(4), 20, 20), Fit::Keep).unwrap().bytes;
        let again = to_webp(&once, Fit::Within(640, 240)).unwrap();
        assert!(again.animated);
        assert_eq!(again.bytes, once);
    }

    #[test]
    fn stills_become_webp_and_keep_their_size() {
        let img = DynamicImage::ImageRgb8(image::RgbImage::from_fn(50, 40, |x, y| image::Rgb([x as u8 * 5, y as u8 * 6, 90])));
        let mut jpeg = Vec::new();
        img.write_to(&mut Cursor::new(&mut jpeg), ImageFormat::Jpeg).unwrap();
        let stored = to_webp(&jpeg, Fit::Keep).unwrap();
        assert!(!stored.animated);
        assert_eq!(format_of(&stored.bytes), Some(Format::WebP));
        assert!(!crate::moderate::is_animated(&stored.bytes));
        let back = image::load_from_memory_with_format(&stored.bytes, ImageFormat::WebP).unwrap();
        assert_eq!((back.width(), back.height()), (50, 40));
        let still_gif = to_webp(&gif(&colours(1), 10, 10), Fit::Keep).unwrap();
        assert!(!still_gif.animated);
        assert_eq!(format_of(&still_gif.bytes), Some(Format::WebP));
        assert_eq!(to_webp(b"not a picture", Fit::Keep).unwrap_err(), NOT_A_PICTURE);
    }

    #[test]
    fn see_through_stills_keep_their_alpha() {
        let img = DynamicImage::ImageRgba8(RgbaImage::from_fn(8, 8, |x, _| Rgba([200, 10, 10, if x < 4 { 0 } else { 255 }])));
        let mut png = Vec::new();
        img.write_to(&mut Cursor::new(&mut png), ImageFormat::Png).unwrap();
        let back = image::load_from_memory(&to_webp(&png, Fit::Keep).unwrap().bytes).unwrap().to_rgba8();
        assert!(back.get_pixel(0, 0).0[3] < 16);
        assert!(back.get_pixel(7, 0).0[3] > 240);
    }

    #[test]
    fn short_animations_are_sampled_whole() {
        assert_eq!(pick(&[0.0; 5]), vec![0, 1, 2, 3, 4]);
        assert_eq!(pick(&[0.0; MAX_SAMPLES]).len(), MAX_SAMPLES);
        let frames = sample_animation(&gif(&colours(6), 30, 20)).unwrap();
        assert_eq!(frames.len(), 6);
        assert!(frames.iter().all(|f| f.starts_with(&[0xFF, 0xD8, 0xFF])));
    }

    #[test]
    fn long_animations_are_capped_spread_and_take_the_scene_changes() {
        let mut diffs = vec![0.0; 200];
        diffs[57] = 0.9;
        diffs[58] = 0.5;
        diffs[150] = 0.3;
        diffs[10] = 0.01;
        let chosen = pick(&diffs);
        assert!(chosen.len() <= MAX_SAMPLES);
        assert_eq!(chosen.first(), Some(&0));
        assert_eq!(chosen.last(), Some(&199));
        for scene in [57, 58, 150] {
            assert!(chosen.contains(&scene), "{scene}");
        }
        assert!(!chosen.contains(&10));
        let busy: Vec<f32> = (0..500).map(|i| if i == 0 { 0.0 } else { 0.5 }).collect();
        assert_eq!(pick(&busy).len(), MAX_SAMPLES);
        let frames = sample_animation(&gif(&colours(40), 16, 16)).unwrap();
        assert_eq!(frames.len(), MAX_SAMPLES);
    }

    #[test]
    fn broken_or_endless_animations_are_refused() {
        let mut cut = gif(&colours(4), 30, 30);
        cut.truncate(cut.len() - 40);
        assert!(sample_animation(&cut).is_err());
        assert_eq!(sample_animation(b"GIF89a").unwrap_err(), UNREADABLE);
        let big = gif(&colours(2), MAX_SIDE + 1, 1);
        assert_eq!(sample_animation(&big).unwrap_err(), TOO_MANY_FRAMES);
        let mut budget = Budget::new(4000, 4000);
        let mut refused = false;
        for _ in 0..20 {
            if budget.take().is_err() {
                refused = true;
                break;
            }
        }
        assert!(refused);
    }

    #[test]
    fn heic_is_named_and_avif_is_not() {
        let mut heic = vec![0, 0, 0, 24];
        heic.extend_from_slice(b"ftypheic\0\0\0\0mif1heic");
        assert!(is_heic(&heic));
        assert_eq!(unknown(&heic), HEIC);
        assert_eq!(to_webp(&heic, Fit::Keep).err(), Some(HEIC));
        let mut mif = vec![0, 0, 0, 24];
        mif.extend_from_slice(b"ftypmif1\0\0\0\0mif1heic");
        assert!(is_heic(&mif));
        let mut avif = vec![0, 0, 0, 24];
        avif.extend_from_slice(b"ftypavif\0\0\0\0mif1avif");
        assert!(!is_heic(&avif));
        let mut avif_mif = vec![0, 0, 0, 24];
        avif_mif.extend_from_slice(b"ftypmif1\0\0\0\0mif1avif");
        assert!(!is_heic(&avif_mif));
        assert!(!is_heic(b"ftyp"));
        assert_eq!(unknown(b"hello there friend"), NOT_A_PICTURE);
    }

    #[test]
    fn a_still_past_the_side_cap_says_so() {
        let img = DynamicImage::new_rgb8(MAX_SIDE + 1, 2);
        let mut png = Vec::new();
        img.write_to(&mut Cursor::new(&mut png), ImageFormat::Png).unwrap();
        assert_eq!(decode_still(&png, Format::Png).err(), Some(TOO_WIDE));
    }

    #[test]
    fn mimes_come_from_the_bytes() {
        assert_eq!(mime_of(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(mime_of(b"RIFF\0\0\0\0WEBPVP8 "), WEBP);
        assert_eq!(mime_of(b"GIF89a"), "image/gif");
        assert_eq!(mime_of(b"nope"), "application/octet-stream");
    }
}
