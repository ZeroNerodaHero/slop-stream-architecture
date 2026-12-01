use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::Mutex;

use crate::fleet_sign::{self, Nonces, Signed};

const STATE_FILE: &str = "fleet.json";
const CHECK_EVERY: Duration = Duration::from_secs(2);
const SYNC_EVERY: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const CADDY_TIMEOUT: Duration = Duration::from_secs(5);
const SERVERS: &str = "/config/apps/http/servers";
pub(crate) const DOWN_AFTER: u32 = 3;
pub(crate) const UP_AFTER: u32 = 2;
const MAX_BODY: usize = 16 * 1024;
const PIN_TTL_SECS: u64 = 30;
pub(crate) const REREGISTER_EVERY: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug)]
pub(crate) struct Svc {
    pub(crate) name: &'static str,
    pub(crate) port: u16,
    pub(crate) check_port: u16,
    pub(crate) health: &'static str,
    pub(crate) local: &'static [&'static str],
    pub(crate) trusted: bool,
    pub(crate) realtime: bool,
}

pub(crate) const SERVICES: &[Svc] = &[
    Svc { name: "api", port: 4000, check_port: 4000, health: "/api/health", local: &["api:4000"], trusted: true, realtime: false },
    Svc { name: "chat", port: 4100, check_port: 4100, health: "/health", local: &["chat:4100"], trusted: true, realtime: true },
    Svc { name: "events", port: 4101, check_port: 4101, health: "/health", local: &["events:4100"], trusted: true, realtime: true },
    Svc { name: "home", port: 4102, check_port: 4102, health: "/health", local: &["home:4100"], trusted: true, realtime: false },
    Svc { name: "relay", port: 8889, check_port: 9300, health: "/health", local: &["relay:8889"], trusted: true, realtime: false },
    Svc { name: "agent", port: 4300, check_port: 4300, health: "/health", local: &[], trusted: false, realtime: false },
];

pub(crate) fn svc(name: &str) -> Option<Svc> {
    SERVICES.iter().copied().find(|s| s.name == name)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Node {
    pub(crate) name: String,
    pub(crate) ip: String,
    pub(crate) trusted: bool,
    pub(crate) priority: u16,
}

pub(crate) const NODE_PRIORITY: u16 = 200;
pub(crate) const HUB_PRIORITY: u16 = 100;
pub(crate) const MAX_PRIORITY: u16 = 999;
pub(crate) const HUB_UPSTREAM: &str = "@hub";

fn priority(field: Option<&&str>) -> u16 {
    field.and_then(|p| p.trim().parse().ok()).filter(|p| (1..=MAX_PRIORITY).contains(p) && *p != HUB_PRIORITY).unwrap_or(NODE_PRIORITY)
}

pub(crate) fn parse_registry(text: &str) -> Vec<Node> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f.len() >= 4 && !f[0].is_empty()).then(|| Node { name: f[0].to_owned(), ip: f[1].to_owned(), trusted: f[3] == "yes", priority: priority(f.get(6)) })
        })
        .collect()
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum NodeState {
    #[default]
    Unknown,
    Online,
    OfflineExpected,
    Unreachable,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub(crate) struct Check {
    pub(crate) healthy: bool,
    pub(crate) fails: u32,
    pub(crate) passes: u32,
    pub(crate) last_ok: Option<i64>,
    pub(crate) since: Option<i64>,
    pub(crate) build: Option<String>,
}

pub(crate) struct Probe {
    pub(crate) ok: bool,
    pub(crate) build: Option<String>,
}

pub(crate) fn read_probe(status: u16, body: &str) -> Probe {
    let v: Option<Value> = serde_json::from_str(body).ok();
    let field = |k: &str| v.as_ref().and_then(|v| v.get(k));
    let not_false = |k: &str| field(k).and_then(Value::as_bool) != Some(false);
    let build = field("build").and_then(Value::as_str).filter(|b| !b.is_empty() && b.len() <= 64).map(str::to_owned);
    Probe { ok: (200..300).contains(&status) && not_false("ok") && not_false("pages"), build }
}

pub(crate) fn stale_builds(info: &NodeInfo, hub_build: &str) -> BTreeMap<String, String> {
    if hub_build.is_empty() || hub_build == "dev" {
        return BTreeMap::new();
    }
    std::iter::once(("agent", &info.agent))
        .chain(info.checks.iter().map(|(k, c)| (k.as_str(), c)))
        .filter_map(|(k, c)| c.build.as_deref().filter(|b| *b != hub_build).map(|b| (k.to_owned(), b.to_owned())))
        .collect()
}

impl Check {
    pub(crate) fn observe(&mut self, ok: bool, now: i64) -> bool {
        let was = self.healthy;
        if ok {
            self.passes += 1;
            self.fails = 0;
            self.last_ok = Some(now);
            if !self.healthy && self.passes >= UP_AFTER {
                self.healthy = true;
            }
        } else {
            self.fails += 1;
            self.passes = 0;
            if self.healthy && self.fails >= DOWN_AFTER {
                self.healthy = false;
            }
        }
        if was != self.healthy {
            self.since = Some(now);
        }
        was != self.healthy
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub(crate) struct NodeInfo {
    pub(crate) services: BTreeSet<String>,
    pub(crate) checks: BTreeMap<String, Check>,
    pub(crate) off: bool,
    pub(crate) agent: Check,
    #[serde(skip)]
    pub(crate) relay: Option<RelayLoad>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct RelayLoad {
    pub(crate) upload_bps: f64,
    pub(crate) forwarded_bps: f64,
    pub(crate) at: i64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Fleet {
    pub(crate) nodes: BTreeMap<String, NodeInfo>,
}

impl Fleet {
    pub(crate) fn state(&self, name: &str) -> NodeState {
        match self.nodes.get(name) {
            None => NodeState::Unknown,
            Some(n) if n.off => NodeState::OfflineExpected,
            Some(n) if n.agent.healthy => NodeState::Online,
            Some(n) if n.agent.last_ok.is_none() && n.agent.fails < DOWN_AFTER => NodeState::Unknown,
            Some(_) => NodeState::Unreachable,
        }
    }

    pub(crate) fn upstreams(&self, registry: &[Node], scale_realtime: bool, relay_forward: Option<&str>) -> BTreeMap<&'static str, Vec<String>> {
        let mut out: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        for s in SERVICES.iter().filter(|s| !s.local.is_empty()) {
            if s.realtime && !scale_realtime {
                continue;
            }
            if s.name == "relay" {
                if let Some(fwd) = relay_forward {
                    if let Some(node) = registry.iter().find(|n| n.name == fwd && n.trusted) {
                        out.insert(s.name, vec![format!("{}:{}", node.ip, s.port)]);
                    }
                    continue;
                }
            }
            let mut ups: Vec<(u16, String)> = Vec::new();
            for node in registry {
                let Some(info) = self.nodes.get(&node.name) else { continue };
                if info.off || !info.services.contains(s.name) || (s.trusted && !node.trusted) {
                    continue;
                }
                if info.checks.get(s.name).is_some_and(|c| c.healthy) {
                    ups.push((node.priority, format!("{}:{}", node.ip, s.port)));
                }
            }
            if ups.is_empty() {
                continue;
            }
            ups.push((HUB_PRIORITY, HUB_UPSTREAM.to_owned()));
            ups.sort_by_key(|(p, _)| *p);
            out.insert(s.name, ups.into_iter().map(|(_, d)| d).collect());
        }
        out
    }
}

pub(crate) fn allowed(node: &Node, services: &[String]) -> Result<BTreeSet<String>, String> {
    let mut out = BTreeSet::new();
    for name in services {
        let s = svc(name).ok_or_else(|| format!("fleet doesn't route '{name}'"))?;
        if s.trusted && !node.trusted {
            return Err(format!("{name} only runs on trusted nodes"));
        }
        out.insert(s.name.to_owned());
    }
    Ok(out)
}

pub(crate) struct Config {
    pub(crate) dir: PathBuf,
    data: PathBuf,
    legacy: Option<PathBuf>,
    port: u16,
    caddy: Option<String>,
    scale_realtime: bool,
    check_source: bool,
    ops_token: Option<String>,
    pub(crate) targets_token: Option<String>,
    pub(crate) pages: PathBuf,
    pub(crate) ctl_port: u16,
    pub(crate) build: String,
}

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) cfg: Arc<Config>,
    pub(crate) fleet: Arc<Mutex<Fleet>>,
    nonces: Arc<Nonces>,
    pub(crate) http: reqwest::Client,
    pub(crate) ctl_http: reqwest::Client,
    redis: Option<redis::aio::ConnectionManager>,
    kick: Arc<tokio::sync::Notify>,
    pub(crate) gate: Arc<crate::fleet_gate::Gate>,
    pub(crate) db: Option<sqlx::PgPool>,
    pub(crate) admins: Vec<String>,
    ready: Arc<AtomicBool>,
    saving: Arc<AtomicBool>,
    save_lock: Arc<Mutex<()>>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

static REGISTRY_FAILING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn registry(dir: &Path) -> Result<Vec<Node>, Response> {
    let path = dir.join("registry.tsv");
    match std::fs::read_to_string(&path) {
        Ok(t) => {
            if REGISTRY_FAILING.swap(false, std::sync::atomic::Ordering::Relaxed) {
                log::info!("fleet: {} reads again", path.display());
            }
            Ok(parse_registry(&t))
        }
        Err(e) => {
            if !REGISTRY_FAILING.swap(true, std::sync::atomic::Ordering::Relaxed) {
                log::error!("fleet: can't read {}: {e}. answering 503 and keeping routes as they are", path.display());
            }
            Err(refuse(StatusCode::SERVICE_UNAVAILABLE, "the registry can't be read right now"))
        }
    }
}

pub(crate) fn node_name_ok(name: &str) -> bool {
    (1..=31).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && !name.starts_with('-')
}

pub(crate) fn relay_forward(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("relay-forward")).ok()?;
    let name = text.split_whitespace().next()?;
    node_name_ok(name).then(|| name.to_owned())
}

pub(crate) fn node_file(dir: &Path, name: &str, file: &str) -> Option<String> {
    if !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') || name.is_empty() {
        return None;
    }
    std::fs::read_to_string(dir.join("nodes").join(name).join(file)).ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

pub(crate) fn load(data: &Path) -> Fleet {
    let path = data.join(STATE_FILE);
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            log::warn!("fleet: no {} yet, so no node is registered until each one sends its registration again (within {}s)", path.display(), REREGISTER_EVERY.as_secs());
            return Fleet::default();
        }
        Err(e) => {
            log::error!("fleet: can't read {}: {e}. starting with no registrations; nodes send theirs again within {}s", path.display(), REREGISTER_EVERY.as_secs());
            return Fleet::default();
        }
    };
    match serde_json::from_slice::<Fleet>(&bytes) {
        Ok(f) => {
            log::info!("fleet: {} node(s) back from {}", f.nodes.len(), path.display());
            f
        }
        Err(e) => {
            let bad = data.join(format!("{STATE_FILE}.bad"));
            let kept = match std::fs::write(&bad, &bytes) {
                Ok(()) => format!("kept it as {}", bad.display()),
                Err(w) => format!("couldn't keep a copy ({w})"),
            };
            log::error!("fleet: {} doesn't parse ({e}). {kept}. starting with no registrations; nodes send theirs again within {}s", path.display(), REREGISTER_EVERY.as_secs());
            Fleet::default()
        }
    }
}

