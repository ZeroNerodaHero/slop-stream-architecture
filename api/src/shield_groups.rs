use std::collections::{HashMap, HashSet};

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::groups::{self, BOT_GROUP};
use crate::shield::{self, enc, low_order_x25519, MAX_ENV_BYTES};
use crate::{ApiError, AppState};

pub(crate) const REASONS: [&str; 6] = ["create", "remove", "leave", "ban", "manual", "keys-reset"];
const LEASE_MS: i64 = 30_000;
const MAX_KEEPERS: usize = 10;
const MAX_INVITE_SECS: i64 = 30 * 24 * 60 * 60;
const MAX_INVITE_USES: i32 = 1000;
const INVITES_PER_HOUR: i64 = 20;
const HOUR_SECS: i64 = 60 * 60;
const SEALED_BURST: i64 = 3;
const SEALED_WINDOW_SECS: i64 = 10;
const SEALEDREACT_MAX: i64 = 10;
const SEALEDREACT_WINDOW_SECS: i64 = 10;
const PAGE: i64 = 50;
const MAX_PAGE: i64 = 100;
const MAX_MENTIONS: usize = 20;
const MAX_NOTE_CHARS: usize = 200;
const MIN_CT: usize = 16 + 256;
const GROUP_KEYS: [&str; 12] = ["v", "t", "sid", "cid", "epoch", "from", "mid", "ts", "skid", "iv", "ct", "sig"];

pub(crate) const NOT_PRIVATE: &str = "not a private group";
pub(crate) const STAYS_PRIVATE: &str = "a private group stays private";
pub(crate) const SHIELDED: &str = "this group is private now. reload the page";
const NOT_MEMBER: &str = "not a member";
const UPDATING: &str = "updating keys";
const NO_INVITE: &str = "no such invite";
const SET_UP_FIRST: &str = "set up private messaging first";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    TooBig,
    Bad(&'static str),
    Stale(i32),
    Missing { missing: Vec<String>, extra: Vec<String> },
}

impl Refusal {
    fn status(&self) -> StatusCode {
        match self {
            Refusal::TooBig => StatusCode::PAYLOAD_TOO_LARGE,
            Refusal::Bad(_) => StatusCode::BAD_REQUEST,
            Refusal::Stale(_) | Refusal::Missing { .. } => StatusCode::CONFLICT,
        }
    }

    fn body(&self) -> Value {
        match self {
            Refusal::TooBig => json!({ "error": "message too big" }),
            Refusal::Bad(why) => json!({ "error": why }),
            Refusal::Stale(epoch) => json!({ "error": "stale epoch", "epoch": epoch }),
            Refusal::Missing { missing, extra } => json!({ "error": "missing wraps", "missing": missing, "extra": extra }),
        }
    }
}

pub(crate) enum Fail {
    Api(ApiError),
    No(Refusal),
}

impl Fail {
    #[cfg(test)]
    pub(crate) fn status(&self) -> StatusCode {
        match self {
            Fail::Api(e) => e.status(),
            Fail::No(r) => r.status(),
        }
    }
}

impl std::fmt::Debug for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fail::Api(e) => write!(f, "Api({}, {})", e.status(), e.message()),
            Fail::No(r) => write!(f, "No({r:?})"),
        }
    }
}

impl From<ApiError> for Fail {
    fn from(e: ApiError) -> Self {
        Fail::Api(e)
    }
}

impl From<sqlx::Error> for Fail {
    fn from(e: sqlx::Error) -> Self {
        Fail::Api(e.into())
    }
}

impl From<redis::RedisError> for Fail {
    fn from(e: redis::RedisError) -> Self {
        Fail::Api(e.into())
    }
}

impl From<JsonRejection> for Fail {
    fn from(e: JsonRejection) -> Self {
        Fail::Api(e.into())
    }
}

impl From<Refusal> for Fail {
    fn from(r: Refusal) -> Self {
        Fail::No(r)
    }
}

impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        match self {
            Fail::Api(e) => e.into_response(),
            Fail::No(r) => {
                if let Refusal::Stale(epoch) = &r {
                    log::info!("shield refused: stale epoch (now {epoch})");
                }
                no_store(r.status(), r.body())
            }
        }
    }
}

type Done = Result<Response, Fail>;

fn no_store(status: StatusCode, body: Value) -> Response {
    let mut r = (status, Json(body)).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    r
}

fn ok(body: Value) -> Done {
    Ok(no_store(StatusCode::OK, body))
}

fn err(status: StatusCode, words: impl Into<String>) -> Fail {
    Fail::Api(ApiError::new(status, words))
}

fn login(me: Option<Account>) -> Result<Account, Fail> {
    me.ok_or_else(|| err(StatusCode::UNAUTHORIZED, "not logged in"))
}

fn bytes<const N: usize>(s: &str) -> Option<[u8; N]> {
    B64U.decode(s).ok()?.try_into().ok()
}

pub(crate) struct Author<'a> {
    pub(crate) id: Uuid,
    pub(crate) kid: &'a [u8],
    pub(crate) ed: &'a [u8],
}

impl Author<'_> {
    fn verify(&self, msg: &[u8], sig: &[u8; 64]) -> bool {
        let Ok(ed) = <[u8; 32]>::try_from(self.ed) else { return false };
        let Ok(vk) = VerifyingKey::from_bytes(&ed) else { return false };
        vk.verify_strict(msg, &Signature::from_bytes(sig)).is_ok()
    }
}

#[derive(Deserialize, Clone, Debug)]
pub(crate) struct EpochIn {
    pub(crate) epoch: i64,
    pub(crate) created_by: String,
    pub(crate) creator_kid: String,
    pub(crate) commit: String,
    pub(crate) prev: Option<String>,
    pub(crate) members_hash: String,
    pub(crate) reason: String,
    pub(crate) sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Epoch {
    pub(crate) n: i32,
    pub(crate) creator: Uuid,
    pub(crate) creator_kid: [u8; 16],
    pub(crate) commit: [u8; 32],
    pub(crate) prev: Option<[u8; 40]>,
    pub(crate) members_hash: [u8; 32],
    pub(crate) reason: String,
    pub(crate) sig: [u8; 64],
}

pub(crate) fn members_hash(members: &[Uuid]) -> [u8; 32] {
    let mut ids: Vec<Uuid> = members.to_vec();
    ids.sort();
    ids.dedup();
    let mut h = Sha256::new();
    for id in ids {
        h.update(id.as_bytes());
    }
    h.finalize().into()
}

pub(crate) fn epoch_transcript(sid: Uuid, e: &Epoch) -> Vec<u8> {
    let mut m = Vec::with_capacity(256);
    enc(&mut m, b"nodentity/shield/v1/epoch");
    enc(&mut m, sid.as_bytes());
    enc(&mut m, &(e.n as u64).to_be_bytes());
    enc(&mut m, e.creator.as_bytes());
    enc(&mut m, &e.creator_kid);
    enc(&mut m, &e.commit);
    enc(&mut m, e.prev.as_ref().map_or(&[][..], |p| &p[..]));
    enc(&mut m, e.reason.as_bytes());
    enc(&mut m, &e.members_hash);
    m
}

pub(crate) fn check_epoch(raw: &EpochIn, sid: Uuid, n: i32, by: &Author, members: &[Uuid]) -> Result<Epoch, Refusal> {
    let bad = Refusal::Bad("bad epoch");
    if raw.epoch != i64::from(n) {
        return Err(if raw.epoch < 1 || raw.epoch > i64::from(i32::MAX) { bad } else { Refusal::Stale(n - 1) });
    }
    let reason = raw.reason.as_str();
    if !REASONS.contains(&reason) || (n == 1) != (reason == "create") {
        return Err(bad);
    }
    let prev = match (&raw.prev, n) {
        (None, 1) => None,
        (Some(p), n) if n > 1 => Some(bytes::<40>(p).ok_or(Refusal::Bad("bad epoch"))?),
        _ => return Err(bad),
    };
    let (Some(creator_kid), Some(commit), Some(hash), Some(sig)) = (bytes::<16>(&raw.creator_kid), bytes::<32>(&raw.commit), bytes::<32>(&raw.members_hash), bytes::<64>(&raw.sig)) else {
        return Err(bad);
    };
    let Ok(creator) = Uuid::parse_str(&raw.created_by) else { return Err(bad) };
    if creator != by.id {
        return Err(Refusal::Bad("not from you"));
    }
    if creator_kid[..] != *by.kid {
        return Err(Refusal::Bad("keys changed"));
    }
    if !members.contains(&by.id) {
        return Err(Refusal::Bad("not a member"));
    }
    if hash != members_hash(members) {
        return Err(Refusal::Bad("members hash"));
    }
    let e = Epoch { n, creator, creator_kid, commit, prev, members_hash: hash, reason: reason.to_owned(), sig };
    if !by.verify(&epoch_transcript(sid, &e), &e.sig) {
        return Err(Refusal::Bad("bad signature"));
    }
    Ok(e)
}

#[derive(Deserialize, Clone, Debug)]
pub(crate) struct WrapIn {
    pub(crate) user: String,
    pub(crate) epoch: i64,
    pub(crate) recipient_kid: String,
    pub(crate) wrapper: String,
    pub(crate) wrapper_kid: String,
    pub(crate) epk: String,
    pub(crate) w: String,
    pub(crate) sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Wrap {
    pub(crate) user: Uuid,
    pub(crate) n: i32,
    pub(crate) recipient_kid: [u8; 16],
    pub(crate) wrapper: Uuid,
    pub(crate) wrapper_kid: [u8; 16],
    pub(crate) epk: [u8; 32],
    pub(crate) w: [u8; 40],
    pub(crate) sig: [u8; 64],
}

pub(crate) fn wrap_transcript(sid: Uuid, w: &Wrap) -> Vec<u8> {
    let mut m = Vec::with_capacity(256);
    enc(&mut m, b"nodentity/shield/v1/wrap");
    enc(&mut m, sid.as_bytes());
    enc(&mut m, &(w.n as u64).to_be_bytes());
    enc(&mut m, w.user.as_bytes());
    enc(&mut m, &w.recipient_kid);
    enc(&mut m, w.wrapper.as_bytes());
    enc(&mut m, &w.wrapper_kid);
    enc(&mut m, &w.epk);
    enc(&mut m, &w.w);
    m
}

pub(crate) fn check_wraps(raw: &[WrapIn], sid: Uuid, n: i32, by: &Author, max: usize) -> Result<Vec<Wrap>, Refusal> {
    if raw.len() > max {
        return Err(Refusal::Bad("too many wraps"));
    }
    let bad = || Refusal::Bad("bad wrap");
    let mut seen: HashSet<Uuid> = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for r in raw {
        if r.epoch != i64::from(n) {
            return Err(Refusal::Stale(n));
        }
        let (Ok(user), Ok(wrapper)) = (Uuid::parse_str(&r.user), Uuid::parse_str(&r.wrapper)) else { return Err(bad()) };
        let (Some(recipient_kid), Some(wrapper_kid), Some(epk), Some(w), Some(sig)) =
            (bytes::<16>(&r.recipient_kid), bytes::<16>(&r.wrapper_kid), bytes::<32>(&r.epk), bytes::<40>(&r.w), bytes::<64>(&r.sig))
        else {
            return Err(bad());
        };
        if wrapper != by.id {
            return Err(Refusal::Bad("not from you"));
        }
        if wrapper_kid[..] != *by.kid {
            return Err(Refusal::Bad("keys changed"));
        }
        if low_order_x25519(&epk) || !seen.insert(user) {
            return Err(bad());
        }
        let wrap = Wrap { user, n, recipient_kid, wrapper, wrapper_kid, epk, w, sig };
        if !by.verify(&wrap_transcript(sid, &wrap), &wrap.sig) {
            return Err(Refusal::Bad("bad signature"));
        }
        out.push(wrap);
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Member {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) owner: bool,
    pub(crate) kid: Option<Vec<u8>>,
}

pub(crate) fn keyed(roster: &[Member]) -> Vec<Uuid> {
    roster.iter().filter(|m| m.kid.is_some()).map(|m| m.id).collect()
}

pub(crate) fn coverage(wraps: &[Wrap], roster: &[Member], exact: bool) -> Result<(), Refusal> {
    let at: HashMap<Uuid, &Member> = roster.iter().map(|m| (m.id, m)).collect();
    let fits = |w: &Wrap| at.get(&w.user).and_then(|m| m.kid.as_deref()).is_some_and(|kid| kid == w.recipient_kid);
    let extra: Vec<String> = wraps
        .iter()
        .filter(|w| !fits(w))
        .map(|w| at.get(&w.user).map_or_else(|| w.user.to_string(), |m| m.name.clone()))
        .collect();
    let missing: Vec<String> = if exact {
        roster
            .iter()
            .filter(|m| m.kid.as_ref().is_some_and(|kid| !wraps.iter().any(|w| w.user == m.id && w.recipient_kid[..] == kid[..])))
            .map(|m| m.name.clone())
            .collect()
    } else {
        Vec::new()
    };
    if missing.is_empty() && extra.is_empty() {
        Ok(())
    } else {
        Err(Refusal::Missing { missing, extra })
    }
}

pub(crate) struct Place {
    pub(crate) sid: Uuid,
    pub(crate) cid: Uuid,
    pub(crate) epoch: i32,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn group_header(sid: Uuid, cid: Uuid, epoch: u64, from: Uuid, mid: &[u8], ts: u64, skid: &[u8], iv: &[u8]) -> Vec<u8> {
    let mut h = Vec::with_capacity(200);
    enc(&mut h, b"nodentity/shield/v1/group");
    enc(&mut h, &[1u8]);
    enc(&mut h, sid.as_bytes());
    enc(&mut h, cid.as_bytes());
    enc(&mut h, &epoch.to_be_bytes());
    enc(&mut h, from.as_bytes());
    enc(&mut h, mid);
    enc(&mut h, &ts.to_be_bytes());
    enc(&mut h, skid);
    enc(&mut h, iv);
    h
}

pub(crate) fn check_group_env(raw: &Value, place: &Place, by: &Author) -> Result<[u8; 16], Refusal> {
    let size = serde_json::to_vec(raw).map(|b| b.len()).unwrap_or(usize::MAX);
    if size > MAX_ENV_BYTES {
        return Err(Refusal::TooBig);
    }
    let bad = Refusal::Bad("bad envelope");
    let Some(o) = raw.as_object() else { return Err(bad) };
    if o.len() != GROUP_KEYS.len() || !GROUP_KEYS.iter().all(|k| o.contains_key(*k)) {
        return Err(bad);
    }
    if o["v"].as_i64() != Some(1) || o["t"].as_str() != Some("group") {
        return Err(bad);
    }
    let (Some(sid), Some(cid), Some(from), Some(epoch), Some(ts)) = (
        o["sid"].as_str().and_then(|s| Uuid::parse_str(s).ok()),
        o["cid"].as_str().and_then(|s| Uuid::parse_str(s).ok()),
        o["from"].as_str().and_then(|s| Uuid::parse_str(s).ok()),
        o["epoch"].as_u64().filter(|n| *n >= 1),
        o["ts"].as_u64(),
    ) else {
        return Err(bad);
    };
    let field = |k: &str| o[k].as_str().and_then(|s| B64U.decode(s).ok());
    let (Some(mid), Some(skid), Some(iv), Some(ct), Some(sig)) = (field("mid"), field("skid"), field("iv"), field("ct"), field("sig")) else {
        return Err(bad);
    };
    if mid.len() != 16 || skid.len() != 16 || iv.len() != 12 || ct.len() < MIN_CT {
        return Err(bad);
    }
    let Ok(sig) = <[u8; 64]>::try_from(sig) else { return Err(bad) };
    if from != by.id {
        return Err(Refusal::Bad("not from you"));
    }
    if sid != place.sid || cid != place.cid {
        return Err(Refusal::Bad("wrong chat"));
    }
    if epoch != place.epoch as u64 {
        return Err(Refusal::Stale(place.epoch));
    }
    if skid != by.kid {
        return Err(Refusal::Bad("keys changed"));
    }
    let header = group_header(sid, cid, epoch, from, &mid, ts, &skid, &iv);
    let mut msg = Vec::with_capacity(header.len() + 64);
    enc(&mut msg, b"nodentity/shield/v1/sig");
    msg.extend_from_slice(&header);
    enc(&mut msg, &Sha256::digest(&ct));
    if !by.verify(&msg, &sig) {
        return Err(Refusal::Bad("bad signature"));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&mid);
    Ok(out)
}

pub(crate) fn sealed_id(raw: &str) -> Option<i64> {
    raw.strip_prefix('s').and_then(|n| n.parse::<i64>().ok()).filter(|n| *n > 0)
}

fn line_id(raw: &str) -> Option<i64> {
    sealed_id(raw).or_else(|| raw.parse::<i64>().ok().filter(|n| *n > 0))
}

fn invite_code() -> String {
    B64U.encode(rand::random::<[u8; 16]>())
}

pub(crate) fn valid_code(code: &str) -> bool {
    code.len() == 22 && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Debug, Clone)]
pub(crate) struct Shielded {
    pub(crate) shield_id: Uuid,
    pub(crate) epoch: i32,
    pub(crate) rotate_since: Option<i64>,
}

type ShieldRow = (Option<Uuid>, Option<i32>, Option<i64>);

fn shielded_of(row: Option<ShieldRow>) -> Option<Shielded> {
    let (Some(shield_id), Some(epoch), rotate_since) = row? else { return None };
    Some(Shielded { shield_id, epoch, rotate_since })
}

const SHIELD_COLUMNS: &str = "shield_id, shield_epoch, (EXTRACT(EPOCH FROM shield_rotate_since) * 1000)::bigint";

pub(crate) async fn shielded(db: &PgPool, group: &str) -> Result<Option<Shielded>, sqlx::Error> {
    let row: Option<ShieldRow> = sqlx::query_as(&format!("SELECT {SHIELD_COLUMNS} FROM groups WHERE name = $1")).bind(group).fetch_optional(db).await?;
    Ok(shielded_of(row))
}

async fn locked(tx: &mut sqlx::PgConnection, group: &str) -> Result<Option<Shielded>, sqlx::Error> {
    let row: Option<ShieldRow> = sqlx::query_as(&format!("SELECT {SHIELD_COLUMNS} FROM groups WHERE name = $1 FOR UPDATE")).bind(group).fetch_optional(&mut *tx).await?;
    Ok(shielded_of(row))
}

pub(crate) async fn roster<'e>(db: impl sqlx::PgExecutor<'e>, group: &str) -> Result<Vec<Member>, sqlx::Error> {
    let rows: Vec<(Uuid, String, bool, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT m.user_id, s.name, m.owner, k.kid FROM memberships m JOIN streamers s ON s.id = m.user_id
         LEFT JOIN shield_keys k ON k.user_id = m.user_id
         WHERE m.group_name = $1 ORDER BY s.name",
    )
    .bind(group)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|(id, name, owner, kid)| Member { id, name, owner, kid }).collect())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Standing {
    pub(crate) member: bool,
    pub(crate) owner: bool,
    pub(crate) keeper: bool,
}

impl Standing {
    pub(crate) fn keeps(self) -> bool {
        self.owner || self.keeper
    }
}

pub(crate) async fn standing<'e>(db: impl sqlx::PgExecutor<'e>, user: Uuid, group: &str) -> Result<Standing, sqlx::Error> {
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT m.owner, EXISTS (SELECT 1 FROM group_keepers k WHERE k.group_name = m.group_name AND k.user_id = m.user_id)
         FROM memberships m WHERE m.user_id = $1 AND m.group_name = $2",
    )
    .bind(user)
    .bind(group)
    .fetch_optional(db)
    .await?;
    Ok(row.map_or_else(Standing::default, |(owner, keeper)| Standing { member: true, owner, keeper }))
}

