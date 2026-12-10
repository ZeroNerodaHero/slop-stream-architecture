use std::collections::{HashMap, HashSet};

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgConnection;

use crate::about_md::{html_to_md, render, text_to_md};
use crate::about_page::{about_key, decode_entities, ensure_row, ext_of, file_src, http_url, StoredBlock, StoredPage, BLOCKS_MAX};
use crate::auth::Me;
use crate::chat::clean_text;
use crate::s3;
use crate::test_streamers::DummySecret;
use crate::{may_write, ApiError, ApiResult, AppState, Name};

pub(crate) const KINDS: [&str; 13] = ["heading", "text", "panel", "image", "gallery", "buttons", "socials", "schedule", "clip", "sound", "stats", "quote", "divider"];
const PHONES: [&str; 3] = ["full", "half", "hide"];
const FILLS: [&str; 4] = ["none", "card", "accent", "image"];
const FONTS: [&str; 4] = ["geist", "mono", "serif", "display"];
const ALIGNS: [&str; 3] = ["left", "center", "right"];
const SPAN_MIN: i64 = 3;
const SPAN_MAX: i64 = 12;
const OLD_COLS: i64 = 12;
pub(crate) const GRID_PRESETS: [(&str, i64); 3] = [("small", 8), ("normal", 16), ("large", 32)];
pub(crate) const LEGACY_COLS: i64 = 10;
pub(crate) const NEW_COLS: i64 = GRID_PRESETS[1].1;
const PHONE_PRESETS: [(&str, i64); 3] = [("small", 1), ("normal", 2), ("large", 3)];
const PHONE_COLS: i64 = PHONE_PRESETS[1].1;
const ROWS_MAX: i64 = 100;
const H_MAX: i64 = 20;
const UNIT_PX: i64 = 66;
const CHARS_PER_CELL: i64 = 9;
pub(crate) const DOC_V: i64 = 3;
const TITLE_MAX: usize = 80;
const SUB_MAX: usize = 160;
const LABEL_MAX: usize = 40;
const MD_MAX: usize = 10_000;
const ITEMS_MAX: usize = 12;
pub(crate) const DAYS: usize = 7;
const DAY_MAX: usize = 500;
const ID_MAX: usize = 16;
const MAX_DOC: usize = 2 * 1024 * 1024;
const CARD_X: i32 = 1600;
const SLOT: i32 = 100;
const MEDIA_AT: i32 = 50;
const CARD_TITLES: [&str; 7] = ["what i stream", "when i'm on", "my setup", "rules", "links", "faq", "more"];

type Files = HashMap<i64, (String, String)>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Item {
    pub(crate) file: i64,
    pub(crate) label: String,
    pub(crate) href: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Block {
    pub(crate) id: String,
    pub(crate) kind: String,
    #[serde(skip_serializing)]
    pub(crate) span: i64,
    pub(crate) col: i64,
    pub(crate) row: i64,
    pub(crate) w: i64,
    pub(crate) h: i64,
    pub(crate) phone: String,
    pub(crate) fill: String,
    pub(crate) accent: String,
    pub(crate) paint: String,
    pub(crate) ink: String,
    pub(crate) edge: String,
    pub(crate) tint: String,
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) font: String,
    pub(crate) align: String,
    pub(crate) href: String,
    pub(crate) title: String,
    pub(crate) sub: String,
    pub(crate) md: String,
    pub(crate) file: i64,
    pub(crate) bg: i64,
    pub(crate) label: String,
    pub(crate) link: String,
    pub(crate) socials: bool,
    pub(crate) items: Vec<Item>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) days: Vec<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) video: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Doc {
    pub(crate) v: i64,
    pub(crate) cols: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pcols: Option<i64>,
    pub(crate) blocks: Vec<Block>,
}

#[derive(Deserialize)]
struct DraftBody {
    blocks: Vec<Block>,
    cols: Option<i64>,
    pcols: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
struct Page {
    cols: i64,
    pcols: i64,
    blocks: Vec<Block>,
}

pub(crate) fn rows_max(cols: i64) -> i64 {
    ROWS_MAX * cols / LEGACY_COLS
}

pub(crate) fn h_max(cols: i64) -> i64 {
    H_MAX * cols / LEGACY_COLS
}

fn good_cols(cols: i64) -> bool {
    cols == LEGACY_COLS || GRID_PRESETS.iter().any(|(_, n)| *n == cols)
}

fn good_pcols(pcols: i64) -> bool {
    PHONE_PRESETS.iter().any(|(_, n)| *n == pcols)
}

fn doc_pcols(doc: &Doc) -> i64 {
    doc.pcols.filter(|n| good_pcols(*n)).unwrap_or(PHONE_COLS)
}

fn stored_pcols(pcols: i64) -> Option<i64> {
    (pcols != PHONE_COLS).then_some(pcols)
}

fn doc_cols(doc: &Doc) -> i64 {
    if doc.v < DOC_V {
        LEGACY_COLS
    } else if doc.cols == 0 && doc.blocks.is_empty() {
        NEW_COLS
    } else if good_cols(doc.cols) {
        doc.cols
    } else {
        LEGACY_COLS
    }
}

#[derive(Serialize)]
struct Shown<'a> {
    #[serde(flatten)]
    block: &'a Block,
    html: String,
}

struct Wants {
    title: bool,
    sub: bool,
    md: bool,
    href: bool,
    button: bool,
    items: bool,
    file: Option<&'static str>,
}

const NOTHING: Wants = Wants { title: false, sub: false, md: false, href: false, button: false, items: false, file: None };

fn wants(kind: &str) -> Wants {
    match kind {
        "heading" => Wants { title: true, sub: true, href: true, ..NOTHING },
        "text" => Wants { md: true, href: true, ..NOTHING },
        "panel" => Wants { title: true, md: true, href: true, button: true, file: Some("image"), ..NOTHING },
        "image" => Wants { title: true, href: true, file: Some("image"), ..NOTHING },
        "gallery" | "buttons" => Wants { items: true, ..NOTHING },
        "socials" | "divider" => Wants { title: true, ..NOTHING },
        "schedule" => Wants { title: true, md: true, ..NOTHING },
        "clip" => Wants { title: true, file: Some("video"), ..NOTHING },
        "sound" => Wants { title: true, file: Some("sound"), ..NOTHING },
        "quote" => Wants { md: true, sub: true, ..NOTHING },
        _ => NOTHING,
    }
}

fn default_span(kind: &str) -> i64 {
    match kind {
        "heading" | "gallery" | "divider" => 12,
        "buttons" | "socials" | "schedule" | "sound" | "stats" => 4,
        _ => 6,
    }
}

pub(crate) fn default_rows(kind: &str) -> i64 {
    match kind {
        "panel" | "image" | "gallery" | "schedule" | "clip" => 3,
        "socials" | "sound" | "stats" | "divider" => 1,
        _ => 2,
    }
}

fn text_rows(b: &Block, w: i64, cols: i64) -> i64 {
    let per = usize::try_from((w * CHARS_PER_CELL * LEGACY_COLS / cols).max(8)).unwrap_or(8);
    let mut lines = usize::from(matches!(b.kind.as_str(), "panel" | "schedule") && !b.title.trim().is_empty()) + usize::from(b.kind == "schedule");
    for l in b.md.lines() {
        let n = l.trim().chars().count();
        if n > 0 {
            lines += n.div_ceil(per);
        }
    }
    let px = i64::try_from(lines).unwrap_or(H_MAX * UNIT_PX) * 20 + 28;
    let unit = UNIT_PX * LEGACY_COLS;
    (px * cols + unit - 1) / unit
}

fn rows_for(b: &Block, w: i64, cols: i64) -> i64 {
    let d = default_rows(&b.kind);
    if matches!(b.kind.as_str(), "text" | "quote" | "panel" | "schedule") {
        d.max(text_rows(b, w, cols)).min(h_max(cols))
    } else {
        d
    }
}

