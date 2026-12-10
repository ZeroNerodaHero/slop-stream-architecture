use std::io::Read as _;
use std::path::{Path as FsPath, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody};
use axum::extract::{DefaultBodyLimit, OriginalUri, Path, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::auth::Me;
use crate::media::{self, Kind};
use crate::pictures::WEBP;
use crate::{chat_images, s3};
use crate::{ApiError, ApiResult, AppState};

const MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_MS: u64 = 30_000;
const SLACK_MS: u64 = 500;
const RATE_PER_WINDOW: i64 = 5;
const RATE_WINDOW_SECS: i64 = 600;
static JOBS: Semaphore = Semaphore::const_new(2);

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/chat-videos", post(upload).layer(DefaultBodyLimit::max(MAX_BYTES)))
        .route("/api/chat-videos/{id}", get(show).delete(take_down))
}

pub(crate) async fn video_of(db: &PgPool, id: &str) -> Result<Option<crate::chat::Video>, sqlx::Error> {
    let Ok(id) = Uuid::parse_str(id) else { return Ok(None) };
    let row: Option<(Option<Uuid>, i32, i32, i32, i32)> =
        sqlx::query_as("SELECT poster, duration_ms, width, height, bytes FROM chat_videos WHERE id = $1").bind(id).fetch_optional(db).await?;
    Ok(row.and_then(|(poster, duration_ms, width, height, bytes)| Some(video_row(id, poster?, duration_ms, width, height, bytes))))
}

pub(crate) fn video_row(id: Uuid, poster: Uuid, duration_ms: i32, width: i32, height: i32, bytes: i32) -> crate::chat::Video {
    let positive = |n: i32| u32::try_from(n).ok().filter(|n| *n > 0);
    crate::chat::Video {
        id: id.to_string(),
        poster: poster.to_string(),
        duration_ms: positive(duration_ms).map(u64::from),
        width: positive(width),
        height: positive(height),
        bytes: positive(bytes).map(u64::from),
    }
}

async fn upload(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, body: Result<Bytes, BytesRejection>) -> ApiResult {
    let me = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "log in to send a video"))?;
    let body = match body {
        Ok(body) => body,
        Err(BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_))) => return Err(too_big()),
        Err(_) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad body")),
    };
    let ready = processed(&s, &me, body).await?;
    let ip = crate::ratelimit::forwarded_ip(&headers);
    let sha = media::sha256_hex(&ready.poster);
    let up = crate::moderate::Upload { kind: crate::moderate::UploadKind::VideoPoster, who: Some(me.id), ip: ip.as_deref(), mime: WEBP, key: None, sha: Some(&sha) };
    let passed = crate::moderate::check_frames(&s, up, &ready.poster, ready.frames).await?;
    let poster = chat_images::store_checked(&s, &me, WEBP, &ready.poster, &sha, ip.as_deref(), passed).await?;
    let id: Uuid = match sqlx::query_scalar(
        "INSERT INTO chat_videos (id, mime, bytes, duration_ms, poster, created_by, sha256, uploader_ip, width, height)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
    )
    .bind(ready.mime)
    .bind(ready.video.len() as i32)
    .bind(ready.duration_ms as i32)
    .bind(poster)
    .bind(me.id)
    .bind(media::sha256_hex(&ready.video))
    .bind(ip.as_deref())
    .bind(ready.size.map_or(0, |(w, _)| w as i32))
    .bind(ready.size.map_or(0, |(_, h)| h as i32))
    .fetch_one(&s.db)
    .await
    {
        Ok(id) => id,
        Err(e) => {
            chat_images::discard(&s, poster, WEBP).await;
            log::warn!("{}: chat video row: {e}", me.name);
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not save the video"));
        }
    };
    if let Err(e) = s3::put(&s.s3, &key_of(id, ready.mime), &ready.video, ready.mime).await {
        let _ = sqlx::query("DELETE FROM chat_videos WHERE id = $1").bind(id).execute(&s.db).await;
        chat_images::discard(&s, poster, WEBP).await;
        log::warn!("{}: chat video: {e}", me.name);
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not save the video"));
    }
    log::info!(
        "{}: chat video {id} ({} bytes in, {} kept, {} ms, {}{})",
        me.name,
        ready.bytes_in,
        ready.video.len(),
        ready.duration_ms,
        ready.mime,
        if ready.encoded { ", encoded again" } else { "" }
    );
    Ok(Json(json!({
        "id": id,
        "poster": poster,
        "duration_ms": ready.duration_ms,
        "width": ready.size.map(|(w, _)| w),
        "height": ready.size.map(|(_, h)| h),
        "bytes": ready.video.len()
    })))
}

pub(crate) async fn processed(s: &AppState, me: &crate::auth::Account, body: Bytes) -> Result<Ready, ApiError> {
    if body.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "empty video"));
    }
    if body.len() > MAX_BYTES {
        return Err(too_big());
    }
    let probe = probe(&body).map_err(|why| ApiError::new(StatusCode::BAD_REQUEST, why))?;
    if probe.duration_ms.is_some_and(|ms| ms > MAX_MS + SLACK_MS) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, TOO_LONG));
    }
    crate::auth::limit(s, &format!("rl:chatvid:{}", me.id), RATE_WINDOW_SECS, RATE_PER_WINDOW, "slow down").await?;
    let ready = {
        let _job = JOBS.acquire().await.map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "try again"))?;
        let mime = probe.mime;
        match tokio::task::spawn_blocking(move || prepare(&body, mime)).await {
            Ok(ready) => ready,
            Err(e) => Err(Failed::Broken(format!("the ffmpeg thread: {e}"))),
        }
    };
    let ready = match ready {
        Ok(ready) => ready,
        Err(Failed::Refused(why)) => return Err(ApiError::new(StatusCode::BAD_REQUEST, why)),
        Err(Failed::Broken(why)) => {
            log::warn!("{}: chat video: {why}", me.name);
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "could not read that video"));
        }
    };
    if ready.video.len() > MAX_BYTES {
        return Err(too_big());
    }
    Ok(ready)
}

fn too_big() -> ApiError {
    ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "video too big. 10 mb at most")
}

