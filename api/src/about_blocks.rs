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

use crate::about_md::render;
use crate::about_page::{about_key, ensure_row, ext_of, file_src, http_url, BLOCKS_MAX};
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
const TITLE_MAX: usize = 80;
const SUB_MAX: usize = 160;
const LABEL_MAX: usize = 40;
const MD_MAX: usize = 10_000;
const ITEMS_MAX: usize = 12;
const ID_MAX: usize = 16;
const MAX_DOC: usize = 2 * 1024 * 1024;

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
    pub(crate) span: i64,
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
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Doc {
    pub(crate) v: i64,
    pub(crate) blocks: Vec<Block>,
}

#[derive(Deserialize)]
struct DraftBody {
    blocks: Vec<Block>,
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
        span: if b.span <= 0 { default_span(kind) } else { b.span.clamp(SPAN_MIN, SPAN_MAX) },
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
        out.file = file(b.file, want, have, strict)?;
    }
    if out.fill == "image" {
        out.bg = file(b.bg, "image", have, strict)?;
    }
    if kind == "stats" {
        out.socials = b.socials;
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

fn good_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_MAX && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn fresh_id() -> String {
    format!("b{:x}", OsRng.next_u64() >> 24)
}

fn clean_all(blocks: &[Block], have: &Files) -> Result<Vec<Block>, ApiError> {
    if blocks.len() > BLOCKS_MAX {
        return Err(bad(format!("{BLOCKS_MAX} blocks at most")));
    }
    let mut out = blocks.iter().map(|b| clean(b, have, true)).collect::<Result<Vec<_>, _>>()?;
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

fn normalize(blocks: &[Block], have: &Files) -> Vec<Block> {
    let mut seen = HashSet::new();
    blocks
        .iter()
        .take(BLOCKS_MAX)
        .filter_map(|b| clean(b, have, false).ok())
        .filter(|b| good_id(&b.id) && seen.insert(b.id.clone()))
        .collect()
}

fn files_of(blocks: &[Block]) -> impl Iterator<Item = i64> + '_ {
    blocks.iter().flat_map(|b| [b.file, b.bg].into_iter().chain(b.items.iter().map(|i| i.file))).filter(|id| *id > 0)
}

struct Loaded {
    row: Option<uuid::Uuid>,
    draft: Option<Doc>,
    live: Option<Doc>,
    have: Files,
    socials: Value,
    joined: Option<DateTime<Utc>>,
    avatar: Option<i64>,
}

type LoadRow = (uuid::Uuid, Option<Value>, Option<Value>, Value, Option<DateTime<Utc>>, Option<i64>);

async fn load(conn: &mut PgConnection, name: &str) -> Result<Loaded, ApiError> {
    let row: Option<LoadRow> = sqlx::query_as(
        "SELECT id, about_draft, about_live, socials, CASE WHEN password_hash IS NOT NULL THEN created_at END,
                (EXTRACT(EPOCH FROM avatar_at))::bigint
         FROM streamers WHERE name = $1",
    )
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?;
    let files: Vec<(i64, String, String)> = sqlx::query_as("SELECT id, kind, mime FROM about_files WHERE name = $1").bind(name).fetch_all(&mut *conn).await?;
    let have: Files = files.into_iter().map(|(id, kind, mime)| (id, (kind, mime))).collect();
    let Some((row, draft, live, socials, joined, avatar)) = row else {
        return Ok(Loaded { row: None, draft: None, live: None, have, socials: Value::Null, joined: None, avatar: None });
    };
    let doc = |v: Option<Value>| v.and_then(|v| serde_json::from_value::<Doc>(v).ok());
    Ok(Loaded {
        row: Some(row),
        draft: doc(draft),
        live: doc(live),
        have,
        socials,
        joined,
        avatar,
    })
}

fn pages(l: &Loaded) -> (Vec<Block>, Vec<Block>) {
    let live = match &l.live {
        Some(doc) => normalize(&doc.blocks, &l.have),
        None => Vec::new(),
    };
    let draft = match &l.draft {
        Some(doc) => normalize(&doc.blocks, &l.have),
        None => live.clone(),
    };
    (draft, live)
}

fn shown(blocks: &[Block]) -> Vec<Shown<'_>> {
    blocks.iter().map(|block| Shown { block, html: render(&block.md) }).collect()
}