fn to_ten(x: i64) -> i64 {
    (x * LEGACY_COLS * 2 + OLD_COLS) / (OLD_COLS * 2)
}

pub(crate) fn flow(blocks: &[Block]) -> Vec<Block> {
    let mut out = Vec::with_capacity(blocks.len());
    let (mut x, mut row, mut tallest) = (0, 1, 0);
    for b in blocks {
        let span = if b.span <= 0 { default_span(&b.kind) } else { b.span.clamp(SPAN_MIN, SPAN_MAX) };
        if x + span > OLD_COLS {
            row += tallest;
            x = 0;
            tallest = 0;
        }
        let start = to_ten(x);
        let w = (to_ten(x + span) - start).max(1);
        let h = rows_for(b, w, LEGACY_COLS);
        out.push(Block { col: start + 1, row, w, h, span: 0, ..b.clone() });
        x += span;
        tallest = tallest.max(h);
    }
    out
}

fn legacy_shape(blocks: &[Block]) -> bool {
    !blocks.is_empty() && blocks.iter().all(|b| b.col == 0 && b.row == 0 && b.w == 0 && b.h == 0)
}

fn laid(doc: &Doc) -> Vec<Block> {
    if doc.v >= DOC_V {
        doc.blocks.clone()
    } else {
        flow(&doc.blocks)
    }
}

struct Taken {
    cols: i64,
    cells: Vec<bool>,
}

impl Taken {
    fn new(cols: i64) -> Self {
        Self { cols, cells: vec![false; usize::try_from(cols * rows_max(cols)).unwrap_or(1000)] }
    }

    fn at(&self, b: &Block) -> Vec<usize> {
        let cols = self.cols;
        (b.row..b.row + b.h).flat_map(|r| (b.col..b.col + b.w).map(move |c| usize::try_from((r - 1) * cols + (c - 1)).unwrap_or(0))).collect()
    }

    fn free(&self, b: &Block) -> bool {
        self.at(b).into_iter().all(|i| !self.cells[i])
    }

    fn take(&mut self, b: &Block) {
        for i in self.at(b) {
            self.cells[i] = true;
        }
    }
}

fn on_grid(b: &Block, cols: i64) -> bool {
    b.col >= 1 && b.w >= 1 && b.col + b.w - 1 <= cols && b.row >= 1 && b.h >= 1 && b.h <= h_max(cols) && b.row + b.h - 1 <= rows_max(cols)
}

fn settle(blocks: Vec<Block>, cols: i64) -> Vec<Block> {
    let mut taken = Taken::new(cols);
    let mut out: Vec<Block> = Vec::with_capacity(blocks.len());
    let mut used = 0;
    for mut b in blocks {
        b.w = if b.w <= 0 { cols } else { b.w.min(cols) };
        b.h = if b.h <= 0 { default_rows(&b.kind) } else { b.h.min(h_max(cols)) };
        b.col = b.col.clamp(1, cols - b.w + 1);
        b.row = b.row.max(1);
        if !on_grid(&b, cols) || !taken.free(&b) {
            b.row = used + 1;
            b.h = b.h.min(rows_max(cols) - b.row + 1);
            if b.h < 1 {
                continue;
            }
        }
        taken.take(&b);
        used = used.max(b.row + b.h - 1);
        out.push(b);
    }
    out
}

fn default_fill(kind: &str) -> &'static str {
    match kind {
        "heading" => "accent",
        "image" | "gallery" | "buttons" | "divider" | "clip" => "none",
        _ => "card",
    }
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, message.into())
}

fn pick(value: &str, allowed: &[&'static str], fallback: &'static str) -> String {
    allowed.iter().find(|a| **a == value).copied().unwrap_or(fallback).to_owned()
}

fn line(raw: &str, max: usize) -> String {
    let flat: String = raw.chars().map(|c| if c == '\n' || c == '\r' || c == '\t' { ' ' } else { c }).collect();
    clean_text(&flat).chars().take(max).collect::<String>().trim().to_owned()
}

fn body(raw: &str) -> String {
    let unix = raw.replace("\r\n", "\n").replace('\r', "\n");
    clean_text(&unix).chars().take(MD_MAX).collect::<String>().trim_end().to_owned()
}

fn link(raw: &str, strict: bool) -> Result<String, ApiError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(String::new());
    }
    match http_url(raw) {
        Some(href) => Ok(href),
        None if strict => Err(bad("not a link. it needs to be an http or https address")),
        None => Ok(String::new()),
    }
}

fn color(raw: &str, strict: bool) -> Result<String, ApiError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(String::new());
    }
    if raw.len() == 7 && raw.starts_with('#') && raw[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(raw.to_ascii_lowercase());
    }
    if strict {
        return Err(bad("not a color. it needs to be #rrggbb"));
    }
    Ok(String::new())
}

fn file(id: i64, want: &str, have: &Files, strict: bool) -> Result<i64, ApiError> {
    if id <= 0 {
        return Ok(0);
    }
    match have.get(&id) {
        Some((kind, _)) if kind == want => Ok(id),
        Some(_) if strict => Err(bad("that file is a different kind")),
        None if strict => Err(bad("no such file")),
        _ => Ok(0),
    }
}

fn clean(b: &Block, have: &Files, strict: bool) -> Result<Block, ApiError> {
    let Some(kind) = KINDS.iter().copied().find(|k| *k == b.kind) else {
        return Err(bad(format!("bad kind. one of {}", KINDS.join(", "))));
    };
    let w = wants(kind);
    let mut out = Block {
        id: b.id.clone(),
        kind: kind.to_owned(),
        col: b.col,
        row: b.row,
        w: b.w,
        h: b.h,
        phone: pick(&b.phone, &PHONES, "full"),
        fill: pick(&b.fill, &FILLS, default_fill(kind)),
        accent: color(&b.accent, strict)?,
        paint: color(&b.paint, strict)?,
        ink: color(&b.ink, strict)?,
        edge: color(&b.edge, strict)?,
        tint: color(&b.tint, strict)?,
        from: color(&b.from, strict)?,
        to: color(&b.to, strict)?,
        font: pick(&b.font, &FONTS, "geist"),
        align: pick(&b.align, &ALIGNS, "left"),
        ..Block::default()
    };
    if w.title {
        out.title = line(&b.title, TITLE_MAX);
    }
    if w.sub {
        out.sub = line(&b.sub, SUB_MAX);
    }
    if w.md {
        out.md = body(&b.md);
    }
    if w.href {
        out.href = link(&b.href, strict)?;
    }
    if w.button {
        out.label = line(&b.label, LABEL_MAX);
        out.link = link(&b.link, strict)?;
    }
    if let Some(want) = w.file {
        let want = if kind == "image" && matches!(have.get(&b.file), Some((k, _)) if k == "video") { "video" } else { want };
        out.file = file(b.file, want, have, strict)?;
        out.video = kind == "image" && want == "video" && out.file > 0;
    }
    if out.fill == "image" {
        out.bg = file(b.bg, "image", have, strict)?;
    }
    if kind == "stats" {
        out.socials = b.socials;
    }
    if kind == "schedule" {
        out.days = days(&b.days);
    }
    if w.items {
        if strict && b.items.len() > ITEMS_MAX {
            return Err(bad(format!("{ITEMS_MAX} items in a block at most")));
        }
        for it in b.items.iter().take(ITEMS_MAX) {
            let file = if kind == "gallery" { file(it.file, "image", have, strict)? } else { 0 };
            out.items.push(Item { file, label: line(&it.label, LABEL_MAX), href: link(&it.href, strict)? });
        }
    }
    Ok(out)
}

fn day_text(raw: &str) -> String {
    let unix = raw.replace("\r\n", "\n").replace(['\r', '\t'], " ");
    clean_text(&unix).chars().take(DAY_MAX).collect::<String>().trim().to_owned()
}

