use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{self, Account, Me};
use crate::chat::{audio_id, audio_of, clean_lines, picture_ids, split_pictures, video_id, Audio, AudioRefusal, Video, MAX_TEXT_CHARS, NOT_YOUR_PICTURE, NOT_YOUR_VIDEO, NO_SUCH_LINE};
use crate::media::{self, Kind, Place, Refusal};
use crate::history::{self, Bind, Search};
use crate::presence::{self, Presence};
use crate::{chat_videos, emotes, follows, notify, reactions, shield, shield_optin};
use crate::{ApiError, ApiResult, AppState, Name};

const PAGE: i64 = 50;
const SEARCH_LIMIT: i64 = 50;
const THREADS: i64 = 100;
const RATE_PER_MINUTE: i64 = 60;
const RATE_WINDOW_SECS: i64 = 60;

pub(crate) const NOT_FRIENDS: &str = "not friends. a chat is with someone you follow who follows you back";
pub(crate) const MASCOT_KIND: &str = "mascot";
const NO_SUCH_KIND: &str = "no such kind of message";
const NO_SUCH_MASCOT: &str = "no such mascot";
const MASCOT_ALONE: &str = "a mascot goes alone, with no words or media";
const MASCOT_FIRST: &str = "a wave only starts a chat";

const MOOD_WINDOW_SECS: i64 = 2;
const MOODS_PER_WINDOW: i64 = 1;
const MOOD_LIMIT: &str = "one mood at a time";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mascot {
    Wave,
    Heart,
    Angry,
    Cry,
    Laugh,
    Shock,
    Sleepy,
    Starry,
    Ok,
    Peace,
}

impl Mascot {
    const ALL: [Mascot; 10] = [Mascot::Wave, Mascot::Heart, Mascot::Angry, Mascot::Cry, Mascot::Laugh, Mascot::Shock, Mascot::Sleepy, Mascot::Starry, Mascot::Ok, Mascot::Peace];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Mascot::Wave => "wave",
            Mascot::Heart => "heart",
            Mascot::Angry => "angry",
            Mascot::Cry => "cry",
            Mascot::Laugh => "laugh",
            Mascot::Shock => "shock",
            Mascot::Sleepy => "sleepy",
            Mascot::Starry => "starry",
            Mascot::Ok => "ok",
            Mascot::Peace => "peace",
        }
    }

    pub(crate) fn words(self) -> &'static str {
        match self {
            Mascot::Wave => "waved",
            _ => "sent a mood",
        }
    }

    pub(crate) fn first_only(self) -> bool {
        self == Mascot::Wave
    }

    pub(crate) fn parse(raw: &str) -> Option<Mascot> {
        Self::ALL.into_iter().find(|m| m.name() == raw)
    }
}

fn not_logged_in() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "not logged in")
}

pub(crate) async fn peer(db: &PgPool, me: &Account, name: String) -> Result<Account, ApiError> {
    let name = auth::renamed_to(db, &name).await?.unwrap_or(name);
    if name == me.name {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "that is you"));
    }
    let row: Option<(Uuid, String)> = sqlx::query_as("SELECT id, name FROM streamers WHERE name = $1 AND password_hash IS NOT NULL")
        .bind(&name)
        .fetch_optional(db)
        .await?;
    let (id, name) = row.ok_or_else(|| ApiError::new(StatusCode::FORBIDDEN, NOT_FRIENDS))?;
    Ok(Account { id, name })
}

struct LineRow {
    id: i64,
    from: String,
    text: String,
    at: i64,
    image: Option<String>,
    reply_to: Option<i64>,
    quote_from: Option<String>,
    quote_text: Option<String>,
    quote_avatar: Option<i64>,
    quote_image: Option<String>,
    reactions: Value,
    video: Option<String>,
    quote_video: Option<String>,
    mentions: Vec<String>,
    audio: Option<String>,
    quote_audio: Option<String>,
    call: Option<Value>,
    embed: Option<Value>,
    mascot: Option<String>,
    sealed: Option<Value>,
    notice: Option<String>,
    embed_hidden: bool,
}

impl<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> for LineRow {
    fn from_row(row: &'r sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(LineRow {
            id: row.try_get(0)?,
            from: row.try_get(1)?,
            text: row.try_get(2)?,
            at: row.try_get(3)?,
            image: row.try_get(4)?,
            reply_to: row.try_get(5)?,
            quote_from: row.try_get(6)?,
            quote_text: row.try_get(7)?,
            quote_avatar: row.try_get(8)?,
            quote_image: row.try_get(9)?,
            reactions: row.try_get(10)?,
            video: row.try_get(11)?,
            quote_video: row.try_get(12)?,
            mentions: row.try_get(13)?,
            audio: row.try_get(14)?,
            quote_audio: row.try_get(15)?,
            call: row.try_get(16)?,
            embed: row.try_get(17)?,
            mascot: row.try_get(18)?,
            sealed: row.try_get(19)?,
            notice: row.try_get(20)?,
            embed_hidden: row.try_get(21)?,
        })
    }
}

const LINE_SELECT: &str = concat!(
    "SELECT d.id, f.name, d.text, (EXTRACT(EPOCH FROM d.sent_at) * 1000)::bigint, d.image,
                d.reply_to, qf.name, left(q.text, 120), (EXTRACT(EPOCH FROM qf.avatar_at))::bigint, q.image, ",
    reactions::dm_reactions_sql!(),
    ", d.video, q.video, d.mentions, d.audio, q.audio, d.call, CASE WHEN d.embed_hidden THEN NULL ELSE d.embed END, d.mascot, d.sealed, d.notice, d.embed_hidden
         FROM dms d JOIN streamers f ON f.id = d.from_id
         LEFT JOIN dms q ON q.id = d.reply_to
             AND LEAST(q.from_id, q.to_id) = LEAST(d.from_id, d.to_id) AND GREATEST(q.from_id, q.to_id) = GREATEST(d.from_id, d.to_id)
         LEFT JOIN streamers qf ON qf.id = q.from_id"
);

fn line_json(LineRow { id, from, text, at, image, reply_to, quote_from, quote_text, quote_avatar, quote_image, reactions, video, quote_video, mentions, audio, quote_audio, call, embed, mascot, sealed, notice, embed_hidden }: &LineRow) -> Value {
    let reply = reply_to.map(|reply_to| match quote_from {
        Some(quote_from) => quote_json(&(reply_to, quote_from.clone(), quote_text.clone().unwrap_or_default(), *quote_avatar, quote_image.clone(), quote_video.clone(), quote_audio.clone())),
        None => json!({ "id": reply_to, "gone": true }),
    });
    let mut line = json!({ "id": id, "from": from, "text": text, "at": at, "images": split_pictures(image.clone()), "reply": reply, "reactions": reactions });
    if let Some(video) = Video::parse(video.as_deref()) {
        line["video"] = json!(video);
    }
    if let Some(audio) = Audio::parse(audio.as_deref()) {
        line["audio"] = json!(audio);
    }
    if !mentions.is_empty() {
        line["mentions"] = json!(mentions);
    }
    if let Some(call) = call {
        line["call"] = call.clone();
    }
    if let Some(embed) = crate::unfurl::from_row(embed.clone(), false) {
        line["embed"] = json!(embed);
    }
    mascot_onto(&mut line, mascot.as_deref());
    if let Some(sealed) = sealed {
        line["sealed"] = sealed.clone();
        if *embed_hidden {
            line["embed_hidden"] = json!(true);
        }
    }
    if let Some(notice) = notice {
        line["notice"] = json!(notice);
    }
    line
}

fn mascot_onto(line: &mut Value, mascot: Option<&str>) {
    if let Some(mascot) = mascot {
        line["kind"] = json!(MASCOT_KIND);
        line["mascot"] = json!(mascot);
    }
}

type QuoteRow = (i64, String, String, Option<i64>, Option<String>, Option<String>, Option<String>);

fn quote_json((id, from, text, avatar, image, video, audio): &QuoteRow) -> Value {
    let mut quote = json!({ "id": id, "from": from, "text": text, "verified": true, "avatar": avatar, "images": split_pictures(image.clone()).len() });
    if video.is_some() {
        quote["video"] = json!(true);
    }
    if audio.is_some() {
        quote["audio"] = json!(true);
    }
    quote
}

async fn quote(db: &PgPool, a: Uuid, b: Uuid, id: i64) -> Result<Option<QuoteRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT q.id, f.name, left(q.text, 120), (EXTRACT(EPOCH FROM f.avatar_at))::bigint, q.image, q.video, q.audio
         FROM dms q JOIN streamers f ON f.id = q.from_id
         WHERE q.id = $3 AND LEAST(q.from_id, q.to_id) = LEAST($1, $2) AND GREATEST(q.from_id, q.to_id) = GREATEST($1, $2)",
    )
    .bind(a)
    .bind(b)
    .bind(id)
    .fetch_optional(db)
    .await
}

async fn pictures_exist(db: &PgPool, ids: &[String], who: Uuid) -> Result<(), ApiError> {
    for id in ids {
        match media::check(db, Kind::Image, id, Some(who)).await? {
            Ok(()) => {}
            Err(Refusal::Missing) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "no such picture")),
            Err(Refusal::NotYours) => return Err(ApiError::new(StatusCode::BAD_REQUEST, NOT_YOUR_PICTURE)),
        }
    }
    Ok(())
}

#[derive(Deserialize, Default)]
pub(crate) struct BeforeQuery {
    before: Option<i64>,
}

