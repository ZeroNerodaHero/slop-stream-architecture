use std::collections::HashMap;
use std::sync::OnceLock;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::auth::Me;
use crate::group_mod::{allows, CHANNELS};
use crate::groups::{channel_names, may_see, member, sees_sql, tell};
use crate::{ApiError, ApiResult, AppState};

const GRANT_TTL: u64 = 30;
const CUT_TTL: u64 = 60;
const DEFAULT_LIMIT: usize = 16;
const SWEEP_EVERY: i64 = 15_000;
const STALE_AFTER: i64 = 45_000;
const SERVERS_KEY: &str = "voice::servers";
const OLD_SERVERS_KEY: &str = "voice:servers";
const ORDER_TRIES: usize = 3;
const ORDER_BACKOFF: [u64; 2] = [200, 500];
const NO_ANSWER: &str = "voice server did not answer";

const TAKE: &str = r"
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return false end
local ok, t = pcall(cjson.decode, v)
if ok and type(t) == 'table' then
  if ARGV[2] ~= '' and tonumber(t.beat) and tonumber(t.beat) >= tonumber(ARGV[2]) then return false end
  if ARGV[3] ~= '' and tonumber(t.id) then
    local theirs = false
    for id in string.gmatch(ARGV[3], '%d+') do
      if tonumber(id) == tonumber(t.id) then theirs = true end
    end
    if not theirs then return '' end
  end
end
redis.call('HDEL', KEYS[1], ARGV[1])
if ok and type(t) == 'table' and type(t.channel) == 'string' and redis.call('GET', KEYS[2]) == ARGV[4] .. '/' .. t.channel then
  redis.call('DEL', KEYS[2])
end
return v";

const BEAT: &str = r"
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 0 end
local ok, t = pcall(cjson.decode, v)
if not ok or type(t) ~= 'table' then return 0 end
if ARGV[3] and ARGV[3] ~= '' and tonumber(t.id) and tonumber(t.id) ~= tonumber(ARGV[3]) then return 0 end
t.beat = tonumber(ARGV[2])
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(t))
return 1";

const MOVE_SEATS: &str = r"
local moved = {}
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  local ok, t = pcall(cjson.decode, all[i + 1])
  if ok and type(t) == 'table' and t.channel == ARGV[1] then
    t.channel = ARGV[2]
    redis.call('HSET', KEYS[1], all[i], cjson.encode(t))
    moved[#moved + 1] = all[i]
  end
end
return moved";

const SET_IF: &str = r"
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('SET', KEYS[1], ARGV[2]) end
return false";

const FORGET_IF_EMPTY: &str = r"
if redis.call('HLEN', KEYS[1]) ~= 0 then return 0 end
local gone = 0
for i = 2, #KEYS do
  if redis.call('TYPE', KEYS[i]).ok == 'set' then gone = gone + redis.call('SREM', KEYS[i], ARGV[1]) end
end
return gone";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/groups/{group}/voice/{channel}/join", post(join))
        .route("/api/groups/{group}/voice-mute", post(server_mute))
        .route("/api/groups/{group}/voice-disconnect", post(disconnect))
        .route("/api/voice/redeem", post(redeem))
        .route("/api/voice/attached", post(attached))
        .route("/api/voice/left", post(left))
        .route("/api/voice/beat", post(beat))
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct Grant {
    user_id: Uuid,
    name: String,
    server: String,
    channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tab: Option<String>,
    #[serde(default)]
    at: i64,
}

#[derive(Deserialize, Default)]
struct JoinBody {
    #[serde(default)]
    tab: Option<String>,
    #[serde(default)]
    rejoin: bool,
}

fn rejoin_asks(rejoin: bool, tab: Option<&str>) -> bool {
    rejoin && tab.is_some()
}

fn rejoin_replaced(others: Option<u64>) -> bool {
    others.is_some_and(|seats| seats > 0)
}

pub(crate) fn tab_of(tab: Option<String>) -> Result<Option<String>, ApiError> {
    match tab {
        None => Ok(None),
        Some(t) if (1..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') => Ok(Some(t)),
        Some(_) => Err(ApiError::new(StatusCode::BAD_REQUEST, "bad tab")),
    }
}

fn grant_key(grant: &str) -> String {
    format!("voicegrant:{grant}")
}

fn cut_key(user: Uuid) -> String {
    format!("voicecut:{user}")
}

fn cut_of(kept: Option<&str>) -> Option<i64> {
    kept.map(|k| k.parse().unwrap_or(i64::MAX))
}

fn grant_cut(at: i64, cut: Option<i64>) -> bool {
    cut.is_some_and(|cut| at <= cut)
}

async fn write_cut(redis: &mut crate::timings::Redis, user: Uuid, now: i64) -> Result<(), redis::RedisError> {
    redis::cmd("SET").arg(cut_key(user)).arg(now).arg("EX").arg(CUT_TTL).query_async(redis).await
}

async fn read_cut(redis: &mut crate::timings::Redis, user: Uuid) -> Result<Option<i64>, redis::RedisError> {
    let kept: Option<String> = redis::cmd("GET").arg(cut_key(user)).query_async(redis).await?;
    Ok(cut_of(kept.as_deref()))
}

pub(crate) async fn cut_grants(s: &AppState, user: Uuid) {
    if let Err(e) = write_cut(&mut s.redis.clone(), user, now_ms()).await {
        log::warn!("voice cut {user}: {e}");
    }
}

pub(crate) fn voiceof_key(user: Uuid) -> String {
    format!("voiceof:{user}")
}

fn voice_key(server: &str) -> String {
    format!("voice:{server}")
}

pub(crate) fn muted_key(server: &str) -> String {
    format!("voicemuted:{server}")
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct Seated {
    name: String,
    channel: String,
    seat: usize,
    since: i64,
    beat: i64,
    session: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Take<'a> {
    Any,
    Stale(i64),
    Seats(&'a [u64]),
}

impl Take<'_> {
    fn args(self) -> (String, String) {
        match self {
            Take::Any => (String::new(), String::new()),
            Take::Stale(before) => (before.to_string(), String::new()),
            Take::Seats(ids) => (String::new(), ids.iter().map(u64::to_string).collect::<Vec<_>>().join(",")),
        }
    }

    fn kept(self, taken: Option<&str>) -> bool {
        taken == Some("") || (taken.is_none() && matches!(self, Take::Stale(_)))
    }
}

fn seats_of(id: Option<u64>, took: &[u64]) -> Option<Vec<u64>> {
    id.map(|id| std::iter::once(id).chain(took.iter().copied()).collect())
}

fn elsewhere<'a>(now: Option<&'a str>, here: &str) -> Option<&'a str> {
    now.filter(|now| *now != here)
}

fn unwelcome(status: StatusCode) -> bool {
    matches!(status, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn beat_of(field: &str) -> Option<i64> {
    serde_json::from_str::<Value>(field).ok()?["beat"].as_i64()
}

fn stale(beat: Option<i64>, now: i64) -> bool {
    beat.is_none_or(|b| now - b > STALE_AFTER)
}

fn secret() -> Option<&'static str> {
    static SECRET: OnceLock<Option<String>> = OnceLock::new();
    SECRET
        .get_or_init(|| std::env::var("VOICE_SECRET").ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()))
        .as_deref()
}

fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a), Sha256::digest(b));
    a.iter().zip(b.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn voice_on(secret: Option<&str>) -> Result<&str, ApiError> {
    secret.ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "voice is off"))
}

pub(crate) fn voice_ready() -> Result<(), ApiError> {
    voice_on(secret()).map(|_| ())
}

fn inside(headers: &HeaderMap, secret: Option<&str>) -> Result<(), ApiError> {
    if headers.contains_key("x-forwarded-for") {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such route"));
    }
    let secret = voice_on(secret)?;
    let given = headers.get("x-voice-secret").and_then(|v| v.to_str().ok()).unwrap_or("");
    if given.is_empty() || !same(given, secret) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "bad secret"));
    }
    Ok(())
}

fn is_admin(s: &AppState, user: Uuid) -> bool {
    s.admins.iter().any(|a| a.id == user)
}

async fn may_talk(s: &AppState, user: Uuid, server: &str, channel: &str) -> Result<i32, ApiError> {
    if !member(&s.db, user, server).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join the server first"));
    }
    if !may_see(&s.db, server, channel, Some(user), is_admin(s, user)).await? {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    }
    let (kind, limit): (String, i32) = sqlx::query_as("SELECT kind, user_limit FROM channels WHERE server = $1 AND name = $2")
        .bind(server)
        .bind(channel)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such channel"))?;
    if kind != "voice" {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "not a voice channel"));
    }
    let timed_out: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM timeouts WHERE group_name = $1 AND user_id = $2 AND until > now())")
        .bind(server)
        .bind(user)
        .fetch_one(&s.db)
        .await?;
    if timed_out {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "timed out"));
    }
    Ok(limit)
}

enum Gate {
    Group(i32),
    Dm,
}

async fn gate(s: &AppState, user: Uuid, server: &str, channel: &str) -> Result<(String, String, Gate), ApiError> {
    if let Some(room) = crate::dm_calls::room_named(server) {
        crate::dm_calls::may_talk(s, user, &room, channel).await?;
        return Ok((room, crate::dm_calls::CHANNEL.to_owned(), Gate::Dm));
    }
    let (server, channel) = channel_names(server, channel)?;
    let limit = may_talk(s, user, &server, &channel).await?;
    Ok((server, channel, Gate::Group(limit)))
}

async fn tell_room(s: &AppState, server: &str, what: &str, data: Value) {
    if crate::dm_calls::is_room(server) {
        crate::dm_calls::tell(s, server, what, data).await;
    } else {
        tell_seers(s, server, what, data).await;
    }
}

fn seat_channel(field: &str) -> Option<String> {
    serde_json::from_str::<Value>(field).ok()?["channel"].as_str().map(str::to_owned)
}

fn only_for(kept: Option<bool>, seers: &[Uuid], admins: &[Uuid], subject: Option<Uuid>) -> Option<Vec<Uuid>> {
    if kept == Some(false) {
        return None;
    }
    let mut only: Vec<Uuid> = seers.iter().chain(admins).chain(subject.iter()).copied().collect();
    only.sort();
    only.dedup();
    Some(only)
}