fn days(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = raw.iter().take(DAYS).map(|d| day_text(d)).collect();
    if out.iter().all(String::is_empty) {
        return Vec::new();
    }
    out.resize(DAYS, String::new());
    out
}

fn good_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_MAX && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn fresh_id() -> String {
    format!("b{:x}", OsRng.next_u64() >> 24)
}

fn clean_all(blocks: &[Block], have: &Files, cols: i64) -> Result<Vec<Block>, ApiError> {
    if !good_cols(cols) {
        return Err(bad("bad grid size"));
    }
    if blocks.len() > BLOCKS_MAX {
        return Err(bad(format!("{BLOCKS_MAX} blocks at most")));
    }
    let mut out = blocks.iter().map(|b| clean(b, have, true)).collect::<Result<Vec<_>, _>>()?;
    if out.iter().any(|b| !on_grid(b, cols)) {
        return Err(bad("block off the grid"));
    }
    let mut taken = Taken::new(cols);
    for b in &out {
        if !taken.free(b) {
            return Err(bad("blocks overlap"));
        }
        taken.take(b);
    }
    let mut seen = HashSet::new();
    for b in &out {
        if good_id(&b.id) && !seen.insert(b.id.clone()) {
            return Err(bad("a block is on the page twice"));
        }
    }
    for b in out.iter_mut().filter(|b| !good_id(&b.id)) {
        loop {
            let id = fresh_id();
            if seen.insert(id.clone()) {
                b.id = id;
                break;
            }
        }
    }
    Ok(out)
}

fn normalize(blocks: &[Block], have: &Files, cols: i64) -> Vec<Block> {
    let mut seen = HashSet::new();
    settle(blocks.iter().take(BLOCKS_MAX).filter_map(|b| clean(b, have, false).ok()).filter(|b| good_id(&b.id) && seen.insert(b.id.clone())).collect(), cols)
}

fn read_doc(doc: &Doc, have: &Files) -> Page {
    let cols = doc_cols(doc);
    Page { cols, pcols: doc_pcols(doc), blocks: normalize(&laid(doc), have, cols) }
}

fn upgraded_page(blocks: Vec<Block>) -> Page {
    Page { cols: if blocks.is_empty() { NEW_COLS } else { LEGACY_COLS }, pcols: PHONE_COLS, blocks }
}

fn files_of(blocks: &[Block]) -> impl Iterator<Item = i64> + '_ {
    blocks.iter().flat_map(|b| [b.file, b.bg].into_iter().chain(b.items.iter().map(|i| i.file))).filter(|id| *id > 0)
}

fn card_of(b: &StoredBlock) -> Option<(usize, i32)> {
    if b.x != CARD_X || b.y < 0 {
        return None;
    }
    let slot = usize::try_from(b.y / SLOT).ok().filter(|s| *s < CARD_TITLES.len())?;
    let part = b.y % SLOT;
    match b.kind.as_str() {
        "text" if part < MEDIA_AT => Some((slot, part)),
        "image" | "video" | "sound" if part >= MEDIA_AT => Some((slot, part)),
        _ => None,
    }
}

fn plain_between<'a>(html: &'a str, open: &str, close: &str) -> Option<(&'a str, &'a str)> {
    let rest = html.strip_prefix(open)?;
    let end = rest.find(close)?;
    let inner = &rest[..end];
    (!inner.contains('<')).then_some((inner, &rest[end + close.len()..]))
}

fn card_head(html: &str) -> Option<(String, String, String)> {
    let (title, rest) = plain_between(html, "<h3>", "</h3>")?;
    let (body, rest) = plain_between(rest, "<p>", "</p>")?;
    let link = if rest.is_empty() {
        ""
    } else {
        let (link, tail) = plain_between(rest, "<blockquote>", "</blockquote>")?;
        if !tail.is_empty() {
            return None;
        }
        link
    };
    Some((decode_entities(title), decode_entities(body), decode_entities(link)))
}

fn card_more(html: &str) -> Option<String> {
    let (body, rest) = plain_between(html, "<p>", "</p>")?;
    rest.is_empty().then(|| decode_entities(body))
}

fn short_link(href: &str) -> String {
    let Ok(url) = url::Url::parse(href) else { return href.chars().take(LABEL_MAX).collect() };
    let host = url.host_str().unwrap_or_default().trim_start_matches("www.");
    let path = if url.path() == "/" { "" } else { url.path() };
    format!("{host}{path}").chars().take(LABEL_MAX).collect()
}

fn span_of(w: i32, fallback: i32) -> i64 {
    let w = if w > 0 { w } else { fallback };
    ((i64::from(w) * 12 + 400) / 800).clamp(SPAN_MIN, SPAN_MAX)
}

fn media_block(b: &StoredBlock, span: i64) -> Block {
    let kind = match b.kind.as_str() {
        "image" => "image",
        "video" => "clip",
        _ => "sound",
    };
    Block { kind: kind.to_owned(), span, file: b.id, ..Block::default() }
}

pub(crate) fn upgrade(v1: &StoredPage, texts: &HashMap<i64, String>) -> Vec<Block> {
    let mut words: Vec<Vec<(i32, &StoredBlock)>> = (0..CARD_TITLES.len()).map(|_| Vec::new()).collect();
    let mut media: Vec<Vec<(i32, &StoredBlock)>> = (0..CARD_TITLES.len()).map(|_| Vec::new()).collect();
    let mut legacy: Vec<&StoredBlock> = Vec::new();
    for b in &v1.blocks {
        match card_of(b) {
            Some((slot, part)) if b.kind == "text" => words[slot].push((part, b)),
            Some((slot, part)) => media[slot].push((part, b)),
            None => legacy.push(b),
        }
    }
    let mut out = Vec::new();
    for slot in 0..CARD_TITLES.len() {
        words[slot].sort_by_key(|(part, _)| *part);
        media[slot].sort_by_key(|(part, _)| *part);
        let Some((_, first)) = words[slot].first().or(media[slot].first()) else { continue };
        if first.z <= 0 {
            continue;
        }
        let mut title = CARD_TITLES[slot].to_owned();
        let mut link_to = String::new();
        let mut segments: Vec<String> = Vec::new();
        let mut plain = String::new();
        for (i, (_, b)) in words[slot].iter().enumerate() {
            let html = texts.get(&b.id).map(String::as_str).unwrap_or_default();
            if let Some((t, body, l)) = (i == 0).then(|| card_head(html)).flatten() {
                let t = line(&t, TITLE_MAX);
                if !t.is_empty() {
                    title = t;
                }
                plain.push_str(&body);
                link_to = http_url(&l).unwrap_or_default();
            } else if let Some(more) = (i > 0).then(|| card_more(html)).flatten() {
                plain.push_str(&more);
            } else {
                if !plain.trim().is_empty() {
                    segments.push(text_to_md(&plain));
                }
                plain.clear();
                let md = html_to_md(html);
                if !md.is_empty() {
                    segments.push(md);
                }
            }
        }
        if !plain.trim().is_empty() {
            segments.push(text_to_md(&plain));
        }
        let files: Vec<&StoredBlock> = media[slot].iter().map(|(_, b)| *b).filter(|b| b.id > 0).collect();
        let md = segments.join("\n\n");
        if md.trim().is_empty() && link_to.is_empty() && files.is_empty() {
            continue;
        }
        let picture = files.iter().find(|b| b.kind == "image").map(|b| b.id);
        let mut panel = Block { kind: "panel".to_owned(), span: 6, title, md, file: picture.unwrap_or(0), ..Block::default() };
        if !link_to.is_empty() {
            panel.label = short_link(&link_to);
            panel.link = link_to;
        }
        out.push(panel);
        for m in files {
            if Some(m.id) != picture {
                out.push(media_block(m, 6));
            }
        }
    }
    legacy.sort_by_key(|b| (b.y, b.x, b.z));
    for b in legacy {
        match b.kind.as_str() {
            "text" => {
                let md = texts.get(&b.id).map(|h| html_to_md(h)).unwrap_or_default();
                if !md.is_empty() {
                    out.push(Block { kind: "text".to_owned(), span: span_of(b.w, 280), md, align: b.look.align.clone(), ..Block::default() });
                }
            }
            "image" if b.id > 0 => out.push(media_block(b, span_of(b.w, 300))),
            "video" if b.id > 0 => out.push(media_block(b, span_of(b.w, 320))),
            "sound" if b.id > 0 => out.push(media_block(b, span_of(b.w, 280))),
            _ => {}
        }
    }
    for (i, b) in out.iter_mut().enumerate() {
        b.id = format!("u{i}");
    }
    flow(&out)
}

