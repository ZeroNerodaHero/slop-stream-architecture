use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::chat::{ChatMode, Chatter, StandingPush};
use crate::{ApiError, ApiResult, AppState};

const MAX_STREAM_JANNIES: i64 = 20;
const MAX_SITE_JANNIES: i64 = 50;
const ACTIONS_PER_MINUTE: i64 = 30;
const MIN_TIMEOUT_SECS: i64 = 10;
const MAX_TIMEOUT_SECS: i64 = 7 * 86400;
const LOG_ROWS: i64 = 100;
const MAX_REASON_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Rank {
    Nobody,
    StreamJanny,
    SiteJanny,
    Owner,
    Admin,
}

impl Rank {
    pub(crate) fn of(admin: bool, owner: bool, site: bool, stream: bool) -> Rank {
        if admin {
            Rank::Admin
        } else if owner {
            Rank::Owner
        } else if site {
            Rank::SiteJanny
        } else if stream {
            Rank::StreamJanny
        } else {
            Rank::Nobody
        }
    }

    pub(crate) fn moderates(self) -> bool {
        self >= Rank::StreamJanny
    }

    fn word(self) -> &'static str {
        match self {
            Rank::Nobody => "nobody",
            Rank::StreamJanny => "stream janny",
            Rank::SiteJanny => "site janny",
            Rank::Owner => "streamer",
            Rank::Admin => "admin",
        }
    }
}

pub(crate) fn may_act(actor: Rank, target: Rank) -> bool {
    actor.moderates() && actor > target
}

pub(crate) struct Stream {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) owner: Option<Uuid>,
}

pub(crate) async fn stream(db: &PgPool, name: &str) -> Result<Option<Stream>, sqlx::Error> {
    let row: Option<(Uuid, bool)> = sqlx::query_as("SELECT id, password_hash IS NOT NULL FROM streamers WHERE name = $1").bind(name).fetch_optional(db).await?;
    Ok(row.map(|(id, claimed)| Stream { id, name: name.to_owned(), owner: claimed.then_some(id) }))
}

pub(crate) async fn rank_on(db: &PgPool, admins: &[Uuid], stream: &Stream, user: Uuid) -> Result<Rank, sqlx::Error> {
    if admins.contains(&user) {
        return Ok(Rank::Admin);
    }
    if stream.owner == Some(user) {
        return Ok(Rank::Owner);
    }
    let (site, mine): (bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM site_jannies WHERE user_id = $1),
                EXISTS (SELECT 1 FROM stream_jannies WHERE stream_id = $2 AND user_id = $1)",
    )
    .bind(user)
    .bind(stream.id)
    .fetch_one(db)
    .await?;
    Ok(Rank::of(false, false, site, mine))
}

pub(crate) async fn can_moderate(s: &AppState, name: &str, me: Option<&Account>) -> Result<bool, sqlx::Error> {
    let Some(me) = me else { return Ok(false) };
    let Some(stream) = stream(&s.db, name).await? else { return Ok(s.admins.iter().any(|a| a.id == me.id)) };
    Ok(rank_on(&s.db, &admin_ids(s), &stream, me.id).await?.moderates())
}

fn admin_ids(s: &AppState) -> Vec<Uuid> {
    s.admins.iter().map(|a| a.id).collect()
}

fn is_admin(s: &AppState, me: &Account) -> bool {
    s.admins.iter().any(|a| a.id == me.id)
}

fn login() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "not logged in")
}

fn no_power() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "you can't do that here")
}

fn outranked(target: Rank) -> ApiError {
    match target {
        Rank::Owner => ApiError::new(StatusCode::FORBIDDEN, "the streamer can't be moderated in their own chat"),
        _ => ApiError::new(StatusCode::FORBIDDEN, format!("you can't moderate a {}", target.word())),
    }
}

fn stream_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim().to_lowercase();
    if crate::valid_name(&name) {
        Ok(name)
    } else {
        Err(ApiError::bad_name())
    }
}

async fn the_stream(db: &PgPool, raw: &str) -> Result<Stream, ApiError> {
    let name = stream_name(raw)?;
    stream(db, &name).await?.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such stream"))
}

async fn moderator(s: &AppState, me: Option<Account>, stream: &Stream) -> Result<(Account, Rank), ApiError> {
    let me = me.ok_or_else(login)?;
    let rank = rank_on(&s.db, &admin_ids(s), stream, me.id).await?;
    if !rank.moderates() {
        return Err(no_power());
    }
    Ok((me, rank))
}

async fn owner_or_admin(s: &AppState, me: Option<Account>, stream: &Stream) -> Result<Account, ApiError> {
    let me = me.ok_or_else(login)?;
    if stream.owner == Some(me.id) || is_admin(s, &me) {
        return Ok(me);
    }
    Err(no_power())
}

async fn paced(s: &AppState, me: &Account) -> Result<(), ApiError> {
    crate::auth::limit(s, &format!("rl:janny:{}", me.id), 60, ACTIONS_PER_MINUTE, "slow down: too many moderation actions").await
}

async fn account(s: &AppState, raw: &str) -> Result<Account, ApiError> {
    let name = stream_name(raw)?;
    if name.starts_with(&s.dummy_prefix) {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such account"));
    }
    let id: Option<Uuid> = sqlx::query_scalar("SELECT id FROM streamers WHERE name = $1 AND password_hash IS NOT NULL").bind(&name).fetch_optional(&s.db).await?;
    id.map(|id| Account { id, name }).ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such account"))
}

