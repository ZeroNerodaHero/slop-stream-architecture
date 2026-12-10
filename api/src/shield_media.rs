use std::io::Cursor;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody, JsonRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use ed25519_dalek::Signer as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::moderate::{self, UploadKind};
use crate::shield::{self, Signer};
use crate::{chat_audio, chat_images, chat_videos, follows, media, s3, unfurl};
use crate::{ApiError, AppState};

pub(crate) const MAX_BLOBS: usize = 14;
const TOKEN_LABEL: &[u8] = b"nodentity/shield/v1/modtoken\0";
const TICKET_SECS: u64 = 3600;
const TAG_BYTES: u64 = 16;
const BYTES_PER_HOUR: i64 = 200 * 1024 * 1024;
const HOUR_SECS: i64 = 3600;
const CHECK_SLACK: usize = 64 * 1024;
const MAX_CHECK_BODY: usize = 10 * 1024 * 1024 + CHECK_SLACK;
const MAX_BLOB_BODY: usize = 10 * 1024 * 1024 + CHECK_SLACK;
const UNPOSTED_SECS: i64 = 24 * 3600;
const SWEEP_EVERY: Duration = Duration::from_secs(600);
const SWEEP_BATCH: i64 = 200;
const SWEEP_ROUNDS: usize = 25;
const SWEEP_LEASE: &str = "shield:sweep";
const SWEEP_LEASE_SECS: u64 = 540;
const S3_AT_ONCE: usize = 8;
const PREVIEW_PER_MINUTE: i64 = 20;
const MINUTE_SECS: i64 = 60;
const OCTET: &str = "application/octet-stream";
const WRONG_SIZE: &str = "wrong size";
const NO_TICKET: &str = "upload ticket expired, check the file again";
const NOT_MEMBER: &str = "not a member of that private group";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BlobKind {
    Image,
    Video,
    Poster,
    Audio,
    Preview,
}