async fn my_key(db: &PgPool, me: Uuid) -> Result<(Vec<u8>, Vec<u8>), Fail> {
    let Some((kid, _, ed)) = shield::current_key(db, me).await? else {
        return Err(err(StatusCode::CONFLICT, SET_UP_FIRST));
    };
    Ok((kid, ed))
}

async fn insert_epoch(tx: &mut sqlx::PgConnection, group: &str, e: &Epoch) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO group_epochs (group_name, epoch, created_by, creator_kid, commit, prev, members_hash, reason, sig)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(group)
    .bind(e.n)
    .bind(e.creator)
    .bind(&e.creator_kid[..])
    .bind(&e.commit[..])
    .bind(e.prev.as_ref().map(|p| p.to_vec()))
    .bind(&e.members_hash[..])
    .bind(&e.reason)
    .bind(&e.sig[..])
    .execute(&mut *tx)
    .await?;
    Ok(())
}

async fn insert_wraps(tx: &mut sqlx::PgConnection, group: &str, wraps: &[Wrap]) -> Result<(), sqlx::Error> {
    for w in wraps {
        sqlx::query("DELETE FROM group_key_wraps WHERE group_name = $1 AND epoch = $2 AND user_id = $3").bind(group).bind(w.n).bind(w.user).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO group_key_wraps (group_name, epoch, user_id, recipient_kid, wrapper_id, wrapper_kid, epk, wrapped, sig)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(group)
        .bind(w.n)
        .bind(w.user)
        .bind(&w.recipient_kid[..])
        .bind(w.wrapper)
        .bind(&w.wrapper_kid[..])
        .bind(&w.epk[..])
        .bind(&w.w[..])
        .bind(&w.sig[..])
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

fn keeper_ids(names: &[String], roster: &[Member]) -> Result<Vec<Uuid>, Fail> {
    if names.len() > MAX_KEEPERS {
        return Err(err(StatusCode::BAD_REQUEST, format!("{MAX_KEEPERS} keepers at most")));
    }
    let mut ids = Vec::with_capacity(names.len());
    for raw in names {
        let name = raw.trim().to_lowercase();
        let Some(m) = roster.iter().find(|m| m.name == name) else {
            return Err(err(StatusCode::BAD_REQUEST, "keepers must be members"));
        };
        if !ids.contains(&m.id) {
            ids.push(m.id);
        }
    }
    Ok(ids)
}

async fn set_keepers(tx: &mut sqlx::PgConnection, group: &str, ids: &[Uuid], by: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM group_keepers WHERE group_name = $1 AND user_id <> ALL($2)").bind(group).bind(ids).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO group_keepers (group_name, user_id, added_by) SELECT $1, t.id, $3 FROM unnest($2::uuid[]) AS t(id)
         ON CONFLICT (group_name, user_id) DO NOTHING",
    )
    .bind(group)
    .bind(ids)
    .bind(by)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(crate) async fn keeper_names<'e>(db: impl sqlx::PgExecutor<'e>, group: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT s.name FROM group_keepers k JOIN streamers s ON s.id = k.user_id WHERE k.group_name = $1 ORDER BY s.name").bind(group).fetch_all(db).await
}

async fn keepers_and_owners(db: &PgPool, group: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT s.name FROM memberships m JOIN streamers s ON s.id = m.user_id
         WHERE m.group_name = $1 AND (m.owner OR EXISTS (SELECT 1 FROM group_keepers k WHERE k.group_name = m.group_name AND k.user_id = m.user_id))
         ORDER BY s.name",
    )
    .bind(group)
    .fetch_all(db)
    .await
}

#[derive(Deserialize)]
pub(crate) struct FlipBody {
    pub(crate) shield_id: String,
    pub(crate) epoch: EpochIn,
    pub(crate) wraps: Vec<WrapIn>,
    #[serde(default)]
    pub(crate) keepers: Vec<String>,
}

pub(crate) async fn flip_core(db: &PgPool, group: &str, me: Uuid, body: &FlipBody, max: i64) -> Result<Uuid, Fail> {
    if group == BOT_GROUP {
        return Err(err(StatusCode::FORBIDDEN, "bot can't be private"));
    }
    let sid = Uuid::parse_str(body.shield_id.trim()).ok().filter(|u| u.get_version_num() == 4).ok_or_else(|| err(StatusCode::BAD_REQUEST, "bad shield_id"))?;
    let (kid, ed) = my_key(db, me).await?;
    let by = Author { id: me, kid: &kid, ed: &ed };
    let mut tx = db.begin().await?;
    let row: Option<Option<Uuid>> = sqlx::query_scalar("SELECT shield_id FROM groups WHERE name = $1 FOR UPDATE").bind(group).fetch_optional(&mut *tx).await?;
    match row {
        None => return Err(err(StatusCode::NOT_FOUND, "no such group")),
        Some(Some(_)) => return Err(err(StatusCode::CONFLICT, "already private")),
        Some(None) => {}
    }
    if !standing(&mut *tx, me, group).await?.owner {
        return Err(err(StatusCode::FORBIDDEN, "only an owner makes it private"));
    }
    let roster = roster(&mut *tx, group).await?;
    if roster.len() as i64 > max {
        return Err(err(StatusCode::CONFLICT, format!("a private group holds {max} members at most")));
    }
    let keepers = keeper_ids(&body.keepers, &roster)?;
    let wraps = check_wraps(&body.wraps, sid, 1, &by, max as usize)?;
    coverage(&wraps, &roster, true)?;
    let epoch = check_epoch(&body.epoch, sid, 1, &by, &keyed(&roster))?;
    let taken = sqlx::query("UPDATE groups SET shield_id = $2, shield_epoch = 1, shield_at = now(), shield_rotate_since = NULL, public = false WHERE name = $1")
        .bind(group)
        .bind(sid)
        .execute(&mut *tx)
        .await;
    if let Err(sqlx::Error::Database(e)) = &taken {
        if e.is_unique_violation() {
            return Err(err(StatusCode::CONFLICT, "pick another shield_id"));
        }
    }
    taken?;
    insert_epoch(&mut tx, group, &epoch).await?;
    insert_wraps(&mut tx, group, &wraps).await?;
    set_keepers(&mut tx, group, &keepers, me).await?;
    tx.commit().await?;
    Ok(sid)
}

