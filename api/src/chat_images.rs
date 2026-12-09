use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody};
use axum::extract::{DefaultBodyLimit, OriginalUri, Path, Query, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::auth::Me;
use crate::media::{self, Kind};
use crate::moderate::{self, UploadKind};
use crate::pictures::{self, Fit};
use crate::s3;
use crate::{ApiError, ApiResult, AppState};

const MAX_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_SOURCE_BYTES: usize = 10 * 1024 * 1024;
const STILL_QUALITIES: [f32; 4] = [82.0, 70.0, 55.0, 40.0];
const STILL_TOO_BIG: &str = "picture too big. 10 mb at most";
const STILL_STORED_TOO_BIG: &str = "picture too big. 1 mb at most once it is a webp";
const MAX_ANIMATED_BYTES: usize = 4 * 1024 * 1024;
const MAX_STORED_ANIMATED_BYTES: usize = 1024 * 1024;
const FIT: Fit = Fit::Within(640, 240);
const RATE_PER_WINDOW: i64 = 30;
const RATE_WINDOW_SECS: i64 = 600;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/chat-images", post(upload))
        .route("/api/chat-images/{id}", get(show).delete(take_down))
        .layer(DefaultBodyLimit::max(MAX_SOURCE_BYTES.max(MAX_ANIMATED_BYTES)))
}

async fn upload(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, body: Result<Bytes, BytesRejection>) -> ApiResult {
    let me = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "log in to send a picture"))?;
    let body = match body {
        Ok(body) => body,
        Err(BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_))) => {
            return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, STILL_TOO_BIG));
        }
        Err(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body")),
    };
    let stored = processed(&s, &me, body).await?;
    let id = store(&s, &me, UploadKind::ChatImage, pictures::WEBP, &stored.bytes, crate::ratelimit::forwarded_ip(&headers).as_deref()).await?;
    Ok(Json(json!({ "id": id })))
}

pub(crate) async fn processed(s: &AppState, me: &crate::auth::Account, body: Bytes) -> Result<pictures::Stored, ApiError> {
    if body.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "empty picture"));
    }
    if pictures::format_of(&body).is_none() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, if pictures::is_heic(&body) { pictures::HEIC } else { "not a picture" }));
    }
    let animated = moderate::is_animated(&body);
    too_big(animated, body.len())?;
    crate::auth::limit(s, &format!("rl:chatimg:{}", me.id), RATE_WINDOW_SECS, RATE_PER_WINDOW, "slow down").await?;
    let stored = match tokio::task::spawn_blocking(move || if animated { pictures::to_webp(&body, FIT).map(Ok) } else { still_webp(&body) }).await {
        Ok(Ok(Ok(stored))) => stored,
        Ok(Ok(Err(()))) => return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, STILL_STORED_TOO_BIG)),
        Ok(Err(why)) => return Err(ApiError::new(StatusCode::BAD_REQUEST, why)),
        Err(_) => return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not read the picture")),
    };
    if stored.animated && stored.bytes.len() > MAX_STORED_ANIMATED_BYTES {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "animation too big. 1 mb at most once it is a webp"));
    }
    Ok(stored)
}

fn still_webp(body: &[u8]) -> Result<Result<pictures::Stored, ()>, &'static str> {
    let format = pictures::format_of(body).ok_or(pictures::NOT_A_PICTURE)?;
    let img = pictures::decode_still(body, format)?;
    if format == pictures::Format::WebP && body.len() <= MAX_BYTES {
        return Ok(Ok(pictures::Stored { bytes: body.to_vec(), animated: false }));
    }
    for quality in STILL_QUALITIES {
        let bytes = pictures::encode_still_at(&img, quality)?;
        if fits_stored(bytes.len()) {
            return Ok(Ok(pictures::Stored { bytes, animated: false }));
        }
    }
    Ok(Err(()))
}

fn fits_stored(len: usize) -> bool {
    len <= MAX_BYTES
}

fn too_big(animated: bool, len: usize) -> Result<(), ApiError> {
    match (animated, len) {
        (false, n) if n > MAX_SOURCE_BYTES => Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, STILL_TOO_BIG)),
        (true, n) if n > MAX_ANIMATED_BYTES => Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "animation too big. 4 mb at most")),
        _ => Ok(()),
    }
}