pub(crate) async fn thread(State(s): State<AppState>, Name(name): Name, Me(me): Me, q: Result<Query<BeforeQuery>, QueryRejection>) -> ApiResult {
    let me = me.ok_or_else(not_logged_in)?;
    let Query(q) = q?;
    let other = peer(&s.db, &me, name).await?;
    let sql = format!(
        "{LINE_SELECT}
         WHERE LEAST(d.from_id, d.to_id) = LEAST($1, $2) AND GREATEST(d.from_id, d.to_id) = GREATEST($1, $2)
           AND ($3::bigint IS NULL OR d.id < $3)
         ORDER BY d.id DESC
         LIMIT $4"
    );
    let mut rows: Vec<LineRow> = sqlx::query_as(&sql).bind(me.id).bind(other.id).bind(q.before).bind(PAGE).fetch_all(&s.db).await?;
    rows.reverse();
    let friends = follows::friends(&s.db, me.id, other.id).await?;
    let mut out = json!({ "name": other.name, "friends": friends, "lines": rows.iter().map(line_json).collect::<Vec<_>>() });
    if shield::gate(&s, Some(me.clone()), s.shield.dms).is_ok() {
        let (on, by, at) = shield_of(&s.db, me.id, other.id).await?;
        let mine = shield::current_key(&s.db, me.id).await?.map(|(kid, _, _)| B64U.encode(kid));
        let theirs = if friends { shield::key_json(&s.db, other.id).await? } else { None };
        out["shield"] = json!({ "on": on, "by": by, "at": at });
        if shield_optin::on_for(&s, &me) {
            let pending = shield_optin::pending(&s.db, me.id, other.id).await?;
            out["shield"]["pending"] = shield_optin::pending_json(pending.as_ref());
            out["shield"]["optin"] = json!(true);
        }
        out["keys"] = json!({ "me": mine, "them": theirs });
    }
    Ok(Json(out))
}

pub(crate) async fn shield_of(db: &PgPool, a: Uuid, b: Uuid) -> Result<(bool, Option<String>, Option<i64>), sqlx::Error> {
    let row: Option<(bool, Option<String>, i64)> = sqlx::query_as(
        "SELECT d.enabled, s.name, (EXTRACT(EPOCH FROM d.changed_at) * 1000)::bigint
         FROM dm_shield d LEFT JOIN streamers s ON s.id = d.changed_by
         WHERE d.a = LEAST($1, $2) AND d.b = GREATEST($1, $2)",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(db)
    .await?;
    Ok(match row {
        Some((on, by, at)) => (on, by, Some(at)),
        None => (false, None, None),
    })
}

async fn shield_on(s: &AppState, a: Uuid, b: Uuid) -> Result<bool, sqlx::Error> {
    if !s.shield.dms {
        return Ok(false);
    }
    Ok(shield_of(&s.db, a, b).await?.0)
}

const SHIELD_ON: &str = "the shield is on in this chat. turn it off to send unencrypted";
const PLAIN_KIND: &str = "plain";

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

async fn search(State(s): State<AppState>, Name(name): Name, Me(me): Me, q: Result<Query<SearchQuery>, QueryRejection>) -> ApiResult {
    let me = me.ok_or_else(not_logged_in)?;
    let Query(q) = q?;
    let search = history::read_search(&q.q)?;
    if search.channel.is_some() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "channel: is for a group's chat"));
    }
    let other = peer(&s.db, &me, name).await?;
    let from = match &search.from {
        Some(asked) => {
            let now = auth::renamed_to(&s.db, asked).await?.unwrap_or_else(|| asked.clone());
            match [&me, &other].into_iter().find(|a| a.name == now) {
                Some(who) => Some(who.id),
                None => return Ok(Json(json!({ "lines": [] }))),
            }
        }
        None => None,
    };
    let (sql, binds) = search_sql(&search, from);
    let mut query = sqlx::query_as::<_, LineRow>(&sql).bind(me.id).bind(other.id);
    for bind in binds {
        query = match bind {
            Bind::Text(text) => query.bind(text),
            Bind::Id(id) => query.bind(id),
            Bind::At(at) => query.bind(at),
        };
    }
    let rows: Vec<LineRow> = query.bind(SEARCH_LIMIT).fetch_all(&s.db).await?;
    Ok(Json(json!({ "lines": rows.iter().map(line_json).collect::<Vec<_>>() })))
}

fn search_sql(search: &Search, from: Option<Uuid>) -> (String, Vec<Bind>) {
    let mut binds: Vec<Bind> = Vec::new();
    let mut clauses: Vec<String> = vec!["d.sealed IS NULL".to_owned(), "d.notice IS NULL".to_owned()];
    let mut placeholder = |bind: Bind| {
        binds.push(bind);
        format!("${}", binds.len() + 2)
    };
    if !search.words.is_empty() {
        let words = placeholder(Bind::Text(search.words.clone()));
        clauses.push(format!("to_tsvector('simple', d.text) @@ websearch_to_tsquery('simple', {words})"));
    }
    if let Some(id) = from {
        let id = placeholder(Bind::Id(id));
        clauses.push(format!("d.from_id = {id}"));
    }
    if search.image {
        clauses.push("d.image IS NOT NULL".to_owned());
    }
    if search.link {
        let link = placeholder(Bind::Text(history::LINK.to_owned()));
        clauses.push(format!("d.text ~* {link}"));
    }
    if search.video {
        let link = placeholder(Bind::Text(history::LINK.to_owned()));
        let hosts = placeholder(Bind::Text(history::VIDEO_LINK.to_owned()));
        clauses.push(format!("(d.video IS NOT NULL OR (d.text ~* {link} AND d.text ~* {hosts}))"));
    }
    if let Some(at) = search.before {
        let at = placeholder(Bind::At(at));
        clauses.push(format!("d.sent_at < {at}"));
    }
    if let Some(at) = search.after {
        let at = placeholder(Bind::At(at));
        clauses.push(format!("d.sent_at >= {at}"));
    }
    let limit = binds.len() + 3;
    let mut sql = format!(
        "{LINE_SELECT}
         WHERE LEAST(d.from_id, d.to_id) = LEAST($1, $2) AND GREATEST(d.from_id, d.to_id) = GREATEST($1, $2)"
    );
    for clause in &clauses {
        sql.push_str(" AND ");
        sql.push_str(clause);
    }
    sql.push_str(&format!(" ORDER BY d.id DESC LIMIT ${limit}"));
    (sql, binds)
}

#[derive(Deserialize)]
struct TextBody {
    #[serde(default)]
    text: String,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    images: Vec<String>,
    #[serde(default)]
    video: Option<String>,
    #[serde(default)]
    audio: Option<String>,
    #[serde(default)]
    reply: Option<i64>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    mascot: Option<String>,
    #[serde(default)]
    sealed: Option<Value>,
    #[serde(default)]
    blobs: Option<Vec<String>>,
}

fn asked_mascot(body: &TextBody) -> Result<Option<Mascot>, &'static str> {
    match body.kind.as_deref() {
        None | Some("text") | Some(PLAIN_KIND) if body.mascot.is_none() => Ok(None),
        None | Some("text") | Some(PLAIN_KIND) => Err(NO_SUCH_KIND),
        Some(MASCOT_KIND) => {
            let mascot = body.mascot.as_deref().and_then(Mascot::parse).ok_or(NO_SUCH_MASCOT)?;
            let alone = body.text.trim().is_empty() && body.image.is_none() && body.images.is_empty() && body.video.is_none() && body.audio.is_none() && body.reply.is_none();
            if alone {
                Ok(Some(mascot))
            } else {
                Err(MASCOT_ALONE)
            }
        }
        Some(_) => Err(NO_SUCH_KIND),
    }
}

fn sends_unsealed(kind: Option<&str>, media: bool) -> bool {
    kind == Some(PLAIN_KIND) && !media
}

async fn insert_mascot(db: &PgPool, from: Uuid, to: Uuid, mascot: Mascot) -> Result<Option<(i64, i64)>, sqlx::Error> {
    if !mascot.first_only() {
        let row: (i64, i64) = sqlx::query_as(
            "INSERT INTO dms (from_id, to_id, text, mascot) VALUES ($1, $2, $3, $4)
             RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
        )
        .bind(from)
        .bind(to)
        .bind(mascot.words())
        .bind(mascot.name())
        .fetch_one(db)
        .await?;
        return Ok(Some(row));
    }
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended(LEAST($1::text, $2::text) || GREATEST($1::text, $2::text), 0))")
        .bind(from)
        .bind(to)
        .execute(&mut *tx)
        .await?;
    let row: Option<(i64, i64)> = sqlx::query_as(
        "INSERT INTO dms (from_id, to_id, text, mascot)
         SELECT $1, $2, $3, $4
         WHERE NOT EXISTS (SELECT 1 FROM dms WHERE LEAST(from_id, to_id) = LEAST($1, $2) AND GREATEST(from_id, to_id) = GREATEST($1, $2))
         RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
    )
    .bind(from)
    .bind(to)
    .bind(mascot.words())
    .bind(mascot.name())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row)
}

async fn mood_turn(redis: &crate::timings::Redis, name: &str) -> Result<(), ApiError> {
    let (n, ttl) = crate::ratelimit::hit(redis, &format!("rl:dmmood:name:{name}"), MOOD_WINDOW_SECS).await?;
    if n > MOODS_PER_WINDOW {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, MOOD_LIMIT).retry_after(if ttl > 0 { ttl } else { MOOD_WINDOW_SECS }));
    }
    Ok(())
}

