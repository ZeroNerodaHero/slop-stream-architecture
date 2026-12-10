use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, ImageReader, Limits, RgbaImage};
use resvg::{tiny_skia, usvg};
use sqlx::PgPool;
use tokio::sync::Semaphore;

use crate::groups::Badge;
use crate::presence::Presence;
use crate::profile::{self, Profile};
use crate::{is_live, valid_name, AppState};

const GEIST_BOLD: &[u8] = include_bytes!("share/Geist-Bold.ttf");
const GEIST_SEMIBOLD: &[u8] = include_bytes!("share/Geist-SemiBold.ttf");
const GEIST_MEDIUM: &[u8] = include_bytes!("share/Geist-Medium.ttf");
const FACE_MAP: &str = include_str!("share/face-map.txt");
const LOGO: &[u8] = include_bytes!("share/logo.png");
const FACE_SIDE: u32 = 128;
const SKIN: [&str; 16] = ["#ffdbba", "#f6c3a0", "#e8aa81", "#cb8e69", "#ad7155", "#966650", "#ffaaaa", "#ff96be", "#d6a0ff", "#aaaaff", "#96cdff", "#96ebd2", "#afe696", "#f0e68c", "#ffbe78", "#d2beb9"];
const HAIR: [&str; 16] = ["#de6148", "#de9a48", "#ded248", "#b3de48", "#7ade48", "#48de4f", "#48de87", "#48debf", "#48c5de", "#488dde", "#4855de", "#7448de", "#ac48de", "#de48d8", "#de48a0", "#de4868"];
const CLOTHES: [&str; 16] = ["#49a5d4", "#4971d4", "#5449d4", "#8949d4", "#bd49d4", "#d449b7", "#d44983", "#d4494f", "#d47749", "#d4ab49", "#c8d449", "#94d449", "#60d449", "#49d466", "#49d49a", "#49d4ce"];
const BG: [&str; 16] = ["#e6abab", "#e6c1ab", "#e6d7ab", "#dfe6ab", "#c9e6ab", "#b3e6ab", "#abe6ba", "#abe6d0", "#abe6e6", "#abd0e6", "#abbae6", "#b3abe6", "#c9abe6", "#dfabe6", "#e6abd7", "#e6abc1"];
const OUTLINE: &str = "#241631";
const WHITE: &str = "#fafafa";
const BOW: &str = "#c8143a";

pub(crate) const SITE: &str = "nodentity";
const DOMAIN: &str = "nodentity.xyz";
const SITE_DESCRIPTION: &str = "A less-than-anonymous modern day Mongolian basket weaving forum.";
const ABOUT_CTA: &str = "links and more on nodentity";
const SITE_MARK: &str = "join, no account needed";
const GROUP_RENDER: &str = "6";
const CARD_BANNER: f32 = 340.0;
const CARD_SEAM: f32 = 3.0;
const CARD_INSET: f32 = 56.0;
const CARD_ICON: f32 = 260.0;
const CARD_ICON_TOP: f32 = 210.0;
const CARD_ICON_BORDER: f32 = 12.0;
const CARD_ICON_RADIUS: f32 = 36.0;
const CARD_TEXT_X: f32 = 348.0;
const CARD_ROW_TOP: f32 = 362.0;
const CARD_ROW_HEIGHT: f32 = 96.0;
const CARD_ROW_GAP: f32 = 28.0;
const CARD_NAME_SIZE: f32 = 80.0;
const CARD_MEMBERS_SIZE: f32 = 40.0;
const CARD_PERSON: f32 = 42.0;
const CARD_PERSON_GAP: f32 = 10.0;
const CARD_ABOUT_TOP: f32 = 500.0;
const CARD_ABOUT_SIZE: f32 = 42.0;
const CARD_ABOUT_LINE: f32 = 1.3;
const CARD_META_OPACITY: f32 = 0.75;
const PERSON_PATH: &str = "M4 22C4 17.5817 7.58172 14 12 14C16.4183 14 20 17.5817 20 22H18C18 18.6863 15.3137 16 12 16C8.68629 16 6 18.6863 6 22H4ZM12 13C8.685 13 6 10.315 6 7C6 3.685 8.685 1 12 1C15.315 1 18 3.685 18 7C18 10.315 15.315 13 12 13ZM12 11C14.21 11 16 9.21 16 7C16 4.79 14.21 3 12 3C9.79 3 8 4.79 8 7C8 9.21 9.79 11 12 11Z";
const WATCH_RENDER: &str = "2";
const LOGO_SIDE: f32 = 72.0;
const LOGO_TOP: f32 = 44.0;
const BADGE_SIDE: f32 = 44.0;
const BADGE_TEXT: f32 = 32.0;
const BADGE_MARK_TEXT: f32 = 28.0;
const BADGE_PAD: f32 = 11.0;
const BADGE_RADIUS: f32 = 8.0;
const BADGE_GAP: f32 = 32.0;
const DESCRIPTION_MAX: usize = 160;
const ABOUT_MAX: usize = 150;
const CARD_VERSION: &str = "1";
pub(crate) const WIDTH: u32 = 1200;
pub(crate) const HEIGHT: u32 = 630;
const PAD: f32 = 64.0;
const ICON: u32 = 160;
const SITE_ACCENT: [u8; 3] = [0x4f, 0x8b, 0xff];
const SITE_FILL: [u8; 3] = [0x14, 0x14, 0x1a];
const LIVE_RED: &str = "#e5484d";
const HEAD_CACHE: &str = "public, max-age=0, s-maxage=300, stale-while-revalidate=60";
const NO_STORE: &str = "no-store";
const IMAGE_CACHE: &str = "public, max-age=600, s-maxage=600, stale-while-revalidate=60";
const RENDER_WAIT: Duration = Duration::from_secs(5);
const KEEP_FOR: Duration = Duration::from_secs(600);
const KEPT_CARDS: usize = 96;
const SOURCE_SIDE: u32 = 4096;
const SOURCE_ALLOC: u64 = 128 * 1024 * 1024;

static RENDERING: Semaphore = Semaphore::const_new(2);