pub(crate) async fn store(s: &AppState, me: &crate::auth::Account, kind: UploadKind, mime: &str, body: &[u8], ip: Option<&str>) -> Result<Uuid, ApiError> {
    let sha = media::sha256_hex(body);
    let passed = moderate::check(s, moderate::Upload { kind, who: Some(me.id), ip, mime, key: None, sha: Some(&sha) }, body).await?;
    store_checked(s, me, mime, body, &sha, ip, passed).await
}

pub(crate) async fn store_checked(s: &AppState, me: &crate::auth::Account, mime: &str, body: &[u8], sha: &str, ip: Option<&str>, passed: moderate::Passed) -> Result<Uuid, ApiError> {
    let id: Uuid = match sqlx::query_scalar(
        "INSERT INTO chat_images (id, mime, created_by, sha256, uploader_ip, nsfw, graphic, moderated) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(mime)
    .bind(me.id)
    .bind(sha)
    .bind(ip)
    .bind(passed.nsfw)
    .bind(passed.graphic)
    .bind(passed.checked)
    .fetch_one(&s.db)
    .await
    {
        Ok(id) => id,
        Err(e) => {
            log::warn!("{}: chat picture row: {e}", me.name);
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not save the picture"));
        }
    };
    if let Err(e) = s3::put(&s.s3, &key_of(id, mime), body, mime).await {
        let _ = sqlx::query("DELETE FROM chat_images WHERE id = $1").bind(id).execute(&s.db).await;
        log::warn!("{}: chat picture: {e}", me.name);
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not save the picture"));
    }
    moderate::set_key(&s.db, passed.row, &key_of(id, mime)).await;
    Ok(id)
}

#[derive(Deserialize, Default)]
struct ShowQuery {
    show: Option<String>,
}

const SENSITIVE: &str = "sensitive";

pub(crate) type ShownFacts = (String, bool, bool, Option<Uuid>, bool, Option<bool>);

pub(crate) async fn shown_facts(db: &sqlx::PgPool, id: Uuid) -> Result<Option<ShownFacts>, sqlx::Error> {
    sqlx::query_as(
        "SELECT i.mime, i.nsfw, i.graphic, i.created_by, i.posted_kind IS NOT DISTINCT FROM 'group',
                (SELECT g.adult_content FROM groups g WHERE g.name = i.posted_group)
         FROM chat_images i WHERE i.id = $1",
    )
    .bind(id)
    .fetch_optional(db)
    .await
}

async fn show(State(s): State<AppState>, Me(me): Me, OriginalUri(uri): OriginalUri, Path(id): Path<String>, RawQuery(raw): RawQuery, q: Result<Query<ShowQuery>, axum::extract::rejection::QueryRejection>) -> Result<Response, ApiError> {
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad picture"));
    };
    let viewer = me.map(|m| m.id);
    let Some(access) = media::access(&s.db, Kind::Image, id, viewer).await? else {
        return Err(media::missing(&s.db, Kind::Image, id).await);
    };
    if let Some(no) = media::refused(&access) {
        return Err(no);
    }
    let Some((mime, nsfw, graphic, by, in_group, adult_now)) = shown_facts(&s.db, id).await? else {
        return Err(media::missing(&s.db, Kind::Image, id).await);
    };
    let uploader = viewer.is_some() && by == viewer;
    let site_admin = viewer.is_some_and(|v| s.admins.iter().any(|a| a.id == v));
    if moderate::hidden(nsfw, in_group, adult_now.unwrap_or(false), uploader || site_admin) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, moderate::HIDDEN));
    }
    let shown = q.ok().and_then(|Query(q)| q.show).is_some_and(|v| v == "1");
    if (nsfw || graphic) && !shown && !uploader {
        return Err(ApiError::new(StatusCode::CONFLICT, SENSITIVE));
    }
    let bytes = match s3::get(&s.s3, &key_of(id, &mime)).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Err(ApiError::new(StatusCode::NOT_FOUND, "no such picture")),
        Err(e) => {
            log::warn!("chat picture {id}: {e}");
            return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not load the picture"));
        }
    };
    let mut out = HeaderMap::new();
    out.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")));
    media::headers(
        &mut out,
        media::CacheFacts {
            access_public: access == media::Access::Public,
            uploader,
            site_admin,
            nsfw,
            graphic,
            shown,
            in_group,
            adult_context: adult_now.unwrap_or(false),
            extra_query: raw.is_some(),
            canonical_path: media::is_canonical_path(Kind::Image, id, uri.path()),
        },
    );
    Ok((out, bytes).into_response())
}

