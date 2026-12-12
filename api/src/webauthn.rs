use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub(crate) const CHALLENGE_BYTES: usize = 32;
pub(crate) const ES256: i64 = -7;
pub(crate) const EDDSA: i64 = -8;
pub(crate) const RS256: i64 = -257;

const UP: u8 = 0x01;
const UV: u8 = 0x04;
const AT: u8 = 0x40;
const ED: u8 = 0x80;
const MAX_DEPTH: usize = 8;
const MIN_RSA_BITS: usize = 2048;
const MAX_RSA_BITS: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    ClientData,
    Type,
    Origin,
    Challenge,
    AuthData,
    RpId,
    Presence,
    Verification,
    Credential,
    Key,
    Signature,
    Counter,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Cbor {
    Int(i128),
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<Cbor>),
    Map(Vec<(Cbor, Cbor)>),
    Bool(bool),
    Null,
}

impl Cbor {
    fn get(&self, key: &Cbor) -> Option<&Cbor> {
        match self {
            Cbor::Map(pairs) => pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    fn int_key(&self, key: i128) -> Option<&Cbor> {
        self.get(&Cbor::Int(key))
    }

    fn text_key(&self, key: &str) -> Option<&Cbor> {
        self.get(&Cbor::Text(key.to_string()))
    }

    fn as_int(&self) -> Option<i128> {
        match self {
            Cbor::Int(n) => Some(*n),
            _ => None,
        }
    }

    fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Cbor::Bytes(b) => Some(b),
            _ => None,
        }
    }
}

struct Reader<'a> {
    raw: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(n)?;
        let out = self.raw.get(self.at..end)?;
        self.at = end;
        Some(out)
    }

    fn argument(&mut self, info: u8) -> Option<u64> {
        match info {
            0..=23 => Some(info as u64),
            24 => self.take(1).map(|b| b[0] as u64),
            25 => self.take(2).map(|b| u16::from_be_bytes([b[0], b[1]]) as u64),
            26 => self.take(4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as u64),
            27 => self.take(8).map(|b| u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])),
            _ => None,
        }
    }

    fn count(&mut self, info: u8) -> Option<usize> {
        let n = usize::try_from(self.argument(info)?).ok()?;
        (n <= self.raw.len() - self.at).then_some(n)
    }

    fn item(&mut self, depth: usize) -> Option<Cbor> {
        if depth > MAX_DEPTH {
            return None;
        }
        let head = *self.take(1)?.first()?;
        let (major, info) = (head >> 5, head & 0x1f);
        match major {
            0 => Some(Cbor::Int(self.argument(info)? as i128)),
            1 => Some(Cbor::Int(-1 - self.argument(info)? as i128)),
            2 => {
                let n = self.count(info)?;
                Some(Cbor::Bytes(self.take(n)?.to_vec()))
            }
            3 => {
                let n = self.count(info)?;
                Some(Cbor::Text(String::from_utf8(self.take(n)?.to_vec()).ok()?))
            }
            4 => {
                let n = self.count(info)?;
                let mut items = Vec::with_capacity(n);
                for _ in 0..n {
                    items.push(self.item(depth + 1)?);
                }
                Some(Cbor::Array(items))
            }
            5 => {
                let n = self.count(info)?;
                let mut pairs: Vec<(Cbor, Cbor)> = Vec::with_capacity(n);
                for _ in 0..n {
                    let k = self.item(depth + 1)?;
                    let v = self.item(depth + 1)?;
                    if pairs.iter().any(|(seen, _)| *seen == k) {
                        return None;
                    }
                    pairs.push((k, v));
                }
                Some(Cbor::Map(pairs))
            }
            7 => match info {
                20 => Some(Cbor::Bool(false)),
                21 => Some(Cbor::Bool(true)),
                22 => Some(Cbor::Null),
                _ => None,
            },
            _ => None,
        }
    }
}

