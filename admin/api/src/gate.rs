use axum::http::{header, HeaderMap, StatusCode};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{App, Refusal};

pub(crate) const SESSION_SECS: u64 = 12 * 3600;
const TRY_WINDOW_SECS: i64 = 600;
const MAX_TRIES: i64 = 20;

#[derive(Clone, Copy)]
pub(crate) enum Cookie {
    Gate,
    Login,
}

impl Cookie {
    fn name(self) -> &'static str {
        match self {
            Cookie::Gate => "admin_gate",
            Cookie::Login => "admin_login",
        }
    }
}

pub(crate) fn cookie(which: Cookie, token: Option<&str>) -> String {
    match token {
        Some(t) => format!("{}={t}; Path=/; Max-Age={SESSION_SECS}; HttpOnly; Secure; SameSite=Strict", which.name()),
        None => format!("{}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict", which.name()),
    }
}

pub(crate) fn is_token(t: &str) -> bool {
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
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

pub(crate) fn password_matches(expected: &str, given: &str) -> bool {
    !expected.is_empty() && same(&Sha256::digest(expected.as_bytes()), &Sha256::digest(given.as_bytes()))
}

fn cookie_value(headers: &HeaderMap, which: Cookie) -> Option<String> {
    let prefix = format!("{}=", which.name());
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|kv| kv.trim().strip_prefix(prefix.as_str()))
        .find(|t| is_token(t))
        .map(str::to_owned)
}

fn gate_key(token: &str) -> String {
    format!("adminsite:gate:{}", hash(token))
}

fn login_key(token: &str) -> String {
    format!("adminsite:login:{}", hash(token))
}

pub(crate) fn code_key(code: &str) -> String {
    format!("adminsite:code:{}", hash(code))
}

fn password_mark(password: &str) -> String {
    hash(&format!("admin-gate:{password}"))
}

pub(crate) async fn gate_open(app: &App, headers: &HeaderMap) -> Result<bool, redis::RedisError> {
    let Some(token) = cookie_value(headers, Cookie::Gate) else { return Ok(false) };
    let mark: Option<String> = redis::cmd("GET").arg(gate_key(&token)).query_async(&mut app.redis.clone()).await?;
    Ok(!app.gate_password.is_empty() && mark.is_some_and(|m| same(m.as_bytes(), password_mark(&app.gate_password).as_bytes())))
}

pub(crate) async fn open_gate(app: &App) -> Result<String, redis::RedisError> {
    let token = new_token();
    let _: () = redis::cmd("SET")
        .arg(gate_key(&token))
        .arg(password_mark(&app.gate_password))
        .arg("EX")
        .arg(SESSION_SECS)
        .query_async(&mut app.redis.clone())
        .await?;
    Ok(token)
}

pub(crate) async fn login_of(app: &App, headers: &HeaderMap) -> Result<Option<Uuid>, redis::RedisError> {
    let Some(token) = cookie_value(headers, Cookie::Login) else { return Ok(None) };
    let id: Option<String> = redis::cmd("GET").arg(login_key(&token)).query_async(&mut app.redis.clone()).await?;
    Ok(id.and_then(|i| Uuid::parse_str(&i).ok()))
}

pub(crate) async fn open_login(app: &App, id: Uuid) -> Result<String, redis::RedisError> {
    let token = new_token();
    let _: () = redis::cmd("SET").arg(login_key(&token)).arg(id.to_string()).arg("EX").arg(SESSION_SECS).query_async(&mut app.redis.clone()).await?;
    Ok(token)
}

pub(crate) async fn take_code(app: &App, code: &str) -> Result<Option<Uuid>, redis::RedisError> {
    let id: Option<String> = redis::cmd("GETDEL").arg(code_key(code)).query_async(&mut app.redis.clone()).await?;
    Ok(id.and_then(|i| Uuid::parse_str(&i).ok()))
}

pub(crate) async fn close(app: &App, headers: &HeaderMap) -> Result<(), redis::RedisError> {
    let mut keys = Vec::new();
    if let Some(t) = cookie_value(headers, Cookie::Gate) {
        keys.push(gate_key(&t));
    }
    if let Some(t) = cookie_value(headers, Cookie::Login) {
        keys.push(login_key(&t));
    }
    if !keys.is_empty() {
        let _: () = redis::cmd("DEL").arg(keys).query_async(&mut app.redis.clone()).await?;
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

pub(crate) async fn limit_tries(app: &App, headers: &HeaderMap) -> Result<(), Refusal> {
    let key = format!("adminsite:tries:{}", client_ip(headers));
    let n: i64 = redis::cmd("INCR").arg(&key).query_async(&mut app.redis.clone()).await?;
    if n == 1 {
        let _: () = redis::cmd("EXPIRE").arg(&key).arg(TRY_WINDOW_SECS).query_async(&mut app.redis.clone()).await?;
    }
    if n > MAX_TRIES {
        return Err(Refusal(StatusCode::TOO_MANY_REQUESTS, "too many tries, wait a bit", "gate"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn the_password_must_match_exactly() {
        assert!(password_matches("test", "test"));
        assert!(!password_matches("test", "Test"));
        assert!(!password_matches("test", "test "));
        assert!(!password_matches("", ""));
    }

    #[test]
    fn cookies_are_http_only_secure_and_strict() {
        let c = cookie(Cookie::Gate, Some("ab"));
        assert!(c.starts_with("admin_gate=ab;") && c.contains("HttpOnly") && c.contains("Secure") && c.contains("SameSite=Strict"));
        assert!(cookie(Cookie::Login, None).contains("Max-Age=0"));
    }

    #[test]
    fn only_a_well_formed_cookie_is_read() {
        let good = "a".repeat(64);
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_str(&format!("login=x; admin_login={good}; admin_gate=short")).unwrap());
        assert_eq!(cookie_value(&h, Cookie::Login), Some(good));
        assert_eq!(cookie_value(&h, Cookie::Gate), None);
    }

    #[test]
    fn the_code_key_matches_the_main_api() {
        assert_eq!(code_key("ab"), format!("adminsite:code:{}", hex(&Sha256::digest(b"ab"))));
    }

    #[test]
    fn a_new_password_closes_old_gates() {
        assert_ne!(password_mark("test"), password_mark("other"));
    }
}