#[allow(clippy::too_many_arguments)]
async fn log_action(db: &PgPool, stream: &Stream, actor: &Account, action: &str, (target, guest): (Option<Uuid>, Option<&str>), target_name: &str, line_id: Option<&str>, snapshot: Option<Value>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO mod_log (stream_id, actor_id, actor_name, action, target_id, target_name, line_id, snapshot, target_guest)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(stream.id)
    .bind(actor.id)
    .bind(&actor.name)
    .bind(action)
    .bind(target)
    .bind(target_name)
    .bind(line_id)
    .bind(snapshot)
    .bind(guest)
    .execute(db)
    .await?;
    Ok(())
}

fn said_by(speaker: Option<Uuid>, streamer: bool, owner: Option<Uuid>, me: Uuid) -> bool {
    speaker == Some(me) || (streamer && owner == Some(me))
}

async fn delete_line(State(s): State<AppState>, Path((name, id)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let me = me.ok_or_else(login)?;
    let mut r = s.redis.clone();
    let Some(line) = crate::history::line_at(&s.db, &mut r, &stream.name, &id).await? else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE));
    };
    let speaker = line.user_id.filter(|_| line.verified);
    if !said_by(speaker, line.streamer, stream.owner, me.id) {
        let rank = rank_on(&s.db, &admin_ids(&s), &stream, me.id).await?;
        if !rank.moderates() {
            return Err(no_power());
        }
        let target = if line.streamer {
            Rank::Owner
        } else {
            match speaker {
                Some(user) => rank_on(&s.db, &admin_ids(&s), &stream, user).await?,
                None => Rank::Nobody,
            }
        };
        if !may_act(rank, target) {
            return Err(outranked(target));
        }
    }
    paced(&s, &me).await?;
    let snapshot = serde_json::to_value(&line).ok();
    log_action(&s.db, &stream, &me, "delete", (line.user_id.filter(|_| line.verified), line.guest.as_deref()), &line.from, Some(&line.id), snapshot).await?;
    crate::chat::remove_line(&s.db, &mut r, &stream.name, &line.id).await?;
    log::info!("{}: deleted {}'s line {} in {}", me.name, line.from, line.id, stream.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn hide_embed(State(s): State<AppState>, Path((name, id)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let me = me.ok_or_else(login)?;
    let mut r = s.redis.clone();
    let Some(line) = crate::history::line_at(&s.db, &mut r, &stream.name, &id).await? else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE));
    };
    let speaker = line.user_id.filter(|_| line.verified);
    let own = speaker == Some(me.id);
    if !own {
        let (_, rank) = moderator(&s, Some(me.clone()), &stream).await?;
        let target = if line.streamer && stream.owner != Some(me.id) {
            Rank::Owner
        } else {
            match speaker {
                Some(user) => rank_on(&s.db, &admin_ids(&s), &stream, user).await?,
                None => Rank::Nobody,
            }
        };
        if !may_act(rank, target) {
            return Err(outranked(target));
        }
    }
    paced(&s, &me).await?;
    crate::unfurl::hide_line(&s.db, &mut r, &stream.name, &line.id).await?;
    log::info!("{}: hid the embed on {}'s line {} in {}", me.name, line.from, line.id, stream.name);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct BanIn {
    #[serde(default)]
    name: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    guest: Option<String>,
}

#[derive(Deserialize)]
struct TimeoutIn {
    #[serde(default)]
    name: String,
    seconds: i64,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    guest: Option<String>,
}

#[derive(Deserialize)]
struct AdjustIn {
    #[serde(default)]
    name: String,
    seconds: i64,
    #[serde(default)]
    guest: Option<String>,
}

fn adjustment(seconds: i64) -> Result<i64, ApiError> {
    if seconds == 0 || seconds.abs() > MAX_TIMEOUT_SECS {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "change a timeout by up to a week either way"));
    }
    Ok(seconds)
}

pub(crate) fn reason_of(raw: &str) -> String {
    crate::chat::clean_text(raw).chars().take(MAX_REASON_CHARS).collect()
}

fn account_chatter(user: Uuid) -> Chatter {
    Chatter { user: Some(user), ..Chatter::default() }
}

async fn guest_chatter(db: &PgPool, guest: &str) -> Chatter {
    let ip_hash = crate::guests::known(db, guest).await.ok().flatten().and_then(|(_, hash)| hash);
    Chatter { user: None, guest: Some(guest.to_owned()), ip_hash }
}

pub(crate) async fn standing_push(db: &PgPool, stream: &Stream, to: Chatter) -> Result<StandingPush, sqlx::Error> {
    let is = crate::chat::standing_of(db, &stream.name, &to).await?;
    Ok(StandingPush { to, is })
}

async fn tell(s: &AppState, stream: &Stream, to: Chatter) {
    let push = match standing_push(&s.db, stream, to).await {
        Ok(push) => push,
        Err(e) => {
            log::warn!("{}: cannot read a standing to push: {e}", stream.name);
            return;
        }
    };
    if let Err(e) = crate::chat::publish_standing(&mut s.redis.clone(), &stream.name, &push).await {
        log::warn!("{}: cannot push a standing: {}", stream.name, e.message());
    }
}

struct GuestTarget {
    id: String,
    nick: String,
    ip_hash: Option<String>,
}

async fn guest_target(db: &PgPool, rank: Rank, raw: &str) -> Result<GuestTarget, ApiError> {
    let id = raw.trim();
    let Some((nick, ip_hash)) = crate::guests::known(db, id).await? else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such guest"));
    };
    if !may_act(rank, Rank::Nobody) {
        return Err(outranked(Rank::Nobody));
    }
    Ok(GuestTarget { id: id.to_owned(), nick, ip_hash })
}