async fn show(State(s): State<AppState>, Me(me): Me, OriginalUri(uri): OriginalUri, Path(id): Path<String>, RawQuery(raw): RawQuery, headers: HeaderMap) -> Result<Response, ApiError> {
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad video"));
    };
    let viewer = me.map(|m| m.id);
    let Some(access) = media::access(&s.db, Kind::Video, id, viewer).await? else {
        return Err(media::missing(&s.db, Kind::Video, id).await);
    };
    if let Some(no) = media::refused(&access) {
        return Err(no);
    }
    #[allow(clippy::type_complexity)]
    let row: Option<(String, i32, Option<Uuid>, bool, bool, bool, bool, Option<bool>)> = sqlx::query_as(
        "SELECT v.mime, v.bytes, v.created_by, p.id IS NOT NULL, COALESCE(p.nsfw, false), COALESCE(p.graphic, false), v.posted_kind IS NOT DISTINCT FROM 'group',
                (SELECT g.adult_content FROM groups g WHERE g.name = v.posted_group)
         FROM chat_videos v LEFT JOIN chat_images p ON p.id = v.poster WHERE v.id = $1",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?;
    let Some((mime, len, by, poster_present, nsfw, graphic, in_group, adult_now)) = row else {
        return Err(media::missing(&s.db, Kind::Video, id).await);
    };
    let (nsfw, graphic) = poster_flags(poster_present, nsfw, graphic);
    let uploader = viewer.is_some() && by == viewer;
    let site_admin = viewer.is_some_and(|v| s.admins.iter().any(|a| a.id == v));
    let exempt = uploader || site_admin;
    if crate::moderate::hidden(nsfw, in_group, adult_now.unwrap_or(false), exempt) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, crate::moderate::HIDDEN));
    }
    let len = len.max(0) as u64;
    let key = key_of(id, &mime);
    let mut out = HeaderMap::new();
    out.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")));
    out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    media::headers(
        &mut out,
        media::CacheFacts {
            access_public: access == media::Access::Public,
            uploader,
            site_admin,
            nsfw,
            graphic,
            shown: raw.as_deref().is_some_and(|q| q.split('&').any(|pair| pair == "show=1")),
            in_group,
            adult_context: adult_now.unwrap_or(false),
            extra_query: raw.is_some(),
            canonical_path: media::is_canonical_path(Kind::Video, id, uri.path()),
        },
    );
    let asked = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let range = match range_of(asked, len) {
        Ok(range) => range,
        Err(()) => {
            out.insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{len}")).unwrap_or(HeaderValue::from_static("bytes */0")));
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static(media::PRIVATE_CACHE));
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, out).into_response());
        }
    };
    let got = match range {
        Some((start, end)) => s3::get_range(&s.s3, &key, start, end).await,
        None => s3::get(&s.s3, &key).await,
    };
    let bytes = match got {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Err(ApiError::new(StatusCode::NOT_FOUND, "no such video")),
        Err(e) => {
            log::warn!("chat video {id}: {e}");
            return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not load the video"));
        }
    };
    match range {
        Some((start, _)) => {
            let end = start + (bytes.len() as u64).saturating_sub(1);
            if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                out.insert(header::CONTENT_RANGE, v);
            }
            Ok((StatusCode::PARTIAL_CONTENT, out, bytes).into_response())
        }
        None => Ok((StatusCode::OK, out, bytes).into_response()),
    }
}

async fn take_down(State(s): State<AppState>, Me(me): Me, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let me = chat_images::admin(&s, me)?;
    let Ok(id) = Uuid::parse_str(id.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad video"));
    };
    let row: Option<(String, Option<Uuid>, Option<String>)> =
        sqlx::query_as("SELECT mime, poster, posted_kind FROM chat_videos WHERE id = $1").bind(id).fetch_optional(&s.db).await?;
    let Some((mime, poster, posted)) = row else {
        return Err(media::missing(&s.db, Kind::Video, id).await);
    };
    remove_without_poster(&s, &me, id, &mime, posted.as_deref()).await?;
    if let Some(poster) = poster {
        let mime: Option<String> = sqlx::query_scalar("SELECT mime FROM chat_images WHERE id = $1").bind(poster).fetch_optional(&s.db).await?;
        if let Some(mime) = mime {
            chat_images::remove(&s, &me, poster, &mime).await?;
        }
    }
    log::info!("{}: took down chat video {id}", me.name);
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn remove_without_poster(s: &AppState, me: &crate::auth::Account, id: Uuid, mime: &str, posted: Option<&str>) -> Result<(), ApiError> {
    if let Err(e) = s3::delete(&s.s3, &key_of(id, mime)).await {
        log::warn!("{}: take down chat video {id}: {e}", me.name);
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, "could not delete the video"));
    }
    media::remember_removed(&s.db, Kind::Video, id, me.id).await?;
    sqlx::query("DELETE FROM chat_videos WHERE id = $1").bind(id).execute(&s.db).await?;
    if posted == Some("stream") {
        media::purge(Kind::Video, id);
    }
    Ok(())
}

fn poster_flags(poster_present: bool, nsfw: bool, graphic: bool) -> (bool, bool) {
    (!poster_present || nsfw, !poster_present || graphic)
}

