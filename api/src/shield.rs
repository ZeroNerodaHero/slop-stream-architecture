use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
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

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Config {
    pub(crate) keys: bool,
    pub(crate) dms: bool,
    pub(crate) media: bool,
    pub(crate) groups: bool,
    pub(crate) unfurl: bool,
    pub(crate) allow: Vec<String>,
    pub(crate) group_max: i64,
    pub(crate) token_key: bool,
}

fn on(v: Option<String>) -> bool {
    matches!(v.as_deref().map(str::trim), Some("1" | "true" | "on" | "yes"))
}

impl Config {
    pub(crate) fn from_env() -> Self {
        let config = Self::from_vars(|k| std::env::var(k).ok());
        log::info!(
            "shield: keys {} dms {} media {} groups {} unfurl {} allowlist {}",
            config.keys,
            config.dms,
            config.media,
            config.groups,
            config.unfurl,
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
        let token_key = var("SHIELD_TOKEN_KEY")
            .and_then(|k| B64U.decode(k.trim()).ok())
            .is_some_and(|k| k.len() == 32);
        Self {
            keys: on(var("SHIELD_KEYS")),
            dms: on(var("SHIELD_DMS")),
            media: on(var("SHIELD_MEDIA")) && token_key,
            groups: on(var("SHIELD_GROUPS")),
            unfurl: on(var("SHIELD_UNFURL")),
            allow,
            group_max: var("SHIELD_GROUP_MAX_MEMBERS")
                .and_then(|v| v.trim().parse().ok())
                .filter(|n: &i64| (2..=5000).contains(n))
                .unwrap_or(DEFAULT_GROUP_MAX),
            token_key,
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
    if !flag {
        return Err(not_found());
    }
    let me = me.ok_or_else(not_logged_in)?;
    if !s.shield.allows(&me.name) {
        return Err(not_found());
    }
    Ok(me)
}

fn no_store(body: Value) -> Response {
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

#[derive(Deserialize)]
struct KeyBody {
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
    let mut r = Json(json!({
        "enabled": { "keys": c.keys, "dms": c.dms, "media": c.media, "groups": c.groups, "unfurl": c.unfurl },
        "allowed": allowed,
        "moderation_keys": [],
        "limits": {
            "text_chars": crate::chat::MAX_TEXT_CHARS,
            "images": 10,
            "image_bytes": 1_048_576,
            "video_bytes": 10_485_760,
            "audio_bytes": 2_097_152,
            "preview_bytes": 262_144,
            "env_bytes": 16_384,
            "group_members": c.group_max,
        },
    }))
    .into_response();
    let cache = if c.allow.is_empty() { "public, max-age=60" } else { "private, max-age=60" };
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    r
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

async fn put_keys(State(s): State<AppState>, Me(me): Me, body: Result<Json<KeyBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = gate(&s, me, s.shield.keys)?;
    let Json(body) = body?;
    let key = check_key(me.id, &body, Utc::now().timestamp_millis())?;
    if let Some((kid, _, _)) = current_key(&s.db, me.id).await? {
        if kid == key.kid {
            let row = key_of(&s.db, me.id).await?.ok_or_else(not_found)?;
            return Ok(no_store(json!({ "key": row.json() })));
        }
    }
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
    tx.commit().await?;
    log::info!("{}: shield keys set ({})", me.name, hex_prefix(&key.kid));
    let row = key_of(&s.db, me.id).await?.ok_or_else(not_found)?;
    Ok(no_store(json!({ "key": row.json() })))
}

fn hex_prefix(kid: &[u8]) -> String {
    kid.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

async fn delete_keys(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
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
    tx.commit().await?;
    if gone > 0 {
        log::info!("{}: shield keys turned off", me.name);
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
        assert!(!c.keys && !c.dms && !c.media && !c.groups && !c.unfurl);
        assert_eq!(c.group_max, 500);
        assert!(c.allows("anyone"));
    }

    #[test]
    fn media_needs_the_token_key_and_the_allowlist_is_lowercased() {
        let c = Config::from_vars(vars(&[("SHIELD_MEDIA", "1"), ("SHIELD_ALLOW_NAMES", " Billy, bob ,,")]));
        assert!(!c.media);
        assert!(c.allows("billy") && c.allows("bob") && !c.allows("carol"));
        let key = B64U.encode([7u8; 32]);
        let c = Config::from_vars(vars(&[("SHIELD_MEDIA", "1"), ("SHIELD_TOKEN_KEY", &key), ("SHIELD_KEYS", "true")]));
        assert!(c.media && c.keys);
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
