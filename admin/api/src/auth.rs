use axum::http::{header, HeaderMap, StatusCode};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::{App, Refusal};

pub(crate) const SESSION_SECS: u64 = 12 * 3600;
const COOKIE: &str = "admin_session";
const FAIL_WINDOW_SECS: i64 = 600;
const MAX_FAILS: i64 = 10;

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

pub(crate) async fn signed_in_as(app: &App, headers: &HeaderMap) -> Result<Option<String>, redis::RedisError> {
    if !app.login.is_set() {
        return Ok(None);
    }
    let Some(token) = session_token(headers) else { return Ok(None) };
    let mark: Option<String> = redis::cmd("GET").arg(session_key(&token)).query_async(&mut app.redis.clone()).await?;
    Ok(mark.filter(|m| same(m.as_bytes(), app.login.mark().as_bytes())).map(|_| app.login.user.clone()))
}

pub(crate) async fn open_session(app: &App) -> Result<String, redis::RedisError> {
    let token = new_token();
    let _: () = redis::cmd("SET").arg(session_key(&token)).arg(app.login.mark()).arg("EX").arg(SESSION_SECS).query_async(&mut app.redis.clone()).await?;
    Ok(token)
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

pub(crate) async fn too_many_fails(app: &App, headers: &HeaderMap) -> Result<(), Refusal> {
    let n: Option<i64> = redis::cmd("GET").arg(fails_key(headers)).query_async(&mut app.redis.clone()).await?;
    if n.unwrap_or(0) >= MAX_FAILS {
        return Err(Refusal(StatusCode::TOO_MANY_REQUESTS, "too many tries, wait a bit", "login"));
    }
    Ok(())
}

pub(crate) async fn count_fail(app: &App, headers: &HeaderMap) -> Result<(), redis::RedisError> {
    let key = fails_key(headers);
    let n: i64 = redis::cmd("INCR").arg(&key).query_async(&mut app.redis.clone()).await?;
    if n == 1 {
        let _: () = redis::cmd("EXPIRE").arg(&key).arg(FAIL_WINDOW_SECS).query_async(&mut app.redis.clone()).await?;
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
    fn new_credentials_close_old_sessions() {
        assert_ne!(login("test", "test").mark(), login("test", "other").mark());
        assert_ne!(login("test", "test").mark(), login("other", "test").mark());
    }
}
