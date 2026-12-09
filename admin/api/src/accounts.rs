use std::sync::OnceLock;

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Utc};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::audit::{line, Audit};
use crate::auth::{cookie, open_account_session, Admin};
use crate::cap::unlogged;
use crate::{private, signed_in_admin, with_cookie, App, Refusal};

const ARGON2_ALGORITHM: Algorithm = Algorithm::Argon2id;
const ARGON2_VERSION: Version = Version::V0x13;
const ARGON2_M_COST_KIB: u32 = 19_456;
const ARGON2_T_COST: u32 = 2;
const ARGON2_P_COST: u32 = 1;
pub(crate) const PASSWORD_BYTES: usize = 32;
pub(crate) const MAX_PASSWORD_CHARS: usize = 256;
const MIN_NAME: usize = 2;
const MAX_NAME: usize = 32;
const REVOKE_LOCK: i64 = 4_700_045;
const TAKEN: &str = "that name is taken";
const REVOKED: &str = "that admin is revoked";

fn hasher() -> Argon2<'static> {
    let params = Params::new(ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST, None).expect("argon2 params");
    Argon2::new(ARGON2_ALGORITHM, ARGON2_VERSION, params)
}

pub(crate) fn hash_password(password: &str) -> Option<String> {
    let salt = SaltString::generate(&mut OsRng);
    hasher().hash_password(password.as_bytes(), &salt).ok().map(|h| h.to_string())
}

pub(crate) fn verify_password(password: &str, hash: &str) -> bool {
    if password.chars().count() > MAX_PASSWORD_CHARS {
        return false;
    }
    PasswordHash::new(hash).map(|h| hasher().verify_password(password.as_bytes(), &h).is_ok()).unwrap_or(false)
}

fn dummy_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| hash_password(&new_password()).expect("argon2 hash"))
}

pub(crate) fn warm() {
    dummy_hash();
}

async fn hash_blocking(password: String) -> Option<String> {
    tokio::task::spawn_blocking(move || hash_password(&password)).await.ok().flatten()
}

async fn verify_blocking(password: String, hash: String) -> bool {
    tokio::task::spawn_blocking(move || verify_password(&password, &hash)).await.unwrap_or(false)
}

pub(crate) fn new_password() -> String {
    let mut bytes = [0u8; PASSWORD_BYTES];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn next_generation(old: i32) -> i32 {
    loop {
        let next = OsRng.next_u32() as i32;
        if next != old {
            return next;
        }
    }
}

pub(crate) fn session_holds(stored: i32, session: i32, revoked: bool) -> bool {
    !revoked && stored == session
}

fn new_id() -> Uuid {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    uuid::Builder::from_random_bytes(bytes).into_uuid()
}

pub(crate) fn clean_name(raw: &str) -> Result<String, Refusal> {
    let name = raw.trim().to_lowercase();
    let shape = name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if !(MIN_NAME..=MAX_NAME).contains(&name.len()) || !shape {
        return Err(Refusal(StatusCode::BAD_REQUEST, "2 to 32 letters, digits, - or _", "username"));
    }
    Ok(name)
}

pub(crate) fn shown_name(raw: &str) -> String {
    raw.trim().chars().filter(|c| !c.is_control()).take(64).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Blocked {
    Yourself,
    Revoked,
    LastAdmin,
}

impl Blocked {
    pub(crate) fn words(self) -> &'static str {
        match self {
            Blocked::Yourself => "you can't revoke yourself",
            Blocked::Revoked => "already revoked",
            Blocked::LastAdmin => "can't revoke the last admin",
        }
    }
}

pub(crate) fn may_revoke(me: Option<Uuid>, target: Uuid, target_live: bool, live: i64) -> Result<(), Blocked> {
    if me == Some(target) {
        return Err(Blocked::Yourself);
    }
    if !target_live {
        return Err(Blocked::Revoked);
    }
    if live <= 1 {
        return Err(Blocked::LastAdmin);
    }
    Ok(())
}

pub(crate) async fn live(db: &PgPool, id: Uuid, generation: i32) -> Result<Option<String>, sqlx::Error> {
    Ok(lookup(db, id).await?.filter(|(_, stored, revoked)| session_holds(*stored, generation, *revoked)).map(|(name, _, _)| name))
}

async fn lookup(db: &PgPool, id: Uuid) -> Result<Option<(String, i32, bool)>, sqlx::Error> {
    let row: Option<(String, i32, Option<DateTime<Utc>>)> =
        sqlx::query_as("SELECT username, generation, revoked_at FROM admin_accounts WHERE id = $1").bind(id).fetch_optional(db).await?;
    Ok(row.map(|(name, generation, revoked)| (name, generation, revoked.is_some())))
}

pub(crate) struct Found {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) generation: i32,
}