pub(crate) async fn ban_guest(db: &PgPool, stream: &Stream, me: &Account, rank: Rank, guest: &str, reason: &str) -> Result<String, ApiError> {
    let target = guest_target(db, rank, guest).await?;
    sqlx::query(
        "INSERT INTO stream_guest_bans (stream_id, guest_id, ip_hash, nick, by_id, reason) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (stream_id, guest_id) DO UPDATE SET ip_hash = EXCLUDED.ip_hash, nick = EXCLUDED.nick, by_id = EXCLUDED.by_id, reason = EXCLUDED.reason, banned_at = now()",
    )
    .bind(stream.id)
    .bind(&target.id)
    .bind(&target.ip_hash)
    .bind(&target.nick)
    .bind(me.id)
    .bind(reason)
    .execute(db)
    .await?;
    log_action(db, stream, me, "ban", (None, Some(&target.id)), &target.nick, None, (!reason.is_empty()).then(|| json!({ "reason": reason }))).await?;
    Ok(target.nick)
}

pub(crate) async fn unban_guest(db: &PgPool, stream: &Stream, me: &Account, guest: &str) -> Result<Option<String>, ApiError> {
    let nick: Option<String> = sqlx::query_scalar("DELETE FROM stream_guest_bans WHERE stream_id = $1 AND guest_id = $2 RETURNING nick").bind(stream.id).bind(guest).fetch_optional(db).await?;
    if let Some(nick) = &nick {
        log_action(db, stream, me, "unban", (None, Some(guest)), nick, None, None).await?;
    }
    Ok(nick)
}

fn timeout_note(seconds: i64, reason: &str) -> Value {
    if reason.is_empty() {
        json!({ "seconds": seconds })
    } else {
        json!({ "seconds": seconds, "reason": reason })
    }
}

pub(crate) async fn timeout_guest(db: &PgPool, stream: &Stream, me: &Account, rank: Rank, guest: &str, seconds: i64, reason: &str) -> Result<String, ApiError> {
    let target = guest_target(db, rank, guest).await?;
    let reason = reason_of(reason);
    sqlx::query("DELETE FROM stream_guest_timeouts WHERE stream_id = $1 AND until < now()").bind(stream.id).execute(db).await?;
    sqlx::query(
        "INSERT INTO stream_guest_timeouts (stream_id, guest_id, ip_hash, nick, until, by_id, reason) VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6, $7)
         ON CONFLICT (stream_id, guest_id) DO UPDATE SET ip_hash = EXCLUDED.ip_hash, nick = EXCLUDED.nick, until = EXCLUDED.until, by_id = EXCLUDED.by_id,
                                                         reason = EXCLUDED.reason, timed_at = now()",
    )
    .bind(stream.id)
    .bind(&target.id)
    .bind(&target.ip_hash)
    .bind(&target.nick)
    .bind(seconds as f64)
    .bind(me.id)
    .bind(&reason)
    .execute(db)
    .await?;
    log_action(db, stream, me, "timeout", (None, Some(&target.id)), &target.nick, None, Some(timeout_note(seconds, &reason))).await?;
    Ok(target.nick)
}

pub(crate) async fn timeout_account(db: &PgPool, stream: &Stream, me: &Account, target: &Account, seconds: i64, reason: &str) -> Result<(), ApiError> {
    let reason = reason_of(reason);
    sqlx::query("DELETE FROM stream_timeouts WHERE stream_id = $1 AND until < now()").bind(stream.id).execute(db).await?;
    sqlx::query(
        "INSERT INTO stream_timeouts (stream_id, user_id, until, by_id, reason) VALUES ($1, $2, now() + make_interval(secs => $3), $4, $5)
         ON CONFLICT (stream_id, user_id) DO UPDATE SET until = EXCLUDED.until, by_id = EXCLUDED.by_id, reason = EXCLUDED.reason, timed_at = now()",
    )
    .bind(stream.id)
    .bind(target.id)
    .bind(seconds as f64)
    .bind(me.id)
    .bind(&reason)
    .execute(db)
    .await?;
    log_action(db, stream, me, "timeout", (Some(target.id), None), &target.name, None, Some(timeout_note(seconds, &reason))).await?;
    Ok(())
}

pub(crate) async fn lift_guest_timeout(db: &PgPool, stream: &Stream, me: &Account, guest: &str) -> Result<Option<String>, ApiError> {
    let nick: Option<String> = sqlx::query_scalar("DELETE FROM stream_guest_timeouts WHERE stream_id = $1 AND guest_id = $2 AND until > now() RETURNING nick")
        .bind(stream.id)
        .bind(guest)
        .fetch_optional(db)
        .await?;
    if let Some(nick) = &nick {
        log_action(db, stream, me, "untimeout", (None, Some(guest)), nick, None, None).await?;
    }
    Ok(nick)
}

fn not_timed_out() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "they are not timed out")
}

fn adjust_note(left: f64, by: i64) -> Value {
    json!({ "seconds": left.ceil() as i64, "change": by })
}

pub(crate) async fn adjust_account_timeout(db: &PgPool, stream: &Stream, me: &Account, target: &Account, by: i64) -> Result<Option<i64>, ApiError> {
    let left: Option<f64> = sqlx::query_scalar(
        "UPDATE stream_timeouts SET until = LEAST(until + make_interval(secs => $3), now() + make_interval(secs => $4))
         WHERE stream_id = $1 AND user_id = $2 AND until > now() RETURNING EXTRACT(EPOCH FROM until - now())::float8",
    )
    .bind(stream.id)
    .bind(target.id)
    .bind(by as f64)
    .bind(MAX_TIMEOUT_SECS as f64)
    .fetch_optional(db)
    .await?;
    let Some(left) = left else { return Err(not_timed_out()) };
    if left <= 0.0 {
        sqlx::query("DELETE FROM stream_timeouts WHERE stream_id = $1 AND user_id = $2").bind(stream.id).bind(target.id).execute(db).await?;
        log_action(db, stream, me, "untimeout", (Some(target.id), None), &target.name, None, None).await?;
        return Ok(None);
    }
    log_action(db, stream, me, "timeout", (Some(target.id), None), &target.name, None, Some(adjust_note(left, by))).await?;
    Ok(Some(left.ceil() as i64))
}

