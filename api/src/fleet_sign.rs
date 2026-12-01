use std::collections::HashMap;
use std::sync::Mutex;

use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

pub(crate) const MAX_SKEW_SECS: i64 = 30;
pub(crate) const NONCE_KEEP_SECS: i64 = 60;
const MAX_NONCES: usize = 100_000;

pub(crate) const H_NODE: &str = "x-fleet-node";
pub(crate) const H_TS: &str = "x-fleet-ts";
pub(crate) const H_NONCE: &str = "x-fleet-nonce";
pub(crate) const H_SIG: &str = "x-fleet-sig";

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Refused {
    Missing,
    Stale,
    Replay,
    BadSig,
}

impl Refused {
    pub(crate) fn text(self) -> &'static str {
        match self {
            Refused::Missing => "unsigned",
            Refused::Stale => "stale",
            Refused::Replay => "replayed",
            Refused::BadSig => "bad signature",
        }
    }
}

pub(crate) fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

pub(crate) fn canonical(method: &str, path: &str, ts: &str, nonce: &str, body: &[u8]) -> String {
    format!("{method}\n{path}\n{ts}\n{nonce}\n{}", hex(&Sha256::digest(body)))
}

fn mac(secret: &[u8]) -> Hmac<Sha256> {
    <Hmac<Sha256> as Mac>::new_from_slice(secret).expect("hmac takes any key length")
}

#[cfg(test)]
pub(crate) fn sign(secret: &[u8], method: &str, path: &str, ts: &str, nonce: &str, body: &[u8]) -> String {
    let mut m = mac(secret);
    m.update(canonical(method, path, ts, nonce, body).as_bytes());
    hex(&m.finalize().into_bytes())
}

#[derive(Default)]
pub(crate) struct Nonces(Mutex<HashMap<String, i64>>);

impl Nonces {
    fn first_time(&self, key: String, now: i64) -> bool {
        let mut seen = self.0.lock().unwrap_or_else(|e| e.into_inner());
        seen.retain(|_, at| now - *at <= NONCE_KEEP_SECS);
        if seen.contains_key(&key) || seen.len() >= MAX_NONCES {
            return false;
        }
        seen.insert(key, now);
        true
    }
}

pub(crate) struct Signed<'a> {
    pub(crate) ts: &'a str,
    pub(crate) nonce: &'a str,
    pub(crate) sig: &'a str,
}

pub(crate) fn from_headers(h: &HeaderMap) -> Option<(String, String, String, String)> {
    let get = |k: &str| h.get(k).and_then(|v| v.to_str().ok()).map(str::to_owned);
    Some((get(H_NODE)?, get(H_TS)?, get(H_NONCE)?, get(H_SIG)?))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn verify(secret: &[u8], scope: &str, method: &str, path: &str, s: Signed<'_>, body: &[u8], now: i64, nonces: &Nonces) -> Result<(), Refused> {
    if secret.len() < 16 {
        return Err(Refused::BadSig);
    }
    let nonce_ok = (16..=64).contains(&s.nonce.len()) && s.nonce.bytes().all(|b| b.is_ascii_alphanumeric());
    let ts: i64 = s.ts.parse().map_err(|_| Refused::Missing)?;
    if !nonce_ok {
        return Err(Refused::Missing);
    }
    if (now - ts).abs() > MAX_SKEW_SECS {
        return Err(Refused::Stale);
    }
    let want = unhex(s.sig).ok_or(Refused::BadSig)?;
    let mut m = mac(secret);
    m.update(canonical(method, path, s.ts, s.nonce, body).as_bytes());
    m.verify_slice(&want).map_err(|_| Refused::BadSig)?;
    if !nonces.first_time(format!("{scope}\n{}", s.nonce), now) {
        return Err(Refused::Replay);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &[u8] = b"0123456789abcdef0123456789abcdef";

    fn signed(ts: i64, nonce: &str, body: &[u8]) -> (String, String, String) {
        let ts = ts.to_string();
        let sig = sign(KEY, "POST", "/exec", &ts, nonce, body);
        (ts, nonce.to_owned(), sig)
    }

    #[test]
    fn a_good_request_passes_once() {
        let n = Nonces::default();
        let (ts, nonce, sig) = signed(1000, "aaaaaaaaaaaaaaaa", b"{}");
        let s = || Signed { ts: &ts, nonce: &nonce, sig: &sig };
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", s(), b"{}", 1005, &n), Ok(()));
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", s(), b"{}", 1006, &n), Err(Refused::Replay));
    }

    #[test]
    fn forged_stale_and_tampered_are_refused() {
        let n = Nonces::default();
        let (ts, nonce, sig) = signed(1000, "bbbbbbbbbbbbbbbb", b"{}");
        let s = || Signed { ts: &ts, nonce: &nonce, sig: &sig };
        assert_eq!(verify(b"another-secret-of-32-bytes-long!", "pc1", "POST", "/exec", s(), b"{}", 1000, &n), Err(Refused::BadSig));
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", s(), b"{\"cmd\":1}", 1000, &n), Err(Refused::BadSig));
        assert_eq!(verify(KEY, "pc1", "POST", "/other", s(), b"{}", 1000, &n), Err(Refused::BadSig));
        assert_eq!(verify(KEY, "pc1", "GET", "/exec", s(), b"{}", 1000, &n), Err(Refused::BadSig));
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", s(), b"{}", 1031, &n), Err(Refused::Stale));
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", s(), b"{}", 969, &n), Err(Refused::Stale));
        let bad = Signed { ts: &ts, nonce: "short", sig: &sig };
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", bad, b"{}", 1000, &n), Err(Refused::Missing));
        let garbage = Signed { ts: &ts, nonce: &nonce, sig: "zz" };
        assert_eq!(verify(KEY, "pc1", "POST", "/exec", garbage, b"{}", 1000, &n), Err(Refused::BadSig));
        assert_eq!(verify(b"short", "pc1", "POST", "/exec", s(), b"{}", 1000, &n), Err(Refused::BadSig));
    }

    #[test]
    fn a_nonce_can_come_back_after_it_ages_out() {
        let n = Nonces::default();
        assert!(n.first_time("a".into(), 0));
        assert!(!n.first_time("a".into(), 30));
        assert!(n.first_time("a".into(), 61 + MAX_SKEW_SECS));
    }

    #[test]
    fn matches_the_python_signer() {
        let sig = sign(b"k", "POST", "/node/register", "1700000000", "abcdefabcdefabcd", b"{\"services\":[\"api\"]}");
        assert_eq!(sig, "23856e8dc4ff4a39b96c1d4459a87cfb9592b2d0fcdbb5c72ee56c430c963ec8");
        assert_eq!(canonical("GET", "/x", "1", "n", b""), "GET\n/x\n1\nn\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }
}