pub(crate) fn attr(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '[' => out.push_str("&#91;"),
            ']' => out.push_str("&#93;"),
            '{' => out.push_str("&#123;"),
            '}' => out.push_str("&#125;"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

pub(crate) fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn clip(text: &str, max: usize) -> String {
    let flat = flat(text);
    if flat.chars().count() <= max {
        return flat;
    }
    if max == 0 {
        return String::new();
    }
    let cut: String = flat.chars().take(max - 1).collect();
    format!("{}…", cut.trim_end())
}

pub(crate) fn invite(lead: &str, cta: &str) -> String {
    let room = DESCRIPTION_MAX.saturating_sub(cta.chars().count() + 3).min(ABOUT_MAX);
    let lead = clip(lead, room);
    if lead.is_empty() {
        cta.to_owned()
    } else {
        format!("{lead} · {cta}")
    }
}

fn fingerprint(parts: &[&str]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for part in parts.iter().chain(std::iter::once(&CARD_VERSION)) {
        for b in part.bytes().chain(std::iter::once(0x1f)) {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    format!("{:012x}", h & 0xffff_ffff_ffff)
}

pub(crate) fn hex_color(raw: &str) -> Option<String> {
    let hex = raw.trim().strip_prefix('#')?;
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        6 => Some(format!("#{}", hex.to_ascii_lowercase())),
        3 => Some(format!("#{}", hex.chars().flat_map(|c| [c, c]).collect::<String>().to_ascii_lowercase())),
        _ => None,
    }
}

fn rgb_of(hex: &str) -> [u8; 3] {
    let hex = hex.trim_start_matches('#');
    let at = |i: usize| hex.get(i..i + 2).and_then(|p| u8::from_str_radix(p, 16).ok()).unwrap_or(0);
    [at(0), at(2), at(4)]
}

fn luminance(rgb: [u8; 3]) -> f64 {
    let lin = rgb.map(|c| {
        let c = f64::from(c) / 255.0;
        if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    });
    0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

pub(crate) fn contrast(a: [u8; 3], b: [u8; 3]) -> f64 {
    let (x, y) = (luminance(a), luminance(b));
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

pub(crate) fn ink_on(fill: [u8; 3]) -> [u8; 3] {
    let (white, black) = ([0xff; 3], [0x00; 3]);
    if contrast(fill, white) >= contrast(fill, black) { white } else { black }
}

pub(crate) fn accent_of(color: &str) -> [u8; 3] {
    hex_color(color).map(|c| rgb_of(&c)).unwrap_or(SITE_ACCENT)
}

fn css(rgb: [u8; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2])
}

pub(crate) fn face_hash(text: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for unit in text.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x01000193);
    }
    h
}

pub(crate) fn name_color(name: &str) -> [u8; 3] {
    let hue = f64::from(face_hash(name) % 360).to_radians();
    let (l, c) = (0.55_f64, 0.14_f64);
    let (a, b) = (c * hue.cos(), c * hue.sin());
    let l_ = (l + 0.3963377774 * a + 0.2158037573 * b).powi(3);
    let m_ = (l - 0.1055613458 * a - 0.0638541728 * b).powi(3);
    let s_ = (l - 0.0894841775 * a - 1.2914855480 * b).powi(3);
    let lin = [
        4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
        -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
        -0.0041960863 * l_ - 0.7034186147 * m_ + 1.7076147010 * s_,
    ];
    lin.map(|x| {
        let x = x.clamp(0.0, 1.0);
        let v = if x <= 0.0031308 { 12.92 * x } else { 1.055 * x.powf(1.0 / 2.4) - 0.055 };
        (v * 255.0).round().clamp(0.0, 255.0) as u8
    })
}

pub(crate) fn face(name: &str) -> RgbaImage {
    let key = name.trim().to_lowercase();
    let h = face_hash(&key);
    let pick = |list: &[&str; 16], shift: u32| rgb_of(list[((h >> shift) & 0xf) as usize]);
    let palette = [rgb_of(OUTLINE), pick(&SKIN, 0), pick(&HAIR, 4), rgb_of(WHITE), rgb_of(BOW), pick(&CLOTHES, 8), pick(&BG, 12)];
    let mut img = RgbaImage::new(FACE_SIDE, FACE_SIDE);
    for (i, region) in FACE_MAP.bytes().take((FACE_SIDE * FACE_SIDE) as usize).enumerate() {
        let [r, g, b] = region.checked_sub(b'0').and_then(|n| palette.get(n as usize)).copied().unwrap_or([0, 0, 0]);
        img.put_pixel(i as u32 % FACE_SIDE, i as u32 / FACE_SIDE, image::Rgba([r, g, b, 255]));
    }
    img
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Head {
    pub(crate) title: String,
    pub(crate) og_title: String,
    pub(crate) description: String,
    pub(crate) url: String,
    pub(crate) image: String,
    pub(crate) sized: bool,
    pub(crate) theme: Option<String>,
}

impl Head {
    pub(crate) fn html(&self) -> String {
        let (title, og_title, description, url, image) = (attr(&self.title), attr(&self.og_title), attr(&self.description), attr(&self.url), attr(&self.image));
        let mut h = format!(
            "<title>{title}</title>\n\
             <meta name=\"description\" content=\"{description}\">\n\
             <link rel=\"canonical\" href=\"{url}\">\n\
             <meta property=\"og:type\" content=\"website\">\n\
             <meta property=\"og:site_name\" content=\"{SITE}\">\n\
             <meta property=\"og:title\" content=\"{og_title}\">\n\
             <meta property=\"og:description\" content=\"{description}\">\n\
             <meta property=\"og:url\" content=\"{url}\">\n\
             <meta property=\"og:image\" content=\"{image}\">\n\
             <meta property=\"og:image:alt\" content=\"{og_title}\">\n"
        );
        if self.sized {
            h.push_str(&format!("<meta property=\"og:image:width\" content=\"{WIDTH}\">\n<meta property=\"og:image:height\" content=\"{HEIGHT}\">\n"));
        }
        h.push_str(&format!(
            "<meta name=\"twitter:card\" content=\"summary_large_image\">\n\
             <meta name=\"twitter:title\" content=\"{og_title}\">\n\
             <meta name=\"twitter:description\" content=\"{description}\">\n\
             <meta name=\"twitter:image\" content=\"{image}\">\n"
        ));
        if let Some(theme) = &self.theme {
            h.push_str(&format!("<meta name=\"theme-color\" content=\"{}\">\n", attr(theme)));
        }
        h
    }
}

pub(crate) fn site_head(origin: &str) -> Head {
    Head {
        title: SITE.to_owned(),
        og_title: SITE.to_owned(),
        description: SITE_DESCRIPTION.to_owned(),
        url: format!("{origin}/"),
        image: format!("{origin}/api/og/site.png?v={}", fingerprint(&[])),
        sized: true,
        theme: None,
    }
}

#[derive(Clone, Debug)]
pub(crate) struct GroupCard {
    pub(crate) name: String,
    pub(crate) slug: String,
    pub(crate) title: Option<String>,
    pub(crate) tag: Option<i32>,
    pub(crate) color: String,
    pub(crate) text_color: Option<String>,
    pub(crate) about: String,
    pub(crate) members: i64,
    pub(crate) icon: Option<i64>,
    pub(crate) banner: Option<i64>,
    pub(crate) public: bool,
    pub(crate) adult: bool,
}

impl GroupCard {
    pub(crate) fn shown(&self) -> bool {
        self.name != crate::groups::BOT_GROUP && crate::moderate::roster_public(self.public, self.adult)
    }

    fn title(&self) -> String {
        if let Some(title) = self.title.as_deref().map(flat).filter(|t| !t.is_empty()) {
            return title;
        }
        self.tag
            .and_then(|t| self.name.strip_suffix(&format!("-{t:04}")))
            .filter(|head| !head.is_empty())
            .unwrap_or(&self.name)
            .to_owned()
    }

    fn members_words(&self) -> String {
        if self.members == 1 {
            "1 member".to_owned()
        } else {
            format!("{} members", self.members)
        }
    }

    fn ink(&self) -> Option<[u8; 3]> {
        self.text_color.as_deref().and_then(hex_color).map(|c| rgb_of(&c))
    }

    fn version(&self) -> String {
        let (members, icon, banner, accent) = (self.members.to_string(), format!("{:?}", self.icon), format!("{:?}", self.banner), css(accent_of(&self.color)));
        let ink = self.ink().map_or_else(|| "auto".to_owned(), css);
        fingerprint(&["group", GROUP_RENDER, &self.name, &self.slug, &self.title(), &accent, &ink, &members, &icon, &banner, &flat(&self.about)])
    }
}

pub(crate) fn group_head(origin: &str, card: Option<&GroupCard>) -> Head {
    let Some(card) = card.filter(|c| c.shown()) else {
        return site_head(origin);
    };
    let title = card.title();
    let about = flat(&card.about);
    let lead = if about.is_empty() { card.members_words() } else { about };
    Head {
        title: format!("join {title} · {SITE}"),
        og_title: format!("join {title}"),
        description: clip(&lead, ABOUT_MAX),
        url: format!("{origin}/groups/{}", card.slug),
        image: format!("{origin}/api/og/groups/{}.png?v={}", card.slug, card.version()),
        sized: true,
        theme: hex_color(&card.color),
    }
}

fn watch_lead(p: &Profile, presence: Presence) -> String {
    let (bio, note) = (flat(&p.bio), flat(&p.offline_note));
    match presence {
        Presence::Streaming if bio.is_empty() => "live now".to_owned(),
        Presence::Streaming => bio,
        _ if !note.is_empty() => note,
        _ if !bio.is_empty() => bio,
        Presence::Online => "online, not live".to_owned(),
        Presence::Dnd => "do not disturb, not live".to_owned(),
        Presence::Offline => "not live right now".to_owned(),
    }
}

fn badge_version(badge: Option<&Badge>) -> String {
    badge.map_or_else(|| "none".to_owned(), |b| format!("{}|{}|{}|{:?}|{:?}", b.name, b.badge, b.color, b.text_color, b.icon))
}

fn watch_version(p: &Profile, live: bool, badge: Option<&Badge>) -> String {
    fingerprint(&["watch", WATCH_RENDER, &p.name, &format!("{:?}", p.avatar), &format!("{:?}", p.offline), if live { "live" } else { "off" }, &badge_version(badge)])
}

pub(crate) fn watch_head(origin: &str, p: &Profile, presence: Presence, live_thumb: bool, badge: Option<&Badge>) -> Head {
    let live = presence == Presence::Streaming;
    let og_title = if live { format!("{} · live", p.name) } else { p.name.clone() };
    let thumb = live && live_thumb;
    let image = if thumb {
        format!("{origin}/thumb/{}.jpg", p.name)
    } else {
        format!("{origin}/api/og/watch/{}.png?v={}", p.name, watch_version(p, live, badge))
    };
    Head {
        title: format!("{og_title} · {SITE}"),
        og_title,
        description: clip(&watch_lead(p, presence), ABOUT_MAX),
        url: format!("{origin}/watch/{}", p.name),
        image,
        sized: !thumb,
        theme: None,
    }
}

pub(crate) fn about_head(origin: &str, p: &Profile, badge: Option<&Badge>) -> Head {
    let og_title = format!("{} · about", p.name);
    Head {
        title: format!("{og_title} · {SITE}"),
        description: invite(&p.bio, ABOUT_CTA),
        url: format!("{origin}/about-me/{}", p.name),
        image: format!("{origin}/api/og/watch/{}.png?v={}", p.name, watch_version(p, false, badge)),
        og_title,
        sized: true,
        theme: None,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Route {
    Group(String),
    About(String),
    Site,
}

pub(crate) fn route_of(path: &str) -> Route {
    let path = path.trim_matches('/');
    let mut parts = path.split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("groups"), Some(slug), None) => {
            let slug = slug.to_lowercase();
            if valid_name(&slug) {
                Route::Group(slug)
            } else {
                Route::Site
            }
        }
        (Some("about-me"), Some(name), None) => {
            let name = name.to_lowercase();
            if valid_name(&name) {
                Route::About(name)
            } else {
                Route::Site
            }
        }
        _ => Route::Site,
    }
}

async fn about_card(s: &AppState, origin: &str, name: &str) -> Response {
    if !matches!(crate::test_streamers::hidden(&s.db, s.hide_test, name).await, Ok(false)) {
        return head_out(&site_head(origin), HEAD_CACHE);
    }
    match profile::load_profile(&s.db, name).await {
        Ok(p) if p.verified => {
            let badge = crate::groups::badge_of(&s.db, name).await.ok().flatten();
            head_out(&about_head(origin, &p, badge.as_ref()), HEAD_CACHE)
        }
        Ok(_) => head_out(&site_head(origin), HEAD_CACHE),
        Err(e) => {
            log::warn!("postgres: about card for {name}: {e}");
            head_out(&site_head(origin), NO_STORE)
        }
    }
}

async fn load_group(db: &PgPool, name: &str) -> Result<Option<GroupCard>, sqlx::Error> {
    #[allow(clippy::type_complexity)]
    let row: Option<(String, String, Option<String>, Option<i32>, String, Option<String>, String, i64, Option<i64>, Option<i64>, bool, bool)> = sqlx::query_as(
        "SELECT g.name, COALESCE(g.slug, g.name), g.title, g.tag, g.color, g.text_color, g.about,
                (SELECT count(*) FROM memberships m WHERE m.group_name = g.name),
                (EXTRACT(EPOCH FROM g.icon_at))::bigint,
                (EXTRACT(EPOCH FROM g.banner_at))::bigint,
                g.public, g.adult_content
         FROM groups g WHERE g.name = $1 OR g.name = (SELECT a.group_name FROM group_slugs a WHERE a.slug = $1)
         ORDER BY g.name = $1 DESC LIMIT 1",
    )
    .bind(name)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|(name, slug, title, tag, color, text_color, about, members, icon, banner, public, adult)| GroupCard { name, slug, title, tag, color, text_color, about, members, icon, banner, public, adult }))
}

fn head_out(head: &Head, cache: &'static str) -> Response {
    let mut res = (StatusCode::OK, [(header::CACHE_CONTROL, cache)], Html(head.html())).into_response();
    res.headers_mut().remove(header::SET_COOKIE);
    res
}

pub(crate) fn group_slug_in(path: &str) -> Option<(String, String)> {
    let path = path.trim_start_matches('/');
    let rest = path.strip_prefix("groups/")?;
    let (slug, tail) = rest.split_once('/').map_or((rest, ""), |(a, b)| (a, b));
    let slug = slug.to_lowercase();
    (valid_name(&slug) && slug != crate::groups::BOT_GROUP).then(|| (slug, tail.to_owned()))
}

pub(crate) fn moved_url(origin: &str, slug: &str, tail: &str, query: Option<&str>) -> String {
    let tail = tail.trim_end_matches('/');
    let mut url = if tail.is_empty() { format!("{origin}/groups/{slug}") } else { format!("{origin}/groups/{slug}/{tail}") };
    if let Some(q) = query.filter(|q| !q.is_empty()) {
        url.push('?');
        url.push_str(q);
    }
    url
}

async fn moved(s: &AppState, origin: &str, path: &str, query: Option<&str>) -> Option<Response> {
    let (slug, tail) = group_slug_in(path)?;
    let key = crate::groups::key_of(&s.db, &slug).await.ok()??;
    let canonical = crate::groups::slug_of(&s.db, &key).await.ok()??;
    if canonical == slug {
        return None;
    }
    let to = moved_url(origin, &canonical, &tail, query);
    let mut res = (StatusCode::MOVED_PERMANENTLY, [(header::LOCATION, to.as_str()), (header::CACHE_CONTROL, HEAD_CACHE)]).into_response();
    res.headers_mut().remove(header::SET_COOKIE);
    Some(res)
}

async fn head_for(s: &AppState, headers: &HeaderMap, path: &str, query: Option<&str>) -> Response {
    let origin = profile::origin(profile::public_url(), headers);
    if let Some(res) = moved(s, &origin, path, query).await {
        return res;
    }
    match route_of(path) {
        Route::Group(name) => match load_group(&s.db, &name).await {
            Ok(card) => head_out(&group_head(&origin, card.as_ref()), HEAD_CACHE),
            Err(e) => {
                log::warn!("postgres: share card for {name}: {e}");
                head_out(&site_head(&origin), NO_STORE)
            }
        },
        Route::About(name) => about_card(s, &origin, &name).await,
        Route::Site => head_out(&site_head(&origin), HEAD_CACHE),
    }
}

async fn head_root(State(s): State<AppState>, headers: HeaderMap) -> Response {
    head_for(&s, &headers, "", None).await
}

async fn head_at(State(s): State<AppState>, headers: HeaderMap, Path(rest): Path<String>, RawQuery(query): RawQuery) -> Response {
    head_for(&s, &headers, &rest, query.as_deref()).await
}

pub(crate) struct Art {
    pub(crate) background: Option<Vec<u8>>,
    pub(crate) fill: [u8; 3],
    pub(crate) icon: Option<Vec<u8>>,
    pub(crate) face: String,
    pub(crate) name: String,
    pub(crate) tag: Option<String>,
    pub(crate) live: bool,
    pub(crate) line: Option<String>,
    pub(crate) logo: bool,
    pub(crate) mark: Mark,
}

pub(crate) enum Mark {
    Words(&'static str),
    Badge(BadgeArt),
    Blank,
}

pub(crate) struct BadgeArt {
    pub(crate) name: String,
    pub(crate) label: String,
    pub(crate) color: [u8; 3],
    pub(crate) ink: Option<[u8; 3]>,
    pub(crate) icon: Option<Vec<u8>>,
}

impl BadgeArt {
    pub(crate) fn of(badge: &Badge, icon: Option<Vec<u8>>) -> Self {
        BadgeArt { name: badge.name.clone(), label: flat(&badge.badge), color: accent_of(&badge.color), ink: badge.text_color.as_deref().and_then(hex_color).map(|c| rgb_of(&c)), icon }
    }

    fn width(&self) -> f32 {
        BADGE_SIDE + self.label_width() + BADGE_PAD * 2.0
    }

    fn label_width(&self) -> f32 {
        let label = self.label.to_uppercase();
        width_in(semibold(), &label, BADGE_TEXT) + BADGE_TEXT * 0.05 * label.chars().count() as f32
    }

    fn svg(&self, right: f32, bottom: f32) -> String {
        let width = self.width();
        let (x, y) = (right - width, bottom - BADGE_SIDE);
        let fill = css(self.color);
        let mark = match self.icon.as_deref().and_then(decode).and_then(|img| data_uri(&img.resize_to_fill(BADGE_SIDE as u32, BADGE_SIDE as u32, FilterType::Lanczos3), ImageFormat::Png)) {
            Some(uri) => format!("<image x=\"{x}\" y=\"{y}\" width=\"{BADGE_SIDE}\" height=\"{BADGE_SIDE}\" preserveAspectRatio=\"xMidYMid slice\" xlink:href=\"{uri}\"/>"),
            None => format!(
                "<rect x=\"{x}\" y=\"{y}\" width=\"{BADGE_SIDE}\" height=\"{BADGE_SIDE}\" fill=\"{fill}\"/>\
                 <text x=\"{mx}\" y=\"{my}\" text-anchor=\"middle\" font-family=\"Geist\" font-weight=\"600\" font-size=\"{BADGE_MARK_TEXT}\" fill=\"{letter}\">{initial}</text>",
                mx = x + BADGE_SIDE / 2.0,
                my = baseline(semibold(), y + BADGE_SIDE / 2.0, BADGE_MARK_TEXT),
                letter = css(self.ink.unwrap_or([0xff; 3])),
                initial = attr(&self.name.chars().take(1).collect::<String>().to_uppercase()),
            ),
        };
        format!(
            "<defs><clipPath id=\"badge\"><rect x=\"{x}\" y=\"{y}\" width=\"{width}\" height=\"{BADGE_SIDE}\" rx=\"{BADGE_RADIUS}\"/></clipPath></defs>\
             <g clip-path=\"url(#badge)\">\
             <rect x=\"{px}\" y=\"{y}\" width=\"{pw}\" height=\"{BADGE_SIDE}\" fill=\"{fill}\"/>\
             {mark}\
             <text x=\"{tx}\" y=\"{ty}\" font-family=\"Geist\" font-weight=\"600\" font-size=\"{BADGE_TEXT}\" letter-spacing=\"{spacing}\" fill=\"{ink}\">{label}</text>\
             </g>",
            px = x + BADGE_SIDE,
            pw = width - BADGE_SIDE,
            tx = x + BADGE_SIDE + BADGE_PAD,
            ty = baseline(semibold(), y + BADGE_SIDE / 2.0, BADGE_TEXT),
            spacing = BADGE_TEXT * 0.05,
            ink = css(self.ink.unwrap_or_else(|| ink_on(self.color))),
            label = attr(&self.label.to_uppercase()),
        )
    }
}

fn logo_uri() -> &'static str {
    static URI: OnceLock<String> = OnceLock::new();
    URI.get_or_init(|| format!("data:image/png;base64,{}", STANDARD.encode(LOGO)))
}

fn font() -> &'static ttf_parser::Face<'static> {
    static FONT: OnceLock<ttf_parser::Face<'static>> = OnceLock::new();
    FONT.get_or_init(|| ttf_parser::Face::parse(GEIST_BOLD, 0).expect("geist bold parses"))
}

pub(crate) fn text_width(text: &str, size: f32) -> f32 {
    width_in(font(), text, size)
}

fn width_in(f: &ttf_parser::Face<'static>, text: &str, size: f32) -> f32 {
    let upem = f32::from(f.units_per_em());
    let units: f32 = text.chars().map(|c| f.glyph_index(c).and_then(|g| f.glyph_hor_advance(g)).map(f32::from).unwrap_or(upem * 0.55)).sum();
    units * size / upem
}

pub(crate) fn fit(text: &str, max_width: f32, big: f32, small: f32) -> (String, f32) {
    let mut size = big;
    while size > small && text_width(text, size) > max_width {
        size -= 4.0;
    }
    let size = size.max(small);
    if text_width(text, size) <= max_width {
        return (text.to_owned(), size);
    }
    let mut chars: Vec<char> = text.chars().collect();
    while !chars.is_empty() {
        chars.pop();
        let cut = format!("{}…", chars.iter().collect::<String>().trim_end());
        if text_width(&cut, size) <= max_width {
            return (cut, size);
        }
    }
    ("…".to_owned(), size)
}

fn decode(bytes: &[u8]) -> Option<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(SOURCE_SIDE);
    limits.max_image_height = Some(SOURCE_SIDE);
    limits.max_alloc = Some(SOURCE_ALLOC);
    reader.limits(limits);
    reader.decode().ok()
}