async fn send_mascot(s: &AppState, me: &Account, name: String, mascot: Mascot) -> Result<(StatusCode, Json<Value>), ApiError> {
    let other = peer(&s.db, me, name).await?;
    if !follows::friends(&s.db, me.id, other.id).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, NOT_FRIENDS));
    }
    crate::auth::limit(s, &format!("rl:dm:name:{}", me.name), RATE_WINDOW_SECS, RATE_PER_MINUTE, "slow down").await?;
    if !mascot.first_only() {
        mood_turn(&s.redis, &me.name).await?;
    }
    let (id, at) = insert_mascot(&s.db, me.id, other.id, mascot).await?.ok_or_else(|| ApiError::new(StatusCode::CONFLICT, MASCOT_FIRST))?;
    let text = mascot.words();
    mark_read(&s.db, me.id, other.id, id).await?;
    notify::messaged(s, &other, me, text).await;
    let mut r = s.redis.clone();
    presence::publish_dm(&mut r, &me.name, &other.name, id, text, &[], (None, None), at, &me.id.to_string(), None, &[], None, Some(mascot.name())).await;
    log::info!("{}: dm to {} (a {} mascot)", me.name, other.name, mascot.name());
    let mut line = json!({ "id": id, "from": me.name, "to": other.name, "text": text, "at": at, "images": [], "reply": null });
    mascot_onto(&mut line, Some(mascot.name()));
    Ok((StatusCode::CREATED, Json(line)))
}

async fn send(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<TextBody>, JsonRejection>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    if body.kind.as_deref() == Some("sealed") {
        return send_sealed(&s, me, name, body).await;
    }
    if let Some(mascot) = asked_mascot(&body).map_err(|why| ApiError::new(StatusCode::BAD_REQUEST, why))? {
        return send_mascot(&s, &me, name, mascot).await;
    }
    let text = clean_lines(&body.text);
    let images = picture_ids(body.image, body.images).map_err(|why| ApiError::new(StatusCode::BAD_REQUEST, why))?;
    let video = video_id(body.video).map_err(|why| ApiError::new(StatusCode::BAD_REQUEST, why))?;
    let audio = audio_id(body.audio).map_err(|why| ApiError::new(StatusCode::BAD_REQUEST, why))?;
    if text.is_empty() && images.is_empty() && video.is_none() && audio.is_none() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "nothing to say"));
    }
    if emotes::shown_chars(&text) > MAX_TEXT_CHARS || text.chars().count() > emotes::max_raw_chars(MAX_TEXT_CHARS) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "too long"));
    }
    let other = peer(&s.db, &me, name).await?;
    if !follows::friends(&s.db, me.id, other.id).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, NOT_FRIENDS));
    }
    let unsealed = sends_unsealed(body.kind.as_deref(), !images.is_empty() || video.is_some() || audio.is_some());
    if !unsealed && shield_on(&s, me.id, other.id).await? {
        return Err(ApiError::new(StatusCode::CONFLICT, SHIELD_ON));
    }
    crate::auth::limit(&s, &format!("rl:dm:name:{}", me.name), RATE_WINDOW_SECS, RATE_PER_MINUTE, "slow down").await?;
    let text = emotes::settle(&s.db, Some(me.id), &text).await;
    let mentions = crate::mentions::resolve(&s.db, &text).await;
    pictures_exist(&s.db, &images, me.id).await?;
    let video = match video {
        Some(id) => {
            match media::check(&s.db, Kind::Video, &id, Some(me.id)).await? {
                Ok(()) => {}
                Err(Refusal::Missing) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "no such video")),
                Err(Refusal::NotYours) => return Err(ApiError::new(StatusCode::BAD_REQUEST, NOT_YOUR_VIDEO)),
            }
            match chat_videos::video_of(&s.db, &id).await? {
                Some(video) => Some(video),
                None => return Err(ApiError::new(StatusCode::BAD_REQUEST, "no such video")),
            }
        }
        None => None,
    };
    let audio = match audio_of(&s.db, audio.as_deref(), Some(me.id)).await {
        Ok(audio) => audio,
        Err(AudioRefusal::Words(words)) => return Err(ApiError::new(StatusCode::BAD_REQUEST, words)),
        Err(AudioRefusal::Db(e)) => return Err(e.into()),
    };
    {
        let mut all: Vec<&str> = images.iter().map(String::as_str).collect();
        if let Some(video) = &video {
            all.push(&video.poster);
        }
        if let Err(why) = crate::moderate::may_post(&s.db, &all, crate::moderate::PlaceKind::Dm).await? {
            return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, why));
        }
    }
    let reply = match body.reply {
        Some(id) => Some(quote(&s.db, me.id, other.id, id).await?.ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, NO_SUCH_LINE))?),
        None => None,
    };
    let reply = reply.as_ref().map(quote_json);
    crate::chat::mark_posted(&s.db, &Place::dm(me.id, other.id), &images, video.as_ref(), audio.as_ref()).await?;
    let image = if images.is_empty() { None } else { Some(images.join(",")) };
    let (id, at) = insert(&s.db, me.id, other.id, &text, image.as_deref(), body.reply, (video.as_ref(), audio.as_ref()), &mentions).await?;
    mark_read(&s.db, me.id, other.id, id).await?;
    notify::messaged(&s, &other, &me, &text).await;
    let mut r = s.redis.clone();
    presence::publish_dm(&mut r, &me.name, &other.name, id, &text, &images, (video.as_ref(), audio.as_ref()), at, &me.id.to_string(), reply.as_ref(), &mentions, None, None).await;
    if let Some(url) = crate::unfurl::wanted(&text) {
        crate::unfurl::enqueue(&mut r, &crate::unfurl::Job::Dm { id, from: me.id, to: other.id, url, at: crate::unfurl::now_ms() }).await;
    }
    log::info!(
        "{}: dm to {} ({} chars, {} pictures{}{})",
        me.name,
        other.name,
        text.chars().count(),
        images.len(),
        if video.is_some() { ", a video" } else { "" },
        if audio.is_some() { ", a voice message" } else { "" }
    );
    let mut line = json!({ "id": id, "from": me.name, "to": other.name, "text": text, "at": at, "images": images, "reply": reply });
    if let Some(video) = &video {
        line["video"] = json!(video);
    }
    if let Some(audio) = &audio {
        line["audio"] = json!(audio);
    }
    if !mentions.is_empty() {
        line["mentions"] = json!(mentions);
    }
    Ok((StatusCode::CREATED, Json(line)))
}

#[allow(clippy::too_many_arguments)]
async fn insert(db: &PgPool, from: Uuid, to: Uuid, text: &str, image: Option<&str>, reply: Option<i64>, (video, audio): (Option<&Video>, Option<&Audio>), mentions: &[String]) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "INSERT INTO dms (from_id, to_id, text, image, reply_to, video, mentions, audio) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
    )
    .bind(from)
    .bind(to)
    .bind(text)
    .bind(image)
    .bind(reply)
    .bind(video.map(Video::stored))
    .bind(mentions)
    .bind(audio.map(Audio::stored))
    .fetch_one(db)
    .await
}

pub(crate) async fn call_line(s: &AppState, caller: &Account, callee: &Account, text: &str, call: &Value) -> Result<(), ApiError> {
    let (id, at): (i64, i64) = sqlx::query_as(
        "INSERT INTO dms (from_id, to_id, text, call) VALUES ($1, $2, $3, $4)
         RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
    )
    .bind(caller.id)
    .bind(callee.id)
    .bind(text)
    .bind(call)
    .fetch_one(&s.db)
    .await?;
    mark_read(&s.db, caller.id, callee.id, id).await?;
    let mut r = s.redis.clone();
    presence::publish_dm(&mut r, &caller.name, &callee.name, id, text, &[], (None, None), at, &caller.id.to_string(), None, &[], Some(call), None).await;
    Ok(())
}

#[derive(Deserialize)]
struct ReactBody {
    id: i64,
    emoji: String,
    on: bool,
}

const REACT_PER_MINUTE: i64 = 120;

async fn react(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<ReactBody>, JsonRejection>) -> ApiResult {
    let me = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let Some(emoji) = reactions::shaped(&body.emoji) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, reactions::NOT_A_REACTION));
    };
    let other = peer(&s.db, &me, name).await?;
    if !follows::friends(&s.db, me.id, other.id).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, NOT_FRIENDS));
    }
    crate::auth::limit(&s, &format!("rl:dmreact:name:{}", me.name), RATE_WINDOW_SECS, REACT_PER_MINUTE, "slow down").await?;
    if quote(&s.db, me.id, other.id, body.id).await?.is_none() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, NO_SUCH_LINE));
    }
    if body.on && !reactions::may_put(&s.db, me.id, &emoji).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, reactions::NOT_YOURS));
    }
    match reactions::set_dm(&s.db, body.id, me.id, &emoji, body.on).await? {
        reactions::Set::Changed => {
            let mut r = s.redis.clone();
            presence::publish_dm_react(&mut r, &me.name, &other.name, body.id, &emoji, body.on).await;
        }
        reactions::Set::Same => {}
        reactions::Set::TooMany => return Err(ApiError::new(StatusCode::BAD_REQUEST, reactions::TOO_MANY)),
    }
    let now: Value = sqlx::query_scalar(concat!("SELECT ", reactions::dm_reactions_sql!(), " FROM dms d WHERE d.id = $1"))
        .bind(body.id)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({ "id": body.id, "reactions": now })))
}

async fn hide_embed(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<IdBody>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let other = peer(&s.db, &me, name).await?;
    let hid = sqlx::query("UPDATE dms SET embed_hidden = true, embed = NULL WHERE id = $1 AND from_id = $2 AND to_id = $3")
        .bind(body.id)
        .bind(me.id)
        .bind(other.id)
        .execute(&s.db)
        .await?;
    if hid.rows_affected() == 0 {
        let theirs: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM dms WHERE id = $1 AND from_id = $2 AND to_id = $3)")
            .bind(body.id)
            .bind(other.id)
            .bind(me.id)
            .fetch_one(&s.db)
            .await?;
        return Err(if theirs { ApiError::new(StatusCode::FORBIDDEN, "only who sent it hides its embed") } else { ApiError::new(StatusCode::NOT_FOUND, NO_SUCH_LINE) });
    }
    crate::unfurl::publish_dm(&mut s.redis.clone(), &me.name, &other.name, body.id, None).await;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) const NOT_YOUR_LINE: &str = "only who sent it deletes it";

