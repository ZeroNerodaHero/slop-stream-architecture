use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use chrono::{DateTime, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use redis::AsyncCommands;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::{client_ip, login_key, open_login, set_cookie, too_many, with_cookie, Account, Me, LOGIN_PER_IP, LOGIN_PER_NAME, LOGIN_WINDOW_SECS};
use crate::shield::{fixed, gate, hex_prefix, no_store, MAX_PASSKEYS};
use crate::shield_passkeys::{clean_label, cred_hash};
use crate::timings::Redis;
use crate::webauthn::{check_assertion, check_attestation, check_client, Policy, Refusal, CHALLENGE_BYTES};
use crate::{ApiError, AppState};

pub(crate) const CHALLENGE_SECS: u64 = 120;
const TIMEOUT_MS: u64 = 120_000;
const HOUR_SECS: i64 = 60 * 60;
const DAY_SECS: i64 = 24 * HOUR_SECS;
const BEGINS_PER_HOUR: i64 = 30;
const CHANGES_PER_DAY: i64 = 10;
const NEED_UV: bool = false;

pub(crate) trait Challenges {
    async fn keep(&mut self, key: &str, secs: u64) -> Result<(), ApiError>;
    async fn take(&mut self, key: &str) -> Result<bool, ApiError>;
}

pub(crate) struct InRedis(pub(crate) Redis);

impl Challenges for InRedis {
    async fn keep(&mut self, key: &str, secs: u64) -> Result<(), ApiError> {
        let () = self.0.set_ex(key, "1", secs).await?;
        Ok(())
    }

    async fn take(&mut self, key: &str) -> Result<bool, ApiError> {
        let got: Option<String> = redis::cmd("GETDEL").arg(key).query_async(&mut self.0).await?;
        Ok(got.is_some())
    }
}

pub(crate) fn login_challenge(challenge: &[u8]) -> String {
    format!("pk:chal:login:{}", B64U.encode(challenge))
}

pub(crate) fn register_challenge(user: Uuid, challenge: &[u8]) -> String {
    format!("pk:chal:reg:{user}:{}", B64U.encode(challenge))
}

pub(crate) async fn issue<C: Challenges>(store: &mut C, key_of: impl Fn(&[u8]) -> String) -> Result<[u8; CHALLENGE_BYTES], ApiError> {
    let mut challenge = [0u8; CHALLENGE_BYTES];
    OsRng.fill_bytes(&mut challenge);
    store.keep(&key_of(&challenge), CHALLENGE_SECS).await?;
    Ok(challenge)
}

pub(crate) async fn spend<C: Challenges>(store: &mut C, key: &str) -> Result<(), ApiError> {
    if store.take(key).await? {
        Ok(())
    } else {
        Err(refused(Refusal::Challenge))
    }
}

fn refused(why: Refusal) -> ApiError {
    log::info!("passkey refused: {why:?}");
    ApiError::new(StatusCode::UNAUTHORIZED, "passkey not accepted")
}

fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "not found")
}

fn bad(why: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, why.to_string())
}

fn b64(field: &str, raw: &str, max: usize) -> Result<Vec<u8>, ApiError> {
    B64U.decode(raw.trim().trim_end_matches('=')).ok().filter(|b| !b.is_empty() && b.len() <= max).ok_or_else(|| bad(&format!("bad {field}")))
}

fn cred_id_of(raw: &str) -> Result<Vec<u8>, ApiError> {
    b64("cred_id", raw, 1023).and_then(|c| if c.len() >= 16 { Ok(c) } else { Err(bad("bad cred_id")) })
}

fn policy(s: &AppState) -> Policy<'_> {
    Policy { rp_id: &s.shield.rp_id, need_uv: NEED_UV }
}

fn login_on(c: &crate::shield::Config) -> Result<(), ApiError> {
    if c.passkey_login {
        Ok(())
    } else {
        Err(not_found())
    }
}

async fn login_begin(State(s): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    login_on(&s.shield)?;
    let ip = client_ip(&headers);
    let (n, ttl) = crate::ratelimit::hit(&s.redis, &format!("rl:login:pk:{ip}"), LOGIN_WINDOW_SECS).await?;
    if n > LOGIN_PER_IP {
        return Err(too_many().retry_after(if ttl > 0 { ttl } else { LOGIN_WINDOW_SECS }));
    }
    let challenge = issue(&mut InRedis(s.redis.clone()), login_challenge).await?;
    Ok(no_store(json!({ "challenge": B64U.encode(challenge), "rp_id": s.shield.rp_id, "timeout_ms": TIMEOUT_MS })))
}

