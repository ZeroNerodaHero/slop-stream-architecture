use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;

use crate::auth::Me;
use crate::s3;
use crate::{may_write, unique_violation, valid_name, ApiError, ApiResult, AppState, Name};

const TEXT_MAX: usize = 10_000;
pub(crate) const BLOCKS_MAX: usize = 60;
pub(crate) const FILES_MAX: usize = 60;
const MAX_IMAGE: usize = 2 * 1024 * 1024;
const MAX_VIDEO: usize = 12 * 1024 * 1024;
const MAX_SOUND: usize = 8 * 1024 * 1024;
const FILE_CACHE: &str = "public, max-age=31536000, immutable";

#[derive(Deserialize)]
struct FileQuery {
    #[serde(rename = "type")]
    kind: String,
    password: Option<String>,
}

pub(crate) fn about_key(row: uuid::Uuid, id: i64, ext: &str) -> String {
    format!("about/{row}/{id}.{ext}")
}

pub(crate) fn file_src(name: &str, id: i64) -> String {
    format!("/api/streamers/{name}/about-file/{id}")
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/streamers/{name}/about-file",
            put(put_file).layer(DefaultBodyLimit::max(MAX_VIDEO)),
        )
        .route("/api/streamers/{name}/about-file/{id}", get(get_file))
}

struct FileRow {
    row: uuid::Uuid,
    mime: String,
}

async fn file_row(db: &PgPool, name: &str, id: i64) -> Result<Option<FileRow>, sqlx::Error> {
    let row: Option<(uuid::Uuid, String)> = sqlx::query_as(
        "SELECT s.id, a.mime FROM about_files a JOIN streamers s ON s.name = a.name WHERE a.name = $1 AND a.id = $2",
    )
    .bind(name)
    .bind(id)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|(row, mime)| FileRow { row, mime }))
}

async fn put_file(
    State(s): State<AppState>,
    Name(name): Name,
    me: Me,
    q: Result<Query<FileQuery>, QueryRejection>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult {
    let q = q.map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad type. one of image, video, sound"))?.0;
    let secret = crate::test_streamers::given_secret(&headers, q.password.clone());
    may_write(&s, &name, me.name(), secret.as_deref()).await?;
    let body = match body {
        Ok(body) => body,
        Err(BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_))) => {
            return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file too big"));
        }
        Err(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body")),
    };
    let kind = sniffed(&q.kind, &body)?;
    match kind.kind {
        "image" => crate::moderate::refuse_animated(&body)?,
        "video" => crate::moderate::refuse_about_video()?,
        _ => {}
    }
    let row = ensure_row(&s.db, &name).await?;
    let looked = if kind.kind == "image" {
        let ip = crate::ratelimit::forwarded_ip(&headers);
        let up = crate::moderate::Upload { kind: crate::moderate::UploadKind::AboutFile, who: Some(me.0.as_ref().map_or(row, |a| a.id)), ip: ip.as_deref(), mime: kind.mime, key: None, sha: None };
        crate::moderate::check(&s, up, &body).await?
    } else {
        crate::moderate::Passed::default()
    };
    for _ in 0..2 {
        let id = ((OsRng.next_u64() >> 11) as i64).max(1);
        let inserted: Option<i64> = match sqlx::query_scalar(
            "INSERT INTO about_files (name, id, kind, mime, bytes)
             SELECT $1, $2, $3, $4, $5
             WHERE (SELECT count(*) FROM about_files WHERE name = $1) < $6
             RETURNING id",
        )
        .bind(&name)
        .bind(id)
        .bind(kind.kind)
        .bind(kind.mime)
        .bind(body.len() as i32)
        .bind(FILES_MAX as i64)
        .fetch_optional(&s.db)
        .await
        {
            Ok(row) => row,
            Err(e) if unique_violation(&e) => continue,
            Err(e) => return Err(e.into()),
        };
        let Some(id) = inserted else {
            return Err(ApiError::new(StatusCode::CONFLICT, format!("{FILES_MAX} files at most. remove one first")));
        };
        if let Err(e) = s3::put(&s.s3, &about_key(row, id, kind.ext), &body, kind.mime).await {
            if let Err(drop) = sqlx::query("DELETE FROM about_files WHERE name = $1 AND id = $2")
                .bind(&name)
                .bind(id)
                .execute(&s.db)
                .await
            {
                log::warn!("postgres: {name}'s about file {id} did not reach the bucket, and the row stayed: {drop}");
            }
            log::error!("s3 about {name}: {e}");
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not save the file"));
        }
        crate::moderate::set_key(&s.db, looked.row, &about_key(row, id, kind.ext)).await;
        log::info!("{name}: about {} {id}, {} bytes", kind.kind, body.len());
        return Ok(Json(json!({ "id": id, "type": kind.kind, "src": file_src(&name, id) })));
    }
    Err(ApiError::new(StatusCode::CONFLICT, "try again"))
}