pub(crate) fn kept_fact(server: &str, what: &str, data: &Value, only: &[Uuid]) -> [(&'static str, String); 5] {
    [("type", "group".into()), ("name", server.into()), ("what", what.into()), ("data", data.to_string()), ("only", json!(only).to_string())]
}

async fn kept_to(db: &sqlx::PgPool, server: &str, channel: &str) -> Result<(Option<bool>, Vec<Uuid>), sqlx::Error> {
    let kept: Option<bool> = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel_roles cr WHERE cr.server = c.server AND cr.channel = c.name)
         FROM channels c WHERE c.server = $1 AND c.name = $2",
    )
    .bind(server)
    .bind(channel)
    .fetch_optional(db)
    .await?;
    if kept != Some(true) {
        return Ok((kept, Vec::new()));
    }
    let sql = format!(
        "SELECT m.user_id FROM memberships m JOIN channels c ON c.server = m.group_name
         WHERE m.group_name = $1 AND c.name = $2 AND {}",
        sees_sql("m.user_id", "false")
    );
    let seers: Vec<Uuid> = sqlx::query_scalar(&sql).bind(server).bind(channel).fetch_all(db).await?;
    Ok((kept, seers))
}

pub(crate) async fn seers_of(s: &AppState, server: &str, channel: &str, subject: Option<Uuid>) -> Result<Option<Vec<Uuid>>, sqlx::Error> {
    let (kept, seers) = kept_to(&s.db, server, channel).await?;
    let admins: Vec<Uuid> = s.admins.iter().map(|a| a.id).collect();
    Ok(only_for(kept, &seers, &admins, subject))
}

async fn seat_of(s: &AppState, server: &str, user: Uuid) -> Option<String> {
    let field: Result<Option<String>, redis::RedisError> = redis::cmd("HGET").arg(voice_key(server)).arg(user.to_string()).query_async(&mut s.redis.clone()).await;
    match field {
        Ok(field) => field.as_deref().and_then(seat_channel),
        Err(e) => {
            log::warn!("voice seat in {server}: {e}");
            None
        }
    }
}

async fn tell_seers(s: &AppState, server: &str, what: &str, data: Value) {
    let subject = data["uid"].as_str().and_then(|u| Uuid::parse_str(u).ok());
    let channel = match (data["channel"].as_str(), subject) {
        (Some(channel), _) => Some(channel.to_owned()),
        (None, Some(user)) => seat_of(s, server, user).await,
        (None, None) => None,
    };
    let Some(channel) = channel else {
        tell(s, server, what, data).await;
        return;
    };
    let only = match seers_of(s, server, &channel, subject).await {
        Ok(only) => only,
        Err(e) => {
            log::warn!("voice {what} in {server}: {e}");
            Some(subject.into_iter().collect())
        }
    };
    match only {
        None => tell(s, server, what, data).await,
        Some(only) => crate::presence::publish(&mut s.redis.clone(), &kept_fact(server, what, &data, &only)).await,
    }
}

async fn dm_full(s: &AppState, server: &str, channel: &str, user: Uuid) -> Result<(), ApiError> {
    let fields: HashMap<String, String> = redis::cmd("HGETALL").arg(voice_key(server)).query_async(&mut s.redis.clone()).await?;
    if others_in(&fields, channel, user) >= crate::dm_calls::SEATS {
        return Err(ApiError::new(StatusCode::CONFLICT, "call full"));
    }
    Ok(())
}

fn room_for(user_limit: i32) -> usize {
    match usize::try_from(user_limit) {
        Ok(n) if n > 0 => n,
        _ => DEFAULT_LIMIT,
    }
}

fn others_in(fields: &HashMap<String, String>, channel: &str, user: Uuid) -> usize {
    let me = user.to_string();
    fields
        .iter()
        .filter(|(uid, _)| **uid != me)
        .filter(|(_, v)| serde_json::from_str::<Value>(v).ok().is_some_and(|v| v["channel"] == channel))
        .count()
}

fn new_grant() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn join(
    State(s): State<AppState>,
    Path((group, channel)): Path<(String, String)>,
    Me(me): Me,
    body: Result<Option<Json<JoinBody>>, JsonRejection>,
) -> ApiResult {
    let who = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not logged in"))?;
    let body = body?.map(|Json(b)| b).unwrap_or_default();
    let tab = tab_of(body.tab)?;
    let (server, channel, gate) = gate(&s, who.id, &group, &channel).await?;
    let mut redis = s.redis.clone();
    free_to_sit(&s, who.id, &format!("{server}/{channel}"), tab.as_deref()).await?;
    if rejoin_asks(body.rejoin, tab.as_deref()) && rejoin_replaced(tell_voice(&s, Order::Count, who.id, &server, tab.as_deref()).await) {
        return Err(ApiError::new(StatusCode::CONFLICT, "replaced"));
    }
    match gate {
        Gate::Dm => dm_full(&s, &server, &channel, who.id).await?,
        Gate::Group(limit) => {
            if !allows(&s, who.id, &server, CHANNELS).await? {
                let fields: HashMap<String, String> = redis::cmd("HGETALL").arg(voice_key(&server)).query_async(&mut redis).await?;
                if others_in(&fields, &channel, who.id) >= room_for(limit) {
                    return Err(ApiError::new(StatusCode::CONFLICT, "channel full"));
                }
            }
        }
    }
    voice_on(secret())?;
    let grant = new_grant();
    let kept = json!(Grant { user_id: who.id, name: who.name, server, channel, tab, at: now_ms() }).to_string();
    let set: Option<String> = redis::cmd("SET")
        .arg(grant_key(&grant))
        .arg(kept)
        .arg("EX")
        .arg(GRANT_TTL)
        .arg("NX")
        .query_async(&mut redis)
        .await?;
    if set.is_none() {
        return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "try again"));
    }
    Ok(Json(json!({ "url": "/voice", "grant": grant, "ttl": GRANT_TTL })))
}

pub(crate) async fn free_to_sit(s: &AppState, user: Uuid, here: &str, tab: Option<&str>) -> Result<(), ApiError> {
    let now: Option<String> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut s.redis.clone()).await?;
    if let Some(now) = elsewhere(now.as_deref(), here) {
        if !stale_voiceof(s, user, now, tab).await {
            return Err(ApiError::new(StatusCode::CONFLICT, "already in voice"));
        }
    }
    Ok(())
}

async fn stale_voiceof(s: &AppState, user: Uuid, now: &str, tab: Option<&str>) -> bool {
    let Some((server, _)) = now.split_once('/') else { return false };
    tell_voice(s, Order::Count, user, server, tab).await == Some(0)
}

#[derive(Deserialize)]
struct RedeemBody {
    grant: String,
}

async fn redeem(State(s): State<AppState>, headers: HeaderMap, body: Result<Json<RedeemBody>, JsonRejection>) -> ApiResult {
    inside(&headers, secret())?;
    let Json(body) = body?;
    let bad_grant = || ApiError::new(StatusCode::FORBIDDEN, "bad grant");
    if body.grant.len() != 64 || !body.grant.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad_grant());
    }
    let mut redis = s.redis.clone();
    let kept: Option<String> = redis::cmd("GETDEL").arg(grant_key(&body.grant)).query_async(&mut redis).await?;
    let grant: Grant = kept.and_then(|k| serde_json::from_str(&k).ok()).ok_or_else(bad_grant)?;
    if grant_cut(grant.at, read_cut(&mut redis, grant.user_id).await?) {
        log::info!("voice redeem: {}'s grant is older than their logout", grant.user_id);
        return Err(bad_grant());
    }
    let (server, channel, gate) = gate(&s, grant.user_id, &grant.server, &grant.channel).await?;
    free_to_sit(&s, grant.user_id, &format!("{server}/{channel}"), grant.tab.as_deref()).await?;
    let muted = match gate {
        Gate::Dm => {
            dm_full(&s, &server, &channel, grant.user_id).await?;
            false
        }
        Gate::Group(_) => is_muted(&s, &grant.server, grant.user_id).await?,
    };
    let mut out = json!(grant);
    out["muted"] = json!(muted);
    Ok(Json(out))
}

async fn is_muted(s: &AppState, server: &str, user: Uuid) -> Result<bool, redis::RedisError> {
    redis::cmd("SISMEMBER").arg(muted_key(server)).arg(user.to_string()).query_async(&mut s.redis.clone()).await
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Order {
    Mute,
    Unmute,
    Disconnect,
    Count,
}

impl Order {
    fn word(self) -> &'static str {
        match self {
            Order::Mute => "mute",
            Order::Unmute => "unmute",
            Order::Disconnect => "disconnect",
            Order::Count => "count",
        }
    }
}

fn voice_url() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| {
        std::env::var("VOICE_URL")
            .ok()
            .map(|u| u.trim().trim_end_matches('/').to_owned())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| "http://voice:7881".to_owned())
    })
}

fn order_body(order: Order, user: Uuid, server: &str, tab: Option<&str>) -> Value {
    let mut body = json!({ "action": order.word(), "user_id": user, "server": server });
    if let Some(tab) = tab {
        body["tab"] = json!(tab);
    }
    body
}

fn everywhere_body(user: Uuid) -> Value {
    order_body(Order::Disconnect, user, "", None)
}

fn rename_body(server: &str, from: &str, to: &str) -> Value {
    json!({ "action": "rename", "server": server, "channel": from, "to": to })
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Asked {
    Off,
    Done(Option<u64>),
    Refused,
    Down,
}

impl Asked {
    fn seats(self) -> Option<u64> {
        match self {
            Asked::Done(seats) => seats,
            _ => None,
        }
    }

    fn unheard(self) -> bool {
        matches!(self, Asked::Refused | Asked::Down)
    }
}

fn tries_for(seated: bool) -> usize {
    if seated {
        ORDER_TRIES
    } else {
        1
    }
}

fn unreached(asked: Asked, seated: bool) -> bool {
    seated && asked.unheard()
}

fn no_answer() -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, NO_ANSWER)
}

async fn insist<F: std::future::Future<Output = Asked>>(tries: usize, backoff: &[u64], mut ask: impl FnMut() -> F) -> Asked {
    let mut asked = Asked::Down;
    for n in 0..tries.max(1) {
        if n > 0 {
            let wait = backoff.get(n - 1).or(backoff.last()).copied().unwrap_or(0);
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
        }
        asked = ask().await;
        if asked != Asked::Down {
            break;
        }
    }
    asked
}

async fn tell_voice(s: &AppState, order: Order, user: Uuid, server: &str, tab: Option<&str>) -> Option<u64> {
    ask_voice(s, order.word(), &order_body(order, user, server, tab)).await.seats()
}

async fn order_voice(s: &AppState, word: &str, body: &Value, seated: bool) -> Asked {
    insist(tries_for(seated), &ORDER_BACKOFF, || ask_voice(s, word, body)).await
}