async fn take_down(State(s): State<AppState>, Me(me): Me, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let me = admin(&s, me)?;
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad picture"));
    };
    let mime: Option<String> = sqlx::query_scalar("SELECT mime FROM chat_images WHERE id = $1").bind(id).fetch_optional(&s.db).await?;
    let Some(mime) = mime else {
        return Err(media::missing(&s.db, Kind::Image, id).await);
    };
    remove(&s, &me, id, &mime).await?;
    log::info!("{}: took down chat picture {id}", me.name);
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn remove(s: &AppState, me: &crate::auth::Account, id: Uuid, mime: &str) -> Result<(), ApiError> {
    let posted: Option<String> = sqlx::query_scalar("SELECT posted_kind FROM chat_images WHERE id = $1").bind(id).fetch_optional(&s.db).await?.flatten();
    let videos: Vec<(Uuid, String, Option<String>)> =
        sqlx::query_as("SELECT id, mime, posted_kind FROM chat_videos WHERE poster = $1").bind(id).fetch_all(&s.db).await?;
    for (video, video_mime, video_posted) in videos {
        crate::chat_videos::remove_without_poster(s, me, video, &video_mime, video_posted.as_deref()).await?;
        log::info!("{}: took down chat video {video} with its poster {id}", me.name);
    }
    if let Err(e) = s3::delete(&s.s3, &key_of(id, mime)).await {
        log::warn!("{}: take down chat picture {id}: {e}", me.name);
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not delete the picture"));
    }
    media::remember_removed(&s.db, Kind::Image, id, me.id).await?;
    sqlx::query("DELETE FROM chat_images WHERE id = $1").bind(id).execute(&s.db).await?;
    if posted.as_deref() == Some("stream") {
        media::purge(Kind::Image, id);
    }
    Ok(())
}

pub(crate) async fn discard(s: &AppState, id: Uuid, mime: &str) {
    if let Err(e) = s3::delete(&s.s3, &key_of(id, mime)).await {
        log::warn!("discard chat picture {id}: {e}");
    }
    let _ = sqlx::query("DELETE FROM chat_images WHERE id = $1").bind(id).execute(&s.db).await;
}

pub(crate) fn admin(s: &AppState, me: Option<crate::auth::Account>) -> Result<crate::auth::Account, ApiError> {
    let me = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not logged in"))?;
    if s.admins.iter().any(|a| a.id == me.id) {
        Ok(me)
    } else {
        Err(ApiError::new(StatusCode::FORBIDDEN, "admins only"))
    }
}

fn key_of(id: Uuid, mime: &str) -> String {
    let ext = if mime == "image/webp" { "webp" } else { "jpg" };
    format!("chat/{id}.{ext}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stills_may_be_sent_up_to_ten_mb_and_animations_up_to_four() {
        assert_eq!(MAX_SOURCE_BYTES, 10 * 1024 * 1024);
        assert!(too_big(false, MAX_SOURCE_BYTES).is_ok());
        assert_eq!(too_big(false, MAX_SOURCE_BYTES + 1).unwrap_err().0, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(too_big(true, MAX_BYTES + 1).is_ok());
        assert!(too_big(true, MAX_ANIMATED_BYTES).is_ok());
        assert_eq!(too_big(true, MAX_ANIMATED_BYTES + 1).unwrap_err().0, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn a_still_is_kept_up_to_one_mb_once_it_is_a_webp() {
        assert_eq!(MAX_BYTES, 1024 * 1024);
        assert!(fits_stored(MAX_BYTES));
        assert!(!fits_stored(MAX_BYTES + 1));
    }

    #[test]
    fn a_small_webp_still_is_kept_as_sent() {
        let img = image::DynamicImage::new_rgb8(64, 48);
        let webp = pictures::encode_still(&img).unwrap();
        assert_eq!(still_webp(&webp).unwrap().unwrap().bytes, webp);
    }

    #[test]
    fn a_still_keeps_its_full_size() {
        let img = image::DynamicImage::new_rgb8(3000, 2000);
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let stored = still_webp(&png).unwrap().unwrap();
        let back = pictures::decode_still(&stored.bytes, pictures::Format::WebP).unwrap();
        assert_eq!((back.width(), back.height()), (3000, 2000));
        assert!(!stored.animated);
    }

    #[test]
    fn old_jpeg_pictures_keep_their_key_and_new_ones_are_webp() {
        let id = Uuid::nil();
        assert_eq!(key_of(id, "image/jpeg"), format!("chat/{id}.jpg"));
        assert_eq!(key_of(id, pictures::WEBP), format!("chat/{id}.webp"));
    }
}