async fn get_file(State(s): State<AppState>, Path((raw, id)): Path<(String, i64)>) -> Result<Response, ApiError> {
    let name = raw.trim().to_lowercase();
    if !valid_name(&name) {
        return Err(ApiError::bad_name());
    }
    if id <= 0 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad file"));
    }
    let Some(file) = file_row(&s.db, &name, id).await? else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such file"));
    };
    let ext = ext_of(&file.mime);
    match s3::get(&s.s3, &about_key(file.row, id, ext)).await {
        Ok(Some(bytes)) => {
            Ok((
                [
                    (header::CONTENT_TYPE, file.mime),
                    (header::CACHE_CONTROL, FILE_CACHE.to_owned()),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                ],
                bytes,
            )
                .into_response())
        }
        Ok(None) => Err(ApiError::new(StatusCode::NOT_FOUND, "no such file")),
        Err(e) => {
            log::error!("s3 about {name}: {e}");
            Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not load the file"))
        }
    }
}

#[derive(Debug)]
struct Sniffed {
    kind: &'static str,
    mime: &'static str,
    ext: &'static str,
}

fn sniffed(asked: &str, body: &[u8]) -> Result<Sniffed, ApiError> {
    let found = sniff_file(body);
    match asked {
        "image" => match found {
            Some(s) if s.kind == "image" => {
                if body.len() > MAX_IMAGE {
                    return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "picture too big. 2 mb at most"));
                }
                Ok(s)
            }
            _ => Err(ApiError::new(StatusCode::BAD_REQUEST, "not a png, jpeg, gif or webp")),
        },
        "video" => match found {
            Some(s) if s.kind == "video" => {
                if body.len() > MAX_VIDEO {
                    return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "video too big. 12 mb at most"));
                }
                Ok(s)
            }
            _ => Err(ApiError::new(StatusCode::BAD_REQUEST, "not an mp4 or webm")),
        },
        "sound" => match found {
            Some(s) if s.kind == "sound" => {
                if body.len() > MAX_SOUND {
                    return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "sound too big. 8 mb at most"));
                }
                Ok(s)
            }
            _ => Err(ApiError::new(StatusCode::BAD_REQUEST, "not an mp3 or m4a")),
        },
        _ => Err(ApiError::new(StatusCode::BAD_REQUEST, "bad type. one of image, video, sound")),
    }
}

fn sniff_file(b: &[u8]) -> Option<Sniffed> {
    if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(Sniffed { kind: "image", mime: "image/png", ext: "png" });
    }
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(Sniffed { kind: "image", mime: "image/jpeg", ext: "jpg" });
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some(Sniffed { kind: "image", mime: "image/gif", ext: "gif" });
    }
    if b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        return Some(Sniffed { kind: "image", mime: "image/webp", ext: "webp" });
    }
    if b.len() >= 12 && &b[4..8] == b"ftyp" {
        let brand = &b[8..12];
        if brand == b"M4A " || brand == b"M4B " {
            return Some(Sniffed { kind: "sound", mime: "audio/mp4", ext: "m4a" });
        }
        return Some(Sniffed { kind: "video", mime: "video/mp4", ext: "mp4" });
    }
    if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some(Sniffed { kind: "video", mime: "video/webm", ext: "webm" });
    }
    if b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 0xFF && b[1] & 0xE0 == 0xE0) {
        return Some(Sniffed { kind: "sound", mime: "audio/mpeg", ext: "mp3" });
    }
    None
}

pub(crate) fn ext_of(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "audio/mpeg" => "mp3",
        "audio/mp4" => "m4a",
        _ => "bin",
    }
}

pub(crate) async fn ensure_row(db: &PgPool, name: &str) -> Result<uuid::Uuid, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO streamers (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id",
    )
    .bind(name)
    .fetch_one(db)
    .await
}

pub(crate) fn sanitize_html(raw: &str) -> String {
    let mut out = String::new();
    let mut budget = TEXT_MAX;
    let mut i = 0;
    let mut stack: Vec<&'static str> = Vec::new();
    while i < raw.len() && budget > 0 && out.len() < TEXT_MAX {
        let rest = &raw[i..];
        match rest.find('<') {
            None => {
                push_text(&mut out, rest, &mut budget);
                break;
            }
            Some(0) => {
                let n = eat_tag(rest, &mut out, &mut stack, &mut budget);
                if n == 0 {
                    push_text(&mut out, "<", &mut budget);
                    i += '<'.len_utf8();
                } else {
                    i += n;
                }
            }
            Some(rel) => {
                push_text(&mut out, &rest[..rel], &mut budget);
                i += rel;
            }
        }
    }
    while let Some(tag) = stack.pop() {
        out.push_str("</");
        out.push_str(tag);
        out.push('>');
    }
    out
}