async fn answer(s: &AppState, name: &str, l: &Loaded, blocks: &[Block]) -> Result<Value, ApiError> {
    let followers = crate::follows::stats(&s.db, name, None).await?.followers;
    let streams: i64 = match (l.joined, l.row) {
        (Some(_), Some(id)) => sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1").bind(id).fetch_one(&s.db).await?,
        _ => sqlx::query_scalar("SELECT count(*) FROM sessions WHERE name = $1").bind(name).fetch_one(&s.db).await?,
    };
    let socials = serde_json::from_value::<crate::profile::Socials>(l.socials.clone()).unwrap_or_default();
    Ok(json!({ "blocks": shown(blocks), "followers": followers, "streams": streams, "joined": l.joined, "avatar": l.avatar, "socials": socials }))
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
    let (_, live) = pages(&l);
    Ok(Json(answer(&s, &name, &l, &live).await?))
}

async fn draft_answer(s: &AppState, name: &str, l: &Loaded) -> ApiResult {
    let (draft, live) = pages(l);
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
            let blocks = clean_all(&body.blocks, &l.have)?;
            let doc = serde_json::to_value(Doc { v: 2, blocks }).map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not save the page"))?;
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
            let (draft, _) = pages(&l);
            let doc = serde_json::to_value(Doc { v: 2, blocks: draft }).map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not publish the page"))?;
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
    let kept = kept_by_blocks(&mut *conn, name).await?;
    let stale: Vec<(i64, String)> = sqlx::query_as(
        "SELECT id, mime FROM about_files WHERE name = $1 AND created_at < now() - interval '1 hour'",
    )
    .bind(name)
    .fetch_all(&mut *conn)
    .await?;
    for (id, mime) in stale {
        if kept.contains(&id) {
            continue;
        }
        if let Err(e) = s3::delete(&s.s3, &about_key(row, id, ext_of(&mime))).await {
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
        Block { kind: kind.to_owned(), ..Block::default() }
    }

    #[test]
    fn a_block_keeps_only_what_its_kind_has() {
        let have = files();
        let mut text = block("text");
        text.md = "**hi**".into();
        text.title = "dropped".into();
        text.file = 7;
        text.span = 40;
        text.phone = "tablet".into();
        text.accent = "#FF00AA".into();
        let kept = clean(&text, &have, true).unwrap();
        assert_eq!((kept.span, kept.phone.as_str(), kept.fill.as_str(), kept.accent.as_str()), (12, "full", "card", "#ff00aa"));
        assert_eq!((kept.title.as_str(), kept.file, kept.md.as_str()), ("", 0, "**hi**"));
        let mut panel = block("panel");
        panel.file = 7;
        panel.label = "join".into();
        panel.link = "https://discord.gg/wolf".into();
        panel.span = 1;
        let kept = clean(&panel, &have, true).unwrap();
        assert_eq!((kept.file, kept.span, kept.link.as_str()), (7, 3, "https://discord.gg/wolf"));
        let mut gallery = block("gallery");
        gallery.items = vec![Item { file: 7, label: "wip rig".into(), href: String::new() }];
        assert_eq!(clean(&gallery, &have, true).unwrap().items[0].file, 7);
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
        let mut a = block("divider");
        a.id = "keep-1".into();
        let mut b = block("divider");
        b.id = "NOT OK".into();
        let out = clean_all(&[a.clone(), b], &have).unwrap();
        assert_eq!(out[0].id, "keep-1");
        assert!(good_id(&out[1].id) && out[1].id != "keep-1");
        assert_eq!(clean_all(&[a.clone(), a.clone()], &have).unwrap_err().message(), "a block is on the page twice");
        let many: Vec<Block> = (0..=BLOCKS_MAX).map(|_| block("divider")).collect();
        assert_eq!(clean_all(&many, &have).unwrap_err().message(), "60 blocks at most");
    }

    #[test]
    fn the_stored_document_reads_back_the_same() {
        let have = files();
        let mut heading = block("heading");
        heading.title = "WOLF HOURS".into();
        heading.sub = "rigs · chats · late night".into();
        heading.fill = "image".into();
        heading.bg = 7;
        let saved = clean_all(&[heading], &have).unwrap();
        let doc = serde_json::to_value(Doc { v: 2, blocks: saved.clone() }).unwrap();
        let back: Doc = serde_json::from_value(doc).unwrap();
        assert_eq!(normalize(&back.blocks, &have), saved);
        assert_eq!(files_of(&saved).collect::<Vec<_>>(), vec![7]);
    }
}