impl BlobKind {
    pub(crate) fn word(self) -> &'static str {
        match self {
            BlobKind::Image => "image",
            BlobKind::Video => "video",
            BlobKind::Poster => "poster",
            BlobKind::Audio => "audio",
            BlobKind::Preview => "preview",
        }
    }

    fn checked_by_query(word: &str) -> Option<BlobKind> {
        match word {
            "image" => Some(BlobKind::Image),
            "audio" => Some(BlobKind::Audio),
            "preview" => Some(BlobKind::Preview),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Place {
    Dm { a: Uuid, b: Uuid },
    Group { name: String, shield_id: Uuid },
}

impl Place {
    pub(crate) fn dm(x: Uuid, y: Uuid) -> Place {
        Place::Dm { a: x.min(y), b: x.max(y) }
    }

    pub(crate) fn claim(&self) -> String {
        match self {
            Place::Dm { a, b } => format!("dm:{a}:{b}"),
            Place::Group { shield_id, .. } => format!("group:{shield_id}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Claims {
    pub(crate) v: u8,
    pub(crate) tid: String,
    pub(crate) kind: String,
    pub(crate) sha256: String,
    pub(crate) mime: String,
    pub(crate) bytes: u64,
    pub(crate) place: String,
    pub(crate) uploader: String,
    pub(crate) nsfw: bool,
    pub(crate) graphic: bool,
    pub(crate) checked: bool,
    pub(crate) iat: i64,
    pub(crate) mkid: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Ticket {
    uploader: Uuid,
    kind: String,
    bytes: u64,
    place: Place,
}

pub(crate) fn token_message(payload: &str) -> Vec<u8> {
    let mut m = Vec::with_capacity(TOKEN_LABEL.len() + payload.len());
    m.extend_from_slice(TOKEN_LABEL);
    m.extend_from_slice(payload.as_bytes());
    m
}

pub(crate) fn sign(signer: &Signer, claims: &Claims) -> String {
    let payload = B64U.encode(serde_json::to_vec(claims).unwrap_or_default());
    let sig = signer.0.sign(&token_message(&payload));
    format!("{payload}.{}", B64U.encode(sig.to_bytes()))
}

#[cfg(test)]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TokenRefusal {
    Malformed,
    UnknownKey,
    BadSignature,
    WrongPlace,
    WrongUploader,
    WrongSha,
}

#[cfg(test)]
pub(crate) fn verify(token: &str, keys: &[(String, [u8; 32])], place: &str, uploader: &str, sha256: &str) -> Result<Claims, TokenRefusal> {
    use ed25519_dalek::{Signature, VerifyingKey};
    let (payload, sig) = token.split_once('.').ok_or(TokenRefusal::Malformed)?;
    let claims: Claims = B64U.decode(payload).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).ok_or(TokenRefusal::Malformed)?;
    let sig: [u8; 64] = B64U.decode(sig).ok().and_then(|s| s.try_into().ok()).ok_or(TokenRefusal::Malformed)?;
    let pk = keys.iter().find(|(mkid, _)| *mkid == claims.mkid).map(|(_, pk)| pk).ok_or(TokenRefusal::UnknownKey)?;
    let vk = VerifyingKey::from_bytes(pk).map_err(|_| TokenRefusal::UnknownKey)?;
    vk.verify_strict(&token_message(payload), &Signature::from_bytes(&sig)).map_err(|_| TokenRefusal::BadSignature)?;
    if claims.place != place {
        return Err(TokenRefusal::WrongPlace);
    }
    if claims.uploader != uploader {
        return Err(TokenRefusal::WrongUploader);
    }
    if claims.sha256 != sha256 {
        return Err(TokenRefusal::WrongSha);
    }
    Ok(claims)
}

pub(crate) fn size_ok(body_len: usize, plain_bytes: u64) -> bool {
    body_len as u64 == plain_bytes + TAG_BYTES
}

pub(crate) fn blob_key(id: Uuid) -> String {
    format!("shield/{id}")
}

fn ticket_key(tid: &str) -> String {
    format!("shield:tok:{tid}")
}

fn new_tid() -> String {
    B64U.encode(rand::random::<[u8; 16]>())
}

pub(crate) fn blob_ids(raw: &[String]) -> Result<Vec<Uuid>, ApiError> {
    if raw.len() > MAX_BLOBS {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "too many files"));
    }
    let mut ids: Vec<Uuid> = Vec::with_capacity(raw.len());
    for r in raw {
        let id = Uuid::parse_str(r.trim()).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad media"))?;
        if ids.contains(&id) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad media"));
        }
        ids.push(id);
    }
    Ok(ids)
}

pub(crate) async fn attach_dm(tx: &mut Transaction<'_, Postgres>, blobs: &[Uuid], me: Uuid, other: Uuid, dm_id: i64) -> Result<(), ApiError> {
    if blobs.is_empty() {
        return Ok(());
    }
    let Place::Dm { a, b } = Place::dm(me, other) else { return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad media")) };
    let moved = sqlx::query(
        "UPDATE shield_blobs SET dm_id = $1, posted_at = now()
         WHERE id = ANY($2) AND created_by = $3 AND place_kind = 'dm' AND place_dm_a = $4 AND place_dm_b = $5 AND posted_at IS NULL",
    )
    .bind(dm_id)
    .bind(blobs)
    .bind(me)
    .bind(a)
    .bind(b)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if moved != blobs.len() as u64 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad media"));
    }
    Ok(())
}

pub(crate) async fn forget(s: &AppState, blobs: &[Uuid]) {
    if blobs.is_empty() {
        return;
    }
    let dead: Vec<Uuid> = match sqlx::query_scalar("SELECT t.id FROM unnest($1::uuid[]) AS t(id) WHERE NOT EXISTS (SELECT 1 FROM shield_blobs b WHERE b.id = t.id)")
        .bind(blobs)
        .fetch_all(&s.db)
        .await
    {
        Ok(dead) => dead,
        Err(e) => {
            log::warn!("shield blobs: {e}");
            return;
        }
    };
    let done = delete_objects(s, dead).await;
    if done.is_empty() {
        return;
    }
    if let Err(e) = sqlx::query("DELETE FROM shield_blobs_gone WHERE id IN (SELECT id FROM shield_blobs_gone WHERE id = ANY($1) FOR UPDATE SKIP LOCKED)")
        .bind(&done)
        .execute(&s.db)
        .await
    {
        log::warn!("shield blobs: {e}");
    }
}

async fn delete_objects(s: &AppState, ids: Vec<Uuid>) -> Vec<Uuid> {
    use futures_util::StreamExt;
    futures_util::stream::iter(ids)
        .map(|id| async move {
            match s3::delete(&s.s3, &blob_key(id)).await {
                Ok(()) => Some(id),
                Err(e) => {
                    log::warn!("shield blob {id}: {e}");
                    None
                }
            }
        })
        .buffer_unordered(S3_AT_ONCE)
        .filter_map(|done| async move { done })
        .collect()
        .await
}

async fn resolve_place(s: &AppState, me: &Account, raw: &str) -> Result<Place, ApiError> {
    let bad = || ApiError::new(StatusCode::BAD_REQUEST, "bad place");
    let (kind, name) = raw.trim().split_once(':').ok_or_else(bad)?;
    match kind {
        "dm" => {
            let other = crate::dms::peer(&s.db, me, name.trim().to_lowercase()).await?;
            if !follows::friends(&s.db, me.id, other.id).await? {
                return Err(ApiError::new(StatusCode::FORBIDDEN, crate::dms::NOT_FRIENDS));
            }
            Ok(Place::dm(me.id, other.id))
        }
        "group" => {
            let name = name.trim().to_lowercase();
            let shield_id: Option<Option<Uuid>> = sqlx::query_scalar(
                "SELECT g.shield_id FROM groups g JOIN memberships m ON m.group_name = g.name AND m.user_id = $2 WHERE g.name = $1",
            )
            .bind(&name)
            .bind(me.id)
            .fetch_optional(&s.db)
            .await?;
            match shield_id.flatten() {
                Some(shield_id) => Ok(Place::Group { name, shield_id }),
                None => Err(ApiError::new(StatusCode::FORBIDDEN, NOT_MEMBER)),
            }
        }
        _ => Err(bad()),
    }
}

async fn still_valid(db: &PgPool, me: Uuid, place: &Place) -> Result<bool, sqlx::Error> {
    match place {
        Place::Dm { a, b } => {
            if me != *a && me != *b {
                return Ok(false);
            }
            let other = if me == *a { *b } else { *a };
            follows::friends(db, me, other).await
        }
        Place::Group { name, shield_id } => {
            sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM groups g JOIN memberships m ON m.group_name = g.name WHERE g.name = $1 AND g.shield_id = $2 AND m.user_id = $3)",
            )
            .bind(name)
            .bind(shield_id)
            .bind(me)
            .fetch_one(db)
            .await
        }
    }
}

struct Checked {
    kind: BlobKind,
    mime: &'static str,
    bytes: Vec<u8>,
    sha: String,
    passed: moderate::Passed,
}