fn eat_tag(s: &str, out: &mut String, stack: &mut Vec<&'static str>, _budget: &mut usize) -> usize {
    if !s.starts_with('<') {
        return 0;
    }
    if s.starts_with("<!--") {
        return s.find("-->").map(|n| n + 3).unwrap_or(s.len());
    }
    let close = s.as_bytes().get(1) == Some(&b'/');
    let name_at = if close { 2 } else { 1 };
    let bytes = s.as_bytes();
    if name_at >= bytes.len() || !bytes[name_at].is_ascii_alphabetic() {
        return 0;
    }
    let mut j = name_at + 1;
    while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
        j += 1;
    }
    let name = s[name_at..j].to_ascii_lowercase();
    let mut k = j;
    let mut quote: Option<u8> = None;
    let end = loop {
        if k >= bytes.len() {
            return s.len();
        }
        let c = bytes[k];
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == b'"' || c == b'\'' {
            quote = Some(c);
        } else if c == b'>' {
            break k;
        }
        k += 1;
    };
    let consumed = end + 1;
    let attrs = &s[j..end];
    if dropped(&name) {
        if close {
            return consumed;
        }
        return consumed + skip_body(&name, &s[consumed..]);
    }
    let Some(tag) = canon(&name) else {
        return consumed;
    };
    if close {
        if let Some(at) = stack.iter().rposition(|open| *open == tag) {
            while stack.len() > at {
                let open = stack.pop().unwrap();
                out.push_str("</");
                out.push_str(open);
                out.push('>');
            }
        }
        return consumed;
    }
    if tag == "br" || attrs.trim_end().ends_with('/') {
        if tag == "br" {
            out.push_str("<br>");
        }
        return consumed;
    }
    if tag == "a" {
        let Some(href) = href_of(attrs).and_then(|h| http_url(&h)) else {
            return consumed;
        };
        out.push_str("<a href=\"");
        push_attr(out, &href);
        out.push_str("\">");
        stack.push(tag);
        return consumed;
    }
    out.push('<');
    out.push_str(tag);
    out.push('>');
    stack.push(tag);
    consumed
}

fn skip_body(name: &str, s: &str) -> usize {
    let mut depth = 1usize;
    let mut i = 0;
    while i < s.len() && depth > 0 {
        let Some(rel) = s[i..].find('<') else { return s.len() };
        i += rel;
        let tag = &s[i..];
        let close = tag.as_bytes().get(1) == Some(&b'/');
        let at = if close { 2 } else { 1 };
        if tag.len() > at && tag.as_bytes()[at].is_ascii_alphabetic() {
            let mut j = at + 1;
            let bytes = tag.as_bytes();
            while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if tag[at..j].eq_ignore_ascii_case(name) {
                depth = if close { depth.saturating_sub(1) } else { depth + 1 };
            }
        }
        let Some(gt) = s[i..].find('>') else { return s.len() };
        i += gt + 1;
    }
    i
}

fn dropped(name: &str) -> bool {
    matches!(
        name,
        "script" | "style" | "iframe" | "object" | "embed" | "svg" | "math" | "noscript" | "template" | "textarea" | "title" | "head" | "link" | "meta" | "base" | "form"
    )
}

fn canon(name: &str) -> Option<&'static str> {
    Some(match name {
        "p" | "div" => "p",
        "br" => "br",
        "b" => "b",
        "strong" => "strong",
        "i" => "i",
        "em" => "em",
        "u" => "u",
        "s" => "s",
        "a" => "a",
        "ul" => "ul",
        "ol" => "ol",
        "li" => "li",
        "h2" => "h2",
        "h3" => "h3",
        "blockquote" => "blockquote",
        _ => return None,
    })
}

pub(crate) fn href_of(attrs: &str) -> Option<String> {
    let lower = attrs.to_ascii_lowercase();
    let mut i = 0;
    while let Some(rel) = lower[i..].find("href") {
        let start = i + rel;
        let before_ok = start == 0 || !lower.as_bytes()[start - 1].is_ascii_alphanumeric();
        let after = start + 4;
        if !before_ok || after > attrs.len() {
            i = start + 4;
            continue;
        }
        let rest = attrs[after..].trim_start();
        if !rest.starts_with('=') {
            i = start + 4;
            continue;
        }
        let rest = rest[1..].trim_start();
        let value = if let Some(q) = rest.chars().next().filter(|c| *c == '"' || *c == '\'') {
            let end = rest[1..].find(q)?;
            rest[1..1 + end].to_owned()
        } else {
            let end = rest.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(rest.len());
            rest[..end].to_owned()
        };
        return Some(value);
    }
    None
}