fn data_uri(img: &DynamicImage, format: ImageFormat) -> Option<String> {
    let mut out = Cursor::new(Vec::new());
    match format {
        ImageFormat::Jpeg => DynamicImage::ImageRgb8(img.to_rgb8()).write_to(&mut out, ImageFormat::Jpeg).ok()?,
        _ => img.write_to(&mut out, ImageFormat::Png).ok()?,
    }
    let mime = if format == ImageFormat::Jpeg { "image/jpeg" } else { "image/png" };
    Some(format!("data:{mime};base64,{}", STANDARD.encode(out.into_inner())))
}

fn pill(x: f32, words: &str, fill: &str, fill_opacity: f32) -> (String, f32) {
    let size = 28.0;
    let width = text_width(words, size) + 36.0;
    let svg = format!(
        "<rect x=\"{x}\" y=\"502\" width=\"{width}\" height=\"48\" rx=\"24\" fill=\"{fill}\" fill-opacity=\"{fill_opacity}\"/>\
         <text x=\"{}\" y=\"536\" font-family=\"Geist\" font-weight=\"700\" font-size=\"{size}\" fill=\"#ffffff\">{}</text>",
        x + 18.0,
        attr(words)
    );
    (svg, width)
}

pub(crate) struct GroupArt {
    pub(crate) background: Option<Vec<u8>>,
    pub(crate) accent: [u8; 3],
    pub(crate) ink: Option<[u8; 3]>,
    pub(crate) icon: Option<Vec<u8>>,
    pub(crate) slug: String,
    pub(crate) name: String,
    pub(crate) members: String,
    pub(crate) about: String,
}

