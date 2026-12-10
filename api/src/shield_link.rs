use std::collections::HashMap;

use axum::body::Bytes;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::auth::{Account, Me};
use crate::presence::LinkFact;
use crate::shield::{current_key, fixed, gate, hex_prefix, low_order_x25519, no_store};
use crate::{ApiError, AppState};

pub(crate) const LINK_TTL_SECS: i64 = 120;
pub(crate) const MAX_FAILS: i64 = 3;
pub(crate) const CT_BYTES: usize = 105;
pub(crate) const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub(crate) const FRAME_STATES: [&str; 5] = ["joined", "revealed", "sealed", "done", "gone"];
const COMMIT_LABEL: &[u8] = b"nodentity/shield/v1/link-commit";
const TEN_MIN_SECS: i64 = 10 * 60;
const HOUR_SECS: i64 = 60 * 60;
const DAY_SECS: i64 = 24 * HOUR_SECS;
const CREATES_PER_TEN_MIN: i64 = 10;
const CREATES_PER_DAY: i64 = 40;
const JOINS_PER_TEN_MIN: i64 = 10;
const JOINS_PER_IP_HOUR: i64 = 30;
const PLACE_CHARS: usize = 40;
const EXPIRED: &str = "code expired or wrong";

const CREATE: &str = r"
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV, 3))
redis.call('EXPIRE', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[1])
redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[1])
return 1
";

const JOIN: &str = r"
local h = redis.call('HMGET', KEYS[1], 'account', 'state', 'giver_sess')
if not h[1] or h[1] ~= ARGV[1] then return 'none' end
if h[2] == 'new' then return 'none' end
if h[3] == ARGV[2] then return 'self' end
if h[2] ~= 'open' then return 'used' end
redis.call('HSET', KEYS[1], 'state', 'joined', 'phone_sess', ARGV[2], 'via', ARGV[3], 'epk_j', ARGV[4], 'phone_ua', ARGV[5], 'phone_place', ARGV[6], 'phone_country', ARGV[7], 'joined_ms', ARGV[8])
return 'joined'
";

const STEP: &str = r"
local h = redis.call('HMGET', KEYS[1], 'account', ARGV[3], 'state', 'commit')
if not h[1] or h[1] ~= ARGV[1] then return 'none' end
if h[2] ~= ARGV[2] then return 'who' end
if h[3] ~= ARGV[4] then return 'order' end
if ARGV[6] ~= '' and h[4] ~= ARGV[6] then return 'commit' end
redis.call('HSET', KEYS[1], 'state', ARGV[5], unpack(ARGV, 7))
return 'ok'
";

const FAIL: &str = r"
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('HINCRBY', KEYS[1], 'fails', 1)
";

const KILL: &str = r"
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
local account = redis.call('HGET', KEYS[1], 'account')
redis.call('DEL', KEYS[1], KEYS[2])
if redis.call('GET', KEYS[3]) == ARGV[2] then redis.call('DEL', KEYS[3]) end
redis.call('SET', KEYS[4], account .. '|' .. ARGV[1], 'PX', ttl)
return 1
";

fn link_key(id: &str) -> String {
    format!("shield:link:{id}")
}

fn handle_key(handle: &str) -> String {
    format!("shield:linkh:{handle}")
}

fn account_key(account: &str) -> String {
    format!("shield:linka:{account}")
}

fn tomb_key(id: &str) -> String {
    format!("shield:linkg:{id}")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok()).collect()
}

fn expired() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, EXPIRED)
}

fn bad(why: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, why.to_string())
}

fn conflict(why: &str) -> ApiError {
    ApiError::new(StatusCode::CONFLICT, why.to_string())
}

fn bare(status: StatusCode) -> Response {
    status.into_response()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn commit_of(link_id: &[u8], epk: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(COMMIT_LABEL);
    h.update(link_id);
    h.update(epk);
    h.finalize().into()
}

pub(crate) fn new_handle() -> String {
    let mut raw = [0u8; 5];
    rand::thread_rng().fill_bytes(&mut raw);
    raw.iter().map(|b| CROCKFORD[(b & 31) as usize] as char).collect()
}

pub(crate) fn fold_handle(raw: &str) -> Option<String> {
    let folded: String = raw
        .trim()
        .chars()
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect();
    (folded.len() == 5 && folded.bytes().all(|b| CROCKFORD.contains(&b))).then_some(folded)
}

pub(crate) fn device_of(ua: &str) -> String {
    let os = if ua.contains("iPhone") {
        Some("iPhone")
    } else if ua.contains("iPad") {
        Some("iPad")
    } else if ua.contains("Android") {
        Some("Android")
    } else if ua.contains("CrOS") {
        Some("ChromeOS")
    } else if ua.contains("Windows") {
        Some("Windows")
    } else if ua.contains("Macintosh") || ua.contains("Mac OS X") {
        Some("macOS")
    } else if ua.contains("Linux") {
        Some("Linux")
    } else {
        None
    };
    let app = if ua.contains("nodentity") || ua.contains("Tauri") {
        Some("nodentity desktop")
    } else if ua.contains("Edg/") || ua.contains("EdgA/") || ua.contains("EdgiOS/") {
        Some("Edge")
    } else if ua.contains("SamsungBrowser/") {
        Some("Samsung Internet")
    } else if ua.contains("OPR/") || ua.contains("OPiOS/") {
        Some("Opera")
    } else if ua.contains("Firefox/") || ua.contains("FxiOS/") {
        Some("Firefox")
    } else if ua.contains("CriOS/") || ua.contains("Chrome/") {
        Some("Chrome")
    } else if ua.contains("Safari/") {
        Some("Safari")
    } else {
        None
    };
    match (app, os) {
        (Some(a), Some(o)) => format!("{a} on {o}"),
        (Some(a), None) => a.to_string(),
        (None, Some(o)) => format!("browser on {o}"),
        (None, None) => "unknown device".to_string(),
    }
}

pub(crate) fn place_of(headers: &HeaderMap) -> (String, String) {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim).unwrap_or_default();
    let country = text("cf-ipcountry").to_ascii_uppercase();
    let country = if country.len() == 2 && country.bytes().all(|b| b.is_ascii_uppercase()) && country != "XX" && country != "T1" { country } else { String::new() };
    let city: String = text("cf-ipcity").chars().filter(|c| !c.is_control()).take(PLACE_CHARS).collect();
    let city = city.trim();
    let place = match (city.is_empty(), country.is_empty()) {
        (false, false) => format!("{city}, {country}"),
        (true, false) => country.clone(),
        _ => "unknown place".to_string(),
    };
    (place, country)
}