struct Part {
    name: &'static str,
    mime: Option<&'static str>,
    body: Vec<u8>,
}

fn multipart(parts: Vec<Part>) -> Response {
    let boundary = format!("shield{}", Uuid::from_u128(rand::random()).simple());
    let mut out = Vec::with_capacity(parts.iter().map(|p| p.body.len() + 160).sum::<usize>() + 64);
    for p in parts {
        out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        match p.mime {
            Some(mime) => out.extend_from_slice(format!("Content-Disposition: form-data; name=\"{0}\"; filename=\"{0}\"\r\nContent-Type: {mime}\r\n\r\n", p.name).as_bytes()),
            None => out.extend_from_slice(format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", p.name).as_bytes()),
        }
        out.extend_from_slice(&p.body);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    let mut r = out.into_response();
    let h = r.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&format!("multipart/form-data; boundary={boundary}")) {
        h.insert(header::CONTENT_TYPE, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn no_store(mut r: Response) -> Response {
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

async fn ticket(s: &AppState, signer: &Signer, me: Uuid, place: &Place, c: &Checked) -> Result<String, ApiError> {
    let tid = new_tid();
    let claims = Claims {
        v: 1,
        tid: tid.clone(),
        kind: c.kind.word().to_owned(),
        sha256: c.sha.clone(),
        mime: c.mime.to_owned(),
        bytes: c.bytes.len() as u64,
        place: place.claim(),
        uploader: me.to_string(),
        nsfw: c.passed.nsfw,
        graphic: c.passed.graphic,
        checked: c.passed.checked,
        iat: chrono::Utc::now().timestamp(),
        mkid: B64U.encode(signer.mkid()),
    };
    let t = Ticket { uploader: me, kind: claims.kind.clone(), bytes: claims.bytes, place: place.clone() };
    let raw = serde_json::to_string(&t).map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "try again"))?;
    let _: () = redis::cmd("SET").arg(ticket_key(&tid)).arg(raw).arg("EX").arg(TICKET_SECS).query_async(&mut s.redis.clone()).await?;
    Ok(sign(signer, &claims))
}

async fn refuse_known_bad(db: &PgPool, shas: &[&str]) -> Result<(), ApiError> {
    for sha in shas {
        if let Some(why) = moderate::sealed_refusal(false, moderate::known_bad(db, sha).await?) {
            return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, why));
        }
    }
    Ok(())
}

fn upload<'a>(kind: UploadKind, me: Uuid, ip: Option<&'a str>, mime: &'a str, sha: &'a str) -> moderate::Upload<'a> {
    moderate::Upload { kind, who: Some(me), ip, mime, key: None, sha: Some(sha) }
}

fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?.into_dimensions().ok()
}

fn too_big_words(kind: BlobKind) -> &'static str {
    match kind {
        BlobKind::Image | BlobKind::Preview | BlobKind::Poster => "picture too big. 10 mb at most",
        BlobKind::Video => "video too big. 10 mb at most",
        BlobKind::Audio => "voice message too big. 2 mb at most",
    }
}

fn body_of(kind: BlobKind, body: Result<Bytes, BytesRejection>) -> Result<Bytes, ApiError> {
    let body = match body {
        Ok(body) => body,
        Err(BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_))) => {
            return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, too_big_words(kind)));
        }
        Err(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body")),
    };
    let cap = match kind {
        BlobKind::Image | BlobKind::Poster => chat_images::MAX_SOURCE_BYTES,
        BlobKind::Video => MAX_CHECK_BODY,
        BlobKind::Audio => chat_audio::MAX_BYTES + CHECK_SLACK,
        BlobKind::Preview => unfurl::IMAGE_CAP,
    };
    if body.len() > cap {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, too_big_words(kind)));
    }
    Ok(body)
}

#[derive(Deserialize)]
struct CheckQuery {
    kind: Option<String>,
    place: String,
}

async fn check(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, q: Result<Query<CheckQuery>, QueryRejection>, body: Result<Bytes, BytesRejection>) -> Result<Response, ApiError> {
    let me = shield::gate(&s, me, s.shield.media)?;
    let Query(q) = q?;
    let kind = q.kind.as_deref().and_then(BlobKind::checked_by_query).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "bad kind"))?;
    checked(&s, &me, &headers, kind, &q.place, body).await
}

async fn check_video(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, q: Result<Query<CheckQuery>, QueryRejection>, body: Result<Bytes, BytesRejection>) -> Result<Response, ApiError> {
    let me = shield::gate(&s, me, s.shield.media)?;
    let Query(q) = q?;
    checked(&s, &me, &headers, BlobKind::Video, &q.place, body).await
}

async fn checked(s: &AppState, me: &Account, headers: &HeaderMap, kind: BlobKind, place: &str, body: Result<Bytes, BytesRejection>) -> Result<Response, ApiError> {
    let signer = s.shield.signer.as_ref().ok_or_else(shield::not_found)?;
    let body = body_of(kind, body)?;
    let len = body.len();
    let place = resolve_place(s, me, place).await?;
    let ip = crate::ratelimit::forwarded_ip(headers);
    let made = make(s, me, ip.as_deref(), kind, body).await;
    match made {
        Ok((main, poster, meta)) => {
            let mut parts = Vec::with_capacity(5);
            let token = ticket(s, signer, me.id, &place, &main).await?;
            let verdict = if !main.passed.checked {
                "unchecked"
            } else if main.passed.nsfw || main.passed.graphic {
                "flagged"
            } else {
                "clean"
            };
            log::info!("shield media check: {} {} bytes, {verdict}", kind.word(), len);
            parts.push(Part { name: "file", mime: Some(main.mime), body: main.bytes });
            parts.push(Part { name: "token", mime: None, body: token.into_bytes() });
            parts.push(Part { name: "meta", mime: None, body: meta.to_string().into_bytes() });
            if let Some(poster) = poster {
                let poster_token = ticket(s, signer, me.id, &place, &poster).await?;
                parts.push(Part { name: "poster", mime: Some(poster.mime), body: poster.bytes });
                parts.push(Part { name: "poster_token", mime: None, body: poster_token.into_bytes() });
            }
            Ok(multipart(parts))
        }
        Err(e) => {
            log::info!("shield media check: {} {} bytes, refused ({})", kind.word(), len, e.status().as_u16());
            Err(e)
        }
    }
}