type LoginRow = (Uuid, String, Vec<u8>, Vec<u8>, i64);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Assertion {
    cred_id: String,
    client_data: String,
    auth_data: String,
    signature: String,
    user_handle: String,
}

async fn login_finish(State(s): State<AppState>, headers: HeaderMap, body: Result<Json<Assertion>, JsonRejection>) -> Result<Response, ApiError> {
    login_on(&s.shield)?;
    let Json(body) = body?;
    let ip = client_ip(&headers);
    let (from_ip, ip_ttl) = crate::ratelimit::hit(&s.redis, &format!("rl:login:ip:{ip}"), LOGIN_WINDOW_SECS).await?;
    if from_ip > LOGIN_PER_IP {
        return Err(too_many().retry_after(if ip_ttl > 0 { ip_ttl } else { LOGIN_WINDOW_SECS }));
    }
    let cred_id = cred_id_of(&body.cred_id)?;
    let client = b64("client_data", &body.client_data, 4096)?;
    let auth = b64("auth_data", &body.auth_data, 4096)?;
    let sig = b64("signature", &body.signature, 1024)?;
    let handle = b64("user_handle", &body.user_handle, 64)?;
    let challenge = check_client(&client, "webauthn.get", &s.shield.rp_id).map_err(refused)?;
    spend(&mut InRedis(s.redis.clone()), &login_challenge(&challenge)).await?;
    let hash = cred_hash(&cred_id);
    let row: Option<LoginRow> = sqlx::query_as(
        "SELECT p.user_id, s.name, p.cred_id, p.public_key, p.sign_count FROM passkey_logins p JOIN streamers s ON s.id = p.user_id WHERE p.cred_hash = $1",
    )
    .bind(&hash[..])
    .fetch_optional(&s.db)
    .await?;
    let Some((id, name, stored_id, key, stored)) = row else { return Err(refused(Refusal::Credential)) };
    if stored_id != cred_id || handle != id.as_bytes() {
        return Err(refused(Refusal::Credential));
    }
    let name_key = login_key(&ip, &name);
    let (tries, name_ttl) = crate::ratelimit::hit(&s.redis, &name_key, LOGIN_WINDOW_SECS).await?;
    if tries > LOGIN_PER_NAME {
        return Err(too_many().retry_after(if name_ttl > 0 { name_ttl } else { LOGIN_WINDOW_SECS }));
    }
    if !s.shield.allows(&name) {
        return Err(refused(Refusal::Credential));
    }
    let stored = u32::try_from(stored).map_err(|_| refused(Refusal::Counter))?;
    let count = check_assertion(&policy(&s), &key, stored, &auth, &client, &sig).map_err(refused)?;
    let moved = sqlx::query(
        "UPDATE passkey_logins SET sign_count = $2, last_used_at = now()
         WHERE cred_hash = $1 AND (sign_count < $2 OR (sign_count = 0 AND $2 = 0))",
    )
    .bind(&hash[..])
    .bind(count as i64)
    .execute(&s.db)
    .await?
    .rows_affected();
    if moved == 0 {
        return Err(refused(Refusal::Counter));
    }
    let _: () = s.redis.clone().del(&name_key).await?;
    let me = Account { id, name };
    let token = open_login(&s.db, &me).await?;
    log::info!("{}: logged in with a passkey ({})", me.name, hex_prefix(&hash));
    Ok(with_cookie(StatusCode::OK, set_cookie(&token), json!({ "id": me.id, "name": me.name })))
}

fn allowed(s: &AppState, me: Option<Account>) -> Result<Account, ApiError> {
    gate(s, me, s.shield.passkey_login)
}

type Row = (Vec<u8>, Vec<u8>, String, DateTime<Utc>, Option<DateTime<Utc>>);

const COLUMNS: &str = "cred_hash, cred_id, label, created_at, last_used_at";