struct Loaded {
    row: Option<uuid::Uuid>,
    v1: StoredPage,
    draft: Option<Doc>,
    live: Option<Doc>,
    have: Files,
    socials: Value,
    joined: Option<DateTime<Utc>>,
    avatar: Option<i64>,
}

type LoadRow = (uuid::Uuid, Value, Option<Value>, Option<Value>, Value, Option<DateTime<Utc>>, Option<i64>);

async fn load(conn: &mut PgConnection, name: &str) -> Result<Loaded, ApiError> {
    let row: Option<LoadRow> = sqlx::query_as(
        "SELECT id, about_page, about_draft, about_live, socials, CASE WHEN password_hash IS NOT NULL THEN created_at END,
                (EXTRACT(EPOCH FROM avatar_at))::bigint
         FROM streamers WHERE name = $1",
    )
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?;
    let files: Vec<(i64, String, String)> = sqlx::query_as("SELECT id, kind, mime FROM about_files WHERE name = $1").bind(name).fetch_all(&mut *conn).await?;
    let have: Files = files.into_iter().map(|(id, kind, mime)| (id, (kind, mime))).collect();
    let Some((row, v1, draft, live, socials, joined, avatar)) = row else {
        return Ok(Loaded { row: None, v1: StoredPage::default(), draft: None, live: None, have, socials: Value::Null, joined: None, avatar: None });
    };
    let doc = |v: Option<Value>| v.and_then(|v| serde_json::from_value::<Doc>(v).ok());
    Ok(Loaded {
        row: Some(row),
        v1: serde_json::from_value(v1).unwrap_or_default(),
        draft: doc(draft),
        live: doc(live),
        have,
        socials,
        joined,
        avatar,
    })
}

async fn upgraded(s: &AppState, l: &Loaded) -> Page {
    let Some(row) = l.row else { return upgraded_page(Vec::new()) };
    let mut texts = HashMap::new();
    for b in l.v1.blocks.iter().filter(|b| b.kind == "text") {
        if !matches!(l.have.get(&b.id), Some((kind, _)) if kind == "text") {
            continue;
        }
        match s3::get(&s.s3, &about_key(row, b.id, "html")).await {
            Ok(Some(bytes)) => {
                texts.insert(b.id, String::from_utf8(bytes).unwrap_or_default());
            }
            Ok(None) => {}
            Err(e) => log::warn!("s3: about text {} for an old page: {e}", b.id),
        }
    }
    upgraded_page(normalize(&upgrade(&l.v1, &texts), &l.have, LEGACY_COLS))
}

async fn pages(s: &AppState, l: &Loaded) -> (Page, Page) {
    let live = match &l.live {
        Some(doc) => read_doc(doc, &l.have),
        None => upgraded(s, l).await,
    };
    let draft = match &l.draft {
        Some(doc) => read_doc(doc, &l.have),
        None => live.clone(),
    };
    (draft, live)
}

fn shown(blocks: &[Block]) -> Vec<Shown<'_>> {
    blocks.iter().map(|block| Shown { block, html: render(&block.md) }).collect()
}

async fn answer(s: &AppState, name: &str, l: &Loaded, page: &Page) -> Result<Value, ApiError> {
    let followers = crate::follows::stats(&s.db, name, None).await?.followers;
    let streams: i64 = match (l.joined, l.row) {
        (Some(_), Some(id)) => sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1").bind(id).fetch_one(&s.db).await?,
        _ => sqlx::query_scalar("SELECT count(*) FROM sessions WHERE name = $1").bind(name).fetch_one(&s.db).await?,
    };
    let socials = serde_json::from_value::<crate::profile::Socials>(l.socials.clone()).unwrap_or_default();
    Ok(json!({ "blocks": shown(&page.blocks), "cols": page.cols, "pcols": page.pcols, "followers": followers, "streams": streams, "joined": l.joined, "avatar": l.avatar, "socials": socials }))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/streamers/{name}/about-blocks",
            get(get_live).layer(axum::middleware::map_response(crate::media::public_cache(crate::media::ABOUT_PAGE_CACHE))).put(put_draft).layer(DefaultBodyLimit::max(MAX_DOC)),
        )
        .route("/api/streamers/{name}/about-blocks/draft", get(get_draft))
        .route("/api/streamers/{name}/about-blocks/publish", post(publish))
}

async fn get_live(State(s): State<AppState>, Name(name): Name) -> ApiResult {
    let mut conn = s.db.acquire().await?;
    let l = load(&mut conn, &name).await?;
    drop(conn);
    let (_, live) = pages(&s, &l).await;
    Ok(Json(answer(&s, &name, &l, &live).await?))
}

async fn draft_answer(s: &AppState, name: &str, l: &Loaded) -> ApiResult {
    let (draft, live) = pages(s, l).await;
    let mut out = answer(s, name, l, &draft).await?;
    out["changed"] = json!(draft != live);
    Ok(Json(out))
}

async fn get_draft(State(s): State<AppState>, Name(name): Name, me: Me, secret: DummySecret) -> ApiResult {
    may_write(&s, &name, me.name(), secret.0.as_deref()).await?;
    let mut conn = s.db.acquire().await?;
    let l = load(&mut conn, &name).await?;
    drop(conn);
    draft_answer(&s, &name, &l).await
}

async fn locked<F>(s: &AppState, name: &str, work: F) -> ApiResult
where
    F: for<'c> FnOnce(&'c mut PgConnection) -> std::pin::Pin<Box<dyn std::future::Future<Output = ApiResult> + Send + 'c>>,
{
    let mut conn = s.db.acquire().await?;
    let lock = format!("about-page:{name}");
    sqlx::query("SELECT pg_advisory_lock(hashtext($1))").bind(&lock).execute(&mut *conn).await?;
    let result = work(&mut conn).await;
    if let Err(e) = sqlx::query("SELECT pg_advisory_unlock(hashtext($1))").bind(&lock).execute(&mut *conn).await {
        log::warn!("postgres: about page lock for {name} stayed: {e}");
    }
    result
}

fn draft_doc(body: DraftBody, have: &Files) -> Result<Doc, ApiError> {
    let cols = body.cols.unwrap_or(LEGACY_COLS);
    let pcols = body.pcols.unwrap_or(PHONE_COLS);
    if !good_pcols(pcols) {
        return Err(bad("bad phone grid size"));
    }
    let given = if legacy_shape(&body.blocks) { flow(&body.blocks) } else { body.blocks };
    let blocks = clean_all(&given, have, cols)?;
    Ok(Doc { v: DOC_V, cols, pcols: stored_pcols(pcols), blocks })
}

fn doc_of(page: Page) -> Doc {
    Doc { v: DOC_V, cols: page.cols, pcols: stored_pcols(page.pcols), blocks: page.blocks }
}