async fn make(s: &AppState, me: &Account, ip: Option<&str>, kind: BlobKind, body: Bytes) -> Result<(Checked, Option<Checked>, Value), ApiError> {
    match kind {
        BlobKind::Image | BlobKind::Poster => {
            let stored = chat_images::processed(s, me, body).await?;
            let sha = media::sha256_hex(&stored.bytes);
            refuse_known_bad(&s.db, &[&sha]).await?;
            let passed = moderate::check(s, upload(UploadKind::ShieldImage, me.id, ip, crate::pictures::WEBP, &sha), &stored.bytes).await?;
            let size = dimensions(&stored.bytes);
            let meta = json!({ "w": size.map(|(w, _)| w), "h": size.map(|(_, h)| h) });
            Ok((Checked { kind: BlobKind::Image, mime: crate::pictures::WEBP, bytes: stored.bytes, sha, passed }, None, meta))
        }
        BlobKind::Video => {
            let ready = chat_videos::processed(s, me, body).await?;
            let poster_sha = media::sha256_hex(&ready.poster);
            let video_sha = media::sha256_hex(&ready.video);
            refuse_known_bad(&s.db, &[&poster_sha, &video_sha]).await?;
            let passed = moderate::check_frames(s, upload(UploadKind::ShieldPoster, me.id, ip, crate::pictures::WEBP, &poster_sha), &ready.poster, ready.frames).await?;
            let meta = json!({ "w": ready.size.map(|(w, _)| w), "h": ready.size.map(|(_, h)| h), "duration_ms": ready.duration_ms });
            let poster = Checked { kind: BlobKind::Poster, mime: crate::pictures::WEBP, bytes: ready.poster, sha: poster_sha, passed };
            Ok((Checked { kind: BlobKind::Video, mime: ready.mime, bytes: ready.video, sha: video_sha, passed }, Some(poster), meta))
        }
        BlobKind::Audio => {
            let ready = chat_audio::processed(s, me, body).await?;
            let sha = media::sha256_hex(&ready.audio);
            let meta = json!({ "duration_ms": ready.duration_ms });
            Ok((Checked { kind: BlobKind::Audio, mime: ready.mime, bytes: ready.audio, sha, passed: moderate::Passed::default() }, None, meta))
        }
        BlobKind::Preview => {
            crate::auth::limit(s, &format!("rl:unfurl:{}", me.id), MINUTE_SECS, PREVIEW_PER_MINUTE, "slow down").await?;
            let shrunk = unfurl::shrink_upload(body.to_vec()).await.ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "not a picture"))?;
            let (checked, meta) = preview(s, me, ip, shrunk).await?;
            Ok((checked, None, meta))
        }
    }
}

async fn preview(s: &AppState, me: &Account, ip: Option<&str>, shrunk: unfurl::Shrunk) -> Result<(Checked, Value), ApiError> {
    let sha = media::sha256_hex(&shrunk.bytes);
    refuse_known_bad(&s.db, &[&sha]).await?;
    let passed = moderate::check(s, upload(UploadKind::ShieldPreview, me.id, ip, shrunk.mime, &sha), &shrunk.bytes).await?;
    let meta = json!({ "w": shrunk.width, "h": shrunk.height });
    Ok((Checked { kind: BlobKind::Preview, mime: shrunk.mime, bytes: shrunk.bytes, sha, passed }, meta))
}

#[derive(Deserialize)]
struct BlobQuery {
    id: String,
    token: String,
}