pub(crate) fn range_of(asked: Option<&str>, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(spec) = asked.and_then(|a| a.trim().strip_prefix("bytes=")) else { return Ok(None) };
    if spec.contains(',') || len == 0 {
        return Ok(None);
    }
    let Some((a, b)) = spec.trim().split_once('-') else { return Ok(None) };
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        let Ok(n) = b.parse::<u64>() else { return Ok(None) };
        if n == 0 {
            return Err(());
        }
        return Ok(Some((len - n.min(len), len - 1)));
    }
    let Ok(start) = a.parse::<u64>() else { return Ok(None) };
    let end = if b.is_empty() {
        len - 1
    } else {
        match b.parse::<u64>() {
            Ok(end) if end >= start => end.min(len - 1),
            _ => return Ok(None),
        }
    };
    if start >= len {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn key_of(id: Uuid, mime: &str) -> String {
    let ext = if mime == "video/webm" { "webm" } else { "mp4" };
    format!("chat-videos/{id}.{ext}")
}

#[derive(Debug)]
pub(crate) struct Ready {
    pub(crate) mime: &'static str,
    pub(crate) video: Vec<u8>,
    pub(crate) poster: Vec<u8>,
    pub(crate) frames: Vec<Vec<u8>>,
    pub(crate) duration_ms: u64,
    pub(crate) size: Option<(u32, u32)>,
    pub(crate) bytes_in: usize,
    pub(crate) encoded: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Failed {
    Refused(&'static str),
    Broken(String),
}

const TOO_LONG: &str = "video too long. 30 seconds at most";
const UNKNOWN_LENGTH: &str = "could not tell how long that video is";
const UNREADABLE: &str = "could not read that video";

pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const COPY_TIMEOUT: Duration = Duration::from_secs(30);
const ENCODE_TIMEOUT: Duration = Duration::from_secs(120);
const POSTER_TIMEOUT: Duration = Duration::from_secs(15);
const SAMPLE_TIMEOUT: Duration = Duration::from_secs(60);
const MIN_SAMPLE_STEP_SECS: f64 = 0.25;
const SCENE_CUT: f64 = 0.3;
pub(crate) const MAX_PROBE_OUTPUT: u64 = 16 * 1024 * 1024;
const MAX_POSTER_BYTES: usize = 256 * 1024;

pub(crate) fn bin(var: &str, name: &str) -> String {
    std::env::var(var).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| name.to_owned())
}

pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) fn new() -> std::io::Result<Scratch> {
        let dir = std::env::temp_dir().join(format!("chat-video-{}", Uuid::from_u128(rand::random())));
        std::fs::create_dir(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Scratch(dir))
    }

    pub(crate) fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn prepare(body: &[u8], mime: &'static str) -> Result<Ready, Failed> {
    let (demuxer, ext) = if mime == "video/webm" { ("matroska", "webm") } else { ("mov", "mp4") };
    let scratch = Scratch::new().map_err(|e| Failed::Broken(format!("scratch dir: {e}")))?;
    let input = scratch.file(&format!("in.{ext}"));
    std::fs::write(&input, body).map_err(|e| Failed::Broken(format!("write the upload: {e}")))?;

    let streams = probe_streams(&scratch, &input, demuxer)?;
    check_codecs(mime, &streams.codecs)?;
    let packets_ms = packets_end_ms(&scratch, &input, demuxer)?;
    let duration_ms = length_of(streams.duration_ms, packets_ms)?;

    let copy = scratch.file(&format!("copy.{ext}"));
    let (kept, kept_mime, kept_demuxer, encoded) = match remux(&input, demuxer, &copy, mime) {
        Ok(()) => (copy, mime, demuxer, false),
        Err(why) => {
            log::info!("chat video: copy failed ({why}), encoding again");
            let encoded = scratch.file("encoded.mp4");
            encode(&input, demuxer, &encoded)?;
            (encoded, "video/mp4", "mov", true)
        }
    };
    let size = size_of(&scratch, &kept, kept_demuxer);
    let poster = poster(&scratch, &kept, kept_demuxer)?;
    let poster = crate::pictures::to_webp(&poster, crate::pictures::Fit::Keep).map_err(|why| Failed::Broken(format!("poster webp: {why}")))?.bytes;
    let frames = if crate::moderate::enabled() { sample_frames(&scratch, &kept, kept_demuxer, duration_ms)? } else { Vec::new() };
    let video = std::fs::read(&kept).map_err(|e| Failed::Broken(format!("read the copy: {e}")))?;
    if video.is_empty() {
        return Err(Failed::Broken("ffmpeg wrote nothing".to_owned()));
    }
    Ok(Ready { mime: kept_mime, video, poster, frames, duration_ms: duration_ms.min(MAX_MS + SLACK_MS), size, bytes_in: body.len(), encoded })
}

pub(crate) fn sample_step_secs(duration_ms: u64) -> f64 {
    (duration_ms as f64 / 1000.0 / crate::pictures::PERIODIC as f64).max(MIN_SAMPLE_STEP_SECS)
}

fn sample_frames(scratch: &Scratch, video: &FsPath, demuxer: &str, duration_ms: u64) -> Result<Vec<Vec<u8>>, Failed> {
    let step = sample_step_secs(duration_ms);
    let side = crate::pictures::SAMPLE_SIDE;
    let graph = format!(
        "[0:v:0]scale=w='min({side},iw)':h='min({side},ih)':force_original_aspect_ratio=decrease,split=2[a][b];\
         [a]select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,{step:.3})'[p];[b]select='eq(n\\,0)+gt(scene\\,{SCENE_CUT})'[s]"
    );
    let mut cmd = ffmpeg_reading(video, demuxer);
    cmd.args(["-threads", "2", "-filter_complex", &graph]);
    for (label, prefix, most) in [("[p]", "p", crate::pictures::PERIODIC), ("[s]", "s", crate::pictures::SCENES + 1)] {
        cmd.args(["-map", label, "-fps_mode", "passthrough", "-frames:v", &most.to_string(), "-c:v", "mjpeg", "-q:v", "4", "-f", "image2"]);
        cmd.arg(scratch.file(&format!("{prefix}%02d.jpg")));
    }
    run(&mut cmd, None, SAMPLE_TIMEOUT).map_err(|why| refused_or_broken(why, UNREADABLE))?;
    let mut frames = Vec::new();
    for (prefix, first, last) in [("p", 1, crate::pictures::PERIODIC), ("s", 2, crate::pictures::SCENES + 1)] {
        for n in first..=last {
            let Ok(jpeg) = std::fs::read(scratch.file(&format!("{prefix}{n:02}.jpg"))) else { break };
            if jpeg.len() < 3 || jpeg[..3] != [0xFF, 0xD8, 0xFF] || jpeg.len() > MAX_POSTER_BYTES {
                return Err(Failed::Refused(UNREADABLE));
            }
            frames.push(jpeg);
        }
    }
    if frames.is_empty() {
        return Err(Failed::Refused(UNREADABLE));
    }
    Ok(frames)
}

pub(crate) async fn sample_upload(body: &[u8], mime: &str) -> Result<Vec<Vec<u8>>, ApiError> {
    let demuxer = if mime == "video/webm" { "matroska" } else { "mov" };
    let body = body.to_vec();
    let sampled = {
        let _job = JOBS.acquire().await.map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "try again"))?;
        tokio::task::spawn_blocking(move || -> Result<Vec<Vec<u8>>, Failed> {
            let scratch = Scratch::new().map_err(|e| Failed::Broken(format!("scratch dir: {e}")))?;
            let input = scratch.file("in");
            std::fs::write(&input, &body).map_err(|e| Failed::Broken(format!("write the upload: {e}")))?;
            let streams = probe_streams(&scratch, &input, demuxer)?;
            let ms = match streams.duration_ms {
                Some(ms) if ms > 0 => ms,
                _ => packets_end_ms(&scratch, &input, demuxer)?.ok_or(Failed::Refused(UNKNOWN_LENGTH))?,
            };
            sample_frames(&scratch, &input, demuxer, ms)
        })
        .await
    };
    match sampled {
        Ok(Ok(frames)) => Ok(frames),
        Ok(Err(Failed::Refused(why))) => Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, why)),
        Ok(Err(Failed::Broken(why))) => {
            log::warn!("video frames: {why}");
            Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, crate::moderate::IMAGE_CHECKS_DOWN))
        }
        Err(e) => {
            log::warn!("video frames thread: {e}");
            Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, crate::moderate::IMAGE_CHECKS_DOWN))
        }
    }
}

fn length_of(header_ms: Option<u64>, packets_ms: Option<u64>) -> Result<u64, Failed> {
    let ms = match (header_ms.filter(|ms| *ms > 0), packets_ms.filter(|ms| *ms > 0)) {
        (None, None) => return Err(Failed::Refused(UNKNOWN_LENGTH)),
        (a, b) => a.unwrap_or(0).max(b.unwrap_or(0)),
    };
    if ms > MAX_MS + SLACK_MS {
        return Err(Failed::Refused(TOO_LONG));
    }
    Ok(ms)
}

#[derive(Debug, Default)]
struct Streams {
    codecs: Vec<(String, String)>,
    duration_ms: Option<u64>,
}

#[derive(Deserialize)]
struct ProbeJson {
    #[serde(default)]
    streams: Vec<ProbeStream>,
    #[serde(default)]
    format: Option<ProbeFormat>,
}

#[derive(Deserialize)]
struct ProbeStream {
    #[serde(default)]
    codec_type: String,
    #[serde(default)]
    codec_name: String,
}

#[derive(Deserialize)]
struct ProbeFormat {
    duration: Option<String>,
}

fn probe_streams(scratch: &Scratch, input: &FsPath, demuxer: &str) -> Result<Streams, Failed> {
    let out = scratch.file("streams.json");
    let mut cmd = Command::new(bin("FFPROBE", "ffprobe"));
    cmd.args(["-v", "error", "-protocol_whitelist", "file", "-f", demuxer, "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json"]).arg(input);
    run(&mut cmd, Some(&out), PROBE_TIMEOUT).map_err(|why| refused_or_broken(why, UNREADABLE))?;
    let raw = read_capped(&out, MAX_PROBE_OUTPUT)?;
    let parsed: ProbeJson = serde_json::from_slice(&raw).map_err(|e| Failed::Broken(format!("ffprobe json: {e}")))?;
    Ok(Streams {
        codecs: parsed.streams.into_iter().map(|s| (s.codec_type, s.codec_name)).collect(),
        duration_ms: parsed.format.and_then(|f| f.duration).as_deref().and_then(seconds_ms),
    })
}

#[derive(Deserialize)]
struct SizeJson {
    #[serde(default)]
    streams: Vec<SizeStream>,
}

#[derive(Deserialize)]
struct SizeStream {
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    side_data_list: Vec<SizeSideData>,
    #[serde(default)]
    tags: Option<SizeTags>,
}