pub(crate) async fn check(db: &PgPool, raw_name: &str, password: &str) -> Result<Option<Found>, Refusal> {
    let row: Option<(Uuid, String, String, i32, Option<DateTime<Utc>>)> = match clean_name(raw_name) {
        Ok(name) => {
            sqlx::query_as("SELECT id, username, password_hash, generation, revoked_at FROM admin_accounts WHERE username = $1")
                .bind(name)
                .fetch_optional(db)
                .await?
        }
        Err(_) => None,
    };
    let live = row.filter(|r| r.4.is_none());
    let hash = live.as_ref().map(|r| r.2.clone()).unwrap_or_else(|| dummy_hash().to_owned());
    let right = verify_blocking(password.to_owned(), hash).await;
    Ok(live.filter(|_| right).map(|(id, name, _, generation, _)| Found { id, name, generation }))
}

pub(crate) async fn touch(rw: &PgPool, id: Uuid) {
    if let Err(e) = sqlx::query("UPDATE admin_accounts SET last_login_at = now() WHERE id = $1").bind(id).execute(rw).await {
        log::warn!("admin {id}: could not note the login time: {e}");
    }
}

fn admin_id(raw: &str) -> Result<Uuid, Refusal> {
    Uuid::parse_str(raw.trim()).map_err(|_| no_admin())
}

fn no_admin() -> Refusal {
    Refusal(StatusCode::NOT_FOUND, "no such admin", "admin")
}

fn entry(actor: &str, headers: &HeaderMap, action: &str, id: Option<Uuid>, name: &str) -> Value {
    let mut e = line(actor, headers, action);
    e["target_name"] = json!(name);
    if let Some(id) = id {
        e["admin_id"] = json!(id);
    }
    e
}

async fn refuse(app: &App, me: &Admin, headers: &HeaderMap, attempt: &str, id: Option<Uuid>, name: &str, why: &'static str) -> Refusal {
    let mut e = entry(&me.name, headers, "admin.refused", id, name);
    e["attempt"] = json!(attempt);
    e["reason"] = json!(why);
    app.audit.try_write(&e).await;
    Refusal(StatusCode::CONFLICT, why, "admin")
}

type ListRow = (Uuid, String, DateTime<Utc>, String, Option<DateTime<Utc>>, DateTime<Utc>, Option<DateTime<Utc>>, Option<String>);

pub(crate) async fn list(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    let me = signed_in_admin(&app, &headers).await?;
    let rows: Vec<ListRow> = sqlx::query_as(
        "SELECT id, username, created_at, created_by, last_login_at, password_set_at, revoked_at, revoked_by FROM admin_accounts ORDER BY revoked_at IS NOT NULL, created_at",
    )
    .fetch_all(&app.db)
    .await?;
    let rows: Vec<Value> = rows
        .into_iter()
        .map(|(id, username, created_at, created_by, last_login_at, password_set_at, revoked_at, revoked_by)| {
            json!({ "id": id, "username": username, "created_at": created_at, "created_by": created_by, "last_login_at": last_login_at, "password_set_at": password_set_at, "revoked_at": revoked_at, "revoked_by": revoked_by })
        })
        .collect();
    let env = app.login.is_set().then(|| app.login.user.clone());
    Ok(private(Json(json!({ "rows": rows, "env": env, "me": me.id })).into_response()))
}

#[derive(Deserialize)]
pub(crate) struct NewAdmin {
    username: String,
}

pub(crate) enum Made {
    Taken,
    Failed(Refusal),
}

impl From<sqlx::Error> for Made {
    fn from(e: sqlx::Error) -> Self {
        Made::Failed(e.into())
    }
}

fn is_unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error().and_then(|d| d.code()).is_some_and(|c| c == "23505")
}

fn no_hash() -> Refusal {
    Refusal(StatusCode::SERVICE_UNAVAILABLE, "could not make a password", "retry")
}