pub(crate) fn http_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.chars().count() > 500 {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let kept = String::from(url);
    (kept.chars().count() <= 500).then_some(kept)
}

fn push_attr(out: &mut String, value: &str) {
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            _ => out.push(c),
        }
    }
}

fn push_text(out: &mut String, text: &str, budget: &mut usize) {
    for ch in decode_entities(text).chars() {
        if *budget == 0 || out.len() >= TEXT_MAX {
            *budget = 0;
            return;
        }
        match ch {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '\n' | '\t' => out.push(ch),
            c if c.is_control() => continue,
            c => out.push(c),
        }
        *budget -= 1;
    }
}

pub(crate) fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let Some(end) = rest.find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        if end == 0 || end > 12 {
            out.push('&');
            rest = &rest[1..];
            continue;
        }
        let body = &rest[1..end];
        if let Some(ch) = entity(body) {
            out.push(ch);
            rest = &rest[end + 1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

fn entity(body: &str) -> Option<char> {
    let ch = match body {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{00a0}',
        _ if body.starts_with('#') => {
            let n = if let Some(hex) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                body[1..].parse().ok()?
            };
            char::from_u32(n)?
        }
        _ => return None,
    };
    Some(ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_keeps_a_paragraph_and_drops_a_script() {
        assert_eq!(sanitize_html("<p>hi</p>"), "<p>hi</p>");
        assert_eq!(sanitize_html("<script>alert(1)</script><p>ok</p>"), "<p>ok</p>");
        assert_eq!(sanitize_html("<p onclick=\"alert(1)\">hi</p>"), "<p>hi</p>");
        assert_eq!(sanitize_html("<div>one</div><div>two</div>"), "<p>one</p><p>two</p>");
        assert_eq!(sanitize_html("a < b & c"), "a &lt; b &amp; c");
        assert_eq!(sanitize_html("<p>a &amp; b</p>"), "<p>a &amp; b</p>");
    }

    #[test]
    fn an_about_card_comes_back_as_it_was_sent() {
        let cards = [
            "<h3>my &lt;rules&gt; &amp; \"stuff\"</h3><p>1. be nice\n2. no spoilers\t&lt;3 &amp; &amp;amp; &gt;\n\n🐺 café\u{a0}ok</p><blockquote>https://example.com/a?b=1&amp;c=2#x</blockquote>",
            "<h3>what i stream</h3><p></p>",
            "<p></p>",
        ];
        for html in cards {
            assert_eq!(sanitize_html(html), html);
        }
        let wolves = format!("<p>{}</p>", "&amp;🐺".repeat(1110));
        assert_eq!(wolves.len(), TEXT_MAX - 3);
        assert_eq!(sanitize_html(&wolves), wolves);
        let edge = format!("<p>{}</p>", "a".repeat(TEXT_MAX - 8));
        assert_eq!(edge.len(), TEXT_MAX - 1);
        assert_eq!(sanitize_html(&edge), edge);
    }

    #[test]
    fn a_link_is_http_or_it_is_not_a_link() {
        assert_eq!(
            sanitize_html("<a href=\"https://example.com/a\">x</a>"),
            "<a href=\"https://example.com/a\">x</a>"
        );
        assert_eq!(sanitize_html("<a href=\"javascript:alert(1)\">x</a>"), "x");
        assert_eq!(sanitize_html("<a href=\"https://user:pw@evil.example/\">x</a>"), "x");
    }

    #[test]
    fn text_stops_at_ten_thousand_characters() {
        let long = "a".repeat(10_050);
        let kept = sanitize_html(&long);
        assert_eq!(kept.chars().count(), TEXT_MAX);
    }

    #[test]
    fn a_file_is_what_its_first_bytes_say() {
        assert_eq!(sniff_file(&[0xFF, 0xD8, 0xFF, 0xE0]).map(|s| s.kind), Some("image"));
        assert_eq!(sniff_file(b"\x00\x00\x00\x18ftypisom").map(|s| s.mime), Some("video/mp4"));
        assert_eq!(sniff_file(b"\x00\x00\x00\x18ftypM4A ").map(|s| s.kind), Some("sound"));
        assert_eq!(sniff_file(&[0x1A, 0x45, 0xDF, 0xA3]).map(|s| s.mime), Some("video/webm"));
        assert_eq!(sniff_file(b"ID3\x03").map(|s| s.mime), Some("audio/mpeg"));
        assert!(sniff_file(b"<svg></svg>").is_none());
        assert_eq!(sniffed("image", b"<svg></svg>").unwrap_err().message(), "not a png, jpeg, gif or webp");
        assert_eq!(sniffed("video", &[0xFF, 0xD8, 0xFF]).unwrap_err().message(), "not an mp4 or webm");
    }
}
