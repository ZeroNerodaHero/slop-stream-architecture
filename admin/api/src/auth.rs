use axum::http::{header, HeaderMap, StatusCode};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{App, Refusal};

pub(crate) const SESSION_SECS: u64 = 12 * 3600;
const COOKIE: &str = "admin_session";
const FAIL_WINDOW_SECS: i64 = 600;
const MAX_FAILS: i64 = 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Admin {
    pub(crate) name: String,
    pub(crate) id: Option<Uuid>,
}

const ACCOUNT_MARK: &str = "acct:";

pub(crate) fn account_mark(id: Uuid, generation: i32) -> String {
    format!("{ACCOUNT_MARK}{id}:{generation}")
}

pub(crate) fn account_of(mark: &str) -> Option<(Uuid, i32)> {
    let (id, generation) = mark.strip_prefix(ACCOUNT_MARK)?.split_once(':')?;
    Some((Uuid::parse_str(id).ok()?, generation.parse().ok()?))
}

#[derive(Clone)]
pub(crate) struct Login {
    pub(crate) user: String,
    pub(crate) password: String,
}

impl Login {
    pub(crate) fn is_set(&self) -> bool {
        !self.user.is_empty() && !self.password.is_empty()
    }

    pub(crate) fn matches(&self, user: &str, password: &str) -> bool {
        let user_ok = same(&Sha256::digest(self.user.as_bytes()), &Sha256::digest(user.as_bytes()));
        let password_ok = same(&Sha256::digest(self.password.as_bytes()), &Sha256::digest(password.as_bytes()));
        self.is_set() & user_ok & password_ok
    }

    fn mark(&self) -> String {
        hash(&format!("admin-login:{}:{}", self.user, self.password))
    }
}

pub(crate) fn cookie(token: Option<&str>) -> String {
    match token {
        Some(t) => format!("{COOKIE}={t}; Path=/; Max-Age={SESSION_SECS}; HttpOnly; Secure; SameSite=Strict"),
        None => format!("{COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict"),
    }
}

pub(crate) fn is_token(t: &str) -> bool {
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash(t: &str) -> String {
    hex(&Sha256::digest(t.as_bytes()))
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    hex(&bytes)
}

pub(crate) fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn session_token(headers: &HeaderMap) -> Option<String> {
    let prefix = format!("{COOKIE}=");
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|kv| kv.trim().strip_prefix(prefix.as_str()))
        .find(|t| is_token(t))
        .map(str::to_owned)
}

fn session_key(token: &str) -> String {
    format!("adminsite:session:{}", hash(token))
}

pub(crate) async fn signed_in_as(app: &App, headers: &HeaderMap) -> Result<Option<Admin>, Refusal> {
    let Some(token) = session_token(headers) else { return Ok(None) };
    let mark: Option<String> = redis::cmd("GET").arg(session_key(&token)).query_async(&mut app.redis.clone()).await?;
    let Some(mark) = mark else { return Ok(None) };
    if let Some((id, generation)) = account_of(&mark) {
        return Ok(crate::accounts::live(&app.db, id, generation).await?.map(|name| Admin { name, id: Some(id) }));
    }
    if app.login.is_set() && same(mark.as_bytes(), app.login.mark().as_bytes()) {
        return Ok(Some(Admin { name: app.login.user.clone(), id: None }));
    }
    Ok(None)
}

async fn open_with(app: &App, mark: &str) -> Result<String, redis::RedisError> {
    let token = new_token();
    let _: () = redis::cmd("SET").arg(session_key(&token)).arg(mark).arg("EX").arg(SESSION_SECS).query_async(&mut app.redis.clone()).await?;
    Ok(token)
}

pub(crate) async fn open_session(app: &App) -> Result<String, redis::RedisError> {
    open_with(app, &app.login.mark()).await
}

pub(crate) async fn open_account_session(app: &App, id: Uuid, generation: i32) -> Result<String, redis::RedisError> {
    open_with(app, &account_mark(id, generation)).await
}

