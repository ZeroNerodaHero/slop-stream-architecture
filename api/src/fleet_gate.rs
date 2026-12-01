use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::http::{header, HeaderMap, Method};
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use sha1::Sha1;
use sha2::{Digest, Sha256};

pub(crate) const COOKIE: &str = "fleet_session";
pub(crate) const CSRF_HEADER: &str = "x-fleet-csrf";
pub(crate) const IDLE_SECS: i64 = 30 * 60;
pub(crate) const MAX_SECS: i64 = 12 * 3600;
pub(crate) const TICKET_SECS: i64 = 60;
pub(crate) const TRIES: usize = 5;
pub(crate) const TRY_WINDOW_SECS: i64 = 15 * 60;
pub(crate) const TOTP_STEP: i64 = 30;
const B32: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub(crate) fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    OsRng.fill_bytes(&mut b);
    crate::fleet_sign::hex(&b)
}

fn digest(s: &str) -> String {
    crate::fleet_sign::hex(&Sha256::digest(s.as_bytes()))
}

pub(crate) fn base32(bytes: &[u8]) -> String {
    let mut out = String::new();
    for chunk in bytes.chunks(5) {
        let mut buf = [0u8; 5];
        buf[..chunk.len()].copy_from_slice(chunk);
        let n = u64::from_be_bytes([0, 0, 0, buf[0], buf[1], buf[2], buf[3], buf[4]]);
        let chars = (chunk.len() * 8).div_ceil(5);
        for i in 0..chars {
            out.push(B32[((n >> (35 - i * 5)) & 31) as usize] as char);
        }
    }
    out
}

