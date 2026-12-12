use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, SigningKey, VerifyingKey};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::{follows, ApiError, AppState, Name};

pub(crate) const NO_KEYS: &str = "no private messaging yet";
const KEYS_PER_DAY: i64 = 5;
const DAY_SECS: i64 = 24 * 60 * 60;
const CLOCK_SLACK_MS: i64 = 24 * 60 * 60 * 1000;
const DEFAULT_GROUP_MAX: i64 = 500;
pub(crate) const DEFAULT_RP_ID: &str = "nodentity.xyz";
pub(crate) const MAX_PASSKEYS: i64 = 10;

#[derive(Clone)]
pub(crate) struct Signer(pub(crate) SigningKey);

impl std::fmt::Debug for Signer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Signer(..)")
    }
}

impl PartialEq for Signer {
    fn eq(&self, other: &Self) -> bool {
        self.0.verifying_key() == other.0.verifying_key()
    }
}

impl Eq for Signer {}

impl Signer {
    pub(crate) fn pk(&self) -> [u8; 32] {
        self.0.verifying_key().to_bytes()
    }

    pub(crate) fn mkid(&self) -> [u8; 8] {
        mkid_of(&self.pk())
    }
}

pub(crate) fn mkid_of(pk: &[u8; 32]) -> [u8; 8] {
    let d = Sha256::digest(pk);
    let mut out = [0u8; 8];
    out.copy_from_slice(&d[..8]);
    out
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Config {
    pub(crate) keys: bool,
    pub(crate) dms: bool,
    pub(crate) media: bool,
    pub(crate) groups: bool,
    pub(crate) unfurl: bool,
    pub(crate) passkeys: bool,
    pub(crate) passkey_login: bool,
    pub(crate) link: bool,
    pub(crate) optin: bool,
    pub(crate) rp_id: String,
    pub(crate) allow: Vec<String>,
    pub(crate) group_max: i64,
    pub(crate) token_key: bool,
    pub(crate) signer: Option<Signer>,
}

fn on(v: Option<String>) -> bool {
    matches!(v.as_deref().map(str::trim), Some("1" | "true" | "on" | "yes"))
}

impl Config {
    pub(crate) fn from_env() -> Self {
        let config = Self::from_vars(|k| std::env::var(k).ok());
        log::info!(
            "shield: keys {} dms {} media {} groups {} unfurl {} passkeys {} passkey_login {} link {} optin {} allowlist {}",
            config.keys,
            config.dms,
            config.media,
            config.groups,
            config.unfurl,
            config.passkeys,
            config.passkey_login,
            config.link,
            config.optin,
            if config.allow.is_empty() { "off".to_string() } else { format!("{} name(s)", config.allow.len()) }
        );
        config
    }

    pub(crate) fn from_vars(var: impl Fn(&str) -> Option<String>) -> Self {
        let allow = var("SHIELD_ALLOW_NAMES")
            .unwrap_or_default()
            .split(',')
            .map(|n| n.trim().to_lowercase())
            .filter(|n| !n.is_empty())
            .collect();
        let signer = var("SHIELD_TOKEN_KEY")
            .and_then(|k| B64U.decode(k.trim()).ok())
            .and_then(|k| <[u8; 32]>::try_from(k).ok())
            .map(|seed| Signer(SigningKey::from_bytes(&seed)));
        let token_key = signer.is_some();
        Self {
            keys: on(var("SHIELD_KEYS")),
            dms: on(var("SHIELD_DMS")),
            media: on(var("SHIELD_MEDIA")) && token_key,
            groups: on(var("SHIELD_GROUPS")),
            unfurl: on(var("SHIELD_UNFURL")),
            passkeys: on(var("SHIELD_PASSKEYS")),
            passkey_login: on(var("SHIELD_PASSKEY_LOGIN")),
            link: on(var("SHIELD_LINK")),
            optin: on(var("SHIELD_OPTIN")),
            rp_id: var("SHIELD_RP_ID").map(|v| v.trim().to_lowercase()).filter(|v| !v.is_empty()).unwrap_or_else(|| DEFAULT_RP_ID.to_string()),
            allow,
            group_max: var("SHIELD_GROUP_MAX_MEMBERS")
                .and_then(|v| v.trim().parse().ok())
                .filter(|n: &i64| (2..=5000).contains(n))
                .unwrap_or(DEFAULT_GROUP_MAX),
            token_key,
            signer,
        }
    }

    pub(crate) fn allows(&self, name: &str) -> bool {
        self.allow.is_empty() || self.allow.iter().any(|n| n == name)
    }
}

pub(crate) fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "not found")
}

fn not_logged_in() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "not logged in")
}

pub(crate) fn gate(s: &AppState, me: Option<Account>, flag: bool) -> Result<Account, ApiError> {
    gate_with(&s.shield, me, flag)
}

pub(crate) fn gate_with(c: &Config, me: Option<Account>, flag: bool) -> Result<Account, ApiError> {
    if !flag {
        return Err(not_found());
    }
    let me = me.ok_or_else(not_logged_in)?;
    if !c.allows(&me.name) {
        return Err(not_found());
    }
    Ok(me)
}

pub(crate) fn no_store(body: Value) -> Response {
    let mut r = Json(body).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    r
}

pub(crate) fn enc(out: &mut Vec<u8>, x: &[u8]) {
    out.extend_from_slice(&(x.len() as u32).to_be_bytes());
    out.extend_from_slice(x);
}

pub(crate) fn kid_of(ed: &[u8; 32], x: &[u8; 32]) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(b"nodentity/shield/v1/kid");
    h.update([0u8]);
    h.update(ed);
    h.update(x);
    let d = h.finalize();
    let mut kid = [0u8; 16];
    kid.copy_from_slice(&d[..16]);
    kid
}