#[derive(Deserialize)]
struct SizeSideData {
    #[serde(default)]
    rotation: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct SizeTags {
    #[serde(default)]
    rotate: Option<String>,
}

fn size_of(scratch: &Scratch, video: &FsPath, demuxer: &str) -> Option<(u32, u32)> {
    let out = scratch.file("size.json");
    let mut cmd = Command::new(bin("FFPROBE", "ffprobe"));
    cmd.args(["-v", "error", "-protocol_whitelist", "file", "-f", demuxer, "-select_streams", "v:0"])
        .args(["-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation", "-of", "json"])
        .arg(video);
    if let Err(why) = run(&mut cmd, Some(&out), PROBE_TIMEOUT) {
        log::info!("chat video: no size ({why})");
        return None;
    }
    let raw = read_capped(&out, MAX_PROBE_OUTPUT).ok()?;
    shown_size(&raw)
}

pub(crate) fn shown_size(raw: &[u8]) -> Option<(u32, u32)> {
    let parsed: SizeJson = serde_json::from_slice(raw).ok()?;
    let stream = parsed.streams.into_iter().next()?;
    let (w, h) = (stream.width.filter(|w| *w > 0)?, stream.height.filter(|h| *h > 0)?);
    let turn = stream
        .side_data_list
        .iter()
        .find_map(|d| d.rotation.as_ref().and_then(|r| r.as_f64().or_else(|| r.as_str().and_then(|s| s.trim().parse().ok()))))
        .or_else(|| stream.tags.and_then(|t| t.rotate).and_then(|r| r.trim().parse::<f64>().ok()))
        .unwrap_or(0.0);
    let quarter = (turn / 90.0).round() as i64;
    Some(if quarter.rem_euclid(2) == 1 { (h, w) } else { (w, h) })
}

fn packets_end_ms(scratch: &Scratch, input: &FsPath, demuxer: &str) -> Result<Option<u64>, Failed> {
    let out = scratch.file("packets.csv");
    let mut cmd = Command::new(bin("FFPROBE", "ffprobe"));
    cmd.args(["-v", "error", "-protocol_whitelist", "file", "-f", demuxer, "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0"]).arg(input);
    run(&mut cmd, Some(&out), PROBE_TIMEOUT).map_err(|why| refused_or_broken(why, UNREADABLE))?;
    let raw = read_capped(&out, MAX_PROBE_OUTPUT)?;
    Ok(last_packet_ms(&String::from_utf8_lossy(&raw)))
}

pub(crate) fn last_packet_ms(csv: &str) -> Option<u64> {
    csv.lines()
        .filter_map(|line| {
            let mut fields = line.split(',');
            let pts = fields.next().and_then(|f| f.trim().parse::<f64>().ok())?;
            let dur = fields.next().and_then(|f| f.trim().parse::<f64>().ok()).unwrap_or(0.0);
            let end = pts + dur.max(0.0);
            end.is_finite().then_some(end)
        })
        .fold(None, |most: Option<f64>, end| Some(most.map_or(end, |m| m.max(end))))
        .filter(|end| *end > 0.0)
        .map(|end| (end * 1000.0).round() as u64)
}

pub(crate) fn seconds_ms(raw: &str) -> Option<u64> {
    raw.trim().parse::<f64>().ok().filter(|s| s.is_finite() && *s > 0.0).map(|s| (s * 1000.0).round() as u64)
}

fn check_codecs(mime: &str, codecs: &[(String, String)]) -> Result<(), Failed> {
    let (videos, sounds, words): (&[&str], &[&str], &'static str) =
        if mime == "video/webm" { (&["vp8", "vp9"], &["opus"], WEBM_CODECS) } else { (&["h264"], &["aac"], MP4_CODECS) };
    let mut video = false;
    for (kind, codec) in codecs {
        match kind.as_str() {
            "video" if videos.contains(&codec.as_str()) => video = true,
            "video" => return Err(Failed::Refused(words)),
            "audio" if !sounds.contains(&codec.as_str()) => return Err(Failed::Refused(words)),
            _ => {}
        }
    }
    if !video {
        return Err(Failed::Refused(NO_VIDEO));
    }
    Ok(())
}

fn remux(input: &FsPath, demuxer: &str, out: &FsPath, mime: &str) -> Result<(), String> {
    let mut cmd = ffmpeg_reading(input, demuxer);
    cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy"]);
    strip(&mut cmd);
    if mime == "video/webm" {
        cmd.args(["-f", "webm"]);
    } else {
        cmd.args(["-movflags", "+faststart", "-f", "mp4"]);
    }
    cmd.arg(out);
    run(&mut cmd, None, COPY_TIMEOUT).map_err(|why| why.to_string())?;
    match std::fs::metadata(out) {
        Ok(m) if m.len() > 0 => Ok(()),
        _ => Err("an empty copy".to_owned()),
    }
}

fn encode(input: &FsPath, demuxer: &str, out: &FsPath) -> Result<(), Failed> {
    let mut cmd = ffmpeg_reading(input, demuxer);
    cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-t", "30.5"])
        .args(["-vf", "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"])
        .args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-threads", "2"])
        .args(["-c:a", "aac", "-b:a", "96k", "-ac", "2"]);
    strip(&mut cmd);
    cmd.args(["-movflags", "+faststart", "-f", "mp4"]).arg(out);
    run(&mut cmd, None, ENCODE_TIMEOUT).map_err(|why| refused_or_broken(why, UNREADABLE))
}

fn poster(scratch: &Scratch, video: &FsPath, demuxer: &str) -> Result<Vec<u8>, Failed> {
    let out = scratch.file("poster.jpg");
    for at in [Some("1"), None] {
        let _ = std::fs::remove_file(&out);
        let mut cmd = Command::new(bin("FFMPEG", "ffmpeg"));
        cmd.args(["-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file"]);
        if let Some(at) = at {
            cmd.args(["-ss", at]);
        }
        cmd.args(["-f", demuxer, "-i"]).arg(video);
        cmd.args(["-map", "0:v:0", "-frames:v", "1", "-vf", "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease"])
            .args(["-map_metadata", "-1", "-fflags", "+bitexact", "-c:v", "mjpeg", "-q:v", "5", "-f", "image2"])
            .arg(&out);
        if let Err(why) = run(&mut cmd, None, POSTER_TIMEOUT) {
            if matches!(why, RunError::TimedOut | RunError::Spawn(_)) {
                return Err(Failed::Broken(format!("poster: {why}")));
            }
            continue;
        }
        if let Ok(jpeg) = std::fs::read(&out) {
            if jpeg.len() >= 3 && jpeg[..3] == [0xFF, 0xD8, 0xFF] && jpeg.len() <= MAX_POSTER_BYTES {
                return Ok(jpeg);
            }
        }
    }
    Err(Failed::Refused("no picture in that video"))
}

fn ffmpeg_reading(input: &FsPath, demuxer: &str) -> Command {
    let mut cmd = Command::new(bin("FFMPEG", "ffmpeg"));
    cmd.args(["-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file", "-f", demuxer, "-i"]).arg(input);
    cmd
}

fn strip(cmd: &mut Command) {
    cmd.args(["-map_metadata", "-1", "-map_metadata:s:v", "-1", "-map_metadata:s:a", "-1", "-map_chapters", "-1", "-fflags", "+bitexact"]);
}

#[derive(Debug)]
pub(crate) enum RunError {
    Spawn(std::io::Error),
    TimedOut,
    Exit(String),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunError::Spawn(e) => write!(f, "could not start: {e}"),
            RunError::TimedOut => write!(f, "timed out"),
            RunError::Exit(why) => write!(f, "{why}"),
        }
    }
}

pub(crate) fn refused_or_broken(why: RunError, words: &'static str) -> Failed {
    match why {
        RunError::Exit(said) => {
            log::info!("chat video: {said}");
            Failed::Refused(words)
        }
        other => Failed::Broken(other.to_string()),
    }
}