#[derive(Debug, Default, PartialEq)]
struct Unsaid {
    pictures: Vec<String>,
    audio: Vec<String>,
    blobs: Vec<Uuid>,
}

async fn unsay<C: redis::AsyncCommands>(db: &PgPool, r: &mut C, me: &Account, other: &Account, id: i64) -> Result<Unsaid, ApiError> {
    let gone: Option<(Option<String>, Option<String>, Option<String>, Vec<Uuid>)> = sqlx::query_as(
        "WITH gone AS (DELETE FROM dms WHERE id = $1 AND from_id = $2 AND to_id = $3 RETURNING id, image, video, audio),
              blobs AS (DELETE FROM shield_blobs WHERE dm_id IN (SELECT id FROM gone) RETURNING id)
         SELECT image, video, audio, ARRAY(SELECT id FROM blobs) FROM gone",
    )
        .bind(id)
        .bind(me.id)
        .bind(other.id)
        .fetch_optional(db)
        .await?;
    let Some((image, video, audio, blobs)) = gone else {
        let theirs: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM dms WHERE id = $1 AND from_id = $2 AND to_id = $3)")
            .bind(id)
            .bind(other.id)
            .bind(me.id)
            .fetch_one(db)
            .await?;
        return Err(if theirs { ApiError::new(StatusCode::FORBIDDEN, NOT_YOUR_LINE) } else { ApiError::new(StatusCode::NOT_FOUND, NO_SUCH_LINE) });
    };
    if let Err(e) = notify::dm_unsaid(db, other.id, me.id).await {
        log::warn!("{}: clear the dm notice to {}: {e}", me.name, other.name);
    }
    presence::publish_dm_delete(r, &me.name, &other.name, id).await;
    let mut pictures = split_pictures(image);
    if let Some(video) = Video::parse(video.as_deref()) {
        pictures.push(video.poster);
    }
    Ok(Unsaid { pictures, audio: Audio::parse(audio.as_deref()).map(|a| a.id).into_iter().collect(), blobs })
}

async fn still_said(db: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM dms WHERE $1 = ANY(string_to_array(image, ',')) OR split_part(video, ',', 2) = $1 OR split_part(audio, ',', 1) = $1)",
    )
    .bind(id)
    .fetch_one(db)
    .await
}

async fn let_go(s: &AppState, me: &Account, unsaid: Unsaid) {
    crate::shield_media::forget(s, &unsaid.blobs).await;
    for raw in unsaid.pictures {
        let Ok(id) = Uuid::parse_str(&raw) else { continue };
        let mime: Result<Option<String>, sqlx::Error> = async {
            if still_said(&s.db, &raw).await? {
                return Ok(None);
            }
            sqlx::query_scalar("SELECT mime FROM chat_images WHERE id = $1").bind(id).fetch_optional(&s.db).await
        }
        .await;
        match mime {
            Ok(Some(mime)) => {
                if let Err(e) = crate::chat_images::remove(s, me, id, &mime).await {
                    log::warn!("{}: let go of dm picture {id}: {}", me.name, e.message());
                }
            }
            Ok(None) => {}
            Err(e) => log::warn!("{}: let go of dm picture {id}: {e}", me.name),
        }
    }
    for raw in unsaid.audio {
        let Ok(id) = Uuid::parse_str(&raw) else { continue };
        let row: Result<Option<(String, Option<String>)>, sqlx::Error> = async {
            if still_said(&s.db, &raw).await? {
                return Ok(None);
            }
            sqlx::query_as("SELECT mime, posted_kind FROM chat_audio WHERE id = $1").bind(id).fetch_optional(&s.db).await
        }
        .await;
        match row {
            Ok(Some((mime, posted))) => {
                if let Err(e) = crate::chat_audio::remove(s, me, id, &mime, posted.as_deref()).await {
                    log::warn!("{}: let go of dm voice message {id}: {}", me.name, e.message());
                }
            }
            Ok(None) => {}
            Err(e) => log::warn!("{}: let go of dm voice message {id}: {e}", me.name),
        }
    }
}

async fn delete(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<IdBody>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let other = peer(&s.db, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmdelete:name:{}", me.name), RATE_WINDOW_SECS, RATE_PER_MINUTE, "slow down").await?;
    let mut r = s.redis.clone();
    let unsaid = unsay(&s.db, &mut r, &me, &other, body.id).await?;
    log::info!("{}: deleted dm {} to {}", me.name, body.id, other.name);
    let_go(&s, &me, unsaid).await;
    Ok(StatusCode::NO_CONTENT)
}

const PURGE_BATCH: i64 = 500;
const DMPURGE_PER_HOUR: i64 = 5;

async fn unsay_plaintext<C: redis::AsyncCommands>(db: &PgPool, r: &mut C, me: &Account, other: &Account) -> Result<(Vec<i64>, Unsaid), ApiError> {
    let gone: Vec<(i64, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "WITH pick AS (
            SELECT id FROM dms WHERE from_id = $1 AND to_id = $2 AND sealed IS NULL AND notice IS NULL AND call IS NULL ORDER BY id LIMIT $3
         )
         DELETE FROM dms d USING pick WHERE d.id = pick.id RETURNING d.id, d.image, d.video, d.audio",
    )
    .bind(me.id)
    .bind(other.id)
    .bind(PURGE_BATCH)
    .fetch_all(db)
    .await?;
    if gone.is_empty() {
        return Ok((Vec::new(), Unsaid::default()));
    }
    if let Err(e) = notify::dm_unsaid(db, other.id, me.id).await {
        log::warn!("{}: clear the dm notice to {}: {e}", me.name, other.name);
    }
    let mut ids = Vec::with_capacity(gone.len());
    let mut unsaid = Unsaid::default();
    for (id, image, video, audio) in gone {
        ids.push(id);
        unsaid.pictures.extend(split_pictures(image));
        if let Some(video) = Video::parse(video.as_deref()) {
            unsaid.pictures.push(video.poster);
        }
        if let Some(audio) = Audio::parse(audio.as_deref()) {
            unsaid.audio.push(audio.id);
        }
    }
    ids.sort_unstable();
    presence::publish_dm_delete_many(r, &me.name, &other.name, &ids).await;
    Ok((ids, unsaid))
}