pub(crate) fn binding_transcript(account: Uuid, x: &[u8; 32], ed: &[u8; 32], created_ms: i64) -> Vec<u8> {
    let mut m = Vec::with_capacity(128);
    enc(&mut m, b"nodentity/shield/v1/bind");
    enc(&mut m, account.as_bytes());
    enc(&mut m, x);
    enc(&mut m, ed);
    enc(&mut m, &(created_ms as u64).to_be_bytes());
    m
}

const LOW_ORDER: [[u8; 32]; 7] = [
    [0; 32],
    [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    [0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f, 0xc4, 0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16, 0x5f, 0x49, 0xb8, 0x00],
    [0x5f, 0x9c, 0x95, 0xbc, 0xa3, 0x50, 0x8c, 0x24, 0xb1, 0xd0, 0xb1, 0x55, 0x9c, 0x83, 0xef, 0x5b, 0x04, 0x44, 0x5c, 0xc4, 0x58, 0x1c, 0x8e, 0x86, 0xd8, 0x22, 0x4e, 0xdd, 0xd0, 0x9f, 0x11, 0x57],
    [0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
    [0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
    [0xee, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
];

pub(crate) fn low_order_x25519(x: &[u8; 32]) -> bool {
    let mut masked = *x;
    masked[31] &= 0x7f;
    LOW_ORDER.iter().any(|p| *p == masked)
}

pub(crate) fn fixed<const N: usize>(field: &str, b64: &str) -> Result<[u8; N], ApiError> {
    let raw = B64U.decode(b64.trim()).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, format!("bad {field}")))?;
    raw.try_into().map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, format!("bad {field}")))
}