async fn put_draft(State(s): State<AppState>, Name(name): Name, me: Me, secret: DummySecret, body: Result<Json<DraftBody>, JsonRejection>) -> ApiResult {
    let Json(body) = body.map_err(|_| bad("bad json body"))?;
    may_write(&s, &name, me.name(), secret.0.as_deref()).await?;
    if body.blocks.len() > BLOCKS_MAX {
        return Err(bad(format!("{BLOCKS_MAX} blocks at most")));
    }
    let row = ensure_row(&s.db, &name).await?;
    let state = s.clone();
    let who = name.clone();
    locked(&s, &name, move |conn| {
        Box::pin(async move {
            let l = load(conn, &who).await?;
            let doc = serde_json::to_value(draft_doc(body, &l.have)?).map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not save the page"))?;
            sqlx::query("UPDATE streamers SET about_draft = $2, updated_at = now() WHERE name = $1").bind(&who).bind(doc).execute(&mut *conn).await?;
            sweep(&state, conn, &who, row).await?;
            let l = load(conn, &who).await?;
            log::info!("{who}: about draft saved");
            draft_answer(&state, &who, &l).await
        })
    })
    .await
}

async fn publish(State(s): State<AppState>, Name(name): Name, me: Me, secret: DummySecret) -> ApiResult {
    may_write(&s, &name, me.name(), secret.0.as_deref()).await?;
    let row = ensure_row(&s.db, &name).await?;
    let state = s.clone();
    let who = name.clone();
    locked(&s, &name, move |conn| {
        Box::pin(async move {
            let l = load(conn, &who).await?;
            let (draft, _) = pages(&state, &l).await;
            let doc = serde_json::to_value(doc_of(draft)).map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not publish the page"))?;
            sqlx::query("UPDATE streamers SET about_live = $2, about_draft = NULL, updated_at = now() WHERE name = $1").bind(&who).bind(doc).execute(&mut *conn).await?;
            sweep(&state, conn, &who, row).await?;
            crate::cf_purge::purge(vec![format!("/api/streamers/{who}/about-blocks")]);
            let l = load(conn, &who).await?;
            log::info!("{who}: about page published");
            draft_answer(&state, &who, &l).await
        })
    })
    .await
}

pub(crate) async fn kept_by_blocks(conn: &mut PgConnection, name: &str) -> Result<HashSet<i64>, sqlx::Error> {
    let row: Option<(Option<Value>, Option<Value>)> =
        sqlx::query_as("SELECT about_draft, about_live FROM streamers WHERE name = $1").bind(name).fetch_optional(&mut *conn).await?;
    let mut kept = HashSet::new();
    let Some((draft, live)) = row else { return Ok(kept) };
    for doc in [draft, live].into_iter().flatten() {
        if let Ok(doc) = serde_json::from_value::<Doc>(doc) {
            kept.extend(files_of(&doc.blocks));
        }
    }
    Ok(kept)
}