#[derive(Deserialize)]
pub(crate) struct EpochBody {
    pub(crate) epoch: EpochIn,
    pub(crate) wraps: Vec<WrapIn>,
}

pub(crate) async fn epoch_core(db: &PgPool, group: &str, me: Uuid, body: &EpochBody, max: i64) -> Result<Epoch, Fail> {
    let (kid, ed) = my_key(db, me).await?;
    let by = Author { id: me, kid: &kid, ed: &ed };
    let mut tx = db.begin().await?;
    let Some(now) = locked(&mut tx, group).await? else { return Err(err(StatusCode::NOT_FOUND, NOT_PRIVATE)) };
    let stand = standing(&mut *tx, me, group).await?;
    if !stand.member {
        return Err(err(StatusCode::FORBIDDEN, NOT_MEMBER));
    }
    let n = now.epoch + 1;
    if body.epoch.epoch != i64::from(n) {
        return Err(Refusal::Stale(now.epoch).into());
    }
    if now.rotate_since.is_none() && !stand.keeps() {
        return Err(err(StatusCode::FORBIDDEN, "only an owner or keeper rotates"));
    }
    let roster = roster(&mut *tx, group).await?;
    let wraps = check_wraps(&body.wraps, now.shield_id, n, &by, max as usize)?;
    coverage(&wraps, &roster, true)?;
    let epoch = check_epoch(&body.epoch, now.shield_id, n, &by, &keyed(&roster))?;
    insert_epoch(&mut tx, group, &epoch).await?;
    insert_wraps(&mut tx, group, &wraps).await?;
    sqlx::query("UPDATE groups SET shield_epoch = $2, shield_rotate_since = NULL WHERE name = $1").bind(group).bind(n).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(epoch)
}

#[derive(Deserialize)]
pub(crate) struct WrapsBody {
    pub(crate) wraps: Vec<WrapIn>,
}

pub(crate) async fn wraps_core(db: &PgPool, group: &str, me: Uuid, body: &WrapsBody, max: i64) -> Result<(i32, Vec<String>), Fail> {
    let (kid, ed) = my_key(db, me).await?;
    let by = Author { id: me, kid: &kid, ed: &ed };
    let mut tx = db.begin().await?;
    let Some(now) = locked(&mut tx, group).await? else { return Err(err(StatusCode::NOT_FOUND, NOT_PRIVATE)) };
    if !standing(&mut *tx, me, group).await?.keeps() {
        return Err(err(StatusCode::FORBIDDEN, "only an owner or keeper hands over keys"));
    }
    let wraps = check_wraps(&body.wraps, now.shield_id, now.epoch, &by, max as usize)?;
    let roster = roster(&mut *tx, group).await?;
    coverage(&wraps, &roster, false)?;
    insert_wraps(&mut tx, group, &wraps).await?;
    tx.commit().await?;
    let names = wraps.iter().filter_map(|w| roster.iter().find(|m| m.id == w.user).map(|m| m.name.clone())).collect();
    Ok((now.epoch, names))
}

pub(crate) async fn remove(db: &PgPool, user: Uuid, group: &str) -> Result<(bool, Option<i64>), sqlx::Error> {
    let mut tx = db.begin().await?;
    let gone = sqlx::query("DELETE FROM memberships WHERE user_id = $1 AND group_name = $2").bind(user).bind(group).execute(&mut *tx).await?.rows_affected() > 0;
    let since: Option<i64> = if gone {
        sqlx::query_scalar(
            "UPDATE groups SET shield_rotate_since = now() WHERE name = $1 AND shield_id IS NOT NULL
             RETURNING (EXTRACT(EPOCH FROM shield_rotate_since) * 1000)::bigint",
        )
        .bind(group)
        .fetch_optional(&mut *tx)
        .await?
    } else {
        None
    };
    tx.commit().await?;
    Ok((gone, since))
}

pub(crate) async fn tell_rotate(s: &AppState, group: &str, reason: &str, since: Option<i64>) {
    if let Some(since) = since {
        groups::tell(s, group, "rotate", json!({ "reason": reason, "since": since })).await;
        log::info!("{group}: keys rotate after a {reason}");
    }
}

pub(crate) async fn refuse_public(db: &PgPool, group: &str, public: bool) -> Result<(), ApiError> {
    if public && shielded(db, group).await?.is_some() {
        return Err(ApiError::new(StatusCode::CONFLICT, STAYS_PRIVATE));
    }
    Ok(())
}

async fn tell_keepers(s: &AppState, group: &str, what: &str, data: Value, also: Option<&str>) {
    let mut to = keepers_and_owners(&s.db, group).await.unwrap_or_default();
    if let Some(also) = also {
        to.push(also.to_owned());
    }
    to.sort();
    to.dedup();
    crate::presence::publish_group_tell(&mut s.redis.clone(), group, what, &data, &to).await;
}

pub(crate) async fn at_cap(db: &PgPool, user: Uuid) -> Result<bool, sqlx::Error> {
    let held: i64 = sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1").bind(user).fetch_one(db).await?;
    Ok(held >= groups::GROUPS_PER_MEMBER)
}

pub(crate) async fn request_join(s: &AppState, me: &Account, group: &str, invite: Option<&str>, note: &str) -> Result<(), sqlx::Error> {
    let note: String = note.trim().chars().take(MAX_NOTE_CHARS).collect();
    sqlx::query(
        "INSERT INTO group_join_requests (group_name, user_id, invite_code, note) VALUES ($1, $2, $3, $4)
         ON CONFLICT (group_name, user_id) DO UPDATE SET invite_code = COALESCE(EXCLUDED.invite_code, group_join_requests.invite_code), note = EXCLUDED.note",
    )
    .bind(group)
    .bind(me.id)
    .bind(invite)
    .bind(&note)
    .execute(&s.db)
    .await?;
    log::info!("{}: asked to join {group}", me.name);
    tell_keepers(s, group, "join_request", json!({ "name": me.name }), None).await;
    Ok(())
}

pub(crate) async fn join_instead(s: &AppState, me: &Account, group: &str) -> Result<Option<Response>, ApiError> {
    if shielded(&s.db, group).await?.is_none() {
        return Ok(None);
    }
    if !s.shield.groups {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "this group takes invites only"));
    }
    if at_cap(&s.db, me.id).await? {
        return Err(ApiError::new(StatusCode::CONFLICT, format!("you can be in up to {} groups", groups::GROUPS_PER_MEMBER)).code("group_limit"));
    }
    request_join(s, me, group, None, "").await?;
    Ok(Some((StatusCode::ACCEPTED, Json(json!({ "pending": true }))).into_response()))
}

pub(crate) async fn joined_with_keys(s: &AppState, group: &str, who: &str) {
    groups::tell(s, group, "keys_pending", json!({ "who": [who] })).await;
}

#[derive(Debug)]
pub(crate) enum Redeemed {
    Joined,
    Pending,
}

pub(crate) async fn redeem_core(db: &PgPool, code: &str, me: &Account) -> Result<(String, Redeemed), Fail> {
    if !valid_code(code) {
        return Err(err(StatusCode::NOT_FOUND, NO_INVITE));
    }
    let group: Option<String> = sqlx::query_scalar("SELECT group_name FROM group_invites WHERE code = $1").bind(code).fetch_optional(db).await?;
    let group = group.ok_or_else(|| err(StatusCode::NOT_FOUND, NO_INVITE))?;
    if group == BOT_GROUP || shielded(db, &group).await?.is_none() {
        return Err(err(StatusCode::NOT_FOUND, NO_INVITE));
    }
    if groups::member(db, me.id, &group).await? {
        return Ok((group, Redeemed::Joined));
    }
    if crate::group_mod::banned(db, me.id, &group).await? {
        return Err(err(StatusCode::FORBIDDEN, "you are banned"));
    }
    if at_cap(db, me.id).await? {
        return Err(Fail::Api(ApiError::new(StatusCode::CONFLICT, format!("you can be in up to {} groups", groups::GROUPS_PER_MEMBER)).code("group_limit")));
    }
    let used: Option<bool> = sqlx::query_scalar(
        "UPDATE group_invites SET uses = uses + 1
         WHERE code = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND (max_uses IS NULL OR uses < max_uses)
         RETURNING auto_approve",
    )
    .bind(code)
    .fetch_optional(db)
    .await?;
    let Some(auto) = used else { return Err(err(StatusCode::GONE, "that invite is used up")) };
    if !auto {
        let note: String = String::new();
        sqlx::query(
            "INSERT INTO group_join_requests (group_name, user_id, invite_code, note) VALUES ($1, $2, $3, $4)
             ON CONFLICT (group_name, user_id) DO UPDATE SET invite_code = EXCLUDED.invite_code",
        )
        .bind(&group)
        .bind(me.id)
        .bind(code)
        .bind(&note)
        .execute(db)
        .await?;
        return Ok((group, Redeemed::Pending));
    }
    groups::add_member(db, me.id, &me.name, &group).await?;
    sqlx::query("DELETE FROM group_join_requests WHERE group_name = $1 AND user_id = $2").bind(&group).bind(me.id).execute(db).await?;
    Ok((group, Redeemed::Joined))
}

pub(crate) async fn approve_core(db: &PgPool, group: &str, me: Uuid, name: &str, body: &WrapsBody, max: i64) -> Result<(Uuid, usize), Fail> {
    let Some(now) = shielded(db, group).await? else { return Err(err(StatusCode::NOT_FOUND, NOT_PRIVATE)) };
    if !standing(db, me, group).await?.keeps() {
        return Err(err(StatusCode::FORBIDDEN, "only an owner or keeper approves"));
    }
    let row: Option<(Uuid, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT r.user_id, k.kid FROM group_join_requests r JOIN streamers s ON s.id = r.user_id
         LEFT JOIN shield_keys k ON k.user_id = r.user_id WHERE r.group_name = $1 AND s.name = $2",
    )
    .bind(group)
    .bind(name)
    .fetch_optional(db)
    .await?;
    let Some((user, kid)) = row else { return Err(err(StatusCode::NOT_FOUND, "no such request")) };
    if crate::group_mod::banned(db, user, group).await? {
        sqlx::query("DELETE FROM group_join_requests WHERE group_name = $1 AND user_id = $2").bind(group).bind(user).execute(db).await?;
        return Err(err(StatusCode::FORBIDDEN, "they are banned"));
    }
    let wraps = match &kid {
        Some(kid) => {
            let (mine, ed) = my_key(db, me).await?;
            let by = Author { id: me, kid: &mine, ed: &ed };
            let wraps = check_wraps(&body.wraps, now.shield_id, now.epoch, &by, max as usize)?;
            let fits = wraps.len() == 1 && wraps[0].user == user && wraps[0].recipient_kid[..] == kid[..];
            if !fits {
                return Err(Refusal::Missing { missing: vec![name.to_owned()], extra: Vec::new() }.into());
            }
            wraps
        }
        None => Vec::new(),
    };
    if groups::member_count(db, group).await? >= max {
        return Err(err(StatusCode::CONFLICT, format!("a private group holds {max} members at most")));
    }
    groups::add_member(db, user, name, group).await?;
    let mut tx = db.begin().await?;
    insert_wraps(&mut tx, group, &wraps).await?;
    sqlx::query("DELETE FROM group_join_requests WHERE group_name = $1 AND user_id = $2").bind(group).bind(user).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok((user, wraps.len()))
}

fn ms(at: chrono::DateTime<chrono::Utc>) -> i64 {
    at.timestamp_millis()
}

type EpochRow = (i32, Option<Uuid>, Vec<u8>, Vec<u8>, Option<Vec<u8>>, Vec<u8>, String, Vec<u8>, chrono::DateTime<chrono::Utc>);

fn epoch_json((epoch, by, kid, commit, prev, hash, reason, sig, at): EpochRow) -> Value {
    json!({
        "epoch": epoch,
        "created_by": by,
        "creator_kid": B64U.encode(kid),
        "commit": B64U.encode(commit),
        "prev": prev.map(|p| B64U.encode(p)),
        "members_hash": B64U.encode(hash),
        "reason": reason,
        "sig": B64U.encode(sig),
        "created_at": ms(at),
    })
}

type WrapRow = (Uuid, i32, Vec<u8>, Option<Uuid>, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>);