pub(crate) const MAX_ENV_BYTES: usize = 16 * 1024;
const MIN_CT: usize = 16 + 256;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EnvRefusal {
    TooBig,
    Bad(&'static str),
    KeysChanged,
}

impl EnvRefusal {
    pub(crate) fn into_error(self) -> ApiError {
        match self {
            EnvRefusal::TooBig => ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "message too big"),
            EnvRefusal::Bad(why) => ApiError::new(StatusCode::BAD_REQUEST, why),
            EnvRefusal::KeysChanged => ApiError::new(StatusCode::CONFLICT, "keys changed"),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireWrap {
    kid: String,
    w: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireEnv {
    v: i64,
    t: String,
    from: String,
    to: String,
    mid: String,
    ts: u64,
    skid: String,
    epk: String,
    keys: Vec<WireWrap>,
    iv: String,
    ct: String,
    sig: String,
}

fn b64_exact(s: &str, len: usize) -> Option<Vec<u8>> {
    B64U.decode(s).ok().filter(|b| b.len() == len)
}

#[allow(clippy::too_many_arguments)]
fn dm_header(from: Uuid, to: Uuid, mid: &[u8], ts: u64, skid: &[u8], epk: &[u8], keys: &[(Vec<u8>, Vec<u8>)], iv: &[u8]) -> Vec<u8> {
    let mut h = Vec::with_capacity(256);
    enc(&mut h, b"nodentity/shield/v1/dm");
    enc(&mut h, &[1u8]);
    enc(&mut h, from.as_bytes());
    enc(&mut h, to.as_bytes());
    enc(&mut h, mid);
    enc(&mut h, &ts.to_be_bytes());
    enc(&mut h, skid);
    enc(&mut h, epk);
    enc(&mut h, &(keys.len() as u32).to_be_bytes());
    for (kid, w) in keys {
        enc(&mut h, kid);
        enc(&mut h, w);
    }
    enc(&mut h, iv);
    h
}

pub(crate) fn check_env(raw: &Value, me: Uuid, peer: Uuid, my_kid: &[u8], peer_kid: &[u8], my_ed: &[u8]) -> Result<[u8; 16], EnvRefusal> {
    let size = serde_json::to_vec(raw).map(|b| b.len()).unwrap_or(usize::MAX);
    if size > MAX_ENV_BYTES {
        return Err(EnvRefusal::TooBig);
    }
    let bad = EnvRefusal::Bad("bad envelope");
    let env: WireEnv = serde_json::from_value(raw.clone()).map_err(|_| EnvRefusal::Bad("bad envelope"))?;
    if env.v != 1 || env.t != "dm" || env.keys.len() != 2 {
        return Err(bad);
    }
    let (Some(mid), Some(skid), Some(epk), Some(iv), Some(sig)) = (b64_exact(&env.mid, 16), b64_exact(&env.skid, 16), b64_exact(&env.epk, 32), b64_exact(&env.iv, 12), b64_exact(&env.sig, 64)) else {
        return Err(bad);
    };
    let Some(ct) = B64U.decode(&env.ct).ok().filter(|c| c.len() >= MIN_CT) else { return Err(bad) };
    let mut keys: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(2);
    for k in &env.keys {
        let (Some(kid), Some(w)) = (b64_exact(&k.kid, 16), b64_exact(&k.w, 40)) else { return Err(bad) };
        keys.push((kid, w));
    }
    if keys[0].0 >= keys[1].0 {
        return Err(bad);
    }
    let (Ok(from), Ok(to)) = (Uuid::parse_str(&env.from), Uuid::parse_str(&env.to)) else { return Err(bad) };
    if from != me {
        return Err(EnvRefusal::Bad("not from you"));
    }
    if to != peer {
        return Err(EnvRefusal::Bad("wrong chat"));
    }
    let mut want = [my_kid.to_vec(), peer_kid.to_vec()];
    want.sort();
    if keys[0].0 != want[0] || keys[1].0 != want[1] || skid != my_kid {
        return Err(EnvRefusal::KeysChanged);
    }
    let ed: [u8; 32] = my_ed.try_into().map_err(|_| EnvRefusal::KeysChanged)?;
    let vk = VerifyingKey::from_bytes(&ed).map_err(|_| EnvRefusal::Bad("bad signature"))?;
    let header = dm_header(from, to, &mid, env.ts, &skid, &epk, &keys, &iv);
    let mut msg = Vec::with_capacity(header.len() + 64);
    enc(&mut msg, b"nodentity/shield/v1/sig");
    msg.extend_from_slice(&header);
    enc(&mut msg, &Sha256::digest(&ct));
    let sig: [u8; 64] = sig.try_into().map_err(|_| EnvRefusal::Bad("bad envelope"))?;
    vk.verify_strict(&msg, &Signature::from_bytes(&sig)).map_err(|_| EnvRefusal::Bad("bad signature"))?;
    let mut out = [0u8; 16];
    out.copy_from_slice(&mid);
    Ok(out)
}

#[derive(Deserialize)]
pub(crate) struct KeyBody {
    kid: String,
    x25519: String,
    ed25519: String,
    binding_sig: String,
    created_ms: i64,
}

#[derive(Debug)]
pub(crate) struct NewKey {
    pub(crate) kid: [u8; 16],
    pub(crate) x: [u8; 32],
    pub(crate) ed: [u8; 32],
    pub(crate) sig: [u8; 64],
    pub(crate) created_ms: i64,
}

fn check_key(account: Uuid, body: &KeyBody, now_ms: i64) -> Result<NewKey, ApiError> {
    let kid: [u8; 16] = fixed("kid", &body.kid)?;
    let x: [u8; 32] = fixed("x25519", &body.x25519)?;
    let ed: [u8; 32] = fixed("ed25519", &body.ed25519)?;
    let sig: [u8; 64] = fixed("binding_sig", &body.binding_sig)?;
    let bad = |why: &str| ApiError::new(StatusCode::BAD_REQUEST, why.to_string());
    if (body.created_ms - now_ms).abs() > CLOCK_SLACK_MS {
        return Err(bad("check your clock"));
    }
    if low_order_x25519(&x) {
        return Err(bad("bad x25519"));
    }
    if kid_of(&ed, &x) != kid {
        return Err(bad("bad kid"));
    }
    let vk = VerifyingKey::from_bytes(&ed).map_err(|_| bad("bad ed25519"))?;
    if vk.is_weak() {
        return Err(bad("bad ed25519"));
    }
    vk.verify_strict(&binding_transcript(account, &x, &ed, body.created_ms), &Signature::from_bytes(&sig))
        .map_err(|_| bad("bad binding_sig"))?;
    Ok(NewKey { kid, x, ed, sig, created_ms: body.created_ms })
}

type KeyTuple = (Uuid, String, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, i64);

struct KeyRow {
    user_id: Uuid,
    name: String,
    kid: Vec<u8>,
    x25519: Vec<u8>,
    ed25519: Vec<u8>,
    binding_sig: Vec<u8>,
    created_ms: i64,
}

impl From<KeyTuple> for KeyRow {
    fn from((user_id, name, kid, x25519, ed25519, binding_sig, created_ms): KeyTuple) -> Self {
        Self { user_id, name, kid, x25519, ed25519, binding_sig, created_ms }
    }
}

impl KeyRow {
    fn json(&self) -> Value {
        json!({
            "user_id": self.user_id,
            "name": self.name,
            "kid": B64U.encode(&self.kid),
            "x25519": B64U.encode(&self.x25519),
            "ed25519": B64U.encode(&self.ed25519),
            "binding_sig": B64U.encode(&self.binding_sig),
            "created_ms": self.created_ms,
        })
    }
}

fn same_key(row: &KeyRow, body: &KeyBody) -> bool {
    let same = |stored: &[u8], wire: &str| B64U.decode(wire.trim()).is_ok_and(|raw| raw == stored);
    row.created_ms == body.created_ms
        && same(&row.kid, &body.kid)
        && same(&row.x25519, &body.x25519)
        && same(&row.ed25519, &body.ed25519)
        && same(&row.binding_sig, &body.binding_sig)
}

enum KeyPut<'a> {
    Unchanged(&'a KeyRow),
    Replace(NewKey),
}

fn plan_put<'a>(account: Uuid, current: Option<&'a KeyRow>, body: &KeyBody, now_ms: i64) -> Result<KeyPut<'a>, ApiError> {
    if let Some(row) = current.filter(|row| same_key(row, body)) {
        return Ok(KeyPut::Unchanged(row));
    }
    let key = check_key(account, body, now_ms)?;
    match current {
        Some(row) if row.kid == key.kid => Ok(KeyPut::Unchanged(row)),
        _ => Ok(KeyPut::Replace(key)),
    }
}

const KEY_COLUMNS: &str = "k.user_id, s.name, k.kid, k.x25519, k.ed25519, k.binding_sig, k.created_ms";

pub(crate) async fn current_key(db: &PgPool, user: Uuid) -> Result<Option<(Vec<u8>, Vec<u8>, Vec<u8>)>, sqlx::Error> {
    sqlx::query_as("SELECT kid, x25519, ed25519 FROM shield_keys WHERE user_id = $1").bind(user).fetch_optional(db).await
}

async fn key_of(db: &PgPool, user: Uuid) -> Result<Option<KeyRow>, sqlx::Error> {
    let row: Option<KeyTuple> = sqlx::query_as(&format!("SELECT {KEY_COLUMNS} FROM shield_keys k JOIN streamers s ON s.id = k.user_id WHERE k.user_id = $1"))
        .bind(user)
        .fetch_optional(db)
        .await?;
    Ok(row.map(KeyRow::from))
}

pub(crate) async fn keys_of_group(db: &PgPool, group: &str) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<KeyTuple> = sqlx::query_as(&format!(
        "SELECT {KEY_COLUMNS} FROM shield_keys k JOIN streamers s ON s.id = k.user_id
         JOIN memberships m ON m.user_id = k.user_id AND m.group_name = $1 ORDER BY s.name"
    ))
    .bind(group)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|t| KeyRow::from(t).json()).collect())
}

pub(crate) async fn key_json(db: &PgPool, user: Uuid) -> Result<Option<Value>, sqlx::Error> {
    Ok(key_of(db, user).await?.as_ref().map(KeyRow::json))
}