pub(crate) fn write_state(data: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = data.join(format!("{STATE_FILE}.tmp"));
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(body)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, data.join(STATE_FILE))
}

pub(crate) fn adopt(legacy: &Path, data: &Path) {
    if legacy == data || !legacy.is_dir() {
        return;
    }
    let from = legacy.join(STATE_FILE);
    let to = data.join(STATE_FILE);
    if !to.exists() && from.is_file() {
        match std::fs::copy(&from, &to) {
            Ok(_) => log::info!("fleet: took {} over from {}", STATE_FILE, legacy.display()),
            Err(e) => log::error!("fleet: can't copy {} to {}: {e}", from.display(), to.display()),
        }
    }
    let Ok(entries) = std::fs::read_dir(legacy.join("totp")) else { return };
    let dir = data.join("totp");
    for e in entries.flatten() {
        let dest = dir.join(e.file_name());
        if dest.exists() || !e.path().is_file() {
            continue;
        }
        let copied = std::fs::create_dir_all(&dir).and_then(|_| std::fs::copy(e.path(), &dest)).and_then(|_| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600))
        });
        match copied {
            Ok(()) => log::info!("fleet: took the fleet page's 2fa for {} over from {}", e.file_name().to_string_lossy(), legacy.display()),
            Err(err) => log::error!("fleet: can't copy {}: {err}", e.path().display()),
        }
    }
}

async fn save(app: &App) {
    let _held = app.save_lock.lock().await;
    let body = {
        let f = app.fleet.lock().await;
        serde_json::to_vec_pretty(&*f).unwrap_or_default()
    };
    let data = app.cfg.data.clone();
    let res = tokio::task::spawn_blocking(move || write_state(&data, &body)).await.unwrap_or_else(|e| Err(std::io::Error::other(e.to_string())));
    let path = app.cfg.data.join(STATE_FILE);
    match res {
        Ok(()) => {
            if !app.saving.swap(true, Ordering::Relaxed) {
                log::info!("fleet: {} is written again", path.display());
            }
        }
        Err(e) => {
            if app.saving.swap(false, Ordering::Relaxed) {
                log::error!("fleet: can't write {}: {e}. registrations and drains won't survive a fleet restart until this is fixed", path.display());
            }
        }
    }
}