fn medium() -> &'static ttf_parser::Face<'static> {
    static MEDIUM: OnceLock<ttf_parser::Face<'static>> = OnceLock::new();
    MEDIUM.get_or_init(|| ttf_parser::Face::parse(GEIST_MEDIUM, 0).expect("geist medium parses"))
}

fn semibold() -> &'static ttf_parser::Face<'static> {
    static SEMIBOLD: OnceLock<ttf_parser::Face<'static>> = OnceLock::new();
    SEMIBOLD.get_or_init(|| ttf_parser::Face::parse(GEIST_SEMIBOLD, 0).expect("geist semibold parses"))
}

fn baseline(f: &ttf_parser::Face<'static>, middle: f32, size: f32) -> f32 {
    let upem = f32::from(f.units_per_em());
    let (ascent, descent) = (f32::from(f.ascender()) / upem, -f32::from(f.descender()) / upem);
    middle + size * (ascent - descent) / 2.0
}

pub(crate) fn ellipsize(f: &ttf_parser::Face<'static>, text: &str, size: f32, max_width: f32) -> String {
    if width_in(f, text, size) <= max_width {
        return text.to_owned();
    }
    let mut chars: Vec<char> = text.chars().collect();
    while !chars.is_empty() {
        chars.pop();
        let cut = format!("{}…", chars.iter().collect::<String>().trim_end());
        if width_in(f, &cut, size) <= max_width {
            return cut;
        }
    }
    String::new()
}

pub(crate) fn group_svg(art: &GroupArt) -> String {
    let w = WIDTH as f32;
    let h = HEIGHT as f32;
    let right = w - CARD_INSET;
    let accent = css(art.accent);
    let ink = css(art.ink.unwrap_or_else(|| ink_on(art.accent)));
    let banner = art
        .background
        .as_deref()
        .and_then(decode)
        .map(|img| img.resize_to_fill(WIDTH, CARD_BANNER as u32, FilterType::Triangle))
        .and_then(|img| data_uri(&img, ImageFormat::Jpeg))
        .map(|uri| format!("<image x=\"0\" y=\"0\" width=\"{w}\" height=\"{CARD_BANNER}\" preserveAspectRatio=\"xMidYMid slice\" xlink:href=\"{uri}\"/>"))
        .unwrap_or_default();
    let inner = CARD_ICON - CARD_ICON_BORDER * 2.0;
    let (icon_uri, pixelated) = match art.icon.as_deref().and_then(decode) {
        Some(img) => (data_uri(&img.resize_to_fill(inner as u32, inner as u32, FilterType::Lanczos3), ImageFormat::Png), false),
        None => (data_uri(&DynamicImage::ImageRgba8(face(&art.slug)), ImageFormat::Png), true),
    };
    let (ix, iy) = (CARD_INSET + CARD_ICON_BORDER, CARD_ICON_TOP + CARD_ICON_BORDER);
    let inner_radius = (CARD_ICON_RADIUS - CARD_ICON_BORDER).max(0.0);
    let rendering = if pixelated { " image-rendering=\"optimizeSpeed\"" } else { "" };
    let icon = icon_uri
        .map(|uri| format!("<image x=\"{ix}\" y=\"{iy}\" width=\"{inner}\" height=\"{inner}\" preserveAspectRatio=\"xMidYMid slice\" clip-path=\"url(#icon)\"{rendering} xlink:href=\"{uri}\"/>"))
        .unwrap_or_default();
    let middle = CARD_ROW_TOP + CARD_ROW_HEIGHT / 2.0;
    let members_width = width_in(semibold(), &art.members, CARD_MEMBERS_SIZE);
    let members_x = right - members_width;
    let person_x = members_x - CARD_PERSON_GAP - CARD_PERSON;
    let person_scale = CARD_PERSON / 24.0;
    let name_room = person_x - CARD_ROW_GAP - CARD_TEXT_X;
    let name = ellipsize(font(), &art.name, CARD_NAME_SIZE, name_room);
    let about = ellipsize(medium(), &flat(&art.about), CARD_ABOUT_SIZE, right - CARD_INSET);
    let about_middle = CARD_ABOUT_TOP + CARD_ABOUT_SIZE * CARD_ABOUT_LINE / 2.0;
    let about_text = if about.is_empty() {
        String::new()
    } else {
        format!(
            "<text x=\"{CARD_INSET}\" y=\"{y}\" font-family=\"Geist\" font-weight=\"500\" font-size=\"{CARD_ABOUT_SIZE}\" fill=\"{ink}\" fill-opacity=\"{CARD_META_OPACITY}\">{text}</text>",
            y = baseline(medium(), about_middle, CARD_ABOUT_SIZE),
            text = attr(&about),
        )
    };
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"{w}\" height=\"{h}\" viewBox=\"0 0 {w} {h}\">\
         <defs><clipPath id=\"icon\"><rect x=\"{ix}\" y=\"{iy}\" width=\"{inner}\" height=\"{inner}\" rx=\"{inner_radius}\"/></clipPath></defs>\
         <rect width=\"{w}\" height=\"{h}\" fill=\"{accent}\"/>\
         {banner}\
         <rect y=\"{seam_y}\" width=\"{w}\" height=\"{CARD_SEAM}\" fill=\"#000000\" fill-opacity=\"0.18\"/>\
         <rect x=\"{CARD_INSET}\" y=\"{CARD_ICON_TOP}\" width=\"{CARD_ICON}\" height=\"{CARD_ICON}\" rx=\"{CARD_ICON_RADIUS}\" fill=\"{accent}\"/>\
         {icon}\
         <text x=\"{CARD_TEXT_X}\" y=\"{name_y}\" font-family=\"Geist\" font-weight=\"700\" font-size=\"{CARD_NAME_SIZE}\" fill=\"{ink}\">{name}</text>\
         <path transform=\"translate({person_x} {person_y}) scale({person_scale})\" d=\"{PERSON_PATH}\" fill=\"{ink}\" fill-opacity=\"{CARD_META_OPACITY}\"/>\
         <text x=\"{members_x}\" y=\"{members_y}\" font-family=\"Geist\" font-weight=\"600\" font-size=\"{CARD_MEMBERS_SIZE}\" fill=\"{ink}\" fill-opacity=\"{CARD_META_OPACITY}\">{members}</text>\
         {about_text}\
         </svg>",
        seam_y = CARD_BANNER - CARD_SEAM,
        name = attr(&name),
        name_y = baseline(font(), middle, CARD_NAME_SIZE),
        person_y = middle - CARD_PERSON / 2.0,
        members_y = baseline(semibold(), middle, CARD_MEMBERS_SIZE),
        members = attr(&art.members),
    )
}