pub(crate) async fn keys_changed(db: &PgPool, me: Uuid, them: Uuid) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mine = key_json(db, me).await?;
    let theirs = key_json(db, them).await?;
    log::info!("shield refused: keys changed");
    Ok((StatusCode::CONFLICT, Json(json!({ "error": "keys changed", "keys": { "me": mine, "them": theirs } }))))
}

async fn dm_peers(db: &PgPool, me: Uuid) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT s.name FROM streamers s WHERE s.id IN (
            SELECT CASE WHEN from_id = $1 THEN to_id ELSE from_id END FROM dms WHERE from_id = $1 OR to_id = $1
            UNION
            SELECT CASE WHEN a = $1 THEN b ELSE a END FROM dm_shield WHERE a = $1 OR b = $1
         ) AND s.id <> $1
         ORDER BY s.name
         LIMIT 500",
    )
    .bind(me)
    .fetch_all(db)
    .await
}

async fn tell_keys(s: &AppState, me: &Account, kid: Option<&str>) {
    let peers = match dm_peers(&s.db, me.id).await {
        Ok(peers) => peers,
        Err(e) => {
            log::warn!("{}: shield key peers: {e}", me.name);
            Vec::new()
        }
    };
    crate::presence::publish_shield_keys(&mut s.redis.clone(), &me.name, &me.id.to_string(), kid, &peers).await;
}

pub(crate) async fn may_see(db: &PgPool, me: Uuid, them: Uuid) -> Result<bool, sqlx::Error> {
    if me == them || follows::friends(db, me, them).await? {
        return Ok(true);
    }
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM memberships a JOIN memberships b ON b.group_name = a.group_name WHERE a.user_id = $1 AND b.user_id = $2)
            OR EXISTS (SELECT 1 FROM dms WHERE LEAST(from_id, to_id) = LEAST($1, $2) AND GREATEST(from_id, to_id) = GREATEST($1, $2))",
    )
    .bind(me)
    .bind(them)
    .fetch_one(db)
    .await
}

async fn config(State(s): State<AppState>, Me(me): Me) -> Response {
    let c = &s.shield;
    let allowed = me.as_ref().is_some_and(|m| c.allows(&m.name));
    let mut r = Json(config_body(c, allowed)).into_response();
    let cache = if c.allow.is_empty() { "public, max-age=60" } else { "private, max-age=60" };
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    r
}

fn config_body(c: &Config, allowed: bool) -> Value {
    json!({
        "enabled": { "keys": c.keys, "dms": c.dms, "media": c.media, "groups": c.groups, "unfurl": c.unfurl, "passkeys": c.passkeys, "passkey_login": c.passkey_login, "link": c.link, "optin": c.optin },
        "allowed": allowed,
        "rp_id": c.rp_id,
        "moderation_keys": c.signer.iter().map(|k| json!({ "mkid": B64U.encode(k.mkid()), "ed25519": B64U.encode(k.pk()) })).collect::<Vec<_>>(),
        "limits": {
            "text_chars": crate::chat::MAX_TEXT_CHARS,
            "images": 10,
            "image_bytes": 1_048_576,
            "video_bytes": 10_485_760,
            "audio_bytes": 2_097_152,
            "preview_bytes": 262_144,
            "env_bytes": 16_384,
            "group_members": c.group_max,
            "passkeys": MAX_PASSKEYS,
        },
    })
}

async fn me(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    let key = key_of(&s.db, me.id).await?;
    let history: Vec<Vec<u8>> = sqlx::query_scalar("SELECT kid FROM shield_key_history WHERE user_id = $1 ORDER BY retired_at DESC LIMIT 50")
        .bind(me.id)
        .fetch_all(&s.db)
        .await?;
    let logins: i64 = sqlx::query_scalar("SELECT count(*) FROM logins WHERE user_id = $1 AND expires_at > now()")
        .bind(me.id)
        .fetch_one(&s.db)
        .await?;
    Ok(no_store(json!({
        "key": key.as_ref().map(KeyRow::json),
        "history": history.iter().map(|k| B64U.encode(k)).collect::<Vec<_>>(),
        "logins": logins,
    })))
}

pub(crate) async fn put_keys(State(s): State<AppState>, Me(me): Me, body: Result<Json<KeyBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    let Json(body) = body?;
    let current = key_of(&s.db, me.id).await?;
    let key = match plan_put(me.id, current.as_ref(), &body, Utc::now().timestamp_millis())? {
        KeyPut::Unchanged(row) => return Ok(no_store(json!({ "key": row.json() }))),
        KeyPut::Replace(key) => key,
    };
    crate::auth::limit(&s, &format!("rl:shieldkeys:{}", me.id), DAY_SECS, KEYS_PER_DAY, "too many key changes today").await?;
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO shield_key_history (kid, user_id, x25519, ed25519, binding_sig, created_ms)
         SELECT kid, user_id, x25519, ed25519, binding_sig, created_ms FROM shield_keys WHERE user_id = $1
         ON CONFLICT (kid) DO NOTHING",
    )
    .bind(me.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM shield_keys WHERE user_id = $1").bind(me.id).execute(&mut *tx).await?;
    let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM shield_key_history WHERE kid = $1 AND user_id <> $2) OR EXISTS (SELECT 1 FROM shield_keys WHERE kid = $1)")
        .bind(&key.kid[..])
        .bind(me.id)
        .fetch_one(&mut *tx)
        .await?;
    if taken {
        return Err(ApiError::new(StatusCode::CONFLICT, "bad kid"));
    }
    sqlx::query("DELETE FROM shield_key_history WHERE kid = $1 AND user_id = $2").bind(&key.kid[..]).bind(me.id).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO shield_keys (user_id, kid, x25519, ed25519, binding_sig, created_ms) VALUES ($1, $2, $3, $4, $5, $6)")
        .bind(me.id)
        .bind(&key.kid[..])
        .bind(&key.x[..])
        .bind(&key.ed[..])
        .bind(&key.sig[..])
        .bind(key.created_ms)
        .execute(&mut *tx)
        .await?;
    let dropped: Vec<Vec<u8>> = sqlx::query_scalar("DELETE FROM shield_passkeys WHERE user_id = $1 AND kid <> $2 RETURNING cred_hash")
        .bind(me.id)
        .bind(&key.kid[..])
        .fetch_all(&mut *tx)
        .await?;
    crate::passkey_login::drop_logins(&mut tx, me.id, &dropped).await?;
    let stale = dropped.len();
    tx.commit().await?;
    if stale > 0 {
        log::info!("{}: shield passkeys dropped on key change ({stale})", me.name);
        crate::presence::publish_shield_unlock(&mut s.redis.clone(), &me.name, "passkeys").await;
    }
    log::info!("{}: shield keys set ({})", me.name, hex_prefix(&key.kid));
    tell_keys(&s, &me, Some(&B64U.encode(key.kid))).await;
    let row = key_of(&s.db, me.id).await?.ok_or_else(not_found)?;
    Ok(no_store(json!({ "key": row.json() })))
}