fn refuse(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

async fn signed_node(app: &App, method: &Method, uri: &Uri, headers: &HeaderMap, peer: SocketAddr, body: &[u8]) -> Result<Node, Response> {
    let Some((name, ts, nonce, sig)) = fleet_sign::from_headers(headers) else {
        return Err(refuse(StatusCode::UNAUTHORIZED, "unsigned"));
    };
    let reg = registry(&app.cfg.dir)?;
    let node = reg.into_iter().find(|n| n.name == name).ok_or_else(|| refuse(StatusCode::UNAUTHORIZED, "unknown node"))?;
    if app.cfg.check_source && peer.ip().to_string() != node.ip {
        return Err(refuse(StatusCode::FORBIDDEN, "wrong source address for that node"));
    }
    let secret = node_file(&app.cfg.dir, &node.name, "secret").ok_or_else(|| refuse(StatusCode::UNAUTHORIZED, "no secret for that node"))?;
    let path = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    fleet_sign::verify(secret.as_bytes(), &node.name, method.as_str(), path, Signed { ts: &ts, nonce: &nonce, sig: &sig }, body, now(), &app.nonces)
        .map_err(|r| refuse(StatusCode::UNAUTHORIZED, r.text()))?;
    Ok(node)
}

#[derive(Deserialize)]
struct Services {
    #[serde(default)]
    services: Vec<String>,
}

async fn register(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    let Ok(req) = serde_json::from_slice::<Services>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    let services = match allowed(&node, &req.services) {
        Ok(s) => s,
        Err(e) => return refuse(StatusCode::FORBIDDEN, &e),
    };
    let changed = {
        let mut f = app.fleet.lock().await;
        let info = f.nodes.entry(node.name.clone()).or_default();
        let changed = info.off || info.services != services;
        info.off = false;
        info.checks.retain(|k, _| services.contains(k));
        info.services = services.clone();
        changed
    };
    if changed {
        save(&app).await;
        app.kick.notify_one();
        log::info!("{} registered {:?}", node.name, services);
    }
    Json(json!({ "ok": true, "services": services })).into_response()
}

async fn hello(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    let f = app.fleet.lock().await;
    let info = f.nodes.get(&node.name);
    let services = info.map(|i| i.services.clone()).unwrap_or_default();
    Json(json!({ "ok": true, "services": services, "off": info.is_some_and(|i| i.off), "every_secs": REREGISTER_EVERY.as_secs() })).into_response()
}

async fn deregister(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    let Ok(req) = serde_json::from_slice::<Services>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    let left = {
        let mut f = app.fleet.lock().await;
        let info = f.nodes.entry(node.name.clone()).or_default();
        for s in &req.services {
            info.services.remove(s);
            info.checks.remove(s);
        }
        info.services.clone()
    };
    save(&app).await;
    sync_caddy(&app).await;
    log::info!("{} deregistered {:?}", node.name, req.services);
    Json(json!({ "ok": true, "services": left })).into_response()
}

async fn off(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    {
        let mut f = app.fleet.lock().await;
        let info = f.nodes.entry(node.name.clone()).or_default();
        info.off = true;
        info.services.clear();
        info.checks.clear();
    }
    save(&app).await;
    sync_caddy(&app).await;
    Json(json!({ "ok": true, "state": "offline-expected" })).into_response()
}

#[derive(Deserialize)]
struct RelayReport {
    upload_bps: f64,
    forwarded_bps: f64,
}

async fn relay_load(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    let Ok(r) = serde_json::from_slice::<RelayReport>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    if !r.upload_bps.is_finite() || !r.forwarded_bps.is_finite() {
        return refuse(StatusCode::BAD_REQUEST, "bad numbers");
    }
    let mut f = app.fleet.lock().await;
    f.nodes.entry(node.name).or_default().relay = Some(RelayLoad { upload_bps: r.upload_bps.max(0.0), forwarded_bps: r.forwarded_bps.max(0.0), at: now() });
    Json(json!({ "ok": true })).into_response()
}

pub(crate) fn pick_relay(fleet: &Fleet, now: i64) -> Option<String> {
    fleet
        .nodes
        .iter()
        .filter(|(_, n)| !n.off && n.agent.healthy)
        .filter_map(|(name, n)| n.relay.filter(|r| now - r.at <= PIN_TTL_SECS as i64).map(|r| (name, r.upload_bps - r.forwarded_bps)))
        .filter(|(_, spare)| *spare > 0.0)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(name, _)| name.clone())
}

pub(crate) fn hub_authorized(app: &App, headers: &HeaderMap) -> bool {
    bearer_is(app.cfg.ops_token.as_deref(), headers)
}

pub(crate) fn targets_authorized(app: &App, headers: &HeaderMap) -> bool {
    match (app.cfg.targets_token.as_deref(), app.cfg.ops_token.as_deref()) {
        (Some(t), Some(o)) if t == o => false,
        (t, _) => bearer_is(t, headers),
    }
}

fn bearer_is(want: Option<&str>, headers: &HeaderMap) -> bool {
    let Some(want) = want else { return false };
    let got = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
    crate::fleet_sign::hex(&sha2_digest(got)) == crate::fleet_sign::hex(&sha2_digest(want))
}

fn sha2_digest(s: &str) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(s.as_bytes()).into()
}

#[derive(Deserialize)]
struct PinReq {
    room: String,
}

async fn pin(State(app): State<App>, headers: HeaderMap, Json(req): Json<PinReq>) -> Response {
    if !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's OPS_TOKEN");
    }
    if req.room.is_empty() || req.room.len() > 128 {
        return refuse(StatusCode::BAD_REQUEST, "bad room");
    }
    let Some(mut redis) = app.redis.clone() else { return refuse(StatusCode::SERVICE_UNAVAILABLE, "no redis") };
    let key = format!("fleet:room:{}:relay", req.room);
    let current: Option<String> = redis::cmd("GET").arg(&key).query_async(&mut redis).await.unwrap_or(None);
    let fleet = app.fleet.lock().await;
    let alive = |n: &str| fleet.nodes.get(n).is_some_and(|i| !i.off && i.agent.healthy && i.relay.is_some_and(|r| now() - r.at <= PIN_TTL_SECS as i64));
    let relay = match current.filter(|c| alive(c)) {
        Some(c) => c,
        None => match pick_relay(&fleet, now()) {
            Some(r) => r,
            None => return Json(json!({ "relay": null, "reason": "no healthy relay node: use the hub's video" })).into_response(),
        },
    };
    drop(fleet);
    let _: Result<(), _> = redis::cmd("SET").arg(&key).arg(&relay).arg("EX").arg(PIN_TTL_SECS).query_async(&mut redis).await;
    Json(json!({ "relay": relay, "ttl_secs": PIN_TTL_SECS })).into_response()
}

async fn routes_view(State(app): State<App>, headers: HeaderMap) -> Response {
    if !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's OPS_TOKEN");
    }
    let reg = match registry(&app.cfg.dir) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let forward = relay_forward(&app.cfg.dir);
    let f = app.fleet.lock().await;
    let nodes: Vec<Value> = reg
        .iter()
        .map(|n| {
            let info = f.nodes.get(&n.name).cloned().unwrap_or_default();
            let stale = stale_builds(&info, &app.cfg.build);
            json!({ "name": n.name, "ip": n.ip, "trusted": n.trusted, "priority": n.priority, "behind_hub": n.priority > HUB_PRIORITY, "state": f.state(&n.name), "services": info.services, "checks": info.checks, "agent_build": info.agent.build, "stale": !stale.is_empty(), "stale_builds": stale })
        })
        .collect();
    Json(json!({ "build": app.cfg.build, "nodes": nodes, "relay_forward": forward, "ready": app.ready.load(Ordering::Relaxed), "saving": app.saving.load(Ordering::Relaxed), "upstreams": f.upstreams(&reg, app.cfg.scale_realtime, forward.as_deref()) })).into_response()
}

async fn probe(http: &reqwest::Client, url: &str, token: Option<&str>) -> Probe {
    let mut req = http.get(url);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    match req.send().await {
        Ok(r) => {
            let status = r.status().as_u16();
            let body = r.text().await.unwrap_or_default();
            read_probe(status, &body)
        }
        Err(_) => Probe { ok: false, build: None },
    }
}