pub(crate) async fn adjust_guest_timeout(db: &PgPool, stream: &Stream, me: &Account, rank: Rank, guest: &str, by: i64) -> Result<(String, Option<i64>), ApiError> {
    let target = guest_target(db, rank, guest).await?;
    let left: Option<f64> = sqlx::query_scalar(
        "UPDATE stream_guest_timeouts SET until = LEAST(until + make_interval(secs => $3), now() + make_interval(secs => $4))
         WHERE stream_id = $1 AND guest_id = $2 AND until > now() RETURNING EXTRACT(EPOCH FROM until - now())::float8",
    )
    .bind(stream.id)
    .bind(&target.id)
    .bind(by as f64)
    .bind(MAX_TIMEOUT_SECS as f64)
    .fetch_optional(db)
    .await?;
    let Some(left) = left else { return Err(not_timed_out()) };
    if left <= 0.0 {
        sqlx::query("DELETE FROM stream_guest_timeouts WHERE stream_id = $1 AND guest_id = $2").bind(stream.id).bind(&target.id).execute(db).await?;
        log_action(db, stream, me, "untimeout", (None, Some(&target.id)), &target.nick, None, None).await?;
        return Ok((target.nick, None));
    }
    log_action(db, stream, me, "timeout", (None, Some(&target.id)), &target.nick, None, Some(adjust_note(left, by))).await?;
    Ok((target.nick, Some(left.ceil() as i64)))
}

async fn target(s: &AppState, stream: &Stream, me: &Account, rank: Rank, raw: &str) -> Result<Account, ApiError> {
    let target = account(s, raw).await?;
    if target.id == me.id {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "not yourself"));
    }
    let theirs = rank_on(&s.db, &admin_ids(s), stream, target.id).await?;
    if !may_act(rank, theirs) {
        return Err(outranked(theirs));
    }
    Ok(target)
}