pub(crate) fn hex_prefix(kid: &[u8]) -> String {
    kid.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

pub(crate) async fn delete_keys(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    crate::auth::limit(&s, &format!("rl:shieldkeys:{}", me.id), DAY_SECS, KEYS_PER_DAY, "too many key changes today").await?;
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO shield_key_history (kid, user_id, x25519, ed25519, binding_sig, created_ms)
         SELECT kid, user_id, x25519, ed25519, binding_sig, created_ms FROM shield_keys WHERE user_id = $1
         ON CONFLICT (kid) DO NOTHING",
    )
    .bind(me.id)
    .execute(&mut *tx)
    .await?;
    let gone = sqlx::query("DELETE FROM shield_keys WHERE user_id = $1").bind(me.id).execute(&mut *tx).await?.rows_affected();
    let dropped: Vec<Vec<u8>> = sqlx::query_scalar("DELETE FROM shield_passkeys WHERE user_id = $1 RETURNING cred_hash").bind(me.id).fetch_all(&mut *tx).await?;
    crate::passkey_login::drop_logins(&mut tx, me.id, &dropped).await?;
    let passkeys = dropped.len();
    let threads: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT s.id, s.name FROM dm_shield d JOIN streamers s ON s.id = CASE WHEN d.a = $1 THEN d.b ELSE d.a END
         WHERE (d.a = $1 OR d.b = $1) AND d.enabled
         ORDER BY s.id
         FOR UPDATE OF d",
    )
    .bind(me.id)
    .fetch_all(&mut *tx)
    .await?;
    let mut offs: Vec<(String, i64, i64)> = Vec::with_capacity(threads.len());
    for (peer, name) in threads {
        let (id, at): (i64, i64) = sqlx::query_as(
            "INSERT INTO dms (from_id, to_id, text, notice) VALUES ($1, $2, '', 'shield_off')
             RETURNING id, (EXTRACT(EPOCH FROM sent_at) * 1000)::bigint",
        )
        .bind(me.id)
        .bind(peer)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE dm_shield SET enabled = false, changed_by = $1, control_id = $3, changed_at = now()
             WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2)",
        )
        .bind(me.id)
        .bind(peer)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        offs.push((name, id, at));
    }
    tx.commit().await?;
    if gone > 0 {
        log::info!("{}: shield keys turned off", me.name);
    }
    let mut r = s.redis.clone();
    for (peer, id, at) in &offs {
        crate::presence::publish_dm_sealed(&mut r, &me.name, peer, *id, *at, &me.id.to_string(), None, Some("shield_off")).await;
    }
    if gone > 0 {
        tell_keys(&s, &me, None).await;
    }
    if passkeys > 0 {
        crate::presence::publish_shield_unlock(&mut r, &me.name, "passkeys").await;
    }
    let mut r = StatusCode::NO_CONTENT.into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(r)
}

async fn keys_of(State(s): State<AppState>, Me(me): Me, Name(name): Name) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    let name = crate::auth::renamed_to(&s.db, &name).await?.unwrap_or(name);
    let them: Option<Uuid> = sqlx::query_scalar("SELECT id FROM streamers WHERE name = $1").bind(&name).fetch_optional(&s.db).await?;
    let no_keys = || ApiError::new(StatusCode::NOT_FOUND, NO_KEYS);
    let Some(them) = them else { return Err(no_keys()) };
    if !may_see(&s.db, me.id, them).await? {
        return Err(no_keys());
    }
    let row = key_of(&s.db, them).await?.ok_or_else(no_keys)?;
    Ok(no_store(row.json()))
}

async fn key_history(State(s): State<AppState>, Me(me): Me, Path(kid): Path<String>) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    let kid: [u8; 16] = fixed("kid", &kid).map_err(|_| not_found())?;
    let row: Option<(Uuid, String, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, i64, Option<DateTime<Utc>>)> = sqlx::query_as(&format!(
        "SELECT {KEY_COLUMNS}, NULL::timestamptz AS retired_at FROM shield_keys k JOIN streamers s ON s.id = k.user_id WHERE k.kid = $1
         UNION ALL
         SELECT {KEY_COLUMNS}, k.retired_at FROM shield_key_history k JOIN streamers s ON s.id = k.user_id WHERE k.kid = $1
         LIMIT 1"
    ))
    .bind(&kid[..])
    .fetch_optional(&s.db)
    .await?;
    let Some((user_id, name, kid, x25519, ed25519, binding_sig, created_ms, retired_at)) = row else { return Err(not_found()) };
    if !may_see(&s.db, me.id, user_id).await? {
        return Err(not_found());
    }
    let mut body = KeyRow::from((user_id, name, kid, x25519, ed25519, binding_sig, created_ms)).json();
    body["retired_at"] = json!(retired_at);
    Ok(no_store(body))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/shield/config", get(config))
        .route("/api/shield/me", get(me))
        .route("/api/shield/keys", axum::routing::put(put_keys).delete(delete_keys))
        .route("/api/shield/keys/{name}", get(keys_of))
        .route("/api/shield/keys/history/{kid}", get(key_history))
}