pub(crate) fn svg_of(art: &Art) -> String {
    let w = WIDTH as f32;
    let h = HEIGHT as f32;
    let background = art
        .background
        .as_deref()
        .and_then(decode)
        .map(|img| img.resize_to_fill(WIDTH, HEIGHT, FilterType::Triangle))
        .and_then(|img| data_uri(&img, ImageFormat::Jpeg))
        .map(|uri| format!("<image x=\"0\" y=\"0\" width=\"{w}\" height=\"{h}\" preserveAspectRatio=\"xMidYMid slice\" xlink:href=\"{uri}\"/>"))
        .unwrap_or_default();
    let (icon_uri, pixelated) = match art.icon.as_deref().and_then(decode) {
        Some(img) => (data_uri(&img.resize_to_fill(ICON, ICON, FilterType::Lanczos3), ImageFormat::Png), false),
        None => (data_uri(&DynamicImage::ImageRgba8(face(&art.face)), ImageFormat::Png), true),
    };
    let (ix, iy) = (PAD, h - PAD - ICON as f32);
    let r = ICON as f32 / 2.0;
    let (cx, cy) = (ix + r, iy + r);
    let rendering = if pixelated { " image-rendering=\"optimizeSpeed\"" } else { "" };
    let icon = icon_uri
        .map(|uri| format!("<image x=\"{ix}\" y=\"{iy}\" width=\"{ICON}\" height=\"{ICON}\" clip-path=\"url(#round)\"{rendering} xlink:href=\"{uri}\"/>"))
        .unwrap_or_default();
    let tx = ix + ICON as f32 + 36.0;
    let reserve = if let Mark::Badge(b) = &art.mark { b.width() + BADGE_GAP } else { 0.0 };
    let (name, size) = fit(&art.name, w - PAD - tx - reserve, 88.0, 48.0);
    let mut row = String::new();
    let mut x = tx;
    if let Some(tag) = &art.tag {
        let (svg, width) = pill(x, tag, "#ffffff", 0.2);
        row.push_str(&svg);
        x += width + 14.0;
    }
    if art.live {
        let (svg, width) = pill(x, "live", LIVE_RED, 1.0);
        row.push_str(&svg);
        x += width + 14.0;
    }
    if let Some(line) = &art.line {
        row.push_str(&format!("<text x=\"{}\" y=\"536\" font-family=\"Geist\" font-weight=\"700\" font-size=\"28\" fill=\"#ffffff\" fill-opacity=\"0.78\">{}</text>", x + 4.0, attr(line)));
    }
    let name_y = if row.is_empty() { cy + size * 0.36 } else { 472.0 };
    let right = w - PAD;
    let corner = if art.logo {
        format!("<image x=\"{}\" y=\"{LOGO_TOP}\" width=\"{LOGO_SIDE}\" height=\"{LOGO_SIDE}\" xlink:href=\"{}\"/>", right - LOGO_SIDE, logo_uri())
    } else {
        format!("<text x=\"{right}\" y=\"92\" text-anchor=\"end\" font-family=\"Geist\" font-weight=\"700\" font-size=\"30\" fill=\"#ffffff\" fill-opacity=\"0.92\">{DOMAIN}</text>")
    };
    let mark = match &art.mark {
        Mark::Words(words) => format!("<text x=\"{right}\" y=\"{}\" text-anchor=\"end\" font-family=\"Geist\" font-weight=\"700\" font-size=\"24\" fill=\"#ffffff\" fill-opacity=\"0.68\">{}</text>", h - PAD, attr(words)),
        Mark::Badge(b) => b.svg(right, h - PAD),
        Mark::Blank => String::new(),
    };
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"{w}\" height=\"{h}\" viewBox=\"0 0 {w} {h}\">\
         <defs>\
         <linearGradient id=\"fade\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#000000\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#000000\" stop-opacity=\"0.86\"/></linearGradient>\
         <linearGradient id=\"top\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#000000\" stop-opacity=\"0.4\"/><stop offset=\"1\" stop-color=\"#000000\" stop-opacity=\"0\"/></linearGradient>\
         <clipPath id=\"round\"><circle cx=\"{cx}\" cy=\"{cy}\" r=\"{r}\"/></clipPath>\
         </defs>\
         <rect width=\"{w}\" height=\"{h}\" fill=\"{fill}\"/>\
         {background}\
         <rect y=\"0\" width=\"{w}\" height=\"170\" fill=\"url(#top)\"/>\
         <rect y=\"220\" width=\"{w}\" height=\"410\" fill=\"url(#fade)\"/>\
         {icon}\
         <circle cx=\"{cx}\" cy=\"{cy}\" r=\"{rr}\" fill=\"none\" stroke=\"#ffffff\" stroke-opacity=\"0.9\" stroke-width=\"4\"/>\
         <text x=\"{tx}\" y=\"{name_y}\" font-family=\"Geist\" font-weight=\"700\" font-size=\"{size}\" fill=\"#ffffff\">{name}</text>\
         {row}\
         {corner}\
         {mark}\
         </svg>",
        fill = css(art.fill),
        rr = r - 2.0,
        name = attr(&name),
    )
}

fn options() -> &'static usvg::Options<'static> {
    static OPTIONS: OnceLock<usvg::Options<'static>> = OnceLock::new();
    OPTIONS.get_or_init(|| {
        let mut opt = usvg::Options { font_family: "Geist".to_owned(), ..usvg::Options::default() };
        opt.fontdb_mut().load_font_data(GEIST_BOLD.to_vec());
        opt.fontdb_mut().load_font_data(GEIST_SEMIBOLD.to_vec());
        opt.fontdb_mut().load_font_data(GEIST_MEDIUM.to_vec());
        opt
    })
}

pub(crate) fn render(art: &Art) -> Result<Vec<u8>, String> {
    rasterize(&svg_of(art))
}

pub(crate) fn render_group(art: &GroupArt) -> Result<Vec<u8>, String> {
    rasterize(&group_svg(art))
}

fn rasterize(svg: &str) -> Result<Vec<u8>, String> {
    let tree = usvg::Tree::from_str(svg, options()).map_err(|e| e.to_string())?;
    let mut pixmap = tiny_skia::Pixmap::new(WIDTH, HEIGHT).ok_or("no pixmap")?;
    resvg::render(&tree, tiny_skia::Transform::default(), &mut pixmap.as_mut());
    let rgba = RgbaImage::from_raw(WIDTH, HEIGHT, pixmap.take_demultiplied()).ok_or("bad pixmap")?;
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(rgba).to_rgb8()).write_to(&mut out, ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

struct Kept {
    at: Instant,
    png: Arc<Vec<u8>>,
}

fn kept() -> &'static Mutex<HashMap<String, Kept>> {
    static KEPT: OnceLock<Mutex<HashMap<String, Kept>>> = OnceLock::new();
    KEPT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn recall(key: &str) -> Option<Arc<Vec<u8>>> {
    let kept = kept().lock().ok()?;
    kept.get(key).filter(|k| k.at.elapsed() < KEEP_FOR).map(|k| k.png.clone())
}

fn keep(key: String, png: Arc<Vec<u8>>) {
    let Ok(mut kept) = kept().lock() else { return };
    kept.retain(|_, k| k.at.elapsed() < KEEP_FOR);
    while kept.len() >= KEPT_CARDS {
        let Some(oldest) = kept.iter().min_by_key(|(_, k)| k.at).map(|(key, _)| key.clone()) else { break };
        kept.remove(&oldest);
    }
    kept.insert(key, Kept { at: Instant::now(), png });
}

fn png_out(png: &[u8]) -> Response {
    (StatusCode::OK, [(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, IMAGE_CACHE)], png.to_vec()).into_response()
}

fn busy() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, [(header::CACHE_CONTROL, NO_STORE), (header::RETRY_AFTER, "5")], "busy").into_response()
}

