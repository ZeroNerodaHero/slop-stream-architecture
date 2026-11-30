use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

pub(crate) const COOKIE: &str = "stats_session";
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
pub(crate) const DEMO: &str = "test";
pub(crate) const FAILS_ALLOWED: u32 = 10;
pub(crate) const FAIL_WINDOW: Duration = Duration::from_secs(600);
const MAX_SESSIONS: usize = 1000;
const MAX_BODY: usize = 4096;

pub(crate) struct Gate {
    user: String,
    password: String,
    sessions: Mutex<HashMap<[u8; 32], Instant>>,
    fails: Mutex<HashMap<String, (Instant, u32)>>,
}

#[derive(Deserialize)]
struct Login {
    user: String,
    password: String,
}

fn digest(s: &str) -> [u8; 32] {
    Sha256::digest(s.as_bytes()).into()
}

fn same(a: &str, b: &str) -> bool {
    digest(a).iter().zip(digest(b).iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn setting(key: &str) -> String {
    std::env::var(key).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()).unwrap_or_else(|| DEMO.into())
}

impl Gate {
    pub(crate) fn new(user: &str, password: &str) -> Gate {
        Gate { user: user.into(), password: password.into(), sessions: Mutex::default(), fails: Mutex::default() }
    }

    pub(crate) fn from_env() -> Gate {
        Gate::new(&setting("STATS_USER"), &setting("STATS_PASSWORD"))
    }

    pub(crate) fn user(&self) -> &str {
        &self.user
    }

    pub(crate) fn is_demo(&self) -> bool {
        self.password == DEMO
    }

    pub(crate) fn check(&self, user: &str, password: &str) -> bool {
        same(user, &self.user) & same(password, &self.password)
    }

    pub(crate) fn open(&self, now: Instant) -> String {
        let mut raw = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut raw);
        let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let mut s = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        s.retain(|_, until| *until > now);
        while s.len() >= MAX_SESSIONS {
            let Some(oldest) = s.iter().min_by_key(|(_, until)| **until).map(|(k, _)| *k) else { break };
            s.remove(&oldest);
        }
        s.insert(digest(&token), now + SESSION_TTL);
        token
    }

    pub(crate) fn valid(&self, token: &str, now: Instant) -> bool {
        let key = digest(token);
        let mut s = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        match s.get(&key) {
            Some(until) if *until > now => true,
            Some(_) => {
                s.remove(&key);
                false
            }
            None => false,
        }
    }

    pub(crate) fn close(&self, token: &str) {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).remove(&digest(token));
    }

    fn blocked(&self, ip: &str, now: Instant) -> Option<u64> {
        let f = self.fails.lock().unwrap_or_else(|e| e.into_inner());
        let (start, n) = f.get(ip)?;
        let left = FAIL_WINDOW.saturating_sub(now.duration_since(*start));
        (*n >= FAILS_ALLOWED && !left.is_zero()).then(|| left.as_secs().max(1))
    }

    fn failed(&self, ip: &str, now: Instant) {
        let mut f = self.fails.lock().unwrap_or_else(|e| e.into_inner());
        if f.len() > 10_000 {
            f.retain(|_, (start, _)| now.duration_since(*start) < FAIL_WINDOW);
        }
        let e = f.entry(ip.to_owned()).or_insert((now, 0));
        if now.duration_since(e.0) >= FAIL_WINDOW {
            *e = (now, 0);
        }
        e.1 += 1;
    }

    fn cleared(&self, ip: &str) {
        self.fails.lock().unwrap_or_else(|e| e.into_inner()).remove(ip);
    }

    pub(crate) fn signed_in(&self, headers: &HeaderMap) -> bool {
        token(headers).is_some_and(|t| self.valid(&t, Instant::now()))
    }
}

pub(crate) fn token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|kv| kv.trim().strip_prefix(COOKIE).and_then(|rest| rest.strip_prefix('=')).map(str::to_owned))
        .filter(|t| !t.is_empty())
}

fn cookie(value: &str, max_age: u64) -> HeaderValue {
    HeaderValue::from_str(&format!("{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict")).expect("a cookie header")
}