pub(crate) fn cbor_prefix(raw: &[u8]) -> Option<(Cbor, usize)> {
    let mut r = Reader { raw, at: 0 };
    let item = r.item(0)?;
    Some((item, r.at))
}

pub(crate) fn cbor(raw: &[u8]) -> Option<Cbor> {
    let (item, used) = cbor_prefix(raw)?;
    (used == raw.len()).then_some(item)
}

#[derive(Clone, Debug)]
pub(crate) enum PublicKey {
    Es256(p256::ecdsa::VerifyingKey),
    EdDsa(ed25519_dalek::VerifyingKey),
    Rs256(rsa::RsaPublicKey),
}

impl PublicKey {
    pub(crate) fn alg(&self) -> i64 {
        match self {
            PublicKey::Es256(_) => ES256,
            PublicKey::EdDsa(_) => EDDSA,
            PublicKey::Rs256(_) => RS256,
        }
    }

    pub(crate) fn verify(&self, msg: &[u8], sig: &[u8]) -> bool {
        match self {
            PublicKey::Es256(key) => {
                use p256::ecdsa::signature::Verifier;
                p256::ecdsa::Signature::from_der(sig).is_ok_and(|sig| key.verify(msg, &sig).is_ok())
            }
            PublicKey::EdDsa(key) => <[u8; 64]>::try_from(sig).is_ok_and(|sig| key.verify_strict(msg, &ed25519_dalek::Signature::from_bytes(&sig)).is_ok()),
            PublicKey::Rs256(key) => {
                use rsa::signature::Verifier;
                let key = rsa::pkcs1v15::VerifyingKey::<Sha256>::new(key.clone());
                rsa::pkcs1v15::Signature::try_from(sig).is_ok_and(|sig| key.verify(msg, &sig).is_ok())
            }
        }
    }
}

fn fixed_bytes<const N: usize>(v: Option<&Cbor>) -> Option<[u8; N]> {
    v?.as_bytes()?.try_into().ok()
}

pub(crate) fn cose_key(raw: &[u8]) -> Result<PublicKey, Refusal> {
    let key = cbor(raw).ok_or(Refusal::Key)?;
    let kty = key.int_key(1).and_then(Cbor::as_int).ok_or(Refusal::Key)?;
    let alg = key.int_key(3).and_then(Cbor::as_int).and_then(|a| i64::try_from(a).ok()).ok_or(Refusal::Key)?;
    match (kty, alg) {
        (2, ES256) => {
            if key.int_key(-1).and_then(Cbor::as_int) != Some(1) {
                return Err(Refusal::Key);
            }
            let x: [u8; 32] = fixed_bytes(key.int_key(-2)).ok_or(Refusal::Key)?;
            let y: [u8; 32] = fixed_bytes(key.int_key(-3)).ok_or(Refusal::Key)?;
            let mut sec1 = [0u8; 65];
            sec1[0] = 4;
            sec1[1..33].copy_from_slice(&x);
            sec1[33..].copy_from_slice(&y);
            p256::ecdsa::VerifyingKey::from_sec1_bytes(&sec1).map(PublicKey::Es256).map_err(|_| Refusal::Key)
        }
        (1, EDDSA) => {
            if key.int_key(-1).and_then(Cbor::as_int) != Some(6) {
                return Err(Refusal::Key);
            }
            let x: [u8; 32] = fixed_bytes(key.int_key(-2)).ok_or(Refusal::Key)?;
            let vk = ed25519_dalek::VerifyingKey::from_bytes(&x).map_err(|_| Refusal::Key)?;
            if vk.is_weak() {
                return Err(Refusal::Key);
            }
            Ok(PublicKey::EdDsa(vk))
        }
        (3, RS256) => {
            use rsa::traits::PublicKeyParts;
            let n = key.int_key(-1).and_then(Cbor::as_bytes).ok_or(Refusal::Key)?;
            let e = key.int_key(-2).and_then(Cbor::as_bytes).ok_or(Refusal::Key)?;
            let pk = rsa::RsaPublicKey::new(rsa::BigUint::from_bytes_be(n), rsa::BigUint::from_bytes_be(e)).map_err(|_| Refusal::Key)?;
            if !(MIN_RSA_BITS..=MAX_RSA_BITS).contains(&pk.n().bits()) {
                return Err(Refusal::Key);
            }
            Ok(PublicKey::Rs256(pk))
        }
        _ => Err(Refusal::Key),
    }
}