pub(crate) fn unbase32(s: &str) -> Option<Vec<u8>> {
    let mut bits: u64 = 0;
    let mut have = 0;
    let mut out = Vec::new();
    for c in s.trim().trim_end_matches('=').bytes() {
        let v = B32.iter().position(|b| *b == c.to_ascii_uppercase())? as u64;
        bits = (bits << 5) | v;
        have += 5;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    Some(out)
}

pub(crate) fn totp_at(secret: &[u8], step: i64) -> u32 {
    let mut m = <Hmac<Sha1> as Mac>::new_from_slice(secret).expect("hmac takes any key length");
    m.update(&(step as u64).to_be_bytes());
    let h = m.finalize().into_bytes();
    let off = (h[19] & 0x0f) as usize;
    let bin = u32::from_be_bytes([h[off] & 0x7f, h[off + 1], h[off + 2], h[off + 3]]);
    bin % 1_000_000
}

pub(crate) fn totp_step(secret: &[u8], code: &str, now: i64, last_used: Option<i64>) -> Option<i64> {
    let code = code.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let want: u32 = code.parse().ok()?;
    let here = now.div_euclid(TOTP_STEP);
    (here - 1..=here + 1).find(|s| last_used.is_none_or(|l| *s > l) && totp_at(secret, *s) == want)
}

pub(crate) fn otpauth(name: &str, secret: &[u8]) -> String {
    format!("otpauth://totp/slop%20fleet:{name}?secret={}&issuer=slop%20fleet&algorithm=SHA1&digits=6&period=30", base32(secret))
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Session {
    pub(crate) name: String,
    pub(crate) created: i64,
    pub(crate) last: i64,
    pub(crate) csrf: String,
    pub(crate) key: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Ticket {
    pub(crate) session: String,
    pub(crate) machine: String,
    pub(crate) container: String,
    pub(crate) at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Denied {
    WrongHost,
    WrongOrigin,
    NoSession,
    NoCsrf,
}

impl Denied {
    pub(crate) fn text(&self) -> &'static str {
        match self {
            Denied::WrongHost => "fleet only answers on its wireguard address",
            Denied::WrongOrigin => "wrong origin",
            Denied::NoSession => "log in first",
            Denied::NoCsrf => "missing or wrong csrf token",
        }
    }
}

pub(crate) struct Gate {
    pub(crate) hosts: Vec<String>,
    pub(crate) origins: Vec<String>,
    pub(crate) secure_cookie: bool,
    pub(crate) totp_dir: PathBuf,
    sessions: Mutex<HashMap<String, Session>>,
    tickets: Mutex<HashMap<String, Ticket>>,
    fails: Mutex<HashMap<String, Vec<i64>>>,
    used_steps: Mutex<HashMap<String, i64>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Gate {
    pub(crate) fn new(hosts: Vec<String>, origins: Vec<String>, secure_cookie: bool, totp_dir: PathBuf) -> Self {
        Gate {
            hosts,
            origins,
            secure_cookie,
            totp_dir,
            sessions: Mutex::default(),
            tickets: Mutex::default(),
            fails: Mutex::default(),
            used_steps: Mutex::default(),
        }
    }

    pub(crate) fn host_ok(&self, headers: &HeaderMap) -> bool {
        let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
        self.hosts.iter().any(|h| h == host)
    }

    pub(crate) fn origin_ok(&self, headers: &HeaderMap) -> bool {
        let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("");
        self.origins.iter().any(|o| o == origin)
    }

    pub(crate) fn cookie(&self, token: &str) -> String {
        format!("{COOKIE}={token}; Path=/; Max-Age={MAX_SECS}; HttpOnly; SameSite=Strict{}", if self.secure_cookie { "; Secure" } else { "" })
    }

    pub(crate) fn clear_cookie(&self) -> String {
        format!("{COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict{}", if self.secure_cookie { "; Secure" } else { "" })
    }

    pub(crate) fn locked_out(&self, keys: &[String], now: i64) -> bool {
        let mut f = lock(&self.fails);
        f.retain(|_, v| {
            v.retain(|t| now - t < TRY_WINDOW_SECS);
            !v.is_empty()
        });
        keys.iter().any(|k| f.get(k).is_some_and(|v| v.len() >= TRIES))
    }

    pub(crate) fn failed(&self, keys: &[String], now: i64) {
        let mut f = lock(&self.fails);
        for k in keys {
            f.entry(k.clone()).or_default().push(now);
        }
    }

    pub(crate) fn totp_secret(&self, name: &str) -> Option<Vec<u8>> {
        if !crate::valid_name(name) {
            return None;
        }
        std::fs::read_to_string(self.totp_dir.join(name)).ok().and_then(|s| unbase32(&s)).filter(|s| s.len() >= 10)
    }

    pub(crate) fn totp_ok(&self, name: &str, code: &str, now: i64) -> bool {
        let Some(secret) = self.totp_secret(name) else { return false };
        let mut used = lock(&self.used_steps);
        match totp_step(&secret, code, now, used.get(name).copied()) {
            Some(step) => {
                used.insert(name.to_owned(), step);
                true
            }
            None => false,
        }
    }

    pub(crate) fn open(&self, name: &str, now: i64) -> (String, Session) {
        let token = random_hex(32);
        let s = Session { name: name.to_owned(), created: now, last: now, csrf: random_hex(32), key: digest(&token) };
        lock(&self.sessions).insert(s.key.clone(), s.clone());
        (token, s)
    }

    pub(crate) fn close(&self, key: &str) {
        lock(&self.sessions).remove(key);
        lock(&self.tickets).retain(|_, t| t.session != key);
    }

    fn token(headers: &HeaderMap) -> Option<String> {
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|l| l.split(';'))
            .filter_map(|kv| kv.trim().strip_prefix(&format!("{COOKIE}=")).map(str::to_owned))
            .find(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit()))
    }

    pub(crate) fn session(&self, headers: &HeaderMap, now: i64) -> Option<Session> {
        let key = digest(&Self::token(headers)?);
        let mut all = lock(&self.sessions);
        all.retain(|_, s| now - s.last < IDLE_SECS && now - s.created < MAX_SECS);
        let s = all.get_mut(&key)?;
        s.last = now;
        Some(s.clone())
    }

    pub(crate) fn touch(&self, key: &str, now: i64) -> bool {
        let mut all = lock(&self.sessions);
        match all.get_mut(key) {
            Some(s) if now - s.last < IDLE_SECS && now - s.created < MAX_SECS => {
                s.last = now;
                true
            }
            _ => false,
        }
    }

    pub(crate) fn check(&self, method: &Method, headers: &HeaderMap, now: i64) -> Result<Session, Denied> {
        if !self.host_ok(headers) {
            return Err(Denied::WrongHost);
        }
        let reading = method == Method::GET || method == Method::HEAD;
        if !reading && !self.origin_ok(headers) {
            return Err(Denied::WrongOrigin);
        }
        let s = self.session(headers, now).ok_or(Denied::NoSession)?;
        if !reading {
            let got = headers.get(CSRF_HEADER).and_then(|v| v.to_str().ok()).unwrap_or("");
            if digest(got) != digest(&s.csrf) {
                return Err(Denied::NoCsrf);
            }
        }
        Ok(s)
    }

    pub(crate) fn ticket(&self, s: &Session, machine: &str, container: &str, now: i64) -> String {
        let t = random_hex(24);
        let mut all = lock(&self.tickets);
        all.retain(|_, v| now - v.at < TICKET_SECS);
        all.insert(t.clone(), Ticket { session: s.key.clone(), machine: machine.to_owned(), container: container.to_owned(), at: now });
        t
    }

    pub(crate) fn take_ticket(&self, ticket: &str, s: &Session, now: i64) -> Option<Ticket> {
        let t = lock(&self.tickets).remove(ticket)?;
        (t.session == s.key && now - t.at < TICKET_SECS).then_some(t)
    }
}

pub(crate) fn write_totp(dir: &Path, name: &str) -> anyhow::Result<String> {
    anyhow::ensure!(crate::valid_name(name), "bad name");
    std::fs::create_dir_all(dir)?;
    let mut secret = [0u8; 20];
    OsRng.fill_bytes(&mut secret);
    let path = dir.join(name);
    let tmp = dir.join(format!(".{name}.tmp"));
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        f.write_all(base32(&secret).as_bytes())?;
    }
    std::fs::rename(&tmp, &path)?;
    Ok(otpauth(name, &secret))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn gate() -> Gate {
        Gate::new(vec!["10.66.0.1:4400".into()], vec!["http://10.66.0.1:4400".into()], false, std::env::temp_dir().join(format!("fleet-totp-{}", random_hex(4))))
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(*k, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn rfc6238_sha1_vectors() {
        let key = b"12345678901234567890";
        assert_eq!(totp_at(key, 59 / 30), 287082);
        assert_eq!(totp_at(key, 1111111109 / 30), 81804);
        assert_eq!(totp_at(key, 1234567890 / 30), 5924);
        assert_eq!(totp_at(key, 2000000000 / 30), 279037);
    }

    #[test]
    fn base32_round_trips() {
        assert_eq!(base32(b"12345678901234567890"), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        assert_eq!(base32(b"f"), "MY");
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
        assert_eq!(unbase32("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").unwrap(), b"12345678901234567890");
        assert_eq!(unbase32("mzxw6ytboi").unwrap(), b"foobar");
        assert!(unbase32("not base32!").is_none());
    }

    #[test]
    fn a_code_works_once_and_only_near_its_time() {
        let key = b"12345678901234567890";
        let now = 1111111109;
        let code = format!("{:06}", totp_at(key, now / 30));
        let step = totp_step(key, &code, now, None).unwrap();
        assert_eq!(totp_step(key, &code, now, Some(step)), None);
        assert!(totp_step(key, &code, now + 30, None).is_some());
        assert_eq!(totp_step(key, &code, now + 90, None), None);
        assert_eq!(totp_step(key, "12345", now, None), None);
        assert_eq!(totp_step(key, "abcdef", now, None), None);
    }

    #[test]
    fn totp_file_is_private_and_checks() {
        let g = gate();
        let url = write_totp(&g.totp_dir, "billy").unwrap();
        assert!(url.starts_with("otpauth://totp/slop%20fleet:billy?secret="));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(g.totp_dir.join("billy")).unwrap().permissions().mode() & 0o777, 0o600);
        let secret = g.totp_secret("billy").unwrap();
        let now = 1_800_000_000;
        let code = format!("{:06}", totp_at(&secret, now / 30));
        assert!(g.totp_ok("billy", &code, now));
        assert!(!g.totp_ok("billy", &code, now), "replayed code");
        assert!(!g.totp_ok("nobody", &code, now));
        assert!(!g.totp_ok("../etc", &code, now));
        let _ = std::fs::remove_dir_all(&g.totp_dir);
    }

    #[test]
    fn five_failures_lock_a_name_or_an_address_for_fifteen_minutes() {
        let g = gate();
        let keys = vec!["name:billy".to_owned(), "ip:10.66.0.5".to_owned()];
        for i in 0..4 {
            g.failed(&keys, 1000 + i);
            assert!(!g.locked_out(&keys, 1000 + i));
        }
        g.failed(&keys, 1004);
        assert!(g.locked_out(&keys, 1005));
        assert!(g.locked_out(&["ip:10.66.0.5".to_owned(), "name:other".to_owned()], 1005));
        assert!(!g.locked_out(&["name:other".to_owned()], 1005));
        assert!(!g.locked_out(&keys, 1004 + TRY_WINDOW_SECS));
    }

    #[test]
    fn sessions_end_after_thirty_idle_minutes_or_twelve_hours() {
        let g = gate();
        let (token, s) = g.open("billy", 0);
        let h = headers(&[("host", "10.66.0.1:4400"), ("cookie", &format!("other=1; {COOKIE}={token}"))]);
        assert_eq!(g.session(&h, 10).unwrap().name, "billy");
        assert!(g.session(&h, 10 + IDLE_SECS - 1).is_some());
        let mut t = 10 + IDLE_SECS - 1;
        while t < MAX_SECS - 60 {
            t += IDLE_SECS - 60;
            assert!(g.session(&h, t.min(MAX_SECS - 1)).is_some());
        }
        assert!(g.session(&h, MAX_SECS).is_none());
        let (token2, _) = g.open("billy", 0);
        let h2 = headers(&[("cookie", &format!("{COOKIE}={token2}"))]);
        assert!(g.session(&h2, IDLE_SECS).is_none());
        g.close(&s.key);
        assert!(g.session(&h, 20).is_none());
    }

    #[test]
    fn writes_need_the_origin_and_the_csrf_token() {
        let g = gate();
        let (token, s) = g.open("billy", 0);
        let cookie = format!("{COOKIE}={token}");
        let ok = headers(&[("host", "10.66.0.1:4400"), ("origin", "http://10.66.0.1:4400"), ("cookie", &cookie), (CSRF_HEADER, &s.csrf)]);
        assert!(g.check(&Method::POST, &ok, 1).is_ok());
        assert!(g.check(&Method::GET, &headers(&[("host", "10.66.0.1:4400"), ("cookie", &cookie)]), 1).is_ok());
        let no_csrf = headers(&[("host", "10.66.0.1:4400"), ("origin", "http://10.66.0.1:4400"), ("cookie", &cookie)]);
        assert_eq!(g.check(&Method::POST, &no_csrf, 1), Err(Denied::NoCsrf));
        let bad_origin = headers(&[("host", "10.66.0.1:4400"), ("origin", "https://evil.example"), ("cookie", &cookie), (CSRF_HEADER, &s.csrf)]);
        assert_eq!(g.check(&Method::POST, &bad_origin, 1), Err(Denied::WrongOrigin));
        let rebound = headers(&[("host", "evil.example"), ("origin", "http://evil.example"), ("cookie", &cookie), (CSRF_HEADER, &s.csrf)]);
        assert_eq!(g.check(&Method::POST, &rebound, 1), Err(Denied::WrongHost));
        assert_eq!(g.check(&Method::GET, &headers(&[("host", "10.66.0.1:4400")]), 1), Err(Denied::NoSession));
        assert!(!g.cookie(&token).contains("Secure"));
        assert!(g.cookie(&token).contains("HttpOnly; SameSite=Strict"));
    }

    #[test]
    fn exec_tickets_are_single_use_short_lived_and_bound_to_the_session() {
        let g = gate();
        let (_, a) = g.open("billy", 0);
        let (_, b) = g.open("billy", 0);
        let t = g.ticket(&a, "pc1", "api", 0);
        assert!(g.take_ticket(&t, &b, 1).is_none(), "another session");
        let t = g.ticket(&a, "pc1", "api", 0);
        let got = g.take_ticket(&t, &a, 1).unwrap();
        assert_eq!((got.machine.as_str(), got.container.as_str()), ("pc1", "api"));
        assert!(g.take_ticket(&t, &a, 2).is_none(), "used twice");
        let late = g.ticket(&a, "pc1", "api", 0);
        assert!(g.take_ticket(&late, &a, TICKET_SECS).is_none());
    }
}
