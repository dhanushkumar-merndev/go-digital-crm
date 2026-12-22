//! The dealership's own logo and contact strip on a finished AI picture (AI image brand kit).
//! Image models redraw logos wrongly, so the real file is placed here instead: in the corner
//! the Manager chose, in the version that reads best on what is behind it. A picture that
//! cannot be stamped is still kept and marked `NOT_ADDED`; the dealership paid for it.

use std::io::Cursor;
use std::sync::Arc;

use ab_glyph::{Font, FontRef, PxScale, ScaleFont, point};
use image::{DynamicImage, ImageFormat, ImageReader, Limits, Rgba, RgbaImage, imageops};
use jobs::JobCtx;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::deps::{Deps, Failure};
use crate::storage;

const FONT: &[u8] = include_bytes!("../assets/NotoSans-Bold.ttf");
const MAX_LOGO_BYTES: usize = 10 * 1024 * 1024;
const WHITE: [u8; 3] = [255, 255, 255];
const INK: [u8; 3] = [15, 23, 42];

#[derive(Deserialize)]
struct StoredFile {
    bucket: String,
    key: String,
}

#[derive(Deserialize)]
struct LogoFiles {
    on_light: Option<StoredFile>,
    on_dark: Option<StoredFile>,
    position: String,
    size: String,
}

#[derive(Deserialize, Clone)]
pub struct Footer {
    name: String,
    phone: String,
    address: String,
    color: String,
}

#[derive(Deserialize, Default)]
struct BrandFiles {
    logo: Option<LogoFiles>,
    footer: Option<Footer>,
}

pub struct Logo {
    /// The version for light backgrounds, and the one for dark; at least one is there.
    on_light: Option<Vec<u8>>,
    on_dark: Option<Vec<u8>>,
    position: String,
    size: String,
}

#[derive(Default)]
pub struct Brand {
    logo: Option<Logo>,
    footer: Option<Footer>,
}

impl Brand {
    /// What the model must leave free, so nothing important sits under the logo or the strip.
    pub fn reserved_space(&self) -> String {
        let mut parts = Vec::new();
        if let Some(logo) = &self.logo {
            parts.push(format!(
                "Keep the {} corner plain and uncluttered: the dealership's real logo is placed there \
                 afterwards. Do not draw any logo or company name yourself.",
                logo.position.to_lowercase().replace('_', " ")
            ));
        }
        if self.footer.is_some() {
            parts.push(
                "Keep the bottom tenth of the picture free of anything important: a contact strip \
                 covers it."
                    .to_owned(),
            );
        }
        parts.join(" ")
    }
}

/// The brand of one generation, with its logo files read from storage.
pub async fn load(ctx: &JobCtx, deps: &Deps, generation_id: Uuid) -> Result<Brand, Failure> {
    let value = ctx
        .rpc(
            "get_ai_image_brand",
            json!({ "target_generation_id": generation_id }),
        )
        .await
        .map_err(|error| error.to_string())?;
    let files: BrandFiles =
        serde_json::from_value(value).map_err(|error| format!("image brand: {error}"))?;
    let read = async |file: Option<StoredFile>| match file {
        Some(file) => storage::get_object(&ctx.http, deps, &file.bucket, &file.key, MAX_LOGO_BYTES)
            .await
            .map(Some),
        None => Ok(None),
    };
    let logo = match files.logo {
        Some(files) => Some(Logo {
            on_light: read(files.on_light).await?,
            on_dark: read(files.on_dark).await?,
            position: files.position,
            size: files.size,
        }),
        None => None,
    };
    Ok(Brand {
        logo,
        footer: files.footer,
    })
}