async fn check_once(app: &App) -> bool {
    let Ok(reg) = registry(&app.cfg.dir) else { return false };
    let names: BTreeSet<String> = reg.iter().map(|n| n.name.clone()).collect();
    let jobs: Vec<(String, String, String, Option<String>)> = {
        let mut f = app.fleet.lock().await;
        f.nodes.retain(|k, _| names.contains(k));
        let mut jobs = Vec::new();
        for n in &reg {
            let info = f.nodes.entry(n.name.clone()).or_default();
            jobs.push((n.name.clone(), "@agent".to_owned(), format!("http://{}:4300/health", n.ip), node_file(&app.cfg.dir, &n.name, "ops_token")));
            if info.off {
                continue;
            }
            for s in info.services.iter().filter_map(|s| svc(s)).filter(|s| s.name != "agent") {
                jobs.push((n.name.clone(), s.name.to_owned(), format!("http://{}:{}{}", n.ip, s.check_port, s.health), None));
            }
        }
        jobs
    };
    let mut set = tokio::task::JoinSet::new();
    for (node, what, url, token) in jobs {
        let http = app.http.clone();
        set.spawn(async move {
            let p = probe(&http, &url, token.as_deref()).await;
            (node, what, p)
        });
    }
    let mut changed = false;
    let t = now();
    while let Some(Ok((node, what, p))) = set.join_next().await {
        let ok = p.ok;
        let mut f = app.fleet.lock().await;
        let Some(info) = f.nodes.get_mut(&node) else { continue };
        let check = if what == "@agent" { &mut info.agent } else { info.checks.entry(what.clone()).or_default() };
        if p.build.is_some() && p.build != check.build {
            check.build = p.build;
            changed = true;
        }
        let flipped = check.observe(ok, t);
        if flipped {
            changed = true;
            log::info!("{node} {what} {}", if ok { "up" } else { "down" });
        }
    }
    if changed {
        save(app).await;
        app.kick.notify_one();
    }
    true
}

async fn check_loop(app: App) {
    let mut tick = tokio::time::interval(CHECK_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        if check_once(&app).await && !app.ready.swap(true, Ordering::Relaxed) {
            log::info!("fleet: first check round done, routing caddy from now on");
            app.kick.notify_one();
        }
    }
}

pub(crate) fn health_checks(svc: &Svc) -> Value {
    let mut active = json!({ "uri": svc.health, "interval": 5_000_000_000u64, "timeout": 2_000_000_000u64 });
    if svc.check_port != svc.port {
        active["port"] = json!(svc.check_port);
    }
    json!({
        "active": active,
        "passive": { "fail_duration": 30_000_000_000u64, "max_fails": 3 }
    })
}

pub(crate) fn load_balancing() -> Value {
    json!({ "selection_policy": { "policy": "first" }, "try_duration": 2_000_000_000u64, "try_interval": 250_000_000u64 })
}

pub(crate) fn plan_caddy(servers: &Value, want: &BTreeMap<&'static str, Vec<String>>, ips: &[String]) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    walk(servers, String::new(), want, ips, &mut out);
    out
}

pub(crate) fn route_of(dials: &[&str], ips: &[String]) -> Option<Svc> {
    let routed = || SERVICES.iter().filter(|s| !s.local.is_empty());
    routed()
        .find(|s| dials.iter().any(|d| s.local.contains(d)))
        .or_else(|| routed().find(|s| dials.iter().any(|d| d.rsplit_once(':').is_some_and(|(ip, port)| port == s.port.to_string() && ips.iter().any(|i| i == ip)))))
        .copied()
}

fn walk(v: &Value, path: String, want: &BTreeMap<&'static str, Vec<String>>, ips: &[String], out: &mut Vec<(String, Value)>) {
    match v {
        Value::Object(map) => {
            if map.get("handler").and_then(Value::as_str) == Some("reverse_proxy") {
                if let Some(ups) = map.get("upstreams").and_then(Value::as_array) {
                    let dials: Vec<&str> = ups.iter().filter_map(|u| u.get("dial").and_then(Value::as_str)).collect();
                    if let Some(s) = route_of(&dials, ips) {
                        let hub = s.local[0];
                        let next: Vec<Value> = match want.get(s.name) {
                            Some(list) if !list.is_empty() => list.iter().map(|d| json!({ "dial": if d == HUB_UPSTREAM { hub } else { d.as_str() } })).collect(),
                            _ => vec![json!({ "dial": hub })],
                        };
                        if ups != &next {
                            out.push((format!("{path}/upstreams"), Value::Array(next.clone())));
                        }
                        let checks = health_checks(&s);
                        if next.len() > 1 && map.get("health_checks") != Some(&checks) {
                            out.push((format!("{path}/health_checks"), checks));
                        }
                        let lb = load_balancing();
                        if next.len() > 1 && map.get("load_balancing") != Some(&lb) {
                            out.push((format!("{path}/load_balancing"), lb));
                        }
                    }
                }
            }
            for (k, child) in map {
                walk(child, format!("{path}/{}", k.replace('~', "~0").replace('/', "~1")), want, ips, out);
            }
        }
        Value::Array(items) => {
            for (i, child) in items.iter().enumerate() {
                walk(child, format!("{path}/{i}"), want, ips, out);
            }
        }
        _ => {}
    }
}

async fn sync_caddy(app: &App) {
    let Some(sock) = app.cfg.caddy.as_deref() else { return };
    if !app.ready.load(Ordering::Relaxed) {
        return;
    }
    let Ok(reg) = registry(&app.cfg.dir) else { return };
    let forward = relay_forward(&app.cfg.dir);
    let want = {
        let f = app.fleet.lock().await;
        f.upstreams(&reg, app.cfg.scale_realtime, forward.as_deref())
    };
    let (servers, etag) = match crate::unix_http::request_with(sock, "GET", SERVERS, None, &[], CADDY_TIMEOUT).await {
        Ok((200, headers, body)) => (serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null), headers.into_iter().find(|(k, _)| k == "etag").map(|(_, v)| v)),
        Ok((code, _, _)) => return log::warn!("caddy admin answered {code}"),
        Err(e) => return log::warn!("caddy admin: {e}"),
    };
    let ips: Vec<String> = reg.iter().map(|n| n.ip.clone()).collect();
    let plan = plan_caddy(&servers, &want, &ips);
    let Some(next) = apply_plan(&servers, &plan) else { return };
    let body = serde_json::to_vec(&next).unwrap_or_default();
    let if_match: Vec<(&str, &str)> = etag.as_deref().map(|e| ("If-Match", e)).into_iter().collect();
    match crate::unix_http::request_with(sock, "PATCH", SERVERS, Some(&body), &if_match, CADDY_TIMEOUT).await {
        Ok((200, _, _)) => {
            for (path, value) in &plan {
                log::info!("caddy {SERVERS}{path} = {value}");
            }
        }
        Ok((412, _, _)) => {
            log::info!("caddy's config changed while fleet planned its push, planning again");
            app.kick.notify_one();
        }
        Ok((code, _, b)) => log::warn!("caddy PATCH {SERVERS}: {code} {}", String::from_utf8_lossy(&b).chars().take(200).collect::<String>()),
        Err(e) => log::warn!("caddy PATCH {SERVERS}: {e}"),
    }
}

pub(crate) fn apply_plan(servers: &Value, plan: &[(String, Value)]) -> Option<Value> {
    if plan.is_empty() {
        return None;
    }
    let mut next = servers.clone();
    for (path, value) in plan {
        let (parent, key) = path.rsplit_once('/')?;
        let key = key.replace("~1", "/").replace("~0", "~");
        next.pointer_mut(parent)?.as_object_mut()?.insert(key, value.clone());
    }
    Some(next)
}