async fn sweep(s: &AppState, conn: &mut PgConnection, name: &str, row: uuid::Uuid) -> Result<(), ApiError> {
    let mut kept = kept_by_blocks(&mut *conn, name).await?;
    let v1: Option<Value> = sqlx::query_scalar("SELECT about_page FROM streamers WHERE name = $1").bind(name).fetch_optional(&mut *conn).await?;
    let v1: StoredPage = v1.and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    kept.extend(v1.blocks.iter().map(|b| b.id));
    let stale: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT id, kind, mime FROM about_files WHERE name = $1 AND kind <> 'text' AND created_at < now() - interval '1 hour'",
    )
    .bind(name)
    .fetch_all(&mut *conn)
    .await?;
    for (id, kind, mime) in stale {
        if kept.contains(&id) {
            continue;
        }
        if let Err(e) = s3::delete(&s.s3, &about_key(row, id, ext_of(&kind, &mime))).await {
            log::warn!("s3: {name}'s about file {id} is on no page, and the object stayed: {e}");
            continue;
        }
        sqlx::query("DELETE FROM about_files WHERE name = $1 AND id = $2").bind(name).bind(id).execute(&mut *conn).await?;
        crate::cf_purge::purge(vec![file_src(name, id)]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files() -> Files {
        let mut have = HashMap::new();
        have.insert(7, ("image".to_owned(), "image/png".to_owned()));
        have.insert(8, ("sound".to_owned(), "audio/mpeg".to_owned()));
        have.insert(9, ("video".to_owned(), "video/mp4".to_owned()));
        have
    }

    fn block(kind: &str) -> Block {
        Block { kind: kind.to_owned(), col: 1, row: 1, w: 10, h: 1, ..Block::default() }
    }

    fn at(kind: &str, id: &str, col: i64, row: i64, w: i64, h: i64) -> Block {
        Block { kind: kind.to_owned(), id: id.to_owned(), col, row, w, h, ..Block::default() }
    }

    fn spans(kinds: &[(&str, i64)]) -> Vec<Block> {
        kinds.iter().map(|(kind, span)| Block { kind: (*kind).to_owned(), span: *span, ..Block::default() }).collect()
    }

    fn rects(blocks: &[Block]) -> Vec<(i64, i64, i64, i64)> {
        blocks.iter().map(|b| (b.col, b.row, b.w, b.h)).collect()
    }

    #[test]
    fn the_legacy_grid_is_ten_columns() {
        assert_eq!((LEGACY_COLS, rows_max(LEGACY_COLS), h_max(LEGACY_COLS), DOC_V), (10, 100, 20, 3));
        assert_eq!(NEW_COLS, 16);
    }

    #[test]
    fn the_presets_match_the_frontend() {
        let ts = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../frontend/src/infra/about-blocks.ts")).unwrap();
        let line = ts.lines().find(|l| l.starts_with("export const GRID_PRESETS")).unwrap();
        let inner = &line[line.find('{').unwrap() + 1..line.find('}').unwrap()];
        let theirs: Vec<(String, i64)> = inner
            .split(',')
            .map(|pair| {
                let (k, v) = pair.split_once(':').unwrap();
                (k.trim().to_owned(), v.trim().parse().unwrap())
            })
            .collect();
        let ours: Vec<(String, i64)> = GRID_PRESETS.iter().map(|(k, v)| ((*k).to_owned(), *v)).collect();
        assert_eq!(theirs, ours);
    }

    #[test]
    fn caps_scale_with_the_columns() {
        assert_eq!((rows_max(32), h_max(32)), (320, 64));
        assert_eq!((rows_max(8), h_max(8)), (80, 16));
        assert_eq!((rows_max(16), h_max(16)), (160, 32));
        let have = files();
        assert!(clean_all(&[at("text", "a", 1, 318, 2, 3)], &have, 32).is_ok());
        assert_eq!(clean_all(&[at("text", "a", 1, 319, 2, 3)], &have, 32).unwrap_err().message(), "block off the grid");
        assert!(clean_all(&[at("text", "a", 1, 78, 2, 3)], &have, 8).is_ok());
        assert_eq!(clean_all(&[at("text", "a", 1, 79, 2, 3)], &have, 8).unwrap_err().message(), "block off the grid");
        assert!(clean_all(&[at("text", "a", 1, 1, 2, 64)], &have, 32).is_ok());
        assert_eq!(clean_all(&[at("text", "a", 1, 1, 2, 65)], &have, 32).unwrap_err().message(), "block off the grid");
    }

    #[test]
    fn a_wide_grid_takes_blocks_to_its_edge() {
        let have = files();
        assert_eq!(rects(&clean_all(&[at("text", "a", 30, 1, 3, 1)], &have, 32).unwrap()), vec![(30, 1, 3, 1)]);
        assert_eq!(clean_all(&[at("text", "a", 31, 1, 3, 1)], &have, 32).unwrap_err().message(), "block off the grid");
        assert_eq!(clean_all(&[at("text", "a", 9, 1, 3, 1)], &have, LEGACY_COLS).unwrap_err().message(), "block off the grid");
        let clash = [at("text", "a", 1, 1, 4, 2), at("text", "b", 4, 2, 3, 1)];
        assert_eq!(clean_all(&clash, &have, 16).unwrap_err().message(), "blocks overlap");
        let many: Vec<Block> = (0..=BLOCKS_MAX).map(|i| at("divider", "", 1, i64::try_from(i).unwrap() + 1, 1, 1)).collect();
        assert_eq!(clean_all(&many, &have, 32).unwrap_err().message(), "60 blocks at most");
    }

    #[test]
    fn only_a_preset_or_ten_columns_is_a_grid() {
        let have = files();
        for cols in [8, 10, 16, 32] {
            assert!(clean_all(&[at("text", "a", 1, 1, 2, 2)], &have, cols).is_ok(), "{cols}");
        }
        for cols in [0, -1, 12, 64] {
            assert_eq!(clean_all(&[at("text", "a", 1, 1, 2, 2)], &have, cols).unwrap_err().message(), "bad grid size", "{cols}");
        }
    }

    #[test]
    fn a_save_without_cols_is_ten_columns() {
        let have = files();
        let body: DraftBody = serde_json::from_value(json!({ "blocks": [{ "id": "a", "kind": "text", "col": 1, "row": 1, "w": 10, "h": 2 }] })).unwrap();
        assert_eq!(draft_doc(body, &have).unwrap().cols, LEGACY_COLS);
        let body: DraftBody = serde_json::from_value(json!({ "blocks": [{ "id": "a", "kind": "text", "col": 1, "row": 1, "w": 11, "h": 2 }] })).unwrap();
        assert_eq!(draft_doc(body, &have).unwrap_err().message(), "block off the grid");
        let body: DraftBody = serde_json::from_value(json!({ "cols": 32, "blocks": [{ "id": "a", "kind": "text", "col": 1, "row": 1, "w": 32, "h": 2 }] })).unwrap();
        let doc = draft_doc(body, &have).unwrap();
        assert_eq!((doc.cols, doc.v), (32, DOC_V));
        let body: DraftBody = serde_json::from_value(json!({ "cols": 12, "blocks": [] })).unwrap();
        assert_eq!(draft_doc(body, &have).unwrap_err().message(), "bad grid size");
    }

    #[test]
    fn a_new_page_is_sixteen_columns_and_an_old_one_keeps_ten() {
        let have = files();
        assert_eq!(upgraded_page(Vec::new()).cols, NEW_COLS);
        assert_eq!(upgraded_page(vec![at("text", "a", 1, 1, 2, 2)]).cols, LEGACY_COLS);
        let old: Doc = serde_json::from_value(json!({ "v": 3, "blocks": [{ "id": "a", "kind": "text", "col": 9, "row": 1, "w": 2, "h": 2 }] })).unwrap();
        let page = read_doc(&old, &have);
        assert_eq!((page.cols, rects(&page.blocks)), (LEGACY_COLS, vec![(9, 1, 2, 2)]));
        let empty: Doc = serde_json::from_value(json!({ "v": 3, "blocks": [] })).unwrap();
        assert_eq!(read_doc(&empty, &have).cols, NEW_COLS);
        let flowed = Doc { v: 2, cols: 32, pcols: None, blocks: spans(&[("divider", 6)]) };
        assert_eq!(read_doc(&flowed, &have).cols, LEGACY_COLS);
        let wide: Doc = serde_json::from_value(json!({ "v": 3, "cols": 32, "blocks": [{ "id": "a", "kind": "text", "col": 30, "row": 1, "w": 3, "h": 2 }] })).unwrap();
        let page = read_doc(&wide, &have);
        assert_eq!((page.cols, rects(&page.blocks)), (32, vec![(30, 1, 3, 2)]));
        let odd: Doc = serde_json::from_value(json!({ "v": 3, "cols": 12, "blocks": [{ "id": "a", "kind": "text", "col": 1, "row": 1, "w": 2, "h": 2 }] })).unwrap();
        assert_eq!(read_doc(&odd, &have).cols, LEGACY_COLS);
    }

    #[test]
    fn a_doc_without_phone_cols_is_two_columns_and_stays_untouched() {
        let have = files();
        let raw = json!({ "v": DOC_V, "cols": 16, "blocks": [{ "id": "a", "kind": "text", "col": 1, "row": 1, "w": 4, "h": 2 }] });
        let doc: Doc = serde_json::from_value(raw).unwrap();
        assert_eq!(doc.pcols, None);
        let page = read_doc(&doc, &have);
        assert_eq!(page.pcols, PHONE_COLS);
        let back = serde_json::to_value(doc_of(page)).unwrap();
        assert!(back.get("pcols").is_none());
    }

    #[test]
    fn phone_cols_save_publish_and_reject_bad_sizes() {
        let have = files();
        for (n, kept) in [(1, Some(1)), (2, None), (3, Some(3))] {
            let body: DraftBody = serde_json::from_value(json!({ "cols": 16, "pcols": n, "blocks": [] })).unwrap();
            let doc = draft_doc(body, &have).unwrap();
            assert_eq!(doc.pcols, kept, "{n}");
            let page = read_doc(&doc, &have);
            assert_eq!(page.pcols, n);
            let live: Doc = serde_json::from_value(serde_json::to_value(doc_of(page.clone())).unwrap()).unwrap();
            assert_eq!(read_doc(&live, &have), page);
        }
        let body: DraftBody = serde_json::from_value(json!({ "cols": 16, "blocks": [] })).unwrap();
        assert_eq!(draft_doc(body, &have).unwrap().pcols, None);
        for n in [0, -1, 4, 16] {
            let body: DraftBody = serde_json::from_value(json!({ "cols": 16, "pcols": n, "blocks": [] })).unwrap();
            assert_eq!(draft_doc(body, &have).unwrap_err().message(), "bad phone grid size", "{n}");
        }
        let odd: Doc = serde_json::from_value(json!({ "v": DOC_V, "cols": 16, "pcols": 9, "blocks": [] })).unwrap();
        assert_eq!(read_doc(&odd, &have).pcols, PHONE_COLS);
    }

    #[test]
    fn publishing_keeps_the_columns() {
        let have = files();
        let draft = Doc { v: DOC_V, cols: 32, pcols: None, blocks: vec![at("text", "a", 30, 1, 3, 2)] };
        let live = doc_of(read_doc(&draft, &have));
        let stored: Doc = serde_json::from_value(serde_json::to_value(&live).unwrap()).unwrap();
        assert_eq!(stored.cols, 32);
        assert_eq!(read_doc(&stored, &have), read_doc(&draft, &have));
    }

    #[test]
    fn text_height_scales_with_the_columns() {
        let mut long = at("text", "a", 1, 1, 5, 2);
        long.md = "word ".repeat(60);
        assert_eq!(rows_for(&long, 5, LEGACY_COLS), 3);
        assert_eq!(rows_for(&long, 8, 16), 5);
        assert_eq!(rows_for(&long, 16, 32), 9);
    }

    #[test]
    fn old_rows_map_their_edges_onto_ten_columns() {
        type Case<'a> = (&'a [i64], &'a [(i64, i64)]);
        let cases: [Case; 5] = [
            (&[3, 3, 3, 3], &[(1, 3), (4, 2), (6, 3), (9, 2)]),
            (&[4, 4, 4], &[(1, 3), (4, 4), (8, 3)]),
            (&[6, 6], &[(1, 5), (6, 5)]),
            (&[8, 4], &[(1, 7), (8, 3)]),
            (&[12], &[(1, 10)]),
        ];
        for (old, want) in cases {
            let kinds: Vec<(&str, i64)> = old.iter().map(|s| ("divider", *s)).collect();
            let out = flow(&spans(&kinds));
            let got: Vec<(i64, i64)> = out.iter().map(|b| (b.col, b.w)).collect();
            assert_eq!(got, want.to_vec(), "{old:?}");
            assert!(out.iter().all(|b| b.row == 1 && b.h == 1));
        }
    }

    #[test]
    fn old_rows_stack_by_their_tallest_block() {
        let out = flow(&spans(&[("image", 6), ("socials", 4), ("heading", 12), ("stats", 4), ("stats", 4), ("stats", 4), ("text", 8)]));
        assert_eq!(rects(&out), vec![(1, 1, 5, 3), (6, 1, 3, 1), (1, 4, 10, 2), (1, 6, 3, 1), (4, 6, 4, 1), (8, 6, 3, 1), (1, 7, 7, 2)]);
        let mut long = spans(&[("text", 6)]);
        long[0].md = "word ".repeat(60);
        assert_eq!(flow(&long)[0].h, 3);
        assert_eq!(rects(&flow(&spans(&[("text", 0)]))), vec![(1, 1, 5, 2)]);
    }

    #[test]
    fn a_saved_page_must_sit_on_the_grid_without_overlaps() {
        let have = files();
        let ok = clean_all(&[at("text", "a", 1, 1, 9, 2), at("stats", "b", 10, 1, 1, 1), at("image", "c", 3, 99, 8, 2)], &have, LEGACY_COLS).unwrap();
        assert_eq!(rects(&ok), vec![(1, 1, 9, 2), (10, 1, 1, 1), (3, 99, 8, 2)]);
        for b in [
            at("text", "x", 0, 1, 2, 2),
            at("text", "x", 1, 0, 2, 2),
            at("text", "x", 9, 1, 3, 1),
            at("text", "x", 1, 1, 0, 1),
            at("text", "x", 1, 1, 2, 0),
            at("text", "x", 1, 1, 2, 21),
            at("text", "x", 1, 100, 2, 2),
            at("text", "x", 1, 1, 11, 1),
        ] {
            assert_eq!(clean_all(std::slice::from_ref(&b), &have, LEGACY_COLS).unwrap_err().message(), "block off the grid", "{:?}", rects(&[b]));
        }
        let clash = [at("text", "a", 1, 1, 4, 2), at("text", "b", 4, 2, 3, 1)];
        assert_eq!(clean_all(&clash, &have, LEGACY_COLS).unwrap_err().message(), "blocks overlap");
        let side = [at("text", "a", 1, 1, 4, 2), at("text", "b", 5, 2, 3, 1), at("text", "c", 1, 3, 4, 1)];
        assert!(clean_all(&side, &have, LEGACY_COLS).is_ok());
        let many: Vec<Block> = (0..=BLOCKS_MAX).map(|i| at("divider", "", 1, i64::try_from(i).unwrap() + 1, 1, 1)).collect();
        assert_eq!(clean_all(&many, &have, LEGACY_COLS).unwrap_err().message(), "60 blocks at most");
        let sixty: Vec<Block> = (0..BLOCKS_MAX).map(|i| at("divider", "", 1, i64::try_from(i).unwrap() + 1, 1, 1)).collect();
        assert_eq!(clean_all(&sixty, &have, LEGACY_COLS).unwrap().len(), BLOCKS_MAX);
    }

    #[test]
    fn a_stored_page_that_clashes_moves_down_instead_of_dropping() {
        let have = files();
        let out = normalize(&[at("text", "a", 1, 1, 4, 2), at("text", "b", 2, 2, 3, 3), at("text", "c", 9, 1, 5, 1), at("text", "d", 1, 0, 2, 30)], &have, LEGACY_COLS);
        assert_eq!(rects(&out), vec![(1, 1, 4, 2), (2, 3, 3, 3), (6, 1, 5, 1), (1, 6, 2, 20)]);
        let mut old = spans(&[("divider", 6), ("divider", 6)]);
        old[0].id = "a".into();
        old[1].id = "b".into();
        let doc = Doc { v: 2, cols: 0, pcols: None, blocks: old };
        assert_eq!(rects(&normalize(&laid(&doc), &have, LEGACY_COLS)), vec![(1, 1, 5, 1), (6, 1, 5, 1)]);
        let doc = Doc { v: DOC_V, cols: 0, pcols: None, blocks: vec![at("divider", "a", 4, 7, 2, 1)] };
        assert_eq!(rects(&normalize(&laid(&doc), &have, LEGACY_COLS)), vec![(4, 7, 2, 1)]);
        assert!(legacy_shape(&spans(&[("text", 6)])));
        assert!(!legacy_shape(&[at("text", "a", 1, 1, 2, 2)]));
        assert!(!legacy_shape(&[]));
    }

    #[test]
    fn a_block_keeps_only_what_its_kind_has() {
        let have = files();
        let mut text = block("text");
        text.md = "**hi**".into();
        text.title = "dropped".into();
        text.file = 7;
        text.phone = "tablet".into();
        text.accent = "#FF00AA".into();
        let kept = clean(&text, &have, true).unwrap();
        assert_eq!((kept.phone.as_str(), kept.fill.as_str(), kept.accent.as_str()), ("full", "card", "#ff00aa"));
        assert_eq!(rects(std::slice::from_ref(&kept)), vec![(1, 1, 10, 1)]);
        assert_eq!((kept.title.as_str(), kept.file, kept.md.as_str()), ("", 0, "**hi**"));
        let mut panel = block("panel");
        panel.file = 7;
        panel.label = "join".into();
        panel.link = "https://discord.gg/wolf".into();
        let kept = clean(&panel, &have, true).unwrap();
        assert_eq!((kept.file, kept.link.as_str()), (7, "https://discord.gg/wolf"));
        let mut gallery = block("gallery");
        gallery.items = vec![Item { file: 7, label: "wip rig".into(), href: String::new() }];
        assert_eq!(clean(&gallery, &have, true).unwrap().items[0].file, 7);
    }

    #[test]
    fn a_schedule_keeps_a_body_for_each_day() {
        let have = files();
        let mut schedule = block("schedule");
        schedule.md = "shared".into();
        schedule.days = vec!["  chill\r\nzone\tnight  ".into(), String::new(), "x".repeat(900)];
        let kept = clean(&schedule, &have, true).unwrap();
        assert_eq!(kept.days.len(), DAYS);
        assert_eq!(kept.days[0], "chill\nzone night");
        assert_eq!(kept.md, "shared");
        assert_eq!(kept.days[2].chars().count(), DAY_MAX);
        assert!(kept.days[6].is_empty());
        schedule.days = (0..12).map(|i| format!("d{i}")).collect();
        assert_eq!(clean(&schedule, &have, true).unwrap().days, (0..7).map(|i| format!("d{i}")).collect::<Vec<_>>());
        schedule.days = vec![" ".into(); 7];
        assert!(clean(&schedule, &have, true).unwrap().days.is_empty());
        let mut text = block("text");
        text.days = vec!["dropped".into()];
        assert!(clean(&text, &have, true).unwrap().days.is_empty());
    }

    #[test]
    fn an_old_schedule_reads_back_without_days() {
        let have = files();
        let old: Block = serde_json::from_value(json!({ "id": "bold", "kind": "schedule", "col": 1, "row": 1, "w": 4, "h": 3, "title": "when i'm on" })).unwrap();
        let kept = normalize(&[old], &have, LEGACY_COLS);
        assert!(kept[0].days.is_empty());
        let out = serde_json::to_value(&kept[0]).unwrap();
        assert!(out.get("days").is_none());
        let mut with = kept[0].clone();
        with.days = days(&["stream".into()]);
        let back: Block = serde_json::from_value(serde_json::to_value(&with).unwrap()).unwrap();
        assert_eq!(normalize(&[back], &have, LEGACY_COLS)[0].days[0], "stream");
    }

    #[test]
    fn colors_are_kept_as_lowercase_hex_and_anything_else_is_refused() {
        let have = files();
        let mut heading = block("heading");
        heading.paint = " #0A0B0C ".into();
        heading.ink = "#ffffff".into();
        heading.edge = "#123abc".into();
        heading.tint = "#FF00AA".into();
        heading.from = "#000000".into();
        heading.to = "#abcdef".into();
        let kept = clean(&heading, &have, true).unwrap();
        assert_eq!(
            [kept.paint.as_str(), kept.ink.as_str(), kept.edge.as_str(), kept.tint.as_str(), kept.from.as_str(), kept.to.as_str()],
            ["#0a0b0c", "#ffffff", "#123abc", "#ff00aa", "#000000", "#abcdef"]
        );
        assert_eq!(clean(&block("text"), &have, true).unwrap().paint, "");
        for raw in ["red", "#fff", "123456", "#12345g", "#1234567", "url(x)", "#ff00aa;color:red"] {
            for field in 0..7 {
                let mut b = block("panel");
                let slot = match field {
                    0 => &mut b.accent,
                    1 => &mut b.paint,
                    2 => &mut b.ink,
                    3 => &mut b.edge,
                    4 => &mut b.tint,
                    5 => &mut b.from,
                    _ => &mut b.to,
                };
                *slot = raw.into();
                assert_eq!(clean(&b, &have, true).unwrap_err().message(), "not a color. it needs to be #rrggbb");
                let loose = clean(&b, &have, false).unwrap();
                assert!([loose.accent, loose.paint, loose.ink, loose.edge, loose.tint, loose.from, loose.to].iter().all(String::is_empty));
            }
        }
    }

    #[test]
    fn an_image_block_takes_a_picture_or_a_video() {
        let have = files();
        let mut image = block("image");
        image.file = 7;
        image.video = true;
        let pic = clean(&image, &have, true).unwrap();
        assert_eq!((pic.file, pic.video), (7, false));
        assert!(serde_json::to_value(&pic).unwrap().get("video").is_none());
        image.file = 9;
        image.video = false;
        let vid = clean(&image, &have, true).unwrap();
        assert_eq!((vid.file, vid.video), (9, true));
        assert_eq!(serde_json::to_value(&vid).unwrap()["video"], serde_json::json!(true));
        image.file = 8;
        assert_eq!(clean(&image, &have, true).unwrap_err().message(), "that file is a different kind");
        let loose = clean(&image, &have, false).unwrap();
        assert_eq!((loose.file, loose.video), (0, false));
        image.file = 0;
        image.video = true;
        assert!(!clean(&image, &have, true).unwrap().video);
        let mut clip = block("clip");
        clip.file = 9;
        let old = clean(&clip, &have, true).unwrap();
        assert_eq!((old.kind.as_str(), old.file, old.video), ("clip", 9, false));
    }

    #[test]
    fn a_bad_link_or_file_is_refused_when_saved() {
        let have = files();
        let mut text = block("text");
        text.href = "javascript:alert(1)".into();
        assert_eq!(clean(&text, &have, true).unwrap_err().message(), "not a link. it needs to be an http or https address");
        assert_eq!(clean(&text, &have, false).unwrap().href, "");
        let mut clip = block("clip");
        clip.file = 7;
        assert_eq!(clean(&clip, &have, true).unwrap_err().message(), "that file is a different kind");
        clip.file = 99;
        assert_eq!(clean(&clip, &have, true).unwrap_err().message(), "no such file");
        assert_eq!(clean(&clip, &have, false).unwrap().file, 0);
        assert!(clean(&block("iframe"), &have, true).unwrap_err().message().starts_with("bad kind. one of heading, text"));
        let mut buttons = block("buttons");
        buttons.items = (0..13).map(|_| Item::default()).collect();
        assert_eq!(clean(&buttons, &have, true).unwrap_err().message(), "12 items in a block at most");
    }

    #[test]
    fn ids_are_kept_given_or_refused_twice() {
        let have = files();
        let a = at("divider", "keep-1", 1, 1, 10, 1);
        let b = at("divider", "NOT OK", 1, 2, 10, 1);
        let out = clean_all(&[a.clone(), b], &have, LEGACY_COLS).unwrap();
        assert_eq!(out[0].id, "keep-1");
        assert!(good_id(&out[1].id) && out[1].id != "keep-1");
        let mut twin = a.clone();
        twin.row = 3;
        assert_eq!(clean_all(&[a.clone(), twin], &have, LEGACY_COLS).unwrap_err().message(), "a block is on the page twice");
        let many: Vec<Block> = (0..=BLOCKS_MAX).map(|_| block("divider")).collect();
        assert_eq!(clean_all(&many, &have, LEGACY_COLS).unwrap_err().message(), "60 blocks at most");
    }

    fn stored(kind: &str, id: i64, x: i32, y: i32, z: i32, w: i32) -> StoredBlock {
        StoredBlock { kind: kind.to_owned(), id, x, y, z, w, h: 0, look: crate::about_page::Paint::default() }
    }

    #[test]
    fn old_cards_become_panels_in_their_order() {
        let page = StoredPage {
            blocks: vec![
                stored("text", 30, 1600, 300, 1, 0),
                stored("image", 7, 1600, 350, 1, 0),
                stored("text", 10, 1600, 0, 1, 0),
                stored("text", 11, 1600, 1, 1, 0),
                stored("text", 20, 1600, 200, 0, 0),
                stored("text", 40, 24, 500, 1, 520),
                stored("sound", 8, 40, 100, 1, 0),
                stored("box", 50, 0, 0, 1, 0),
            ],
        };
        let mut texts = HashMap::new();
        texts.insert(10, "<h3>what i play</h3><p>horror *games* &amp; ".to_owned() + "chat</p><blockquote>https://www.kit.co/wolf</blockquote>");
        texts.insert(11, "<p> and more</p>".to_owned());
        texts.insert(20, "<h3>off</h3><p>hidden</p>".to_owned());
        texts.insert(30, "<h3>rules</h3><p>1. be nice\n2. no spoilers</p>".to_owned());
        texts.insert(40, "<p>old <b>canvas</b> words</p>".to_owned());
        let out = upgrade(&page, &texts);
        let kinds: Vec<&str> = out.iter().map(|b| b.kind.as_str()).collect();
        assert_eq!(kinds, vec!["panel", "panel", "sound", "text"]);
        assert_eq!(out[0].title, "what i play");
        assert_eq!(out[0].md, "horror \\*games\\* & chat and more");
        assert_eq!((out[0].label.as_str(), out[0].link.as_str()), ("kit.co/wolf", "https://www.kit.co/wolf"));
        assert_eq!((out[1].title.as_str(), out[1].file), ("rules", 7));
        assert_eq!(rects(&out), vec![(1, 1, 5, 3), (6, 1, 5, 3), (1, 4, 3, 1), (4, 4, 7, 2)]);
        assert_eq!(render(&out[1].md), "<ol><li>be nice</li><li>no spoilers</li></ol>");
        assert_eq!(out[2].file, 8);
        assert_eq!(out[3].md.as_str(), "old **canvas** words");
        let ids: Vec<&str> = out.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, vec!["u0", "u1", "u2", "u3"]);
        let kept = normalize(&out, &files(), LEGACY_COLS);
        assert_eq!(kept.len(), 4);
        assert_eq!(kept[0].fill, "card");
    }

    #[test]
    fn the_stored_document_reads_back_the_same() {
        let have = files();
        let mut heading = block("heading");
        heading.title = "WOLF HOURS".into();
        heading.sub = "rigs · chats · late night".into();
        heading.fill = "image".into();
        heading.bg = 7;
        let saved = clean_all(&[heading], &have, LEGACY_COLS).unwrap();
        let doc = serde_json::to_value(Doc { v: DOC_V, cols: LEGACY_COLS, pcols: None, blocks: saved.clone() }).unwrap();
        assert!(doc["blocks"][0].get("span").is_none());
        assert_eq!(doc["blocks"][0]["w"], 10);
        let back: Doc = serde_json::from_value(doc).unwrap();
        assert_eq!(normalize(&back.blocks, &have, LEGACY_COLS), saved);
        assert_eq!(files_of(&saved).collect::<Vec<_>>(), vec![7]);
    }
}