/// The finished picture and what to note about it; the untouched picture when there is no
/// brand to add or it could not be added.
pub async fn finish(brand: &Arc<Brand>, picture: Vec<u8>) -> (Vec<u8>, Option<&'static str>) {
    if brand.logo.is_none() && brand.footer.is_none() {
        return (picture, None);
    }
    let brand = Arc::clone(brand);
    // Decoding and drawing take a while; they must not hold up the other jobs.
    let job = tokio::task::spawn_blocking(move || match stamp(&picture, &brand) {
        Ok(done) => (done, Some("ADDED")),
        Err(reason) => {
            tracing::warn!(%reason, "the brand could not be added to an AI image");
            (picture, Some("NOT_ADDED"))
        }
    });
    // Drawing itself never panics on valid sizes; if it ever does, the job fails and is retried.
    job.await.expect("brand image task")
}

fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| error.to_string())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().map_err(|error| error.to_string())
}

/// 0 (black) to 1 (white).
fn brightness(color: [u8; 3]) -> f32 {
    (0.299 * f32::from(color[0]) + 0.587 * f32::from(color[1]) + 0.114 * f32::from(color[2]))
        / 255.0
}

/// Average brightness of the visible pixels of an area.
fn average_brightness(image: &RgbaImage, x: u32, y: u32, width: u32, height: u32) -> f32 {
    let (mut sum, mut weight) = (0.0_f64, 0.0_f64);
    for row in y..(y + height).min(image.height()) {
        for column in x..(x + width).min(image.width()) {
            let [r, g, b, a] = image.get_pixel(column, row).0;
            let alpha = f64::from(a) / 255.0;
            sum += f64::from(brightness([r, g, b])) * alpha;
            weight += alpha;
        }
    }
    if weight > 0.0 {
        (sum / weight) as f32
    } else {
        1.0
    }
}

/// The logo without its transparent border, so margins and size mean what they say.
fn trimmed(logo: RgbaImage) -> Result<RgbaImage, String> {
    let (mut left, mut top, mut right, mut bottom) = (u32::MAX, u32::MAX, 0, 0);
    for (x, y, pixel) in logo.enumerate_pixels() {
        if pixel.0[3] > 8 {
            left = left.min(x);
            top = top.min(y);
            right = right.max(x);
            bottom = bottom.max(y);
        }
    }
    if left == u32::MAX {
        return Err("the logo is fully transparent".into());
    }
    Ok(imageops::crop_imm(&logo, left, top, right - left + 1, bottom - top + 1).to_image())
}

fn blend(image: &mut RgbaImage, x: i64, y: i64, color: [u8; 3], alpha: f32) {
    if x < 0 || y < 0 || x >= i64::from(image.width()) || y >= i64::from(image.height()) {
        return;
    }
    let pixel = image.get_pixel_mut(x as u32, y as u32);
    for (channel, target) in pixel.0.iter_mut().zip(color) {
        let base = f32::from(*channel);
        *channel = (base + (f32::from(target) - base) * alpha).round() as u8;
    }
}