async fn sync_loop(app: App) {
    loop {
        sync_caddy(&app).await;
        tokio::select! {
            _ = tokio::time::sleep(SYNC_EVERY) => {}
            _ = app.kick.notified() => {}
        }
    }
}

async fn own_health(State(app): State<App>) -> Response {
    Json(json!({ "ok": true, "build": app.cfg.build })).into_response()
}

fn config() -> Config {
    let get = |k: &str| env::var(k).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    Config {
        dir: PathBuf::from(get("FLEET_DIR").unwrap_or_else(|| "/fleet".into())),
        data: PathBuf::from(get("DATA_DIR").unwrap_or_else(|| "/data".into())),
        legacy: get("LEGACY_DATA_DIR").map(PathBuf::from),
        port: get("PORT").and_then(|p| p.parse().ok()).unwrap_or(4400),
        caddy: get("CADDY_ADMIN_SOCKET"),
        scale_realtime: get("FLEET_SCALE_REALTIME").as_deref() == Some("1"),
        check_source: get("FLEET_CHECK_SOURCE").as_deref() != Some("0"),
        ops_token: get("OPS_TOKEN"),
        targets_token: get("TARGETS_TOKEN"),
        pages: PathBuf::from(get("PAGES_DIR").unwrap_or_else(|| "/pages".into())),
        ctl_port: get("CTL_PORT").and_then(|p| p.parse().ok()).unwrap_or(crate::fleet_ui::CTL_PORT),
        build: get("BUILD").unwrap_or_else(|| "dev".into()),
    }
}

fn list(v: Option<String>, default: &str) -> Vec<String> {
    v.unwrap_or_else(|| default.to_owned()).split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect()
}

fn gate(data: &Path) -> crate::fleet_gate::Gate {
    let get = |k: &str| env::var(k).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    crate::fleet_gate::Gate::new(
        list(get("FLEET_HOSTS"), "10.66.0.1:4400"),
        list(get("FLEET_ORIGINS"), "http://10.66.0.1:4400"),
        get("FLEET_COOKIE_SECURE").as_deref() == Some("1"),
        data.join("totp"),
    )
}

pub async fn totp_setup(name: &str) -> anyhow::Result<()> {
    let name = name.trim().to_lowercase();
    let data = PathBuf::from(env::var("DATA_DIR").unwrap_or_else(|_| "/data".into()));
    let url = crate::fleet_gate::write_totp(&data.join("totp"), &name)?;
    println!("{name}: add this to an authenticator app (it replaces any older one):");
    println!("{url}");
    println!("this is the only time it is shown.");
    Ok(())
}

fn router(app: App) -> Router {
    Router::new()
        .route("/health", get(own_health))
        .route("/node/register", post(register))
        .route("/node/hello", post(hello))
        .route("/node/deregister", post(deregister))
        .route("/node/off", post(off))
        .route("/node/relay", post(relay_load))
        .route("/pin", post(pin))
        .route("/routes", get(routes_view))
        .merge(crate::fleet_ui::routes())
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY))
        .with_state(app)
}

