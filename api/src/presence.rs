use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::rejection::JsonRejection;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::put;
use axum::{Json, Router};
use crate::timings::Redis;
use redis::streams::StreamMaxlen;
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;

use crate::auth::Me;
use crate::test_streamers::DummySecret;
use crate::{is_live, may_write, ApiError, ApiResult, AppState, Name};

pub(crate) const EVENTS_KEY: &str = "events";
pub(crate) const EVENTS_KEEP: usize = 1000;
pub(crate) const SEEN_WINDOW_MS: i64 = 90_000;
pub(crate) const SEEN_TTL_SECS: i64 = 90;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Presence {
    Offline,
    Online,
    Dnd,
    Streaming,
}

impl Presence {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Presence::Offline => "offline",
            Presence::Online => "online",
            Presence::Dnd => "dnd",
            Presence::Streaming => "streaming",
        }
    }

    pub(crate) fn shown(self) -> &'static str {
        match self {
            Presence::Dnd => "do not disturb",
            other => other.as_str(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    #[default]
    Online,
    Dnd,
    Invisible,
}

impl Status {
    pub(crate) fn parse(raw: &str) -> Option<Status> {
        match raw {
            "online" => Some(Status::Online),
            "dnd" => Some(Status::Dnd),
            "invisible" => Some(Status::Invisible),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Status::Online => "online",
            Status::Dnd => "dnd",
            Status::Invisible => "invisible",
        }
    }
}

pub(crate) fn seen_key(name: &str) -> String {
    format!("seen:{name}")
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub(crate) fn derive(live: bool, here: bool, status: Status) -> Presence {
    if live {
        return Presence::Streaming;
    }
    if !here {
        return Presence::Offline;
    }
    match status {
        Status::Online => Presence::Online,
        Status::Dnd => Presence::Dnd,
        Status::Invisible => Presence::Offline,
    }
}

pub(crate) async fn here<C: AsyncCommands>(r: &mut C, name: &str) -> Result<bool, redis::RedisError> {
    let fresh: i64 = r.zcount(seen_key(name), now_ms() - SEEN_WINDOW_MS, "+inf").await?;
    Ok(fresh > 0)
}

pub(crate) async fn status_of(db: &PgPool, name: &str) -> Result<Status, sqlx::Error> {
    let raw: Option<String> = sqlx::query_scalar("SELECT status FROM streamers WHERE name = $1")
        .bind(name)
        .fetch_optional(db)
        .await?;
    Ok(raw.as_deref().and_then(Status::parse).unwrap_or_default())
}

pub(crate) async fn presence_with(r: &mut Redis, db: &PgPool, name: &str, live: bool) -> Result<Presence, ApiError> {
    if live {
        return Ok(Presence::Streaming);
    }
    if !here(r, name).await? {
        return Ok(Presence::Offline);
    }
    Ok(derive(false, true, status_of(db, name).await?))
}

pub(crate) async fn presence(s: &AppState, name: &str) -> Result<Presence, ApiError> {
    let live = is_live(s, name).await?;
    presence_with(&mut s.redis.clone(), &s.db, name, live).await
}

pub(crate) async fn publish<C: AsyncCommands>(r: &mut C, fields: &[(&str, String)]) {
    let added: Result<String, redis::RedisError> = r.xadd_maxlen(EVENTS_KEY, StreamMaxlen::Approx(EVENTS_KEEP), "*", fields).await;
    if let Err(e) = added {
        log::warn!("events: xadd: {e}");
    }
}

pub(crate) async fn publish_live<C: AsyncCommands>(r: &mut C, name: &str, since_ms: i64, session: i64, card: &serde_json::Value) {
    publish(
        r,
        &[("type", "live".into()), ("name", name.into()), ("since", since_ms.to_string()), ("session", session.to_string()), ("card", card.to_string())],
    )
    .await;
}

pub(crate) async fn publish_viewers<C: AsyncCommands>(r: &mut C, name: &str, session: i64, viewers: usize) {
    publish(r, &[("type", "viewers".into()), ("name", name.into()), ("session", session.to_string()), ("viewers", viewers.to_string())]).await;
}

pub(crate) async fn publish_ended<C: AsyncCommands>(r: &mut C, name: &str, session: Option<i64>, by: &str) {
    let mut fields = vec![("type", "ended".to_owned()), ("name", name.to_owned()), ("by", by.to_owned())];
    if let Some(session) = session {
        fields.push(("session", session.to_string()));
    }
    publish(r, &fields).await;
}

pub(crate) async fn publish_status<C: AsyncCommands>(r: &mut C, name: &str, status: Status) {
    publish(r, &[("type", "status".into()), ("name", name.into()), ("status", status.as_str().into())]).await;
}

pub(crate) async fn publish_renamed<C: AsyncCommands>(r: &mut C, old: &str, new: &str) {
    publish(r, &[("type", "renamed".into()), ("name", old.into()), ("to", new.into())]).await;
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_dm<C: AsyncCommands>(
    r: &mut C,
    from: &str,
    to: &str,
    id: i64,
    text: &str,
    images: &[String],
    (video, audio): (Option<&crate::chat::Video>, Option<&crate::chat::Audio>),
    at_ms: i64,
    from_id: &str,
    reply: Option<&serde_json::Value>,
    mentions: &[String],
    call: Option<&serde_json::Value>,
    mascot: Option<&str>,
) {
    let mut fields = vec![
        ("type", "dm".to_owned()),
        ("name", to.to_owned()),
        ("from", from.to_owned()),
        ("from_id", from_id.to_owned()),
        ("id", id.to_string()),
        ("text", text.to_owned()),
        ("at", at_ms.to_string()),
    ];
    if !images.is_empty() {
        fields.push(("images", images.join(",")));
    }
    if let Some(video) = video {
        fields.push(("video", video.stored()));
    }
    if let Some(audio) = audio {
        fields.push(("audio", audio.stored()));
    }
    if let Some(reply) = reply {
        fields.push(("reply", reply.to_string()));
    }
    if !mentions.is_empty() {
        fields.push(("mentions", mentions.join(",")));
    }
    if let Some(call) = call {
        fields.push(("call", call.to_string()));
    }
    if let Some(mascot) = mascot {
        fields.push(("mascot", mascot.to_owned()));
    }
    publish(r, &fields).await;
}

pub(crate) fn dm_sealed_fields(from: &str, to: &str, id: i64, at_ms: i64, from_id: &str, sealed: Option<&serde_json::Value>, notice: Option<&str>) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("type", "dm".to_owned()),
        ("name", to.to_owned()),
        ("from", from.to_owned()),
        ("from_id", from_id.to_owned()),
        ("id", id.to_string()),
        ("text", String::new()),
        ("at", at_ms.to_string()),
    ];
    if let Some(sealed) = sealed {
        fields.push(("sealed", sealed.to_string()));
    }
    if let Some(notice) = notice {
        fields.push(("notice", notice.to_owned()));
    }
    fields
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_dm_sealed<C: AsyncCommands>(r: &mut C, from: &str, to: &str, id: i64, at_ms: i64, from_id: &str, sealed: Option<&serde_json::Value>, notice: Option<&str>) {
    publish(r, &dm_sealed_fields(from, to, id, at_ms, from_id, sealed, notice)).await;
}

pub(crate) async fn publish_shield_keys<C: AsyncCommands>(r: &mut C, name: &str, user_id: &str, kid: Option<&str>, to: &[String]) {
    publish(
        r,
        &[
            ("type", "shield_keys".into()),
            ("name", name.into()),
            ("user_id", user_id.into()),
            ("kid", kid.unwrap_or_default().into()),
            ("to", to.join(",")),
        ],
    )
    .await;
}

pub(crate) async fn publish_dm_shield_req<C: AsyncCommands>(r: &mut C, from: &str, to: &str, by: Option<&str>, at: Option<i64>, state: &str) {
    publish(
        r,
        &[
            ("type", "dm_shield_req".into()),
            ("name", to.into()),
            ("from", from.into()),
            ("by", by.unwrap_or_default().into()),
            ("at", at.map(|a| a.to_string()).unwrap_or_default()),
            ("state", state.into()),
        ],
    )
    .await;
}

pub(crate) async fn publish_shield_unlock<C: AsyncCommands>(r: &mut C, name: &str, what: &str) {
    publish(r, &[("type", "shield_unlock".into()), ("name", name.into()), ("what", what.into())]).await;
}

pub(crate) struct LinkFact<'a> {
    pub(crate) link_id: &'a str,
    pub(crate) state: &'a str,
    pub(crate) epk: Option<&'a str>,
    pub(crate) peer: Option<&'a serde_json::Value>,
    pub(crate) via: Option<u8>,
    pub(crate) reason: Option<&'a str>,
}

pub(crate) async fn publish_shield_link<C: AsyncCommands>(r: &mut C, name: &str, fact: &LinkFact<'_>) {
    publish(
        r,
        &[
            ("type", "shield_link".into()),
            ("name", name.into()),
            ("link_id", fact.link_id.into()),
            ("state", fact.state.into()),
            ("epk", fact.epk.unwrap_or_default().into()),
            ("peer", fact.peer.map(|p| p.to_string()).unwrap_or_default()),
            ("via", fact.via.map(|v| v.to_string()).unwrap_or_default()),
            ("reason", fact.reason.unwrap_or_default().into()),
        ],
    )
    .await;
}

pub(crate) async fn publish_call<C: AsyncCommands>(r: &mut C, caller: &str, callee: &str, what: &str, data: &serde_json::Value) {
    publish(r, &[("type", "call".into()), ("name", callee.into()), ("caller", caller.into()), ("what", what.into()), ("data", data.to_string())]).await;
}

pub(crate) async fn publish_dm_react<C: AsyncCommands>(r: &mut C, from: &str, to: &str, id: i64, emoji: &str, on: bool) {
    publish(
        r,
        &[
            ("type", "dm_react".into()),
            ("name", to.into()),
            ("from", from.into()),
            ("id", id.to_string()),
            ("emoji", emoji.into()),
            ("on", if on { "1" } else { "0" }.into()),
        ],
    )
    .await;
}

pub(crate) fn dm_delete_fields(from: &str, to: &str, id: i64) -> Vec<(&'static str, String)> {
    vec![("type", "dm_delete".into()), ("name", to.into()), ("from", from.into()), ("id", id.to_string())]
}

pub(crate) async fn publish_dm_delete<C: AsyncCommands>(r: &mut C, from: &str, to: &str, id: i64) {
    publish(r, &dm_delete_fields(from, to, id)).await;
}

pub(crate) fn dm_delete_many_fields(from: &str, to: &str, ids: &[i64]) -> Vec<(&'static str, String)> {
    let ids = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    vec![("type", "dm_delete_many".into()), ("name", to.into()), ("from", from.into()), ("ids", ids)]
}

pub(crate) async fn publish_dm_delete_many<C: AsyncCommands>(r: &mut C, from: &str, to: &str, ids: &[i64]) {
    publish(r, &dm_delete_many_fields(from, to, ids)).await;
}

pub(crate) async fn publish_dm_read<C: AsyncCommands>(r: &mut C, reader: &str, peer: &str, peer_id: &str, id: i64) {
    publish(r, &[("type", "dm_read".into()), ("name", reader.into()), ("peer", peer.into()), ("peer_id", peer_id.into()), ("id", id.to_string())]).await;
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_notify<C: AsyncCommands>(
    r: &mut C,
    kind: &str,
    actor: &str,
    actor_id: &str,
    verified: bool,
    avatar: Option<i64>,
    to: &serde_json::Value,
    at_ms: i64,
    text: &str,
    session: Option<i64>,
    room: Option<&str>,
    sealed: bool,
) {
    let mut fields = vec![
        ("type", "notify".to_owned()),
        ("name", actor.to_owned()),
        ("actor", actor_id.to_owned()),
        ("kind", kind.to_owned()),
        ("to", to.to_string()),
        ("at", at_ms.to_string()),
        ("text", text.to_owned()),
        ("verified", if verified { "1".to_owned() } else { "0".to_owned() }),
    ];
    if let Some(avatar) = avatar {
        fields.push(("avatar", avatar.to_string()));
    }
    if let Some(session) = session {
        fields.push(("session", session.to_string()));
    }
    if let Some(room) = room {
        fields.push(("room", room.to_owned()));
    }
    if sealed {
        fields.push(("sealed", "1".to_owned()));
    }
    publish(r, &fields).await;
}

pub(crate) async fn publish_notify_read<C: AsyncCommands>(r: &mut C, reader: &str, id: i64) {
    publish(r, &[("type", "notify_read".into()), ("name", reader.into()), ("id", id.to_string())]).await;
}

pub(crate) async fn publish_notify_removed<C: AsyncCommands>(r: &mut C, owner: &str, id: i64) {
    publish(r, &[("type", "notify_removed".into()), ("name", owner.into()), ("id", id.to_string())]).await;
}

pub(crate) async fn publish_chat_read<C: AsyncCommands>(r: &mut C, reader: &str, room: &str) {
    publish(r, &[("type", "chat_read".into()), ("name", reader.into()), ("room", room.into())]).await;
}

pub(crate) async fn publish_group_tell<C: AsyncCommands>(r: &mut C, group: &str, what: &str, data: &serde_json::Value, to: &[String]) {
    if to.is_empty() {
        return;
    }
    publish(r, &[("type", "group_tell".into()), ("name", group.into()), ("what", what.into()), ("data", data.to_string()), ("to", serde_json::json!(to).to_string())]).await;
}

pub(crate) async fn publish_group<C: AsyncCommands>(r: &mut C, group: &str, what: &str, data: &serde_json::Value) {
    publish(r, &[("type", "group".into()), ("name", group.into()), ("what", what.into()), ("data", data.to_string())]).await;
}

#[derive(Deserialize)]
struct StatusBody {
    status: String,
}

async fn put_presence(
    State(s): State<AppState>,
    Name(name): Name,
    me: Me,
    secret: DummySecret,
    body: Result<Json<StatusBody>, JsonRejection>,
) -> ApiResult {
    let Json(body) = body?;
    let Some(status) = Status::parse(body.status.trim()) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad status. one of online, dnd, invisible"));
    };
    may_write(&s, &name, me.name(), secret.0.as_deref()).await?;
    sqlx::query(
        "INSERT INTO streamers (name, status) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET status = EXCLUDED.status",
    )
    .bind(&name)
    .bind(status.as_str())
    .execute(&s.db)
    .await?;
    let mut r = s.redis.clone();
    publish_status(&mut r, &name, status).await;
    let presence = presence(&s, &name).await?;
    log::info!("{name}: status {}", status.as_str());
    Ok(Json(json!({ "status": status, "presence": presence })))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/streamers/{name}/presence", put(put_presence))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dm_delete_many_names_every_line_in_one_entry() {
        let fields = dm_delete_many_fields("alice", "billy", &[3, 5, 8]);
        assert_eq!(fields, vec![("type", "dm_delete_many".to_owned()), ("name", "billy".to_owned()), ("from", "alice".to_owned()), ("ids", "3,5,8".to_owned())]);
    }

    #[test]
    fn a_dm_delete_goes_to_the_reader_and_names_the_writer_and_the_line() {
        let fields = dm_delete_fields("alice", "billy", 12);
        assert_eq!(fields, vec![("type", "dm_delete".to_owned()), ("name", "billy".to_owned()), ("from", "alice".to_owned()), ("id", "12".to_owned())]);
    }

    #[test]
    fn live_wins_whatever_the_choice() {
        for status in [Status::Online, Status::Dnd, Status::Invisible] {
            assert_eq!(derive(true, false, status), Presence::Streaming);
            assert_eq!(derive(true, true, status), Presence::Streaming);
        }
    }

    #[test]
    fn nobody_here_is_offline() {
        for status in [Status::Online, Status::Dnd, Status::Invisible] {
            assert_eq!(derive(false, false, status), Presence::Offline);
        }
    }

    #[test]
    fn here_the_choice_decides() {
        assert_eq!(derive(false, true, Status::Online), Presence::Online);
        assert_eq!(derive(false, true, Status::Dnd), Presence::Dnd);
        assert_eq!(derive(false, true, Status::Invisible), Presence::Offline);
    }

    #[test]
    fn words() {
        assert_eq!(Presence::Dnd.shown(), "do not disturb");
        assert_eq!(Presence::Dnd.as_str(), "dnd");
        assert_eq!(Status::parse("dnd"), Some(Status::Dnd));
        assert_eq!(Status::parse("busy"), None);
        assert_eq!(serde_json::to_string(&Presence::Streaming).unwrap(), "\"streaming\"");
    }
}