async fn ban(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me, body: Result<Json<BanIn>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let Json(body) = body?;
    let stream = the_stream(&s.db, &name).await?;
    let (me, rank) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    let reason = reason_of(&body.reason);
    if let Some(guest) = body.guest.as_deref() {
        let nick = ban_guest(&s.db, &stream, &me, rank, guest, &reason).await?;
        tell(&s, &stream, guest_chatter(&s.db, guest.trim()).await).await;
        log::info!("{}: banned the guest {} from {}'s chat", me.name, nick, stream.name);
        return Ok(StatusCode::NO_CONTENT);
    }
    let target = target(&s, &stream, &me, rank, &body.name).await?;
    sqlx::query(
        "INSERT INTO stream_bans (stream_id, user_id, by_id, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (stream_id, user_id) DO UPDATE SET by_id = EXCLUDED.by_id, reason = EXCLUDED.reason, banned_at = now()",
    )
    .bind(stream.id)
    .bind(target.id)
    .bind(me.id)
    .bind(&reason)
    .execute(&s.db)
    .await?;
    log_action(&s.db, &stream, &me, "ban", (Some(target.id), None), &target.name, None, (!reason.is_empty()).then(|| json!({ "reason": reason }))).await?;
    tell(&s, &stream, account_chatter(target.id)).await;
    log::info!("{}: banned {} from {}'s chat", me.name, target.name, stream.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn unban(State(s): State<AppState>, Path((name, user)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let (me, _) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    let target = account(&s, &user).await?;
    let lifted = sqlx::query("DELETE FROM stream_bans WHERE stream_id = $1 AND user_id = $2").bind(stream.id).bind(target.id).execute(&s.db).await?;
    if lifted.rows_affected() > 0 {
        log_action(&s.db, &stream, &me, "unban", (Some(target.id), None), &target.name, None, None).await?;
        tell(&s, &stream, account_chatter(target.id)).await;
        log::info!("{}: lifted {}'s ban from {}'s chat", me.name, target.name, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn timeout(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me, body: Result<Json<TimeoutIn>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let Json(body) = body?;
    if !(MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS).contains(&body.seconds) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("time out: {MIN_TIMEOUT_SECS} seconds to a week")));
    }
    let stream = the_stream(&s.db, &name).await?;
    let (me, rank) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    if let Some(guest) = body.guest.as_deref() {
        let nick = timeout_guest(&s.db, &stream, &me, rank, guest, body.seconds, &body.reason).await?;
        tell(&s, &stream, guest_chatter(&s.db, guest.trim()).await).await;
        log::info!("{}: timed the guest {} out of {}'s chat for {}s", me.name, nick, stream.name, body.seconds);
        return Ok(StatusCode::NO_CONTENT);
    }
    let target = target(&s, &stream, &me, rank, &body.name).await?;
    timeout_account(&s.db, &stream, &me, &target, body.seconds, &body.reason).await?;
    tell(&s, &stream, account_chatter(target.id)).await;
    log::info!("{}: timed {} out of {}'s chat for {}s", me.name, target.name, stream.name, body.seconds);
    Ok(StatusCode::NO_CONTENT)
}

async fn adjust_timeout(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me, body: Result<Json<AdjustIn>, JsonRejection>) -> ApiResult {
    let Json(body) = body?;
    let by = adjustment(body.seconds)?;
    let stream = the_stream(&s.db, &name).await?;
    let (me, rank) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    if let Some(guest) = body.guest.as_deref() {
        let guest = guest.trim();
        let (nick, left) = adjust_guest_timeout(&s.db, &stream, &me, rank, guest, by).await?;
        tell(&s, &stream, guest_chatter(&s.db, guest).await).await;
        log::info!("{}: moved the guest {}'s timeout in {}'s chat by {}s", me.name, nick, stream.name, by);
        return Ok(Json(json!({ "left": left })));
    }
    let target = target(&s, &stream, &me, rank, &body.name).await?;
    let left = adjust_account_timeout(&s.db, &stream, &me, &target, by).await?;
    tell(&s, &stream, account_chatter(target.id)).await;
    log::info!("{}: moved {}'s timeout in {}'s chat by {}s", me.name, target.name, stream.name, by);
    Ok(Json(json!({ "left": left })))
}

async fn lift_timeout(State(s): State<AppState>, Path((name, user)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let (me, _) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    let target = account(&s, &user).await?;
    let lifted = sqlx::query("DELETE FROM stream_timeouts WHERE stream_id = $1 AND user_id = $2 AND until > now()")
        .bind(stream.id)
        .bind(target.id)
        .execute(&s.db)
        .await?;
    if lifted.rows_affected() > 0 {
        log_action(&s.db, &stream, &me, "untimeout", (Some(target.id), None), &target.name, None, None).await?;
        tell(&s, &stream, account_chatter(target.id)).await;
        log::info!("{}: lifted {}'s timeout in {}'s chat", me.name, target.name, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn unban_guest_route(State(s): State<AppState>, Path((name, guest)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let (me, _) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    if let Some(nick) = unban_guest(&s.db, &stream, &me, &guest).await? {
        tell(&s, &stream, guest_chatter(&s.db, &guest).await).await;
        log::info!("{}: lifted the guest {}'s ban from {}'s chat", me.name, nick, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn lift_guest_timeout_route(State(s): State<AppState>, Path((name, guest)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let (me, _) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    if let Some(nick) = lift_guest_timeout(&s.db, &stream, &me, &guest).await? {
        tell(&s, &stream, guest_chatter(&s.db, &guest).await).await;
        log::info!("{}: lifted the guest {}'s timeout in {}'s chat", me.name, nick, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

type At = chrono::DateTime<chrono::Utc>;

pub(crate) async fn bans_of(db: &PgPool, stream: &Stream) -> Result<Value, sqlx::Error> {
    let accounts: Vec<(String, Option<String>, String, At)> = sqlx::query_as(
        "SELECT u.name, b2.name, b.reason, b.banned_at FROM stream_bans b
         JOIN streamers u ON u.id = b.user_id LEFT JOIN streamers b2 ON b2.id = b.by_id
         WHERE b.stream_id = $1 ORDER BY b.banned_at DESC LIMIT 500",
    )
    .bind(stream.id)
    .fetch_all(db)
    .await?;
    type GuestBanRow = (String, String, Option<String>, String, At, Option<At>);
    let guests: Vec<GuestBanRow> = sqlx::query_as(
        "SELECT b.guest_id, b.nick, b2.name, b.reason, b.banned_at,
                CASE WHEN b.ip_hash IS NOT NULL AND b.banned_at > now() - make_interval(secs => $2) THEN b.banned_at + make_interval(secs => $2) END
         FROM stream_guest_bans b
         LEFT JOIN streamers b2 ON b2.id = b.by_id
         WHERE b.stream_id = $1 ORDER BY b.banned_at DESC LIMIT 500",
    )
    .bind(stream.id)
    .bind(crate::chat::IP_BAN_SECS as f64)
    .fetch_all(db)
    .await?;
    let account_timeouts: Vec<(String, Option<String>, At, String, At)> = sqlx::query_as(
        "SELECT u.name, b2.name, t.until, t.reason, t.timed_at FROM stream_timeouts t
         JOIN streamers u ON u.id = t.user_id LEFT JOIN streamers b2 ON b2.id = t.by_id
         WHERE t.stream_id = $1 AND t.until > now() ORDER BY t.until DESC LIMIT 500",
    )
    .bind(stream.id)
    .fetch_all(db)
    .await?;
    let guest_timeouts: Vec<(String, String, Option<String>, At, String, At)> = sqlx::query_as(
        "SELECT t.guest_id, t.nick, b2.name, t.until, t.reason, t.timed_at FROM stream_guest_timeouts t
         LEFT JOIN streamers b2 ON b2.id = t.by_id
         WHERE t.stream_id = $1 AND t.until > now() ORDER BY t.until DESC LIMIT 500",
    )
    .bind(stream.id)
    .fetch_all(db)
    .await?;
    let mut bans: Vec<(At, Value)> = accounts.into_iter().map(|(name, by, reason, at)| (at, json!({ "kind": "ban", "name": name, "by": by, "reason": reason, "at": at }))).collect();
    bans.extend(guests.into_iter().map(|(guest, nick, by, reason, at, ends)| {
        let kind = if ends.is_some() { "ip ban" } else { "ban" };
        (at, json!({ "kind": kind, "name": nick, "guest": guest, "by": by, "reason": reason, "at": at, "ends": ends }))
    }));
    bans.sort_by(|a, b| b.0.cmp(&a.0));
    let mut timeouts: Vec<(At, Value)> = account_timeouts
        .into_iter()
        .map(|(name, by, until, reason, at)| (until, json!({ "kind": "timeout", "name": name, "by": by, "until": until, "reason": reason, "at": at })))
        .collect();
    timeouts.extend(
        guest_timeouts
            .into_iter()
            .map(|(guest, nick, by, until, reason, at)| (until, json!({ "kind": "timeout", "name": nick, "guest": guest, "by": by, "until": until, "reason": reason, "at": at }))),
    );
    timeouts.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(json!({
        "bans": bans.into_iter().map(|(_, ban)| ban).collect::<Vec<_>>(),
        "timeouts": timeouts.into_iter().map(|(_, timeout)| timeout).collect::<Vec<_>>(),
    }))
}

async fn list_bans(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me) -> ApiResult {
    let stream = the_stream(&s.db, &name).await?;
    moderator(&s, me, &stream).await?;
    Ok(Json(bans_of(&s.db, &stream).await?))
}

pub(crate) async fn log_of(db: &PgPool, stream: &Stream) -> Result<Value, sqlx::Error> {
    type Row = (At, String, String, String, Option<String>, Option<Value>, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT l.at, COALESCE(a.name, l.actor_name), l.action, COALESCE(t.name, l.target_name), l.line_id, l.snapshot, l.target_guest
         FROM mod_log l LEFT JOIN streamers a ON a.id = l.actor_id LEFT JOIN streamers t ON t.id = l.target_id
         WHERE l.stream_id = $1 ORDER BY l.at DESC, l.id DESC LIMIT $2",
    )
    .bind(stream.id)
    .bind(LOG_ROWS)
    .fetch_all(db)
    .await?;
    Ok(Value::Array(
        rows.into_iter()
            .map(|(at, actor, action, target, line_id, snapshot, guest)| {
                let mut entry = json!({ "at": at, "actor": actor, "action": action, "target": target, "line_id": line_id, "snapshot": snapshot });
                if let Some(guest) = guest {
                    entry["guest"] = json!(guest);
                }
                entry
            })
            .collect(),
    ))
}

async fn mod_log(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me) -> ApiResult {
    let stream = the_stream(&s.db, &name).await?;
    moderator(&s, me, &stream).await?;
    Ok(Json(log_of(&s.db, &stream).await?))
}

#[derive(Deserialize)]
struct ChatModeIn {
    mode: String,
}

pub(crate) async fn set_chat_mode(db: &PgPool, admins: &[Uuid], stream: &Stream, me: &Account, raw: &str) -> Result<ChatMode, ApiError> {
    let mode = ChatMode::parse(raw.trim()).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "chat mode: everyone, accounts, followers or followers_1h"))?;
    if !rank_on(db, admins, stream, me.id).await?.moderates() {
        return Err(no_power());
    }
    let changed = sqlx::query("UPDATE streamers SET chat_mode = $2 WHERE id = $1 AND chat_mode <> $2").bind(stream.id).bind(mode.word()).execute(db).await?;
    if changed.rows_affected() > 0 {
        log_action(db, stream, me, "chat mode", (None, None), mode.word(), None, None).await?;
    }
    Ok(mode)
}

async fn get_chat_mode(State(s): State<AppState>, Path(name): Path<String>) -> ApiResult {
    let stream = the_stream(&s.db, &name).await?;
    Ok(Json(json!({ "mode": crate::chat::chat_mode_of(&s.db, &stream.name).await? })))
}

async fn put_chat_mode(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me, body: Result<Json<ChatModeIn>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let Json(body) = body?;
    let stream = the_stream(&s.db, &name).await?;
    let (me, _) = moderator(&s, me, &stream).await?;
    paced(&s, &me).await?;
    let mode = set_chat_mode(&s.db, &admin_ids(&s), &stream, &me, &body.mode).await?;
    crate::chat::publish_mode(&mut s.redis.clone(), &stream.name, mode).await?;
    log::info!("{}: {}'s chat is {} now", me.name, stream.name, mode.word());
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct NameIn {
    name: String,
}

type JannyRow = (String, chrono::DateTime<chrono::Utc>);

fn jannies_json(rows: Vec<JannyRow>) -> Value {
    Value::Array(rows.into_iter().map(|(name, at)| json!({ "name": name, "added_at": at })).collect())
}

async fn list_stream_jannies(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me) -> ApiResult {
    let stream = the_stream(&s.db, &name).await?;
    owner_or_admin(&s, me, &stream).await?;
    let rows: Vec<JannyRow> = sqlx::query_as(
        "SELECT u.name, j.added_at FROM stream_jannies j JOIN streamers u ON u.id = j.user_id WHERE j.stream_id = $1 ORDER BY j.added_at",
    )
    .bind(stream.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(jannies_json(rows)))
}

async fn add_stream_janny(State(s): State<AppState>, Path(name): Path<String>, Me(me): Me, body: Result<Json<NameIn>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let Json(body) = body?;
    let stream = the_stream(&s.db, &name).await?;
    let me = owner_or_admin(&s, me, &stream).await?;
    let janny = account(&s, &body.name).await?;
    if Some(janny.id) == stream.owner {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "the streamer is already the boss of their chat"));
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM stream_jannies WHERE stream_id = $1").bind(stream.id).fetch_one(&s.db).await?;
    if count >= MAX_STREAM_JANNIES {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("{MAX_STREAM_JANNIES} jannies at most")));
    }
    let added = sqlx::query("INSERT INTO stream_jannies (stream_id, user_id, by_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
        .bind(stream.id)
        .bind(janny.id)
        .bind(me.id)
        .execute(&s.db)
        .await?;
    if added.rows_affected() > 0 {
        log_action(&s.db, &stream, &me, "janny", (Some(janny.id), None), &janny.name, None, None).await?;
        log::info!("{}: made {} a janny of {}", me.name, janny.name, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_stream_janny(State(s): State<AppState>, Path((name, user)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let stream = the_stream(&s.db, &name).await?;
    let me = owner_or_admin(&s, me, &stream).await?;
    let janny = account(&s, &user).await?;
    let gone = sqlx::query("DELETE FROM stream_jannies WHERE stream_id = $1 AND user_id = $2").bind(stream.id).bind(janny.id).execute(&s.db).await?;
    if gone.rows_affected() > 0 {
        log_action(&s.db, &stream, &me, "unjanny", (Some(janny.id), None), &janny.name, None, None).await?;
        log::info!("{}: {} is no janny of {} any more", me.name, janny.name, stream.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

fn admin_only(s: &AppState, me: Option<Account>) -> Result<Account, ApiError> {
    let me = me.ok_or_else(login)?;
    if !is_admin(s, &me) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "admins only"));
    }
    Ok(me)
}

async fn list_site_jannies(State(s): State<AppState>, Me(me): Me) -> ApiResult {
    admin_only(&s, me)?;
    let rows: Vec<JannyRow> = sqlx::query_as("SELECT u.name, j.added_at FROM site_jannies j JOIN streamers u ON u.id = j.user_id ORDER BY j.added_at")
        .fetch_all(&s.db)
        .await?;
    Ok(Json(jannies_json(rows)))
}

async fn add_site_janny(State(s): State<AppState>, Me(me): Me, body: Result<Json<NameIn>, JsonRejection>) -> Result<StatusCode, ApiError> {
    let Json(body) = body?;
    let me = admin_only(&s, me)?;
    let janny = account(&s, &body.name).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM site_jannies").fetch_one(&s.db).await?;
    if count >= MAX_SITE_JANNIES {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("{MAX_SITE_JANNIES} site jannies at most")));
    }
    sqlx::query("INSERT INTO site_jannies (user_id, by_id) VALUES ($1, $2) ON CONFLICT DO NOTHING").bind(janny.id).bind(me.id).execute(&s.db).await?;
    log::info!("{}: made {} a site janny", me.name, janny.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_site_janny(State(s): State<AppState>, Path(user): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = admin_only(&s, me)?;
    let janny = account(&s, &user).await?;
    sqlx::query("DELETE FROM site_jannies WHERE user_id = $1").bind(janny.id).execute(&s.db).await?;
    log::info!("{}: {} is no site janny any more", me.name, janny.name);
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/streams/{name}/chat/{id}", delete(delete_line))
        .route("/api/streams/{name}/chat/{id}/embed/hide", axum::routing::post(hide_embed))
        .route("/api/streams/{name}/bans", get(list_bans).post(ban))
        .route("/api/streams/{name}/bans/{user}", delete(unban))
        .route("/api/streams/{name}/bans/guest/{guest}", delete(unban_guest_route))
        .route("/api/streams/{name}/timeouts", axum::routing::post(timeout).patch(adjust_timeout))
        .route("/api/streams/{name}/timeouts/{user}", delete(lift_timeout))
        .route("/api/streams/{name}/timeouts/guest/{guest}", delete(lift_guest_timeout_route))
        .route("/api/streams/{name}/mod-log", get(mod_log))
        .route("/api/streams/{name}/chat-mode", get(get_chat_mode).put(put_chat_mode))
        .route("/api/streams/{name}/jannies", get(list_stream_jannies).post(add_stream_janny))
        .route("/api/streams/{name}/jannies/{user}", delete(remove_stream_janny))
        .route("/api/jannies", get(list_site_jannies).post(add_site_janny))
        .route("/api/jannies/{user}", delete(remove_site_janny))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_its_speakers_to_delete_or_the_streamers_when_said_as_the_stream() {
        let (me, other) = (Uuid::from_u128(1), Uuid::from_u128(2));
        assert!(said_by(Some(me), false, Some(other), me));
        assert!(!said_by(Some(other), false, Some(me), me), "a viewer's line in my chat is still theirs");
        assert!(!said_by(None, false, Some(other), me), "a guest's line is nobody's to take back");
        assert!(said_by(None, true, Some(me), me));
        assert!(!said_by(None, true, Some(other), me));
    }

    #[test]
    fn a_reason_is_cleaned_and_capped() {
        assert_eq!(reason_of("  calm\u{200b} down \n"), "calm down");
        assert_eq!(reason_of(&"é".repeat(MAX_REASON_CHARS + 50)).chars().count(), MAX_REASON_CHARS);
        assert_eq!(timeout_note(60, ""), json!({ "seconds": 60 }));
        assert_eq!(timeout_note(60, "spam"), json!({ "seconds": 60, "reason": "spam" }));
    }

    #[test]
    fn a_timeout_moves_by_up_to_a_week_either_way_but_not_by_nothing() {
        assert_eq!(adjustment(900).unwrap(), 900);
        assert_eq!(adjustment(-900).unwrap(), -900);
        assert_eq!(adjustment(MAX_TIMEOUT_SECS).unwrap(), MAX_TIMEOUT_SECS);
        assert_eq!(adjustment(0).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert_eq!(adjustment(MAX_TIMEOUT_SECS + 1).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert_eq!(adjustment(-MAX_TIMEOUT_SECS - 1).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert_eq!(adjust_note(899.2, -900), json!({ "seconds": 900, "change": -900 }));
    }

    #[tokio::test]
    #[ignore]
    async fn a_timeout_moves_fifteen_minutes_at_a_time_and_ends_below_zero() {
        use crate::auth::tests::{row, test_db};
        use crate::guests::identify;

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("tadj{run}");
        let owner = row(&pool, &room, Some("h")).await;
        let me = Account { id: owner, name: room.clone() };
        let viewer_name = format!("tadjv{run}");
        let viewer = Account { id: row(&pool, &viewer_name, Some("h")).await, name: viewer_name.clone() };
        let stream = stream(&pool, &room).await.unwrap().unwrap();
        let left_of = |listed: &Value, key: &str, who: &str| -> Option<i64> {
            listed["timeouts"].as_array().unwrap().iter().find(|t| t[key] == who).map(|t| {
                let until = chrono::DateTime::parse_from_rfc3339(t["until"].as_str().unwrap()).unwrap();
                (until.timestamp() - chrono::Utc::now().timestamp()).max(0)
            })
        };

        assert_eq!(adjust_account_timeout(&pool, &stream, &me, &viewer, 900).await.unwrap_err().status(), StatusCode::NOT_FOUND, "nothing to move");

        timeout_account(&pool, &stream, &me, &viewer, 600, "").await.unwrap();
        let left = adjust_account_timeout(&pool, &stream, &me, &viewer, 900).await.unwrap().unwrap();
        assert!((1495..=1500).contains(&left), "10m + 15m is 25m, got {left}s");
        let listed = bans_of(&pool, &stream).await.unwrap();
        assert!((1490..=1500).contains(&left_of(&listed, "name", &viewer_name).unwrap()), "the list shows the new end");

        let left = adjust_account_timeout(&pool, &stream, &me, &viewer, -900).await.unwrap().unwrap();
        assert!((595..=600).contains(&left), "back to 10m, got {left}s");
        assert_eq!(adjust_account_timeout(&pool, &stream, &me, &viewer, -900).await.unwrap(), None, "below zero ends it");
        assert_eq!(left_of(&bans_of(&pool, &stream).await.unwrap(), "name", &viewer_name), None, "off the list");
        assert_eq!(adjust_account_timeout(&pool, &stream, &me, &viewer, 900).await.unwrap_err().status(), StatusCode::NOT_FOUND, "an ended timeout is not brought back");

        timeout_account(&pool, &stream, &me, &viewer, MAX_TIMEOUT_SECS - 60, "").await.unwrap();
        let left = adjust_account_timeout(&pool, &stream, &me, &viewer, 900).await.unwrap().unwrap();
        assert!(left <= MAX_TIMEOUT_SECS, "never past a week, got {left}s");

        let pix = identify(&pool, None, "pix", &format!("198.51.100.{}", run % 200)).await.unwrap();
        timeout_guest(&pool, &stream, &me, Rank::Owner, &pix.id, 600, "").await.unwrap();
        let (nick, left) = adjust_guest_timeout(&pool, &stream, &me, Rank::StreamJanny, &pix.id, 900).await.unwrap();
        assert_eq!(nick, "pix");
        assert!((1495..=1500).contains(&left.unwrap()));
        assert!(left_of(&bans_of(&pool, &stream).await.unwrap(), "guest", &pix.id).is_some());
        assert_eq!(adjust_guest_timeout(&pool, &stream, &me, Rank::Owner, &pix.id, -1800).await.unwrap(), ("pix".to_owned(), None));
        assert_eq!(left_of(&bans_of(&pool, &stream).await.unwrap(), "guest", &pix.id), None);
        assert_eq!(adjust_guest_timeout(&pool, &stream, &me, Rank::Nobody, &pix.id, 900).await.unwrap_err().status(), StatusCode::FORBIDDEN, "only moderators move a timeout");

        let log = log_of(&pool, &stream).await.unwrap();
        let theirs: Vec<(&str, Option<i64>)> = log.as_array().unwrap().iter().filter(|e| e["target"] == viewer_name.as_str()).map(|e| (e["action"].as_str().unwrap(), e["snapshot"]["change"].as_i64())).collect();
        assert_eq!(theirs, vec![("timeout", Some(900)), ("timeout", None), ("untimeout", None), ("timeout", Some(-900)), ("timeout", Some(900)), ("timeout", None)]);
        let guests: Vec<&str> = log.as_array().unwrap().iter().filter(|e| e["guest"] == pix.id.as_str()).map(|e| e["action"].as_str().unwrap()).collect();
        assert_eq!(guests, vec!["untimeout", "timeout", "timeout"]);
    }

    #[test]
    fn rank_is_the_highest_thing_you_are() {
        assert_eq!(Rank::of(true, true, true, true), Rank::Admin);
        assert_eq!(Rank::of(false, true, true, true), Rank::Owner);
        assert_eq!(Rank::of(false, false, true, true), Rank::SiteJanny);
        assert_eq!(Rank::of(false, false, false, true), Rank::StreamJanny);
        assert_eq!(Rank::of(false, false, false, false), Rank::Nobody);
    }

    #[test]
    fn only_jannies_moderate() {
        assert!(!Rank::Nobody.moderates());
        for r in [Rank::StreamJanny, Rank::SiteJanny, Rank::Owner, Rank::Admin] {
            assert!(r.moderates(), "{r:?}");
        }
    }

    #[test]
    fn nobody_acts_on_their_own_rank_or_above() {
        let all = [Rank::Nobody, Rank::StreamJanny, Rank::SiteJanny, Rank::Owner, Rank::Admin];
        for actor in all {
            for target in all {
                if target >= actor {
                    assert!(!may_act(actor, target), "{actor:?} on {target:?}");
                }
            }
        }
    }

    #[test]
    fn the_ladder() {
        assert!(!may_act(Rank::Nobody, Rank::Nobody));
        assert!(may_act(Rank::StreamJanny, Rank::Nobody));
        assert!(!may_act(Rank::StreamJanny, Rank::StreamJanny));
        assert!(!may_act(Rank::StreamJanny, Rank::SiteJanny));
        assert!(!may_act(Rank::StreamJanny, Rank::Owner));
        assert!(may_act(Rank::SiteJanny, Rank::Nobody));
        assert!(may_act(Rank::SiteJanny, Rank::StreamJanny));
        assert!(!may_act(Rank::SiteJanny, Rank::SiteJanny));
        assert!(!may_act(Rank::SiteJanny, Rank::Owner));
        assert!(!may_act(Rank::SiteJanny, Rank::Admin));
        assert!(may_act(Rank::Owner, Rank::SiteJanny));
        assert!(may_act(Rank::Owner, Rank::StreamJanny));
        assert!(!may_act(Rank::Owner, Rank::Admin));
        assert!(may_act(Rank::Admin, Rank::Owner));
        assert!(!may_act(Rank::Admin, Rank::Admin));
    }
}