fn row_json((cred_hash, cred_id, label, created_at, last_used_at): Row) -> Value {
    json!({
        "cred_hash": B64U.encode(cred_hash),
        "cred_id": B64U.encode(cred_id),
        "label": label,
        "created_at": created_at.timestamp_millis(),
        "last_used_at": last_used_at.map(|t| t.timestamp_millis()),
    })
}

async fn list(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let rows: Vec<Row> = sqlx::query_as(&format!("SELECT {COLUMNS} FROM passkey_logins WHERE user_id = $1 ORDER BY created_at"))
        .bind(me.id)
        .fetch_all(&s.db)
        .await?;
    Ok(no_store(json!({ "passkeys": rows.into_iter().map(row_json).collect::<Vec<_>>() })))
}

async fn register_begin(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    crate::auth::limit(&s, &format!("rl:pklogin:begin:{}", me.id), HOUR_SECS, BEGINS_PER_HOUR, "too many passkey tries. try later").await?;
    let challenge = issue(&mut InRedis(s.redis.clone()), |c| register_challenge(me.id, c)).await?;
    let existing: Vec<Vec<u8>> = sqlx::query_scalar("SELECT cred_id FROM passkey_logins WHERE user_id = $1").bind(me.id).fetch_all(&s.db).await?;
    Ok(no_store(json!({
        "challenge": B64U.encode(challenge),
        "rp_id": s.shield.rp_id,
        "user_id": B64U.encode(me.id.as_bytes()),
        "exclude": existing.iter().map(|c| B64U.encode(c)).collect::<Vec<_>>(),
        "timeout_ms": TIMEOUT_MS,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    cred_id: String,
    client_data: String,
    attestation_object: String,
    label: String,
}

async fn register_finish(State(s): State<AppState>, Me(me): Me, body: Result<Json<Registration>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let Json(body) = body?;
    let cred_id = cred_id_of(&body.cred_id)?;
    let client = b64("client_data", &body.client_data, 4096)?;
    let att = b64("attestation_object", &body.attestation_object, 16384)?;
    let label = clean_label(&body.label).ok_or_else(|| bad("bad label"))?;
    let challenge = check_client(&client, "webauthn.create", &s.shield.rp_id).map_err(refused)?;
    spend(&mut InRedis(s.redis.clone()), &register_challenge(me.id, &challenge)).await?;
    let made = check_attestation(&policy(&s), &att, &cred_id).map_err(refused)?;
    crate::auth::limit(&s, &format!("rl:pklogin:{}", me.id), DAY_SECS, CHANGES_PER_DAY, "too many passkey changes today").await?;
    let hash = cred_hash(&made.cred_id);
    let mut tx = s.db.begin().await?;
    let _held: Option<Uuid> = sqlx::query_scalar("SELECT id FROM streamers WHERE id = $1 FOR UPDATE").bind(me.id).fetch_optional(&mut *tx).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM passkey_logins WHERE user_id = $1").bind(me.id).fetch_one(&mut *tx).await?;
    if count >= MAX_PASSKEYS {
        return Err(bad("too many passkeys"));
    }
    let row: Option<Row> = sqlx::query_as(&format!(
        "INSERT INTO passkey_logins (cred_hash, user_id, cred_id, public_key, alg, sign_count, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (cred_hash) DO NOTHING
         RETURNING {COLUMNS}"
    ))
    .bind(&hash[..])
    .bind(me.id)
    .bind(&made.cred_id)
    .bind(&made.key)
    .bind(made.alg as i32)
    .bind(made.count as i64)
    .bind(&label)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Err(ApiError::new(StatusCode::CONFLICT, "already added")) };
    tx.commit().await?;
    log::info!("{}: login passkey added ({})", me.name, hex_prefix(&hash));
    crate::presence::publish_shield_unlock(&mut s.redis.clone(), &me.name, "passkeys").await;
    crate::notify::shield_notice(&s, &me, &format!("login passkey added · {label}")).await;
    let mut r = no_store(json!({ "passkey": row_json(row) }));
    *r.status_mut() = StatusCode::CREATED;
    Ok(r)
}

async fn remove(State(s): State<AppState>, Me(me): Me, Path(cred): Path<String>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let hash: [u8; 32] = fixed("cred", &cred).map_err(|_| not_found())?;
    crate::auth::limit(&s, &format!("rl:pklogin:{}", me.id), DAY_SECS, CHANGES_PER_DAY, "too many passkey changes today").await?;
    let mut tx = s.db.begin().await?;
    let label: Option<String> = sqlx::query_scalar("DELETE FROM passkey_logins WHERE cred_hash = $1 AND user_id = $2 RETURNING label")
        .bind(&hash[..])
        .bind(me.id)
        .fetch_optional(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM shield_passkeys WHERE cred_hash = $1 AND user_id = $2").bind(&hash[..]).bind(me.id).execute(&mut *tx).await?;
    let label = label.ok_or_else(not_found)?;
    tx.commit().await?;
    log::info!("{}: login passkey removed ({})", me.name, hex_prefix(&hash));
    crate::presence::publish_shield_unlock(&mut s.redis.clone(), &me.name, "passkeys").await;
    crate::notify::shield_notice(&s, &me, &format!("login passkey removed · {label}")).await;
    let mut out = StatusCode::NO_CONTENT.into_response();
    out.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(out)
}

pub(crate) async fn drop_logins(conn: &mut PgConnection, user: Uuid, hashes: &[Vec<u8>]) -> Result<u64, sqlx::Error> {
    if hashes.is_empty() {
        return Ok(0);
    }
    Ok(sqlx::query("DELETE FROM passkey_logins WHERE user_id = $1 AND cred_hash = ANY($2)").bind(user).bind(hashes).execute(conn).await?.rows_affected())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/login/passkey/begin", post(login_begin))
        .route("/api/login/passkey", post(login_finish))
        .route("/api/passkeys", get(list).post(register_finish))
        .route("/api/passkeys/begin", post(register_begin))
        .route("/api/passkeys/{cred}", delete(remove))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    struct Memory {
        now: u64,
        kept: HashMap<String, u64>,
    }

    impl Challenges for Memory {
        async fn keep(&mut self, key: &str, secs: u64) -> Result<(), ApiError> {
            self.kept.insert(key.to_string(), self.now + secs);
            Ok(())
        }

        async fn take(&mut self, key: &str) -> Result<bool, ApiError> {
            Ok(self.kept.remove(key).is_some_and(|until| until > self.now))
        }
    }

    fn status(r: Result<(), ApiError>) -> Option<StatusCode> {
        r.err().map(|e| e.status())
    }

    #[tokio::test]
    async fn a_challenge_is_spent_once_and_dies_after_its_ttl() {
        let mut store = Memory { now: 1000, kept: HashMap::new() };
        let first = issue(&mut store, login_challenge).await.unwrap();
        let second = issue(&mut store, login_challenge).await.unwrap();
        assert_ne!(first, second);
        assert_eq!(status(spend(&mut store, &login_challenge(&first)).await), None);
        assert_eq!(status(spend(&mut store, &login_challenge(&first)).await), Some(StatusCode::UNAUTHORIZED));
        assert_eq!(status(spend(&mut store, &login_challenge(&[0u8; 32])).await), Some(StatusCode::UNAUTHORIZED));
        store.now += CHALLENGE_SECS;
        assert_eq!(status(spend(&mut store, &login_challenge(&second)).await), Some(StatusCode::UNAUTHORIZED));
        let third = issue(&mut store, login_challenge).await.unwrap();
        store.now += CHALLENGE_SECS - 1;
        assert_eq!(status(spend(&mut store, &login_challenge(&third)).await), None);
    }

    #[tokio::test]
    async fn a_registration_challenge_belongs_to_one_account_and_is_not_a_login_one() {
        let mut store = Memory { now: 0, kept: HashMap::new() };
        let me = Uuid::from_u128(1);
        let them = Uuid::from_u128(2);
        let ch = issue(&mut store, |c| register_challenge(me, c)).await.unwrap();
        assert!(spend(&mut store, &register_challenge(them, &ch)).await.is_err());
        assert!(spend(&mut store, &login_challenge(&ch)).await.is_err());
        assert!(spend(&mut store, &register_challenge(me, &ch)).await.is_ok());
    }

    #[test]
    fn with_the_flag_off_every_route_is_a_404() {
        let c = crate::shield::Config::from_vars(|k| (k == "SHIELD_KEYS" || k == "SHIELD_PASSKEYS").then(|| "1".to_string()));
        assert!(!c.passkey_login);
        let me = Account { id: Uuid::nil(), name: "billy".into() };
        assert_eq!(crate::shield::gate_with(&c, Some(me.clone()), c.passkey_login).unwrap_err().status(), StatusCode::NOT_FOUND);
        assert_eq!(login_on(&c).unwrap_err().status(), StatusCode::NOT_FOUND);
        let on = crate::shield::Config::from_vars(|k| (k == "SHIELD_PASSKEY_LOGIN").then(|| "1".to_string()));
        assert!(login_on(&on).is_ok());
        assert!(crate::shield::gate_with(&on, Some(me), on.passkey_login).is_ok());
    }

    mod db {
        use super::*;
        use crate::auth::tests::{row, test_db};
        use crate::webauthn::tests::{assertion_data, client, es256_cose, sign_es256, RP};

        async fn json_of(r: Response) -> Value {
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        }

        #[tokio::test]
        #[ignore]
        async fn a_passkey_logs_in_once_per_challenge_and_is_removed_with_its_row() {
            let config = crate::shield::Config::from_vars(|k| matches!(k, "SHIELD_PASSKEY_LOGIN" | "SHIELD_KEYS" | "SHIELD_PASSKEYS").then(|| "1".to_string()));
            let s = crate::test_state(test_db().await, config).await;
            let name = format!("pkl{}{}", std::process::id(), rand::random::<u16>());
            let id = row(&s.db, &name, Some("h")).await;
            let me = Account { id, name: name.clone() };
            for k in ["rl:login:ip:?".to_string(), "rl:login:pk:?".to_string(), login_key("?", &name), format!("rl:pklogin:{id}")] {
                let () = redis::cmd("DEL").arg(k).query_async(&mut s.redis.clone()).await.unwrap();
            }
            let key = p256::ecdsa::SigningKey::random(&mut OsRng);
            let cred = rand::random::<[u8; 24]>().to_vec();
            let hash = cred_hash(&cred);
            sqlx::query("INSERT INTO passkey_logins (cred_hash, user_id, cred_id, public_key, alg, label) VALUES ($1, $2, $3, $4, -7, 'key')")
                .bind(&hash[..])
                .bind(id)
                .bind(&cred)
                .bind(es256_cose(&key))
                .execute(&s.db)
                .await
                .unwrap();
            let begun = json_of(login_begin(State(s.clone()), HeaderMap::new()).await.unwrap()).await;
            let challenge = B64U.decode(begun["challenge"].as_str().unwrap()).unwrap();
            let cd = client("webauthn.get", &challenge, "https://nodentity.xyz");
            let auth = assertion_data(RP, 0x05, 0);
            let sig = sign_es256(&key, &auth, &cd);
            let body = || Assertion {
                cred_id: B64U.encode(&cred),
                client_data: B64U.encode(&cd),
                auth_data: B64U.encode(&auth),
                signature: B64U.encode(&sig),
                user_handle: B64U.encode(id.as_bytes()),
            };
            let ok = login_finish(State(s.clone()), HeaderMap::new(), Ok(Json(body()))).await.unwrap();
            assert_eq!(ok.status(), StatusCode::OK);
            assert!(ok.headers().get(header::SET_COOKIE).and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("login=")));
            let again = login_finish(State(s.clone()), HeaderMap::new(), Ok(Json(body()))).await;
            assert_eq!(again.err().map(|e| e.status()), Some(StatusCode::UNAUTHORIZED));
            let listed = json_of(list(State(s.clone()), Me(Some(me.clone()))).await.unwrap()).await;
            assert!(listed["passkeys"][0]["last_used_at"].is_number());
            let gone = remove(State(s.clone()), Me(Some(me.clone())), Path(B64U.encode(hash))).await.unwrap();
            assert_eq!(gone.status(), StatusCode::NO_CONTENT);
            let listed = json_of(list(State(s.clone()), Me(Some(me.clone()))).await.unwrap()).await;
            assert_eq!(listed["passkeys"].as_array().map(Vec::len), Some(0));
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(id).execute(&s.db).await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn redis_spends_a_challenge_once() {
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let mut store = InRedis(crate::connect_redis(&url).await);
        let ch = issue(&mut store, login_challenge).await.unwrap();
        assert!(spend(&mut store, &login_challenge(&ch)).await.is_ok());
        assert!(spend(&mut store, &login_challenge(&ch)).await.is_err());
    }
}