async fn ask_voice(s: &AppState, word: &str, body: &Value) -> Asked {
    let Some(secret) = secret() else { return Asked::Off };
    let req = s.http.post(format!("{}/internal/voice", voice_url())).header("x-voice-secret", secret).json(body);
    let res = crate::timings::call("voice", "POST", "/internal/voice", req).await;
    match res {
        Ok(res) if res.status().is_success() => Asked::Done(res.json::<Value>().await.ok().and_then(|v| v["seats"].as_u64())),
        Ok(res) => {
            log::warn!("voice {word}: the voice server answered {}", res.status());
            if res.status().is_server_error() {
                Asked::Down
            } else {
                Asked::Refused
            }
        }
        Err(e) => {
            log::warn!("voice {word}: voice server unreachable: {}", e.without_url());
            Asked::Down
        }
    }
}

async fn has_seat(s: &AppState, server: &str, user: Uuid) -> bool {
    let there: Result<bool, redis::RedisError> = redis::cmd("HEXISTS").arg(voice_key(server)).arg(user.to_string()).query_async(&mut s.redis.clone()).await;
    there.unwrap_or_else(|e| {
        log::warn!("voice seat in {server}: {e}");
        true
    })
}

fn seated_in(fields: &HashMap<String, String>, channel: Option<&str>) -> Vec<Uuid> {
    fields
        .iter()
        .filter(|(_, v)| channel.is_none_or(|c| serde_json::from_str::<Value>(v).ok().is_some_and(|v| v["channel"] == c)))
        .filter_map(|(uid, _)| Uuid::parse_str(uid).ok())
        .collect()
}

pub(crate) async fn drop_channel_from_voice(s: &AppState, server: &str, channel: Option<&str>) {
    if secret().is_none() {
        return;
    }
    let fields: Result<HashMap<String, String>, redis::RedisError> = redis::cmd("HGETALL").arg(voice_key(server)).query_async(&mut s.redis.clone()).await;
    let fields = match fields {
        Ok(fields) => fields,
        Err(e) => {
            log::warn!("voice drop {server}: {e}");
            return;
        }
    };
    for user in seated_in(&fields, channel) {
        drop_from_voice(s, server, user).await;
    }
}

fn sitting_in(fields: &HashMap<String, String>, channel: Option<&str>) -> Vec<(Uuid, String)> {
    fields
        .iter()
        .filter_map(|(uid, field)| Some((Uuid::parse_str(uid).ok()?, seat_channel(field)?)))
        .filter(|(_, seat)| channel.is_none_or(|c| seat == c))
        .collect()
}

pub(crate) async fn drop_unseeing(s: &AppState, server: &str, channel: Option<&str>) {
    if secret().is_none() {
        return;
    }
    let fields: Result<HashMap<String, String>, redis::RedisError> = redis::cmd("HGETALL").arg(voice_key(server)).query_async(&mut s.redis.clone()).await;
    let fields = match fields {
        Ok(fields) => fields,
        Err(e) => {
            log::warn!("voice drop {server}: {e}");
            return;
        }
    };
    for (user, seat) in sitting_in(&fields, channel) {
        match may_see(&s.db, server, &seat, Some(user), is_admin(s, user)).await {
            Ok(true) => {}
            Ok(false) => {
                log::info!("voice drop {server}: {user} no longer sees #{seat}");
                drop_from_voice(s, server, user).await;
            }
            Err(e) => log::warn!("voice drop {server}: {e}"),
        }
    }
}

fn server_of(voiceof: &str) -> Option<&str> {
    voiceof.split_once('/').map(|(server, _)| server).filter(|server| !server.is_empty())
}

pub(crate) async fn drop_everywhere(s: &AppState, user: Uuid) {
    if secret().is_none() {
        return;
    }
    ask_voice(s, "disconnect", &everywhere_body(user)).await;
    let now: Result<Option<String>, redis::RedisError> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut s.redis.clone()).await;
    match now {
        Ok(Some(now)) => {
            if let Some(server) = server_of(&now) {
                drop_from_voice(s, server, user).await;
            }
        }
        Ok(None) => {}
        Err(e) => log::warn!("voice drop {user}: {e}"),
    }
}

pub(crate) async fn forget_group(s: &AppState, group: &str) {
    drop_channel_from_voice(s, group, None).await;
    let gone: Result<i64, redis::RedisError> = redis::cmd("DEL").arg(muted_key(group)).query_async(&mut s.redis.clone()).await;
    if let Err(e) = gone {
        log::warn!("voice forget {group}: {e}");
    }
}

pub(crate) async fn drop_from_voice(s: &AppState, server: &str, user: Uuid) {
    if secret().is_none() {
        return;
    }
    tell_voice(s, Order::Disconnect, user, server, None).await;
    if let Err(e) = leave(s, server, user, Take::Any).await {
        log::warn!("voice drop {server}: {}", e.message());
    }
}

#[derive(Deserialize)]
struct MuteBody {
    name: String,
    muted: bool,
}

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

const VOICE_MOD: i32 = crate::group_mod::KICK | crate::group_mod::VOICE;

async fn server_mute(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<MuteBody>, JsonRejection>) -> ApiResult {
    let who = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not logged in"))?;
    let Json(body) = body?;
    let server = crate::group_mod::server(&s.db, &group).await?;
    let (user, name) = crate::group_mod::moderated(&s, &who, &server, VOICE_MOD, &body.name).await?;
    let mut redis = s.redis.clone();
    let changed = set_muted(&mut redis, &server, user, body.muted).await?;
    let order = if body.muted { Order::Mute } else { Order::Unmute };
    let seated = has_seat(&s, &server, user).await;
    let asked = order_voice(&s, order.word(), &order_body(order, user, &server, None), seated).await;
    if unreached(asked, seated) {
        if changed {
            if let Err(e) = set_muted(&mut redis, &server, user, !body.muted).await {
                log::warn!("voice {server}: {user}: the mute set was not put back: {e}");
            }
        }
        return Err(no_answer());
    }
    if changed {
        log::info!("{}: {} {name} in {server}'s voice", who.name, if body.muted { "muted" } else { "unmuted" });
    }
    tell_room(&s, &server, "voice_mute",json!({ "who": name, "uid": user, "muted": body.muted })).await;
    Ok(Json(json!({ "muted": body.muted })))
}