pub(crate) fn read_capped(path: &FsPath, cap: u64) -> Result<Vec<u8>, Failed> {
    let file = std::fs::File::open(path).map_err(|e| Failed::Broken(format!("read {}: {e}", path.display())))?;
    let mut raw = Vec::new();
    file.take(cap + 1).read_to_end(&mut raw).map_err(|e| Failed::Broken(format!("read {}: {e}", path.display())))?;
    if raw.len() as u64 > cap {
        return Err(Failed::Refused(UNREADABLE));
    }
    Ok(raw)
}

pub(crate) fn run(cmd: &mut Command, stdout: Option<&FsPath>, timeout: Duration) -> Result<(), RunError> {
    let dir = stdout.and_then(FsPath::parent).map(FsPath::to_path_buf).unwrap_or_else(std::env::temp_dir);
    let err_path = dir.join(format!("stderr-{}", Uuid::from_u128(rand::random())));
    let err_file = std::fs::File::create(&err_path).map_err(RunError::Spawn)?;
    cmd.stdin(Stdio::null()).stderr(Stdio::from(err_file));
    match stdout {
        Some(path) => cmd.stdout(Stdio::from(std::fs::File::create(path).map_err(RunError::Spawn)?)),
        None => cmd.stdout(Stdio::null()),
    };
    limit(cmd);
    let mut child = cmd.spawn().map_err(RunError::Spawn)?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&err_path);
                return Err(RunError::TimedOut);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => {
                let _ = child.kill();
                let _ = std::fs::remove_file(&err_path);
                return Err(RunError::Spawn(e));
            }
        }
    };
    let said = std::fs::read(&err_path).unwrap_or_default();
    let _ = std::fs::remove_file(&err_path);
    if status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&said[..said.len().min(400)]).trim().replace('\n', " | ");
    Err(RunError::Exit(format!("{status}: {said}")))
}