async fn draw<F>(key: String, make: F) -> Response
where
    F: FnOnce() -> Result<Vec<u8>, String> + Send + 'static,
{
    if let Some(png) = recall(&key) {
        return png_out(&png);
    }
    let Ok(Ok(_turn)) = tokio::time::timeout(RENDER_WAIT, RENDERING.acquire()).await else {
        return busy();
    };
    if let Some(png) = recall(&key) {
        return png_out(&png);
    }
    match tokio::task::spawn_blocking(make).await {
        Ok(Ok(png)) => {
            let png = Arc::new(png);
            keep(key, png.clone());
            png_out(&png)
        }
        Ok(Err(e)) => {
            log::error!("share card {key}: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, [(header::CACHE_CONTROL, NO_STORE)], "could not draw the card").into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, [(header::CACHE_CONTROL, NO_STORE)], "could not draw the card").into_response(),
    }
}

pub(crate) fn site_art() -> Art {
    Art { background: None, fill: SITE_FILL, icon: None, face: SITE.to_owned(), name: SITE.to_owned(), tag: None, live: false, line: None, logo: false, mark: Mark::Words(SITE_MARK) }
}

async fn site_image() -> Response {
    draw(format!("site:{}", fingerprint(&[])), || render(&site_art())).await
}

fn png_name(file: &str) -> Option<String> {
    let name = file.strip_suffix(".png")?.to_lowercase();
    valid_name(&name).then_some(name)
}

async fn group_image(State(s): State<AppState>, Path(file): Path<String>) -> Response {
    let Some(name) = png_name(&file) else { return site_image().await };
    let card = match load_group(&s.db, &name).await {
        Ok(Some(card)) if card.shown() => card,
        Ok(_) => return site_image().await,
        Err(e) => {
            log::warn!("postgres: share card for {name}: {e}");
            return busy();
        }
    };
    let name = card.name.clone();
    let key = format!("group:{name}:{}", card.version());
    if let Some(png) = recall(&key) {
        return png_out(&png);
    }
    let icon = if card.icon.is_some() { crate::group_mod::picture_bytes(&s, &name, false).await } else { None };
    let background = if card.banner.is_some() { crate::group_mod::picture_bytes(&s, &name, true).await } else { None };
    let art = GroupArt { background, accent: accent_of(&card.color), ink: card.ink(), icon, name: card.title(), members: card.members_words(), about: card.about.clone(), slug: card.slug.clone() };
    draw(key, move || render_group(&art)).await
}

async fn watch_image(State(s): State<AppState>, Path(file): Path<String>) -> Response {
    let Some(name) = png_name(&file) else { return site_image().await };
    if !matches!(crate::test_streamers::hidden(&s.db, s.hide_test, &name).await, Ok(false)) {
        return site_image().await;
    }
    let (p, live) = match (profile::load_profile(&s.db, &name).await, is_live(&s, &name).await) {
        (Ok(p), live) => (p, live.unwrap_or(false)),
        (Err(e), _) => {
            log::warn!("postgres: share card for {name}: {e}");
            return busy();
        }
    };
    if !p.verified && !live {
        return site_image().await;
    }
    let badge = crate::groups::badge_of(&s.db, &name).await.ok().flatten();
    let key = format!("watch:{name}:{}", watch_version(&p, live, badge.as_ref()));
    if let Some(png) = recall(&key) {
        return png_out(&png);
    }
    let icon = if p.avatar.is_some() { profile::avatar_bytes(&s, &name).await } else { None };
    let background = if p.offline.is_some() { profile::offline_bytes(&s, &name).await } else { None };
    let mark = match &badge {
        Some(b) => {
            let picture = if b.icon.is_some() { crate::group_mod::picture_bytes(&s, &b.name, false).await } else { None };
            Mark::Badge(BadgeArt::of(b, picture))
        }
        None => Mark::Blank,
    };
    let art = Art { background, fill: name_color(&name), icon, face: name.clone(), name: name.clone(), tag: None, live, line: None, logo: true, mark };
    draw(key, move || render(&art)).await
}

async fn site_png() -> Response {
    site_image().await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/og/head/", get(head_root))
        .route("/api/og/head/{*rest}", get(head_at))
        .route("/api/og/site.png", get(site_png))
        .route("/api/og/groups/{file}", get(group_image))
        .route("/api/og/watch/{file}", get(watch_image))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(public: bool) -> GroupCard {
        GroupCard {
            name: "t4t-7236".into(),
            slug: "t4t-7236".into(),
            title: Some("t4t".into()),
            tag: Some(7236),
            color: "#E91E63".into(),
            text_color: None,
            about: String::new(),
            members: 12,
            icon: None,
            banner: None,
            public,
            adult: false,
        }
    }

    #[test]
    fn a_public_group_gets_its_own_card() {
        let head = group_head("https://nodentity.xyz", Some(&group(true)));
        let html = head.html();
        assert!(html.contains("<title>join t4t · nodentity</title>"));
        assert!(html.contains(r#"<meta property="og:title" content="join t4t">"#));
        assert!(html.contains(r#"<meta name="twitter:title" content="join t4t">"#));
        assert!(html.contains(r#"<meta property="og:description" content="12 members">"#));
        assert!(html.contains(r#"<meta name="twitter:description" content="12 members">"#));
        assert!(!html.contains("no account needed"));
        assert!(html.contains(r#"<meta property="og:url" content="https://nodentity.xyz/groups/t4t-7236">"#));
        assert!(html.contains(r#"<link rel="canonical" href="https://nodentity.xyz/groups/t4t-7236">"#));
        assert!(html.contains(r#"<meta property="og:site_name" content="nodentity">"#));
        assert!(html.contains(r#"<meta property="og:type" content="website">"#));
        assert!(html.contains(r#"<meta name="twitter:card" content="summary_large_image">"#));
        assert!(html.contains(r##"<meta name="theme-color" content="#e91e63">"##));
        assert!(html.contains(r#"<meta property="og:image" content="https://nodentity.xyz/api/og/groups/t4t-7236.png?v="#));
        assert!(html.contains(r#"<meta property="og:image:width" content="1200">"#));
        assert_eq!(html.matches("<title>").count(), 1);
    }

    #[test]
    fn the_about_leads_and_the_whole_line_stays_short() {
        let mut g = group(true);
        g.about = "a  place\nfor ".repeat(80);
        let head = group_head("https://x", Some(&g));
        assert!(head.description.chars().count() <= ABOUT_MAX);
        assert!(head.description.starts_with("a place for a place"));
        assert!(head.description.ends_with('…'));
        g.about = "short about".into();
        assert_eq!(group_head("https://x", Some(&g)).description, "short about");
        g.about = " ".into();
        assert_eq!(group_head("https://x", Some(&g)).description, "12 members");
        g.members = 1;
        assert_eq!(group_head("https://x", Some(&g)).description, "1 member");
        g.members = 0;
        assert_eq!(group_head("https://x", Some(&g)).description, "0 members");
    }

    #[test]
    fn a_private_group_leaks_nothing() {
        let mut g = group(false);
        g.about = "secret plans".into();
        g.title = Some("hush".into());
        let head = group_head("https://nodentity.xyz", Some(&g));
        assert_eq!(head, site_head("https://nodentity.xyz"));
        let html = head.html();
        for leak in ["hush", "secret", "t4t", "7236", "e91e63", "members"] {
            assert!(!html.contains(leak), "{leak} leaked");
        }
        let mut adult = group(true);
        adult.adult = true;
        assert_eq!(group_head("https://nodentity.xyz", Some(&adult)), site_head("https://nodentity.xyz"));
        assert_eq!(group_head("https://nodentity.xyz", None), site_head("https://nodentity.xyz"));
        let mut bot = group(true);
        bot.name = "bot".into();
        assert_eq!(group_head("https://nodentity.xyz", Some(&bot)), site_head("https://nodentity.xyz"));
    }

    #[test]
    fn the_site_card_invites() {
        let head = site_head("https://nodentity.xyz");
        assert_eq!(head.description, "A less-than-anonymous modern day Mongolian basket weaving forum.");
        assert!(head.html().contains(r#"<meta name="description" content="A less-than-anonymous modern day Mongolian basket weaving forum.">"#));
        let html = head.html();
        assert!(html.contains("<title>nodentity</title>"));
        assert!(html.contains(r#"<meta property="og:url" content="https://nodentity.xyz/">"#));
        assert!(html.contains(r#"<meta property="og:image" content="https://nodentity.xyz/api/og/site.png?v="#));
        assert!(!html.contains("theme-color"));
    }

    #[test]
    fn injected_words_are_escaped() {
        let mut g = group(true);
        g.title = Some(r#""><script>alert(1)</script>"#.into());
        g.about = "[[og httpInclude \"/etc/passwd\"]] {{x}} & 'q' <b>".into();
        g.color = "red\" onload=\"x".into();
        let html = group_head("https://x", Some(&g)).html();
        assert!(!html.contains("<script>"));
        assert!(!html.contains("[["));
        assert!(!html.contains("]]"));
        assert!(!html.contains("{{"));
        assert!(!html.contains("onload"));
        assert!(html.contains("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("&#91;&#91;og httpInclude &quot;/etc/passwd&quot;&#93;&#93; &#123;&#123;x&#125;&#125; &amp; &#39;q&#39; &lt;b&gt;"));
        for line in html.lines() {
            assert!(line.starts_with('<') && line.ends_with('>'), "{line}");
            assert_eq!(line.matches('"').count() % 2, 0, "{line}");
        }
        assert_eq!(attr("a\u{7}b"), "a b");
    }

    #[test]
    fn a_renamed_group_card_points_at_its_new_slug() {
        let mut g = group(true);
        g.title = Some("gay".into());
        g.slug = "gay-7236".into();
        let html = group_head("https://nodentity.xyz", Some(&g)).html();
        assert!(html.contains(r#"<meta property="og:title" content="join gay">"#));
        assert!(html.contains(r#"<meta name="twitter:title" content="join gay">"#));
        assert!(html.contains(r#"<meta property="og:url" content="https://nodentity.xyz/groups/gay-7236">"#));
        assert!(html.contains(r#"<link rel="canonical" href="https://nodentity.xyz/groups/gay-7236">"#));
        assert!(html.contains("https://nodentity.xyz/api/og/groups/gay-7236.png?v="));
        assert!(!html.contains("t4t"));
        assert_ne!(g.version(), group(true).version());
    }

    #[test]
    fn a_group_path_names_its_slug_and_the_rest() {
        assert_eq!(group_slug_in("groups/t4t-7236"), Some(("t4t-7236".into(), String::new())));
        assert_eq!(group_slug_in("/groups/T4T-7236/general"), Some(("t4t-7236".into(), "general".into())));
        assert_eq!(group_slug_in("groups/bot"), None);
        assert_eq!(group_slug_in("groups/%3Cx%3E"), None);
        assert_eq!(group_slug_in("watch/bob"), None);
        assert_eq!(group_slug_in("groups"), None);
        assert_eq!(moved_url("https://nodentity.xyz", "gay-7236", "", None), "https://nodentity.xyz/groups/gay-7236");
        assert_eq!(moved_url("https://nodentity.xyz", "gay-7236", "general/", Some("manage")), "https://nodentity.xyz/groups/gay-7236/general?manage");
        assert_eq!(moved_url("https://nodentity.xyz", "gay-7236", "", Some("")), "https://nodentity.xyz/groups/gay-7236");
    }

    #[test]
    fn routes_pick_a_group_or_the_site() {
        assert_eq!(route_of("groups/t4t-7236"), Route::Group("t4t-7236".into()));
        assert_eq!(route_of("/groups/T4T-7236/"), Route::Group("t4t-7236".into()));
        assert_eq!(route_of("groups/a/b"), Route::Site);
        assert_eq!(route_of("groups/%3Cx%3E"), Route::Site);
        assert_eq!(route_of("groups/"), Route::Site);
        assert_eq!(route_of(""), Route::Site);
        assert_eq!(route_of("live"), Route::Site);
        assert_eq!(route_of("watch/bob"), Route::Site);
        assert_eq!(route_of("about-me/Bob"), Route::About("bob".into()));
        assert_eq!(route_of("/about-me/bob/"), Route::About("bob".into()));
        assert_eq!(route_of("about-me/bob/x"), Route::Site);
        assert_eq!(route_of("about-me/%3Cx%3E"), Route::Site);
        assert_eq!(route_of("about-me"), Route::Site);
    }

    fn profile(bio: &str, note: &str) -> Profile {
        Profile {
            name: "bob".into(),
            bio: bio.into(),
            avatar: Some(1),
            verified: true,
            oauth_verified: false,
            offline: None,
            offline_note: note.into(),
            joined: None,
            socials: Default::default(),
            about: String::new(),
            welcome_on: false,
            welcome: String::new(),
        }
    }

    #[test]
    fn a_watch_card_says_live_or_the_note() {
        let live = watch_head("https://x", &profile("making beats", "back at 9"), Presence::Streaming, true, None);
        assert_eq!(live.og_title, "bob · live");
        assert_eq!(live.title, "bob · live · nodentity");
        assert_eq!(live.description, "making beats");
        assert_eq!(live.image, "https://x/thumb/bob.jpg");
        assert!(!live.sized);
        let off = watch_head("https://x", &profile("making beats", "back at 9"), Presence::Offline, false, None);
        assert_eq!(off.og_title, "bob");
        assert_eq!(off.description, "back at 9");
        assert!(off.image.starts_with("https://x/api/og/watch/bob.png?v="));
        assert!(off.sized);
        let bare = watch_head("https://x", &profile("", ""), Presence::Offline, false, None);
        assert_eq!(bare.description, "not live right now");
        let no_thumb = watch_head("https://x", &profile("", ""), Presence::Streaming, false, None);
        assert_eq!(no_thumb.description, "live now");
        assert!(no_thumb.image.contains("/api/og/watch/bob.png"));
        assert_ne!(no_thumb.image, bare.image);
    }

    #[test]
    fn an_about_card_names_the_page_and_the_face() {
        let h = about_head("https://x", &profile("making beats", "back at 9"), None);
        assert_eq!(h.og_title, "bob · about");
        assert_eq!(h.title, "bob · about · nodentity");
        assert_eq!(h.description, "making beats · links and more on nodentity");
        assert_eq!(h.url, "https://x/about-me/bob");
        assert!(h.image.starts_with("https://x/api/og/watch/bob.png?v="));
        assert!(h.sized);
        assert_eq!(about_head("https://x", &profile("", ""), None).description, "links and more on nodentity");
    }

    #[test]
    fn the_face_matches_the_frontend() {
        assert_eq!(face_hash("t4t"), 2760723411);
        assert_eq!(face_hash("billy"), 1108376575);
        assert_eq!(face_hash("nodentity"), 3980344361);
        assert_eq!(FACE_MAP.len(), (FACE_SIDE * FACE_SIDE) as usize);
        assert!(FACE_MAP.bytes().all(|b| (b'0'..=b'6').contains(&b)));
        let img = face("T4T ");
        assert_eq!(img.dimensions(), (FACE_SIDE, FACE_SIDE));
        assert_eq!(img, face("t4t"));
    }

    #[test]
    fn a_long_name_shrinks_then_cuts() {
        let (short, size) = fit("t4t", 800.0, 88.0, 48.0);
        assert_eq!((short.as_str(), size), ("t4t", 88.0));
        let (cut, size) = fit(&"w".repeat(80), 800.0, 88.0, 48.0);
        assert_eq!(size, 48.0);
        assert!(cut.ends_with('…'));
        assert!(text_width(&cut, size) <= 800.0);
    }

    #[test]
    fn a_card_is_a_1200_by_630_png() {
        let mut art = site_art();
        art.tag = Some("#7236".into());
        art.line = Some("12 members".into());
        art.live = true;
        art.name = "<t4t> & \"friends\"".into();
        let png = render(&art).expect("renders");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        let img = image::load_from_memory(&png).unwrap();
        assert_eq!((img.width(), img.height()), (WIDTH, HEIGHT));
        assert!(svg_of(&art).contains("&lt;t4t&gt; &amp; &quot;friends&quot;"));
    }

    #[test]
    fn a_group_without_a_title_drops_its_tag_suffix() {
        let mut g = group(true);
        g.title = None;
        assert_eq!(group_head("https://x", Some(&g)).og_title, "join t4t");
        g.title = Some("  ".into());
        assert_eq!(group_head("https://x", Some(&g)).title, "join t4t · nodentity");
        g.tag = None;
        assert_eq!(group_head("https://x", Some(&g)).og_title, "join t4t-7236");
        g.name = "lofi-beat".into();
        g.tag = Some(7236);
        assert_eq!(group_head("https://x", Some(&g)).og_title, "join lofi-beat");
    }

    #[test]
    fn the_auto_ink_meets_aa() {
        for hex in ["#5865f2", "#e91e63", "#ffeb3b", "#00e5ff", "#000000", "#ffffff", "#777777", "#4f8bff", "#22c55e"] {
            let fill = rgb_of(hex);
            let ink = ink_on(fill);
            assert!(contrast(fill, ink) >= 4.5, "{hex}");
            let other = if ink == [0xff; 3] { [0x00; 3] } else { [0xff; 3] };
            assert!(contrast(fill, ink) >= contrast(fill, other), "{hex}");
        }
        assert_eq!(ink_on(rgb_of("#ffeb3b")), [0x00; 3]);
        assert_eq!(ink_on(rgb_of("#5865f2")), [0xff; 3]);
        assert!((contrast([0xff; 3], [0x00; 3]) - 21.0).abs() < 1e-9);
    }

    #[test]
    fn a_group_without_a_color_takes_the_site_accent() {
        assert_eq!(accent_of(""), SITE_ACCENT);
        assert_eq!(accent_of("blue"), SITE_ACCENT);
        assert_eq!(accent_of("#5865F2"), [0x58, 0x65, 0xf2]);
        let mut g = group(true);
        let colored = group_head("https://x", Some(&g)).image;
        g.color = String::new();
        assert_ne!(group_head("https://x", Some(&g)).image, colored);
        assert_eq!(group_head("https://x", Some(&g)).theme, None);
    }

    #[test]
    fn the_text_color_is_in_the_image_hash_but_not_the_head() {
        let mut g = group(true);
        let auto = group_head("https://x", Some(&g));
        g.text_color = Some("#000000".into());
        let black = group_head("https://x", Some(&g));
        assert_ne!(black.image, auto.image);
        assert_eq!((black.og_title.as_str(), black.description.as_str(), black.theme.as_deref()), (auto.og_title.as_str(), auto.description.as_str(), auto.theme.as_deref()));
        g.text_color = Some("#FFEB3B".into());
        let yellow = group_head("https://x", Some(&g)).image;
        assert_ne!(yellow, black.image);
        g.text_color = Some("#ffeb3b".into());
        assert_eq!(group_head("https://x", Some(&g)).image, yellow);
        g.text_color = Some("nope".into());
        assert_eq!(group_head("https://x", Some(&g)).image, auto.image);
        assert_eq!(g.ink(), None);
        g.about = "new words".into();
        assert_ne!(group_head("https://x", Some(&g)).image, auto.image);
        g.about = "  ".into();
        assert_eq!(group_head("https://x", Some(&g)).image, auto.image);
    }

    fn t4t_art() -> GroupArt {
        GroupArt {
            background: None,
            accent: rgb_of("#5865f2"),
            ink: None,
            icon: None,
            slug: "t4t-7236".into(),
            name: "t4t".into(),
            members: "2 members".into(),
            about: "trans for trans, be nice".into(),
        }
    }

    #[test]
    fn the_secondary_color_paints_every_word_on_the_primary_panel() {
        let auto = group_svg(&t4t_art());
        assert!(auto.contains(r##"<rect width="1200" height="630" fill="#5865f2"/>"##));
        assert!(auto.contains(r##"font-weight="700" font-size="80" fill="#ffffff">t4t</text>"##));
        assert!(auto.contains(r##"fill="#ffffff" fill-opacity="0.75">2 members</text>"##));
        assert!(auto.contains(r##"fill="#ffffff" fill-opacity="0.75">trans for trans, be nice</text>"##));
        let yellow = GroupArt { accent: rgb_of("#ffeb3b"), ..t4t_art() };
        let svg = group_svg(&yellow);
        assert!(svg.contains(r##"fill="#000000">t4t</text>"##));
        assert!(svg.contains(r##"fill="#000000" fill-opacity="0.75">2 members</text>"##));
        let inked = GroupArt { ink: Some(rgb_of("#ff6bcb")), ..yellow };
        let svg = group_svg(&inked);
        assert!(svg.contains(r##"fill="#ff6bcb">t4t</text>"##));
        assert!(svg.contains(r##"fill="#ff6bcb" fill-opacity="0.75">2 members</text>"##));
        assert!(svg.contains(r##"fill="#ff6bcb" fill-opacity="0.75">trans for trans, be nice</text>"##));
        assert!(svg.contains(r##"rx="36" fill="#ffeb3b"/>"##));
        assert!(render_group(&inked).is_ok());
    }

    #[test]
    fn the_group_card_is_banner_icon_name_members_and_about_only() {
        let art = GroupArt { name: "<t4t> & co".into(), ..t4t_art() };
        let svg = group_svg(&art);
        assert!(svg.contains("&lt;t4t&gt; &amp; co"));
        assert!(svg.contains(">2 members<"));
        assert!(svg.contains(">trans for trans, be nice<"));
        for gone in ["join now", "inb4", "nodentity.xyz", "linearGradient", "filter", "#789922", "no account needed"] {
            assert!(!svg.contains(gone), "{gone}");
        }
        let png = render_group(&art).expect("renders");
        let img = image::load_from_memory(&png).unwrap();
        assert_eq!((img.width(), img.height()), (WIDTH, HEIGHT));
        let broken = GroupArt { background: Some(b"nope".to_vec()), icon: Some(vec![0xff, 0xd8]), ..art };
        assert!(render_group(&broken).is_ok());
        let quiet = GroupArt { about: "  ".into(), ..t4t_art() };
        assert!(!group_svg(&quiet).contains("font-weight=\"500\""));
    }

    #[test]
    fn long_names_and_abouts_end_in_an_ellipsis_inside_the_card() {
        let art = GroupArt { name: "w".repeat(60), about: "a very long about line ".repeat(12), members: "1284 members".into(), ..t4t_art() };
        let svg = group_svg(&art);
        let tree = usvg::Tree::from_str(&svg, options()).unwrap();
        let mut texts = Vec::new();
        collect_text(tree.root(), &mut texts);
        let name = texts.iter().find(|t| t.0.starts_with('w')).expect("name laid out");
        assert!(name.0.ends_with('…'));
        let about = texts.iter().find(|t| t.0.starts_with("a very")).expect("about laid out");
        assert!(about.0.ends_with('…'));
        let right = WIDTH as f32 - CARD_INSET;
        let members_x = right - width_in(semibold(), "1284 members", CARD_MEMBERS_SIZE);
        assert!(CARD_TEXT_X + width_in(font(), &name.0, CARD_NAME_SIZE) <= members_x - CARD_PERSON - CARD_PERSON_GAP - CARD_ROW_GAP);
        assert!(CARD_INSET + width_in(medium(), &about.0, CARD_ABOUT_SIZE) <= right);
        assert_eq!(ellipsize(font(), "t4t", CARD_NAME_SIZE, 1000.0), "t4t");
        assert_eq!(ellipsize(font(), "t4t", CARD_NAME_SIZE, 1.0), "");
    }

    #[test]
    fn each_line_of_the_group_card_uses_its_own_geist_weight() {
        let svg = group_svg(&t4t_art());
        let tree = usvg::Tree::from_str(&svg, options()).unwrap();
        let mut texts = Vec::new();
        collect_text(tree.root(), &mut texts);
        for (words, weight) in [("t4t", 700), ("2 members", 600), ("trans for trans, be nice", 500)] {
            let query = usvg::fontdb::Query { families: &[usvg::fontdb::Family::Name("Geist")], weight: usvg::fontdb::Weight(weight), ..Default::default() };
            let id = options().fontdb.query(&query).expect("weight is loaded");
            assert_eq!(options().fontdb.face(id).unwrap().weight, usvg::fontdb::Weight(weight));
            let text = texts.iter().find(|t| t.0 == words).expect("laid out");
            assert!(!text.1.is_empty());
            assert!(text.1.iter().all(|f| *f == id), "{words} fell back from geist {weight}");
        }
    }

    #[test]
    fn the_banner_shows_as_is_above_a_flat_primary_panel() {
        let mut red = image::RgbImage::new(64, 32);
        red.pixels_mut().for_each(|p| p.0 = [0xe4, 0x03, 0x03]);
        let mut bytes = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(red).write_to(&mut bytes, ImageFormat::Png).unwrap();
        let art = GroupArt { background: Some(bytes.into_inner()), about: String::new(), ..t4t_art() };
        let img = image::load_from_memory(&render_group(&art).unwrap()).unwrap().to_rgb8();
        let near = |a: [u8; 3], b: [u8; 3]| a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 6);
        for (x, y) in [(600, 40), (1100, 300), (20, 20)] {
            assert!(near(img.get_pixel(x, y).0, [0xe4, 0x03, 0x03]), "banner at {x},{y}: {:?}", img.get_pixel(x, y).0);
        }
        for (x, y) in [(600, 600), (1180, 360), (20, 620), (CARD_INSET as u32 + 4, 300)] {
            assert!(near(img.get_pixel(x, y).0, [0x58, 0x65, 0xf2]), "panel at {x},{y}: {:?}", img.get_pixel(x, y).0);
        }
    }

    fn collect_text(group: &usvg::Group, out: &mut Vec<(String, Vec<usvg::fontdb::ID>)>) {
        for node in group.children() {
            match node {
                usvg::Node::Group(g) => collect_text(g, out),
                usvg::Node::Text(t) => {
                    let fonts = t.layouted().iter().flat_map(|s| s.positioned_glyphs.iter().map(|g| g.font)).collect();
                    let words = t.chunks().iter().map(|c| c.text().to_owned()).collect::<String>();
                    out.push((words, fonts));
                }
                _ => {}
            }
        }
    }

    fn badge(icon: Option<i64>) -> Badge {
        Badge { name: "t4t-7236".into(), badge: "t4t".into(), color: "#e91e63".into(), icon, about: None, members: None, banner: None, title: None, text_color: None }
    }

    fn watch_art(mark: Mark) -> Art {
        Art { background: None, fill: name_color("bob"), icon: None, face: "bob".into(), name: "bob".into(), tag: None, live: false, line: None, logo: true, mark }
    }

    #[test]
    fn a_watch_card_wears_the_badge_and_the_logo() {
        let worn = svg_of(&watch_art(Mark::Badge(BadgeArt::of(&badge(None), None))));
        assert!(worn.contains(">T4T</text>"));
        assert!(worn.contains("clip-path=\"url(#badge)\""));
        assert!(worn.contains(logo_uri()));
        for gone in ["no account needed", DOMAIN] {
            assert!(!worn.contains(gone), "{gone}");
        }
        let bare = svg_of(&watch_art(Mark::Blank));
        assert!(!bare.contains("url(#badge)"));
        assert!(bare.contains(logo_uri()));
        assert!(render(&watch_art(Mark::Badge(BadgeArt::of(&badge(Some(1)), Some(b"broken".to_vec()))))).is_ok());
        let site = svg_of(&site_art());
        assert!(site.contains(DOMAIN) && site.contains(SITE_MARK) && !site.contains(logo_uri()));
    }

    #[test]
    fn the_badge_is_in_the_watch_image_hash() {
        let p = profile("", "");
        let none = watch_head("https://x", &p, Presence::Online, false, None);
        let worn = watch_head("https://x", &p, Presence::Online, false, Some(&badge(None)));
        assert_ne!(none.image, worn.image);
        assert_eq!(none.description, worn.description);
        assert_eq!(none.description, "online, not live");
        let mut moved = badge(None);
        moved.badge = "gay".into();
        assert_ne!(watch_head("https://x", &p, Presence::Online, false, Some(&moved)).image, worn.image);
        moved.icon = Some(3);
        let pictured = watch_head("https://x", &p, Presence::Online, false, Some(&moved)).image;
        assert_ne!(pictured, worn.image);
        assert_eq!(about_head("https://x", &p, Some(&moved)).image.split("?v=").nth(1), Some(watch_version(&p, false, Some(&moved)).as_str()));
    }

    #[test]
    fn a_card_survives_a_broken_picture() {
        let mut art = site_art();
        art.background = Some(b"not a picture".to_vec());
        art.icon = Some(vec![0xff, 0xd8, 0xff]);
        assert!(render(&art).is_ok());
    }

    #[test]
    fn the_name_color_is_the_frontends_oklch() {
        let [r, g, b] = name_color("bob");
        assert!(r > 0 || g > 0 || b > 0);
        assert_eq!(name_color("bob"), name_color("bob"));
    }

    #[test]
    fn kept_cards_are_bounded() {
        for i in 0..(KEPT_CARDS + 10) {
            keep(format!("test:{i}"), Arc::new(vec![1]));
        }
        assert!(kept().lock().unwrap().len() <= KEPT_CARDS);
        assert!(recall(&format!("test:{}", KEPT_CARDS + 9)).is_some());
    }
}