pub(crate) async fn close_session(app: &App, headers: &HeaderMap) -> Result<(), redis::RedisError> {
    if let Some(t) = session_token(headers) {
        let _: () = redis::cmd("DEL").arg(session_key(&t)).query_async(&mut app.redis.clone()).await?;
    }
    Ok(())
}

pub(crate) fn client_ip(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty() && v.len() <= 64)
        .unwrap_or_else(|| "unknown".to_owned())
}

fn fails_key(headers: &HeaderMap) -> String {
    format!("adminsite:fails:{}", client_ip(headers))
}

pub(crate) fn name_fails_key(name: &str) -> String {
    format!("adminsite:fails:u:{}", hash(&name.trim().to_lowercase()))
}

pub(crate) async fn too_many_fails(app: &App, headers: &HeaderMap, name: &str) -> Result<(), Refusal> {
    for key in [fails_key(headers), name_fails_key(name)] {
        let n: Option<i64> = redis::cmd("GET").arg(&key).query_async(&mut app.redis.clone()).await?;
        if n.unwrap_or(0) >= MAX_FAILS {
            return Err(Refusal(StatusCode::TOO_MANY_REQUESTS, "too many tries, wait a bit", "login"));
        }
    }
    Ok(())
}

pub(crate) async fn count_fail(app: &App, headers: &HeaderMap, name: &str) -> Result<(), redis::RedisError> {
    for key in [fails_key(headers), name_fails_key(name)] {
        let n: i64 = redis::cmd("INCR").arg(&key).query_async(&mut app.redis.clone()).await?;
        if n == 1 {
            let _: () = redis::cmd("EXPIRE").arg(&key).arg(FAIL_WINDOW_SECS).query_async(&mut app.redis.clone()).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn login(user: &str, password: &str) -> Login {
        Login { user: user.into(), password: password.into() }
    }

    #[test]
    fn both_fields_must_match_exactly() {
        let l = login("test", "test");
        assert!(l.matches("test", "test"));
        assert!(!l.matches("test", "Test"));
        assert!(!l.matches("Test", "test"));
        assert!(!l.matches("test ", "test"));
        assert!(!l.matches("", ""));
    }

    #[test]
    fn an_unset_login_lets_no_one_in() {
        assert!(!login("", "").matches("", ""));
        assert!(!login("test", "").matches("test", ""));
        assert!(!login("", "test").matches("", "test"));
    }

    #[test]
    fn the_cookie_is_http_only_secure_strict_and_expires() {
        let c = cookie(Some("ab"));
        assert!(c.starts_with("admin_session=ab;") && c.contains("HttpOnly") && c.contains("Secure") && c.contains("SameSite=Strict") && c.contains(&format!("Max-Age={SESSION_SECS}")));
        assert!(cookie(None).contains("Max-Age=0"));
    }

    #[test]
    fn only_a_well_formed_cookie_is_read() {
        let good = "a".repeat(64);
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_str(&format!("login=x; admin_session={good}")).unwrap());
        assert_eq!(session_token(&h), Some(good));
        h.insert(header::COOKIE, HeaderValue::from_static("admin_session=short"));
        assert_eq!(session_token(&h), None);
    }

    #[test]
    fn an_account_session_carries_its_id_and_generation() {
        let id = Uuid::from_u128(42);
        let mark = account_mark(id, -7);
        assert_eq!(account_of(&mark), Some((id, -7)));
        assert_eq!(account_of(&login("test", "test").mark()), None);
        assert_eq!(account_of("acct:nope:1"), None);
        assert_eq!(account_of(&format!("acct:{id}")), None);
        assert_eq!(account_of(&format!("acct:{id}:x")), None);
    }

    #[test]
    fn fails_count_per_name_whatever_the_case() {
        assert_eq!(name_fails_key("Billy "), name_fails_key("billy"));
        assert_ne!(name_fails_key("billy"), name_fails_key("amy"));
        assert!(!name_fails_key("billy").contains("billy"));
    }

    #[test]
    fn new_credentials_close_old_sessions() {
        assert_ne!(login("test", "test").mark(), login("test", "other").mark());
        assert_ne!(login("test", "test").mark(), login("other", "test").mark());
    }
}