fn device_of_headers(headers: &HeaderMap) -> String {
    device_of(headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default())
}

fn allowed(s: &AppState, me: Option<Account>) -> Result<Account, ApiError> {
    gate(s, me, s.shield.keys && s.shield.link)
}

fn session(headers: &HeaderMap) -> Result<String, ApiError> {
    crate::auth::session_hash(headers).map(|h| hex(&h)).ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "not logged in"))
}

fn link_param(raw: &str) -> Result<String, ApiError> {
    fixed::<16>("link", raw).map(|id| hex(&id)).map_err(|_| expired())
}

fn b64_of_hex(id: &str) -> String {
    B64U.encode(unhex(id).unwrap_or_default())
}

async fn eval(s: &AppState, script: &str, keys: &[String], args: &[String]) -> Result<redis::Value, ApiError> {
    let mut cmd = redis::cmd("EVAL");
    cmd.arg(script).arg(keys.len());
    for k in keys {
        cmd.arg(k);
    }
    for a in args {
        cmd.arg(a);
    }
    Ok(cmd.query_async(&mut s.redis.clone()).await?)
}

fn said(v: &redis::Value) -> String {
    match v {
        redis::Value::SimpleString(t) => t.clone(),
        redis::Value::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
        redis::Value::Int(n) => n.to_string(),
        _ => String::new(),
    }
}

async fn fields(s: &AppState, id: &str) -> Result<HashMap<String, String>, ApiError> {
    Ok(redis::cmd("HGETALL").arg(link_key(id)).query_async(&mut s.redis.clone()).await?)
}

#[allow(clippy::too_many_arguments)]
async fn tell(s: &AppState, name: &str, id: &str, state: &str, epk: Option<&str>, peer: Option<&Value>, via: Option<u8>, reason: Option<&str>) {
    let link_id = b64_of_hex(id);
    let fact = LinkFact { link_id: &link_id, state, epk, peer, via, reason };
    crate::presence::publish_shield_link(&mut s.redis.clone(), name, &fact).await;
}

fn log_state(name: &str, id: &str, state: &str) {
    log::info!("{name}: shield link {state} ({})", hex_prefix(&unhex(id).unwrap_or_default()));
}

pub(crate) async fn kill(s: &AppState, name: &str, id: &str, reason: &str) -> Result<bool, ApiError> {
    let (handle, account): (Option<String>, Option<String>) = redis::cmd("HMGET").arg(link_key(id)).arg("handle").arg("account").query_async(&mut s.redis.clone()).await?;
    let (Some(handle), Some(account)) = (handle, account) else { return Ok(false) };
    let killed = eval(s, KILL, &[link_key(id), handle_key(&handle), account_key(&account), tomb_key(id)], &[reason.to_string(), id.to_string()]).await?;
    let killed = said(&killed) == "1";
    if killed {
        log_state(name, id, if reason == "done" { "done" } else { "gone" });
        if reason == "done" {
            tell(s, name, id, "done", None, None, None, None).await;
        } else {
            tell(s, name, id, "gone", None, None, None, Some(reason)).await;
        }
    }
    Ok(killed)
}

async fn failed(s: &AppState, name: &str, id: &str) -> Result<(), ApiError> {
    let n = eval(s, FAIL, &[link_key(id)], &[]).await?;
    if said(&n).parse::<i64>().unwrap_or(0) >= MAX_FAILS {
        kill(s, name, id, "fails").await?;
    }
    Ok(())
}