async fn delete_plaintext(State(s): State<AppState>, Name(name): Name, Me(me): Me) -> ApiResult {
    let me = shield::gate(&s, me, s.shield.dms)?;
    let other = peer(&s.db, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmpurge:{}", me.id), HOUR_SECS, DMPURGE_PER_HOUR, "slow down").await?;
    let mut r = s.redis.clone();
    let mut deleted = 0;
    loop {
        let (ids, unsaid) = unsay_plaintext(&s.db, &mut r, &me, &other).await?;
        deleted += ids.len();
        let last = (ids.len() as i64) < PURGE_BATCH;
        let_go(&s, &me, unsaid).await;
        if last {
            break;
        }
    }
    log::info!("{}: deleted {deleted} plaintext dms to {}", me.name, other.name);
    Ok(Json(json!({ "deleted": deleted })))
}

async fn mark_read(db: &PgPool, reader: Uuid, peer: Uuid, id: i64) -> Result<bool, sqlx::Error> {
    let moved = sqlx::query(
        "INSERT INTO dm_reads (reader_id, peer_id, last_read_id) VALUES ($1, $2, $3)
         ON CONFLICT (reader_id, peer_id) DO UPDATE SET last_read_id = EXCLUDED.last_read_id, read_at = now()
         WHERE dm_reads.last_read_id < EXCLUDED.last_read_id",
    )
    .bind(reader)
    .bind(peer)
    .bind(id)
    .execute(db)
    .await?;
    let moved = moved.rows_affected() > 0;
    if moved {
        notify::dm_read(db, reader, peer).await?;
    }
    Ok(moved)
}

#[derive(Deserialize)]
struct IdBody {
    id: i64,
}

async fn read(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<IdBody>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let other = peer(&s.db, &me, name).await?;
    if mark_read(&s.db, me.id, other.id, body.id).await? {
        let mut r = s.redis.clone();
        presence::publish_dm_read(&mut r, &me.name, &other.name, &other.id.to_string(), body.id).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

type ThreadRow = (Uuid, String, bool, Option<i64>, String, String, i64, String, String, i64, i64, Option<String>, Option<String>, Vec<String>, Option<String>, Option<String>);

async fn list(State(s): State<AppState>, Me(me): Me) -> ApiResult {
    let me = me.ok_or_else(not_logged_in)?;
    let rows: Vec<ThreadRow> = sqlx::query_as(
        "WITH mine AS (
            SELECT CASE WHEN from_id = $1 THEN to_id ELSE from_id END AS peer_id, max(id) AS last_id
            FROM dms WHERE from_id = $1 OR to_id = $1
            GROUP BY 1
         )
         SELECT s.id, s.name, s.password_hash IS NOT NULL, (EXTRACT(EPOCH FROM s.avatar_at))::bigint, s.bio, s.status,
                d.id, f.name, d.text, (EXTRACT(EPOCH FROM d.sent_at) * 1000)::bigint,
                (SELECT count(*) FROM dms u
                  WHERE u.from_id = m.peer_id AND u.to_id = $1
                    AND u.id > COALESCE((SELECT r.last_read_id FROM dm_reads r WHERE r.reader_id = $1 AND r.peer_id = m.peer_id), 0)),
                d.image, d.video, d.mentions, d.audio, d.mascot
         FROM mine m
         JOIN streamers s ON s.id = m.peer_id
         JOIN dms d ON d.id = m.last_id
         JOIN streamers f ON f.id = d.from_id
         ORDER BY d.id DESC
         LIMIT $2",
    )
    .bind(me.id)
    .bind(THREADS)
    .fetch_all(&s.db)
    .await?;
    let people: Vec<_> = rows.iter().map(|r| follows::choice(&r.1, &r.5)).collect();
    let words = follows::words(&s, &people).await?;
    let gated = shield::gate(&s, Some(me.clone()), s.shield.dms).is_ok();
    let (shielded, marks) = if gated { thread_marks(&s.db, me.id, &rows.iter().map(|r| r.6).collect::<Vec<_>>()).await? } else { Default::default() };
    let out = rows.iter().map(|(peer, name, verified, avatar, bio, _, id, from, text, at, unread, image, video, mentions, audio, mascot)| {
        let (live, word) = words.get(name).copied().unwrap_or((false, Presence::Offline));
        let mut last = json!({ "id": id, "from": from, "text": text, "at": at, "images": split_pictures(image.clone()), "video": Video::parse(video.as_deref()), "audio": Audio::parse(audio.as_deref()) });
        if !mentions.is_empty() {
            last["mentions"] = json!(mentions);
        }
        mascot_onto(&mut last, mascot.as_deref());
        if let Some((sealed, notice)) = marks.get(id) {
            last["text"] = json!("");
            if *sealed {
                last["sealed"] = json!(true);
            }
            if let Some(notice) = notice {
                last["notice"] = json!(notice);
            }
        }
        let mut thread = json!({
            "id": peer.to_string(),
            "name": name, "verified": verified, "avatar": avatar, "bio": bio, "live": live, "presence": word,
            "last": last, "unread": unread,
        });
        if gated {
            thread["shield_on"] = json!(shielded.contains(peer));
        }
        thread
    });
    Ok(Json(Value::Array(out.collect())))
}

type Marks = (std::collections::HashSet<Uuid>, std::collections::HashMap<i64, (bool, Option<String>)>);

async fn thread_marks(db: &PgPool, me: Uuid, last_ids: &[i64]) -> Result<Marks, sqlx::Error> {
    let shielded: Vec<Uuid> = sqlx::query_scalar("SELECT CASE WHEN a = $1 THEN b ELSE a END FROM dm_shield WHERE (a = $1 OR b = $1) AND enabled")
        .bind(me)
        .fetch_all(db)
        .await?;
    let marks: Vec<(i64, bool, Option<String>)> = sqlx::query_as("SELECT id, sealed IS NOT NULL, notice FROM dms WHERE id = ANY($1) AND (sealed IS NOT NULL OR notice IS NOT NULL)")
        .bind(last_ids)
        .fetch_all(db)
        .await?;
    Ok((shielded.into_iter().collect(), marks.into_iter().map(|(id, sealed, notice)| (id, (sealed, notice))).collect()))
}

#[derive(Deserialize)]
pub(crate) struct ShieldBody {
    on: bool,
    sealed: Value,
}

pub(crate) const DMSHIELD_PER_HOUR: i64 = 30;
pub(crate) const HOUR_SECS: i64 = 60 * 60;
const NUDGE_SECS: i64 = 24 * 60 * 60;
const SHIELD_FIRST: &str = "turn the shield on first";
const NUDGE_WORDS: &str = "wants to chat privately";

pub(crate) async fn friend_of(s: &AppState, me: &Account, name: String) -> Result<Account, ApiError> {
    let other = peer(&s.db, me, name).await?;
    if !follows::friends(&s.db, me.id, other.id).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, NOT_FRIENDS));
    }
    Ok(other)
}

fn checked_env(raw: &Value, me: Uuid, other: Uuid, mine: &(Vec<u8>, Vec<u8>, Vec<u8>), theirs: &(Vec<u8>, Vec<u8>, Vec<u8>)) -> Result<Option<[u8; 16]>, ApiError> {
    match shield::check_env(raw, me, other, &mine.0, &theirs.0, &mine.2) {
        Ok(mid) => Ok(Some(mid)),
        Err(shield::EnvRefusal::KeysChanged) => Ok(None),
        Err(why) => Err(why.into_error()),
    }
}

pub(crate) async fn insert_sealed<'e, E: sqlx::PgExecutor<'e>>(ex: E, from: Uuid, to: Uuid, env: &Value, mid: &[u8], notice: Option<&str>) -> Result<(i64, i64), ApiError> {
    let row: Result<(i64, i64), sqlx::Error> = sqlx::query_as(
        "INSERT INTO dms (from_id, to_id, text, sealed, sealed_v, sealed_mid, notice) VALUES ($1, $2, '', $3, 1, $4, $5)
         RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
    )
    .bind(from)
    .bind(to)
    .bind(env)
    .bind(mid)
    .bind(notice)
    .fetch_one(ex)
    .await;
    match row {
        Ok(row) => Ok(row),
        Err(e) if crate::unique_violation(&e) => Err(ApiError::new(StatusCode::CONFLICT, "already sent")),
        Err(e) => Err(e.into()),
    }
}

async fn send_sealed(s: &AppState, me: Account, name: String, body: TextBody) -> Result<(StatusCode, Json<Value>), ApiError> {
    let me = shield::gate(s, Some(me), s.shield.dms)?;
    let other = friend_of(s, &me, name).await?;
    crate::auth::limit(s, &format!("rl:dm:name:{}", me.name), RATE_WINDOW_SECS, RATE_PER_MINUTE, "slow down").await?;
    let blobs = crate::shield_media::blob_ids(body.blobs.as_deref().unwrap_or_default())?;
    let env = body.sealed.ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "bad envelope"))?;
    let (Some(mine), Some(theirs)) = (shield::current_key(&s.db, me.id).await?, shield::current_key(&s.db, other.id).await?) else {
        return Err(ApiError::new(StatusCode::CONFLICT, SHIELD_FIRST));
    };
    if !shield_of(&s.db, me.id, other.id).await?.0 {
        return Err(ApiError::new(StatusCode::CONFLICT, SHIELD_FIRST));
    }
    let Some(mid) = checked_env(&env, me.id, other.id, &mine, &theirs)? else {
        return shield::keys_changed(&s.db, me.id, other.id).await;
    };
    let mut tx = s.db.begin().await?;
    let (id, at) = insert_sealed(&mut *tx, me.id, other.id, &env, &mid, None).await?;
    crate::shield_media::attach_dm(&mut tx, &blobs, me.id, other.id, id).await?;
    tx.commit().await?;
    mark_read(&s.db, me.id, other.id, id).await?;
    notify::messaged_sealed(s, &other, &me).await;
    let mut r = s.redis.clone();
    presence::publish_dm_sealed(&mut r, &me.name, &other.name, id, at, &me.id.to_string(), Some(&env), None).await;
    let bytes = serde_json::to_vec(&env).map(|b| b.len()).unwrap_or(0);
    log::info!("{}: sealed dm to {} ({} bytes, {} blobs)", me.name, other.name, bytes, blobs.len());
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "from": me.name, "to": other.name, "text": "", "at": at, "images": [], "reply": null, "sealed": env }))))
}