#[derive(Deserialize)]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
    #[serde(default, rename = "crossOrigin")]
    cross_origin: Option<bool>,
}

pub(crate) fn origin_ok(rp_id: &str, origin: &str) -> bool {
    if rp_id == "localhost" {
        return ["http://localhost", "http://127.0.0.1"].iter().any(|base| {
            origin.strip_prefix(base).is_some_and(|rest| {
                rest.is_empty() || rest.strip_prefix(':').is_some_and(|port| (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit()))
            })
        });
    }
    origin == format!("https://{rp_id}")
}

pub(crate) fn check_client(raw: &[u8], want: &str, rp_id: &str) -> Result<[u8; CHALLENGE_BYTES], Refusal> {
    let data: ClientData = serde_json::from_slice(raw).map_err(|_| Refusal::ClientData)?;
    if data.kind != want {
        return Err(Refusal::Type);
    }
    if data.cross_origin == Some(true) || !origin_ok(rp_id, &data.origin) {
        return Err(Refusal::Origin);
    }
    B64U.decode(data.challenge.trim_end_matches('=')).ok().and_then(|c| c.try_into().ok()).ok_or(Refusal::Challenge)
}

pub(crate) struct Attested {
    pub(crate) cred_id: Vec<u8>,
    pub(crate) key: Vec<u8>,
}

pub(crate) struct AuthData {
    pub(crate) rp_id_hash: [u8; 32],
    pub(crate) flags: u8,
    pub(crate) count: u32,
    pub(crate) attested: Option<Attested>,
}

pub(crate) fn auth_data(raw: &[u8]) -> Result<AuthData, Refusal> {
    let bad = Refusal::AuthData;
    if raw.len() < 37 {
        return Err(bad);
    }
    let rp_id_hash: [u8; 32] = raw[..32].try_into().map_err(|_| bad)?;
    let flags = raw[32];
    let count = u32::from_be_bytes([raw[33], raw[34], raw[35], raw[36]]);
    let mut rest = &raw[37..];
    let attested = if flags & AT != 0 {
        if rest.len() < 18 {
            return Err(bad);
        }
        let len = u16::from_be_bytes([rest[16], rest[17]]) as usize;
        let cred_id = rest.get(18..18 + len).ok_or(bad)?.to_vec();
        rest = &rest[18 + len..];
        let (_, used) = cbor_prefix(rest).ok_or(bad)?;
        let key = rest[..used].to_vec();
        rest = &rest[used..];
        Some(Attested { cred_id, key })
    } else {
        None
    };
    if flags & ED != 0 {
        let (ext, used) = cbor_prefix(rest).ok_or(bad)?;
        if !matches!(ext, Cbor::Map(_)) {
            return Err(bad);
        }
        rest = &rest[used..];
    }
    if !rest.is_empty() {
        return Err(bad);
    }
    Ok(AuthData { rp_id_hash, flags, count, attested })
}

fn check_flags(data: &AuthData, rp_id: &str, need_uv: bool) -> Result<(), Refusal> {
    let want: [u8; 32] = Sha256::digest(rp_id.as_bytes()).into();
    if data.rp_id_hash != want {
        return Err(Refusal::RpId);
    }
    if data.flags & UP == 0 {
        return Err(Refusal::Presence);
    }
    if need_uv && data.flags & UV == 0 {
        return Err(Refusal::Verification);
    }
    Ok(())
}