pub async fn run() -> anyhow::Result<()> {
    let cfg = Arc::new(config());
    tokio::fs::create_dir_all(&cfg.data).await?;
    if let Some(legacy) = cfg.legacy.as_deref() {
        adopt(legacy, &cfg.data);
    }
    if cfg.caddy.is_none() {
        log::warn!("no CADDY_ADMIN_SOCKET: fleet tracks health but doesn't change routing");
    }
    if !cfg.check_source {
        log::warn!("FLEET_CHECK_SOURCE=0: signed requests are accepted from any address");
    }
    let redis = match env::var("REDIS_URL") {
        Ok(url) => match redis::Client::open(url) {
            Ok(c) => redis::aio::ConnectionManager::new(c).await.ok(),
            Err(_) => None,
        },
        Err(_) => None,
    };
    let db = match env::var("DATABASE_URL").ok().filter(|u| !u.trim().is_empty()) {
        Some(url) => sqlx::postgres::PgPoolOptions::new().max_connections(4).acquire_timeout(Duration::from_secs(3)).connect_lazy(&url).ok(),
        None => None,
    };
    if db.is_none() {
        log::warn!("no DATABASE_URL: the fleet page can't log anyone in and keeps no audit log");
    }
    let admins: Vec<String> = env::var("ADMIN_NAMES").unwrap_or_default().split(',').map(|n| n.trim().to_lowercase()).filter(|n| crate::valid_name(n)).collect();
    let app = App {
        fleet: Arc::new(Mutex::new(load(&cfg.data))),
        nonces: Arc::new(Nonces::default()),
        http: reqwest::Client::builder().timeout(PROBE_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build()?,
        ctl_http: reqwest::Client::builder().timeout(Duration::from_secs(45)).redirect(reqwest::redirect::Policy::none()).build()?,
        redis,
        kick: Arc::new(tokio::sync::Notify::new()),
        gate: Arc::new(gate(&cfg.data)),
        db,
        admins,
        ready: Arc::new(AtomicBool::new(false)),
        saving: Arc::new(AtomicBool::new(true)),
        save_lock: Arc::new(Mutex::new(())),
        cfg: cfg.clone(),
    };
    save(&app).await;
    if let Ok(reg) = registry(&cfg.dir) {
        log::info!("fleet: {} paired node(s) in {}", reg.len(), cfg.dir.display());
    }
    match (cfg.targets_token.as_deref(), cfg.ops_token.as_deref()) {
        (None, _) => log::warn!("no TARGETS_TOKEN: /stats-targets is off, so the monitor won't see paired machines"),
        (Some(t), Some(o)) if t == o => log::error!("TARGETS_TOKEN is the same as OPS_TOKEN: /stats-targets is off until it has its own token"),
        _ => {}
    }
    tokio::spawn(check_loop(app.clone()));
    tokio::spawn(sync_loop(app.clone()));
    let addr = SocketAddr::from(([0, 0, 0, 0], cfg.port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    log::info!("fleet on {addr}");
    axum::serve(listener, router(app).into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(crate::wait_for_signal()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AHEAD: u16 = 10;

    fn node(name: &str, ip: &str, trusted: bool) -> Node {
        Node { name: name.into(), ip: ip.into(), trusted, priority: AHEAD }
    }

    #[test]
    fn an_unreadable_registry_is_an_error_not_an_empty_fleet() {
        let dir = std::env::temp_dir().join(format!("fleet-reg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(registry(&dir).unwrap_err().status(), StatusCode::SERVICE_UNAVAILABLE);
        std::fs::write(dir.join("registry.tsv"), "").unwrap();
        assert_eq!(registry(&dir).unwrap(), vec![]);
        std::fs::write(dir.join("registry.tsv"), "pc1\t10.66.0.2\tKEY=\tyes\t1\n").unwrap();
        assert_eq!(registry(&dir).unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn registry_lines() {
        let r = parse_registry("pc1\t10.66.0.2\tKEY=\tyes\t1\npc2\t10.66.0.3\tKEY2=\tno\t2\n\nbad\n");
        let behind = |n: Node| Node { priority: NODE_PRIORITY, ..n };
        assert_eq!(r, vec![behind(node("pc1", "10.66.0.2", true)), behind(node("pc2", "10.66.0.3", false))]);
    }

    #[test]
    fn down_after_three_up_after_two() {
        let mut c = Check::default();
        assert!(!c.observe(true, 0));
        assert!(c.observe(true, 2));
        assert!(c.healthy);
        assert!(!c.observe(false, 4));
        assert!(!c.observe(false, 6));
        assert!(c.healthy);
        assert!(c.observe(false, 8));
        assert!(!c.healthy);
        assert!(!c.observe(true, 10));
        assert!(!c.observe(false, 12));
        assert!(!c.observe(true, 14));
        assert!(c.observe(true, 16));
        assert_eq!(c.since, Some(16));
    }

    #[test]
    fn untrusted_nodes_cant_claim_app_services() {
        assert!(allowed(&node("pc", "x", false), &["api".into()]).is_err());
        assert!(allowed(&node("pc", "x", false), &["database".into()]).is_err());
        assert_eq!(allowed(&node("pc", "x", false), &["agent".into()]).unwrap().len(), 1);
        assert_eq!(allowed(&node("pc", "x", true), &["api".into(), "home".into()]).unwrap().len(), 2);
        assert!(allowed(&node("pc", "x", false), &["relay".into()]).is_err());
        assert_eq!(allowed(&node("pc", "x", true), &["api".into(), "relay".into()]).unwrap().len(), 2);
    }

    #[test]
    fn a_node_relay_goes_before_the_hub_and_is_checked_on_its_health_port() {
        let reg = vec![node("pc", "10.66.0.3", true), node("guest", "10.66.0.4", false)];
        let mut f = Fleet::default();
        for n in ["pc", "guest"] {
            let mut i = NodeInfo { services: ["relay"].map(String::from).into(), ..Default::default() };
            i.checks.insert("relay".into(), healthy());
            f.nodes.insert(n.into(), i);
        }
        assert_eq!(f.upstreams(&reg, false, None).get("relay"), Some(&vec!["10.66.0.3:8889".to_owned(), HUB_UPSTREAM.to_owned()]));
        let relay = svc("relay").unwrap();
        assert_eq!(health_checks(&relay)["active"]["port"], 9300);
        assert!(health_checks(&svc("api").unwrap())["active"].get("port").is_none());
        let servers = json!({ "srv0": { "routes": [{ "handle": [{ "handler": "reverse_proxy", "upstreams": [{ "dial": "relay:8889" }] }] }] } });
        let ips = vec!["10.66.0.3".to_owned(), "10.66.0.4".to_owned()];
        let plan = plan_caddy(&servers, &f.upstreams(&reg, false, None), &ips);
        let ups = plan.iter().find(|(p, _)| p.ends_with("/upstreams")).map(|(_, v)| v.clone());
        assert_eq!(ups, Some(json!([{ "dial": "10.66.0.3:8889" }, { "dial": "relay:8889" }])));
        assert!(plan.iter().any(|(p, v)| p.ends_with("/health_checks") && v["active"]["port"] == 9300));
        let pinned = json!({ "srv0": { "routes": [{ "handle": [{ "handler": "reverse_proxy", "upstreams": [{ "dial": "10.66.0.3:8889" }] }] }] } });
        assert!(plan_caddy(&pinned, &f.upstreams(&reg, false, Some("pc")), &ips).is_empty());
        assert_eq!(plan_caddy(&pinned, &BTreeMap::new(), &ips), vec![("/srv0/routes/0/handle/0/upstreams".to_owned(), json!([{ "dial": "relay:8889" }]))], "a route holding only a node's dial is still fleet's");
        assert!(plan_caddy(&pinned, &BTreeMap::new(), &[]).is_empty(), "a dial on an address that isn't paired is left alone");
    }

    #[test]
    fn the_relay_forward_holder_is_the_only_node_relay_and_goes_first() {
        let mut reg = vec![node("pc", "10.66.0.3", true), node("other", "10.66.0.5", true)];
        reg[0].priority = 200;
        reg[1].priority = 5;
        let mut f = Fleet::default();
        for n in ["pc", "other"] {
            let mut i = NodeInfo { services: ["relay", "api"].map(String::from).into(), ..Default::default() };
            i.checks.insert("relay".into(), healthy());
            i.checks.insert("api".into(), healthy());
            f.nodes.insert(n.into(), i);
        }
        assert_eq!(f.upstreams(&reg, false, None).get("relay"), Some(&vec!["10.66.0.5:8889".to_owned(), HUB_UPSTREAM.to_owned(), "10.66.0.3:8889".to_owned()]));
        let up = f.upstreams(&reg, false, Some("pc"));
        assert_eq!(up.get("relay"), Some(&vec!["10.66.0.3:8889".to_owned()]), "the hub runs no relay, so relay:8889 is never a fallback while a node holds the forward");
        assert_eq!(up.get("api"), Some(&vec!["10.66.0.5:4000".to_owned(), HUB_UPSTREAM.to_owned(), "10.66.0.3:4000".to_owned()]), "only relay follows the forward");
        assert_eq!(f.upstreams(&reg, false, Some("gone")).get("relay"), None);
        let dir = std::env::temp_dir().join(format!("fleet-relay-forward-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(relay_forward(&dir), None);
        std::fs::write(dir.join("relay-forward"), "eve-thinkpad-t490\n").unwrap();
        assert_eq!(relay_forward(&dir).as_deref(), Some("eve-thinkpad-t490"));
        std::fs::write(dir.join("relay-forward"), "../etc\n").unwrap();
        assert_eq!(relay_forward(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_relay_forward_holder_keeps_the_relay_route_before_any_check_or_registration() {
        let reg = vec![node("pc", "10.66.0.3", true), node("guest", "10.66.0.4", false)];
        let mut f = Fleet::default();
        assert_eq!(f.upstreams(&reg, false, Some("pc")).get("relay"), Some(&vec!["10.66.0.3:8889".to_owned()]), "fleet lost its state: the forward still names the node");
        let mut i = NodeInfo { services: ["relay", "api"].map(String::from).into(), ..Default::default() };
        i.checks.insert("relay".into(), Check { fails: 1, ..Default::default() });
        f.nodes.insert("pc".into(), i);
        let up = f.upstreams(&reg, false, Some("pc"));
        assert_eq!(up.get("relay"), Some(&vec!["10.66.0.3:8889".to_owned()]));
        assert_eq!(up.get("api"), None, "api still waits for its checks");
        assert_eq!(f.upstreams(&reg, false, Some("guest")).get("relay"), None, "an untrusted node never gets the relay route");
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fleet-{tag}-{}-{}", std::process::id(), crate::fleet_gate::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn registrations_survive_a_restart_and_a_bad_file_is_kept_not_dropped() {
        let dir = scratch("state");
        assert!(load(&dir).nodes.is_empty());
        let mut f = Fleet::default();
        let mut i = NodeInfo { services: ["api", "relay"].map(String::from).into(), relay: Some(RelayLoad { upload_bps: f64::INFINITY, forwarded_bps: 0.0, at: 1 }), ..Default::default() };
        i.checks.insert("api".into(), healthy());
        f.nodes.insert("eve-thinkpad-t490".into(), i);
        write_state(&dir, &serde_json::to_vec_pretty(&f).unwrap()).unwrap();
        let back = load(&dir);
        assert_eq!(back.nodes["eve-thinkpad-t490"].services, f.nodes["eve-thinkpad-t490"].services);
        assert!(back.nodes["eve-thinkpad-t490"].checks["api"].healthy);
        assert!(back.nodes["eve-thinkpad-t490"].relay.is_none(), "relay load is runtime only, so a float caddy can't write never breaks the file");
        std::fs::write(dir.join(STATE_FILE), b"{\"nodes\": {\"pc\": {\"services\": 7}}}").unwrap();
        assert!(load(&dir).nodes.is_empty());
        assert_eq!(std::fs::read(dir.join("fleet.json.bad")).unwrap(), b"{\"nodes\": {\"pc\": {\"services\": 7}}}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_old_state_file_from_before_any_new_field_still_loads() {
        let dir = scratch("old");
        std::fs::write(dir.join(STATE_FILE), r#"{"nodes":{"pc":{"services":["api"],"checks":{"api":{"healthy":true,"fails":0,"passes":9,"last_ok":5,"since":1,"build":"a"}},"off":false,"agent":{},"relay":{"upload_bps":1.0,"forwarded_bps":0.0,"at":3}}},"later":1}"#).unwrap();
        let f = load(&dir);
        assert!(f.nodes["pc"].checks["api"].healthy);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_old_volume_is_taken_over_once() {
        let legacy = scratch("legacy");
        let data = scratch("data");
        std::fs::write(legacy.join(STATE_FILE), "{}").unwrap();
        std::fs::create_dir_all(legacy.join("totp")).unwrap();
        std::fs::write(legacy.join("totp").join("billy"), "KEY").unwrap();
        adopt(&legacy, &data);
        assert_eq!(std::fs::read_to_string(data.join(STATE_FILE)).unwrap(), "{}");
        assert_eq!(std::fs::read_to_string(data.join("totp").join("billy")).unwrap(), "KEY");
        std::fs::write(legacy.join(STATE_FILE), "{\"nodes\":{}}").unwrap();
        adopt(&legacy, &data);
        assert_eq!(std::fs::read_to_string(data.join(STATE_FILE)).unwrap(), "{}", "a state file of its own is never overwritten");
        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn fleet_keeps_its_state_where_root_without_capabilities_can_write() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let hub = std::fs::read_to_string(root.join("fleet/hub.yml")).unwrap();
        let docker = std::fs::read_to_string(root.join("api/Dockerfile")).unwrap();
        let section = &hub[hub.find("\n  fleet:\n").unwrap()..];
        let section = &section[..section.find("\nvolumes:").unwrap_or(section.len())];
        let data = section.lines().find_map(|l| l.trim().strip_prefix("DATA_DIR:")).map(str::trim).unwrap();
        assert!(section.contains("user: \"0:0\"") && section.contains("cap_drop: [\"ALL\"]"), "{section}");
        assert!(section.lines().any(|l| l.trim().starts_with("- ") && l.trim().ends_with(&format!(":{data}"))), "DATA_DIR {data} is a volume of its own");
        let made: Vec<&str> = docker.lines().filter(|l| l.contains("mkdir")).flat_map(|l| l.split_whitespace()).filter(|w| w.starts_with('/')).collect();
        assert!(!made.contains(&data), "the image makes {data} owned by app, a new volume there copies that owner, and root without CAP_DAC_OVERRIDE can't write it");
    }

    fn healthy() -> Check {
        Check { healthy: true, ..Default::default() }
    }

    #[test]
    fn only_healthy_registered_trusted_services_get_traffic() {
        let reg = vec![node("a", "10.66.0.2", true), node("b", "10.66.0.3", true), node("c", "10.66.0.4", false)];
        let mut f = Fleet::default();
        let mut a = NodeInfo { services: ["api", "chat"].map(String::from).into(), ..Default::default() };
        a.checks.insert("api".into(), healthy());
        a.checks.insert("chat".into(), healthy());
        let mut b = NodeInfo { services: ["api"].map(String::from).into(), ..Default::default() };
        b.checks.insert("api".into(), Check::default());
        let mut c = NodeInfo { services: ["api"].map(String::from).into(), ..Default::default() };
        c.checks.insert("api".into(), healthy());
        f.nodes.insert("a".into(), a);
        f.nodes.insert("b".into(), b);
        f.nodes.insert("c".into(), c);
        let up = f.upstreams(&reg, false, None);
        assert_eq!(up.get("api"), Some(&vec!["10.66.0.2:4000".to_owned(), HUB_UPSTREAM.to_owned()]));
        assert_eq!(up.get("chat"), None);
        assert_eq!(f.upstreams(&reg, true, None).get("chat"), Some(&vec!["10.66.0.2:4100".to_owned(), HUB_UPSTREAM.to_owned()]));
        f.nodes.get_mut("a").unwrap().off = true;
        assert!(f.upstreams(&reg, true, None).is_empty());
        assert_eq!(f.state("a"), NodeState::OfflineExpected);
    }

    #[test]
    fn caddy_plan_touches_only_known_local_upstreams() {
        let servers = json!({ "srv0": { "routes": [
            { "handle": [ { "handler": "subroute", "routes": [
                { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "api:4000" } ] } ] },
                { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "video:7880" } ] } ] },
                { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "home:4100" }, { "dial": "10.66.0.9:4102" } ] } ] }
            ] } ] }
        ] } });
        let mut want = BTreeMap::new();
        want.insert("api", vec!["10.66.0.2:4000".to_owned(), HUB_UPSTREAM.to_owned()]);
        let plan = plan_caddy(&servers, &want, &["10.66.0.2".to_owned()]);
        let paths: Vec<&str> = plan.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, vec![
            "/srv0/routes/0/handle/0/routes/0/handle/0/upstreams",
            "/srv0/routes/0/handle/0/routes/0/handle/0/health_checks",
            "/srv0/routes/0/handle/0/routes/0/handle/0/load_balancing",
            "/srv0/routes/0/handle/0/routes/2/handle/0/upstreams",
        ]);
        assert_eq!(plan[0].1, json!([{ "dial": "10.66.0.2:4000" }, { "dial": "api:4000" }]));
        assert_eq!(plan[3].1, json!([{ "dial": "home:4100" }]));
        assert_eq!(plan[1].1["active"]["uri"], "/api/health");
        assert_eq!(plan[2].1["selection_policy"]["policy"], "first");
    }

    #[test]
    fn healthy_nodes_go_before_the_hub_by_priority() {
        let mut reg = vec![node("slow", "10.66.0.2", true), node("beefy", "10.66.0.3", true), node("spare", "10.66.0.4", true)];
        reg[0].priority = 20;
        reg[1].priority = 5;
        reg[2].priority = 200;
        let mut f = Fleet::default();
        for n in ["slow", "beefy", "spare"] {
            let mut i = NodeInfo { services: ["api"].map(String::from).into(), ..Default::default() };
            i.checks.insert("api".into(), healthy());
            f.nodes.insert(n.into(), i);
        }
        let order = |f: &Fleet| f.upstreams(&reg, false, None).get("api").cloned().unwrap_or_default();
        assert_eq!(order(&f), ["10.66.0.3:4000", "10.66.0.2:4000", HUB_UPSTREAM, "10.66.0.4:4000"]);
        f.nodes.get_mut("beefy").unwrap().checks.insert("api".into(), Check::default());
        assert_eq!(order(&f), ["10.66.0.2:4000", HUB_UPSTREAM, "10.66.0.4:4000"]);
        for n in ["slow", "spare"] {
            f.nodes.get_mut(n).unwrap().checks.insert("api".into(), Check::default());
        }
        assert!(order(&f).is_empty(), "no healthy node: the hub alone, which is caddy's own config");
        let servers = json!({ "s": { "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "10.66.0.3:4000" }, { "dial": "api:4000" } ] } ] } ] } });
        let plan = plan_caddy(&servers, &BTreeMap::new(), &[]);
        assert_eq!(plan, vec![("/s/routes/0/handle/0/upstreams".to_owned(), json!([{ "dial": "api:4000" }]))], "the hub is found even when it isn't first");
    }

    #[test]
    fn a_new_node_waits_behind_the_hub_until_promoted() {
        let reg = parse_registry("fresh\t10.66.0.3\tK=\tyes\t1\nold\t10.66.0.4\tK=\tyes\t1\tno\nmade\t10.66.0.5\tK=\tyes\t1\tno\t200\n");
        assert!(reg.iter().all(|n| n.priority > HUB_PRIORITY));
        let mut f = Fleet::default();
        for n in &reg {
            let mut i = NodeInfo { services: ["api", "home"].map(String::from).into(), ..Default::default() };
            i.checks.insert("api".into(), healthy());
            i.checks.insert("home".into(), healthy());
            f.nodes.insert(n.name.clone(), i);
        }
        let up = f.upstreams(&reg, false, None);
        assert_eq!(up["api"].first().map(String::as_str), Some(HUB_UPSTREAM), "a healthy new node must not get traffic ahead of the hub");
        assert_eq!(up["home"].first().map(String::as_str), Some(HUB_UPSTREAM));
        let mut promoted = reg.clone();
        promoted[0].priority = AHEAD;
        assert_eq!(f.upstreams(&promoted, false, None)["api"][0], "10.66.0.3:4000");
    }

    #[test]
    fn an_api_without_published_pages_is_not_ready() {
        assert!(read_probe(200, r#"{"ok":true,"pages":true,"build":"a3f8c53"}"#).ok);
        assert!(!read_probe(200, r#"{"ok":true,"pages":false,"build":"c1223e4"}"#).ok, "the node answered /watch with 503 pages not published yet");
        assert!(!read_probe(200, r#"{"ok":false,"pages":true}"#).ok);
        assert!(!read_probe(503, "").ok);
        assert!(read_probe(200, "ok").ok, "plain text health from an older image still counts");
        assert_eq!(read_probe(200, r#"{"ok":true,"build":"c1223e4"}"#).build.as_deref(), Some("c1223e4"));
    }

    #[test]
    fn a_node_on_an_older_image_than_the_hub_is_flagged() {
        let mut info = NodeInfo { agent: Check { build: Some("c1223e4".into()), ..healthy() }, ..Default::default() };
        info.checks.insert("api".into(), Check { build: Some("a3f8c53".into()), ..healthy() });
        info.checks.insert("home".into(), Check { build: Some("c1223e4".into()), ..healthy() });
        let stale = stale_builds(&info, "a3f8c53");
        assert_eq!(stale.keys().map(String::as_str).collect::<Vec<_>>(), ["agent", "home"]);
        assert_eq!(stale["home"], "c1223e4");
        assert!(stale_builds(&info, "dev").is_empty());
        info.agent.build = Some("a3f8c53".into());
        info.checks.get_mut("home").unwrap().build = Some("a3f8c53".into());
        assert!(stale_builds(&info, "a3f8c53").is_empty());
    }

    #[test]
    fn registry_priority_defaults_to_behind_the_hub() {
        let r = parse_registry("a\t10.66.0.2\tK=\tyes\t1\nb\t10.66.0.3\tK=\tyes\t1\tno\t3\nc\t10.66.0.4\tK=\tyes\t1\tno\t100\nd\t10.66.0.5\tK=\tyes\t1\tno\tx\ne\t10.66.0.6\tK=\tyes\t1\tno\t150\n");
        assert_eq!(r.iter().map(|n| n.priority).collect::<Vec<_>>(), [NODE_PRIORITY, 3, NODE_PRIORITY, NODE_PRIORITY, 150]);
    }

    #[test]
    fn every_change_goes_to_caddy_as_one_servers_object() {
        let servers = json!({ "srv0": { "routes": [
            { "handle": [ { "handler": "reverse_proxy", "stream_close_delay": 3_600_000_000_000u64, "upstreams": [ { "dial": "api:4000" } ] } ] },
            { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "home:4100" } ] } ] }
        ] }, "a/b~c": { "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "chat:4100" } ] } ] } ] } });
        let mut want = BTreeMap::new();
        want.insert("api", vec!["10.66.0.2:4000".to_owned(), HUB_UPSTREAM.to_owned()]);
        want.insert("chat", vec!["10.66.0.2:4100".to_owned(), HUB_UPSTREAM.to_owned()]);
        let plan = plan_caddy(&servers, &want, &["10.66.0.2".to_owned()]);
        assert!(plan.iter().any(|(p, _)| p.starts_with("/a~1b~0c/")), "{plan:?}");
        let next = apply_plan(&servers, &plan).unwrap();
        let api = &next["srv0"]["routes"][0]["handle"][0];
        assert_eq!(api["upstreams"], json!([{ "dial": "10.66.0.2:4000" }, { "dial": "api:4000" }]));
        assert_eq!(api["load_balancing"]["try_duration"], 2_000_000_000u64);
        assert_eq!(api["stream_close_delay"], 3_600_000_000_000u64, "what fleet doesn't own is kept as it was");
        assert_eq!(next["srv0"]["routes"][1], servers["srv0"]["routes"][1]);
        assert_eq!(next["a/b~c"]["routes"][0]["handle"][0]["upstreams"][0]["dial"], "10.66.0.2:4100");
        assert!(plan_caddy(&next, &want, &["10.66.0.2".to_owned()]).is_empty(), "the next round changes nothing");
        assert!(apply_plan(&servers, &[]).is_none(), "nothing to change is no reload");
    }

    #[test]
    fn every_proxy_in_the_caddyfile_keeps_its_sockets_across_a_reload() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let text = std::fs::read_to_string(root.join("frontend/Caddyfile")).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        let mut seen = 0;
        for (i, l) in lines.iter().enumerate().filter(|(_, l)| l.trim_start().starts_with("reverse_proxy ")) {
            seen += 1;
            assert!(l.trim_end().ends_with('{'), "line {}: {l}", i + 1);
            let body: Vec<&&str> = lines[i + 1..].iter().take_while(|b| b.trim() != "}").collect();
            assert!(body.iter().any(|b| b.trim() == "stream_close_delay 1h"), "line {}: {l} closes every websocket on each fleet push", i + 1);
        }
        assert!(seen >= 10, "{seen}");
    }

    #[test]
    fn caddy_plan_is_empty_when_nothing_changed() {
        let servers = json!({ "s": { "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "api:4000" } ] } ] } ] } });
        assert!(plan_caddy(&servers, &BTreeMap::new(), &[]).is_empty());
    }

    #[test]
    fn relay_with_the_most_spare_upload_wins() {
        let mut f = Fleet::default();
        let mk = |up: f64, fwd: f64, at: i64| NodeInfo { agent: healthy(), relay: Some(RelayLoad { upload_bps: up, forwarded_bps: fwd, at }), ..Default::default() };
        f.nodes.insert("busy".into(), mk(50e6, 45e6, 100));
        f.nodes.insert("idle".into(), mk(20e6, 1e6, 100));
        f.nodes.insert("stale".into(), mk(900e6, 0.0, 0));
        f.nodes.insert("full".into(), mk(10e6, 12e6, 100));
        assert_eq!(pick_relay(&f, 110).as_deref(), Some("idle"));
        f.nodes.get_mut("idle").unwrap().off = true;
        assert_eq!(pick_relay(&f, 110).as_deref(), Some("busy"));
        assert_eq!(pick_relay(&f, 1000), None);
    }
}