pub(crate) async fn set_shield(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<ShieldBody>, JsonRejection>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let me = shield::gate(&s, me, s.shield.dms)?;
    let Json(body) = body?;
    let other = friend_of(&s, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmshield:{}", me.id), HOUR_SECS, DMSHIELD_PER_HOUR, "too many shield changes").await?;
    let Some(mine) = shield::current_key(&s.db, me.id).await? else {
        return Err(ApiError::new(StatusCode::CONFLICT, "set up private messaging first"));
    };
    let Some(theirs) = shield::current_key(&s.db, other.id).await? else {
        return Ok((StatusCode::CONFLICT, Json(json!({ "error": "they haven't set up private messaging", "nudge": true }))));
    };
    let optin = shield_optin::on_for(&s, &me);
    if optin && !body.on {
        return Ok((StatusCode::CONFLICT, Json(json!({ "error": shield_optin::STAYS_ON, "code": "stays_on" }))));
    }
    let now: Option<(bool, Option<String>, i64, Option<i64>)> = sqlx::query_as(
        "SELECT d.enabled, s.name, (EXTRACT(EPOCH FROM d.changed_at) * 1000)::bigint, d.control_id
         FROM dm_shield d LEFT JOIN streamers s ON s.id = d.changed_by
         WHERE d.a = LEAST($1, $2) AND d.b = GREATEST($1, $2)",
    )
    .bind(me.id)
    .bind(other.id)
    .fetch_optional(&s.db)
    .await?;
    let was_on = now.as_ref().is_some_and(|n| n.0);
    if was_on == body.on {
        let (by, at, id) = now.map(|(_, by, at, id)| (by, Some(at), id)).unwrap_or((None, None, None));
        return Ok((StatusCode::OK, Json(json!({ "on": body.on, "by": by, "at": at, "id": id }))));
    }
    let Some(mid) = checked_env(&body.sealed, me.id, other.id, &mine, &theirs)? else {
        return shield::keys_changed(&s.db, me.id, other.id).await;
    };
    let notice = if body.on { "shield_on" } else { "shield_off" };
    let (id, at) = if optin {
        match shield_optin::accept(&s.db, me.id, other.id, &body.sealed, &mid).await? {
            shield_optin::Accepted::On { id, at } => (id, at),
            shield_optin::Accepted::Already { by, at, id } => return Ok((StatusCode::OK, Json(json!({ "on": true, "by": by, "at": at, "id": id })))),
            shield_optin::Accepted::AskFirst => return Ok((StatusCode::CONFLICT, Json(json!({ "error": shield_optin::ASK_FIRST, "code": "ask_first" })))),
            shield_optin::Accepted::Yours => return Ok((StatusCode::CONFLICT, Json(json!({ "error": shield_optin::WAITING, "code": "yours" })))),
        }
    } else {
        flip(&s.db, me.id, other.id, body.on, &body.sealed, &mid).await?
    };
    mark_read(&s.db, me.id, other.id, id).await?;
    let mut r = s.redis.clone();
    presence::publish_dm_sealed(&mut r, &me.name, &other.name, id, at, &me.id.to_string(), Some(&body.sealed), Some(notice)).await;
    if optin {
        presence::publish_dm_shield_req(&mut r, &me.name, &other.name, None, None, "on").await;
        log::info!("{}: shield request from {} accepted", me.name, other.name);
    }
    log::info!("{}: shield {} with {}", me.name, if body.on { "on" } else { "off" }, other.name);
    Ok((StatusCode::OK, Json(json!({ "on": body.on, "by": me.name, "at": at, "id": id }))))
}

#[derive(Deserialize)]
pub(crate) struct ShieldOffBody {
    sealed: Value,
}

pub(crate) async fn shield_off(State(s): State<AppState>, Name(name): Name, Me(me): Me, body: Result<Json<ShieldOffBody>, JsonRejection>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let me = shield::gate(&s, me, s.shield.dms)?;
    let Json(body) = body?;
    let other = friend_of(&s, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmshield:{}", me.id), HOUR_SECS, DMSHIELD_PER_HOUR, "too many shield changes").await?;
    let (on, by, at) = shield_of(&s.db, me.id, other.id).await?;
    if !on {
        return Ok((StatusCode::OK, Json(json!({ "on": false, "by": by, "at": at, "id": null }))));
    }
    let (Some(mine), Some(theirs)) = (shield::current_key(&s.db, me.id).await?, shield::current_key(&s.db, other.id).await?) else {
        return Err(ApiError::new(StatusCode::CONFLICT, "set up private messaging first"));
    };
    let Some(mid) = checked_env(&body.sealed, me.id, other.id, &mine, &theirs)? else {
        return shield::keys_changed(&s.db, me.id, other.id).await;
    };
    let (id, at) = flip(&s.db, me.id, other.id, false, &body.sealed, &mid).await?;
    mark_read(&s.db, me.id, other.id, id).await?;
    let mut r = s.redis.clone();
    presence::publish_dm_sealed(&mut r, &me.name, &other.name, id, at, &me.id.to_string(), Some(&body.sealed), Some("shield_off")).await;
    log::info!("{}: shield off with {} from settings", me.name, other.name);
    Ok((StatusCode::OK, Json(json!({ "on": false, "by": me.name, "at": at, "id": id }))))
}

async fn flip(db: &PgPool, me: Uuid, other: Uuid, on: bool, env: &Value, mid: &[u8]) -> Result<(i64, i64), ApiError> {
    let notice = if on { "shield_on" } else { "shield_off" };
    let mut tx = db.begin().await?;
    let (id, at) = insert_sealed(&mut *tx, me, other, env, mid, Some(notice)).await?;
    upsert_shield(&mut *tx, me, other, on, id).await?;
    tx.commit().await?;
    Ok((id, at))
}

pub(crate) async fn upsert_shield<'e, E: sqlx::PgExecutor<'e>>(ex: E, me: Uuid, other: Uuid, on: bool, control: i64) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO dm_shield (a, b, enabled, changed_by, control_id, changed_at) VALUES (LEAST($1, $2), GREATEST($1, $2), $3, $1, $4, now())
         ON CONFLICT (a, b) DO UPDATE SET enabled = EXCLUDED.enabled, changed_by = EXCLUDED.changed_by, control_id = EXCLUDED.control_id, changed_at = now()",
    )
    .bind(me)
    .bind(other)
    .bind(on)
    .bind(control)
    .execute(ex)
    .await?;
    Ok(())
}