fn refuse(code: StatusCode, why: &str) -> Response {
    (code, Json(json!({ "error": why }))).into_response()
}

fn client_ip(req: &Request) -> String {
    crate::ratelimit::forwarded_ip(req.headers())
        .or_else(|| req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string()))
        .unwrap_or_else(|| "?".into())
}

pub(crate) async fn require(State(gate): State<Arc<Gate>>, req: Request, next: Next) -> Response {
    if gate.signed_in(req.headers()) {
        return next.run(req).await;
    }
    refuse(StatusCode::UNAUTHORIZED, "sign in first")
}

pub(crate) async fn login(State(gate): State<Arc<Gate>>, req: Request) -> Response {
    let ip = client_ip(&req);
    let now = Instant::now();
    if let Some(left) = gate.blocked(&ip, now) {
        let mut res = refuse(StatusCode::TOO_MANY_REQUESTS, &format!("too many wrong passwords. try again in {left}s"));
        res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(left));
        return res;
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "too big");
    };
    let Ok(form) = serde_json::from_slice::<Login>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "want json { user, password }");
    };
    if !gate.check(&form.user, &form.password) {
        gate.failed(&ip, now);
        log::warn!("stats sign-in refused from {ip}, user {:?}", form.user.chars().take(64).collect::<String>());
        return refuse(StatusCode::UNAUTHORIZED, "wrong user or password");
    }
    gate.cleared(&ip);
    log::info!("stats sign-in from {ip}");
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(header::SET_COOKIE, cookie(&gate.open(now), SESSION_TTL.as_secs()));
    res
}

pub(crate) async fn logout(State(gate): State<Arc<Gate>>, headers: HeaderMap) -> Response {
    if let Some(t) = token(&headers) {
        gate.close(&t);
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(header::SET_COOKIE, cookie("", 0));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_password_is_checked_whole() {
        let g = Gate::new("billy", "hunter2");
        assert!(g.check("billy", "hunter2"));
        assert!(!g.check("billy", "hunter"));
        assert!(!g.check("bill", "hunter2"));
        assert!(!g.check("", ""));
        assert!(!g.is_demo());
        assert!(Gate::new(DEMO, DEMO).is_demo());
    }

    #[test]
    fn a_session_lasts_a_week_and_ends_on_sign_out() {
        let g = Gate::new("u", "p");
        let t0 = Instant::now();
        let a = g.open(t0);
        let b = g.open(t0);
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(g.valid(&a, t0 + SESSION_TTL - Duration::from_secs(1)));
        assert!(!g.valid(&a, t0 + SESSION_TTL));
        assert!(!g.valid(&a, t0), "an expired session is gone, not just asleep");
        g.close(&b);
        assert!(!g.valid(&b, t0));
        assert!(!g.valid("", t0));
    }

    #[test]
    fn wrong_passwords_lock_one_address_for_a_while() {
        let g = Gate::new("u", "p");
        let t0 = Instant::now();
        for _ in 0..FAILS_ALLOWED {
            assert!(g.blocked("1.2.3.4", t0).is_none());
            g.failed("1.2.3.4", t0);
        }
        assert_eq!(g.blocked("1.2.3.4", t0), Some(FAIL_WINDOW.as_secs()));
        assert!(g.blocked("5.6.7.8", t0).is_none());
        assert!(g.blocked("1.2.3.4", t0 + FAIL_WINDOW).is_none());
        g.cleared("1.2.3.4");
        assert!(g.blocked("1.2.3.4", t0).is_none());
    }

    #[test]
    fn the_cookie_is_read_among_others() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("a=1; stats_session=abc; b=2"));
        assert_eq!(token(&h).as_deref(), Some("abc"));
        h.insert(header::COOKIE, HeaderValue::from_static("stats_sessionx=abc; stats_session="));
        assert_eq!(token(&h), None);
        let c = cookie("abc", SESSION_TTL.as_secs());
        let c = c.to_str().unwrap();
        for part in ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"] {
            assert!(c.contains(part), "{c} has no {part}");
        }
    }
}