fn wrap_json((user, epoch, rkid, wrapper, wkid, epk, w, sig): WrapRow) -> Value {
    json!({
        "user": user,
        "epoch": epoch,
        "recipient_kid": B64U.encode(rkid),
        "wrapper": wrapper,
        "wrapper_kid": B64U.encode(wkid),
        "epk": B64U.encode(epk),
        "w": B64U.encode(w),
        "sig": B64U.encode(sig),
    })
}

pub(crate) async fn my_wraps(db: &PgPool, group: &str, me: Uuid) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<WrapRow> = sqlx::query_as(
        "SELECT user_id, epoch, recipient_kid, wrapper_id, wrapper_kid, epk, wrapped, sig FROM group_key_wraps
         WHERE group_name = $1 AND user_id = $2 ORDER BY epoch, created_at",
    )
    .bind(group)
    .bind(me)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(wrap_json).collect())
}

pub(crate) async fn pending_of(db: &PgPool, group: &str, epoch: i32) -> Result<Vec<(String, Uuid, Vec<u8>)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT s.name, m.user_id, k.kid FROM memberships m JOIN streamers s ON s.id = m.user_id JOIN shield_keys k ON k.user_id = m.user_id
         WHERE m.group_name = $1 AND NOT EXISTS (
            SELECT 1 FROM group_key_wraps w WHERE w.group_name = m.group_name AND w.epoch = $2 AND w.user_id = m.user_id AND w.recipient_kid = k.kid)
         ORDER BY s.name",
    )
    .bind(group)
    .bind(epoch)
    .fetch_all(db)
    .await
}

async fn group_arg(s: &AppState, raw: &str) -> Result<String, Fail> {
    Ok(crate::group_mod::server(&s.db, raw).await?)
}

async fn member_of_shield(s: &AppState, me: &Account, group: &str) -> Result<(Shielded, Standing), Fail> {
    let now = shielded(&s.db, group).await?.ok_or_else(|| err(StatusCode::NOT_FOUND, NOT_PRIVATE))?;
    let stand = standing(&s.db, me.id, group).await?;
    if !stand.member {
        return Err(err(StatusCode::FORBIDDEN, NOT_MEMBER));
    }
    Ok((now, stand))
}

fn flagged(s: &AppState, me: Option<Account>) -> Result<Account, Fail> {
    Ok(shield::gate(s, me, s.shield.groups)?)
}

async fn get_shield(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let me = login(me)?;
    let group = group_arg(&s, &group).await?;
    let (now, stand) = member_of_shield(&s, &me, &group).await?;
    let epochs: Vec<EpochRow> = sqlx::query_as(
        "SELECT epoch, created_by, creator_kid, commit, prev, members_hash, reason, sig, created_at FROM group_epochs WHERE group_name = $1 ORDER BY epoch",
    )
    .bind(&group)
    .fetch_all(&s.db)
    .await?;
    let roster = roster(&s.db, &group).await?;
    let pending = if stand.keeps() { pending_of(&s.db, &group, now.epoch).await? } else { Vec::new() };
    ok(json!({
        "shield_id": now.shield_id,
        "epoch": now.epoch,
        "rotate_since": now.rotate_since,
        "epochs": epochs.into_iter().map(epoch_json).collect::<Vec<_>>(),
        "my_wraps": my_wraps(&s.db, &group, me.id).await?,
        "keepers": keeper_names(&s.db, &group).await?,
        "owners": roster.iter().filter(|m| m.owner).map(|m| m.name.clone()).collect::<Vec<_>>(),
        "keeper": stand.keeps(),
        "members": roster.iter().map(|m| json!({ "name": m.name, "id": m.id, "kid": m.kid.as_ref().map(|k| B64U.encode(k)) })).collect::<Vec<_>>(),
        "pending": pending.into_iter().map(|(name, id, kid)| json!({ "name": name, "id": id, "kid": B64U.encode(kid) })).collect::<Vec<_>>(),
        "awaiting_keys": roster.iter().filter(|m| m.kid.is_none()).map(|m| m.name.clone()).collect::<Vec<_>>(),
    }))
}

async fn get_keys(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let me = login(me)?;
    let group = group_arg(&s, &group).await?;
    if !standing(&s.db, me.id, &group).await?.member {
        return Err(err(StatusCode::FORBIDDEN, NOT_MEMBER));
    }
    ok(Value::Array(shield::keys_of_group(&s.db, &group).await?))
}

async fn flip(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<FlipBody>, JsonRejection>) -> Done {
    let me = flagged(&s, me)?;
    let Json(body) = body?;
    let group = group_arg(&s, &group).await?;
    let sid = flip_core(&s.db, &group, me.id, &body, s.shield.group_max).await?;
    log::info!("{}: made {group} private ({} wraps)", me.name, body.wraps.len());
    groups::tell(&s, &group, "access", json!({ "public": false })).await;
    groups::tell(&s, &group, "shield", json!({ "shield_id": sid, "epoch": 1 })).await;
    groups::tell(&s, &group, "keepers", json!({ "keepers": keeper_names(&s.db, &group).await? })).await;
    Ok(no_store(StatusCode::CREATED, json!({ "shield_id": sid, "epoch": 1 })))
}

async fn new_epoch(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<EpochBody>, JsonRejection>) -> Done {
    let me = login(me)?;
    let Json(body) = body?;
    let group = group_arg(&s, &group).await?;
    let epoch = epoch_core(&s.db, &group, me.id, &body, s.shield.group_max).await?;
    let _: Result<i64, redis::RedisError> = redis::cmd("DEL").arg(lease_key(&group)).query_async(&mut s.redis.clone()).await;
    log::info!("{}: {group} epoch {} ({})", me.name, epoch.n, epoch.reason);
    groups::tell(&s, &group, "epoch", json!({ "epoch": epoch.n, "by": me.name, "reason": epoch.reason })).await;
    Ok(no_store(StatusCode::CREATED, json!({ "epoch": epoch.n })))
}

fn lease_key(group: &str) -> String {
    format!("shield:rot:{group}")
}

async fn claim(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let me = login(me)?;
    let group = group_arg(&s, &group).await?;
    let (now, _) = member_of_shield(&s, &me, &group).await?;
    if now.rotate_since.is_none() {
        return ok(json!({ "granted": false, "lease_ms": LEASE_MS }));
    }
    let mut r = s.redis.clone();
    let uid = me.id.to_string();
    let set: Option<String> = redis::cmd("SET").arg(lease_key(&group)).arg(&uid).arg("NX").arg("PX").arg(LEASE_MS).query_async(&mut r).await?;
    let granted = set.is_some() || {
        let holder: Option<String> = redis::cmd("GET").arg(lease_key(&group)).query_async(&mut r).await?;
        holder.as_deref() == Some(uid.as_str())
    };
    ok(json!({ "granted": granted, "lease_ms": LEASE_MS }))
}