async fn nudge(State(s): State<AppState>, Name(name): Name, Me(me): Me) -> Result<Response, ApiError> {
    let me = shield::gate(&s, me, s.shield.dms)?;
    let other = friend_of(&s, &me, name).await?;
    let (lo, hi) = if me.id < other.id { (me.id, other.id) } else { (other.id, me.id) };
    let fresh: Option<String> = redis::cmd("SET")
        .arg(format!("shield:nudge:{lo}:{hi}"))
        .arg(1)
        .arg("NX")
        .arg("EX")
        .arg(NUDGE_SECS)
        .query_async(&mut s.redis.clone())
        .await?;
    if fresh.is_none() {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let (id, at): (i64, i64) = sqlx::query_as(
        "INSERT INTO dms (from_id, to_id, text, notice) VALUES ($1, $2, '', 'shield_nudge')
         RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
    )
    .bind(me.id)
    .bind(other.id)
    .fetch_one(&s.db)
    .await?;
    mark_read(&s.db, me.id, other.id, id).await?;
    let mut r = s.redis.clone();
    presence::publish_dm_sealed(&mut r, &me.name, &other.name, id, at, &me.id.to_string(), None, Some("shield_nudge")).await;
    notify::messaged(&s, &other, &me, NUDGE_WORDS).await;
    log::info!("{}: nudged {} to chat privately", me.name, other.name);
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "from": me.name, "to": other.name, "text": "", "at": at, "images": [], "reply": null, "notice": "shield_nudge" }))).into_response())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/dms", get(list))
        .route("/api/dm/{name}", get(thread).post(send))
        .route("/api/dm/{name}/read", put(read))
        .route("/api/dm/{name}/react", put(react))
        .route("/api/dm/{name}/embed/hide", post(hide_embed))
        .route("/api/dm/{name}/delete", post(delete))
        .route("/api/dm/{name}/delete-plaintext", post(delete_plaintext))
        .route("/api/dm/{name}/search", get(search))
        .route("/api/dm/{name}/shield", put(set_shield))
        .route("/api/dm/{name}/shield/nudge", post(nudge))
        .route("/api/dm/{name}/shield/off", post(shield_off))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, NaiveDate, NaiveTime, Utc};

    fn utc(day: &str) -> DateTime<Utc> {
        NaiveDate::parse_from_str(day, "%Y-%m-%d").unwrap().and_time(NaiveTime::MIN).and_utc()
    }

    #[test]
    fn the_query_binds_the_pair_then_each_thing_asked_and_the_limit_last() {
        let id = Uuid::nil();
        let s = history::parse_search("from:bob has:video hello before:2026-10-30").unwrap();
        let (sql, binds) = search_sql(&s, Some(id));
        assert!(sql.contains("LEAST(d.from_id, d.to_id) = LEAST($1, $2) AND GREATEST(d.from_id, d.to_id) = GREATEST($1, $2)"));
        assert!(sql.contains("to_tsvector('simple', d.text) @@ websearch_to_tsquery('simple', $3)"));
        assert!(sql.contains("d.from_id = $4"));
        assert!(sql.contains("(d.video IS NOT NULL OR (d.text ~* $5 AND d.text ~* $6))"), "an uploaded video, or a link first, then a video link: {sql}");
        assert!(sql.contains("d.sent_at < $7"));
        assert!(sql.ends_with("ORDER BY d.id DESC LIMIT $8"));
        assert_eq!(binds.len(), 5);
        assert!(matches!(&binds[0], Bind::Text(w) if w == "hello"));
        assert!(matches!(&binds[1], Bind::Id(i) if *i == id));
        assert!(matches!(&binds[2], Bind::Text(re) if re == history::LINK));
        assert!(matches!(&binds[3], Bind::Text(re) if re == history::VIDEO_LINK));
        assert!(matches!(&binds[4], Bind::At(at) if *at == utc("2026-10-30")));

        let s = history::parse_search("has:image").unwrap();
        let (sql, binds) = search_sql(&s, None);
        assert!(sql.contains("AND d.image IS NOT NULL ORDER BY d.id DESC LIMIT $3"));
        assert!(binds.is_empty());
        let s = history::parse_search("from:alice").unwrap();
        let (sql, _) = search_sql(&s, Some(id));
        assert!(sql.contains("AND d.sealed IS NULL AND d.notice IS NULL AND d.from_id = $3"), "a filters-only search never finds a sealed line or a notice: {sql}");
        let s = history::parse_search("hi there after:2026-10-01").unwrap();
        let (sql, binds) = search_sql(&s, None);
        assert!(sql.contains("d.sent_at >= $4") && sql.ends_with("LIMIT $5"));
        assert_eq!(binds.len(), 2);
    }

    #[test]
    fn a_plain_send_from_a_locked_device_is_text_only() {
        assert!(sends_unsealed(Some("plain"), false));
        assert!(!sends_unsealed(Some("plain"), true), "media never goes plain into a shielded chat");
        assert!(!sends_unsealed(None, false));
        assert!(!sends_unsealed(Some("text"), false));
        let plain: TextBody = serde_json::from_value(json!({ "kind": "plain", "text": "hi" })).unwrap();
        assert!(matches!(asked_mascot(&plain), Ok(None)));
        let odd: TextBody = serde_json::from_value(json!({ "kind": "plain", "mascot": "wave" })).unwrap();
        assert_eq!(asked_mascot(&odd).err(), Some(NO_SUCH_KIND));
    }

    #[test]
    fn deleting_old_plaintext_is_a_404_until_dms_are_on_and_the_name_is_allowed() {
        let me = Account { id: Uuid::nil(), name: "billy".into() };
        let off = shield::Config::from_vars(|_| None);
        assert_eq!(shield::gate_with(&off, Some(me.clone()), off.dms).unwrap_err().status(), StatusCode::NOT_FOUND);
        let others = shield::Config::from_vars(|k| match k {
            "SHIELD_DMS" => Some("1".to_string()),
            "SHIELD_ALLOW_NAMES" => Some("alice".to_string()),
            _ => None,
        });
        assert_eq!(shield::gate_with(&others, Some(me.clone()), others.dms).unwrap_err().status(), StatusCode::NOT_FOUND);
        let on = shield::Config::from_vars(|k| (k == "SHIELD_DMS").then(|| "1".to_string()));
        assert_eq!(shield::gate_with(&on, Some(me), on.dms).unwrap().name, "billy");
        assert_eq!(crate::ratelimit::api_rule(&axum::http::Method::POST, "/api/dm/{name}/delete-plaintext"), crate::ratelimit::WRITE);
    }

    #[tokio::test]
    #[ignore]
    async fn deleting_old_plaintext_takes_only_my_plaintext_lines_and_tells_both_sides() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let mut r = crate::connect_redis(&url).await;
        let p = format!("dp{}-", std::process::id());
        let me = Account { id: row(&pool, &format!("{p}m"), Some("h")).await, name: format!("{p}m") };
        let friend = Account { id: row(&pool, &format!("{p}f"), Some("h")).await, name: format!("{p}f") };
        let third = Account { id: row(&pool, &format!("{p}t"), Some("h")).await, name: format!("{p}t") };
        let mut mine = Vec::new();
        for i in 0..(PURGE_BATCH + 3) {
            mine.push(insert(&pool, me.id, friend.id, &format!("old {i}"), None, None, (None, None), &[]).await.unwrap().0);
        }
        let (theirs, _) = insert(&pool, friend.id, me.id, "mine to keep", None, None, (None, None), &[]).await.unwrap();
        let (elsewhere, _) = insert(&pool, me.id, third.id, "another thread", None, None, (None, None), &[]).await.unwrap();
        let env = json!({ "v": 1 });
        let (sealed, _) = insert_sealed(&pool, me.id, friend.id, &env, &[1u8; 16], None).await.unwrap();
        let (notice, _) = insert_sealed(&pool, me.id, friend.id, &env, &[2u8; 16], Some("shield_on")).await.unwrap();
        let call: i64 = sqlx::query_scalar("INSERT INTO dms (from_id, to_id, text, call) VALUES ($1, $2, '', '{}'::jsonb) RETURNING id")
            .bind(me.id)
            .bind(friend.id)
            .fetch_one(&pool)
            .await
            .unwrap();

        let since: String = {
            let reply: redis::streams::StreamRangeReply = redis::AsyncCommands::xrevrange_count(&mut r, crate::presence::EVENTS_KEY, "+", "-", 1).await.unwrap();
            reply.ids.first().map(|e| e.id.clone()).unwrap_or_else(|| "0".into())
        };
        let (first, unsaid) = unsay_plaintext(&pool, &mut r, &me, &friend).await.unwrap();
        assert_eq!(first, mine[..PURGE_BATCH as usize].to_vec());
        assert_eq!(unsaid, Unsaid::default());
        let (second, _) = unsay_plaintext(&pool, &mut r, &me, &friend).await.unwrap();
        assert_eq!(second, mine[PURGE_BATCH as usize..].to_vec());
        let (none, _) = unsay_plaintext(&pool, &mut r, &me, &friend).await.unwrap();
        assert!(none.is_empty());

        let left: Vec<i64> = sqlx::query_scalar("SELECT id FROM dms WHERE (from_id = $1 OR to_id = $1) ORDER BY id").bind(me.id).fetch_all(&pool).await.unwrap();
        assert_eq!(left, vec![theirs, elsewhere, sealed, notice, call], "their lines, other threads, sealed lines, notices and calls stay");

        let after: redis::streams::StreamRangeReply = redis::AsyncCommands::xrange(&mut r, crate::presence::EVENTS_KEY, format!("({since}"), "+").await.unwrap();
        let told: Vec<&redis::streams::StreamId> = after.ids.iter().filter(|e| e.get::<String>("type").as_deref() == Some("dm_delete_many") && e.get::<String>("from").as_deref() == Some(me.name.as_str())).collect();
        assert_eq!(told.len(), 2, "one frame per batch");
        assert_eq!(told[0].get::<String>("name").as_deref(), Some(friend.name.as_str()));
        let ids: Vec<i64> = told.iter().flat_map(|e| e.get::<String>("ids").unwrap().split(',').map(|id| id.parse().unwrap()).collect::<Vec<i64>>()).collect();
        assert_eq!(ids, mine);

        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![me.id, friend.id, third.id]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn a_dms_mentions_are_kept_and_read_back_in_the_thread() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let p = format!("mq{}-", std::process::id());
        let me = row(&pool, &format!("{p}c"), Some("h")).await;
        let friend = row(&pool, &format!("{p}f"), Some("h")).await;
        let text = format!("look @{p}F and @{p}nobody");
        let mentions = crate::mentions::resolve(&pool, &text).await;
        assert_eq!(mentions, vec![format!("{p}f")]);
        let (named, _) = insert(&pool, me, friend, &text, None, None, (None, None), &mentions).await.unwrap();
        let (plain, _) = insert(&pool, me, friend, "no one", None, None, (None, None), &[]).await.unwrap();
        let kept: Vec<String> = sqlx::query_scalar("SELECT mentions FROM dms WHERE id = $1").bind(named).fetch_one(&pool).await.unwrap();
        assert_eq!(kept, mentions);
        let sql = format!("{LINE_SELECT} WHERE d.id = ANY($1) ORDER BY d.id");
        let rows: Vec<LineRow> = sqlx::query_as(&sql).bind(vec![named, plain]).fetch_all(&pool).await.unwrap();
        let lines: Vec<Value> = rows.iter().map(line_json).collect();
        assert_eq!(lines[0]["text"], text.as_str(), "the text is kept as said");
        assert_eq!(lines[0]["mentions"], json!([format!("{p}f")]));
        assert!(lines[1].get("mentions").is_none());
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![me, friend]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn only_the_author_deletes_a_dm_and_both_sides_are_told() {
        use crate::auth::tests::{row, test_db};
        use redis::AsyncCommands;

        let pool = test_db().await;
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let mut r = crate::connect_redis(&url).await;
        let p = format!("dd{}-", std::process::id());
        let author = Account { id: row(&pool, &format!("{p}a"), Some("h")).await, name: format!("{p}a") };
        let friend = Account { id: row(&pool, &format!("{p}f"), Some("h")).await, name: format!("{p}f") };
        let stranger = Account { id: row(&pool, &format!("{p}s"), Some("h")).await, name: format!("{p}s") };
        let (said, _) = insert(&pool, author.id, friend.id, "take this back", None, None, (None, None), &[]).await.unwrap();
        let (answer, _) = insert(&pool, friend.id, author.id, "ok", None, Some(said), (None, None), &[]).await.unwrap();
        sqlx::query("INSERT INTO dm_reactions (dm_id, emoji, user_id) VALUES ($1, 'fire', $2)").bind(said).bind(friend.id).execute(&pool).await.unwrap();

        let theirs = unsay(&pool, &mut r, &friend, &author, said).await.unwrap_err();
        assert_eq!(theirs.status(), StatusCode::FORBIDDEN, "the one it was sent to may not delete it");
        let outside = unsay(&pool, &mut r, &stranger, &author, said).await.unwrap_err();
        assert_eq!(outside.status(), StatusCode::NOT_FOUND, "nobody outside the pair learns it is there");
        let still: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM dms WHERE id = $1)").bind(said).fetch_one(&pool).await.unwrap();
        assert!(still);

        let before: Vec<redis::streams::StreamId> = {
            let reply: redis::streams::StreamRangeReply = r.xrevrange_count(crate::presence::EVENTS_KEY, "+", "-", 1).await.unwrap();
            reply.ids
        };
        let since = before.first().map(|e| e.id.clone()).unwrap_or_else(|| "0".into());
        assert_eq!(unsay(&pool, &mut r, &author, &friend, said).await.unwrap(), Unsaid::default());
        let gone: bool = sqlx::query_scalar("SELECT NOT EXISTS (SELECT 1 FROM dms WHERE id = $1)").bind(said).fetch_one(&pool).await.unwrap();
        assert!(gone);
        let reacts: i64 = sqlx::query_scalar("SELECT count(*) FROM dm_reactions WHERE dm_id = $1").bind(said).fetch_one(&pool).await.unwrap();
        assert_eq!(reacts, 0);

        let after: redis::streams::StreamRangeReply = r.xrange(crate::presence::EVENTS_KEY, format!("({since}"), "+").await.unwrap();
        let told = after.ids.iter().find(|e| e.get::<String>("type").as_deref() == Some("dm_delete") && e.get::<i64>("id") == Some(said)).expect("a dm_delete went out");
        assert_eq!(told.get::<String>("name").as_deref(), Some(friend.name.as_str()));
        assert_eq!(told.get::<String>("from").as_deref(), Some(author.name.as_str()));

        let sql = format!("{LINE_SELECT} WHERE d.id = $1");
        let row: LineRow = sqlx::query_as(&sql).bind(answer).fetch_one(&pool).await.unwrap();
        assert_eq!(line_json(&row)["reply"], json!({ "id": said, "gone": true }), "a reply to it says it is gone");
        let again = unsay(&pool, &mut r, &author, &friend, said).await.unwrap_err();
        assert_eq!(again.status(), StatusCode::NOT_FOUND);

        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![author.id, friend.id, stranger.id]).execute(&pool).await.unwrap();
    }

    async fn blob(pool: &PgPool, by: Uuid, lo: Uuid, hi: Uuid) -> Uuid {
        let id = Uuid::from_u128(rand::random());
        sqlx::query("INSERT INTO shield_blobs (id, kind, bytes, created_by, token_id, place_kind, place_dm_a, place_dm_b) VALUES ($1, 'image', 32, $2, 't', 'dm', $3, $4)")
            .bind(id)
            .bind(by)
            .bind(lo)
            .bind(hi)
            .execute(pool)
            .await
            .unwrap();
        id
    }

    #[tokio::test]
    #[ignore]
    async fn a_sealed_line_takes_its_blobs_once_and_they_go_with_it() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let mut r = crate::connect_redis(&url).await;
        let p = format!("sb{}-", std::process::id());
        let author = Account { id: row(&pool, &format!("{p}a"), Some("h")).await, name: format!("{p}a") };
        let friend = Account { id: row(&pool, &format!("{p}f"), Some("h")).await, name: format!("{p}f") };
        let (lo, hi) = (author.id.min(friend.id), author.id.max(friend.id));
        let mine = blob(&pool, author.id, lo, hi).await;
        let theirs = blob(&pool, friend.id, lo, hi).await;
        let (said, _) = insert(&pool, author.id, friend.id, "", None, None, (None, None), &[]).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        assert!(crate::shield_media::attach_dm(&mut tx, &[mine, theirs], author.id, friend.id, said).await.is_err(), "only my own blobs");
        drop(tx);
        let mut tx = pool.begin().await.unwrap();
        crate::shield_media::attach_dm(&mut tx, &[mine], author.id, friend.id, said).await.unwrap();
        tx.commit().await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        assert!(crate::shield_media::attach_dm(&mut tx, &[mine], author.id, friend.id, said).await.is_err(), "a posted blob is not posted again");
        drop(tx);

        let unsaid = unsay(&pool, &mut r, &author, &friend, said).await.unwrap();
        assert_eq!(unsaid.blobs, vec![mine]);
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM shield_blobs WHERE id = $1").bind(mine).fetch_one(&pool).await.unwrap();
        assert_eq!(left, 0);
        let queued: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM shield_blobs_gone WHERE id = $1)").bind(mine).fetch_one(&pool).await.unwrap();
        assert!(queued, "the object is queued for the sweeper");

        sqlx::query("UPDATE shield_blobs SET created_at = now() - interval '25 hours' WHERE id = $1").bind(theirs).execute(&pool).await.unwrap();
        assert!(crate::shield_media::drop_unposted(&pool, 24 * 3600).await.unwrap() >= 1);
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM shield_blobs WHERE id = $1").bind(theirs).fetch_one(&pool).await.unwrap();
        assert_eq!(left, 0, "an unposted blob older than a day is swept");

        let fresh = blob(&pool, author.id, lo, hi).await;
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![author.id, friend.id]).execute(&pool).await.unwrap();
        let queued: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM shield_blobs_gone WHERE id = $1)").bind(fresh).fetch_one(&pool).await.unwrap();
        assert!(queued, "an account delete cascades and queues the object");
        sqlx::query("DELETE FROM shield_blobs_gone WHERE id = ANY($1)").bind(vec![mine, theirs, fresh]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn the_sweeper_keeps_posted_blobs_and_two_instances_never_claim_the_same_object() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let p = format!("sw{}-", std::process::id());
        let author = row(&pool, &format!("{p}a"), Some("h")).await;
        let friend = row(&pool, &format!("{p}f"), Some("h")).await;
        let (lo, hi) = (author.min(friend), author.max(friend));
        let posted = blob(&pool, author, lo, hi).await;
        let stale = blob(&pool, author, lo, hi).await;
        let (said, _) = insert(&pool, author, friend, "", None, None, (None, None), &[]).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        crate::shield_media::attach_dm(&mut tx, &[posted], author, friend, said).await.unwrap();
        tx.commit().await.unwrap();
        sqlx::query("UPDATE shield_blobs SET created_at = now() - interval '25 hours' WHERE id = ANY($1)").bind(vec![posted, stale]).execute(&pool).await.unwrap();
        crate::shield_media::drop_unposted(&pool, 24 * 3600).await.unwrap();
        let left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM shield_blobs WHERE id = ANY($1)").bind(vec![posted, stale]).fetch_all(&pool).await.unwrap();
        assert_eq!(left, vec![posted], "an old posted blob stays, an old unposted one goes");

        sqlx::query("INSERT INTO shield_blobs_gone (id) VALUES ($1) ON CONFLICT DO NOTHING").bind(posted).execute(&pool).await.unwrap();
        let mut one = pool.begin().await.unwrap();
        let mut two = pool.begin().await.unwrap();
        let first = crate::shield_media::claim_gone(&mut one, 10_000).await.unwrap();
        let second = crate::shield_media::claim_gone(&mut two, 10_000).await.unwrap();
        assert!(first.contains(&stale), "the swept blob's object is queued");
        assert!(!first.contains(&posted) && !second.contains(&posted), "a live blob's object is never claimed");
        assert!(first.iter().all(|id| !second.contains(id)), "a claimed object is skipped by the other instance");
        drop(two);
        drop(one);

        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![author, friend]).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM shield_blobs_gone WHERE id = ANY($1)").bind(vec![posted, stale]).execute(&pool).await.unwrap();
    }

    fn body(v: Value) -> TextBody {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn only_a_known_mascot_sent_alone_is_a_mascot_line() {
        assert_eq!(asked_mascot(&body(json!({ "text": "hi" }))), Ok(None));
        assert_eq!(asked_mascot(&body(json!({ "kind": "text", "text": "hi" }))), Ok(None));
        assert_eq!(asked_mascot(&body(json!({ "kind": "mascot", "mascot": "wave" }))), Ok(Some(Mascot::Wave)));
        for mascot in ["bye", "hearts", "Wave", "wave ", "HEART", ""] {
            assert_eq!(asked_mascot(&body(json!({ "kind": "mascot", "mascot": mascot }))), Err(NO_SUCH_MASCOT), "{mascot:?} is not a mascot yet");
        }
        assert_eq!(asked_mascot(&body(json!({ "kind": "mascot" }))), Err(NO_SUCH_MASCOT));
        assert_eq!(asked_mascot(&body(json!({ "kind": "sticker", "mascot": "wave" }))), Err(NO_SUCH_KIND));
        assert_eq!(asked_mascot(&body(json!({ "text": "hi", "mascot": "wave" }))), Err(NO_SUCH_KIND));
        for extra in [json!({ "text": "hi" }), json!({ "images": ["x"] }), json!({ "image": "x" }), json!({ "video": "v" }), json!({ "audio": "a" }), json!({ "reply": 1 })] {
            let mut asked = json!({ "kind": "mascot", "mascot": "wave" });
            for (k, v) in extra.as_object().unwrap() {
                asked[k] = v.clone();
            }
            assert_eq!(asked_mascot(&body(asked)), Err(MASCOT_ALONE), "{extra}");
        }
        assert_eq!(Mascot::Wave.words(), "waved");
        for mood in ["heart", "angry", "cry", "laugh", "shock", "sleepy", "starry", "ok", "peace"] {
            let m = asked_mascot(&body(json!({ "kind": "mascot", "mascot": mood }))).unwrap().unwrap();
            assert_eq!(m.name(), mood);
            assert_eq!(m.words(), "sent a mood");
            assert!(!m.first_only(), "{mood} goes anytime");
        }
        assert!(Mascot::Wave.first_only());
    }

    #[tokio::test]
    #[ignore]
    async fn a_wave_only_starts_an_empty_chat() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let p = format!("mw{}-", std::process::id());
        let a = row(&pool, &format!("{p}a"), Some("h")).await;
        let b = row(&pool, &format!("{p}b"), Some("h")).await;
        let c = row(&pool, &format!("{p}c"), Some("h")).await;
        let (waved, _) = insert_mascot(&pool, a, b, Mascot::Wave).await.unwrap().expect("a wave starts an empty chat");
        assert!(insert_mascot(&pool, b, a, Mascot::Wave).await.unwrap().is_none(), "no wave back once the chat has a line");
        assert!(insert_mascot(&pool, a, b, Mascot::Wave).await.unwrap().is_none(), "no second wave");
        insert(&pool, a, c, "hi", None, None, (None, None), &[]).await.unwrap();
        assert!(insert_mascot(&pool, c, a, Mascot::Wave).await.unwrap().is_none(), "no wave after words");
        let (hearted, _) = insert_mascot(&pool, c, a, Mascot::Heart).await.unwrap().expect("a mood goes after words");
        insert_mascot(&pool, b, a, Mascot::Peace).await.unwrap().expect("and after a wave");
        let said: LineRow = sqlx::query_as(&format!("{LINE_SELECT} WHERE d.id = $1")).bind(hearted).fetch_one(&pool).await.unwrap();
        let line = line_json(&said);
        assert_eq!((line["kind"].as_str(), line["mascot"].as_str(), line["text"].as_str()), (Some("mascot"), Some("heart"), Some("sent a mood")));
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM dms WHERE mascot IS NOT NULL AND (from_id = ANY($1) OR to_id = ANY($1))").bind(vec![a, b, c]).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 3);
        let sql = format!("{LINE_SELECT} WHERE d.id = $1");
        let said: LineRow = sqlx::query_as(&sql).bind(waved).fetch_one(&pool).await.unwrap();
        let line = line_json(&said);
        assert_eq!(line["kind"], "mascot");
        assert_eq!(line["mascot"], "wave");
        assert_eq!(line["text"], "waved", "an older client shows the words");
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![a, b, c]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn one_mood_at_a_time_for_each_sender() {
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let r = crate::connect_redis(&url).await;
        let me = format!("mood{}-a", std::process::id());
        let you = format!("mood{}-b", std::process::id());
        mood_turn(&r, &me).await.expect("the first mood goes");
        let again = mood_turn(&r, &me).await.unwrap_err();
        assert_eq!(again.status(), StatusCode::TOO_MANY_REQUESTS, "a second mood inside the window waits");
        mood_turn(&r, &you).await.expect("another sender is not held up");
        tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
        mood_turn(&r, &me).await.expect("a mood goes again after the window");
    }

}