async fn put_blob(State(s): State<AppState>, Me(me): Me, q: Result<Query<BlobQuery>, QueryRejection>, body: Result<Bytes, BytesRejection>) -> Result<Response, ApiError> {
    let me = shield::gate(&s, me, s.shield.media)?;
    let Query(q) = q?;
    let id = Uuid::parse_str(q.id.trim()).ok().filter(|id| !id.is_nil()).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "bad id"))?;
    let tid = q.token.trim();
    if B64U.decode(tid).map(|t| t.len()) != Ok(16) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, NO_TICKET));
    }
    let body = match body {
        Ok(body) => body,
        Err(BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_))) => return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, WRONG_SIZE)),
        Err(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body")),
    };
    let raw: Option<String> = redis::cmd("GETDEL").arg(ticket_key(tid)).query_async(&mut s.redis.clone()).await?;
    let t: Ticket = raw.and_then(|r| serde_json::from_str(&r).ok()).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, NO_TICKET))?;
    if t.uploader != me.id {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "not your upload"));
    }
    if !size_ok(body.len(), t.bytes) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, WRONG_SIZE));
    }
    let (spent, ttl): (i64, i64) = redis::pipe()
        .atomic()
        .incr(format!("rl:shieldbytes:{}", me.id), body.len() as i64)
        .cmd("EXPIRE").arg(format!("rl:shieldbytes:{}", me.id)).arg(HOUR_SECS).arg("NX").ignore()
        .cmd("TTL").arg(format!("rl:shieldbytes:{}", me.id))
        .query_async(&mut s.redis.clone())
        .await?;
    if spent > BYTES_PER_HOUR {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too many uploads, slow down").retry_after(if ttl > 0 { ttl } else { HOUR_SECS }));
    }
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM shield_blobs WHERE id = $1) OR EXISTS (SELECT 1 FROM shield_blobs_gone WHERE id = $1) OR EXISTS (SELECT 1 FROM media_removed WHERE id = $1)",
    )
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    if taken {
        return Err(ApiError::new(StatusCode::CONFLICT, "id taken"));
    }
    if !still_valid(&s.db, me.id, &t.place).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "you can't send media here anymore"));
    }
    let (place_kind, a, b, group) = match &t.place {
        Place::Dm { a, b } => ("dm", Some(*a), Some(*b), None),
        Place::Group { name, .. } => ("group", None, None, Some(name.as_str())),
    };
    let inserted = sqlx::query(
        "INSERT INTO shield_blobs (id, kind, bytes, created_by, token_id, place_kind, place_dm_a, place_dm_b, place_group) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(id)
    .bind(&t.kind)
    .bind(body.len() as i32)
    .bind(me.id)
    .bind(tid)
    .bind(place_kind)
    .bind(a)
    .bind(b)
    .bind(group)
    .execute(&s.db)
    .await;
    match inserted {
        Ok(_) => {}
        Err(e) if crate::unique_violation(&e) => return Err(ApiError::new(StatusCode::CONFLICT, "id taken")),
        Err(e) => return Err(e.into()),
    }
    if let Err(e) = s3::put(&s.s3, &blob_key(id), &body, OCTET).await {
        let _ = sqlx::query("DELETE FROM shield_blobs WHERE id = $1").bind(id).execute(&s.db).await;
        log::warn!("shield blob {id}: {e}");
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not save the file"));
    }
    log::info!("shield blob: {} {} bytes", t.kind, body.len());
    Ok(no_store((StatusCode::CREATED, Json(json!({ "id": id }))).into_response()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BlobRow {
    pub(crate) created_by: Option<Uuid>,
    pub(crate) posted: bool,
    pub(crate) dm: Option<(Uuid, Uuid)>,
    pub(crate) member: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BlobAccess {
    Allowed,
    LogIn,
    Refused,
}

pub(crate) fn blob_access(viewer: Option<Uuid>, row: &BlobRow) -> BlobAccess {
    let Some(viewer) = viewer else { return BlobAccess::LogIn };
    if row.created_by == Some(viewer) {
        return BlobAccess::Allowed;
    }
    if !row.posted {
        return BlobAccess::Refused;
    }
    let allowed = match row.dm {
        Some((a, b)) => viewer == a || viewer == b,
        None => row.member,
    };
    if allowed {
        BlobAccess::Allowed
    } else {
        BlobAccess::Refused
    }
}

pub(crate) fn blob_headers(h: &mut HeaderMap) {
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(OCTET));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(media::PRIVATE_CACHE));
    h.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
}

async fn gone_or_missing(db: &PgPool, id: Uuid) -> ApiError {
    let removed: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM media_removed WHERE id = $1)").bind(id).fetch_one(db).await.unwrap_or(false);
    if removed {
        ApiError::new(StatusCode::GONE, "removed")
    } else {
        ApiError::new(StatusCode::NOT_FOUND, "no such file")
    }
}

type BlobTuple = (Option<Uuid>, bool, String, Option<Uuid>, Option<Uuid>, bool);

async fn get_blob(State(s): State<AppState>, Me(me): Me, Path(id): Path<String>) -> Result<Response, ApiError> {
    let viewer = me.as_ref().map(|m| m.id);
    if viewer.is_none() {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "log in to see this"));
    }
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such file"));
    };
    let row: Option<BlobTuple> = sqlx::query_as(
        "SELECT b.created_by, b.posted_at IS NOT NULL, b.place_kind, b.place_dm_a, b.place_dm_b,
                (b.place_kind = 'group' AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = $2 AND m.group_name = b.place_group))
         FROM shield_blobs b WHERE b.id = $1",
    )
    .bind(id)
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    let Some((created_by, posted, place_kind, a, b, member)) = row else {
        return Err(gone_or_missing(&s.db, id).await);
    };
    let dm = match (place_kind.as_str(), a, b) {
        ("dm", Some(a), Some(b)) => Some((a, b)),
        _ => None,
    };
    match blob_access(viewer, &BlobRow { created_by, posted, dm, member }) {
        BlobAccess::Allowed => {}
        BlobAccess::LogIn => return Err(ApiError::new(StatusCode::UNAUTHORIZED, "log in to see this")),
        BlobAccess::Refused => return Err(ApiError::new(StatusCode::FORBIDDEN, "not yours to see")),
    }
    let bytes = match s3::get(&s.s3, &blob_key(id)).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Err(ApiError::new(StatusCode::NOT_FOUND, "no such file")),
        Err(e) => {
            log::warn!("shield blob {id}: {e}");
            return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not load the file"));
        }
    };
    let mut r = bytes.into_response();
    blob_headers(r.headers_mut());
    Ok(r)
}