#[cfg(target_os = "linux")]
fn limit(cmd: &mut Command) {
    use std::os::unix::process::CommandExt as _;
    unsafe {
        cmd.pre_exec(|| {
            let cap = |what, n: libc::rlim_t| {
                let lim = libc::rlimit { rlim_cur: n, rlim_max: n };
                libc::setrlimit(what, &lim);
            };
            cap(libc::RLIMIT_AS, 2 << 30);
            cap(libc::RLIMIT_CPU, 180);
            cap(libc::RLIMIT_FSIZE, 64 << 20);
            libc::setpriority(libc::PRIO_PROCESS, 0, 10);
            Ok(())
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn limit(_: &mut Command) {}

#[derive(Debug, PartialEq)]
struct Probe {
    mime: &'static str,
    duration_ms: Option<u64>,
}

const WRONG_TYPE: &str = "not an mp4 or webm";
const MP4_CODECS: &str = "an mp4 must be H.264 video with AAC sound";
const WEBM_CODECS: &str = "a webm must be VP8 or VP9 video with Opus sound";
const NO_VIDEO: &str = "no video in that file";

fn probe(b: &[u8]) -> Result<Probe, &'static str> {
    if b.len() >= 12 && &b[4..8] == b"ftyp" {
        let brand = &b[8..12];
        if brand == b"M4A " || brand == b"M4B " || brand == b"qt  " {
            return Err(WRONG_TYPE);
        }
        return probe_mp4(b);
    }
    if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return probe_webm(b);
    }
    Err(WRONG_TYPE)
}

pub(crate) fn boxes(mut b: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    while b.len() >= 8 {
        let mut size = u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as u64;
        let kind = [b[4], b[5], b[6], b[7]];
        let mut head = 8usize;
        if size == 1 {
            if b.len() < 16 {
                break;
            }
            size = u64::from_be_bytes([b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]);
            head = 16;
        } else if size == 0 {
            size = b.len() as u64;
        }
        if size < head as u64 || size > b.len() as u64 {
            out.push((kind, &b[head.min(b.len())..]));
            break;
        }
        let size = size as usize;
        out.push((kind, &b[head..size]));
        b = &b[size..];
    }
    out
}

pub(crate) fn child<'a>(b: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    boxes(b).into_iter().find(|(k, _)| k == kind).map(|(_, inside)| inside)
}

pub(crate) fn be32(b: &[u8], at: usize) -> Option<u32> {
    b.get(at..at + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

pub(crate) fn be64(b: &[u8], at: usize) -> Option<u64> {
    b.get(at..at + 8).map(|s| u64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

fn probe_mp4(b: &[u8]) -> Result<Probe, &'static str> {
    let moov = child(b, b"moov").ok_or(WRONG_TYPE)?;
    let duration_ms = child(moov, b"mvhd").and_then(|mvhd| {
        let (scale, duration) = if mvhd.first() == Some(&1) {
            (be32(mvhd, 20)? as u64, be64(mvhd, 24)?)
        } else {
            (be32(mvhd, 12)? as u64, be32(mvhd, 16)? as u64)
        };
        if scale == 0 || duration == 0 || duration == u32::MAX as u64 || duration == u64::MAX {
            return None;
        }
        Some(duration.saturating_mul(1000) / scale)
    });
    let mut video = false;
    for (kind, trak) in boxes(moov) {
        if &kind != b"trak" {
            continue;
        }
        let Some(mdia) = child(trak, b"mdia") else { continue };
        let Some(handler) = child(mdia, b"hdlr").and_then(|h| h.get(8..12)) else { continue };
        let entry = child(mdia, b"minf").and_then(|m| child(m, b"stbl")).and_then(|s| child(s, b"stsd")).and_then(|stsd| stsd.get(12..16));
        match handler {
            b"vide" => {
                if !matches!(entry, Some(b"avc1") | Some(b"avc3")) {
                    return Err(MP4_CODECS);
                }
                video = true;
            }
            b"soun" => {
                if entry != Some(b"mp4a") {
                    return Err(MP4_CODECS);
                }
            }
            _ => {}
        }
    }
    if !video {
        return Err(NO_VIDEO);
    }
    Ok(Probe { mime: "video/mp4", duration_ms })
}

fn vint(b: &[u8], id: bool) -> Option<(Option<u64>, usize)> {
    let first = *b.first()?;
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || b.len() < len {
        return None;
    }
    let mut value = if id { first as u64 } else { (first as u64) & (0xFF >> len) };
    for &byte in &b[1..len] {
        value = (value << 8) | byte as u64;
    }
    let all_ones = !id && value == (1u64 << (7 * len)) - 1;
    Some((if all_ones { None } else { Some(value) }, len))
}

pub(crate) fn elements(mut b: &[u8]) -> Vec<(u64, &[u8])> {
    let mut out = Vec::new();
    while !b.is_empty() {
        let Some((Some(id), id_len)) = vint(b, true) else { break };
        let Some((size, size_len)) = vint(&b[id_len..], false) else { break };
        let head = id_len + size_len;
        match size {
            Some(size) if (size as usize) <= b.len() - head => {
                let end = head + size as usize;
                out.push((id, &b[head..end]));
                b = &b[end..];
            }
            _ => {
                out.push((id, &b[head..]));
                break;
            }
        }
    }
    out
}

pub(crate) const EBML: u64 = 0x1A45DFA3;
pub(crate) const DOC_TYPE: u64 = 0x4282;
pub(crate) const SEGMENT: u64 = 0x18538067;
pub(crate) const INFO: u64 = 0x1549A966;
pub(crate) const TIMECODE_SCALE: u64 = 0x2AD7B1;
pub(crate) const DURATION: u64 = 0x4489;
pub(crate) const TRACKS: u64 = 0x1654AE6B;
pub(crate) const TRACK_ENTRY: u64 = 0xAE;
pub(crate) const TRACK_TYPE: u64 = 0x83;
pub(crate) const CODEC_ID: u64 = 0x86;
pub(crate) const CLUSTER: u64 = 0x1F43B675;

pub(crate) fn uint(b: &[u8]) -> u64 {
    b.iter().take(8).fold(0, |n, &byte| (n << 8) | byte as u64)
}

fn probe_webm(b: &[u8]) -> Result<Probe, &'static str> {
    let top = elements(b);
    let header = top.iter().find(|(id, _)| *id == EBML).ok_or(WRONG_TYPE)?.1;
    let doc = elements(header).into_iter().find(|(id, _)| *id == DOC_TYPE).map(|(_, v)| v);
    if doc != Some(b"webm".as_slice()) {
        return Err(WRONG_TYPE);
    }
    let segment = top.iter().find(|(id, _)| *id == SEGMENT).ok_or(WRONG_TYPE)?.1;
    let mut duration_ms = None;
    let mut video = false;
    for (id, inside) in elements(segment) {
        match id {
            INFO => {
                let fields = elements(inside);
                let scale = fields.iter().find(|(id, _)| *id == TIMECODE_SCALE).map(|(_, v)| uint(v)).filter(|s| *s > 0).unwrap_or(1_000_000);
                let ticks = fields.iter().find(|(id, _)| *id == DURATION).and_then(|(_, v)| match v.len() {
                    4 => Some(f32::from_be_bytes([v[0], v[1], v[2], v[3]]) as f64),
                    8 => Some(f64::from_be_bytes([v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7]])),
                    _ => None,
                });
                duration_ms = ticks.filter(|t| t.is_finite() && *t > 0.0).map(|t| (t * scale as f64 / 1_000_000.0).round() as u64);
            }
            TRACKS => {
                for (id, entry) in elements(inside) {
                    if id != TRACK_ENTRY {
                        continue;
                    }
                    let fields = elements(entry);
                    let kind = fields.iter().find(|(id, _)| *id == TRACK_TYPE).map(|(_, v)| uint(v));
                    let codec = fields.iter().find(|(id, _)| *id == CODEC_ID).map(|(_, v)| *v);
                    match kind {
                        Some(1) => {
                            if !matches!(codec, Some(b"V_VP8") | Some(b"V_VP9")) {
                                return Err(WEBM_CODECS);
                            }
                            video = true;
                        }
                        Some(2) => {
                            if codec != Some(b"A_OPUS".as_slice()) {
                                return Err(WEBM_CODECS);
                            }
                        }
                        _ => {}
                    }
                }
            }
            CLUSTER => break,
            _ => {}
        }
    }
    if !video {
        return Err(NO_VIDEO);
    }
    Ok(Probe { mime: "video/webm", duration_ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mp4_box(kind: &[u8; 4], inside: &[u8]) -> Vec<u8> {
        let mut out = ((inside.len() + 8) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(inside);
        out
    }

    fn trak(handler: &[u8; 4], entry: &[u8; 4]) -> Vec<u8> {
        let mut hdlr = vec![0u8; 8];
        hdlr.extend_from_slice(handler);
        hdlr.extend_from_slice(&[0u8; 12]);
        let mut stsd = vec![0, 0, 0, 0, 0, 0, 0, 1];
        stsd.extend_from_slice(&mp4_box(entry, &[0u8; 8]));
        let stbl = mp4_box(b"stbl", &mp4_box(b"stsd", &stsd));
        let minf = mp4_box(b"minf", &stbl);
        let mut mdia = mp4_box(b"hdlr", &hdlr);
        mdia.extend_from_slice(&minf);
        mp4_box(b"trak", &mp4_box(b"mdia", &mdia))
    }

    fn mp4(brand: &[u8; 4], seconds: u32, traks: &[Vec<u8>]) -> Vec<u8> {
        let mut out = mp4_box(b"ftyp", &[brand.as_slice(), &[0, 0, 2, 0], b"isomavc1"].concat());
        let mut mvhd = vec![0u8; 12];
        mvhd.extend_from_slice(&1000u32.to_be_bytes());
        mvhd.extend_from_slice(&(seconds * 1000).to_be_bytes());
        mvhd.extend_from_slice(&[0u8; 80]);
        let mut moov = mp4_box(b"mvhd", &mvhd);
        for t in traks {
            moov.extend_from_slice(t);
        }
        out.extend_from_slice(&mp4_box(b"moov", &moov));
        out.extend_from_slice(&mp4_box(b"mdat", &[0u8; 32]));
        out
    }

    #[test]
    fn an_h264_mp4_reads_its_length_and_codecs() {
        let file = mp4(b"isom", 12, &[trak(b"vide", b"avc1"), trak(b"soun", b"mp4a")]);
        assert_eq!(probe(&file), Ok(Probe { mime: "video/mp4", duration_ms: Some(12_000) }));
        assert_eq!(probe(&mp4(b"mp42", 3, &[trak(b"vide", b"avc3")])).map(|p| p.duration_ms), Ok(Some(3_000)));
    }

    #[test]
    fn other_mp4s_are_refused() {
        assert_eq!(probe(&mp4(b"isom", 5, &[trak(b"vide", b"hvc1")])), Err(MP4_CODECS));
        assert_eq!(probe(&mp4(b"isom", 5, &[trak(b"vide", b"avc1"), trak(b"soun", b"Opus")])), Err(MP4_CODECS));
        assert_eq!(probe(&mp4(b"isom", 5, &[trak(b"soun", b"mp4a")])), Err(NO_VIDEO));
        assert_eq!(probe(&mp4(b"qt  ", 5, &[trak(b"vide", b"avc1")])), Err(WRONG_TYPE));
        assert_eq!(probe(&mp4(b"M4A ", 5, &[trak(b"soun", b"mp4a")])), Err(WRONG_TYPE));
        assert_eq!(probe(&mp4(b"isom", 31, &[trak(b"vide", b"avc1")])).unwrap().duration_ms, Some(31_000));
    }

    fn el(id: &[u8], inside: &[u8]) -> Vec<u8> {
        let mut out = id.to_vec();
        out.extend_from_slice(&[0x01, 0, 0, 0, 0, 0, 0, 0]);
        out[id.len() + 7] = inside.len() as u8;
        out.extend_from_slice(inside);
        out
    }

    fn track(kind: u8, codec: &[u8]) -> Vec<u8> {
        el(&[0xAE], &[el(&[0x83], &[kind]), el(&[0x86], codec)].concat())
    }

    fn webm(duration: Option<f64>, tracks: &[Vec<u8>], unknown_size: bool) -> Vec<u8> {
        let mut out = el(&[0x1A, 0x45, 0xDF, 0xA3], &el(&[0x42, 0x82], b"webm"));
        let mut info = el(&[0x2A, 0xD7, 0xB1], &[0x0F, 0x42, 0x40]);
        if let Some(ms) = duration {
            info.extend_from_slice(&el(&[0x44, 0x89], &ms.to_be_bytes()));
        }
        let mut segment = el(&[0x15, 0x49, 0xA9, 0x66], &info);
        segment.extend_from_slice(&el(&[0x16, 0x54, 0xAE, 0x6B], &tracks.concat()));
        segment.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0xFF, 0xE7, 0x81, 0x00]);
        if unknown_size {
            out.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
            out.extend_from_slice(&segment);
        } else {
            let mut sized = vec![0x18, 0x53, 0x80, 0x67, 0x01];
            sized.extend_from_slice(&(segment.len() as u64).to_be_bytes()[1..]);
            out.extend_from_slice(&sized);
            out.extend_from_slice(&segment);
        }
        out
    }

    #[test]
    fn a_vp9_webm_reads_its_length_and_codecs() {
        let file = webm(Some(9_500.0), &[track(1, b"V_VP9"), track(2, b"A_OPUS")], false);
        assert_eq!(probe(&file), Ok(Probe { mime: "video/webm", duration_ms: Some(9_500) }));
        let file = webm(None, &[track(1, b"V_VP8"), track(2, b"A_OPUS")], true);
        assert_eq!(probe(&file), Ok(Probe { mime: "video/webm", duration_ms: None }));
    }

    #[test]
    fn other_webms_are_refused() {
        assert_eq!(probe(&webm(None, &[track(1, b"V_AV1")], false)), Err(WEBM_CODECS));
        assert_eq!(probe(&webm(None, &[track(1, b"V_VP8"), track(2, b"A_VORBIS")], false)), Err(WEBM_CODECS));
        assert_eq!(probe(&webm(None, &[track(2, b"A_OPUS")], false)), Err(NO_VIDEO));
        let mut mkv = webm(None, &[track(1, b"V_VP8")], false);
        let at = mkv.windows(4).position(|w| w == b"webm").unwrap();
        mkv[at..at + 4].copy_from_slice(b"mkv!");
        assert_eq!(probe(&mkv), Err(WRONG_TYPE));
    }

    #[test]
    fn anything_else_is_the_wrong_type() {
        assert_eq!(probe(&[0xFF, 0xD8, 0xFF, 0xE0]), Err(WRONG_TYPE));
        assert_eq!(probe(b"RIFF\0\0\0\0WEBPVP8 "), Err(WRONG_TYPE));
        assert_eq!(probe(b""), Err(WRONG_TYPE));
        assert_eq!(probe(b"\x00\x00\x00\x10ftypisom\x00\x00\x02\x00"), Err(WRONG_TYPE));
    }

    #[test]
    fn the_length_is_the_longer_reading_and_must_be_known() {
        assert_eq!(length_of(Some(12_000), None), Ok(12_000));
        assert_eq!(length_of(None, Some(9_000)), Ok(9_000));
        assert_eq!(length_of(Some(5_000), Some(45_000)), Err(Failed::Refused(TOO_LONG)));
        assert_eq!(length_of(Some(31_000), Some(2_000)), Err(Failed::Refused(TOO_LONG)));
        assert_eq!(length_of(Some(30_400), None), Ok(30_400), "the container's rounding");
        assert_eq!(length_of(None, None), Err(Failed::Refused(UNKNOWN_LENGTH)));
        assert_eq!(length_of(Some(0), Some(0)), Err(Failed::Refused(UNKNOWN_LENGTH)));
    }

    #[test]
    fn the_packets_say_where_the_file_ends() {
        assert_eq!(last_packet_ms("0.000000,0.200000\n3.954000,0.020000\n3.994000,0.007000,\n1.0,0.5\n"), Some(4_001));
        assert_eq!(last_packet_ms("N/A,N/A\n2.5,N/A\n"), Some(2_500));
        assert_eq!(last_packet_ms(""), None);
        assert_eq!(last_packet_ms("N/A,0.04\n"), None);
    }

    #[test]
    fn ffprobe_codecs() {
        let c = |pairs: &[(&str, &str)]| pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>();
        assert_eq!(check_codecs("video/mp4", &c(&[("video", "h264"), ("audio", "aac"), ("data", "bin_data")])), Ok(()));
        assert_eq!(check_codecs("video/mp4", &c(&[("video", "hevc")])), Err(Failed::Refused(MP4_CODECS)));
        assert_eq!(check_codecs("video/mp4", &c(&[("video", "h264"), ("audio", "opus")])), Err(Failed::Refused(MP4_CODECS)));
        assert_eq!(check_codecs("video/webm", &c(&[("video", "vp9"), ("audio", "opus")])), Ok(()));
        assert_eq!(check_codecs("video/webm", &c(&[("video", "av1")])), Err(Failed::Refused(WEBM_CODECS)));
        assert_eq!(check_codecs("video/webm", &c(&[("audio", "opus")])), Err(Failed::Refused(NO_VIDEO)));
    }

    #[test]
    fn the_size_is_the_shown_one_after_rotation() {
        let probe = |json: &str| shown_size(json.as_bytes());
        assert_eq!(probe(r#"{"streams":[{"width":1920,"height":1080}]}"#), Some((1920, 1080)));
        assert_eq!(probe(r#"{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":-90}]}]}"#), Some((1080, 1920)), "a phone clip held upright");
        assert_eq!(probe(r#"{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":90}]}]}"#), Some((1080, 1920)));
        assert_eq!(probe(r#"{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":180}]}]}"#), Some((1920, 1080)));
        assert_eq!(probe(r#"{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":"270"}]}]}"#), Some((1080, 1920)));
        assert_eq!(probe(r#"{"streams":[{"width":1280,"height":720,"tags":{"rotate":"90"}}]}"#), Some((720, 1280)), "the old rotate tag");
        assert_eq!(probe(r#"{"streams":[{"width":0,"height":720}]}"#), None);
        assert_eq!(probe(r#"{"streams":[]}"#), None);
        assert_eq!(probe("not json"), None);
    }

    #[test]
    fn a_video_row_turns_zeros_into_unknowns() {
        let (id, poster) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let v = video_row(id, poster, 14_200, 720, 1280, 2_411_724);
        assert_eq!((v.duration_ms, v.width, v.height, v.bytes), (Some(14_200), Some(720), Some(1280), Some(2_411_724)));
        assert_eq!(v.id, id.to_string());
        assert_eq!(v.poster, poster.to_string());
        let old = video_row(id, poster, 9_000, 0, 0, 512);
        assert_eq!((old.duration_ms, old.width, old.height, old.bytes), (Some(9_000), None, None, Some(512)), "rows from before the size column");
        assert_eq!(video_row(id, poster, -1, -5, 0, 0).width, None);
    }

    fn have_ffmpeg() -> bool {
        if std::env::var("FFMPEG_TESTS").as_deref() == Ok("off") {
            return false;
        }
        let ok = |name: &str| Command::new(name).arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
        let have = ok(&bin("FFMPEG", "ffmpeg")) && ok(&bin("FFPROBE", "ffprobe"));
        if !have {
            eprintln!("no ffmpeg/ffprobe here: the ffmpeg tests are skipped");
        }
        have
    }

    fn clip(scratch: &Scratch, seconds: u32, webm: bool) -> Vec<u8> {
        let out = scratch.file(if webm { "clip.webm" } else { "clip.mp4" });
        let mut cmd = Command::new(bin("FFMPEG", "ffmpeg"));
        cmd.args(["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=5", "-f", "lavfi", "-i", "sine=frequency=440"])
            .args(["-t", &seconds.to_string(), "-metadata", "title=SECRET-TITLE"]);
        if webm {
            cmd.args(["-c:v", "libvpx", "-deadline", "realtime", "-b:v", "50k", "-c:a", "libopus", "-f", "webm", "-live", "1"]);
        } else {
            cmd.args(["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-f", "mp4"]);
        }
        let status = cmd.arg(&out).status().expect("ffmpeg");
        assert!(status.success(), "ffmpeg made no clip");
        std::fs::read(&out).unwrap()
    }

    #[test]
    fn a_short_clip_is_copied_bare_with_a_poster() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        let mp4 = clip(&scratch, 3, false);
        let ready = prepare(&mp4, "video/mp4").expect("a 3s mp4 is fine");
        assert_eq!(ready.mime, "video/mp4");
        assert!(!ready.encoded, "an H.264 mp4 copies");
        assert!((2_900..=3_200).contains(&ready.duration_ms), "{}", ready.duration_ms);
        assert_eq!(ready.size, Some((64, 48)), "the size comes from the kept copy");
        assert!(!ready.video.windows(12).any(|w| w == b"SECRET-TITLE"), "the copy keeps no metadata");
        assert!(mp4.windows(12).any(|w| w == b"SECRET-TITLE"), "the clip did have it");
        assert_eq!(crate::pictures::mime_of(&ready.poster), crate::pictures::WEBP, "the poster is a webp");
        let moov = ready.video.windows(4).position(|w| w == b"moov").unwrap();
        let mdat = ready.video.windows(4).position(|w| w == b"mdat").unwrap();
        assert!(moov < mdat, "moov first");

        let input = scratch.file("again-in.mp4");
        std::fs::write(&input, &mp4).unwrap();
        let out = scratch.file("again.mp4");
        encode(&input, "mov", &out).expect("encodes");
        let again = std::fs::read(&out).unwrap();
        assert_eq!(probe(&again).map(|p| p.mime), Ok("video/mp4"));
        assert!(!again.windows(12).any(|w| w == b"SECRET-TITLE"));

        let webm = clip(&scratch, 3, true);
        assert_eq!(probe(&webm).unwrap().duration_ms, None);
        let ready = prepare(&webm, "video/webm").expect("a 3s recorder webm is fine");
        assert_eq!(ready.mime, "video/webm");
        assert!((2_900..=3_200).contains(&ready.duration_ms), "{}", ready.duration_ms);
        assert_eq!(ready.size, Some((64, 48)));
        assert!(!ready.video.windows(12).any(|w| w == b"SECRET-TITLE"));
    }

    #[test]
    fn a_long_clip_is_refused() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        assert_eq!(prepare(&clip(&scratch, 32, false), "video/mp4").unwrap_err(), Failed::Refused(TOO_LONG));
        let webm = clip(&scratch, 33, true);
        assert_eq!(probe(&webm).unwrap().duration_ms, None);
        assert_eq!(prepare(&webm, "video/webm").unwrap_err(), Failed::Refused(TOO_LONG));
    }

    #[test]
    fn a_clip_of_unknown_length_is_refused() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        let webm = clip(&scratch, 3, true);
        let cluster = webm.windows(4).position(|w| w == [0x1F, 0x43, 0xB6, 0x75]).unwrap();
        let mut bare = webm[..cluster].to_vec();
        bare.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0x83, 0xE7, 0x81, 0x00]);
        assert_eq!(probe(&bare).map(|p| p.duration_ms), Ok(None), "the header walk is happy with it");
        assert_eq!(prepare(&bare, "video/webm").unwrap_err(), Failed::Refused(UNKNOWN_LENGTH));
        assert_eq!(prepare(&webm[..cluster], "video/webm").unwrap_err(), Failed::Refused(UNREADABLE));
    }

    fn flash_clip(scratch: &Scratch, seconds: u32, flash_at: u32) -> PathBuf {
        let out = scratch.file("flash.mp4");
        let status = Command::new(bin("FFMPEG", "ffmpeg"))
            .args(["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", &format!("testsrc=size=160x120:rate=10:duration={seconds}")])
            .args(["-f", "lavfi", "-i", &format!("color=c=red:s=160x120:r=10:d={seconds}")])
            .args(["-filter_complex", &format!("[0:v][1:v]overlay=enable='between(t,{flash_at},{flash_at}.4)'")])
            .args(["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-f", "mp4"])
            .arg(&out)
            .status()
            .expect("ffmpeg");
        assert!(status.success(), "ffmpeg made no clip");
        out
    }

    fn red(jpeg: &[u8]) -> bool {
        let img = image::load_from_memory(jpeg).unwrap().to_rgb8();
        let n = u64::from(img.width() * img.height());
        let (r, g, b) = img.pixels().fold((0u64, 0u64, 0u64), |(r, g, b), p| (r + u64::from(p.0[0]), g + u64::from(p.0[1]), b + u64::from(p.0[2])));
        r / n > 180 && g / n < 60 && b / n < 60
    }

    #[test]
    fn the_sample_step_spreads_over_the_clip() {
        assert!((sample_step_secs(30_000) - 3.75).abs() < 1e-9);
        assert!((sample_step_secs(1_000) - MIN_SAMPLE_STEP_SECS).abs() < 1e-9);
    }

    #[test]
    fn a_clip_is_sampled_across_its_length_and_a_short_flash_is_caught() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        let clip = flash_clip(&scratch, 30, 17);
        let frames = sample_frames(&scratch, &clip, "mov", 30_000).expect("frames");
        assert!(frames.len() >= crate::pictures::PERIODIC, "{}", frames.len());
        assert!(frames.len() <= crate::pictures::MAX_SAMPLES, "{}", frames.len());
        assert!(frames.iter().all(|f| f.starts_with(&[0xFF, 0xD8, 0xFF])));
        assert!(frames.iter().any(|f| red(f)), "the flash between two periodic frames was missed");
    }

    #[test]
    fn a_short_clip_gives_a_few_frames() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        let clip = flash_clip(&scratch, 1, 5);
        let frames = sample_frames(&scratch, &clip, "mov", 1_000).expect("frames");
        assert!((1..=crate::pictures::PERIODIC).contains(&frames.len()), "{}", frames.len());
    }

    #[test]
    fn a_video_that_will_not_decode_fails_closed() {
        if !have_ffmpeg() {
            return;
        }
        let scratch = Scratch::new().unwrap();
        let junk = scratch.file("junk.mp4");
        std::fs::write(&junk, b"\0\0\0\x18ftypisom not really a video at all").unwrap();
        assert_eq!(sample_frames(&scratch, &junk, "mov", 3_000).unwrap_err(), Failed::Refused(UNREADABLE));
    }

    #[test]
    fn a_run_past_its_timeout_is_killed() {
        let mut cmd = Command::new("sleep");
        cmd.arg("5");
        let started = Instant::now();
        assert!(matches!(run(&mut cmd, None, Duration::from_millis(200)), Err(RunError::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_video_whose_poster_is_gone_counts_as_nsfw_and_graphic() {
        for (present, nsfw, graphic, want) in [
            (true, false, false, (false, false)),
            (true, true, false, (true, false)),
            (true, false, true, (false, true)),
            (true, true, true, (true, true)),
            (false, false, false, (true, true)),
            (false, true, false, (true, true)),
            (false, false, true, (true, true)),
        ] {
            assert_eq!(poster_flags(present, nsfw, graphic), want, "{present} {nsfw} {graphic}");
        }
    }

    #[test]
    fn ranges() {
        assert_eq!(range_of(None, 100), Ok(None));
        assert_eq!(range_of(Some("bytes=0-"), 100), Ok(Some((0, 99))));
        assert_eq!(range_of(Some("bytes=0-1"), 100), Ok(Some((0, 1))));
        assert_eq!(range_of(Some("bytes=10-500"), 100), Ok(Some((10, 99))));
        assert_eq!(range_of(Some("bytes=-10"), 100), Ok(Some((90, 99))));
        assert_eq!(range_of(Some("bytes=-500"), 100), Ok(Some((0, 99))));
        assert_eq!(range_of(Some("bytes=100-"), 100), Err(()));
        assert_eq!(range_of(Some("bytes=-0"), 100), Err(()));
        assert_eq!(range_of(Some("bytes=0-1,5-6"), 100), Ok(None));
        assert_eq!(range_of(Some("bytes=5-1"), 100), Ok(None));
        assert_eq!(range_of(Some("items=0-1"), 100), Ok(None));
        assert_eq!(range_of(Some("bytes=x-1"), 100), Ok(None));
    }
}