async fn disconnect(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<NameBody>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let who = me.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not logged in"))?;
    let Json(body) = body?;
    let server = crate::group_mod::server(&s.db, &group).await?;
    let (user, name) = crate::group_mod::moderated(&s, &who, &server, VOICE_MOD, &body.name).await?;
    voice_on(secret())?;
    let seated = has_seat(&s, &server, user).await;
    let asked = order_voice(&s, Order::Disconnect.word(), &order_body(Order::Disconnect, user, &server, None), seated).await;
    if unreached(asked, seated) {
        return Err(no_answer());
    }
    if let Err(e) = leave(&s, &server, user, Take::Any).await {
        log::warn!("voice drop {server}: {}", e.message());
    }
    log::info!("{}: disconnected {name} from {server}'s voice", who.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn set_muted(redis: &mut crate::timings::Redis, server: &str, user: Uuid, muted: bool) -> Result<bool, redis::RedisError> {
    let changed: i64 = redis::cmd(if muted { "SADD" } else { "SREM" }).arg(muted_key(server)).arg(user.to_string()).query_async(redis).await?;
    Ok(changed > 0)
}

async fn take_field(redis: &mut crate::timings::Redis, server: &str, user: Uuid, take: Take<'_>) -> Result<Option<String>, redis::RedisError> {
    let (older_than, seats) = take.args();
    redis::cmd("EVAL")
        .arg(TAKE)
        .arg(2)
        .arg(voice_key(server))
        .arg(voiceof_key(user))
        .arg(user.to_string())
        .arg(older_than)
        .arg(seats)
        .arg(server)
        .query_async(redis)
        .await
}

async fn close_session(db: &sqlx::PgPool, session: i64) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE voice_sessions SET left_at = now() WHERE id = $1 AND left_at IS NULL").bind(session).execute(db).await?;
    Ok(())
}

async fn close_sessions(db: &sqlx::PgPool, server: &str, user: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE voice_sessions SET left_at = now() WHERE user_id = $1 AND server = $2 AND left_at IS NULL")
        .bind(user)
        .bind(server)
        .execute(db)
        .await?;
    Ok(())
}

async fn leave(s: &AppState, server: &str, user: Uuid, take: Take<'_>) -> Result<bool, ApiError> {
    leave_seat(&mut s.redis.clone(), &s.db, server, user, take, |left| tell_room(s, server, "voice_left", left)).await
}

async fn leave_seat<F: std::future::Future<Output = ()>>(
    redis: &mut crate::timings::Redis,
    db: &sqlx::PgPool,
    server: &str,
    user: Uuid,
    take: Take<'_>,
    tell: impl FnOnce(Value) -> F,
) -> Result<bool, ApiError> {
    let taken = take_field(redis, server, user, take).await?;
    if take.kept(taken.as_deref()) {
        return Ok(false);
    }
    let Some(taken) = taken else {
        close_sessions(db, server, user).await?;
        return Ok(false);
    };
    after_take(redis, db, server, user, &taken, tell).await;
    Ok(true)
}

async fn after_take<F: std::future::Future<Output = ()>>(
    redis: &mut crate::timings::Redis,
    db: &sqlx::PgPool,
    server: &str,
    user: Uuid,
    taken: &str,
    tell: impl FnOnce(Value) -> F,
) {
    let seated = serde_json::from_str::<Value>(taken).unwrap_or_default();
    let (name, channel) = (seated["name"].as_str().unwrap_or(""), seated["channel"].as_str().unwrap_or(""));
    let back: Result<bool, redis::RedisError> = redis::cmd("HEXISTS").arg(voice_key(server)).arg(user.to_string()).query_async(redis).await;
    if let Err(e) = &back {
        log::warn!("voice left {server} {user}: {e}");
    }
    if back.unwrap_or(false) {
        log::info!("voice left {server} {user}: seated again already, no voice_left");
    } else {
        tell(json!({ "who": name, "uid": user, "channel": channel })).await;
    }
    let closed = match seated["session"].as_i64() {
        Some(session) => close_session(db, session).await,
        None => close_sessions(db, server, user).await,
    };
    if let Err(e) = closed {
        log::warn!("voice left {server} {user}: the session stays open: {e}");
    }
}

pub(crate) async fn rename_room(s: &AppState, server: &str, from: &str, to: &str) -> Result<(), ApiError> {
    let fields: Result<HashMap<String, String>, redis::RedisError> = redis::cmd("HGETALL").arg(voice_key(server)).query_async(&mut s.redis.clone()).await;
    let seated = match fields {
        Ok(fields) => !seated_in(&fields, Some(from)).is_empty(),
        Err(e) => {
            log::warn!("voice rename {server}: {e}");
            true
        }
    };
    let asked = order_voice(s, "rename", &rename_body(server, from, to), seated).await;
    if unreached(asked, seated) {
        return Err(no_answer());
    }
    Ok(())
}

pub(crate) async fn unrename_room(s: &AppState, server: &str, from: &str, to: &str) {
    if ask_voice(s, "rename", &rename_body(server, to, from)).await.unheard() {
        log::warn!("voice rename {server}: the voice server keeps {to} for a channel still named {from}");
    }
}

pub(crate) async fn follow_rename(s: &AppState, server: &str, from: &str, to: &str) -> Result<(), ApiError> {
    let mut redis = s.redis.clone();
    let moved: Vec<String> = redis::cmd("EVAL").arg(MOVE_SEATS).arg(1).arg(voice_key(server)).arg(from).arg(to).query_async(&mut redis).await?;
    for uid in moved {
        let Ok(user) = Uuid::parse_str(&uid) else { continue };
        let _: Option<String> = redis::cmd("EVAL")
            .arg(SET_IF)
            .arg(1)
            .arg(voiceof_key(user))
            .arg(format!("{server}/{from}"))
            .arg(format!("{server}/{to}"))
            .query_async(&mut redis)
            .await?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct AttachedBody {
    user_id: Uuid,
    server: String,
    channel: String,
    seat: usize,
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    muted: Option<bool>,
}

async fn keep_muted(redis: &mut crate::timings::Redis, server: &str, user: Uuid) -> Result<bool, redis::RedisError> {
    let added: i64 = redis::cmd("SADD").arg(muted_key(server)).arg(user.to_string()).query_async(redis).await?;
    Ok(added > 0)
}

async fn mute_set(redis: &mut crate::timings::Redis, server: &str, user: Uuid) -> Result<(bool, bool), redis::RedisError> {
    redis::pipe().cmd("SISMEMBER").arg(muted_key(server)).arg(user.to_string()).cmd("EXISTS").arg(muted_key(server)).query_async(redis).await
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mend {
    Nothing,
    Keep,
    Tell(Order),
}

fn mend(sits_muted: bool, in_set: bool, set_lives: bool) -> Mend {
    match (sits_muted, in_set) {
        (false, true) => Mend::Tell(Order::Mute),
        (true, false) if set_lives => Mend::Tell(Order::Unmute),
        (true, false) => Mend::Keep,
        _ => Mend::Nothing,
    }
}

async fn attached(State(s): State<AppState>, headers: HeaderMap, body: Result<Json<AttachedBody>, JsonRejection>) -> ApiResult {
    inside(&headers, secret())?;
    let Json(body) = body?;
    let user = body.user_id;
    let (server, channel, gate) = match gate(&s, user, &body.server, &body.channel).await {
        Ok(gated) => gated,
        Err(e) => {
            if let Some(room) = crate::dm_calls::room_named(&body.server) {
                tell_voice(&s, Order::Disconnect, user, &room, None).await;
            } else if unwelcome(e.0) {
                drop_from_voice(&s, &body.server.trim().to_lowercase(), user).await;
            }
            return Err(e);
        }
    };
    let dm = matches!(gate, Gate::Dm);
    let (name, avatar): (String, Option<i64>) = sqlx::query_as("SELECT name, (EXTRACT(EPOCH FROM avatar_at))::bigint FROM streamers WHERE id = $1")
        .bind(user)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such account"))?;
    let mut redis = s.redis.clone();
    let was: Option<String> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut redis).await?;
    let sat_here = was.as_deref().and_then(server_of) == Some(server.as_str());
    if let Some((old, _)) = was.as_deref().and_then(|w| w.split_once('/')) {
        leave(&s, old, user, Take::Any).await?;
    }
    if was.is_none_or(|w| !w.starts_with(&format!("{server}/"))) {
        leave(&s, &server, user, Take::Any).await?;
    }
    let session: i64 = if dm {
        0
    } else {
        sqlx::query_scalar("INSERT INTO voice_sessions (server, channel, user_id) VALUES ($1, $2, $3) RETURNING id")
            .bind(&server)
            .bind(&channel)
            .bind(user)
            .fetch_one(&s.db)
            .await?
    };
    let now = now_ms();
    let seated = Seated { name: name.clone(), channel: channel.clone(), seat: body.seat, since: now, beat: now, session, id: body.id };
    let () = redis::pipe()
        .atomic()
        .cmd("HSET")
        .arg(voice_key(&server))
        .arg(user.to_string())
        .arg(json!(seated).to_string())
        .ignore()
        .cmd("SET")
        .arg(voiceof_key(user))
        .arg(format!("{server}/{channel}"))
        .ignore()
        .cmd("SADD")
        .arg(SERVERS_KEY)
        .arg(&server)
        .ignore()
        .query_async(&mut redis)
        .await?;
    if let Some(sits_muted) = body.muted.filter(|_| !dm) {
        match mute_set(&mut redis, &server, user).await {
            Ok((in_set, set_there)) => match mend(sits_muted, in_set, set_there && sat_here) {
                Mend::Nothing => {}
                Mend::Keep => match keep_muted(&mut redis, &server, user).await {
                    Ok(true) => log::info!("voice {server}: {user} sits muted and the set had lost them; they are back in it"),
                    Ok(false) => {}
                    Err(e) => log::warn!("voice {server}: {user} sits muted: {e}"),
                },
                Mend::Tell(order) => {
                    log::info!("voice {server}: {user}'s seat missed a {}; it is sent again", order.word());
                    if ask_voice(&s, order.word(), &order_body(order, user, &server, None)).await.unheard() {
                        log::warn!("voice {server}: {user}'s seat still disagrees with the mute set");
                    }
                }
            },
            Err(e) => log::warn!("voice {server}: {user}'s mute: {e}"),
        }
    }
    let muted = !dm && is_muted(&s, &server, user).await.unwrap_or(false);
    tell_room(&s, &server, "voice", json!({ "who": name, "uid": user, "channel": channel, "muted": muted, "avatar": avatar })).await;
    Ok(Json(json!({ "session": session })))
}

#[derive(Deserialize)]
struct Peer {
    user_id: Uuid,
    server: String,
    #[serde(default)]
    id: Option<u64>,
}

fn beat_seat(id: Option<u64>) -> String {
    id.map(|id| id.to_string()).unwrap_or_default()
}

#[derive(Deserialize)]
struct LeftBody {
    user_id: Uuid,
    server: String,
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    took: Vec<u64>,
}

async fn left(State(s): State<AppState>, headers: HeaderMap, body: Result<Json<LeftBody>, JsonRejection>) -> ApiResult {
    inside(&headers, secret())?;
    let Json(body) = body?;
    let server = body.server.trim().to_lowercase();
    let seats = seats_of(body.id, &body.took);
    let left = leave(&s, &server, body.user_id, seats.as_deref().map_or(Take::Any, Take::Seats)).await?;
    if crate::dm_calls::is_room(&server) {
        crate::dm_calls::left_room(s.clone(), server, body.user_id);
    }
    Ok(Json(json!({ "left": left })))
}

#[derive(Deserialize)]
struct BeatBody {
    peers: Vec<Peer>,
}

async fn beat(State(s): State<AppState>, headers: HeaderMap, body: Result<Json<BeatBody>, JsonRejection>) -> ApiResult {
    inside(&headers, secret())?;
    let Json(body) = body?;
    if body.peers.is_empty() {
        return Ok(Json(json!({ "beat": 0 })));
    }
    let now = now_ms();
    let mut pipe = redis::pipe();
    for peer in &body.peers {
        pipe.cmd("EVAL")
            .arg(BEAT)
            .arg(1)
            .arg(voice_key(&peer.server.trim().to_lowercase()))
            .arg(peer.user_id.to_string())
            .arg(now)
            .arg(beat_seat(peer.id));
    }
    let found: Vec<i64> = pipe.query_async(&mut s.redis.clone()).await?;
    Ok(Json(json!({ "beat": found.iter().sum::<i64>(), "missing": missing(&body.peers, &found) })))
}

fn missing(peers: &[Peer], found: &[i64]) -> Vec<Value> {
    peers
        .iter()
        .zip(found)
        .filter(|(_, &f)| f == 0)
        .map(|(p, _)| json!({ "user_id": p.user_id, "server": p.server.trim().to_lowercase() }))
        .collect()
}

pub(crate) async fn sweep(s: AppState) {
    if secret().is_none() {
        return;
    }
    let every = std::time::Duration::from_millis(SWEEP_EVERY.unsigned_abs());
    let start = tokio::time::Instant::now() + std::time::Duration::from_millis(STALE_AFTER.unsigned_abs());
    let mut tick = tokio::time::interval_at(start, every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        match sweep_once(&s).await {
            Ok(0) => {}
            Ok(n) => log::info!("voice sweep: {n} gone without a word"),
            Err(e) => log::warn!("voice sweep: {}", e.message()),
        }
        match crate::dm_calls::sweep_once(&s).await {
            Ok(0) => {}
            Ok(n) => log::info!("voice sweep: {n} dm call(s) over"),
            Err(e) => log::warn!("voice sweep: dm calls: {}", e.message()),
        }
    }
}

async fn swept_servers(redis: &mut crate::timings::Redis) -> Result<Vec<String>, redis::RedisError> {
    let mut servers: Vec<String> = redis::cmd("SMEMBERS").arg(SERVERS_KEY).query_async(redis).await?;
    let old: Result<Vec<String>, redis::RedisError> = redis::cmd("SMEMBERS").arg(OLD_SERVERS_KEY).query_async(redis).await;
    match old {
        Ok(old) => servers.extend(old),
        Err(e) => log::debug!("voice sweep: {OLD_SERVERS_KEY} is no set: {e}"),
    }
    servers.sort();
    servers.dedup();
    Ok(servers)
}

async fn forget_if_empty(redis: &mut crate::timings::Redis, server: &str) -> Result<i64, redis::RedisError> {
    redis::cmd("EVAL")
        .arg(FORGET_IF_EMPTY)
        .arg(3)
        .arg(voice_key(server))
        .arg(SERVERS_KEY)
        .arg(OLD_SERVERS_KEY)
        .arg(server)
        .query_async(redis)
        .await
}

async fn sweep_once(s: &AppState) -> Result<usize, ApiError> {
    let mut redis = s.redis.clone();
    let servers = swept_servers(&mut redis).await?;
    let now = now_ms();
    let mut gone = 0;
    for server in servers {
        let fields: HashMap<String, String> = redis::cmd("HGETALL").arg(voice_key(&server)).query_async(&mut redis).await?;
        for (uid, field) in &fields {
            if !stale(beat_of(field), now) {
                continue;
            }
            let Ok(user) = Uuid::parse_str(uid) else {
                let _: i64 = redis::cmd("HDEL").arg(voice_key(&server)).arg(uid).query_async(&mut redis).await?;
                continue;
            };
            match leave(s, &server, user, Take::Stale(now - STALE_AFTER)).await {
                Ok(true) => gone += 1,
                Ok(false) => {}
                Err(e) => log::warn!("voice sweep: {server} {user}: {}", e.message()),
            }
        }
        forget_if_empty(&mut redis, &server).await?;
    }
    Ok(gone)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn an_order_says_what_who_and_where() {
        let user = Uuid::from_u128(7);
        assert_eq!(order_body(Order::Mute, user, "g", None), json!({ "action": "mute", "user_id": user, "server": "g" }));
        assert_eq!(order_body(Order::Unmute, user, "g", None)["action"], "unmute");
        assert_eq!(order_body(Order::Disconnect, user, "g", None)["action"], "disconnect");
        assert_eq!(order_body(Order::Count, user, "g", Some("t1")), json!({ "action": "count", "user_id": user, "server": "g", "tab": "t1" }));
        assert_eq!(rename_body("g", "lounge", "hall"), json!({ "action": "rename", "server": "g", "channel": "lounge", "to": "hall" }));
    }

    #[test]
    fn voice_is_moderated_by_kick_or_the_voice_power() {
        use crate::group_mod::{BAN, KICK, VOICE};
        assert_ne!(VOICE_MOD & KICK, 0);
        assert_ne!(VOICE_MOD & VOICE, 0);
        assert_eq!(VOICE_MOD & BAN, 0, "ban alone does not mute");
    }

    #[test]
    fn a_seat_that_disagrees_with_the_mute_set_is_told_the_set() {
        assert_eq!(mend(false, false, true), Mend::Nothing);
        assert_eq!(mend(true, true, true), Mend::Nothing);
        assert_eq!(mend(false, true, true), Mend::Tell(Order::Mute), "a mute that landed between the redeem and the seat");
        assert_eq!(mend(false, true, false), Mend::Tell(Order::Mute));
        assert_eq!(mend(true, false, true), Mend::Tell(Order::Unmute), "an unmute that landed between the redeem and the seat");
        assert_eq!(mend(true, false, false), Mend::Keep, "a set redis lost is filled from the seat");
        assert_eq!(mend(false, false, false), Mend::Nothing);
    }

    #[tokio::test]
    #[ignore]
    async fn the_mute_set_says_who_is_in_it_and_whether_it_is_there() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("ms{}-{}", std::process::id(), rand::random::<u32>());
        let (al, bo) = (Uuid::from_u128(1), Uuid::from_u128(2));
        assert_eq!(mute_set(&mut redis, &server, al).await.unwrap(), (false, false));
        assert!(set_muted(&mut redis, &server, al, true).await.unwrap());
        assert_eq!(mute_set(&mut redis, &server, al).await.unwrap(), (true, true));
        assert_eq!(mute_set(&mut redis, &server, bo).await.unwrap(), (false, true));
        assert!(set_muted(&mut redis, &server, al, false).await.unwrap());
        assert_eq!(mute_set(&mut redis, &server, al).await.unwrap(), (false, false));
    }

    #[test]
    fn the_mute_set_is_the_servers() {
        assert_eq!(muted_key("g"), "voicemuted:g");
        assert_ne!(muted_key("g"), voice_key("g"));
    }

    #[test]
    fn the_gate() {
        let mut h = HeaderMap::new();
        assert_eq!(inside(&h, None).unwrap_err().message(), "voice is off");
        assert_eq!(inside(&h, Some("s3cret")).unwrap_err().message(), "bad secret");
        h.insert("x-voice-secret", HeaderValue::from_static("nope"));
        assert_eq!(inside(&h, Some("s3cret")).unwrap_err().message(), "bad secret");
        h.insert("x-voice-secret", HeaderValue::from_static("s3cret"));
        assert!(inside(&h, Some("s3cret")).is_ok());
        h.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        assert_eq!(inside(&h, Some("s3cret")).unwrap_err().message(), "no such route");
        assert_eq!(inside(&h, None).unwrap_err().message(), "no such route");
        h.insert("x-forwarded-for", HeaderValue::from_static(""));
        assert_eq!(inside(&h, Some("s3cret")).unwrap_err().message(), "no such route");
    }

    #[test]
    fn a_rejoin_only_replaces_its_own_seat() {
        let plain: JoinBody = serde_json::from_value(json!({ "tab": "t1" })).unwrap();
        assert!(!plain.rejoin);
        let again: JoinBody = serde_json::from_value(json!({ "tab": "t1", "rejoin": true })).unwrap();
        assert!(again.rejoin);
        assert!(!rejoin_asks(plain.rejoin, plain.tab.as_deref()));
        assert!(rejoin_asks(again.rejoin, again.tab.as_deref()));
        assert!(!rejoin_asks(true, None));
        assert!(rejoin_replaced(Some(1)));
        assert!(rejoin_replaced(Some(2)));
        assert!(!rejoin_replaced(Some(0)));
        assert!(!rejoin_replaced(None));
    }

    #[test]
    fn join_needs_voice_on() {
        let off = voice_on(None).unwrap_err();
        assert_eq!((off.0, off.message()), (StatusCode::SERVICE_UNAVAILABLE, "voice is off"));
        assert_eq!(voice_on(Some("s3cret")).unwrap(), "s3cret");
    }

    #[test]
    fn same_is_equality() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "abcd"));
    }

    #[test]
    fn a_grant_is_64_hex() {
        let (a, b) = (new_grant(), new_grant());
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
        assert_ne!(a, b);
    }

    #[test]
    fn counting_a_channel() {
        let me = Uuid::from_u128(1);
        let mut f = HashMap::new();
        f.insert(Uuid::from_u128(2).to_string(), r#"{"name":"a","channel":"lounge"}"#.to_owned());
        f.insert(Uuid::from_u128(3).to_string(), r#"{"name":"b","channel":"other"}"#.to_owned());
        f.insert(me.to_string(), r#"{"name":"me","channel":"lounge"}"#.to_owned());
        f.insert(Uuid::from_u128(4).to_string(), "not json".to_owned());
        assert_eq!(others_in(&f, "lounge", me), 1);
        assert_eq!(others_in(&f, "other", me), 1);
        assert_eq!(room_for(0), DEFAULT_LIMIT);
        assert_eq!(room_for(-1), DEFAULT_LIMIT);
        assert_eq!(room_for(3), 3);
    }

    #[test]
    fn who_sits_in_a_channel_that_goes() {
        let mut f = HashMap::new();
        f.insert(Uuid::from_u128(2).to_string(), r#"{"name":"a","channel":"lounge"}"#.to_owned());
        f.insert(Uuid::from_u128(3).to_string(), r#"{"name":"b","channel":"other"}"#.to_owned());
        f.insert(Uuid::from_u128(4).to_string(), "not json".to_owned());
        f.insert("not a uuid".to_owned(), r#"{"name":"c","channel":"lounge"}"#.to_owned());
        assert_eq!(seated_in(&f, Some("lounge")), vec![Uuid::from_u128(2)]);
        assert!(seated_in(&f, Some("gone")).is_empty());
        let mut all = seated_in(&f, None);
        all.sort();
        assert_eq!(all, vec![Uuid::from_u128(2), Uuid::from_u128(3), Uuid::from_u128(4)]);
    }

    #[test]
    fn a_kept_channel_is_heard_by_who_sees_it() {
        let (seer, admin, subject) = (Uuid::from_u128(3), Uuid::from_u128(1), Uuid::from_u128(2));
        assert_eq!(only_for(Some(false), &[seer], &[admin], Some(subject)), None, "an open channel is everyone's");
        assert_eq!(only_for(Some(true), &[seer, subject], &[admin], Some(subject)), Some(vec![admin, subject, seer]));
        assert_eq!(only_for(Some(true), &[], &[], None), Some(vec![]), "kept to nobody is told to nobody");
        assert_eq!(only_for(None, &[], &[admin], Some(subject)), Some(vec![admin, subject]), "a channel that is gone is not everyone's");
    }

    #[tokio::test]
    #[ignore]
    async fn a_kept_channel_is_kept_to_its_roles_the_owners_and_the_channels_power() {
        use crate::auth::tests::{row, test_db};
        let pool = test_db().await;
        let run = std::process::id();
        let n = |x: &str| format!("vk{run}-{x}");
        let group = format!("vkg{run}");
        sqlx::query("INSERT INTO groups (name, badge, color) VALUES ($1, 'VKG', '#5865f2')").bind(&group).execute(&pool).await.unwrap();
        for channel in ["staff", "lounge"] {
            sqlx::query("INSERT INTO channels (server, name, kind) VALUES ($1, $2, 'voice')").bind(&group).bind(channel).execute(&pool).await.unwrap();
        }
        let inner: Uuid = sqlx::query_scalar("INSERT INTO roles (group_name, name, color) VALUES ($1, 'inner', '#ffffff') RETURNING id")
            .bind(&group)
            .fetch_one(&pool)
            .await
            .unwrap();
        let shapers: Uuid = sqlx::query_scalar("INSERT INTO roles (group_name, name, color, perms) VALUES ($1, 'shapers', '#ffffff', $2) RETURNING id")
            .bind(&group)
            .bind(CHANNELS)
            .fetch_one(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO channel_roles (server, channel, role_id) VALUES ($1, 'staff', $2)").bind(&group).bind(inner).execute(&pool).await.unwrap();
        let holder = row(&pool, &n("h"), Some("h")).await;
        let plain = row(&pool, &n("p"), Some("h")).await;
        let owner = row(&pool, &n("o"), Some("h")).await;
        let shaper = row(&pool, &n("s"), Some("h")).await;
        let outside = row(&pool, &n("x"), Some("h")).await;
        for user in [holder, plain, owner, shaper] {
            sqlx::query("INSERT INTO memberships (name, group_name, user_id, owner) SELECT name, $1, id, id = $3 FROM streamers WHERE id = $2")
                .bind(&group)
                .bind(user)
                .bind(owner)
                .execute(&pool)
                .await
                .unwrap();
        }
        for (user, role) in [(holder, inner), (shaper, shapers)] {
            sqlx::query("INSERT INTO role_members (user_id, role_id) VALUES ($1, $2)").bind(user).bind(role).execute(&pool).await.unwrap();
        }

        let (kept, mut seers) = kept_to(&pool, &group, "staff").await.unwrap();
        seers.sort();
        let mut want = vec![holder, owner, shaper];
        want.sort();
        assert_eq!((kept, seers), (Some(true), want), "never the plain member, never someone outside");
        assert_eq!(kept_to(&pool, &group, "lounge").await.unwrap(), (Some(false), vec![]), "an open channel names nobody");
        assert_eq!(kept_to(&pool, &group, "gone").await.unwrap(), (None, vec![]), "a channel that is gone");

        sqlx::query("DELETE FROM groups WHERE name = $1").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind([holder, plain, owner, shaper, outside]).execute(&pool).await.unwrap();
    }

    #[test]
    fn a_kept_fact_names_its_audience() {
        let only = [Uuid::from_u128(1), Uuid::from_u128(2)];
        let data = json!({ "who": "a", "uid": only[0], "channel": "staff" });
        let fields = kept_fact("g", "voice", &data, &only);
        let field = |k: &str| fields.iter().find(|(name, _)| *name == k).map(|(_, v)| v.clone()).unwrap();
        assert_eq!((field("type").as_str(), field("name").as_str(), field("what").as_str()), ("group", "g", "voice"));
        assert_eq!(serde_json::from_str::<Value>(&field("data")).unwrap(), data);
        assert_eq!(serde_json::from_str::<Vec<Uuid>>(&field("only")).unwrap(), only);
        assert_eq!(kept_fact("g", "voice_left", &data, &[])[4].1, "[]");
    }

    #[test]
    fn who_sits_where_when_sight_changes() {
        let mut f = HashMap::new();
        f.insert(Uuid::from_u128(2).to_string(), r#"{"name":"a","channel":"staff"}"#.to_owned());
        f.insert(Uuid::from_u128(3).to_string(), r#"{"name":"b","channel":"lounge"}"#.to_owned());
        f.insert(Uuid::from_u128(4).to_string(), "not json".to_owned());
        f.insert(Uuid::from_u128(5).to_string(), r#"{"name":"c"}"#.to_owned());
        f.insert("not a uuid".to_owned(), r#"{"name":"d","channel":"staff"}"#.to_owned());
        assert_eq!(sitting_in(&f, Some("staff")), vec![(Uuid::from_u128(2), "staff".to_owned())]);
        assert!(sitting_in(&f, Some("gone")).is_empty());
        let mut all = sitting_in(&f, None);
        all.sort();
        assert_eq!(all, vec![(Uuid::from_u128(2), "staff".to_owned()), (Uuid::from_u128(3), "lounge".to_owned())]);
        assert_eq!(seat_channel(r#"{"channel":"staff"}"#).as_deref(), Some("staff"));
        assert_eq!(seat_channel(r#"{"channel":7}"#), None);
    }

    #[test]
    fn voiceof_names_the_server_to_drop_from() {
        assert_eq!(server_of("g/lounge"), Some("g"));
        assert_eq!(server_of("dm--a--b/call"), Some("dm--a--b"));
        assert_eq!(server_of("g"), None);
        assert_eq!(server_of("/lounge"), None);
        assert_eq!(server_of(""), None);
    }

    #[test]
    fn a_grant_round_trips() {
        let g = Grant { user_id: Uuid::from_u128(7), name: "a".into(), server: "s".into(), channel: "c".into(), tab: None, at: 1_700_000_000_123 };
        let back: Grant = serde_json::from_str(&json!(g).to_string()).unwrap();
        assert_eq!(back, g);
        assert!(!json!(g).to_string().contains("tab"), "no tab, none said");
        let g = Grant { tab: Some("t1".into()), ..g };
        assert_eq!(json!(g)["tab"], "t1");
        let old: Grant = serde_json::from_str(r#"{"user_id":"00000000-0000-0000-0000-000000000007","name":"a","server":"s","channel":"c"}"#).unwrap();
        assert_eq!(old.tab, None);
        assert_eq!(old.at, 0, "a grant of the older api has no time");
        assert_eq!(json!(g)["at"], 1_700_000_000_123i64);
    }

    #[test]
    fn a_logout_voids_the_grants_made_before_it() {
        assert!(!grant_cut(1000, None), "no cut, every grant redeems");
        assert!(grant_cut(999, Some(1000)));
        assert!(grant_cut(1000, Some(1000)), "the same millisecond is before the cut");
        assert!(!grant_cut(1001, Some(1000)), "a grant made after the logout redeems");
        assert!(grant_cut(0, Some(1000)), "a grant of the older api has no time and is cut");
        assert!(!grant_cut(0, None));
        assert_eq!(cut_of(None), None);
        assert_eq!(cut_of(Some("1700000000123")), Some(1_700_000_000_123));
        assert_eq!(cut_of(Some("junk")), Some(i64::MAX), "a cut that does not read voids every grant");
        assert!(grant_cut(now_ms(), cut_of(Some(""))));
        assert_eq!(cut_key(Uuid::from_u128(7)), "voicecut:00000000-0000-0000-0000-000000000007");
        assert!(CUT_TTL > GRANT_TTL, "the cut outlives every grant made before it");
    }

    #[tokio::test]
    #[ignore]
    async fn a_cut_is_kept_for_a_minute_and_read_back() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let user = Uuid::from_u128(rand::random::<u128>());
        assert_eq!(read_cut(&mut redis, user).await.unwrap(), None);
        write_cut(&mut redis, user, 5000).await.unwrap();
        let cut = read_cut(&mut redis, user).await.unwrap();
        assert_eq!(cut, Some(5000));
        assert!(grant_cut(5000, cut) && !grant_cut(5001, cut));
        let ttl: i64 = redis::cmd("TTL").arg(cut_key(user)).query_async(&mut redis).await.unwrap();
        assert!(ttl > GRANT_TTL as i64 && ttl <= CUT_TTL as i64, "ttl {ttl}");
        write_cut(&mut redis, user, 7000).await.unwrap();
        assert_eq!(read_cut(&mut redis, user).await.unwrap(), Some(7000));
        let _: i64 = redis::cmd("DEL").arg(cut_key(user)).query_async(&mut redis).await.unwrap();
    }

    #[test]
    fn a_tab_is_short_and_plain() {
        assert_eq!(tab_of(None).unwrap(), None);
        assert_eq!(tab_of(Some("a1-_Z".into())).unwrap().as_deref(), Some("a1-_Z"));
        assert_eq!(tab_of(Some("x".repeat(64))).unwrap().map(|t| t.len()), Some(64));
        for bad in ["", "a b", "a/b", "é", &"x".repeat(65)] {
            assert_eq!(tab_of(Some(bad.into())).unwrap_err().message(), "bad tab", "{bad:?}");
        }
    }

    #[test]
    fn the_sweep_age_check() {
        let now = 1_795_000_000_000;
        assert!(!stale(Some(now), now));
        assert!(!stale(Some(now - STALE_AFTER), now));
        assert!(stale(Some(now - STALE_AFTER - 1), now));
        assert!(stale(None, now));
        assert!(!stale(Some(now + 5_000), now));
        assert_eq!(beat_of(r#"{"name":"a","beat":12}"#), Some(12));
        assert_eq!(beat_of(r#"{"name":"a"}"#), None);
        assert_eq!(beat_of("not json"), None);
        const { assert!(STALE_AFTER + SWEEP_EVERY <= 60_000) };
    }

    #[test]
    fn a_beat_names_who_it_did_not_find() {
        let peer = |n: u128, server: &str| Peer { user_id: Uuid::from_u128(n), server: server.into(), id: None };
        let peers = [peer(1, "g"), peer(2, " G "), peer(3, "h")];
        assert_eq!(missing(&peers, &[1, 0, 0]), vec![json!({ "user_id": Uuid::from_u128(2), "server": "g" }), json!({ "user_id": Uuid::from_u128(3), "server": "h" })]);
        assert!(missing(&peers, &[1, 1, 1]).is_empty());
    }

    #[test]
    fn a_beat_peer_may_name_its_seat() {
        let user = Uuid::from_u128(7);
        let old: Peer = serde_json::from_value(json!({ "user_id": user, "server": "g" })).unwrap();
        assert_eq!((old.id, beat_seat(old.id).as_str()), (None, ""), "an older voice server names no seat: any field of theirs is beaten");
        let new: Peer = serde_json::from_value(json!({ "user_id": user, "server": "g", "id": 43 })).unwrap();
        assert_eq!((new.id, beat_seat(new.id).as_str()), (Some(43), "43"));
        assert!(BEAT.contains("ARGV[3]"), "the script is given the seat");
    }

    #[test]
    fn logging_out_everywhere_orders_a_disconnect_from_every_room() {
        let user = Uuid::from_u128(7);
        assert_eq!(everywhere_body(user), json!({ "action": "disconnect", "user_id": user, "server": "" }), "no server: a seat voiceof does not name goes too");
    }

    #[tokio::test]
    #[ignore]
    async fn a_beat_keeps_alive_only_the_field_of_the_seat_it_names() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("beat-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(7);
        let field = |id: Option<u64>| json!(Seated { name: "a".into(), channel: "lounge".into(), seat: 0, since: 10, beat: 2_000, session: 5, id }).to_string();
        async fn put(redis: &mut crate::timings::Redis, server: &str, user: Uuid, field: &str) {
            let _: i64 = redis::cmd("HSET").arg(voice_key(server)).arg(user.to_string()).arg(field).query_async(redis).await.unwrap();
        }
        async fn beaten(redis: &mut crate::timings::Redis, server: &str, user: Uuid, now: i64, id: Option<u64>) -> (i64, Option<i64>) {
            let found: i64 = redis::cmd("EVAL").arg(BEAT).arg(1).arg(voice_key(server)).arg(user.to_string()).arg(now).arg(beat_seat(id)).query_async(redis).await.unwrap();
            let kept: Option<String> = redis::cmd("HGET").arg(voice_key(server)).arg(user.to_string()).query_async(redis).await.unwrap();
            (found, kept.as_deref().and_then(beat_of))
        }

        assert_eq!(beaten(&mut redis, &server, user, 3_000, Some(43)).await, (0, None), "no field");
        put(&mut redis, &server, user, &field(Some(42))).await;
        assert_eq!(beaten(&mut redis, &server, user, 3_000, Some(43)).await, (0, Some(2_000)), "seat 43 beats and the field is 42's: missing, and its beat is not touched");
        assert_eq!(beaten(&mut redis, &server, user, 4_000, Some(42)).await, (1, Some(4_000)), "its own seat");
        assert_eq!(beaten(&mut redis, &server, user, 5_000, None).await, (1, Some(5_000)), "an older voice server names no seat: as before");
        put(&mut redis, &server, user, &field(None)).await;
        assert_eq!(beaten(&mut redis, &server, user, 6_000, Some(43)).await, (1, Some(6_000)), "a field with no id is anyone's");
        let old: i64 = redis::cmd("EVAL").arg(BEAT).arg(1).arg(voice_key(&server)).arg(user.to_string()).arg(7_000).query_async(&mut redis).await.unwrap();
        assert_eq!(old, 1, "called with no seat argument at all");
        put(&mut redis, &server, user, "not json").await;
        assert_eq!(beaten(&mut redis, &server, user, 8_000, Some(43)).await.0, 0);
        let _: i64 = redis::cmd("DEL").arg(voice_key(&server)).query_async(&mut redis).await.unwrap();
    }

    #[test]
    fn a_seat_says_which_it_is_and_an_older_voice_server_need_not() {
        let user = Uuid::from_u128(7);
        let old: AttachedBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "channel": "lounge", "seat": 2 })).unwrap();
        assert_eq!(old.id, None);
        let new: AttachedBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "channel": "lounge", "seat": 2, "id": 41 })).unwrap();
        assert_eq!(new.id, Some(41));
        let s = Seated { name: "a".into(), channel: "lounge".into(), seat: 2, since: 10, beat: 20, session: 5, id: new.id };
        assert_eq!(json!(s)["id"], 41);
        let back: Seated = serde_json::from_str(&json!(s).to_string()).unwrap();
        assert_eq!(back, s);
        let before: Seated = serde_json::from_str(r#"{"name":"a","channel":"lounge","seat":2,"since":10,"beat":20,"session":5}"#).unwrap();
        assert_eq!(before.id, None, "a field an older api wrote still reads");

        let old: LeftBody = serde_json::from_value(json!({ "user_id": user, "server": "g" })).unwrap();
        assert_eq!(seats_of(old.id, &old.took), None, "no seat named: whatever field is there goes, as before");
        let new: LeftBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "id": 41 })).unwrap();
        assert_eq!(seats_of(new.id, &new.took), Some(vec![41]));
        let heir: LeftBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "id": 41, "took": [40, 38] })).unwrap();
        assert_eq!(seats_of(heir.id, &heir.took), Some(vec![41, 40, 38]));
    }

    #[test]
    fn what_a_leave_may_take() {
        assert_eq!(Take::Any.args(), (String::new(), String::new()));
        assert_eq!(Take::Stale(1500).args(), ("1500".to_owned(), String::new()));
        assert_eq!(Take::Seats(&[41, 40]).args(), (String::new(), "41,40".to_owned()));
        assert!(Take::Seats(&[41]).kept(Some("")), "the field is a newer seat's: nothing left, no session closed");
        assert!(!Take::Seats(&[41]).kept(Some("{}")) && !Take::Seats(&[41]).kept(None));
        assert!(Take::Stale(1500).kept(None) && !Take::Stale(1500).kept(Some("{}")));
        assert!(!Take::Any.kept(None) && !Take::Any.kept(Some("{}")));
    }

    #[tokio::test]
    #[ignore]
    async fn a_left_takes_only_its_own_seats_field() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("take-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(7);
        let field = |id: Option<u64>| json!(Seated { name: "a".into(), channel: "lounge".into(), seat: 0, since: 10, beat: 2_000, session: 5, id }).to_string();
        async fn put(redis: &mut crate::timings::Redis, server: &str, user: Uuid, field: &str) {
            let _: i64 = redis::cmd("HSET").arg(voice_key(server)).arg(user.to_string()).arg(field).query_async(redis).await.unwrap();
        }
        async fn there(redis: &mut crate::timings::Redis, server: &str, user: Uuid) -> bool {
            redis::cmd("HEXISTS").arg(voice_key(server)).arg(user.to_string()).query_async(redis).await.unwrap()
        }

        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[41])).await.unwrap(), None, "no field");
        put(&mut redis, &server, user, &field(Some(42))).await;
        let late = take_field(&mut redis, &server, user, Take::Seats(&[41, 40])).await.unwrap();
        assert!(Take::Seats(&[41, 40]).kept(late.as_deref()) && there(&mut redis, &server, user).await, "a late left leaves a newer seat's field: {late:?}");
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[4])).await.unwrap().as_deref(), Some(""), "42 is not 4");
        assert_eq!(take_field(&mut redis, &server, user, Take::Stale(2_000)).await.unwrap(), None, "the sweep's check still holds");
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[43, 42])).await.unwrap(), Some(field(Some(42))), "a seat takes the field of one it replaced");
        assert!(!there(&mut redis, &server, user).await);

        put(&mut redis, &server, user, &field(Some(42))).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[42])).await.unwrap(), Some(field(Some(42))), "its own");
        put(&mut redis, &server, user, &field(None)).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[41])).await.unwrap(), Some(field(None)), "a field an older api or voice server wrote names no seat and goes");
        put(&mut redis, &server, user, "not json").await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[41])).await.unwrap().as_deref(), Some("not json"));
        put(&mut redis, &server, user, &field(Some(42))).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Stale(2_001)).await.unwrap(), Some(field(Some(42))), "the sweep takes any seat's stale field");
        put(&mut redis, &server, user, &field(Some(42))).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Any).await.unwrap(), Some(field(Some(42))), "an older voice server's left, a kick, a move");
        assert!(!there(&mut redis, &server, user).await);
    }

    #[tokio::test]
    #[ignore]
    async fn a_leave_whose_session_write_fails_still_forgets_voiceof_and_tells_the_room() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let down = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_secs(1))
            .connect_lazy("postgres://nobody@127.0.0.1:1/none")
            .unwrap();
        let server = format!("leave-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(rand::random());
        let field = json!(Seated { name: "a".into(), channel: "lounge".into(), seat: 0, since: 10, beat: 2_000, session: 5, id: Some(42) }).to_string();
        let _: i64 = redis::cmd("HSET").arg(voice_key(&server)).arg(user.to_string()).arg(&field).query_async(&mut redis).await.unwrap();
        let _: () = redis::cmd("SET").arg(voiceof_key(user)).arg(format!("{server}/lounge")).query_async(&mut redis).await.unwrap();
        let told = std::sync::Mutex::new(Vec::new());
        let tell = |left: Value| {
            told.lock().unwrap().push(left);
            std::future::ready(())
        };

        let left = leave_seat(&mut redis, &down, &server, user, Take::Seats(&[42]), tell).await;
        assert!(matches!(left, Ok(true)), "the seat is gone whatever the database says: {:?}", left.err().map(|e| e.message().to_owned()));
        assert_eq!(*told.lock().unwrap(), [json!({ "who": "a", "uid": user, "channel": "lounge" })], "the room hears voice_left");
        let voiceof: Option<String> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut redis).await.unwrap();
        assert_eq!(voiceof, None, "and they are free to join again");
        let there: bool = redis::cmd("HEXISTS").arg(voice_key(&server)).arg(user.to_string()).query_async(&mut redis).await.unwrap();
        assert!(!there);

        assert!(leave_seat(&mut redis, &down, &server, user, Take::Any, tell).await.is_err(), "no field taken: the error is the answer, and a retry loses nothing");
        assert_eq!(told.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    #[ignore]
    async fn a_seat_that_sits_muted_puts_a_forgotten_mute_back() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("mute-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(7);
        let member = |redis: &mut crate::timings::Redis| {
            let mut redis = redis.clone();
            let key = muted_key(&server);
            async move { redis::cmd("SISMEMBER").arg(key).arg(user.to_string()).query_async::<bool>(&mut redis).await.unwrap() }
        };
        assert!(!member(&mut redis).await);
        assert!(keep_muted(&mut redis, &server, user).await.unwrap(), "redis forgot the set: the seat's word puts them back");
        assert!(member(&mut redis).await);
        assert!(!keep_muted(&mut redis, &server, user).await.unwrap(), "already there");
        let _: i64 = redis::cmd("DEL").arg(muted_key(&server)).query_async(&mut redis).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn a_take_forgets_voiceof_only_when_it_names_the_taken_seats_channel() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("takeof-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(rand::random());
        let field = json!(Seated { name: "a".into(), channel: "lounge".into(), seat: 0, since: 10, beat: 2_000, session: 5, id: Some(41) }).to_string();
        async fn seat(redis: &mut crate::timings::Redis, server: &str, user: Uuid, field: &str, voiceof: &str) {
            let _: i64 = redis::cmd("HSET").arg(voice_key(server)).arg(user.to_string()).arg(field).query_async(redis).await.unwrap();
            let _: () = redis::cmd("SET").arg(voiceof_key(user)).arg(voiceof).query_async(redis).await.unwrap();
        }
        async fn voiceof(redis: &mut crate::timings::Redis, user: Uuid) -> Option<String> {
            redis::cmd("GET").arg(voiceof_key(user)).query_async(redis).await.unwrap()
        }

        seat(&mut redis, &server, user, &field, &format!("{server}/lounge")).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[40])).await.unwrap().as_deref(), Some(""), "not its seat");
        assert_eq!(voiceof(&mut redis, user).await, Some(format!("{server}/lounge")), "a take that takes nothing forgets nothing");
        assert_eq!(take_field(&mut redis, &server, user, Take::Stale(2_000)).await.unwrap(), None);
        assert_eq!(voiceof(&mut redis, user).await, Some(format!("{server}/lounge")));
        assert_eq!(take_field(&mut redis, &server, user, Take::Seats(&[41])).await.unwrap(), Some(field.clone()));
        assert_eq!(voiceof(&mut redis, user).await, None, "the field and voiceof go in the one script");

        for elsewhere in [format!("{server}/hall"), format!("other-{server}/lounge")] {
            seat(&mut redis, &server, user, &field, &elsewhere).await;
            assert_eq!(take_field(&mut redis, &server, user, Take::Any).await.unwrap(), Some(field.clone()));
            assert_eq!(voiceof(&mut redis, user).await, Some(elsewhere), "voiceof that names another seat stays");
        }
        seat(&mut redis, &server, user, "not json", &format!("{server}/lounge")).await;
        assert_eq!(take_field(&mut redis, &server, user, Take::Any).await.unwrap().as_deref(), Some("not json"));
        assert_eq!(voiceof(&mut redis, user).await, Some(format!("{server}/lounge")), "a field that names no channel forgets nothing");
        let _: i64 = redis::cmd("DEL").arg(voiceof_key(user)).query_async(&mut redis).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn a_leave_that_overlaps_the_next_seat_leaves_that_seat_alone() {
        use crate::auth::tests::{row, test_db};
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let pool = test_db().await;
        let group = format!("vl{}-{}", std::process::id(), rand::random::<u16>());
        let user = row(&pool, &format!("{group}-a"), Some("h")).await;
        sqlx::query("INSERT INTO groups (name, badge, color) VALUES ($1, 'VLG', '#5865f2')").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO channels (server, name, kind) VALUES ($1, 'lounge', 'voice')").bind(&group).execute(&pool).await.unwrap();
        let open = |pool: &sqlx::PgPool| {
            let (pool, group) = (pool.clone(), group.clone());
            async move {
                sqlx::query_scalar::<_, i64>("INSERT INTO voice_sessions (server, channel, user_id) VALUES ($1, 'lounge', $2) RETURNING id")
                    .bind(&group)
                    .bind(user)
                    .fetch_one(&pool)
                    .await
                    .unwrap()
            }
        };
        let is_open = |pool: &sqlx::PgPool, id: i64| {
            let pool = pool.clone();
            async move { sqlx::query_scalar::<_, bool>("SELECT left_at IS NULL FROM voice_sessions WHERE id = $1").bind(id).fetch_one(&pool).await.unwrap() }
        };
        let field = |session: i64, id: u64| json!(Seated { name: "a".into(), channel: "lounge".into(), seat: 0, since: 10, beat: 2_000, session, id: Some(id) }).to_string();
        let told = std::sync::Mutex::new(Vec::new());
        let tell = |left: Value| {
            told.lock().unwrap().push(left);
            std::future::ready(())
        };
        async fn seat(redis: &mut crate::timings::Redis, server: &str, user: Uuid, field: &str) {
            let _: i64 = redis::cmd("HSET").arg(voice_key(server)).arg(user.to_string()).arg(field).query_async(redis).await.unwrap();
            let _: () = redis::cmd("SET").arg(voiceof_key(user)).arg(format!("{server}/lounge")).query_async(redis).await.unwrap();
        }

        let first = open(&pool).await;
        seat(&mut redis, &group, user, &field(first, 41)).await;
        let taken = take_field(&mut redis, &group, user, Take::Seats(&[41])).await.unwrap().expect("its own field");
        let second = open(&pool).await;
        seat(&mut redis, &group, user, &field(second, 42)).await;
        after_take(&mut redis, &pool, &group, user, &taken, tell).await;

        assert!(told.lock().unwrap().is_empty(), "no voice_left after the next seat's voice");
        let voiceof: Option<String> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut redis).await.unwrap();
        assert_eq!(voiceof, Some(format!("{group}/lounge")), "the next seat's voiceof stays");
        assert!(!is_open(&pool, first).await, "the taken seat's session is closed");
        assert!(is_open(&pool, second).await, "the next seat's session stays open");

        assert!(matches!(leave_seat(&mut redis, &pool, &group, user, Take::Seats(&[42]), tell).await, Ok(true)));
        assert_eq!(*told.lock().unwrap(), [json!({ "who": "a", "uid": user, "channel": "lounge" })]);
        assert!(!is_open(&pool, second).await);
        let voiceof: Option<String> = redis::cmd("GET").arg(voiceof_key(user)).query_async(&mut redis).await.unwrap();
        assert_eq!(voiceof, None);

        sqlx::query("DELETE FROM groups WHERE name = $1").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = $1").bind(user).execute(&pool).await.unwrap();
    }

    #[test]
    fn the_sweeps_index_is_no_servers_seat_hash() {
        assert_ne!(SERVERS_KEY, voice_key("servers"));
        assert_eq!(OLD_SERVERS_KEY, voice_key("servers"), "the key it left is one a group can have");
        let tail = SERVERS_KEY.strip_prefix("voice:").unwrap();
        assert!(!crate::valid_name(tail), "no group can be keyed {tail}");
        assert_ne!(SERVERS_KEY, muted_key(tail));
    }

    #[tokio::test]
    #[ignore]
    async fn the_sweep_reads_the_old_index_too_and_a_group_keyed_servers_does_not_stop_it() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let (old, new) = (format!("swo-{}-{}", std::process::id(), rand::random::<u32>()), format!("swn-{}-{}", std::process::id(), rand::random::<u32>()));
        async fn member(redis: &mut crate::timings::Redis, key: &str, server: &str) -> bool {
            redis::cmd("SISMEMBER").arg(key).arg(server).query_async(redis).await.unwrap()
        }
        let _: i64 = redis::cmd("DEL").arg(OLD_SERVERS_KEY).query_async(&mut redis).await.unwrap();
        let _: i64 = redis::cmd("SADD").arg(OLD_SERVERS_KEY).arg(&old).query_async(&mut redis).await.unwrap();
        let _: i64 = redis::cmd("SADD").arg(SERVERS_KEY).arg(&new).arg(&old).query_async(&mut redis).await.unwrap();
        let servers = swept_servers(&mut redis).await.unwrap();
        assert_eq!(servers.iter().filter(|s| **s == old).count(), 1, "named by both, swept once");
        assert!(servers.contains(&new));

        let _: i64 = redis::cmd("HSET").arg(voice_key(&old)).arg("u").arg("{}").query_async(&mut redis).await.unwrap();
        assert_eq!(forget_if_empty(&mut redis, &old).await.unwrap(), 0, "someone is still in");
        assert!(member(&mut redis, OLD_SERVERS_KEY, &old).await);
        let _: i64 = redis::cmd("DEL").arg(voice_key(&old)).query_async(&mut redis).await.unwrap();
        assert_eq!(forget_if_empty(&mut redis, &old).await.unwrap(), 2, "the old set drains with the new");
        assert!(!member(&mut redis, OLD_SERVERS_KEY, &old).await && !member(&mut redis, SERVERS_KEY, &old).await);

        let _: i64 = redis::cmd("DEL").arg(OLD_SERVERS_KEY).query_async(&mut redis).await.unwrap();
        let _: i64 = redis::cmd("HSET").arg(voice_key("servers")).arg("u").arg("{}").query_async(&mut redis).await.unwrap();
        assert!(swept_servers(&mut redis).await.unwrap().contains(&new), "a seat hash at the old key is not an index and not an error");
        assert_eq!(forget_if_empty(&mut redis, &new).await.unwrap(), 1);
        let _: i64 = redis::cmd("DEL").arg(voice_key("servers")).query_async(&mut redis).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn an_order_is_tried_again_while_the_voice_server_is_down() {
        async fn run(tries: usize, answers: &[Asked]) -> (Asked, usize) {
            let asked = std::cell::Cell::new(0);
            let got = insist(tries, &ORDER_BACKOFF, || {
                let n = asked.get();
                asked.set(n + 1);
                std::future::ready(answers[n.min(answers.len() - 1)])
            })
            .await;
            (got, asked.get())
        }
        assert_eq!(run(ORDER_TRIES, &[Asked::Down, Asked::Down, Asked::Done(Some(2))]).await, (Asked::Done(Some(2)), 3));
        assert_eq!(run(ORDER_TRIES, &[Asked::Down]).await, (Asked::Down, ORDER_TRIES), "it gives up");
        assert_eq!(run(ORDER_TRIES, &[Asked::Done(None)]).await, (Asked::Done(None), 1));
        assert_eq!(run(ORDER_TRIES, &[Asked::Refused, Asked::Done(None)]).await, (Asked::Refused, 1), "a 4xx is its answer");
        assert_eq!(run(ORDER_TRIES, &[Asked::Off]).await, (Asked::Off, 1));
        assert_eq!(run(tries_for(false), &[Asked::Down, Asked::Done(None)]).await, (Asked::Down, 1), "nobody seated: asked once");
        assert_eq!(tries_for(true), ORDER_TRIES);
        let started = tokio::time::Instant::now();
        run(ORDER_TRIES, &[Asked::Down]).await;
        assert_eq!(started.elapsed().as_millis(), u128::from(ORDER_BACKOFF.iter().sum::<u64>()));
    }

    #[test]
    fn an_order_that_did_not_arrive_is_an_error_only_for_someone_seated() {
        for lost in [Asked::Down, Asked::Refused] {
            assert!(unreached(lost, true), "{lost:?}");
            assert!(!unreached(lost, false), "a down voice server blocks nothing nobody sits in: {lost:?}");
        }
        for fine in [Asked::Done(Some(1)), Asked::Done(None), Asked::Off] {
            assert!(!unreached(fine, true) && !unreached(fine, false), "{fine:?}");
        }
        assert_eq!(Asked::Done(Some(3)).seats(), Some(3));
        assert_eq!(Asked::Down.seats(), None);
        let refused = no_answer();
        assert_eq!((refused.0, refused.message()), (StatusCode::BAD_GATEWAY, "voice server did not answer"));
    }

    #[tokio::test]
    #[ignore]
    async fn a_mute_the_voice_server_never_heard_is_put_back() {
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let server = format!("unmute-{}-{}", std::process::id(), rand::random::<u32>());
        let user = Uuid::from_u128(7);
        async fn muted(redis: &mut crate::timings::Redis, server: &str, user: Uuid) -> bool {
            redis::cmd("SISMEMBER").arg(muted_key(server)).arg(user.to_string()).query_async(redis).await.unwrap()
        }
        assert!(set_muted(&mut redis, &server, user, true).await.unwrap());
        assert!(!set_muted(&mut redis, &server, user, true).await.unwrap(), "already muted: nothing to undo");
        assert!(muted(&mut redis, &server, user).await);
        assert!(set_muted(&mut redis, &server, user, false).await.unwrap());
        assert!(!muted(&mut redis, &server, user).await);
        assert!(!set_muted(&mut redis, &server, user, false).await.unwrap());
    }

    #[test]
    fn an_attached_may_say_the_seat_is_muted() {
        let user = Uuid::from_u128(7);
        let old: AttachedBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "channel": "lounge", "seat": 2, "id": 41 })).unwrap();
        assert_eq!(old.muted, None, "an older voice server does not say");
        let new: AttachedBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "channel": "lounge", "seat": 2, "id": 41, "muted": true })).unwrap();
        assert_eq!(new.muted, Some(true));
        let not: AttachedBody = serde_json::from_value(json!({ "user_id": user, "server": "g", "channel": "lounge", "seat": 2, "muted": false })).unwrap();
        assert_eq!(not.muted, Some(false));
    }

    #[test]
    fn in_voice_elsewhere_and_refusals_that_unseat() {
        assert_eq!(elsewhere(Some("g/lounge"), "g/lounge"), None);
        assert_eq!(elsewhere(Some("g/lounge"), "g/back"), Some("g/lounge"));
        assert_eq!(elsewhere(Some("h/lounge"), "g/lounge"), Some("h/lounge"));
        assert_eq!(elsewhere(None, "g/lounge"), None);
        assert!(unwelcome(StatusCode::FORBIDDEN) && unwelcome(StatusCode::NOT_FOUND));
        for transient in [StatusCode::BAD_REQUEST, StatusCode::CONFLICT, StatusCode::INTERNAL_SERVER_ERROR, StatusCode::SERVICE_UNAVAILABLE] {
            assert!(!unwelcome(transient), "{transient}");
        }
    }

    #[test]
    fn a_seated_field_counts_and_beats() {
        let s = Seated { name: "a".into(), channel: "lounge".into(), seat: 3, since: 10, beat: 20, session: 5, id: None };
        let field = json!(s).to_string();
        assert!(!field.contains("\"id\""), "an older voice server names no seat, and none is kept");
        assert_eq!(beat_of(&field), Some(20));
        let mut f = HashMap::new();
        f.insert(Uuid::from_u128(2).to_string(), field);
        assert_eq!(others_in(&f, "lounge", Uuid::from_u128(1)), 1);
    }
}