async fn take_down(State(s): State<AppState>, Me(me): Me, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let me = chat_images::admin(&s, me)?;
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad id"));
    };
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM shield_blobs WHERE id = $1)").bind(id).fetch_one(&s.db).await?;
    if !exists {
        return Err(gone_or_missing(&s.db, id).await);
    }
    if let Err(e) = s3::delete(&s.s3, &blob_key(id)).await {
        log::warn!("{}: take down shield blob {id}: {e}", me.name);
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not delete the file"));
    }
    sqlx::query("INSERT INTO media_removed (id, kind, removed_by) VALUES ($1, 'shield', $2) ON CONFLICT (id) DO NOTHING").bind(id).bind(me.id).execute(&s.db).await?;
    sqlx::query("DELETE FROM shield_blobs WHERE id = $1").bind(id).execute(&s.db).await?;
    sqlx::query("DELETE FROM shield_blobs_gone WHERE id = $1").bind(id).execute(&s.db).await?;
    log::info!("{}: took down shield blob {id}", me.name);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct UnfurlBody {
    url: String,
    place: String,
}

async fn unfurl_card(State(s): State<AppState>, Me(me): Me, body: Result<Json<UnfurlBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = shield::gate(&s, me, s.shield.unfurl)?;
    let Json(body) = body?;
    let place = resolve_place(&s, &me, &body.place).await?;
    let url = crate::ssrf::check_url(body.url.trim()).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "bad link"))?;
    let host = url.host_str().unwrap_or("?").to_owned();
    let none = || no_store(StatusCode::NO_CONTENT.into_response());
    if crate::og::plays_inline(&url) {
        return Ok(none());
    }
    let Some(page) = unfurl::page_for(&s, me.id, &url).await else {
        log::info!("shield unfurl: {host} no page");
        return Ok(none());
    };
    if page.title.is_none() && page.description.is_none() {
        log::info!("shield unfurl: {host} no card");
        return Ok(none());
    }
    let card = json!({ "url": url.to_string(), "site": page.site, "title": page.title, "description": page.description, "color": page.color });
    let mut parts = vec![Part { name: "card", mime: None, body: card.to_string().into_bytes() }];
    if let (Some(raw), Some(signer)) = (page.image.as_deref(), s.shield.signer.as_ref()) {
        if let Some(shrunk) = unfurl::fetch_shrunk(raw).await {
            match preview(&s, &me, None, shrunk).await {
                Ok((checked, _)) => {
                    let token = ticket(&s, signer, me.id, &place, &checked).await?;
                    parts.push(Part { name: "image", mime: Some(checked.mime), body: checked.bytes });
                    parts.push(Part { name: "image_token", mime: None, body: token.into_bytes() });
                }
                Err(e) => log::info!("shield unfurl: {host} picture refused ({})", e.status().as_u16()),
            }
        }
    }
    log::info!("shield unfurl: {host} card, {} picture", if parts.len() > 1 { "with" } else { "no" });
    Ok(multipart(parts))
}

pub(crate) async fn sweep(s: AppState) {
    let start = tokio::time::Instant::now() + SWEEP_EVERY;
    let mut tick = tokio::time::interval_at(start, SWEEP_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        if !lease(&s).await {
            continue;
        }
        match sweep_once(&s).await {
            Ok((0, 0)) => {}
            Ok((stale, gone)) => log::info!("shield sweep: {stale} unposted blobs, {gone} objects deleted"),
            Err(e) => log::warn!("shield sweep: {e}"),
        }
    }
}

async fn lease(s: &AppState) -> bool {
    let got: Result<Option<String>, _> = redis::cmd("SET")
        .arg(SWEEP_LEASE)
        .arg(Uuid::from_u128(rand::random()).simple().to_string())
        .arg("NX")
        .arg("EX")
        .arg(SWEEP_LEASE_SECS)
        .query_async(&mut s.redis.clone())
        .await;
    match got {
        Ok(got) => got.is_some(),
        Err(e) => {
            log::warn!("shield sweep: {e}");
            false
        }
    }
}

pub(crate) async fn sweep_once(s: &AppState) -> Result<(u64, usize), sqlx::Error> {
    let mut stale = 0;
    for _ in 0..SWEEP_ROUNDS {
        let n = drop_unposted(&s.db, UNPOSTED_SECS).await?;
        stale += n;
        if n < SWEEP_BATCH as u64 {
            break;
        }
    }
    for _ in 0..SWEEP_ROUNDS {
        let n = drop_orphans(&s.db).await?;
        stale += n;
        if n < SWEEP_BATCH as u64 {
            break;
        }
    }
    let mut gone = 0;
    for _ in 0..SWEEP_ROUNDS {
        let (claimed, done) = drain_gone(s).await?;
        gone += done;
        if claimed < SWEEP_BATCH as usize || done == 0 {
            break;
        }
    }
    Ok((stale, gone))
}

pub(crate) async fn drop_unposted(db: &PgPool, older_than_secs: i64) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "DELETE FROM shield_blobs WHERE posted_at IS NULL AND id IN (
            SELECT id FROM shield_blobs WHERE posted_at IS NULL AND created_at < now() - make_interval(secs => $1)
            ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED
         )",
    )
    .bind(older_than_secs as f64)
    .bind(SWEEP_BATCH)
    .execute(db)
    .await?
    .rows_affected())
}

pub(crate) async fn drop_orphans(db: &PgPool) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "DELETE FROM shield_blobs WHERE id IN (
            SELECT id FROM shield_blobs WHERE posted_at IS NOT NULL AND dm_id IS NULL AND line_id IS NULL
            ORDER BY posted_at LIMIT $1 FOR UPDATE SKIP LOCKED
         )",
    )
    .bind(SWEEP_BATCH)
    .execute(db)
    .await?
    .rows_affected())
}