pub(crate) fn next_count(stored: u32, new: u32) -> Result<u32, Refusal> {
    if stored == 0 && new == 0 {
        return Ok(0);
    }
    if new <= stored {
        return Err(Refusal::Counter);
    }
    Ok(new)
}

pub(crate) struct Policy<'a> {
    pub(crate) rp_id: &'a str,
    pub(crate) need_uv: bool,
}

pub(crate) fn check_assertion(policy: &Policy, cose: &[u8], stored: u32, auth_raw: &[u8], client_raw: &[u8], sig: &[u8]) -> Result<u32, Refusal> {
    let data = auth_data(auth_raw)?;
    if data.attested.is_some() {
        return Err(Refusal::AuthData);
    }
    check_flags(&data, policy.rp_id, policy.need_uv)?;
    let key = cose_key(cose)?;
    let mut msg = Vec::with_capacity(auth_raw.len() + 32);
    msg.extend_from_slice(auth_raw);
    msg.extend_from_slice(&Sha256::digest(client_raw));
    if !key.verify(&msg, sig) {
        return Err(Refusal::Signature);
    }
    next_count(stored, data.count)
}

pub(crate) struct NewCredential {
    pub(crate) cred_id: Vec<u8>,
    pub(crate) key: Vec<u8>,
    pub(crate) alg: i64,
    pub(crate) count: u32,
}