/// A soft rounded plate behind a logo that would not show against the picture.
fn plate(image: &mut RgbaImage, x: i64, y: i64, width: i64, height: i64, color: [u8; 3]) {
    let radius = (width.min(height) as f32 * 0.18).max(1.0);
    for row in 0..height {
        for column in 0..width {
            let dx = (radius - column as f32 - 0.5)
                .max(column as f32 + 0.5 - (width as f32 - radius))
                .max(0.0);
            let dy = (radius - row as f32 - 0.5)
                .max(row as f32 + 0.5 - (height as f32 - radius))
                .max(0.0);
            let coverage = (radius + 0.5 - (dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
            blend(image, x + column, y + row, color, 0.92 * coverage);
        }
    }
}

fn text_width(font: &FontRef<'_>, size: f32, text: &str) -> f32 {
    let scaled = font.as_scaled(PxScale::from(size));
    let mut width = 0.0;
    let mut previous = None;
    for character in text.chars() {
        let glyph = scaled.glyph_id(character);
        if let Some(previous) = previous {
            width += scaled.kern(previous, glyph);
        }
        width += scaled.h_advance(glyph);
        previous = Some(glyph);
    }
    width
}

/// Draws one line whose vertical middle is `middle`, no wider than `max_width`.
fn draw_text(
    image: &mut RgbaImage,
    font: &FontRef<'_>,
    text: &str,
    (left, middle): (f32, f32),
    size: f32,
    max_width: f32,
    color: [u8; 3],
) {
    let natural = text_width(font, size, text);
    let size = if natural > max_width {
        size * max_width / natural
    } else {
        size
    };
    let scale = PxScale::from(size);
    let scaled = font.as_scaled(scale);
    let baseline = middle + (scaled.ascent() + scaled.descent()) / 2.0;
    let mut x = left;
    let mut previous = None;
    for character in text.chars() {
        let id = scaled.glyph_id(character);
        if let Some(previous) = previous {
            x += scaled.kern(previous, id);
        }
        if let Some(outline) =
            font.outline_glyph(id.with_scale_and_position(scale, point(x, baseline)))
        {
            let bounds = outline.px_bounds();
            outline.draw(|column, row, coverage| {
                blend(
                    image,
                    bounds.min.x as i64 + i64::from(column),
                    bounds.min.y as i64 + i64::from(row),
                    color,
                    coverage.min(1.0),
                );
            });
        }
        x += scaled.h_advance(id);
        previous = Some(id);
    }
}

fn parse_color(text: &str) -> [u8; 3] {
    let part = |from: usize| {
        text.get(from..from + 2)
            .and_then(|pair| u8::from_str_radix(pair, 16).ok())
    };
    match (part(1), part(3), part(5)) {
        (Some(r), Some(g), Some(b)) => [r, g, b],
        _ => INK,
    }
}

/// The contact strip along the bottom: name over address on the left, phone on the right.
/// Returns its height.
fn draw_footer(image: &mut RgbaImage, footer: &Footer) -> Result<u32, String> {
    let font = FontRef::try_from_slice(FONT).map_err(|error| error.to_string())?;
    let (width, height) = image.dimensions();
    let strip = (height as f32 * 0.09).min(width as f32 * 0.11).round() as u32;
    let top = height - strip;
    let color = parse_color(&footer.color);
    for row in top..height {
        for column in 0..width {
            image.put_pixel(column, row, Rgba([color[0], color[1], color[2], 255]));
        }
    }
    let ink = if brightness(color) > 0.6 { INK } else { WHITE };
    let (strip_height, full) = (strip as f32, width as f32);
    let margin = full * 0.04;
    let usable = full - margin * 2.0;
    let mut left_width = usable;
    if !footer.phone.is_empty() {
        let size = strip_height * 0.36;
        let alone = footer.name.is_empty() && footer.address.is_empty();
        let limit = if alone { usable } else { usable * 0.4 };
        let shown = text_width(&font, size, &footer.phone).min(limit);
        let left = if alone { margin } else { full - margin - shown };
        let at = (left, top as f32 + strip_height / 2.0);
        draw_text(image, &font, &footer.phone, at, size, limit, ink);
        left_width = usable - shown - margin;
    }
    let lines: &[(&str, f32, f32)] = match (footer.name.as_str(), footer.address.as_str()) {
        ("", "") => &[],
        (name, "") => &[(name, 0.5, 0.36)],
        ("", address) => &[(address, 0.5, 0.28)],
        (name, address) => &[(name, 0.34, 0.34), (address, 0.7, 0.23)],
    };
    for (text, middle, size) in lines {
        let at = (margin, top as f32 + strip_height * middle);
        draw_text(image, &font, text, at, strip_height * size, left_width, ink);
    }
    Ok(strip)
}

fn draw_logo(image: &mut RgbaImage, logo: &Logo, strip: u32) -> Result<(), String> {
    let (width, height) = image.dimensions();
    let short = width.min(height) as f32;
    let share = match logo.size.as_str() {
        "SMALL" => 0.18,
        "LARGE" => 0.34,
        _ => 0.26,
    };
    let (box_width, box_height) = (short * share, short * share * 0.6);
    let margin = (short * 0.045) as u32;
    let place = |logo_width: u32, logo_height: u32| {
        let x = if logo.position.ends_with("LEFT") {
            margin
        } else {
            width.saturating_sub(margin + logo_width)
        };
        let y = if logo.position.starts_with("TOP") {
            margin
        } else {
            height.saturating_sub(strip + margin + logo_height)
        };
        (x, y)
    };
    let (x, y) = place(box_width as u32, box_height as u32);
    let behind = average_brightness(image, x, y, box_width as u32, box_height as u32);
    let (first, second) = if behind > 0.5 {
        (&logo.on_light, &logo.on_dark)
    } else {
        (&logo.on_dark, &logo.on_light)
    };
    let bytes = first.as_ref().or(second.as_ref()).ok_or("no logo file")?;
    let mark = trimmed(decode(bytes)?.to_rgba8())?;
    let scale = (box_width / mark.width() as f32).min(box_height / mark.height() as f32);
    let (logo_width, logo_height) = (
        ((mark.width() as f32 * scale).round() as u32).max(1),
        ((mark.height() as f32 * scale).round() as u32).max(1),
    );
    let mark = imageops::resize(
        &mark,
        logo_width,
        logo_height,
        imageops::FilterType::Lanczos3,
    );
    let (x, y) = place(logo_width, logo_height);
    let behind = average_brightness(image, x, y, logo_width, logo_height);
    let own = average_brightness(&mark, 0, 0, logo_width, logo_height);
    // Too close to what is behind it: give it a plate, never change the logo's own colours.
    if (behind - own).abs() < 0.25 {
        let pad = i64::from(margin / 3).max(2);
        let color = if own > 0.5 { INK } else { WHITE };
        plate(
            image,
            i64::from(x) - pad,
            i64::from(y) - pad,
            i64::from(logo_width) + pad * 2,
            i64::from(logo_height) + pad * 2,
            color,
        );
    }
    imageops::overlay(image, &mark, i64::from(x), i64::from(y));
    Ok(())
}

fn stamp(picture: &[u8], brand: &Brand) -> Result<Vec<u8>, String> {
    let mut image = decode(picture)?.to_rgba8();
    if image.width() < 200 || image.height() < 200 {
        return Err("the picture is too small to add the brand".into());
    }
    let strip = match &brand.footer {
        Some(footer) => draw_footer(&mut image, footer)?,
        None => 0,
    };
    if let Some(logo) = &brand.logo {
        draw_logo(&mut image, logo, strip)?;
    }
    let mut out = Cursor::new(Vec::new());
    // Stored and served as an opaque PNG, like every other AI image.
    DynamicImage::ImageRgba8(image)
        .to_rgb8()
        .write_to(&mut out, ImageFormat::Png)
        .map_err(|error| error.to_string())?;
    Ok(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(image: RgbaImage) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        image.write_to(&mut out, ImageFormat::Png).unwrap();
        out.into_inner()
    }

    /// A wide mark with a transparent border around it.
    fn mark(color: [u8; 3]) -> Vec<u8> {
        png(RgbaImage::from_fn(400, 200, |x, y| {
            let inside = (50..350).contains(&x) && (50..150).contains(&y);
            Rgba([color[0], color[1], color[2], if inside { 255 } else { 0 }])
        }))
    }

    fn footer() -> Footer {
        Footer {
            name: "Go Digital Demo Motors".into(),
            phone: "+91 80000 00000".into(),
            address: "MG Road, Bengaluru".into(),
            color: "#1d4ed8".into(),
        }
    }

    fn brand(position: &str, footer: Option<Footer>) -> Brand {
        Brand {
            logo: Some(Logo {
                on_light: Some(mark([200, 0, 0])),
                on_dark: Some(mark([255, 255, 0])),
                position: position.into(),
                size: "MEDIUM".into(),
            }),
            footer,
        }
    }

    #[test]
    fn puts_the_right_logo_in_the_chosen_corner() {
        // Light picture: the red version; dark picture: the yellow one.
        for (background, expected) in [
            ([240, 240, 240], [200, 0, 0]),
            ([10, 10, 20], [255, 255, 0]),
        ] {
            for (position, x, y) in [
                ("TOP_LEFT", 100, 80),
                ("TOP_RIGHT", 900, 80),
                ("BOTTOM_LEFT", 100, 920),
                ("BOTTOM_RIGHT", 900, 920),
            ] {
                let picture = png(RgbaImage::from_pixel(
                    1000,
                    1000,
                    Rgba([background[0], background[1], background[2], 255]),
                ));
                let done = decode(&stamp(&picture, &brand(position, None)).unwrap())
                    .unwrap()
                    .to_rgb8();
                assert_eq!(done.dimensions(), (1000, 1000), "the shape never changes");
                assert_eq!(done.get_pixel(x, y).0, expected, "{position}");
                assert_eq!(
                    done.get_pixel(500, 500).0,
                    background,
                    "the middle is untouched"
                );
            }
        }
    }

    #[test]
    fn draws_the_strip_and_keeps_the_logo_above_it() {
        let picture = png(RgbaImage::from_pixel(
            1000,
            1000,
            Rgba([240, 240, 240, 255]),
        ));
        let done = decode(&stamp(&picture, &brand("BOTTOM_LEFT", Some(footer()))).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(
            done.get_pixel(500, 995).0,
            [0x1d, 0x4e, 0xd8],
            "strip colour"
        );
        assert_eq!(
            done.get_pixel(100, 830).0,
            [200, 0, 0],
            "logo above the strip"
        );
        let white = |from: u32, to: u32| {
            (from..to).any(|x| (912..998).any(|y| done.get_pixel(x, y).0 == [255, 255, 255]))
        };
        assert!(white(40, 400), "name");
        assert!(white(700, 960), "phone");
        assert!(!white(962, 1000), "nothing in the margin");
    }

    #[test]
    fn gives_a_hidden_logo_a_plate() {
        let mut only_light = brand("TOP_LEFT", None);
        only_light.logo.as_mut().unwrap().on_light = None;
        only_light.logo.as_mut().unwrap().on_dark = Some(mark([255, 255, 255]));
        let picture = png(RgbaImage::from_pixel(
            1000,
            1000,
            Rgba([250, 250, 250, 255]),
        ));
        let done = decode(&stamp(&picture, &only_light).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(
            done.get_pixel(150, 80).0,
            [255, 255, 255],
            "the logo itself"
        );
        assert!(
            brightness(done.get_pixel(150, 38).0) < 0.3,
            "a dark plate shows around a white logo"
        );
    }

    #[test]
    fn long_words_shrink_and_bad_files_are_refused() {
        let mut long = footer();
        long.name =
            "A very long dealership name that would never fit on one line of a strip".into();
        long.address = "x".repeat(120);
        let picture = png(RgbaImage::from_pixel(1080, 1920, Rgba([9, 9, 9, 255])));
        assert!(stamp(&picture, &brand("TOP_RIGHT", Some(long))).is_ok());
        assert!(stamp(b"not a picture", &brand("TOP_LEFT", None)).is_err());
        let clear = png(RgbaImage::from_pixel(50, 50, Rgba([0, 0, 0, 0])));
        let mut broken = brand("TOP_LEFT", None);
        broken.logo.as_mut().unwrap().on_dark = Some(clear);
        assert!(stamp(&picture, &broken).is_err());
    }

    #[test]
    fn asks_for_room_only_when_something_is_added() {
        assert_eq!(Brand::default().reserved_space(), "");
        let text = brand("TOP_RIGHT", Some(footer())).reserved_space();
        assert!(text.contains("top right corner") && text.contains("bottom tenth"));
    }

    #[tokio::test]
    async fn a_picture_that_cannot_be_stamped_is_kept() {
        let (picture, note) = finish(&Arc::new(brand("TOP_LEFT", None)), b"junk".to_vec()).await;
        assert_eq!(
            (picture.as_slice(), note),
            (b"junk".as_slice(), Some("NOT_ADDED"))
        );
        let (_, note) = finish(&Arc::new(Brand::default()), b"junk".to_vec()).await;
        assert_eq!(note, None);
    }
}