pub(crate) async fn insert(rw: &PgPool, audit: &Audit, actor: &str, headers: &HeaderMap, name: &str) -> Result<(Uuid, String), Made> {
    let password = new_password();
    let hash = hash_blocking(password.clone()).await.ok_or_else(|| Made::Failed(no_hash()))?;
    let id = new_id();
    let mut tx = rw.begin().await?;
    let done = sqlx::query("INSERT INTO admin_accounts (id, username, password_hash, created_by) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(name)
        .bind(&hash)
        .bind(actor)
        .execute(&mut *tx)
        .await;
    match done {
        Err(e) if is_unique_violation(&e) => return Err(Made::Taken),
        Err(e) => return Err(e.into()),
        Ok(_) => {}
    }
    let e = entry(actor, headers, "admin.created", Some(id), name);
    if let Err(err) = audit.write(&e).await {
        log::error!("audit: could not write {e}, so the admin was not made: {err}");
        return Err(Made::Failed(unlogged()));
    }
    tx.commit().await?;
    Ok((id, password))
}

pub(crate) async fn create(State(app): State<App>, headers: HeaderMap, body: Option<Json<NewAdmin>>) -> Result<Response, Refusal> {
    let me = signed_in_admin(&app, &headers).await?;
    let Some(Json(body)) = body else {
        return Err(Refusal(StatusCode::BAD_REQUEST, "username needed", "username"));
    };
    let name = clean_name(&body.username)?;
    if app.login.is_set() && name == app.login.user.trim().to_lowercase() {
        return Err(refuse(&app, &me, &headers, "create", None, &name, TAKEN).await);
    }
    match insert(&app.rw, &app.audit, &me.name, &headers, &name).await {
        Ok((id, password)) => Ok(private((StatusCode::CREATED, Json(json!({ "id": id, "username": name, "password": password }))).into_response())),
        Err(Made::Taken) => Err(refuse(&app, &me, &headers, "create", None, &name, TAKEN).await),
        Err(Made::Failed(r)) => Err(r),
    }
}

pub(crate) async fn reset(State(app): State<App>, headers: HeaderMap, Path(raw): Path<String>) -> Result<Response, Refusal> {
    let me = signed_in_admin(&app, &headers).await?;
    let id = admin_id(&raw)?;
    let Some((name, generation, revoked)) = lookup(&app.db, id).await? else {
        return Err(no_admin());
    };
    if revoked {
        return Err(refuse(&app, &me, &headers, "password_reset", Some(id), &name, REVOKED).await);
    }
    let password = new_password();
    let hash = hash_blocking(password.clone()).await.ok_or_else(no_hash)?;
    let next = next_generation(generation);
    let mut tx = app.rw.begin().await?;
    let done = sqlx::query("UPDATE admin_accounts SET password_hash = $2, password_set_at = now(), generation = $3 WHERE id = $1 AND revoked_at IS NULL")
        .bind(id)
        .bind(&hash)
        .bind(next)
        .execute(&mut *tx)
        .await?;
    if done.rows_affected() == 0 {
        drop(tx);
        return Err(refuse(&app, &me, &headers, "password_reset", Some(id), &name, REVOKED).await);
    }
    let e = entry(&me.name, &headers, "admin.password_reset", Some(id), &name);
    if let Err(err) = app.audit.write(&e).await {
        log::error!("audit: could not write {e}, so the password stays: {err}");
        return Err(unlogged());
    }
    tx.commit().await?;
    let res = private(Json(json!({ "id": id, "username": name, "password": password })).into_response());
    if me.id == Some(id) {
        let token = open_account_session(&app, id, next).await?;
        return Ok(with_cookie(res, &cookie(Some(&token))));
    }
    Ok(res)
}

pub(crate) async fn revoke(State(app): State<App>, headers: HeaderMap, Path(raw): Path<String>) -> Result<Response, Refusal> {
    let me = signed_in_admin(&app, &headers).await?;
    let id = admin_id(&raw)?;
    let Some((name, generation, _)) = lookup(&app.db, id).await? else {
        return Err(no_admin());
    };
    let mut tx = app.rw.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(REVOKE_LOCK).execute(&mut *tx).await?;
    let target_live: Option<bool> = sqlx::query_scalar("SELECT revoked_at IS NULL FROM admin_accounts WHERE id = $1").bind(id).fetch_optional(&mut *tx).await?;
    let live: i64 = sqlx::query_scalar("SELECT count(*) FROM admin_accounts WHERE revoked_at IS NULL").fetch_one(&mut *tx).await?;
    if let Err(blocked) = may_revoke(me.id, id, target_live.unwrap_or(false), live) {
        drop(tx);
        return Err(refuse(&app, &me, &headers, "revoke", Some(id), &name, blocked.words()).await);
    }
    let done = sqlx::query("UPDATE admin_accounts SET revoked_at = now(), revoked_by = $2, generation = $3 WHERE id = $1 AND revoked_at IS NULL")
        .bind(id)
        .bind(&me.name)
        .bind(next_generation(generation))
        .execute(&mut *tx)
        .await?;
    if done.rows_affected() == 0 {
        drop(tx);
        return Err(refuse(&app, &me, &headers, "revoke", Some(id), &name, Blocked::Revoked.words()).await);
    }
    let e = entry(&me.name, &headers, "admin.revoked", Some(id), &name);
    if let Err(err) = app.audit.write(&e).await {
        log::error!("audit: could not write {e}, so the admin stays: {err}");
        return Err(unlogged());
    }
    tx.commit().await?;
    Ok(private(Json(json!({ "id": id, "revoked": true })).into_response()))
}

pub(crate) async fn cli_add(raw: &str, rw: &PgPool, audit: &Audit, env_user: &str) -> Result<String, String> {
    let name = clean_name(raw).map_err(|r| r.1.to_owned())?;
    if !env_user.trim().is_empty() && name == env_user.trim().to_lowercase() {
        return Err(TAKEN.to_owned());
    }
    match insert(rw, audit, "cli", &HeaderMap::new(), &name).await {
        Ok((_, password)) => Ok(password),
        Err(Made::Taken) => Err(TAKEN.to_owned()),
        Err(Made::Failed(r)) => Err(r.1.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_is_32_random_bytes_in_base64url() {
        let a = new_password();
        let b = new_password();
        assert_eq!(a.len(), 43);
        assert_ne!(a, b);
        assert!(a.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
        assert_eq!(URL_SAFE_NO_PAD.decode(&a).unwrap().len(), PASSWORD_BYTES);
    }

    #[test]
    fn the_hash_is_argon2id_with_the_main_api_params_and_verifies() {
        let password = new_password();
        let hash = hash_password(&password).unwrap();
        assert!(hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(!hash.contains(&password));
        assert!(verify_password(&password, &hash));
        assert!(!verify_password(&format!("{password}x"), &hash));
        assert!(!verify_password("", &hash));
        assert!(!verify_password(&password, "not a hash"));
        assert_ne!(hash, hash_password(&password).unwrap(), "every hash gets its own salt");
        assert!(!verify_password(&"a".repeat(MAX_PASSWORD_CHARS + 1), &hash));
    }

    #[test]
    fn the_dummy_hash_never_matches_a_guess() {
        assert!(dummy_hash().starts_with("$argon2id$"));
        assert!(!verify_password("test", dummy_hash()));
        assert!(!verify_password("", dummy_hash()));
    }

    #[test]
    fn a_new_generation_always_differs() {
        for old in [0, 1, -1, i32::MAX, i32::MIN] {
            for _ in 0..200 {
                assert_ne!(next_generation(old), old);
            }
        }
    }

    #[test]
    fn a_session_holds_only_while_its_generation_is_current_and_not_revoked() {
        assert!(session_holds(5, 5, false));
        assert!(!session_holds(6, 5, false), "a new password ends old sessions");
        assert!(!session_holds(5, 5, true), "revoked ends every session");
        let old = 9;
        let next = next_generation(old);
        assert!(!session_holds(next, old, false));
        assert!(session_holds(next, next, false));
    }

    #[test]
    fn nobody_revokes_themselves_or_the_last_admin() {
        let me = Uuid::from_u128(1);
        let them = Uuid::from_u128(2);
        assert_eq!(may_revoke(Some(me), me, true, 5), Err(Blocked::Yourself));
        assert_eq!(may_revoke(Some(me), them, true, 1), Err(Blocked::LastAdmin));
        assert_eq!(may_revoke(None, them, true, 1), Err(Blocked::LastAdmin), "the env login counts for nothing");
        assert_eq!(may_revoke(Some(me), them, false, 3), Err(Blocked::Revoked));
        assert_eq!(may_revoke(Some(me), them, true, 2), Ok(()));
        assert_eq!(may_revoke(None, them, true, 2), Ok(()));
        for b in [Blocked::Yourself, Blocked::Revoked, Blocked::LastAdmin] {
            let w = b.words();
            assert_eq!(w, w.to_lowercase());
            assert!(w.split_whitespace().count() <= 8);
        }
    }

    #[test]
    fn names_are_lowercase_short_and_plain() {
        assert_eq!(clean_name(" Billy ").unwrap(), "billy");
        assert_eq!(clean_name("adder-check").unwrap(), "adder-check");
        assert_eq!(clean_name("a_1").unwrap(), "a_1");
        assert!(clean_name("a").is_err());
        assert!(clean_name(&"a".repeat(33)).is_err());
        assert!(clean_name("bob smith").is_err());
        assert!(clean_name("bób").is_err());
        assert!(clean_name("").is_err());
        assert_eq!(shown_name(" bo\nb "), "bob");
        assert_eq!(shown_name(&"x".repeat(100)).len(), 64);
    }

    async fn local_app(audit: Audit) -> Option<(App, PgPool)> {
        let url = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let (Some(owner), Some(ro), Some(rw), Some(redis_url)) = (url("ADMIN_TEST_OWNER_URL"), url("ADMIN_TEST_RO_URL"), url("ADMIN_TEST_RW_URL"), url("ADMIN_TEST_REDIS_URL")) else {
            eprintln!("skipped: set ADMIN_TEST_OWNER_URL, ADMIN_TEST_RO_URL, ADMIN_TEST_RW_URL and ADMIN_TEST_REDIS_URL to run against a local database");
            return None;
        };
        let owner = PgPool::connect(&owner).await.unwrap();
        let db = PgPool::connect(&ro).await.unwrap();
        let rw = PgPool::connect(&rw).await.unwrap();
        let redis = redis::aio::ConnectionManager::new(redis::Client::open(redis_url).unwrap()).await.unwrap();
        let login = crate::auth::Login { user: "test".into(), password: "test".into() };
        Some((App { db, rw, groups_per_owner: 2, audit, redis, login, probes: crate::site::Probes::from_env() }, owner))
    }

    fn headers_with(token: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(axum::http::header::COOKIE, format!("admin_session={token}").parse().unwrap());
        h.insert("x-forwarded-for", "10.9.9.8".parse().unwrap());
        h
    }

    async fn body(res: Response) -> (StatusCode, Value) {
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 8192).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn add(app: &App, h: &HeaderMap, name: &str) -> Result<(Uuid, String), Refusal> {
        let res = create(State(app.clone()), h.clone(), Some(Json(NewAdmin { username: name.into() }))).await?;
        let (status, b) = body(res).await;
        assert_eq!(status, StatusCode::CREATED);
        Ok((b["id"].as_str().unwrap().parse().unwrap(), b["password"].as_str().unwrap().to_owned()))
    }

    async fn session(app: &App, name: &str, password: &str) -> Option<HeaderMap> {
        let f = check(&app.db, name, password).await.unwrap()?;
        Some(headers_with(&open_account_session(app, f.id, f.generation).await.unwrap()))
    }

    #[tokio::test]
    async fn admins_are_added_reset_and_revoked_and_their_sessions_follow() {
        let dir = std::env::temp_dir().join(format!("admin-accounts-audit-{}", new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let audit = Audit::new(dir.join("actions.jsonl"));
        let Some((app, owner)) = local_app(audit.clone()).await else { return };
        sqlx::query("UPDATE admin_accounts SET revoked_at = now(), revoked_by = 'test' WHERE revoked_at IS NULL").execute(&owner).await.unwrap();
        let env = headers_with(&crate::auth::open_session(&app).await.unwrap());
        let tag = &new_id().simple().to_string()[..8];
        let (amy, b) = (format!("amy-{tag}"), format!("bob-{tag}"));

        let (amy_id, amy_pw) = add(&app, &env, &amy.to_uppercase()).await.unwrap();
        assert_eq!(amy_pw.len(), 43);
        let stored: String = sqlx::query_scalar("SELECT password_hash FROM admin_accounts WHERE id = $1").bind(amy_id).fetch_one(&owner).await.unwrap();
        assert!(stored.starts_with("$argon2id$v=19$m=19456,t=2,p=1$") && !stored.contains(&amy_pw));
        assert_eq!(add(&app, &env, &amy).await.unwrap_err().1, TAKEN);
        assert_eq!(add(&app, &env, "Test").await.unwrap_err().1, TAKEN);
        assert!(check(&app.db, &amy, "wrong").await.unwrap().is_none());
        assert!(check(&app.db, "nobody-here", &amy_pw).await.unwrap().is_none());
        let amy_h = session(&app, &amy, &amy_pw).await.expect("amy logs in");
        assert_eq!(signed_in_admin(&app, &amy_h).await.unwrap(), Admin { name: amy.clone(), id: Some(amy_id) });

        let revoke_as = |h: &HeaderMap, id: Uuid| revoke(State(app.clone()), h.clone(), Path(id.to_string()));
        let err = revoke_as(&env, amy_id).await.unwrap_err();
        assert_eq!((err.0, err.1), (StatusCode::CONFLICT, "can't revoke the last admin"));
        let (bob_id, bob_pw) = add(&app, &amy_h, &b).await.unwrap();
        let err = revoke_as(&amy_h, amy_id).await.unwrap_err();
        assert_eq!((err.0, err.1), (StatusCode::CONFLICT, "you can't revoke yourself"));

        let bob_h = session(&app, &b, &bob_pw).await.expect("bob logs in");
        let (status, reset_body) = body(reset(State(app.clone()), env.clone(), Path(bob_id.to_string())).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        let bob_new = reset_body["password"].as_str().unwrap().to_owned();
        assert_ne!(bob_new, bob_pw);
        assert_eq!(signed_in_admin(&app, &bob_h).await.unwrap_err().0, StatusCode::FORBIDDEN, "a new password ends the old session");
        assert!(session(&app, &b, &bob_pw).await.is_none());
        let bob_h = session(&app, &b, &bob_new).await.expect("the new password works");

        let res = reset(State(app.clone()), amy_h.clone(), Path(amy_id.to_string())).await.unwrap();
        let fresh = res.headers().get(axum::http::header::SET_COOKIE).and_then(|v| v.to_str().ok()).and_then(|c| c.strip_prefix("admin_session=")).map(|c| c.split(';').next().unwrap().to_owned()).expect("a fresh cookie for yourself");
        assert!(signed_in_admin(&app, &amy_h).await.is_err());
        let amy_h = headers_with(&fresh);
        assert_eq!(signed_in_admin(&app, &amy_h).await.unwrap().id, Some(amy_id));

        let (status, _) = body(revoke_as(&amy_h, bob_id).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        assert!(signed_in_admin(&app, &bob_h).await.is_err(), "revoked ends the session at once");
        assert!(session(&app, &b, &bob_new).await.is_none());
        let err = revoke_as(&amy_h, bob_id).await.unwrap_err();
        assert_eq!((err.0, err.1), (StatusCode::CONFLICT, "already revoked"));
        let err = reset(State(app.clone()), amy_h.clone(), Path(bob_id.to_string())).await.unwrap_err();
        assert_eq!((err.0, err.1), (StatusCode::CONFLICT, REVOKED));
        let err = revoke_as(&env, amy_id).await.unwrap_err();
        assert_eq!(err.1, "can't revoke the last admin");

        let (status, listed) = body(list(State(app.clone()), amy_h.clone()).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listed["env"], "test");
        assert_eq!(listed["me"], amy_id.to_string());
        let mine: Vec<&Value> = listed["rows"].as_array().unwrap().iter().filter(|r| r["username"] == amy || r["username"] == b).collect();
        assert_eq!(mine.len(), 2);
        assert!(mine.iter().all(|r| r.get("password_hash").is_none() && r.get("password").is_none()));
        assert!(mine.iter().any(|r| r["username"] == b && r["revoked_by"] == amy));

        let lines = audit.find(&crate::audit::Filter::default()).await.rows;
        let text = serde_json::to_string(&lines).unwrap();
        for secret in [&amy_pw, &bob_pw, &bob_new, &stored] {
            assert!(!text.contains(secret.as_str()), "no password or hash in the log");
        }
        let actions: Vec<&str> = lines.iter().rev().map(|l| l["action"].as_str().unwrap()).collect();
        assert_eq!(
            actions,
            ["admin.created", "admin.refused", "admin.refused", "admin.refused", "admin.created", "admin.refused", "admin.password_reset", "admin.password_reset", "admin.revoked", "admin.refused", "admin.refused", "admin.refused"]
        );
        assert!(lines.iter().all(|l| l["target_name"].is_string()));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