async fn post_wraps(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<WrapsBody>, JsonRejection>) -> Done {
    let me = login(me)?;
    let Json(body) = body?;
    let group = group_arg(&s, &group).await?;
    let (epoch, who) = wraps_core(&s.db, &group, me.id, &body, s.shield.group_max).await?;
    if !who.is_empty() {
        groups::tell(&s, &group, "wrapped", json!({ "who": who, "epoch": epoch })).await;
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
struct NamesBody {
    names: Vec<String>,
}

async fn put_keepers(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<NamesBody>, JsonRejection>) -> Done {
    let me = flagged(&s, me)?;
    let Json(body) = body?;
    let group = group_arg(&s, &group).await?;
    let mut tx = s.db.begin().await?;
    if locked(&mut tx, &group).await?.is_none() {
        return Err(err(StatusCode::NOT_FOUND, NOT_PRIVATE));
    }
    if !standing(&mut *tx, me.id, &group).await?.owner {
        return Err(err(StatusCode::FORBIDDEN, "only an owner picks keepers"));
    }
    let roster = roster(&mut *tx, &group).await?;
    let ids = keeper_ids(&body.names, &roster)?;
    set_keepers(&mut tx, &group, &ids, me.id).await?;
    let keepers = keeper_names(&mut *tx, &group).await?;
    tx.commit().await?;
    groups::tell(&s, &group, "keepers", json!({ "keepers": keepers })).await;
    ok(json!({ "keepers": keepers }))
}

async fn keeper_of(s: &AppState, me: Option<Account>, raw: &str) -> Result<(Account, String), Fail> {
    let me = flagged(s, me)?;
    let group = group_arg(s, raw).await?;
    if shielded(&s.db, &group).await?.is_none() {
        return Err(err(StatusCode::NOT_FOUND, NOT_PRIVATE));
    }
    if !standing(&s.db, me.id, &group).await?.keeps() {
        return Err(err(StatusCode::FORBIDDEN, "only an owner or keeper does that"));
    }
    Ok((me, group))
}

#[derive(Deserialize)]
struct InviteBody {
    max_uses: Option<i32>,
    expires_in_secs: Option<i64>,
    auto_approve: Option<bool>,
}

type InviteRow = (String, Option<i32>, i32, bool, Option<chrono::DateTime<chrono::Utc>>, Option<chrono::DateTime<chrono::Utc>>, chrono::DateTime<chrono::Utc>, Option<String>);

const INVITE_COLUMNS: &str = "i.code, i.max_uses, i.uses, i.auto_approve, i.expires_at, i.revoked_at, i.created_at, s.name
                              FROM group_invites i LEFT JOIN streamers s ON s.id = i.created_by";

fn invite_json((code, max_uses, uses, auto, expires, revoked, created, by): InviteRow) -> Value {
    json!({
        "url": format!("/join/{code}"),
        "code": code,
        "max_uses": max_uses,
        "uses": uses,
        "auto_approve": auto,
        "expires_at": expires.map(ms),
        "revoked": revoked.is_some(),
        "created_at": ms(created),
        "created_by": by,
    })
}

async fn make_invite(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<InviteBody>, JsonRejection>) -> Done {
    let (me, group) = keeper_of(&s, me, &group).await?;
    let Json(body) = body?;
    if body.max_uses.is_some_and(|n| !(1..=MAX_INVITE_USES).contains(&n)) {
        return Err(err(StatusCode::BAD_REQUEST, format!("1 to {MAX_INVITE_USES} uses")));
    }
    if body.expires_in_secs.is_some_and(|n| !(60..=MAX_INVITE_SECS).contains(&n)) {
        return Err(err(StatusCode::BAD_REQUEST, "an invite lasts 30 days at most"));
    }
    let code = invite_code();
    sqlx::query(
        "INSERT INTO group_invites (code, group_name, created_by, max_uses, auto_approve, expires_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::bigint IS NULL THEN NULL ELSE now() + make_interval(secs => $6::bigint) END)",
    )
    .bind(&code)
    .bind(&group)
    .bind(me.id)
    .bind(body.max_uses)
    .bind(body.auto_approve.unwrap_or(true))
    .bind(body.expires_in_secs)
    .execute(&s.db)
    .await?;
    let row: InviteRow = sqlx::query_as(&format!("SELECT {INVITE_COLUMNS} WHERE i.code = $1")).bind(&code).fetch_one(&s.db).await?;
    log::info!("{}: made an invite to {group}", me.name);
    Ok(no_store(StatusCode::CREATED, invite_json(row)))
}

async fn list_invites(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let (_, group) = keeper_of(&s, me, &group).await?;
    let rows: Vec<InviteRow> = sqlx::query_as(&format!("SELECT {INVITE_COLUMNS} WHERE i.group_name = $1 ORDER BY i.created_at DESC LIMIT 100")).bind(&group).fetch_all(&s.db).await?;
    ok(Value::Array(rows.into_iter().map(invite_json).collect()))
}

async fn revoke_invite(State(s): State<AppState>, Path((group, code)): Path<(String, String)>, Me(me): Me) -> Done {
    let (me, group) = keeper_of(&s, me, &group).await?;
    let done = sqlx::query("UPDATE group_invites SET revoked_at = COALESCE(revoked_at, now()) WHERE code = $1 AND group_name = $2").bind(&code).bind(&group).execute(&s.db).await?;
    if done.rows_affected() == 0 {
        return Err(err(StatusCode::NOT_FOUND, NO_INVITE));
    }
    log::info!("{}: revoked an invite to {group}", me.name);
    Ok(StatusCode::NO_CONTENT.into_response())
}

type PreviewRow = (String, Option<String>, Option<i64>, bool, i64);

async fn preview_invite(State(s): State<AppState>, Path(code): Path<String>, Me(me): Me) -> Done {
    flagged(&s, me)?;
    if !valid_code(&code) {
        return Err(err(StatusCode::NOT_FOUND, NO_INVITE));
    }
    let row: Option<PreviewRow> = sqlx::query_as(
        "SELECT g.name, g.title, (EXTRACT(EPOCH FROM g.icon_at))::bigint, i.auto_approve,
                (SELECT count(*) FROM memberships m WHERE m.group_name = g.name)
         FROM group_invites i JOIN groups g ON g.name = i.group_name
         WHERE i.code = $1 AND g.shield_id IS NOT NULL AND i.revoked_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > now())
           AND (i.max_uses IS NULL OR i.uses < i.max_uses)",
    )
    .bind(&code)
    .fetch_optional(&s.db)
    .await?;
    let Some((group, title, icon, auto, members)) = row else { return Err(err(StatusCode::NOT_FOUND, NO_INVITE)) };
    ok(json!({ "group": group, "title": title, "icon": icon, "members": members, "auto_approve": auto }))
}

#[derive(Deserialize, Default)]
struct NoteBody {
    #[serde(default)]
    note: String,
}

async fn redeem(State(s): State<AppState>, Path(code): Path<String>, Me(me): Me, body: Result<Json<NoteBody>, JsonRejection>) -> Done {
    let me = flagged(&s, me)?;
    let note = body.map(|Json(b)| b.note).unwrap_or_default();
    crate::auth::limit(&s, &format!("rl:invite:{}", me.id), HOUR_SECS, INVITES_PER_HOUR, "too many invites").await?;
    let (group, how) = redeem_core(&s.db, code.trim(), &me).await?;
    match how {
        Redeemed::Joined => {
            let members = groups::member_count(&s.db, &group).await?;
            groups::tell(&s, &group, "joined", json!({ "who": me.name, "members": members })).await;
            joined_with_keys(&s, &group, &me.name).await;
            log::info!("{}: joined {group} by invite", me.name);
            ok(json!({ "joined": true, "group": group }))
        }
        Redeemed::Pending => {
            if !note.trim().is_empty() {
                sqlx::query("UPDATE group_join_requests SET note = $3 WHERE group_name = $1 AND user_id = $2")
                    .bind(&group)
                    .bind(me.id)
                    .bind(note.trim().chars().take(MAX_NOTE_CHARS).collect::<String>())
                    .execute(&s.db)
                    .await?;
            }
            tell_keepers(&s, &group, "join_request", json!({ "name": me.name }), None).await;
            Ok(no_store(StatusCode::ACCEPTED, json!({ "pending": true, "group": group })))
        }
    }
}

type RequestRow = (String, Option<i64>, chrono::DateTime<chrono::Utc>, Option<String>, Option<Vec<u8>>, String);

async fn join_requests(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let (_, group) = keeper_of(&s, me, &group).await?;
    let rows: Vec<RequestRow> = sqlx::query_as(
        "SELECT s.name, (EXTRACT(EPOCH FROM s.avatar_at))::bigint, r.requested_at, r.invite_code, k.kid, r.note
         FROM group_join_requests r JOIN streamers s ON s.id = r.user_id LEFT JOIN shield_keys k ON k.user_id = r.user_id
         WHERE r.group_name = $1 ORDER BY r.requested_at LIMIT 200",
    )
    .bind(&group)
    .fetch_all(&s.db)
    .await?;
    ok(Value::Array(
        rows.into_iter()
            .map(|(name, avatar, at, invite, kid, note)| json!({ "name": name, "avatar": avatar, "requested_at": ms(at), "invite": invite, "kid": kid.map(|k| B64U.encode(k)), "note": note }))
            .collect(),
    ))
}

async fn approve(State(s): State<AppState>, Path((group, name)): Path<(String, String)>, Me(me): Me, body: Result<Json<WrapsBody>, JsonRejection>) -> Done {
    let (me, group) = keeper_of(&s, me, &group).await?;
    let body = body.map(|Json(b)| b).unwrap_or(WrapsBody { wraps: Vec::new() });
    let name = name.trim().to_lowercase();
    let (_, wrapped) = approve_core(&s.db, &group, me.id, &name, &body, s.shield.group_max).await?;
    log::info!("{}: let {name} into {group}", me.name);
    let members = groups::member_count(&s.db, &group).await?;
    groups::tell(&s, &group, "joined", json!({ "who": name, "members": members })).await;
    if wrapped > 0 {
        let epoch = shielded(&s.db, &group).await?.map_or(0, |g| g.epoch);
        groups::tell(&s, &group, "wrapped", json!({ "who": [name.clone()], "epoch": epoch })).await;
    } else {
        joined_with_keys(&s, &group, &name).await;
    }
    tell_keepers(&s, &group, "join_handled", json!({ "name": name, "approved": true }), Some(&name)).await;
    ok(json!({}))
}

async fn deny(State(s): State<AppState>, Path((group, name)): Path<(String, String)>, Me(me): Me) -> Done {
    let (me, group) = keeper_of(&s, me, &group).await?;
    let name = name.trim().to_lowercase();
    let done = sqlx::query("DELETE FROM group_join_requests r USING streamers s WHERE s.id = r.user_id AND r.group_name = $1 AND s.name = $2")
        .bind(&group)
        .bind(&name)
        .execute(&s.db)
        .await?;
    if done.rows_affected() > 0 {
        log::info!("{}: turned {name} away from {group}", me.name);
        tell_keepers(&s, &group, "join_handled", json!({ "name": name, "approved": false }), Some(&name)).await;
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn withdraw(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Done {
    let me = flagged(&s, me)?;
    let group = group_arg(&s, &group).await?;
    sqlx::query("DELETE FROM group_join_requests WHERE group_name = $1 AND user_id = $2").bind(&group).bind(me.id).execute(&s.db).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(crate) async fn room_view(db: &PgPool, group: &str, user: Option<Uuid>, mine: bool) -> Result<(Value, Value), sqlx::Error> {
    let (Some(user), Some(now)) = (user, shielded(db, group).await?) else { return Ok((Value::Null, Value::Null)) };
    if !mine {
        let asked: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM group_join_requests WHERE group_name = $1 AND user_id = $2)").bind(group).bind(user).fetch_one(db).await?;
        return Ok((Value::Null, json!({ "pending": asked })));
    }
    let stand = standing(db, user, group).await?;
    let pending_count = if stand.keeps() {
        let waiting: i64 = sqlx::query_scalar("SELECT count(*) FROM group_join_requests WHERE group_name = $1").bind(group).fetch_one(db).await?;
        waiting
    } else {
        0
    };
    Ok((
        json!({
            "id": now.shield_id,
            "epoch": now.epoch,
            "rotate_since": now.rotate_since,
            "keeper": stand.keeps(),
            "keepers": keeper_names(db, group).await?,
            "pending_count": pending_count,
        }),
        Value::Null,
    ))
}

type SealedRow = (i64, String, Option<Uuid>, String, Option<i64>, Value, bool, i64);

const SEALED_COLUMNS: &str = "l.id, l.channel, l.from_id, COALESCE(s.name, ''), (EXTRACT(EPOCH FROM s.avatar_at))::bigint, l.env, l.embed_hidden,
                              (EXTRACT(EPOCH FROM l.sent_at) * 1000)::bigint
                              FROM sealed_lines l LEFT JOIN streamers s ON s.id = l.from_id";

async fn sealed_json(db: &PgPool, viewer: Option<Uuid>, rows: Vec<SealedRow>) -> Result<Vec<Value>, sqlx::Error> {
    let ids: Vec<i64> = rows.iter().map(|r| r.0).collect();
    let reacts: Vec<(i64, String, i64, Vec<String>, bool)> = sqlx::query_as(
        "SELECT r.line_id, r.emoji, count(*), array_agg(s.name ORDER BY r.reacted_at), COALESCE(bool_or(r.user_id = $2), false)
         FROM sealed_line_reactions r JOIN streamers s ON s.id = r.user_id
         WHERE r.line_id = ANY($1) GROUP BY r.line_id, r.emoji ORDER BY min(r.reacted_at)",
    )
    .bind(&ids)
    .bind(viewer)
    .fetch_all(db)
    .await?;
    let mut badges: HashMap<Uuid, Value> = HashMap::new();
    for id in rows.iter().filter_map(|r| r.2) {
        if let std::collections::hash_map::Entry::Vacant(slot) = badges.entry(id) {
            slot.insert(json!(groups::badges_of(db, Some(id), false).await?));
        }
    }
    Ok(rows
        .into_iter()
        .map(|(id, channel, from_id, from, avatar, env, hidden, at)| {
            let reactions: Vec<Value> = reacts
                .iter()
                .filter(|r| r.0 == id)
                .map(|(_, emoji, count, who, me)| {
                    let mut r = json!({ "emoji": emoji, "count": count, "who": who });
                    if *me {
                        r["me"] = json!(true);
                    }
                    r
                })
                .collect();
            json!({
                "id": format!("s{id}"),
                "from": from,
                "from_id": from_id,
                "verified": from_id.is_some(),
                "streamer": false,
                "oauth_verified": false,
                "groups": from_id.and_then(|u| badges.get(&u).cloned()).unwrap_or_else(|| json!([])),
                "avatar": avatar,
                "at": at,
                "text": "",
                "sealed": env,
                "reactions": reactions,
                "embed_hidden": hidden,
                "channel": channel,
            })
        })
        .collect())
}

pub(crate) async fn sealed_lines_by_id(db: &PgPool, viewer: Option<Uuid>, server: &str, ids: &[i64]) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<SealedRow> = sqlx::query_as(&format!("SELECT {SEALED_COLUMNS} WHERE l.server = $1 AND l.id = ANY($2) ORDER BY l.id")).bind(server).bind(ids).fetch_all(db).await?;
    sealed_json(db, viewer, rows).await
}

struct ChannelAt {
    server: String,
    channel: String,
    uid: Uuid,
    shield: Shielded,
}

async fn sealed_channel(s: &AppState, me: &Account, group: &str, channel: &str) -> Result<ChannelAt, Fail> {
    let (server, channel) = groups::channel_names(group, channel)?;
    let server = group_arg(s, &server).await?;
    let shield = shielded(&s.db, &server).await?.ok_or_else(|| err(StatusCode::NOT_FOUND, NOT_PRIVATE))?;
    let admin = s.admins.iter().any(|a| a.id == me.id);
    if !groups::may_see_text(&s.db, &server, &channel, Some(me.id), admin).await? {
        return Err(err(StatusCode::NOT_FOUND, "no such channel"));
    }
    let uid: Uuid = sqlx::query_scalar("SELECT uid FROM channels WHERE server = $1 AND name = $2").bind(&server).bind(&channel).fetch_one(&s.db).await?;
    Ok(ChannelAt { server, channel, uid, shield })
}

#[derive(Deserialize)]
struct SealedBody {
    sealed: Value,
    #[serde(default)]
    blobs: Vec<String>,
    #[serde(default)]
    mentions: Vec<String>,
}

fn say_refusal(r: crate::chat::Refused) -> Fail {
    let (words, wait) = r.parts();
    match wait {
        Some(wait) => Fail::Api(ApiError::new(StatusCode::TOO_MANY_REQUESTS, words).retry_after(wait.div_ceil(1000) as i64)),
        None if words == "join the server first" => err(StatusCode::FORBIDDEN, words),
        None => err(StatusCode::SERVICE_UNAVAILABLE, words),
    }
}

pub(crate) async fn seers(s: &AppState, server: &str, channel: &str) -> Option<Vec<Uuid>> {
    match crate::voice::seers_of(s, server, channel, None).await {
        Ok(only) => only,
        Err(e) => {
            log::warn!("{server}/{channel}: seers: {e}");
            Some(Vec::new())
        }
    }
}

async fn tell_channel(s: &AppState, server: &str, channel: &str, what: &str, data: Value) {
    match seers(s, server, channel).await {
        Some(only) => crate::presence::publish(&mut s.redis.clone(), &crate::voice::kept_fact(server, what, &data, &only)).await,
        None => groups::tell(s, server, what, data).await,
    }
}

async fn send_sealed(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me, body: Result<Json<SealedBody>, JsonRejection>) -> Done {
    let me = login(me)?;
    let Json(body) = body?;
    let at = sealed_channel(&s, &me, &group, &channel).await?;
    let admin = s.admins.iter().any(|a| a.id == me.id);
    crate::chat::may_say(&s.db, &s.redis, &at.server, &at.channel, me.id, admin).await.map_err(say_refusal)?;
    crate::auth::limit(&s, &format!("rl:sealed:{}:{}", me.id, at.server), SEALED_WINDOW_SECS, SEALED_BURST, crate::chat::SLOW_DOWN).await?;
    if at.shield.rotate_since.is_some() {
        return Err(err(StatusCode::CONFLICT, UPDATING));
    }
    let blobs = crate::shield_media::blob_ids(&body.blobs)?;
    if body.mentions.len() > MAX_MENTIONS {
        return Err(err(StatusCode::BAD_REQUEST, "too many mentions"));
    }
    let mut mentions: Vec<String> = body.mentions.iter().map(|m| m.trim().trim_start_matches('@').to_lowercase()).filter(|m| !m.is_empty()).collect();
    mentions.sort();
    mentions.dedup();
    let (kid, ed) = my_key(&s.db, me.id).await?;
    let place = Place { sid: at.shield.shield_id, cid: at.uid, epoch: at.shield.epoch };
    let mid = check_group_env(&body.sealed, &place, &Author { id: me.id, kid: &kid, ed: &ed })?;
    let id = insert_sealed(&s.db, &at, me.id, &body.sealed, &mid, &blobs).await?;
    let line = sealed_lines_by_id(&s.db, Some(me.id), &at.server, &[id]).await?.into_iter().next().ok_or_else(|| err(StatusCode::NOT_FOUND, "no such line"))?;
    let admins: Vec<Uuid> = s.admins.iter().map(|a| a.id).collect();
    let told = crate::notify::mentioned_sealed(&s.db, &s.redis, crate::notify::Place::Channel(&at.server, &at.channel), me.id, &mentions, &admins).await;
    crate::notify::channel_line_sealed(&s.db, &s.redis, &at.server, &at.channel, me.id, &admins, &told).await;
    tell_channel(&s, &at.server, &at.channel, "sealed", json!({ "channel": at.channel, "line": line })).await;
    log::info!("{}: sealed line in {}/{} ({} blobs)", me.name, at.server, at.channel, blobs.len());
    Ok(no_store(StatusCode::CREATED, line))
}

async fn insert_sealed(db: &PgPool, at: &ChannelAt, me: Uuid, env: &Value, mid: &[u8; 16], blobs: &[Uuid]) -> Result<i64, Fail> {
    let mut tx = db.begin().await?;
    let made: Result<i64, sqlx::Error> = sqlx::query_scalar(
        "INSERT INTO sealed_lines (server, channel, from_id, epoch, v, env, mid) VALUES ($1, $2, $3, $4, 1, $5, $6) RETURNING id",
    )
    .bind(&at.server)
    .bind(&at.channel)
    .bind(me)
    .bind(at.shield.epoch)
    .bind(env)
    .bind(&mid[..])
    .fetch_one(&mut *tx)
    .await;
    let id = match made {
        Ok(id) => id,
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Err(err(StatusCode::CONFLICT, "already sent")),
        Err(e) => return Err(e.into()),
    };
    if !blobs.is_empty() {
        let moved = sqlx::query(
            "UPDATE shield_blobs SET line_id = $1, posted_at = now()
             WHERE id = ANY($2) AND created_by = $3 AND place_kind = 'group' AND place_group = $4 AND posted_at IS NULL",
        )
        .bind(id)
        .bind(blobs)
        .bind(me)
        .bind(&at.server)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if moved != blobs.len() as u64 {
            return Err(err(StatusCode::BAD_REQUEST, "bad media"));
        }
    }
    tx.commit().await?;
    Ok(id)
}

#[derive(Deserialize)]
struct PageQuery {
    before: Option<String>,
    around: Option<String>,
    limit: Option<i64>,
}

async fn page_sealed(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me, q: Result<Query<PageQuery>, QueryRejection>) -> Done {
    let me = login(me)?;
    let Query(q) = q.map_err(|_| err(StatusCode::BAD_REQUEST, "bad query"))?;
    let at = sealed_channel(&s, &me, &group, &channel).await?;
    let limit = q.limit.unwrap_or(PAGE).clamp(1, MAX_PAGE);
    let pick = |raw: &Option<String>| raw.as_deref().map(|r| line_id(r).ok_or_else(|| err(StatusCode::BAD_REQUEST, "bad id"))).transpose();
    let (before, around) = (pick(&q.before)?, pick(&q.around)?);
    let older_sql = format!("SELECT {SEALED_COLUMNS} WHERE l.server = $1 AND l.channel = $2 AND l.id < $3 ORDER BY l.id DESC LIMIT $4");
    let (top, want, newer) = match around {
        Some(mid) => {
            let half = (limit / 2).max(1);
            let newer: Vec<SealedRow> = sqlx::query_as(&format!("SELECT {SEALED_COLUMNS} WHERE l.server = $1 AND l.channel = $2 AND l.id > $3 ORDER BY l.id LIMIT $4"))
                .bind(&at.server)
                .bind(&at.channel)
                .bind(mid)
                .bind(limit - half)
                .fetch_all(&s.db)
                .await?;
            (mid + 1, half, newer)
        }
        None => (before.unwrap_or(i64::MAX), limit, Vec::new()),
    };
    let mut rows: Vec<SealedRow> = sqlx::query_as(&older_sql).bind(&at.server).bind(&at.channel).bind(top).bind(want + 1).fetch_all(&s.db).await?;
    let more = rows.len() as i64 > want;
    rows.truncate(want as usize);
    rows.reverse();
    let next = if more { rows.first().map(|r| format!("s{}", r.0)) } else { None };
    rows.extend(newer);
    let lines = sealed_json(&s.db, Some(me.id), rows).await?;
    ok(json!({ "lines": lines, "next": next }))
}

#[derive(Deserialize)]
struct ReactBody {
    emoji: String,
    on: bool,
}

async fn react_sealed(State(s): State<AppState>, Path((group, channel, id)): Path<(String, String, String)>, Me(me): Me, body: Result<Json<ReactBody>, JsonRejection>) -> Done {
    let me = login(me)?;
    let Json(body) = body?;
    let at = sealed_channel(&s, &me, &group, &channel).await?;
    if !standing(&s.db, me.id, &at.server).await?.member {
        return Err(err(StatusCode::FORBIDDEN, "join the server first"));
    }
    let timed_out: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM timeouts WHERE group_name = $1 AND user_id = $2 AND until > now())").bind(&at.server).bind(me.id).fetch_one(&s.db).await?;
    if timed_out {
        return Err(err(StatusCode::FORBIDDEN, "timed out"));
    }
    crate::auth::limit(&s, &format!("rl:sealedreact:{}", me.id), SEALEDREACT_WINDOW_SECS, SEALEDREACT_MAX, crate::chat::SLOW_DOWN).await?;
    let id = line_id(&id).ok_or_else(|| err(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE))?;
    let emoji = body.emoji.trim().to_owned();
    if !crate::reactions::allowed(&emoji) {
        return Err(err(StatusCode::BAD_REQUEST, "bad emoji"));
    }
    let there: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM sealed_lines WHERE id = $1 AND server = $2 AND channel = $3)").bind(id).bind(&at.server).bind(&at.channel).fetch_one(&s.db).await?;
    if !there {
        return Err(err(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE));
    }
    let changed = if body.on {
        sqlx::query("INSERT INTO sealed_line_reactions (line_id, emoji, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING").bind(id).bind(&emoji).bind(me.id).execute(&s.db).await?
    } else {
        sqlx::query("DELETE FROM sealed_line_reactions WHERE line_id = $1 AND emoji = $2 AND user_id = $3").bind(id).bind(&emoji).bind(me.id).execute(&s.db).await?
    }
    .rows_affected()
        > 0;
    let line = sealed_lines_by_id(&s.db, Some(me.id), &at.server, &[id]).await?;
    let reactions = line.first().map_or_else(|| json!([]), |l| l["reactions"].clone());
    if changed {
        tell_channel(&s, &at.server, &at.channel, "sealed_react", json!({ "channel": at.channel, "id": format!("s{id}"), "emoji": emoji, "who": me.name, "on": body.on })).await;
    }
    ok(json!({ "reactions": reactions }))
}

pub(crate) struct SealedAt {
    pub(crate) server: String,
    pub(crate) channel: String,
    pub(crate) id: i64,
}

pub(crate) async fn may_touch_sealed(s: &AppState, who: &Account, group: &str, channel: &str, id: i64) -> Result<(SealedAt, Option<Uuid>), ApiError> {
    let (server, channel) = groups::channel_names(group, channel)?;
    let server = crate::group_mod::server(&s.db, &server).await?;
    let admin = s.admins.iter().any(|a| a.id == who.id);
    if !groups::may_see_text(&s.db, &server, &channel, Some(who.id), admin).await? {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    }
    let author: Option<Option<Uuid>> = sqlx::query_scalar("SELECT from_id FROM sealed_lines WHERE id = $1 AND server = $2 AND channel = $3").bind(id).bind(&server).bind(&channel).fetch_optional(&s.db).await?;
    let Some(author) = author else { return Err(ApiError::new(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE)) };
    Ok((SealedAt { server, channel, id }, author))
}

pub(crate) async fn unsay(s: &AppState, at: &SealedAt) -> Result<(), ApiError> {
    let blobs: Option<Vec<Uuid>> = sqlx::query_scalar(
        "WITH gone AS (DELETE FROM sealed_lines WHERE id = $1 AND server = $2 AND channel = $3 RETURNING id),
              blobs AS (DELETE FROM shield_blobs WHERE line_id IN (SELECT id FROM gone) RETURNING id)
         SELECT ARRAY(SELECT id FROM blobs) FROM gone",
    )
    .bind(at.id)
    .bind(&at.server)
    .bind(&at.channel)
    .fetch_optional(&s.db)
    .await?;
    let Some(blobs) = blobs else { return Err(ApiError::new(StatusCode::NOT_FOUND, crate::chat::NO_SUCH_LINE)) };
    let sid = format!("s{}", at.id);
    let unpinned = sqlx::query("DELETE FROM channel_pins WHERE server = $1 AND channel = $2 AND message_id = $3").bind(&at.server).bind(&at.channel).bind(&sid).execute(&s.db).await?;
    if unpinned.rows_affected() > 0 {
        groups::tell(s, &at.server, "unpin", json!({ "channel": at.channel, "id": sid })).await;
    }
    tell_channel(s, &at.server, &at.channel, "sealed_delete", json!({ "channel": at.channel, "id": sid })).await;
    crate::shield_media::forget(s, &blobs).await;
    Ok(())
}

pub(crate) async fn hide_sealed_embed(s: &AppState, at: &SealedAt) -> Result<(), ApiError> {
    sqlx::query("UPDATE sealed_lines SET embed_hidden = true WHERE id = $1 AND server = $2 AND channel = $3").bind(at.id).bind(&at.server).bind(&at.channel).execute(&s.db).await?;
    tell_channel(s, &at.server, &at.channel, "sealed_embed", json!({ "channel": at.channel, "id": format!("s{}", at.id), "hidden": true })).await;
    Ok(())
}

pub(crate) async fn member_sealed(db: &PgPool, viewer: Uuid, server: &str, channels: &[String], user: Uuid) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<SealedRow> = sqlx::query_as(&format!("SELECT {SEALED_COLUMNS} WHERE l.server = $1 AND l.channel = ANY($2) AND l.from_id = $3 ORDER BY l.id DESC LIMIT $4"))
        .bind(server)
        .bind(channels)
        .bind(user)
        .bind(PAGE)
        .fetch_all(db)
        .await?;
    sealed_json(db, Some(viewer), rows).await
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/groups/{group}/shield", get(get_shield).post(flip))
        .route("/api/groups/{group}/shield/keys", get(get_keys))
        .route("/api/groups/{group}/shield/epochs", post(new_epoch))
        .route("/api/groups/{group}/shield/rotation/claim", post(claim))
        .route("/api/groups/{group}/shield/wraps", post(post_wraps))
        .route("/api/groups/{group}/keepers", put(put_keepers))
        .route("/api/groups/{group}/invites", get(list_invites).post(make_invite))
        .route("/api/groups/{group}/invites/{code}", axum::routing::delete(revoke_invite))
        .route("/api/groups/join/{code}", get(preview_invite).post(redeem))
        .route("/api/groups/{group}/join-requests", get(join_requests))
        .route("/api/groups/{group}/join-requests/mine", axum::routing::delete(withdraw))
        .route("/api/groups/{group}/join-requests/{name}/approve", post(approve))
        .route("/api/groups/{group}/join-requests/{name}/deny", post(deny))
        .route("/api/groups/{group}/channels/{channel}/sealed", get(page_sealed).post(send_sealed))
        .route("/api/groups/{group}/channels/{channel}/sealed/{id}/react", put(react_sealed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    struct Who {
        id: Uuid,
        sk: SigningKey,
        kid: [u8; 16],
    }

    impl Who {
        fn new(seed: u8) -> Self {
            Who { id: Uuid::from_u128(u128::from(seed) << 64 | 0x4000_8000_0000_0000_0000), sk: SigningKey::from_bytes(&[seed; 32]), kid: [seed; 16] }
        }

        fn ed(&self) -> [u8; 32] {
            self.sk.verifying_key().to_bytes()
        }

        fn epoch(&self, sid: Uuid, n: i32, reason: &str, members: &[Uuid]) -> EpochIn {
            let e = Epoch {
                n,
                creator: self.id,
                creator_kid: self.kid,
                commit: [9; 32],
                prev: (n > 1).then_some([8; 40]),
                members_hash: members_hash(members),
                reason: reason.into(),
                sig: [0; 64],
            };
            let sig = self.sk.sign(&epoch_transcript(sid, &e)).to_bytes();
            EpochIn {
                epoch: i64::from(n),
                created_by: self.id.to_string(),
                creator_kid: B64U.encode(self.kid),
                commit: B64U.encode(e.commit),
                prev: e.prev.map(|p| B64U.encode(p)),
                members_hash: B64U.encode(e.members_hash),
                reason: reason.into(),
                sig: B64U.encode(sig),
            }
        }

        fn wrap(&self, sid: Uuid, n: i32, to: Uuid, kid: [u8; 16]) -> WrapIn {
            let w = Wrap { user: to, n, recipient_kid: kid, wrapper: self.id, wrapper_kid: self.kid, epk: [5; 32], w: [6; 40], sig: [0; 64] };
            let sig = self.sk.sign(&wrap_transcript(sid, &w)).to_bytes();
            WrapIn {
                user: to.to_string(),
                epoch: i64::from(n),
                recipient_kid: B64U.encode(kid),
                wrapper: self.id.to_string(),
                wrapper_kid: B64U.encode(self.kid),
                epk: B64U.encode(w.epk),
                w: B64U.encode(w.w),
                sig: B64U.encode(sig),
            }
        }
    }

    fn sid() -> Uuid {
        Uuid::parse_str("44444444-4444-4444-8444-444444444444").unwrap()
    }

    fn member(w: &Who, name: &str, keyed: bool) -> Member {
        Member { id: w.id, name: name.into(), owner: false, kid: keyed.then(|| w.kid.to_vec()) }
    }

    #[test]
    fn the_members_hash_is_over_sorted_ids_whatever_order_they_come_in() {
        let (a, b) = (Who::new(1).id, Who::new(2).id);
        assert_eq!(members_hash(&[a, b]), members_hash(&[b, a, b]));
        let mut want = Sha256::new();
        want.update(a.as_bytes());
        want.update(b.as_bytes());
        assert_eq!(members_hash(&[b, a]), <[u8; 32]>::from(want.finalize()));
    }

    #[test]
    fn a_well_signed_epoch_passes_and_every_bent_field_is_refused() {
        let (alice, bob) = (Who::new(1), Who::new(2));
        let ed = alice.ed();
        let by = Author { id: alice.id, kid: &alice.kid, ed: &ed };
        let members = [alice.id, bob.id];
        let good = alice.epoch(sid(), 1, "create", &members);
        let e = check_epoch(&good, sid(), 1, &by, &members).unwrap();
        assert_eq!((e.n, e.prev, e.reason.as_str()), (1, None, "create"));
        let two = alice.epoch(sid(), 2, "remove", &members);
        assert!(check_epoch(&two, sid(), 2, &by, &members).is_ok());

        assert_eq!(check_epoch(&two, sid(), 3, &by, &members), Err(Refusal::Stale(2)));
        assert_eq!(check_epoch(&good, sid(), 1, &by, &[alice.id]), Err(Refusal::Bad("members hash")));
        assert_eq!(check_epoch(&good, sid(), 1, &by, &[bob.id]), Err(Refusal::Bad("not a member")));
        let other = Uuid::parse_str("44444444-4444-4444-8444-444444444445").unwrap();
        assert_eq!(check_epoch(&good, other, 1, &by, &members), Err(Refusal::Bad("bad signature")));
        let mut forged = good.clone();
        forged.commit = B64U.encode([1u8; 32]);
        assert_eq!(check_epoch(&forged, sid(), 1, &by, &members), Err(Refusal::Bad("bad signature")));
        let mut theirs = bob.epoch(sid(), 1, "create", &members);
        assert_eq!(check_epoch(&theirs, sid(), 1, &by, &members), Err(Refusal::Bad("not from you")));
        theirs.created_by = alice.id.to_string();
        assert_eq!(check_epoch(&theirs, sid(), 1, &by, &members), Err(Refusal::Bad("keys changed")));
        let mut prev_on_one = good.clone();
        prev_on_one.prev = Some(B64U.encode([8u8; 40]));
        assert_eq!(check_epoch(&prev_on_one, sid(), 1, &by, &members), Err(Refusal::Bad("bad epoch")));
        let mut no_prev = two.clone();
        no_prev.prev = None;
        assert_eq!(check_epoch(&no_prev, sid(), 2, &by, &members), Err(Refusal::Bad("bad epoch")));
        let create_again = alice.epoch(sid(), 2, "create", &members);
        assert_eq!(check_epoch(&create_again, sid(), 2, &by, &members), Err(Refusal::Bad("bad epoch")));
        let odd = alice.epoch(sid(), 2, "because", &members);
        assert_eq!(check_epoch(&odd, sid(), 2, &by, &members), Err(Refusal::Bad("bad epoch")));
    }

    #[test]
    fn wraps_must_be_signed_by_the_caller_for_this_epoch_once_each() {
        let (alice, bob, carol) = (Who::new(1), Who::new(2), Who::new(3));
        let ed = alice.ed();
        let by = Author { id: alice.id, kid: &alice.kid, ed: &ed };
        let wraps = vec![alice.wrap(sid(), 1, alice.id, alice.kid), alice.wrap(sid(), 1, bob.id, bob.kid)];
        assert_eq!(check_wraps(&wraps, sid(), 1, &by, 500).unwrap().len(), 2);
        assert_eq!(check_wraps(&wraps, sid(), 1, &by, 1), Err(Refusal::Bad("too many wraps")));
        assert_eq!(check_wraps(&wraps, sid(), 2, &by, 500), Err(Refusal::Stale(2)));
        let twice = vec![alice.wrap(sid(), 1, bob.id, bob.kid), alice.wrap(sid(), 1, bob.id, bob.kid)];
        assert_eq!(check_wraps(&twice, sid(), 1, &by, 500), Err(Refusal::Bad("bad wrap")));
        assert_eq!(check_wraps(&[carol.wrap(sid(), 1, bob.id, bob.kid)], sid(), 1, &by, 500), Err(Refusal::Bad("not from you")));
        let mut low = alice.wrap(sid(), 1, bob.id, bob.kid);
        low.epk = B64U.encode([0u8; 32]);
        assert_eq!(check_wraps(&[low], sid(), 1, &by, 500), Err(Refusal::Bad("bad wrap")));
        let mut moved = alice.wrap(sid(), 1, bob.id, bob.kid);
        moved.user = carol.id.to_string();
        assert_eq!(check_wraps(&[moved], sid(), 1, &by, 500), Err(Refusal::Bad("bad signature")));
    }

    #[test]
    fn a_new_epoch_covers_exactly_the_keyed_members_and_never_a_removed_one() {
        let (alice, bob, carol, dave) = (Who::new(1), Who::new(2), Who::new(3), Who::new(4));
        let ed = alice.ed();
        let by = Author { id: alice.id, kid: &alice.kid, ed: &ed };
        let roster = vec![member(&alice, "alice", true), member(&bob, "bob", true), member(&dave, "dave", false)];
        let wrap = |w: &Who| alice.wrap(sid(), 2, w.id, w.kid);
        let full = check_wraps(&[wrap(&alice), wrap(&bob)], sid(), 2, &by, 500).unwrap();
        assert_eq!(coverage(&full, &roster, true), Ok(()));
        let short = check_wraps(&[wrap(&alice)], sid(), 2, &by, 500).unwrap();
        assert_eq!(coverage(&short, &roster, true), Err(Refusal::Missing { missing: vec!["bob".into()], extra: vec![] }));
        let kicked = check_wraps(&[wrap(&alice), wrap(&bob), wrap(&carol)], sid(), 2, &by, 500).unwrap();
        assert_eq!(coverage(&kicked, &roster, true), Err(Refusal::Missing { missing: vec![], extra: vec![carol.id.to_string()] }));
        let old_kid = check_wraps(&[wrap(&alice), alice.wrap(sid(), 2, bob.id, [7; 16])], sid(), 2, &by, 500).unwrap();
        assert!(matches!(coverage(&old_kid, &roster, true), Err(Refusal::Missing { .. })));
        let keyless = check_wraps(&[alice.wrap(sid(), 2, dave.id, dave.kid)], sid(), 2, &by, 500).unwrap();
        assert!(coverage(&keyless, &roster, false).is_err());
        let handoff = check_wraps(&[wrap(&bob)], sid(), 2, &by, 500).unwrap();
        assert_eq!(coverage(&handoff, &roster, false), Ok(()));
        let hash = members_hash(&keyed(&roster));
        assert_eq!(hash, members_hash(&[bob.id, alice.id]));
    }

    fn vector_message() -> (Value, Uuid, [u8; 16], [u8; 32]) {
        let v: Value = serde_json::from_str(include_str!("../../frontend/tests/shield-vectors.json")).unwrap();
        let g = &v["group"];
        let alice = Uuid::parse_str(v["alice"]["uuid"].as_str().unwrap()).unwrap();
        let kid: [u8; 16] = B64U.decode(v["alice"]["kid_b64u"].as_str().unwrap()).unwrap().try_into().unwrap();
        let ed: [u8; 32] = B64U.decode(v["alice"]["ed25519_pk_b64u"].as_str().unwrap()).unwrap().try_into().unwrap();
        let hex = |s: &str| (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect::<Vec<u8>>();
        let m = &g["message"];
        let wire = json!({
            "v": 1,
            "t": "group",
            "sid": g["shield_id"],
            "cid": g["channel_uid"],
            "epoch": 2,
            "from": alice,
            "mid": B64U.encode(hex(m["mid"].as_str().unwrap())),
            "ts": m["ts"],
            "skid": B64U.encode(kid),
            "iv": B64U.encode(hex(m["iv_hex"].as_str().unwrap())),
            "ct": m["ct_b64u"],
            "sig": m["sig_b64u"],
        });
        (wire, alice, kid, ed)
    }

    #[test]
    fn the_vector_group_line_passes_the_server_checks_and_bent_copies_do_not() {
        let (wire, alice, kid, ed) = vector_message();
        let by = Author { id: alice, kid: &kid, ed: &ed };
        let cid = Uuid::parse_str("55555555-5555-4555-8555-555555555555").unwrap();
        let place = Place { sid: sid(), cid, epoch: 2 };
        assert_eq!(check_group_env(&wire, &place, &by).unwrap(), [6u8; 16]);
        assert_eq!(check_group_env(&wire, &Place { epoch: 3, ..place }, &by), Err(Refusal::Stale(3)));
        let place = Place { sid: sid(), cid, epoch: 2 };
        assert_eq!(check_group_env(&wire, &Place { cid: sid(), ..place }, &by), Err(Refusal::Bad("wrong chat")));
        let place = Place { sid: sid(), cid, epoch: 2 };
        let mut ct = wire.clone();
        let mut raw = B64U.decode(ct["ct"].as_str().unwrap()).unwrap();
        raw[0] ^= 1;
        ct["ct"] = json!(B64U.encode(raw));
        assert_eq!(check_group_env(&ct, &place, &by), Err(Refusal::Bad("bad signature")));
        let mut ts = wire.clone();
        ts["ts"] = json!(1);
        assert_eq!(check_group_env(&ts, &place, &by), Err(Refusal::Bad("bad signature")));
        let mut extra = wire.clone();
        extra["text"] = json!("hi");
        assert_eq!(check_group_env(&extra, &place, &by), Err(Refusal::Bad("bad envelope")));
        let other = Who::new(9);
        assert_eq!(check_group_env(&wire, &place, &Author { id: other.id, kid: &kid, ed: &ed }), Err(Refusal::Bad("not from you")));
        assert_eq!(check_group_env(&wire, &place, &Author { id: alice, kid: &[1; 16], ed: &ed }), Err(Refusal::Bad("keys changed")));
        let mut big = wire.clone();
        big["ct"] = json!("A".repeat(MAX_ENV_BYTES));
        assert_eq!(check_group_env(&big, &place, &by), Err(Refusal::TooBig));
    }

    #[test]
    fn sealed_ids_read_only_the_s_form_and_invite_codes_are_22_url_safe_chars() {
        assert_eq!(sealed_id("s42"), Some(42));
        assert_eq!(sealed_id("42"), None);
        assert_eq!(sealed_id("s0"), None);
        assert_eq!(sealed_id("1700000000000-0"), None);
        assert_eq!(line_id("42"), Some(42));
        let code = invite_code();
        assert!(valid_code(&code), "{code}");
        assert!(!valid_code("short") && !valid_code(&"a/".repeat(11)));
    }

    #[test]
    fn with_the_groups_flag_off_every_new_group_route_is_a_404() {
        let c = shield::Config::from_vars(|_| None);
        assert!(!c.groups);
        let me = Account { id: Uuid::nil(), name: "billy".into() };
        assert_eq!(shield::gate_with(&c, Some(me), c.groups).unwrap_err().status(), StatusCode::NOT_FOUND);
        let on = shield::Config::from_vars(|k| (k == "SHIELD_GROUPS").then(|| "1".to_string()));
        assert!(on.groups && on.group_max == 500);
    }

    #[test]
    fn refusals_say_what_the_client_needs() {
        assert_eq!(Refusal::Stale(4).status(), StatusCode::CONFLICT);
        assert_eq!(Refusal::Stale(4).body(), json!({ "error": "stale epoch", "epoch": 4 }));
        let missing = Refusal::Missing { missing: vec!["bob".into()], extra: vec![] };
        assert_eq!(missing.status(), StatusCode::CONFLICT);
        assert_eq!(missing.body()["missing"], json!(["bob"]));
    }

    mod db {
        use super::*;
        use crate::auth::tests::{row, test_db};

        struct Room {
            pool: PgPool,
            group: String,
            owner: Who,
            bob: Who,
            carol: Who,
            names: [String; 3],
        }

        async fn key_for(pool: &PgPool, w: &Who) {
            sqlx::query("INSERT INTO shield_keys (user_id, kid, x25519, ed25519, binding_sig, created_ms) VALUES ($1, $2, $3, $4, $5, 0)")
                .bind(w.id)
                .bind(&w.kid[..])
                .bind(&[9u8; 32][..])
                .bind(&w.ed()[..])
                .bind(&[0u8; 64][..])
                .execute(pool)
                .await
                .unwrap();
        }

        async fn room(tag: &str) -> Room {
            let pool = test_db().await;
            let _ = std::env::var("REDIS_URL");
            let run = format!("{}{}", std::process::id(), rand::random::<u16>());
            let names = [format!("sgo{tag}{run}"), format!("sgb{tag}{run}"), format!("sgc{tag}{run}")];
            let mut ids = Vec::new();
            for n in &names {
                ids.push(row(&pool, n, Some("hash")).await);
            }
            let seed = rand::random::<u8>() | 1;
            let mut owner = Who::new(seed);
            let mut bob = Who::new(seed.wrapping_add(2));
            let mut carol = Who::new(seed.wrapping_add(4));
            owner.id = ids[0];
            bob.id = ids[1];
            carol.id = ids[2];
            owner.kid = rand::random();
            bob.kid = rand::random();
            carol.kid = rand::random();
            let group = format!("sg{tag}{run}");
            sqlx::query("INSERT INTO groups (name, badge, color, created_by_id, public) VALUES ($1, 'SG', '#ffffff', $2, false)").bind(&group).bind(owner.id).execute(&pool).await.unwrap();
            for (i, w) in [&owner, &bob].into_iter().enumerate() {
                sqlx::query("INSERT INTO memberships (name, group_name, user_id, owner) VALUES ($1, $2, $3, $4)").bind(&names[i]).bind(&group).bind(w.id).bind(i == 0).execute(&pool).await.unwrap();
                key_for(&pool, w).await;
            }
            key_for(&pool, &carol).await;
            Room { pool, group, owner, bob, carol, names }
        }

        impl Room {
            fn flip_body(&self, sid: Uuid, to: &[&Who]) -> FlipBody {
                FlipBody {
                    shield_id: sid.to_string(),
                    epoch: self.owner.epoch(sid, 1, "create", &[self.owner.id, self.bob.id]),
                    wraps: to.iter().map(|w| self.owner.wrap(sid, 1, w.id, w.kid)).collect(),
                    keepers: vec![],
                }
            }

            fn account(&self, i: usize, w: &Who) -> Account {
                Account { id: w.id, name: self.names[i].clone() }
            }

            async fn drop(self) {
                sqlx::query("DELETE FROM groups WHERE name = $1").bind(&self.group).execute(&self.pool).await.unwrap();
                sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![self.owner.id, self.bob.id, self.carol.id]).execute(&self.pool).await.unwrap();
            }
        }

        #[tokio::test]
        #[ignore]
        async fn shield_groups_flip_needs_every_wrap_then_a_kick_rotates_and_the_kicked_get_nothing() {
            let r = room("f").await;
            let sid = Uuid::from_u128(rand::random::<u128>() & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62));
            let short = flip_core(&r.pool, &r.group, r.owner.id, &r.flip_body(sid, &[&r.owner]), 500).await.unwrap_err();
            assert_eq!(short.status(), StatusCode::CONFLICT);
            assert!(matches!(short, Fail::No(Refusal::Missing { ref missing, .. }) if missing == &vec![r.names[1].clone()]));
            assert!(shielded(&r.pool, &r.group).await.unwrap().is_none(), "nothing changed");
            let not_owner = flip_core(&r.pool, &r.group, r.bob.id, &r.flip_body(sid, &[&r.owner, &r.bob]), 500).await.unwrap_err();
            assert_eq!(not_owner.status(), StatusCode::FORBIDDEN);
            let too_small = flip_core(&r.pool, &r.group, r.owner.id, &r.flip_body(sid, &[&r.owner, &r.bob]), 1).await.unwrap_err();
            assert_eq!(too_small.status(), StatusCode::CONFLICT);
            assert_eq!(flip_core(&r.pool, &r.group, r.owner.id, &r.flip_body(sid, &[&r.owner, &r.bob]), 500).await.unwrap(), sid);
            let g = shielded(&r.pool, &r.group).await.unwrap().unwrap();
            assert_eq!((g.shield_id, g.epoch, g.rotate_since), (sid, 1, None));
            assert_eq!(my_wraps(&r.pool, &r.group, r.bob.id).await.unwrap().len(), 1);
            let again = flip_core(&r.pool, &r.group, r.owner.id, &r.flip_body(Uuid::from_u128(rand::random::<u128>() & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62)), &[&r.owner, &r.bob]), 500).await.unwrap_err();
            assert_eq!(again.status(), StatusCode::CONFLICT);
            assert!(refuse_public(&r.pool, &r.group, true).await.is_err());

            let unasked = EpochBody { epoch: r.bob.epoch(sid, 2, "manual", &[r.owner.id, r.bob.id]), wraps: vec![r.bob.wrap(sid, 2, r.owner.id, r.owner.kid), r.bob.wrap(sid, 2, r.bob.id, r.bob.kid)] };
            assert_eq!(epoch_core(&r.pool, &r.group, r.bob.id, &unasked, 500).await.unwrap_err().status(), StatusCode::FORBIDDEN, "no rotation is owed and bob keeps nothing");

            let (gone, since) = remove(&r.pool, r.bob.id, &r.group).await.unwrap();
            assert!(gone && since.is_some(), "a kick sets rotate_since in the same transaction");
            assert!(shielded(&r.pool, &r.group).await.unwrap().unwrap().rotate_since.is_some());
            assert!(my_wraps(&r.pool, &r.group, r.bob.id).await.unwrap().is_empty(), "the kicked member's wraps went with the membership");
            assert!(!standing(&r.pool, r.bob.id, &r.group).await.unwrap().member, "every members-only route answers 403");

            let with_bob = EpochBody { epoch: r.owner.epoch(sid, 2, "remove", &[r.owner.id, r.bob.id]), wraps: vec![r.owner.wrap(sid, 2, r.owner.id, r.owner.kid), r.owner.wrap(sid, 2, r.bob.id, r.bob.kid)] };
            assert_eq!(epoch_core(&r.pool, &r.group, r.owner.id, &with_bob, 500).await.unwrap_err().status(), StatusCode::CONFLICT);
            let stale = EpochBody { epoch: r.owner.epoch(sid, 3, "remove", &[r.owner.id]), wraps: vec![r.owner.wrap(sid, 3, r.owner.id, r.owner.kid)] };
            assert!(matches!(epoch_core(&r.pool, &r.group, r.owner.id, &stale, 500).await.unwrap_err(), Fail::No(Refusal::Stale(1))));
            let good = EpochBody { epoch: r.owner.epoch(sid, 2, "remove", &[r.owner.id]), wraps: vec![r.owner.wrap(sid, 2, r.owner.id, r.owner.kid)] };
            assert_eq!(epoch_core(&r.pool, &r.group, r.owner.id, &good, 500).await.unwrap().n, 2);
            let g = shielded(&r.pool, &r.group).await.unwrap().unwrap();
            assert_eq!((g.epoch, g.rotate_since), (2, None));
            let (gone, since) = remove(&r.pool, r.bob.id, &r.group).await.unwrap();
            assert!(!gone && since.is_none(), "removing a non-member rotates nothing");
            r.drop().await;
        }

        #[tokio::test]
        #[ignore]
        async fn shield_groups_invites_hold_their_limits_and_bans() {
            let r = room("i").await;
            let sid = Uuid::from_u128(rand::random::<u128>() & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62));
            flip_core(&r.pool, &r.group, r.owner.id, &r.flip_body(sid, &[&r.owner, &r.bob]), 500).await.unwrap();
            let make = |max: Option<i32>, auto: bool| {
                let pool = r.pool.clone();
                let group = r.group.clone();
                let by = r.owner.id;
                async move {
                    let code = invite_code();
                    sqlx::query("INSERT INTO group_invites (code, group_name, created_by, max_uses, auto_approve) VALUES ($1, $2, $3, $4, $5)")
                        .bind(&code)
                        .bind(&group)
                        .bind(by)
                        .bind(max)
                        .bind(auto)
                        .execute(&pool)
                        .await
                        .unwrap();
                    code
                }
            };
            let carol = r.account(2, &r.carol);
            let once = make(Some(1), true).await;
            assert!(matches!(redeem_core(&r.pool, &once, &carol).await.unwrap().1, Redeemed::Joined));
            assert!(standing(&r.pool, carol.id, &r.group).await.unwrap().member);
            assert_eq!(pending_of(&r.pool, &r.group, 1).await.unwrap().iter().map(|p| p.1).collect::<Vec<_>>(), vec![carol.id], "carol waits for a keeper's wrap");
            let (_, since) = remove(&r.pool, carol.id, &r.group).await.unwrap();
            assert!(since.is_some());
            sqlx::query("UPDATE groups SET shield_rotate_since = NULL WHERE name = $1").bind(&r.group).execute(&r.pool).await.unwrap();
            assert_eq!(redeem_core(&r.pool, &once, &carol).await.unwrap_err().status(), StatusCode::GONE, "max_uses 1: the second use is refused");

            let revoked = make(None, true).await;
            sqlx::query("UPDATE group_invites SET revoked_at = now() WHERE code = $1").bind(&revoked).execute(&r.pool).await.unwrap();
            assert_eq!(redeem_core(&r.pool, &revoked, &carol).await.unwrap_err().status(), StatusCode::GONE);

            let asks = make(None, false).await;
            assert!(matches!(redeem_core(&r.pool, &asks, &carol).await.unwrap().1, Redeemed::Pending));
            assert!(!standing(&r.pool, carol.id, &r.group).await.unwrap().member, "a non-auto invite makes a join request");
            let none = WrapsBody { wraps: vec![] };
            let refused = approve_core(&r.pool, &r.group, r.owner.id, &r.names[2], &none, 500).await.unwrap_err();
            assert_eq!(refused.status(), StatusCode::CONFLICT, "approving without a wrap for a user with keys is a 409");
            assert_eq!(approve_core(&r.pool, &r.group, r.bob.id, &r.names[2], &none, 500).await.unwrap_err().status(), StatusCode::FORBIDDEN, "bob keeps nothing");
            let wrapped = WrapsBody { wraps: vec![r.owner.wrap(sid, 1, carol.id, r.carol.kid)] };
            assert_eq!(approve_core(&r.pool, &r.group, r.owner.id, &r.names[2], &wrapped, 500).await.unwrap(), (carol.id, 1));
            assert_eq!(my_wraps(&r.pool, &r.group, carol.id).await.unwrap().len(), 1);
            assert!(pending_of(&r.pool, &r.group, 1).await.unwrap().is_empty());

            remove(&r.pool, carol.id, &r.group).await.unwrap();
            sqlx::query("INSERT INTO bans (group_name, user_id, by_id, reason) VALUES ($1, $2, $3, '')").bind(&r.group).bind(carol.id).bind(r.owner.id).execute(&r.pool).await.unwrap();
            let open = make(None, true).await;
            assert_eq!(redeem_core(&r.pool, &open, &carol).await.unwrap_err().status(), StatusCode::FORBIDDEN, "a banned user can't come back by invite");
            let uses: i32 = sqlx::query_scalar("SELECT uses FROM group_invites WHERE code = $1").bind(&open).fetch_one(&r.pool).await.unwrap();
            assert_eq!(uses, 0, "a refused join spends no use");
            r.drop().await;
        }
    }
}