async fn refuse(s: &AppState, me: &Account, id: &str, outcome: &str) -> Result<Response, ApiError> {
    match outcome {
        "who" => {
            failed(s, &me.name, id).await?;
            Err(ApiError::new(StatusCode::FORBIDDEN, "not this device"))
        }
        "order" => {
            failed(s, &me.name, id).await?;
            Err(conflict("not now"))
        }
        "commit" => {
            kill(s, &me.name, id, "commit").await?;
            Err(conflict("codes don't match"))
        }
        _ => Err(expired()),
    }
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct CreateBody {
    #[serde(default)]
    commit: Option<String>,
}

async fn create(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, body: Result<Json<CreateBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let Json(body) = body?;
    let commit: Option<[u8; 32]> = body.commit.as_deref().map(|c| fixed("commit", c)).transpose()?;
    if current_key(&s.db, me.id).await?.is_none() {
        return Err(conflict("set up private messages first"));
    }
    crate::auth::limit(&s, &format!("rl:shieldlink:{}", me.id), TEN_MIN_SECS, CREATES_PER_TEN_MIN, "too many links. try later").await?;
    crate::auth::limit(&s, &format!("rl:shieldlink:day:{}", me.id), DAY_SECS, CREATES_PER_DAY, "too many links today").await?;
    let account = me.id.to_string();
    let old: Option<String> = redis::cmd("GET").arg(account_key(&account)).query_async(&mut s.redis.clone()).await?;
    if let Some(old) = old {
        kill(&s, &me.name, &old, "cancel").await?;
    }
    let (place, country) = place_of(&headers);
    let created = now_ms();
    for _ in 0..8 {
        let mut raw = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut raw);
        let id = hex(&raw);
        let handle = new_handle();
        let mut args = vec![LINK_TTL_SECS.to_string(), id.clone()];
        for (k, v) in [
            ("account", account.clone()),
            ("state", if commit.is_some() { "open" } else { "new" }.to_string()),
            ("commit", commit.map(|c| B64U.encode(c)).unwrap_or_default()),
            ("handle", handle.clone()),
            ("giver_sess", sess.clone()),
            ("giver_ua", device_of_headers(&headers)),
            ("giver_place", place.clone()),
            ("giver_country", country.clone()),
            ("created_ms", created.to_string()),
            ("fails", "0".to_string()),
        ] {
            args.push(k.to_string());
            args.push(v);
        }
        let made = eval(&s, CREATE, &[link_key(&id), handle_key(&handle), account_key(&account)], &args).await?;
        if said(&made) != "1" {
            continue;
        }
        log_state(&me.name, &id, if commit.is_some() { "open" } else { "new" });
        let mut r = no_store(json!({ "link_id": B64U.encode(raw), "handle": handle, "expires_ms": created + LINK_TTL_SECS * 1000 }));
        *r.status_mut() = StatusCode::CREATED;
        return Ok(r);
    }
    Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "try again"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JoinBody {
    #[serde(default)]
    link_id: Option<String>,
    #[serde(default)]
    handle: Option<String>,
    via: u8,
    epk: String,
}

async fn join(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, body: Result<Json<JoinBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let Json(body) = body?;
    let epk: [u8; 32] = fixed("epk", &body.epk)?;
    if low_order_x25519(&epk) {
        return Err(bad("bad epk"));
    }
    crate::auth::limit(&s, &format!("rl:shieldlinkjoin:{}", me.id), TEN_MIN_SECS, JOINS_PER_TEN_MIN, "too many tries. try later").await?;
    crate::auth::limit(&s, &format!("rl:shieldlinkjoin:ip:{}", crate::auth::client_ip(&headers)), HOUR_SECS, JOINS_PER_IP_HOUR, "too many tries. try later").await?;
    let id = match (body.link_id.as_deref(), body.handle.as_deref(), body.via) {
        (Some(link), None, 1) => link_param(link)?,
        (None, Some(handle), 2) => {
            let handle = fold_handle(handle).ok_or_else(expired)?;
            let found: Option<String> = redis::cmd("GET").arg(handle_key(&handle)).query_async(&mut s.redis.clone()).await?;
            found.ok_or_else(expired)?
        }
        _ => return Err(bad("send a link or a code")),
    };
    let (place, country) = place_of(&headers);
    let device = device_of_headers(&headers);
    let at = now_ms();
    let outcome = eval(
        &s,
        JOIN,
        &[link_key(&id)],
        &[me.id.to_string(), sess, body.via.to_string(), B64U.encode(epk), device.clone(), place.clone(), country.clone(), at.to_string()],
    )
    .await?;
    match said(&outcome).as_str() {
        "joined" => {}
        "self" => return Err(conflict("scan this with your other device")),
        "used" => return Err(conflict("already used")),
        _ => return Err(expired()),
    }
    let f = fields(&s, &id).await?;
    log_state(&me.name, &id, "joined");
    let abroad = !country.is_empty() && f.get("giver_country").is_some_and(|g| !g.is_empty() && *g != country);
    let peer = json!({ "device": device, "place": place, "at": at, "abroad": abroad });
    tell(&s, &me.name, &id, "joined", Some(&B64U.encode(epk)), Some(&peer), Some(body.via), None).await;
    Ok(no_store(json!({
        "link_id": b64_of_hex(&id),
        "giver": { "device": f.get("giver_ua"), "place": f.get("giver_place"), "at": f.get("created_ms").and_then(|v| v.parse::<i64>().ok()) },
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommitBody {
    commit: String,
}

async fn commit(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>, body: Result<Json<CommitBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let Json(body) = body?;
    let commit: [u8; 32] = fixed("commit", &body.commit)?;
    let outcome = eval(&s, STEP, &[link_key(&id)], &[me.id.to_string(), sess, "giver_sess".into(), "new".into(), "open".into(), String::new(), "commit".into(), B64U.encode(commit)]).await?;
    if said(&outcome) != "ok" {
        return refuse(&s, &me, &id, &said(&outcome)).await;
    }
    log_state(&me.name, &id, "open");
    Ok(bare(StatusCode::NO_CONTENT))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevealBody {
    epk: String,
}

async fn reveal(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>, body: Result<Json<RevealBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let Json(body) = body?;
    let epk: [u8; 32] = fixed("epk", &body.epk)?;
    let raw = unhex(&id).unwrap_or_default();
    let want = B64U.encode(commit_of(&raw, &epk));
    let outcome = eval(&s, STEP, &[link_key(&id)], &[me.id.to_string(), sess, "giver_sess".into(), "joined".into(), "revealed".into(), want, "epk_c".into(), B64U.encode(epk)]).await?;
    if said(&outcome) != "ok" {
        return refuse(&s, &me, &id, &said(&outcome)).await;
    }
    log_state(&me.name, &id, "revealed");
    tell(&s, &me.name, &id, "revealed", Some(&B64U.encode(epk)), None, None, None).await;
    Ok(bare(StatusCode::NO_CONTENT))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SealBody {
    iv: String,
    ct: String,
}

async fn seal(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>, body: Result<Json<SealBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let Json(body) = body?;
    let iv: [u8; 12] = fixed("iv", &body.iv)?;
    let ct: [u8; CT_BYTES] = fixed("ct", &body.ct)?;
    let outcome = eval(&s, STEP, &[link_key(&id)], &[me.id.to_string(), sess, "giver_sess".into(), "revealed".into(), "sealed".into(), String::new(), "iv".into(), B64U.encode(iv), "ct".into(), B64U.encode(ct)]).await?;
    if said(&outcome) != "ok" {
        return refuse(&s, &me, &id, &said(&outcome)).await;
    }
    log_state(&me.name, &id, "sealed");
    tell(&s, &me.name, &id, "sealed", None, None, None, None).await;
    Ok(bare(StatusCode::NO_CONTENT))
}

pub(crate) fn view(f: &HashMap<String, String>, sess: &str, pttl_ms: i64, now: i64) -> Option<Value> {
    let state = f.get("state")?.as_str();
    let giver = f.get("giver_sess").is_some_and(|g| g == sess);
    let phone = f.get("phone_sess").is_some_and(|p| p == sess);
    if !giver && !phone {
        return None;
    }
    let num = |k: &str| f.get(k).and_then(|v| v.parse::<i64>().ok());
    let mut out = json!({ "state": state, "expires_ms": now + pttl_ms.max(0) });
    if let Some(via) = f.get("via").and_then(|v| v.parse::<u8>().ok()) {
        out["via"] = json!(via);
    }
    if state != "open" {
        out["epk_j"] = json!(f.get("epk_j"));
    }
    if let Some(epk_c) = f.get("epk_c") {
        out["epk_c"] = json!(epk_c);
        out["commit"] = json!(f.get("commit"));
    }
    if giver && state != "open" {
        let abroad = f.get("giver_country").zip(f.get("phone_country")).is_some_and(|(g, p)| !g.is_empty() && !p.is_empty() && g != p);
        out["peer"] = json!({ "device": f.get("phone_ua"), "place": f.get("phone_place"), "at": num("joined_ms"), "abroad": abroad });
    }
    if phone {
        out["peer"] = json!({ "device": f.get("giver_ua"), "place": f.get("giver_place"), "at": num("created_ms") });
        if state == "sealed" {
            out["iv"] = json!(f.get("iv"));
            out["ct"] = json!(f.get("ct"));
        }
    }
    Some(out)
}

async fn read(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let f = fields(&s, &id).await?;
    if f.is_empty() {
        let tomb: Option<String> = redis::cmd("GET").arg(tomb_key(&id)).query_async(&mut s.redis.clone()).await?;
        let Some((account, reason)) = tomb.as_deref().and_then(|t| t.split_once('|')) else { return Err(expired()) };
        if account != me.id.to_string() {
            return Err(expired());
        }
        return Ok(no_store(json!({ "state": if reason == "done" { "done" } else { "gone" }, "reason": reason })));
    }
    if f.get("account") != Some(&me.id.to_string()) {
        return Err(expired());
    }
    let pttl: i64 = redis::cmd("PTTL").arg(link_key(&id)).query_async(&mut s.redis.clone()).await?;
    match view(&f, &sess, pttl, now_ms()) {
        Some(body) => Ok(no_store(body)),
        None => {
            failed(&s, &me.name, &id).await?;
            Err(expired())
        }
    }
}

async fn done(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let f = fields(&s, &id).await?;
    let outcome = eval(&s, STEP, &[link_key(&id)], &[me.id.to_string(), sess, "phone_sess".into(), "sealed".into(), "done".into(), String::new()]).await?;
    if said(&outcome) != "ok" {
        return refuse(&s, &me, &id, &said(&outcome)).await;
    }
    kill(&s, &me.name, &id, "done").await?;
    let device = f.get("phone_ua").cloned().unwrap_or_else(|| "unknown device".into());
    let place = f.get("phone_place").cloned().unwrap_or_else(|| "unknown place".into());
    crate::notify::shield_notice(&s, &me, &format!("phone unlocked private messages · {device} · {place}")).await;
    Ok(bare(StatusCode::NO_CONTENT))
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct StopBody {
    #[serde(default)]
    reason: Option<String>,
}

async fn stop(State(s): State<AppState>, Me(me): Me, headers: HeaderMap, Path(link): Path<String>, raw: Bytes) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let sess = session(&headers)?;
    let id = link_param(&link)?;
    let body: StopBody = if raw.iter().all(u8::is_ascii_whitespace) { StopBody::default() } else { serde_json::from_slice(&raw).map_err(|_| bad("bad body"))? };
    let reason = match body.reason.as_deref() {
        None | Some("cancel") => "cancel",
        Some("mismatch") => "mismatch",
        Some(_) => return Err(bad("bad reason")),
    };
    let f = fields(&s, &id).await?;
    if f.is_empty() || f.get("account") != Some(&me.id.to_string()) {
        return Err(expired());
    }
    if f.get("giver_sess") != Some(&sess) && f.get("phone_sess") != Some(&sess) {
        failed(&s, &me.name, &id).await?;
        return Err(expired());
    }
    kill(&s, &me.name, &id, reason).await?;
    Ok(bare(StatusCode::NO_CONTENT))
}

async fn no_store_all(mut r: Response) -> Response {
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    r
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/shield/links", post(create))
        .route("/api/shield/links/join", post(join))
        .route("/api/shield/links/{id}", get(read).delete(stop))
        .route("/api/shield/links/{id}/commit", post(commit))
        .route("/api/shield/links/{id}/reveal", post(reveal))
        .route("/api/shield/links/{id}/seal", post(seal))
        .route("/api/shield/links/{id}/done", post(done))
        .layer(axum::middleware::map_response(no_store_all))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_commit_matches_the_vector() {
        let link_id = [0x4cu8; 16];
        let epk = B64U.decode("fTSkgV-muYJTXmCvO9m0lVaBYIDxZB_4HSt8iugmikQ").unwrap();
        assert_eq!(hex(&commit_of(&link_id, &epk)), "f84690544500c6db672640fcb0e65013af3c74df6df6b203cf9f57fff1bbd8ae");
        let mut other = epk.clone();
        other[0] ^= 1;
        assert_ne!(commit_of(&link_id, &other), commit_of(&link_id, &epk));
    }

    #[test]
    fn handles_use_the_crockford_alphabet_and_fold() {
        for _ in 0..200 {
            let h = new_handle();
            assert_eq!(h.len(), 5);
            assert!(h.bytes().all(|b| CROCKFORD.contains(&b)));
            assert!(!h.contains(['I', 'L', 'O', 'U']));
        }
        assert_eq!(fold_handle(" 7k2qm "), Some("7K2QM".into()));
        assert_eq!(fold_handle("o1liI"), Some("01111".into()));
        assert_eq!(fold_handle("7K2QU"), None);
        assert_eq!(fold_handle("7K2Q"), None);
        assert_eq!(fold_handle("7K2QMM"), None);
    }

    #[test]
    fn the_device_is_coarse_and_never_the_raw_agent() {
        let cases = [
            ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Safari on iPhone"),
            ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1", "Chrome on iPhone"),
            ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36", "Chrome on Windows"),
            ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 Edg/147.0", "Edge on Windows"),
            ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:148.0) Gecko/20100101 Firefox/148.0", "Firefox on macOS"),
            ("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0 Mobile Safari/537.36", "Chrome on Android"),
            ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) nodentity/1.0", "nodentity desktop on macOS"),
            ("curl/8.0", "unknown device"),
            ("", "unknown device"),
        ];
        for (ua, want) in cases {
            assert_eq!(device_of(ua), want, "{ua}");
        }
    }

    #[test]
    fn the_place_is_the_city_and_country_or_unknown() {
        let mut h = HeaderMap::new();
        assert_eq!(place_of(&h), ("unknown place".to_string(), String::new()));
        h.insert("cf-ipcountry", HeaderValue::from_static("us"));
        assert_eq!(place_of(&h), ("US".to_string(), "US".to_string()));
        h.insert("cf-ipcity", HeaderValue::from_static(" Chicago "));
        assert_eq!(place_of(&h), ("Chicago, US".to_string(), "US".to_string()));
        h.insert("cf-ipcountry", HeaderValue::from_static("XX"));
        assert_eq!(place_of(&h).0, "unknown place");
    }

    fn link(state: &str) -> HashMap<String, String> {
        let mut f: HashMap<String, String> = [
            ("account", "a"),
            ("state", state),
            ("giver_sess", "g"),
            ("phone_sess", "p"),
            ("giver_ua", "Chrome on Windows"),
            ("phone_ua", "Safari on iPhone"),
            ("giver_place", "Chicago, US"),
            ("phone_place", "Paris, FR"),
            ("giver_country", "US"),
            ("phone_country", "FR"),
            ("epk_j", "J"),
            ("via", "1"),
            ("created_ms", "1000"),
            ("joined_ms", "2000"),
            ("iv", "IV"),
            ("ct", "CT"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        if state == "open" {
            for k in ["phone_sess", "epk_j", "via", "joined_ms", "phone_ua", "phone_place", "phone_country"] {
                f.remove(k);
            }
        }
        if state == "sealed" || state == "revealed" {
            f.insert("epk_c".into(), "C".into());
            f.insert("commit".into(), "K".into());
        }
        if state != "sealed" {
            f.remove("iv");
            f.remove("ct");
        }
        f
    }

    #[test]
    fn the_ciphertext_goes_only_to_the_phone_session() {
        let sealed = link("sealed");
        let giver = view(&sealed, "g", 60_000, 0).unwrap();
        assert!(giver.get("ct").is_none() && giver.get("iv").is_none());
        assert_eq!(giver["peer"]["device"], "Safari on iPhone");
        assert_eq!(giver["peer"]["abroad"], true);
        assert_eq!(giver["epk_c"], "C");
        let phone = view(&sealed, "p", 60_000, 0).unwrap();
        assert_eq!(phone["ct"], "CT");
        assert_eq!(phone["commit"], "K");
        assert_eq!(phone["peer"]["device"], "Chrome on Windows");
        assert!(phone["peer"].get("abroad").is_none());
        assert!(view(&sealed, "other", 60_000, 0).is_none());
        let joined = view(&link("joined"), "p", 60_000, 0).unwrap();
        assert!(joined.get("ct").is_none() && joined.get("epk_c").is_none());
        let open = view(&link("open"), "g", 120_000, 5).unwrap();
        assert_eq!(open["expires_ms"], 120_005);
        assert!(open.get("peer").is_none() && open.get("epk_j").is_none());
    }

    #[test]
    fn frames_name_only_the_steps() {
        assert_eq!(FRAME_STATES, ["joined", "revealed", "sealed", "done", "gone"]);
    }

    pub(crate) mod db {
        use super::*;
        use crate::auth::tests::{row, test_db};
        use crate::shield::Config;

        pub(crate) struct Two {
            pub(crate) s: AppState,
            pub(crate) me: Account,
            pub(crate) other: Account,
            pub(crate) giver: HeaderMap,
            pub(crate) phone: HeaderMap,
            pub(crate) stranger: HeaderMap,
        }

        fn cookie(token: &str, ua: &str, country: &str) -> HeaderMap {
            let mut h = HeaderMap::new();
            h.insert(header::COOKIE, HeaderValue::from_str(&format!("login={token}")).unwrap());
            h.insert(header::USER_AGENT, HeaderValue::from_str(ua).unwrap());
            h.insert("cf-ipcountry", HeaderValue::from_str(country).unwrap());
            h.insert("x-forwarded-for", HeaderValue::from_str(&format!("10.9.{}.{}", rand::random::<u8>(), rand::random::<u8>())).unwrap());
            h
        }

        pub(crate) fn config(on: bool) -> Config {
            Config::from_vars(move |k| (on && matches!(k, "SHIELD_KEYS" | "SHIELD_LINK" | "SHIELD_PASSKEYS")).then(|| "1".to_string()))
        }

        pub(crate) async fn two(tag: &str, on: bool) -> Two {
            let db = test_db().await;
            let s = crate::test_state(db.clone(), config(on)).await;
            let p = format!("sl{tag}{}{}", std::process::id(), rand::random::<u16>());
            let me = Account { id: row(&db, &format!("{p}a"), Some("h")).await, name: format!("{p}a") };
            let other = Account { id: row(&db, &format!("{p}b"), Some("h")).await, name: format!("{p}b") };
            sqlx::query("INSERT INTO shield_keys (user_id, kid, x25519, ed25519, binding_sig, created_ms) VALUES ($1, $2, $3, $4, $5, 0)")
                .bind(me.id)
                .bind(&rand::random::<[u8; 16]>()[..])
                .bind(&[9u8; 32][..])
                .bind(&rand::random::<[u8; 32]>()[..])
                .bind(&[0u8; 64][..])
                .execute(&db)
                .await
                .unwrap();
            let t1 = crate::auth::open_login(&db, &me).await.unwrap();
            let t2 = crate::auth::open_login(&db, &me).await.unwrap();
            let t3 = crate::auth::open_login(&db, &other).await.unwrap();
            let desk = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";
            let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
            Two { s, me, other, giver: cookie(&t1, desk, "US"), phone: cookie(&t2, iphone, "FR"), stranger: cookie(&t3, iphone, "US") }
        }

        impl Two {
            pub(crate) async fn drop(self) {
                sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![self.me.id, self.other.id]).execute(&self.s.db).await.unwrap();
            }
        }

        async fn json_of(r: Response) -> Value {
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        }

        fn status(r: &Result<Response, ApiError>) -> StatusCode {
            match r {
                Ok(r) => r.status(),
                Err(e) => e.status(),
            }
        }

        fn epk() -> [u8; 32] {
            let mut e = rand::random::<[u8; 32]>();
            e[0] |= 0x40;
            e
        }

        async fn make(t: &Two, epk_c: &[u8; 32]) -> (String, String, [u8; 16]) {
            let made = create(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Ok(Json(CreateBody::default()))).await.unwrap();
            assert_eq!(made.status(), StatusCode::CREATED);
            assert_eq!(made.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()), Some("private, no-store"));
            let body = json_of(made).await;
            let link_id: [u8; 16] = B64U.decode(body["link_id"].as_str().unwrap()).unwrap().try_into().unwrap();
            let link = B64U.encode(link_id);
            let early = join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&link, &epk())))).await;
            assert_eq!(status(&early), StatusCode::NOT_FOUND, "no join before the commit");
            commit(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone()), Ok(Json(CommitBody { commit: B64U.encode(commit_of(&link_id, epk_c)) }))).await.unwrap();
            (link, body["handle"].as_str().unwrap().to_string(), link_id)
        }

        async fn pttl(t: &Two, link_id: &[u8]) -> i64 {
            redis::cmd("PTTL").arg(link_key(&hex(link_id))).query_async(&mut t.s.redis.clone()).await.unwrap()
        }

        async fn since(t: &Two) -> String {
            let reply: redis::streams::StreamRangeReply = redis::AsyncCommands::xrevrange_count(&mut t.s.redis.clone(), crate::presence::EVENTS_KEY, "+", "-", 1).await.unwrap();
            reply.ids.first().map(|e| e.id.clone()).unwrap_or_else(|| "0".into())
        }

        async fn frames(t: &Two, from: &str, link: &str) -> Vec<HashMap<String, String>> {
            let after: redis::streams::StreamRangeReply = redis::AsyncCommands::xrange(&mut t.s.redis.clone(), crate::presence::EVENTS_KEY, format!("({from}"), "+").await.unwrap();
            after
                .ids
                .iter()
                .filter(|e| e.get::<String>("type").as_deref() == Some("shield_link") && e.get::<String>("link_id").as_deref() == Some(link))
                .map(|e| e.map.iter().map(|(k, v)| (k.clone(), redis::from_redis_value::<String>(v.clone()).unwrap_or_default())).collect())
                .collect()
        }

        fn join_body(link: &str, epk: &[u8; 32]) -> JoinBody {
            JoinBody { link_id: Some(link.to_string()), handle: None, via: 1, epk: B64U.encode(epk) }
        }

        #[tokio::test]
        #[ignore]
        async fn shield_link_i25_the_happy_path_runs_on_two_sessions_of_one_account() {
            let t = two("h", true).await;
            let from = since(&t).await;
            let (epk_c, epk_j) = (epk(), epk());
            let (link, handle, raw) = make(&t, &epk_c).await;
            assert_eq!(handle.len(), 5);
            let ttl0 = pttl(&t, &raw).await;
            assert!(ttl0 > 110_000 && ttl0 <= 120_000, "ttl {ttl0}");

            let theirs = join(State(t.s.clone()), Me(Some(t.other.clone())), t.stranger.clone(), Ok(Json(join_body(&link, &epk_j)))).await;
            let unknown = join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&B64U.encode([7u8; 16]), &epk_j)))).await;
            assert_eq!(status(&theirs), StatusCode::NOT_FOUND);
            assert_eq!(status(&unknown), StatusCode::NOT_FOUND);
            assert_eq!(theirs.unwrap_err().message(), unknown.unwrap_err().message(), "another account's link looks unknown");
            let selfish = join(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Ok(Json(join_body(&link, &epk_j)))).await;
            assert_eq!(status(&selfish), StatusCode::CONFLICT);
            assert_eq!(selfish.unwrap_err().message(), "scan this with your other device");

            let joined = join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&link, &epk_j)))).await.unwrap();
            let joined = json_of(joined).await;
            assert_eq!(joined["giver"]["device"], "Chrome on Windows");

            reveal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone()), Ok(Json(RevealBody { epk: B64U.encode(epk_c) }))).await.unwrap();
            let phone_seal = seal(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Path(link.clone()), Ok(Json(SealBody { iv: B64U.encode([1u8; 12]), ct: B64U.encode([2u8; CT_BYTES]) }))).await;
            assert!([StatusCode::FORBIDDEN, StatusCode::NOT_FOUND].contains(&status(&phone_seal)), "the phone can't seal");
            seal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone()), Ok(Json(SealBody { iv: B64U.encode([1u8; 12]), ct: B64U.encode([2u8; CT_BYTES]) }))).await.unwrap();

            let giver_view = json_of(read(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone())).await.unwrap()).await;
            assert_eq!(giver_view["state"], "sealed");
            assert!(giver_view.get("ct").is_none(), "ct is hidden from the giver");
            assert_eq!(giver_view["peer"]["abroad"], true);
            let phone_view = read(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Path(link.clone())).await.unwrap();
            assert_eq!(phone_view.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()), Some("private, no-store"));
            let phone_view = json_of(phone_view).await;
            assert_eq!(phone_view["ct"], B64U.encode([2u8; CT_BYTES]));
            assert_eq!(phone_view["epk_c"], B64U.encode(epk_c));
            let stranger_view = read(State(t.s.clone()), Me(Some(t.other.clone())), t.stranger.clone(), Path(link.clone())).await;
            assert_eq!(status(&stranger_view), StatusCode::NOT_FOUND);

            let giver_done = done(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone())).await;
            assert_eq!(status(&giver_done), StatusCode::FORBIDDEN);
            done(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Path(link.clone())).await.unwrap();
            assert!(pttl(&t, &raw).await < 0, "done deletes the link");
            let handle_left: Option<String> = redis::cmd("GET").arg(handle_key(&handle)).query_async(&mut t.s.redis.clone()).await.unwrap();
            assert!(handle_left.is_none());
            let after = json_of(read(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone())).await.unwrap()).await;
            assert_eq!(after["state"], "done");

            let seen = frames(&t, &from, &link).await;
            let states: Vec<&str> = seen.iter().map(|f| f["state"].as_str()).collect();
            assert_eq!(states, ["joined", "revealed", "sealed", "done"]);
            assert!(seen.iter().all(|f| f.get("name") == Some(&t.me.name)), "frames go to the account's own sockets");
            assert!(seen.iter().all(|f| !f.contains_key("ct") && !f.contains_key("iv") && !f.values().any(|v| v.contains(&B64U.encode([2u8; CT_BYTES])))), "no frame carries ct");
            let notes: Vec<String> = sqlx::query_scalar("SELECT text FROM notifications WHERE user_id = $1 AND kind = 'shield'").bind(t.me.id).fetch_all(&t.s.db).await.unwrap();
            assert_eq!(notes, vec!["phone unlocked private messages · Safari on iPhone · FR".to_string()]);
            t.drop().await;
        }

        #[tokio::test]
        #[ignore]
        async fn shield_link_i26_single_use_expiry_commit_and_mismatch() {
            let t = two("s", true).await;
            let from = since(&t).await;
            let (epk_c, epk_j) = (epk(), epk());
            let (link, handle, raw) = make(&t, &epk_c).await;
            let by_code = JoinBody { link_id: None, handle: Some(handle.to_lowercase()), via: 2, epk: B64U.encode(epk_j) };
            join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(by_code))).await.unwrap();
            let ttl1 = pttl(&t, &raw).await;
            let before = fields(&t.s, &hex(&raw)).await.unwrap();
            let again = join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&link, &epk())))).await;
            assert_eq!(status(&again), StatusCode::CONFLICT);
            assert_eq!(again.unwrap_err().message(), "already used");
            assert_eq!(fields(&t.s, &hex(&raw)).await.unwrap(), before, "a second join changes nothing");
            reveal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone()), Ok(Json(RevealBody { epk: B64U.encode(epk_c) }))).await.unwrap();
            let ttl2 = pttl(&t, &raw).await;
            assert!(ttl2 <= ttl1 && ttl1 <= 120_000, "the ttl is never extended: {ttl1} then {ttl2}");
            let view = json_of(read(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link.clone())).await.unwrap()).await;
            assert_eq!(view["via"], 2);

            let (epk_c2, _) = (epk(), ());
            let (link2, _, raw2) = make(&t, &epk_c2).await;
            assert!(pttl(&t, &raw).await < 0, "a new link cancels the old one");
            join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&link2, &epk_j)))).await.unwrap();
            let wrong = reveal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link2.clone()), Ok(Json(RevealBody { epk: B64U.encode(epk()) }))).await;
            assert_eq!(status(&wrong), StatusCode::CONFLICT);
            assert!(pttl(&t, &raw2).await < 0, "a wrong epk kills the link");
            let gone = json_of(read(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Path(link2.clone())).await.unwrap()).await;
            assert_eq!(gone["state"], "gone");

            let epk_c3 = epk();
            let (link3, _, raw3) = make(&t, &epk_c3).await;
            join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&link3, &epk_j)))).await.unwrap();
            reveal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link3.clone()), Ok(Json(RevealBody { epk: B64U.encode(epk_c3) }))).await.unwrap();
            stop(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link3.clone()), Bytes::from_static(br#"{"reason":"mismatch"}"#)).await.unwrap();
            assert!(pttl(&t, &raw3).await < 0);
            for h in [&t.giver, &t.phone] {
                let seen = json_of(read(State(t.s.clone()), Me(Some(t.me.clone())), h.clone(), Path(link3.clone())).await.unwrap()).await;
                assert_eq!((seen["state"].as_str(), seen["reason"].as_str()), (Some("gone"), Some("mismatch")));
            }
            let theirs = read(State(t.s.clone()), Me(Some(t.other.clone())), t.stranger.clone(), Path(link3.clone())).await;
            assert_eq!(status(&theirs), StatusCode::NOT_FOUND, "a tombstone is the account's own");

            let epk_c4 = epk();
            let (link4, _, raw4) = make(&t, &epk_c4).await;
            let early = seal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link4.clone()), Ok(Json(SealBody { iv: B64U.encode([1u8; 12]), ct: B64U.encode([2u8; CT_BYTES]) }))).await;
            assert_eq!(status(&early), StatusCode::CONFLICT, "no seal before reveal");
            let from_phone = commit(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Path(link4.clone()), Ok(Json(CommitBody { commit: B64U.encode([0u8; 32]) }))).await;
            assert_eq!(status(&from_phone), StatusCode::FORBIDDEN, "only the giver commits");
            for _ in 2..MAX_FAILS {
                let _ = reveal(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link4.clone()), Ok(Json(RevealBody { epk: B64U.encode(epk_c4) }))).await;
            }
            assert!(pttl(&t, &raw4).await < 0, "three out-of-order calls kill the link");

            let (link5, _, raw5) = make(&t, &epk()).await;
            let () = redis::cmd("PEXPIRE").arg(link_key(&hex(&raw5))).arg(1).query_async(&mut t.s.redis.clone()).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let late = read(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Path(link5.clone())).await;
            assert_eq!(status(&late), StatusCode::NOT_FOUND);
            assert_eq!(late.unwrap_err().message(), EXPIRED);

            let seen = frames(&t, &from, &link3).await;
            assert_eq!(seen.iter().map(|f| f["state"].as_str()).collect::<Vec<_>>(), ["joined", "revealed", "gone"]);
            assert_eq!(seen.last().unwrap()["reason"], "mismatch");
            t.drop().await;
        }

        #[tokio::test]
        #[ignore]
        async fn shield_link_flags_off_is_a_404_and_buckets_say_429() {
            let off = two("o", false).await;
            let r = create(State(off.s.clone()), Me(Some(off.me.clone())), off.giver.clone(), Ok(Json(CreateBody { commit: Some(B64U.encode([0u8; 32])) }))).await;
            assert_eq!(status(&r), StatusCode::NOT_FOUND);
            let r = read(State(off.s.clone()), Me(Some(off.me.clone())), off.giver.clone(), Path(B64U.encode([1u8; 16]))).await;
            assert_eq!(status(&r), StatusCode::NOT_FOUND);
            off.drop().await;

            let t = two("r", true).await;
            let mut limited = None;
            for _ in 0..=CREATES_PER_TEN_MIN {
                let r = create(State(t.s.clone()), Me(Some(t.me.clone())), t.giver.clone(), Ok(Json(CreateBody { commit: Some(B64U.encode([0u8; 32])) }))).await;
                if status(&r) == StatusCode::TOO_MANY_REQUESTS {
                    limited = r.err();
                }
            }
            let limited = limited.expect("the create bucket never said 429").into_response();
            assert!(limited.headers().get(header::RETRY_AFTER).is_some());
            assert!(json_of(limited).await.get("retry_after").is_some());
            let mut joins = None;
            for _ in 0..=JOINS_PER_TEN_MIN {
                let r = join(State(t.s.clone()), Me(Some(t.me.clone())), t.phone.clone(), Ok(Json(join_body(&B64U.encode([3u8; 16]), &epk())))).await;
                if status(&r) == StatusCode::TOO_MANY_REQUESTS {
                    joins = Some(());
                }
            }
            assert!(joins.is_some(), "the join bucket never said 429");
            t.drop().await;
        }
    }
}