pub(crate) fn check_attestation(policy: &Policy, att_raw: &[u8], cred_id: &[u8]) -> Result<NewCredential, Refusal> {
    let att = cbor(att_raw).ok_or(Refusal::AuthData)?;
    if !matches!(att.text_key("fmt"), Some(Cbor::Text(_))) || !matches!(att.text_key("attStmt"), Some(Cbor::Map(_))) {
        return Err(Refusal::AuthData);
    }
    let raw = att.text_key("authData").and_then(Cbor::as_bytes).ok_or(Refusal::AuthData)?;
    let data = auth_data(raw)?;
    check_flags(&data, policy.rp_id, policy.need_uv)?;
    let attested = data.attested.ok_or(Refusal::AuthData)?;
    if attested.cred_id != cred_id {
        return Err(Refusal::Credential);
    }
    let key = cose_key(&attested.key)?;
    Ok(NewCredential { cred_id: attested.cred_id, alg: key.alg(), key: attested.key, count: data.count })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use p256::ecdsa::signature::Signer;
    use rand::rngs::OsRng;

    pub(crate) const RP: &str = "nodentity.xyz";
    const ORIGIN: &str = "https://nodentity.xyz";

    fn policy() -> Policy<'static> {
        Policy { rp_id: RP, need_uv: false }
    }

    pub(crate) fn es256_cose(key: &p256::ecdsa::SigningKey) -> Vec<u8> {
        let point = key.verifying_key().to_encoded_point(false);
        let mut out = vec![0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20];
        out.extend_from_slice(point.x().unwrap());
        out.extend_from_slice(&[0x22, 0x58, 0x20]);
        out.extend_from_slice(point.y().unwrap());
        out
    }

    fn ed_cose(key: &ed25519_dalek::SigningKey) -> Vec<u8> {
        let mut out = vec![0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20];
        out.extend_from_slice(&key.verifying_key().to_bytes());
        out
    }

    pub(crate) fn client(kind: &str, challenge: &[u8], origin: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({ "type": kind, "challenge": B64U.encode(challenge), "origin": origin, "crossOrigin": false })).unwrap()
    }

    pub(crate) fn assertion_data(rp_id: &str, flags: u8, count: u32) -> Vec<u8> {
        let mut out = Sha256::digest(rp_id.as_bytes()).to_vec();
        out.push(flags);
        out.extend_from_slice(&count.to_be_bytes());
        out
    }

    pub(crate) fn sign_es256(key: &p256::ecdsa::SigningKey, auth: &[u8], client: &[u8]) -> Vec<u8> {
        let mut msg = auth.to_vec();
        msg.extend_from_slice(&Sha256::digest(client));
        let sig: p256::ecdsa::Signature = key.sign(&msg);
        sig.to_der().as_bytes().to_vec()
    }

    fn attestation(auth: &[u8]) -> Vec<u8> {
        let mut out = vec![0xa3, 0x63];
        out.extend_from_slice(b"fmt");
        out.push(0x64);
        out.extend_from_slice(b"none");
        out.push(0x67);
        out.extend_from_slice(b"attStmt");
        out.push(0xa0);
        out.push(0x68);
        out.extend_from_slice(b"authData");
        out.extend_from_slice(&[0x59, (auth.len() >> 8) as u8, auth.len() as u8]);
        out.extend_from_slice(auth);
        out
    }

    fn created(rp_id: &str, flags: u8, cred_id: &[u8], cose: &[u8]) -> Vec<u8> {
        let mut out = assertion_data(rp_id, flags, 0);
        out.extend_from_slice(&[0xaa; 16]);
        out.extend_from_slice(&(cred_id.len() as u16).to_be_bytes());
        out.extend_from_slice(cred_id);
        out.extend_from_slice(cose);
        out
    }

    #[test]
    fn a_valid_es256_assertion_is_accepted() {
        let key = p256::ecdsa::SigningKey::random(&mut OsRng);
        let cose = es256_cose(&key);
        let challenge = [9u8; 32];
        let cd = client("webauthn.get", &challenge, ORIGIN);
        assert_eq!(check_client(&cd, "webauthn.get", RP), Ok(challenge));
        let auth = assertion_data(RP, UP | UV, 7);
        let sig = sign_es256(&key, &auth, &cd);
        assert_eq!(check_assertion(&policy(), &cose, 3, &auth, &cd, &sig), Ok(7));
        let mut other = cd.clone();
        other.push(b' ');
        assert_eq!(check_assertion(&policy(), &cose, 3, &auth, &other, &sig), Err(Refusal::Signature));
        let stranger = es256_cose(&p256::ecdsa::SigningKey::random(&mut OsRng));
        assert_eq!(check_assertion(&policy(), &stranger, 3, &auth, &cd, &sig), Err(Refusal::Signature));
    }

    #[test]
    fn an_eddsa_assertion_is_accepted_and_a_flipped_byte_is_not() {
        use ed25519_dalek::Signer as _;
        let key = ed25519_dalek::SigningKey::from_bytes(&rand::random());
        let cd = client("webauthn.get", &[1u8; 32], ORIGIN);
        let auth = assertion_data(RP, UP, 0);
        let mut msg = auth.clone();
        msg.extend_from_slice(&Sha256::digest(&cd));
        let mut sig = key.sign(&msg).to_bytes().to_vec();
        assert_eq!(check_assertion(&policy(), &ed_cose(&key), 0, &auth, &cd, &sig), Ok(0));
        sig[5] ^= 1;
        assert_eq!(check_assertion(&policy(), &ed_cose(&key), 0, &auth, &cd, &sig), Err(Refusal::Signature));
    }

    #[test]
    fn a_bad_origin_type_or_challenge_is_refused() {
        let ch = [2u8; 32];
        assert_eq!(check_client(&client("webauthn.get", &ch, "https://evil.example"), "webauthn.get", RP), Err(Refusal::Origin));
        assert_eq!(check_client(&client("webauthn.get", &ch, "http://nodentity.xyz"), "webauthn.get", RP), Err(Refusal::Origin));
        assert_eq!(check_client(&client("webauthn.get", &ch, "https://nodentity.xyz.evil.example"), "webauthn.get", RP), Err(Refusal::Origin));
        assert_eq!(check_client(&client("webauthn.get", &ch, "http://localhost:5173"), "webauthn.get", RP), Err(Refusal::Origin));
        assert_eq!(check_client(&client("webauthn.create", &ch, ORIGIN), "webauthn.get", RP), Err(Refusal::Type));
        assert_eq!(check_client(&client("webauthn.get", &[2u8; 31], ORIGIN), "webauthn.get", RP), Err(Refusal::Challenge));
        assert_eq!(check_client(b"{", "webauthn.get", RP), Err(Refusal::ClientData));
        let crossed = serde_json::to_vec(&serde_json::json!({ "type": "webauthn.get", "challenge": B64U.encode(ch), "origin": ORIGIN, "crossOrigin": true })).unwrap();
        assert_eq!(check_client(&crossed, "webauthn.get", RP), Err(Refusal::Origin));
    }

    #[test]
    fn dev_origins_are_only_localhost_and_loopback() {
        assert!(origin_ok("localhost", "http://localhost:5173"));
        assert!(origin_ok("localhost", "http://127.0.0.1:8080"));
        assert!(origin_ok("localhost", "http://localhost"));
        assert!(!origin_ok("localhost", "http://localhost.evil.example"));
        assert!(!origin_ok("localhost", "http://localhost:"));
        assert!(!origin_ok("localhost", "http://localhost:5173/x"));
        assert!(!origin_ok("localhost", "https://nodentity.xyz"));
        assert!(!origin_ok(RP, "http://127.0.0.1:5173"));
        assert!(origin_ok(RP, ORIGIN));
    }

    #[test]
    fn a_bad_rp_id_hash_is_refused() {
        let key = p256::ecdsa::SigningKey::random(&mut OsRng);
        let cd = client("webauthn.get", &[3u8; 32], ORIGIN);
        let auth = assertion_data("evil.example", UP | UV, 1);
        let sig = sign_es256(&key, &auth, &cd);
        assert_eq!(check_assertion(&policy(), &es256_cose(&key), 0, &auth, &cd, &sig), Err(Refusal::RpId));
    }

    #[test]
    fn a_missing_user_presence_is_refused_and_uv_follows_the_policy() {
        let key = p256::ecdsa::SigningKey::random(&mut OsRng);
        let cd = client("webauthn.get", &[4u8; 32], ORIGIN);
        let no_up = assertion_data(RP, UV, 1);
        let sig = sign_es256(&key, &no_up, &cd);
        assert_eq!(check_assertion(&policy(), &es256_cose(&key), 0, &no_up, &cd, &sig), Err(Refusal::Presence));
        let no_uv = assertion_data(RP, UP, 1);
        let sig = sign_es256(&key, &no_uv, &cd);
        assert_eq!(check_assertion(&policy(), &es256_cose(&key), 0, &no_uv, &cd, &sig), Ok(1));
        let strict = Policy { rp_id: RP, need_uv: true };
        assert_eq!(check_assertion(&strict, &es256_cose(&key), 0, &no_uv, &cd, &sig), Err(Refusal::Verification));
    }

    #[test]
    fn a_counter_that_goes_back_is_refused_and_zero_zero_is_allowed() {
        assert_eq!(next_count(0, 0), Ok(0));
        assert_eq!(next_count(0, 1), Ok(1));
        assert_eq!(next_count(5, 6), Ok(6));
        assert_eq!(next_count(5, 5), Err(Refusal::Counter));
        assert_eq!(next_count(5, 4), Err(Refusal::Counter));
        assert_eq!(next_count(5, 0), Err(Refusal::Counter));
        let key = p256::ecdsa::SigningKey::random(&mut OsRng);
        let cd = client("webauthn.get", &[5u8; 32], ORIGIN);
        let auth = assertion_data(RP, UP, 4);
        let sig = sign_es256(&key, &auth, &cd);
        assert_eq!(check_assertion(&policy(), &es256_cose(&key), 9, &auth, &cd, &sig), Err(Refusal::Counter));
    }

    #[test]
    fn a_none_attestation_parses_to_the_credential_and_key() {
        let key = p256::ecdsa::SigningKey::random(&mut OsRng);
        let cose = es256_cose(&key);
        let cred = [0x5au8; 20];
        let att = attestation(&created(RP, UP | UV | AT, &cred, &cose));
        let made = check_attestation(&policy(), &att, &cred).unwrap();
        assert_eq!((made.cred_id.as_slice(), made.key.as_slice(), made.alg, made.count), (&cred[..], cose.as_slice(), ES256, 0));
        assert!(matches!(cose_key(&made.key), Ok(PublicKey::Es256(_))));
        assert_eq!(check_attestation(&policy(), &att, &[0x5b; 20]).err(), Some(Refusal::Credential));
        let no_at = attestation(&assertion_data(RP, UP, 0));
        assert_eq!(check_attestation(&policy(), &no_at, &cred).err(), Some(Refusal::AuthData));
        let other_rp = attestation(&created("evil.example", UP | AT, &cred, &cose));
        assert_eq!(check_attestation(&policy(), &other_rp, &cred).err(), Some(Refusal::RpId));
        let mut trailing = created(RP, UP | AT, &cred, &cose);
        trailing.push(0);
        assert_eq!(check_attestation(&policy(), &attestation(&trailing), &cred).err(), Some(Refusal::AuthData));
        let ed = ed25519_dalek::SigningKey::from_bytes(&rand::random());
        let made = check_attestation(&policy(), &attestation(&created(RP, UP | AT, &cred, &ed_cose(&ed))), &cred).unwrap();
        assert_eq!(made.alg, EDDSA);
    }

    #[test]
    fn cbor_refuses_what_webauthn_never_sends() {
        assert_eq!(cbor(&[0x01]), Some(Cbor::Int(1)));
        assert_eq!(cbor(&[0x26]), Some(Cbor::Int(-7)));
        assert_eq!(cbor(&[0x39, 0x01, 0x00]), Some(Cbor::Int(-257)));
        assert_eq!(cbor(&[0x01, 0x02]), None);
        assert_eq!(cbor(&[0x5f]), None);
        assert_eq!(cbor(&[0xfb, 0, 0, 0, 0, 0, 0, 0, 0]), None);
        assert_eq!(cbor(&[0xc1, 0x01]), None);
        assert_eq!(cbor(&[0x5a, 0xff, 0xff, 0xff, 0xff]), None);
        assert_eq!(cbor(&[0xa2, 0x01, 0x01, 0x01, 0x02]), None);
        let mut deep = vec![0x81; 20];
        deep.push(0x01);
        assert_eq!(cbor(&deep), None);
        let mut shallow = vec![0x81; 3];
        shallow.push(0x01);
        assert!(cbor(&shallow).is_some());
        assert_eq!(cbor(&[0x62, 0xff, 0xfe]), None);
    }

    #[test]
    fn unknown_or_weak_keys_are_refused() {
        assert_eq!(cose_key(&[0xa2, 0x01, 0x02, 0x03, 0x27]).err(), Some(Refusal::Key));
        let mut wrong_curve = es256_cose(&p256::ecdsa::SigningKey::random(&mut OsRng));
        wrong_curve[6] = 0x02;
        assert_eq!(cose_key(&wrong_curve).err(), Some(Refusal::Key));
        let mut off_curve = es256_cose(&p256::ecdsa::SigningKey::random(&mut OsRng));
        off_curve[40] ^= 1;
        assert_eq!(cose_key(&off_curve).err(), Some(Refusal::Key));
        let mut small_rsa = vec![0xa4, 0x01, 0x03, 0x03, 0x39, 0x01, 0x00, 0x20, 0x58, 0x80];
        small_rsa.extend_from_slice(&[0xff; 128]);
        small_rsa.extend_from_slice(&[0x21, 0x43, 0x01, 0x00, 0x01]);
        assert_eq!(cose_key(&small_rsa).err(), Some(Refusal::Key));
    }
}