async fn drain_gone(s: &AppState) -> Result<(usize, usize), sqlx::Error> {
    let mut tx = s.db.begin().await?;
    let claimed = claim_gone(&mut tx, SWEEP_BATCH).await?;
    let n = claimed.len();
    let done = delete_objects(s, claimed).await;
    sqlx::query("DELETE FROM shield_blobs_gone WHERE id = ANY($1)").bind(&done).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok((n, done.len()))
}

pub(crate) async fn claim_gone(tx: &mut Transaction<'_, Postgres>, limit: i64) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT g.id FROM shield_blobs_gone g WHERE NOT EXISTS (SELECT 1 FROM shield_blobs b WHERE b.id = g.id)
         ORDER BY g.gone_at LIMIT $1 FOR UPDATE OF g SKIP LOCKED",
    )
    .bind(limit)
    .fetch_all(&mut **tx)
    .await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/shield/media/check", post(check).layer(DefaultBodyLimit::max(MAX_CHECK_BODY)))
        .route("/api/shield/media/check/video", post(check_video).layer(DefaultBodyLimit::max(MAX_CHECK_BODY)))
        .route("/api/shield/blobs", post(put_blob).layer(DefaultBodyLimit::max(MAX_BLOB_BODY)))
        .route("/api/shield/blobs/{id}", get(get_blob).delete(take_down))
        .route("/api/shield/unfurl", post(unfurl_card))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::SigningKey;

    fn signer() -> Signer {
        Signer(SigningKey::from_bytes(&[5u8; 32]))
    }

    fn alice() -> Uuid {
        Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap()
    }

    fn bob() -> Uuid {
        Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap()
    }

    fn carol() -> Uuid {
        Uuid::parse_str("33333333-3333-4333-8333-333333333333").unwrap()
    }

    fn claims(k: &Signer) -> Claims {
        Claims {
            v: 1,
            tid: B64U.encode([1u8; 16]),
            kind: "image".into(),
            sha256: "ab".repeat(32),
            mime: "image/webp".into(),
            bytes: 1234,
            place: Place::dm(bob(), alice()).claim(),
            uploader: alice().to_string(),
            nsfw: true,
            graphic: false,
            checked: true,
            iat: 1767225600,
            mkid: B64U.encode(k.mkid()),
        }
    }

    fn keys(k: &Signer) -> Vec<(String, [u8; 32])> {
        vec![(B64U.encode(k.mkid()), k.pk())]
    }

    #[test]
    fn a_dm_place_is_the_ordered_pair() {
        assert_eq!(Place::dm(bob(), alice()), Place::dm(alice(), bob()));
        assert_eq!(Place::dm(bob(), alice()).claim(), format!("dm:{}:{}", alice(), bob()));
        let g = Place::Group { name: "g".into(), shield_id: carol() };
        assert_eq!(g.claim(), format!("group:{}", carol()));
    }

    #[test]
    fn a_signed_token_verifies_and_carries_its_claims() {
        let k = signer();
        let c = claims(&k);
        let token = sign(&k, &c);
        let place = Place::dm(alice(), bob()).claim();
        let got = verify(&token, &keys(&k), &place, &alice().to_string(), &c.sha256).unwrap();
        assert_eq!(got, c);
        let (payload, _) = token.split_once('.').unwrap();
        let raw: Value = serde_json::from_slice(&B64U.decode(payload).unwrap()).unwrap();
        assert_eq!(raw["nsfw"], json!(true));
        assert_eq!(raw["place"], json!(place));
    }

    #[test]
    fn a_token_for_another_place_uploader_or_sha_is_refused() {
        let k = signer();
        let c = claims(&k);
        let token = sign(&k, &c);
        let place = Place::dm(alice(), bob()).claim();
        let other_place = Place::dm(alice(), carol()).claim();
        assert_eq!(verify(&token, &keys(&k), &other_place, &alice().to_string(), &c.sha256), Err(TokenRefusal::WrongPlace));
        assert_eq!(verify(&token, &keys(&k), &place, &bob().to_string(), &c.sha256), Err(TokenRefusal::WrongUploader));
        assert_eq!(verify(&token, &keys(&k), &place, &alice().to_string(), &"cd".repeat(32)), Err(TokenRefusal::WrongSha));
    }

    #[test]
    fn a_token_under_an_unknown_key_or_with_changed_claims_is_refused() {
        let k = signer();
        let c = claims(&k);
        let token = sign(&k, &c);
        let place = c.place.clone();
        let uploader = c.uploader.clone();
        let other = Signer(SigningKey::from_bytes(&[6u8; 32]));
        assert_eq!(verify(&token, &keys(&other), &place, &uploader, &c.sha256), Err(TokenRefusal::UnknownKey));
        let mut forged = c.clone();
        forged.nsfw = false;
        let forged_payload = B64U.encode(serde_json::to_vec(&forged).unwrap());
        let (_, sig) = token.split_once('.').unwrap();
        assert_eq!(verify(&format!("{forged_payload}.{sig}"), &keys(&k), &place, &uploader, &c.sha256), Err(TokenRefusal::BadSignature));
        let mut swapped_mkid = c.clone();
        swapped_mkid.mkid = B64U.encode(other.mkid());
        let by_other = sign(&k, &swapped_mkid);
        let both = vec![keys(&k)[0].clone(), keys(&other)[0].clone()];
        assert_eq!(verify(&by_other, &both, &place, &uploader, &c.sha256), Err(TokenRefusal::BadSignature));
        assert_eq!(verify("nonsense", &keys(&k), &place, &uploader, &c.sha256), Err(TokenRefusal::Malformed));
    }

    #[test]
    fn the_signature_covers_the_label_and_the_payload() {
        let k = signer();
        let c = claims(&k);
        let token = sign(&k, &c);
        let (payload, sig) = token.split_once('.').unwrap();
        let mut msg = b"nodentity/shield/v1/modtoken".to_vec();
        msg.push(0);
        msg.extend_from_slice(payload.as_bytes());
        let sig: [u8; 64] = B64U.decode(sig).unwrap().try_into().unwrap();
        let vk = ed25519_dalek::VerifyingKey::from_bytes(&k.pk()).unwrap();
        assert!(vk.verify_strict(&msg, &ed25519_dalek::Signature::from_bytes(&sig)).is_ok());
    }

    #[test]
    fn a_blob_is_its_plaintext_plus_the_tag() {
        assert!(size_ok(1250, 1234));
        assert!(!size_ok(1234, 1234));
        assert!(!size_ok(1251, 1234));
        assert!(!size_ok(0, 0));
        assert_eq!(blob_key(alice()), format!("shield/{}", alice()));
    }

    #[test]
    fn blob_ids_are_unique_uuids_and_at_most_fourteen() {
        let ids: Vec<String> = (0..14).map(|i| Uuid::from_u128(i + 1).to_string()).collect();
        assert_eq!(blob_ids(&ids).unwrap().len(), 14);
        let mut fifteen = ids.clone();
        fifteen.push(Uuid::from_u128(99).to_string());
        assert_eq!(blob_ids(&fifteen).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert!(blob_ids(&[ids[0].clone(), ids[0].clone()]).is_err());
        assert!(blob_ids(&["x".into()]).is_err());
        assert!(blob_ids(&[]).unwrap().is_empty());
    }

    #[test]
    fn the_blob_access_matrix() {
        let (a, b) = (alice().min(bob()), alice().max(bob()));
        let unposted = BlobRow { created_by: Some(alice()), posted: false, dm: Some((a, b)), member: false };
        assert_eq!(blob_access(Some(alice()), &unposted), BlobAccess::Allowed);
        assert_eq!(blob_access(Some(bob()), &unposted), BlobAccess::Refused);
        assert_eq!(blob_access(None, &unposted), BlobAccess::LogIn);
        let posted = BlobRow { posted: true, ..unposted.clone() };
        assert_eq!(blob_access(Some(alice()), &posted), BlobAccess::Allowed);
        assert_eq!(blob_access(Some(bob()), &posted), BlobAccess::Allowed);
        assert_eq!(blob_access(Some(carol()), &posted), BlobAccess::Refused);
        assert_eq!(blob_access(None, &posted), BlobAccess::LogIn);
        let gone_uploader = BlobRow { created_by: None, ..posted.clone() };
        assert_eq!(blob_access(Some(bob()), &gone_uploader), BlobAccess::Allowed);
        let group = BlobRow { created_by: Some(alice()), posted: true, dm: None, member: true };
        assert_eq!(blob_access(Some(carol()), &group), BlobAccess::Allowed);
        let left = BlobRow { member: false, ..group.clone() };
        assert_eq!(blob_access(Some(carol()), &left), BlobAccess::Refused);
        assert_eq!(blob_access(Some(alice()), &left), BlobAccess::Allowed);
    }

    #[test]
    fn blob_headers_are_private_and_inert() {
        let mut h = HeaderMap::new();
        blob_headers(&mut h);
        assert_eq!(h[header::CONTENT_TYPE], "application/octet-stream");
        assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h[header::CONTENT_DISPOSITION], "attachment");
        assert_eq!(h[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(h["cross-origin-resource-policy"], "same-origin");
    }

    #[test]
    fn a_ticket_keeps_its_place() {
        let t = Ticket { uploader: alice(), kind: "video".into(), bytes: 10, place: Place::Group { name: "g".into(), shield_id: carol() } };
        let raw = serde_json::to_string(&t).unwrap();
        assert_eq!(serde_json::from_str::<Ticket>(&raw).unwrap(), t);
        assert!(!raw.contains("sha"));
    }

    #[test]
    fn only_image_audio_and_preview_are_checked_by_query() {
        assert_eq!(BlobKind::checked_by_query("image"), Some(BlobKind::Image));
        assert_eq!(BlobKind::checked_by_query("audio"), Some(BlobKind::Audio));
        assert_eq!(BlobKind::checked_by_query("preview"), Some(BlobKind::Preview));
        assert_eq!(BlobKind::checked_by_query("video"), None);
        assert_eq!(BlobKind::checked_by_query("poster"), None);
    }

    #[tokio::test]
    async fn the_check_answer_is_multipart_and_never_cached() {
        let r = multipart(vec![
            Part { name: "file", mime: Some("image/webp"), body: vec![1, 2, 3] },
            Part { name: "token", mime: None, body: b"t.s".to_vec() },
        ]);
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        let ct = r.headers()[header::CONTENT_TYPE].to_str().unwrap().to_owned();
        let boundary = ct.strip_prefix("multipart/form-data; boundary=").unwrap().to_owned();
        let body = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"file\"; filename=\"file\"\r\nContent-Type: image/webp"));
        assert!(text.contains("name=\"token\"\r\n\r\nt.s\r\n"));
        assert!(text.ends_with(&format!("--{boundary}--\r\n")));
    }
}