#[cfg(test)]
pub(crate) fn test_env(sk: &SigningKey, from: Uuid, to: Uuid, my_kid: &[u8], peer_kid: &[u8], mid: [u8; 16]) -> Value {
    use ed25519_dalek::Signer as _;
    let (epk, iv, ct) = ([3u8; 32], [6u8; 12], vec![7u8; MIN_CT]);
    let mut keys = vec![(my_kid.to_vec(), vec![5u8; 40]), (peer_kid.to_vec(), vec![4u8; 40])];
    keys.sort();
    let header = dm_header(from, to, &mid, 1, my_kid, &epk, &keys, &iv);
    let mut msg = Vec::with_capacity(header.len() + 64);
    enc(&mut msg, b"nodentity/shield/v1/sig");
    msg.extend_from_slice(&header);
    enc(&mut msg, &Sha256::digest(&ct));
    json!({
        "v": 1, "t": "dm", "from": from.to_string(), "to": to.to_string(), "mid": B64U.encode(mid), "ts": 1,
        "skid": B64U.encode(my_kid), "epk": B64U.encode(epk),
        "keys": keys.iter().map(|(kid, w)| json!({ "kid": B64U.encode(kid), "w": B64U.encode(w) })).collect::<Vec<_>>(),
        "iv": B64U.encode(iv), "ct": B64U.encode(&ct), "sig": B64U.encode(sk.sign(&msg).to_bytes()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn vars(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| owned.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
    }

    #[test]
    fn every_flag_is_off_unless_set() {
        let c = Config::from_vars(vars(&[]));
        assert!(!c.keys && !c.dms && !c.media && !c.groups && !c.unfurl && !c.passkeys && !c.passkey_login && !c.link && !c.optin);
        assert_eq!(c.group_max, 500);
        assert_eq!(c.rp_id, "nodentity.xyz");
        let c = Config::from_vars(vars(&[("SHIELD_PASSKEYS", "1"), ("SHIELD_LINK", "on"), ("SHIELD_RP_ID", " LocalHost ")]));
        assert!(c.passkeys && c.link && !c.keys && !c.passkey_login);
        assert_eq!(c.rp_id, "localhost");
        assert!(c.allows("anyone"));
        let c = Config::from_vars(vars(&[("SHIELD_PASSKEY_LOGIN", "1")]));
        assert!(c.passkey_login && !c.passkeys && !c.keys);
        assert_eq!(config_body(&c, false)["enabled"]["passkey_login"], json!(true));
    }

    #[test]
    fn media_needs_the_token_key_and_the_allowlist_is_lowercased() {
        let c = Config::from_vars(vars(&[("SHIELD_MEDIA", "1"), ("SHIELD_ALLOW_NAMES", " Billy, bob ,,")]));
        assert!(!c.media);
        assert!(c.allows("billy") && c.allows("bob") && !c.allows("carol"));
        let key = B64U.encode([7u8; 32]);
        let c = Config::from_vars(vars(&[("SHIELD_MEDIA", "1"), ("SHIELD_TOKEN_KEY", &key), ("SHIELD_KEYS", "true")]));
        assert!(c.media && c.keys);
        let signer = c.signer.as_ref().unwrap();
        assert_eq!(signer.pk(), SigningKey::from_bytes(&[7u8; 32]).verifying_key().to_bytes());
        assert_eq!(signer.mkid(), mkid_of(&signer.pk()));
        assert!(!format!("{c:?}").contains(&key));
        let c = Config::from_vars(vars(&[("SHIELD_MEDIA", "1"), ("SHIELD_TOKEN_KEY", "short")]));
        assert!(!c.media && c.signer.is_none());
    }

    #[test]
    fn with_every_flag_off_the_config_is_what_main_sends_and_every_gate_is_a_404() {
        let c = Config::from_vars(vars(&[]));
        assert!(c.signer.is_none() && !c.token_key);
        let main = json!({
            "enabled": { "keys": false, "dms": false, "media": false, "groups": false, "unfurl": false, "passkeys": false, "passkey_login": false, "link": false, "optin": false },
            "allowed": true,
            "rp_id": "nodentity.xyz",
            "moderation_keys": [],
            "limits": {
                "text_chars": crate::chat::MAX_TEXT_CHARS,
                "images": 10,
                "image_bytes": 1_048_576,
                "video_bytes": 10_485_760,
                "audio_bytes": 2_097_152,
                "preview_bytes": 262_144,
                "env_bytes": 16_384,
                "group_members": DEFAULT_GROUP_MAX,
                "passkeys": MAX_PASSKEYS,
            },
        });
        assert_eq!(config_body(&c, true).to_string(), main.to_string());
        let me = Account { id: Uuid::nil(), name: "billy".into() };
        for flag in [c.keys, c.dms, c.media, c.groups, c.unfurl, c.keys && c.passkeys, c.passkey_login, c.keys && c.link, c.keys && c.dms && c.optin] {
            assert_eq!(gate_with(&c, Some(me.clone()), flag).unwrap_err().status(), StatusCode::NOT_FOUND);
            assert_eq!(gate_with(&c, None, flag).unwrap_err().status(), StatusCode::NOT_FOUND);
        }
        let key = B64U.encode([7u8; 32]);
        let on = Config::from_vars(vars(&[("SHIELD_TOKEN_KEY", &key)]));
        assert!(!on.media && !on.unfurl);
        let published = config_body(&on, false)["moderation_keys"].clone();
        let signer = on.signer.as_ref().unwrap();
        assert_eq!(published, json!([{ "mkid": B64U.encode(signer.mkid()), "ed25519": B64U.encode(signer.pk()) }]));
    }

    fn vector_key() -> (Uuid, KeyBody) {
        let account = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let body = KeyBody {
            kid: "zTQyo7WPvTfEMT3f0EFUMQ".into(),
            x25519: "EhW1DYydo60eGFWbHd8GOArLTyqCcTpc8Ah-y-Msz2g".into(),
            ed25519: "gRKTpolTf8rNxTNcTxSjRb0dqzcwvOXm6rGS3gbvYgo".into(),
            binding_sig: "AKFH_LtmZqvriQpsB46Ao96ffx1NMOXgtBU0-3_etzzwAgzkovRXuifZ0eB2sg5HBbv9CFjNPWcJs_DmKLBhDQ".into(),
            created_ms: 1767225600000,
        };
        (account, body)
    }

    #[test]
    fn the_vector_key_passes_the_put_checks() {
        let (account, body) = vector_key();
        let key = check_key(account, &body, 1767225600000).unwrap();
        assert_eq!(B64U.encode(key.kid), body.kid);
    }

    #[test]
    fn a_key_bound_to_another_account_or_a_skewed_clock_is_refused() {
        let (_, body) = vector_key();
        let other = Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap();
        assert!(check_key(other, &body, 1767225600000).is_err());
        let (account, body) = vector_key();
        assert!(check_key(account, &body, 1767225600000 + 2 * CLOCK_SLACK_MS).is_err());
    }

    const THREE_DAYS_MS: i64 = 3 * 24 * 60 * 60 * 1000;

    fn stored(account: Uuid, body: &KeyBody) -> KeyRow {
        let key = check_key(account, body, body.created_ms).unwrap();
        KeyRow {
            user_id: account,
            name: "alice".into(),
            kid: key.kid.to_vec(),
            x25519: key.x.to_vec(),
            ed25519: key.ed.to_vec(),
            binding_sig: key.sig.to_vec(),
            created_ms: key.created_ms,
        }
    }

    fn fresh_key(account: Uuid, seed: u8, created_ms: i64) -> KeyBody {
        let sk = SigningKey::from_bytes(&[seed; 32]);
        let ed = sk.verifying_key().to_bytes();
        let x = [seed.wrapping_add(100); 32];
        let sig = sk.sign(&binding_transcript(account, &x, &ed, created_ms));
        KeyBody {
            kid: B64U.encode(kid_of(&ed, &x)),
            x25519: B64U.encode(x),
            ed25519: B64U.encode(ed),
            binding_sig: B64U.encode(sig.to_bytes()),
            created_ms,
        }
    }

    #[test]
    fn the_current_key_sent_again_days_later_is_unchanged() {
        let (account, body) = vector_key();
        let row = stored(account, &body);
        for later in [CLOCK_SLACK_MS + 1, THREE_DAYS_MS, 400 * 24 * 60 * 60 * 1000] {
            let now = body.created_ms + later;
            assert_eq!(check_key(account, &body, now).unwrap_err().status(), StatusCode::BAD_REQUEST);
            match plan_put(account, Some(&row), &body, now) {
                Ok(KeyPut::Unchanged(same)) => assert_eq!(same.kid, row.kid),
                _ => panic!("the same key {later} ms later was not a no-op"),
            }
        }
        let early = body.created_ms - THREE_DAYS_MS;
        assert!(matches!(plan_put(account, Some(&row), &body, early), Ok(KeyPut::Unchanged(_))));
    }

    #[test]
    fn a_new_key_with_a_stale_clock_is_still_refused() {
        let (account, body) = vector_key();
        let now = body.created_ms + THREE_DAYS_MS;
        assert!(plan_put(account, None, &body, now).is_err());
        let other = fresh_key(account, 5, body.created_ms);
        let row = stored(account, &other);
        assert!(plan_put(account, Some(&row), &body, now).is_err());
        let stale = fresh_key(account, 6, now - THREE_DAYS_MS);
        assert!(plan_put(account, Some(&row), &stale, now).is_err());
        let ahead = fresh_key(account, 6, now + THREE_DAYS_MS);
        assert!(plan_put(account, Some(&row), &ahead, now).is_err());
        let fresh = fresh_key(account, 6, now);
        assert!(matches!(plan_put(account, Some(&row), &fresh, now), Ok(KeyPut::Replace(k)) if B64U.encode(k.kid) == fresh.kid));
        assert!(matches!(plan_put(account, None, &fresh, now), Ok(KeyPut::Replace(_))));
    }

    #[test]
    fn the_shortcut_needs_every_field_to_match_the_stored_row() {
        let (account, body) = vector_key();
        let row = stored(account, &body);
        let now = body.created_ms + THREE_DAYS_MS;
        let mut moved = vector_key().1;
        moved.created_ms += 1;
        assert!(plan_put(account, Some(&row), &moved, now).is_err());
        let mut forged = vector_key().1;
        let mut sig = B64U.decode(&forged.binding_sig).unwrap();
        sig[0] ^= 1;
        forged.binding_sig = B64U.encode(sig);
        assert!(plan_put(account, Some(&row), &forged, now).is_err());
        let mut swapped = vector_key().1;
        swapped.x25519 = B64U.encode([9u8; 32]);
        assert!(plan_put(account, Some(&row), &swapped, now).is_err());
        let mut junk = vector_key().1;
        junk.kid = "not base64!".into();
        assert!(plan_put(account, Some(&row), &junk, now).is_err());
    }

    #[test]
    fn the_same_kid_signed_again_fresh_is_unchanged_and_stale_is_refused() {
        let account = vector_key().0;
        let t0 = 1767225600000;
        let row = stored(account, &fresh_key(account, 5, t0));
        let now = t0 + THREE_DAYS_MS;
        assert!(matches!(plan_put(account, Some(&row), &fresh_key(account, 5, t0), now), Ok(KeyPut::Unchanged(_))));
        assert!(matches!(plan_put(account, Some(&row), &fresh_key(account, 5, now), now), Ok(KeyPut::Unchanged(r)) if r.created_ms == t0));
        assert!(plan_put(account, Some(&row), &fresh_key(account, 5, t0 + 1), now).is_err());
    }

    struct Fixture {
        wire: Value,
        alice: Uuid,
        bob: Uuid,
        alice_kid: Vec<u8>,
        bob_kid: Vec<u8>,
        alice_ed: Vec<u8>,
    }

    fn fixture() -> Fixture {
        let v: Value = serde_json::from_str(include_str!("../../frontend/tests/shield-vectors.json")).unwrap();
        let b = |p: &str| B64U.decode(v.pointer(p).unwrap().as_str().unwrap()).unwrap();
        Fixture {
            wire: v["dm_envelope"]["wire"].clone(),
            alice: Uuid::parse_str(v["alice"]["uuid"].as_str().unwrap()).unwrap(),
            bob: Uuid::parse_str(v["bob"]["uuid"].as_str().unwrap()).unwrap(),
            alice_kid: b("/alice/kid_b64u"),
            bob_kid: b("/bob/kid_b64u"),
            alice_ed: b("/alice/ed25519_pk_b64u"),
        }
    }

    fn checked(f: &Fixture, wire: &Value) -> Result<[u8; 16], EnvRefusal> {
        check_env(wire, f.alice, f.bob, &f.alice_kid, &f.bob_kid, &f.alice_ed)
    }

    #[test]
    fn the_vector_envelope_passes_and_gives_its_mid() {
        let f = fixture();
        assert_eq!(checked(&f, &f.wire).unwrap(), [1u8; 16]);
    }

    #[test]
    fn a_wrong_kid_set_is_keys_changed() {
        let f = fixture();
        let other = [9u8; 16];
        assert_eq!(check_env(&f.wire, f.alice, f.bob, &f.alice_kid, &other, &f.alice_ed), Err(EnvRefusal::KeysChanged));
        assert_eq!(check_env(&f.wire, f.alice, f.bob, &other, &f.bob_kid, &f.alice_ed), Err(EnvRefusal::KeysChanged));
    }

    #[test]
    fn a_wrong_to_or_from_is_refused() {
        let f = fixture();
        let carol = Uuid::parse_str("33333333-3333-4333-8333-333333333333").unwrap();
        assert_eq!(check_env(&f.wire, f.alice, carol, &f.alice_kid, &f.bob_kid, &f.alice_ed), Err(EnvRefusal::Bad("wrong chat")));
        assert_eq!(check_env(&f.wire, f.bob, f.alice, &f.bob_kid, &f.alice_kid, &f.alice_ed), Err(EnvRefusal::Bad("not from you")));
    }

    #[test]
    fn an_oversized_envelope_is_413() {
        let f = fixture();
        let mut wire = f.wire.clone();
        wire["ct"] = json!(B64U.encode(vec![7u8; 13_000]));
        assert_eq!(checked(&f, &wire), Err(EnvRefusal::TooBig));
        assert_eq!(EnvRefusal::TooBig.into_error().status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn a_bad_signature_or_a_changed_ct_is_refused() {
        let f = fixture();
        let flip = |field: &str| {
            let mut wire = f.wire.clone();
            let mut raw = B64U.decode(wire[field].as_str().unwrap()).unwrap();
            raw[3] ^= 1;
            wire[field] = json!(B64U.encode(raw));
            wire
        };
        assert_eq!(checked(&f, &flip("sig")), Err(EnvRefusal::Bad("bad signature")));
        assert_eq!(checked(&f, &flip("ct")), Err(EnvRefusal::Bad("bad signature")));
        assert_eq!(checked(&f, &flip("iv")), Err(EnvRefusal::Bad("bad signature")));
    }

    #[test]
    fn the_schema_is_strict() {
        let f = fixture();
        let mut extra = f.wire.clone();
        extra["x"] = json!(1);
        assert_eq!(checked(&f, &extra), Err(EnvRefusal::Bad("bad envelope")));
        let mut v2 = f.wire.clone();
        v2["v"] = json!(2);
        assert_eq!(checked(&f, &v2), Err(EnvRefusal::Bad("bad envelope")));
        let mut swapped = f.wire.clone();
        swapped["keys"] = json!([f.wire["keys"][1], f.wire["keys"][0]]);
        assert_eq!(checked(&f, &swapped), Err(EnvRefusal::Bad("bad envelope")));
        let mut three = f.wire.clone();
        three["keys"] = json!([f.wire["keys"][0], f.wire["keys"][1], f.wire["keys"][1]]);
        assert_eq!(checked(&f, &three), Err(EnvRefusal::Bad("bad envelope")));
        let mut short = f.wire.clone();
        short["ct"] = json!(B64U.encode([1u8; 100]));
        assert_eq!(checked(&f, &short), Err(EnvRefusal::Bad("bad envelope")));
    }

    #[test]
    fn a_wrong_kid_or_low_order_x25519_is_refused() {
        let (account, mut body) = vector_key();
        body.kid = B64U.encode([0u8; 16]);
        assert!(check_key(account, &body, 1767225600000).is_err());
        let sk = SigningKey::from_bytes(&[9u8; 32]);
        let ed = sk.verifying_key().to_bytes();
        let x = [0u8; 32];
        let sig = sk.sign(&binding_transcript(account, &x, &ed, 1767225600000));
        let body = KeyBody {
            kid: B64U.encode(kid_of(&ed, &x)),
            x25519: B64U.encode(x),
            ed25519: B64U.encode(ed),
            binding_sig: B64U.encode(sig.to_bytes()),
            created_ms: 1767225600000,
        };
        assert!(check_key(account, &body, 1767225600000).is_err());
        let mut p = [0xffu8; 32];
        p[0] = 0xec;
        assert!(low_order_x25519(&p));
    }
}
