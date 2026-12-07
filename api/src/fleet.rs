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
pub(crate) const LEASE_SECS: i64 = 180;
const EVENTS_KEPT: usize = 200;
const ROLL_STALE_SECS: i64 = 600;
const DONE_WITHIN: Duration = Duration::from_secs(15);
pub(crate) const HUB_MACHINE: &str = "hub";
const ROLL_PHASES: &[&str] = &["restarting", "removing", "done", "rolled-back"];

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

pub(crate) const MAX_REPLICAS: u8 = 8;
const DIAL_TIMEOUT_NS: u64 = 1_000_000_000;

pub(crate) fn replicable(service: &str) -> bool {
    matches!(service, "api" | "chat" | "events" | "home")
}

pub(crate) fn port_of(service: &str, i: u8) -> Option<u16> {
    let s = svc(service)?;
    let block = match service {
        "api" => 4010,
        "chat" => 4020,
        "events" => 4030,
        "home" => 4040,
        _ => return (i == 1).then_some(s.port),
    };
    match i {
        1 => Some(s.port),
        2..=MAX_REPLICAS => Some(block + i as u16),
        _ => None,
    }
}

pub(crate) fn check_key(service: &str, i: u8) -> String {
    if i == 1 {
        service.to_owned()
    } else {
        format!("{service}-{i}")
    }
}

fn hub_host_port(s: &Svc) -> (&'static str, u16) {
    s.local.first().and_then(|l| l.rsplit_once(':')).map(|(h, p)| (h, p.parse().unwrap_or(s.port))).unwrap_or((s.name, s.port))
}

pub(crate) fn hub_dial(s: &Svc, i: u8) -> String {
    let (host, port) = hub_host_port(s);
    if i == 1 {
        format!("{host}:{port}")
    } else {
        format!("{host}-{i}:{port}")
    }
}

pub(crate) fn hub_probe_url(s: &Svc, i: u8, hosts: &BTreeMap<String, String>) -> String {
    let (host, port) = hub_host_port(s);
    let name = if i == 1 { host.to_owned() } else { format!("{host}-{i}") };
    let host = hosts.get(&name).cloned().unwrap_or(name);
    let port = if s.check_port != s.port { s.check_port } else { port };
    format!("http://{host}:{port}{}", s.health)
}

pub(crate) fn instance_check_port(s: &Svc, i: u8) -> Option<u16> {
    if i == 1 {
        Some(s.check_port)
    } else {
        port_of(s.name, i)
    }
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
    pub(crate) replicas: BTreeMap<String, u8>,
}

impl NodeInfo {
    pub(crate) fn replicas_of(&self, service: &str) -> u8 {
        if !replicable(service) {
            return 1;
        }
        self.replicas.get(service).copied().filter(|n| (1..=MAX_REPLICAS).contains(n)).unwrap_or(1)
    }

    pub(crate) fn check_keys(&self) -> BTreeSet<String> {
        self.services.iter().filter(|s| s.as_str() != "agent").flat_map(|s| (1..=self.replicas_of(s)).map(move |i| check_key(s, i))).collect()
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct RelayLoad {
    pub(crate) upload_bps: f64,
    pub(crate) forwarded_bps: f64,
    pub(crate) at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct DrainLease {
    pub(crate) machine: String,
    pub(crate) service: String,
    pub(crate) i: u8,
    pub(crate) roll: String,
    pub(crate) since: i64,
    pub(crate) until: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub(crate) struct Roll {
    pub(crate) id: String,
    pub(crate) machine: String,
    pub(crate) service: String,
    pub(crate) from: Option<String>,
    pub(crate) to: Option<String>,
    pub(crate) n: u8,
    pub(crate) k: u8,
    pub(crate) phase: String,
    pub(crate) instance: u8,
    pub(crate) started: i64,
    pub(crate) updated: i64,
    pub(crate) error: Option<String>,
}

impl Roll {
    pub(crate) fn active(&self, now: i64) -> bool {
        now - self.updated < ROLL_STALE_SECS && (matches!(self.phase.as_str(), "restarting" | "removing") || (self.phase == "done" && self.k < self.n))
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub(crate) struct RollEvent {
    pub(crate) at: i64,
    pub(crate) machine: String,
    pub(crate) service: String,
    pub(crate) i: u8,
    pub(crate) k: u8,
    pub(crate) n: u8,
    pub(crate) phase: String,
    pub(crate) build: Option<String>,
}

pub(crate) fn drain_key(machine: &str, service: &str, i: u8) -> String {
    format!("{machine}/{}", check_key(service, i))
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub(crate) struct Fleet {
    pub(crate) nodes: BTreeMap<String, NodeInfo>,
    pub(crate) hub: BTreeMap<String, Check>,
    pub(crate) drains: BTreeMap<String, DrainLease>,
    pub(crate) rolls: BTreeMap<String, Roll>,
    pub(crate) events: std::collections::VecDeque<RollEvent>,
    #[serde(skip)]
    pub(crate) hub_replicas: BTreeMap<String, u8>,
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

    pub(crate) fn hub_replicas_of(&self, service: &str) -> u8 {
        if !replicable(service) {
            return 1;
        }
        self.hub_replicas.get(service).copied().filter(|n| (1..=MAX_REPLICAS).contains(n)).unwrap_or(1)
    }

    pub(crate) fn set_hub_replicas(&mut self, service: &str, n: u8) {
        self.hub_replicas.insert(service.to_owned(), n);
        let keep = self.hub_keys();
        self.hub.retain(|k, _| keep.contains(k));
        self.drains.retain(|_, d| d.machine != HUB_MACHINE || keep.contains(&check_key(&d.service, d.i)));
    }

    pub(crate) fn hub_keys(&self) -> BTreeSet<String> {
        SERVICES.iter().filter(|s| !s.local.is_empty()).flat_map(|s| (1..=self.hub_replicas_of(s.name)).map(move |i| check_key(s.name, i))).collect()
    }

    pub(crate) fn hub_healthy(&self, service: &str, i: u8) -> bool {
        match self.hub.get(&check_key(service, i)) {
            Some(c) => c.healthy,
            None => i == 1,
        }
    }

    pub(crate) fn draining(&self, machine: &str, service: &str, i: u8) -> bool {
        self.drains.contains_key(&drain_key(machine, service, i))
    }

    pub(crate) fn healthy_instances(&self, registry: &[Node], scale_realtime: bool, service: &str) -> Vec<String> {
        let Some(s) = svc(service) else { return Vec::new() };
        let mut out = Vec::new();
        if !(s.realtime && !scale_realtime) {
            for node in registry {
                let Some(info) = self.nodes.get(&node.name) else { continue };
                if info.off || !info.services.contains(s.name) || (s.trusted && !node.trusted) {
                    continue;
                }
                for i in 1..=info.replicas_of(s.name) {
                    if info.checks.get(&check_key(s.name, i)).is_some_and(|c| c.healthy) && !self.draining(&node.name, s.name, i) {
                        out.push(drain_key(&node.name, s.name, i));
                    }
                }
            }
        }
        for i in 1..=self.hub_replicas_of(s.name) {
            if self.hub_healthy(s.name, i) && !self.draining(HUB_MACHINE, s.name, i) {
                out.push(drain_key(HUB_MACHINE, s.name, i));
            }
        }
        out
    }

    pub(crate) fn registered(&self, machine: &str, service: &str, i: u8) -> bool {
        if !replicable(service) || i == 0 {
            return false;
        }
        if machine == HUB_MACHINE {
            return i <= self.hub_replicas_of(service);
        }
        self.nodes.get(machine).is_some_and(|n| !n.off && n.services.contains(service) && i <= n.replicas_of(service))
    }

    pub(crate) fn may_drain(&self, registry: &[Node], scale_realtime: bool, machine: &str, service: &str, i: u8) -> Result<bool, String> {
        if !self.registered(machine, service, i) {
            return Err(format!("{} isn't registered on {machine}", check_key(service, i)));
        }
        let key = drain_key(machine, service, i);
        if self.drains.contains_key(&key) {
            return Ok(false);
        }
        if let Some(other) = self.drains.values().find(|d| d.service == service) {
            return Err(format!("{} on {} is already draining: one drain per service", check_key(&other.service, other.i), other.machine));
        }
        if !self.healthy_instances(registry, scale_realtime, service).iter().any(|k| *k != key) {
            return Err(format!("draining {} on {machine} would leave no healthy {service}", check_key(service, i)));
        }
        Ok(true)
    }

    pub(crate) fn expire(&mut self, now: i64) -> Vec<DrainLease> {
        let gone: Vec<String> = self.drains.iter().filter(|(_, d)| d.until <= now).map(|(k, _)| k.clone()).collect();
        gone.into_iter().filter_map(|k| self.drains.remove(&k)).collect()
    }

    pub(crate) fn note(&mut self, ev: RollEvent) {
        log::info!("roll {} {} {}/{} {} (instance {}){}", ev.machine, ev.service, ev.k, ev.n, ev.phase, ev.i, ev.build.as_deref().map(|b| format!(" {b}")).unwrap_or_default());
        self.events.push_back(ev);
        while self.events.len() > EVENTS_KEPT {
            self.events.pop_front();
        }
    }

    pub(crate) fn upstreams(&self, registry: &[Node], scale_realtime: bool, relay_forward: Option<&str>) -> BTreeMap<&'static str, Vec<String>> {
        let mut out: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        for s in SERVICES.iter().filter(|s| !s.local.is_empty()) {
            if s.name == "relay" {
                if let Some(fwd) = relay_forward {
                    if let Some(node) = registry.iter().find(|n| n.name == fwd && n.trusted) {
                        out.insert(s.name, vec![format!("{}:{}", node.ip, s.port)]);
                    }
                    continue;
                }
            }
            let spread = !(s.realtime && !scale_realtime);
            let mut tiers: BTreeMap<u16, Vec<String>> = BTreeMap::new();
            for node in registry.iter().filter(|_| spread) {
                let Some(info) = self.nodes.get(&node.name) else { continue };
                if info.off || !info.services.contains(s.name) || (s.trusted && !node.trusted) {
                    continue;
                }
                for i in 1..=info.replicas_of(s.name) {
                    let Some(port) = port_of(s.name, i) else { continue };
                    if info.checks.get(&check_key(s.name, i)).is_some_and(|c| c.healthy) && !self.draining(&node.name, s.name, i) {
                        tiers.entry(node.priority).or_default().push(format!("{}:{port}", node.ip));
                    }
                }
            }
            for i in (1..=self.hub_replicas_of(s.name)).filter(|i| self.hub_healthy(s.name, *i) && !self.draining(HUB_MACHINE, s.name, *i)) {
                tiers.entry(HUB_PRIORITY).or_default().push(if i == 1 { HUB_UPSTREAM.to_owned() } else { hub_dial(s, i) });
            }
            match tiers.into_values().next() {
                Some(best) if best != [HUB_UPSTREAM] => {
                    out.insert(s.name, best);
                }
                _ => {}
            }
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
    hub_replicas: BTreeMap<String, u8>,
    hub_probe_hosts: BTreeMap<String, String>,
    check_source: bool,
    ops_token: Option<String>,
    pub(crate) targets_token: Option<String>,
    pub(crate) pages: PathBuf,
    pub(crate) ctl_port: u16,
    pub(crate) build: String,
    pub(crate) maint_flag: Option<PathBuf>,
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
    #[serde(default)]
    replicas: Option<BTreeMap<String, u64>>,
}

pub(crate) fn replicas_allowed(services: &BTreeSet<String>, asked: Option<&BTreeMap<String, u64>>) -> Result<BTreeMap<String, u8>, String> {
    let mut out = BTreeMap::new();
    for (name, n) in asked.into_iter().flatten() {
        if !replicable(name) {
            return Err(format!("{name} runs one instance per machine"));
        }
        if !services.contains(name) {
            return Err(format!("replicas for {name}, which this registration doesn't name"));
        }
        if !(1..=MAX_REPLICAS as u64).contains(n) {
            return Err(format!("{name}: 1 to {MAX_REPLICAS} instances"));
        }
        out.insert(name.clone(), *n as u8);
    }
    for s in services.iter().filter(|s| replicable(s)) {
        out.entry(s.clone()).or_insert(1);
    }
    Ok(out)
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
    let replicas = match replicas_allowed(&services, req.replicas.as_ref()) {
        Ok(r) => r,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, &e),
    };
    let changed = {
        let mut f = app.fleet.lock().await;
        let info = f.nodes.entry(node.name.clone()).or_default();
        let changed = info.off || info.services != services || info.replicas != replicas;
        info.off = false;
        info.services = services.clone();
        info.replicas = replicas.clone();
        let keep = info.check_keys();
        info.checks.retain(|k, _| keep.contains(k));
        let name = node.name.clone();
        f.drains.retain(|_, d| d.machine != name || keep.contains(&check_key(&d.service, d.i)));
        changed
    };
    if changed {
        save(&app).await;
        app.kick.notify_one();
        log::info!("{} registered {:?} {:?}", node.name, services, replicas);
    }
    Json(json!({ "ok": true, "services": services, "replicas": replicas })).into_response()
}

async fn hello(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    let f = app.fleet.lock().await;
    let info = f.nodes.get(&node.name);
    let services = info.map(|i| i.services.clone()).unwrap_or_default();
    let replicas = info.map(|i| i.replicas.clone()).unwrap_or_default();
    Json(json!({ "ok": true, "services": services, "replicas": replicas, "off": info.is_some_and(|i| i.off), "every_secs": REREGISTER_EVERY.as_secs() })).into_response()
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
            info.replicas.remove(s);
        }
        let keep = info.check_keys();
        info.checks.retain(|k, _| keep.contains(k));
        let left = info.services.clone();
        let name = node.name.clone();
        f.drains.retain(|_, d| d.machine != name || keep.contains(&check_key(&d.service, d.i)));
        left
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
        let name = node.name.clone();
        f.drains.retain(|_, d| d.machine != name);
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
            json!({ "name": n.name, "ip": n.ip, "trusted": n.trusted, "priority": n.priority, "behind_hub": n.priority > HUB_PRIORITY, "state": f.state(&n.name), "services": info.services, "replicas": info.replicas, "checks": info.checks, "agent_build": info.agent.build, "stale": !stale.is_empty(), "stale_builds": stale })
        })
        .collect();
    let hub = json!({ "priority": HUB_PRIORITY, "replicas": f.hub_replicas, "checks": f.hub });
    Json(json!({ "build": app.cfg.build, "nodes": nodes, "hub": hub, "relay_forward": forward, "ready": app.ready.load(Ordering::Relaxed), "saving": app.saving.load(Ordering::Relaxed), "upstreams": f.upstreams(&reg, app.cfg.scale_realtime, forward.as_deref()) })).into_response()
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
    let jobs: Vec<(Option<String>, String, String, Option<String>)> = {
        let mut f = app.fleet.lock().await;
        f.nodes.retain(|k, _| names.contains(k));
        let mut jobs = Vec::new();
        for n in &reg {
            let info = f.nodes.entry(n.name.clone()).or_default();
            jobs.push((Some(n.name.clone()), "@agent".to_owned(), format!("http://{}:4300/health", n.ip), node_file(&app.cfg.dir, &n.name, "ops_token")));
            if info.off {
                continue;
            }
            for s in info.services.iter().filter_map(|s| svc(s)).filter(|s| s.name != "agent") {
                for i in 1..=info.replicas_of(s.name) {
                    let Some(port) = instance_check_port(&s, i) else { continue };
                    jobs.push((Some(n.name.clone()), check_key(s.name, i), format!("http://{}:{port}{}", n.ip, s.health), None));
                }
            }
        }
        let keys = f.hub_keys();
        f.hub.retain(|k, _| keys.contains(k));
        for s in SERVICES.iter().filter(|s| !s.local.is_empty()) {
            for i in 1..=f.hub_replicas_of(s.name) {
                f.hub.entry(check_key(s.name, i)).or_insert_with(|| Check { healthy: i == 1, ..Default::default() });
                jobs.push((None, check_key(s.name, i), hub_probe_url(s, i, &app.cfg.hub_probe_hosts), None));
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
        let check = match node.as_deref() {
            None => match f.hub.get_mut(&what) {
                Some(c) => c,
                None => continue,
            },
            Some(name) => {
                let Some(info) = f.nodes.get_mut(name) else { continue };
                if what == "@agent" {
                    &mut info.agent
                } else {
                    info.checks.entry(what.clone()).or_default()
                }
            }
        };
        let node = node.unwrap_or_else(|| "hub".to_owned());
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
    {
        let mut f = app.fleet.lock().await;
        for d in f.expire(t) {
            let roll = f.rolls.entry(format!("{}/{}", d.machine, d.service)).or_default();
            roll.phase = "lease-expired".into();
            roll.updated = t;
            roll.error = Some(format!("the drain of {} passed its {LEASE_SECS}s lease", check_key(&d.service, d.i)));
            let ev = RollEvent { at: t, machine: d.machine.clone(), service: d.service.clone(), i: d.i, k: roll.k, n: roll.n, phase: "lease-expired".into(), build: None };
            f.note(ev);
            changed = true;
        }
    }
    if changed {
        save(app).await;
        app.kick.notify_one();
    }
    true
}

#[derive(Deserialize)]
pub(crate) struct RollReq {
    #[serde(default)]
    roll: String,
    service: String,
    i: u8,
    #[serde(default)]
    k: u8,
    #[serde(default)]
    n: u8,
    phase: String,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

pub(crate) fn roll_problem(r: &RollReq) -> Option<String> {
    let word = |w: &str, max: usize| !w.is_empty() && w.len() <= max && w.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if !replicable(&r.service) {
        return Some(format!("fleet doesn't roll '{}'", r.service));
    }
    if !(1..=MAX_REPLICAS).contains(&r.i) {
        return Some(format!("instance 1 to {MAX_REPLICAS}"));
    }
    if !ROLL_PHASES.contains(&r.phase.as_str()) {
        return Some(format!("phase is one of {}", ROLL_PHASES.join(", ")));
    }
    if !r.roll.is_empty() && !word(&r.roll, 64) {
        return Some("bad roll id".into());
    }
    if r.from.as_deref().is_some_and(|b| !word(b, 64)) || r.to.as_deref().is_some_and(|b| !word(b, 64)) {
        return Some("bad build".into());
    }
    None
}

pub(crate) fn count_problem(r: &RollReq) -> Option<String> {
    (r.n > MAX_REPLICAS || r.k > r.n).then(|| "k of n, n at most 8".into())
}

pub(crate) fn roll_refusal(f: &Fleet, machine: &str, r: &RollReq) -> Option<(StatusCode, String)> {
    if let Some(why) = roll_problem(r) {
        return Some((StatusCode::BAD_REQUEST, why));
    }
    if !f.registered(machine, &r.service, r.i) {
        return Some((StatusCode::CONFLICT, format!("{} isn't registered on {machine}", check_key(&r.service, r.i))));
    }
    count_problem(r).map(|why| (StatusCode::BAD_REQUEST, why))
}

pub(crate) fn passed_twice(results: &[bool]) -> bool {
    results.windows(2).any(|w| w[0] && w[1])
}

async fn instance_ready(app: &App, url: &str) -> (bool, Option<String>) {
    let deadline = tokio::time::Instant::now() + DONE_WITHIN;
    let mut seen = Vec::new();
    let mut build = None;
    loop {
        let p = probe(&app.http, url, None).await;
        if p.build.is_some() {
            build = p.build;
        }
        seen.push(p.ok);
        if passed_twice(&seen) {
            return (true, build);
        }
        if tokio::time::Instant::now() >= deadline {
            return (false, build);
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn roll_step(app: &App, machine: &str, ip: Option<&str>, r: RollReq) -> Response {
    let refusal = roll_refusal(&*app.fleet.lock().await, machine, &r);
    if let Some((status, why)) = refusal {
        return refuse(status, &why);
    }
    let reg = match registry(&app.cfg.dir) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let Some(s) = svc(&r.service) else { return refuse(StatusCode::BAD_REQUEST, "unknown service") };
    let t = now();
    let key = format!("{machine}/{}", r.service);
    if matches!(r.phase.as_str(), "restarting" | "removing") {
        let mut f = app.fleet.lock().await;
        let fresh = match f.may_drain(&reg, app.cfg.scale_realtime, machine, &r.service, r.i) {
            Ok(fresh) => fresh,
            Err(why) => {
                drop(f);
                return (StatusCode::CONFLICT, Json(json!({ "ok": false, "error": why }))).into_response();
            }
        };
        if fresh {
            f.drains.insert(drain_key(machine, &r.service, r.i), DrainLease { machine: machine.to_owned(), service: r.service.clone(), i: r.i, roll: r.roll.clone(), since: t, until: t + LEASE_SECS });
        }
        let roll = f.rolls.entry(key).or_default();
        if roll.id != r.roll || roll.machine.is_empty() {
            *roll = Roll { id: r.roll.clone(), machine: machine.to_owned(), service: r.service.clone(), started: t, ..Default::default() };
        }
        roll.from = r.from.clone().or(roll.from.take());
        roll.to = r.to.clone().or(roll.to.take());
        roll.n = r.n.max(1);
        roll.k = r.k;
        roll.phase = r.phase.clone();
        roll.instance = r.i;
        roll.updated = t;
        roll.error = None;
        let ev = RollEvent { at: t, machine: machine.to_owned(), service: r.service.clone(), i: r.i, k: r.k, n: r.n, phase: r.phase.clone(), build: r.from.clone() };
        if fresh {
            f.note(ev);
        }
        drop(f);
        save(app).await;
        sync_caddy(app).await;
        return Json(json!({ "ok": true, "draining": true, "lease_secs": LEASE_SECS })).into_response();
    }
    let registered = app.fleet.lock().await.registered(machine, &r.service, r.i);
    if !registered {
        return (StatusCode::CONFLICT, Json(json!({ "ok": false, "error": format!("{} isn't registered on {machine}", check_key(&r.service, r.i)) }))).into_response();
    }
    let url = match ip {
        Some(ip) => match instance_check_port(&s, r.i) {
            Some(port) => format!("http://{ip}:{port}{}", s.health),
            None => return refuse(StatusCode::BAD_REQUEST, "no port for that instance"),
        },
        None => hub_probe_url(&s, r.i, &app.cfg.hub_probe_hosts),
    };
    let (healthy, build) = instance_ready(app, &url).await;
    let mut f = app.fleet.lock().await;
    let roll = f.rolls.entry(key).or_default();
    if roll.machine.is_empty() {
        *roll = Roll { id: r.roll.clone(), machine: machine.to_owned(), service: r.service.clone(), started: t, ..Default::default() };
    }
    roll.updated = now();
    roll.instance = r.i;
    roll.n = r.n.max(roll.n).max(1);
    if !healthy {
        roll.error = Some(format!("{} wasn't healthy twice in {}s", check_key(&r.service, r.i), DONE_WITHIN.as_secs()));
        drop(f);
        save(app).await;
        return (StatusCode::CONFLICT, Json(json!({ "ok": false, "healthy": false, "error": format!("not healthy within {}s: the drain stays until done or its lease", DONE_WITHIN.as_secs()) }))).into_response();
    }
    roll.k = r.k;
    roll.phase = r.phase.clone();
    roll.error = (r.phase == "rolled-back").then(|| format!("{} went back to the image it ran before", check_key(&r.service, r.i)));
    f.drains.remove(&drain_key(machine, &r.service, r.i));
    let ck = check_key(&r.service, r.i);
    let at = now();
    let check = if machine == HUB_MACHINE { Some(f.hub.entry(ck).or_default()) } else { f.nodes.get_mut(machine).map(|n| n.checks.entry(ck).or_default()) };
    if let Some(c) = check {
        if !c.healthy {
            c.since = Some(at);
        }
        c.healthy = true;
        c.fails = 0;
        c.passes = c.passes.max(UP_AFTER);
        c.last_ok = Some(at);
        if build.is_some() {
            c.build = build.clone();
        }
    }
    let ev = RollEvent { at, machine: machine.to_owned(), service: r.service.clone(), i: r.i, k: r.k, n: r.n, phase: r.phase.clone(), build: build.clone().or(r.to.clone()) };
    f.note(ev);
    drop(f);
    save(app).await;
    sync_caddy(app).await;
    Json(json!({ "ok": true, "healthy": true, "build": build })).into_response()
}

async fn node_roll(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let node = match signed_node(&app, &method, &uri, &headers, peer, &body).await {
        Ok(n) => n,
        Err(r) => return r,
    };
    if !node.trusted {
        return refuse(StatusCode::FORBIDDEN, "only trusted nodes run what fleet rolls");
    }
    let Ok(r) = serde_json::from_slice::<RollReq>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    roll_step(&app, &node.name, Some(&node.ip), r).await
}

async fn hub_roll(State(app): State<App>, headers: HeaderMap, body: Bytes) -> Response {
    if !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's OPS_TOKEN");
    }
    let Ok(r) = serde_json::from_slice::<RollReq>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    roll_step(&app, HUB_MACHINE, None, r).await
}

async fn hub_kick(State(app): State<App>, headers: HeaderMap) -> Response {
    if !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's OPS_TOKEN");
    }
    sync_caddy(&app).await;
    Json(json!({ "ok": true, "ready": app.ready.load(Ordering::Relaxed) })).into_response()
}

#[derive(Deserialize)]
struct HubReplicas {
    service: String,
    n: u8,
}

async fn hub_replicas_set(State(app): State<App>, headers: HeaderMap, body: Bytes) -> Response {
    if !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's OPS_TOKEN");
    }
    let Ok(r) = serde_json::from_slice::<HubReplicas>(&body) else { return refuse(StatusCode::BAD_REQUEST, "bad json") };
    if !replicable(&r.service) || !(1..=MAX_REPLICAS).contains(&r.n) {
        return refuse(StatusCode::BAD_REQUEST, &format!("api, chat, events or home, 1 to {MAX_REPLICAS} instances"));
    }
    let replicas = {
        let mut f = app.fleet.lock().await;
        f.set_hub_replicas(&r.service, r.n);
        f.hub_replicas.clone()
    };
    log::info!("hub instances: {} {}", r.service, r.n);
    save(&app).await;
    sync_caddy(&app).await;
    Json(json!({ "ok": true, "replicas": replicas })).into_response()
}

async fn rolls_view(State(app): State<App>, headers: HeaderMap) -> Response {
    if !targets_authorized(&app, &headers) && !hub_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the monitor's TARGETS_TOKEN or the hub's OPS_TOKEN");
    }
    let t = now();
    let f = app.fleet.lock().await;
    let active: Vec<&Roll> = f.rolls.values().filter(|r| r.active(t)).collect();
    let recent: Vec<&RollEvent> = f.events.iter().rev().collect();
    let draining: Vec<&DrainLease> = f.drains.values().collect();
    Json(json!({ "active": active, "recent": recent, "draining": draining })).into_response()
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
    json!({ "selection_policy": { "policy": "least_conn" }, "try_duration": 2_000_000_000u64, "try_interval": 250_000_000u64 })
}

pub(crate) fn transport(current: Option<&Value>) -> Value {
    let mut t = current.filter(|t| t.is_object()).cloned().unwrap_or_else(|| json!({ "protocol": "http" }));
    t["dial_timeout"] = json!(DIAL_TIMEOUT_NS);
    t
}

pub(crate) fn plan_caddy(servers: &Value, want: &BTreeMap<&'static str, Vec<String>>, ips: &[String]) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    walk(servers, String::new(), want, ips, &mut out);
    out
}

pub(crate) fn dial_service(dial: &str, ips: &[String]) -> Option<Svc> {
    let (host, port) = dial.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    let node = ips.iter().any(|ip| ip == host);
    SERVICES.iter().filter(|s| !s.local.is_empty()).copied().find(|s| {
        let hub = (1..=MAX_REPLICAS).any(|i| hub_dial(s, i) == dial);
        hub || (node && (1..=MAX_REPLICAS).any(|i| port_of(s.name, i) == Some(port)))
    })
}

pub(crate) fn route_of(dials: &[&str], ips: &[String]) -> Option<Svc> {
    dials.iter().find_map(|d| dial_service(d, ips))
}

fn walk(v: &Value, path: String, want: &BTreeMap<&'static str, Vec<String>>, ips: &[String], out: &mut Vec<(String, Value)>) {
    match v {
        Value::Object(map) => {
            if map.get("handler").and_then(Value::as_str) == Some("reverse_proxy") {
                if let Some(ups) = map.get("upstreams").and_then(Value::as_array) {
                    let dials: Vec<&str> = ups.iter().filter_map(|u| u.get("dial").and_then(Value::as_str)).collect();
                    if let Some(s) = route_of(&dials, ips) {
                        let hub_owned = hub_dial(&s, 1);
                        let hub = hub_owned.as_str();
                        let next: Vec<Value> = match want.get(s.name) {
                            Some(list) if !list.is_empty() => list.iter().map(|d| json!({ "dial": if d == HUB_UPSTREAM { hub } else { d.as_str() } })).collect(),
                            _ => vec![json!({ "dial": hub })],
                        };
                        if ups != &next {
                            out.push((format!("{path}/upstreams"), Value::Array(next.clone())));
                        }
                        let pushed = next != [json!({ "dial": hub })];
                        let checks = health_checks(&s);
                        if pushed && map.get("health_checks") != Some(&checks) {
                            out.push((format!("{path}/health_checks"), checks));
                        }
                        let lb = load_balancing();
                        if pushed && map.get("load_balancing") != Some(&lb) {
                            out.push((format!("{path}/load_balancing"), lb));
                        }
                        let t = transport(map.get("transport"));
                        if pushed && map.get("transport") != Some(&t) {
                            out.push((format!("{path}/transport"), t));
                        }
                    }
                }
            }
            for (k, child) in map.iter().filter(|(k, _)| k.as_str() != "errors") {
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
    let (want, down) = {
        let f = app.fleet.lock().await;
        let want = f.upstreams(&reg, app.cfg.scale_realtime, forward.as_deref());
        let down = site_down(&want, f.hub_healthy("api", 1));
        (want, down)
    };
    if let Some(flag) = app.cfg.maint_flag.as_deref() {
        mark_maintenance(flag, down);
    }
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

pub(crate) fn site_down(want: &BTreeMap<&'static str, Vec<String>>, hub_api_healthy: bool) -> bool {
    want.get("api").is_none_or(|l| l.is_empty()) && !hub_api_healthy
}

fn mark_maintenance(flag: &Path, down: bool) {
    match (down, flag.exists()) {
        (true, false) => match std::fs::write(flag, format!("{}\n", chrono::Utc::now().to_rfc3339())) {
            Ok(()) => log::warn!("fleet: no healthy api anywhere, maintenance page on ({})", flag.display()),
            Err(e) => log::warn!("fleet: can't write {}: {e}", flag.display()),
        },
        (false, true) => match std::fs::remove_file(flag) {
            Ok(()) => log::info!("fleet: an api is healthy again, maintenance page off"),
            Err(e) => log::warn!("fleet: can't remove {}: {e}", flag.display()),
        },
        _ => {}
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
        hub_replicas: hub_replicas(&get),
        hub_probe_hosts: list(get("FLEET_HUB_PROBE_HOSTS"), "").iter().filter_map(|p| p.split_once('=')).map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned())).collect(),
        check_source: get("FLEET_CHECK_SOURCE").as_deref() != Some("0"),
        ops_token: get("OPS_TOKEN"),
        targets_token: get("TARGETS_TOKEN"),
        pages: PathBuf::from(get("PAGES_DIR").unwrap_or_else(|| "/pages".into())),
        ctl_port: get("CTL_PORT").and_then(|p| p.parse().ok()).unwrap_or(crate::fleet_ui::CTL_PORT),
        maint_flag: get("MAINT_FLAG").map(PathBuf::from),
        build: get("BUILD").unwrap_or_else(|| "dev".into()),
    }
}

pub(crate) fn hub_replicas(get: &dyn Fn(&str) -> Option<String>) -> BTreeMap<String, u8> {
    let mut out = BTreeMap::new();
    for s in SERVICES.iter().filter(|s| replicable(s.name)) {
        let key = format!("{}_REPLICAS", s.name.to_uppercase());
        let n = match get(&key) {
            None => 1,
            Some(v) => match v.parse::<u8>() {
                Ok(n) if (1..=MAX_REPLICAS).contains(&n) => n,
                _ => {
                    log::warn!("{key}={v} isn't 1 to {MAX_REPLICAS}: fleet routes 1");
                    1
                }
            },
        };
        out.insert(s.name.to_owned(), n);
    }
    out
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
        .route("/node/roll", post(node_roll))
        .route("/hub/roll", post(hub_roll))
        .route("/hub/kick", post(hub_kick))
        .route("/hub/replicas", post(hub_replicas_set))
        .route("/rolls", get(rolls_view))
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
        fleet: Arc::new(Mutex::new(Fleet { hub_replicas: cfg.hub_replicas.clone(), ..load(&cfg.data) })),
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

    #[test]
    fn the_site_is_down_only_when_no_api_answers_anywhere() {
        let mut want: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        assert!(site_down(&want, false), "no node api and no hub api");
        assert!(!site_down(&want, true), "the hub's own api still answers");
        want.insert("api", vec![]);
        assert!(site_down(&want, false));
        want.insert("api", vec!["10.66.7.3:4000".to_owned()]);
        assert!(!site_down(&want, false), "a node api is routed");
    }

    #[test]
    fn the_maintenance_flag_follows_the_site() {
        let dir = std::env::temp_dir().join(format!("maint-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let flag = dir.join("down");
        mark_maintenance(&flag, true);
        assert!(flag.exists());
        mark_maintenance(&flag, true);
        assert!(flag.exists());
        mark_maintenance(&flag, false);
        assert!(!flag.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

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
        assert_eq!(f.upstreams(&reg, false, None).get("relay"), Some(&vec!["10.66.0.3:8889".to_owned()]), "the promoted node's tier, the hub only behind it");
        let relay = svc("relay").unwrap();
        assert_eq!(health_checks(&relay)["active"]["port"], 9300);
        assert!(health_checks(&svc("api").unwrap())["active"].get("port").is_none());
        let servers = json!({ "srv0": { "routes": [{ "handle": [{ "handler": "reverse_proxy", "upstreams": [{ "dial": "relay:8889" }] }] }] } });
        let ips = vec!["10.66.0.3".to_owned(), "10.66.0.4".to_owned()];
        let plan = plan_caddy(&servers, &f.upstreams(&reg, false, None), &ips);
        let ups = plan.iter().find(|(p, _)| p.ends_with("/upstreams")).map(|(_, v)| v.clone());
        assert_eq!(ups, Some(json!([{ "dial": "10.66.0.3:8889" }])));
        assert!(plan.iter().any(|(p, v)| p.ends_with("/health_checks") && v["active"]["port"] == 9300));
        let pinned = json!({ "srv0": { "routes": [{ "handle": [{ "handler": "reverse_proxy", "upstreams": [{ "dial": "10.66.0.3:8889" }] }] }] } });
        assert!(!plan_caddy(&pinned, &f.upstreams(&reg, false, Some("pc")), &ips).iter().any(|(p, _)| p.ends_with("/upstreams")), "the pinned dial is already there");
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
        assert_eq!(f.upstreams(&reg, false, None).get("relay"), Some(&vec!["10.66.0.5:8889".to_owned()]));
        let up = f.upstreams(&reg, false, Some("pc"));
        assert_eq!(up.get("relay"), Some(&vec!["10.66.0.3:8889".to_owned()]), "the hub runs no relay, so relay:8889 is never a fallback while a node holds the forward");
        assert_eq!(up.get("api"), Some(&vec!["10.66.0.5:4000".to_owned()]), "only relay follows the forward");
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
        assert_eq!(up.get("api"), Some(&vec!["10.66.0.2:4000".to_owned()]));
        assert_eq!(up.get("chat"), None);
        assert_eq!(f.upstreams(&reg, true, None).get("chat"), Some(&vec!["10.66.0.2:4100".to_owned()]));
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
            "/srv0/routes/0/handle/0/routes/0/handle/0/transport",
            "/srv0/routes/0/handle/0/routes/2/handle/0/upstreams",
        ]);
        assert_eq!(plan[0].1, json!([{ "dial": "10.66.0.2:4000" }, { "dial": "api:4000" }]));
        assert_eq!(plan[4].1, json!([{ "dial": "home:4100" }]));
        assert_eq!(plan[1].1["active"]["uri"], "/api/health");
        assert_eq!(plan[2].1["selection_policy"]["policy"], "least_conn");
        assert_eq!(plan[3].1, json!({ "protocol": "http", "dial_timeout": 1_000_000_000u64 }));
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
        assert_eq!(order(&f), ["10.66.0.3:4000"], "only the best tier is pushed");
        f.nodes.get_mut("beefy").unwrap().checks.insert("api".into(), Check::default());
        assert_eq!(order(&f), ["10.66.0.2:4000"], "the next tier when the best has no healthy instance");
        f.nodes.get_mut("slow").unwrap().checks.insert("api".into(), Check::default());
        assert!(order(&f).is_empty(), "the hub's tier next, which is caddy's own config");
        f.hub.insert("api".into(), Check::default());
        assert_eq!(order(&f), ["10.66.0.4:4000"], "a node behind the hub gets traffic when fleet sees the hub's api down");
        f.nodes.get_mut("spare").unwrap().checks.insert("api".into(), Check::default());
        assert!(order(&f).is_empty(), "nothing healthy anywhere: the hub alone, the last resort");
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
        assert_eq!(up.get("api"), None, "a healthy new node must not get traffic ahead of the hub");
        assert_eq!(up.get("home"), None);
        let mut promoted = reg.clone();
        promoted[0].priority = AHEAD;
        assert_eq!(f.upstreams(&promoted, false, None)["api"], ["10.66.0.3:4000"]);
    }

    #[test]
    fn each_instance_has_its_own_port_and_check() {
        assert_eq!(port_of("api", 1), Some(4000));
        assert_eq!((2..=8).map(|i| port_of("api", i).unwrap()).collect::<Vec<_>>(), [4012, 4013, 4014, 4015, 4016, 4017, 4018]);
        assert_eq!(port_of("chat", 1), Some(4100));
        assert_eq!(port_of("chat", 2), Some(4022));
        assert_eq!(port_of("events", 1), Some(4101));
        assert_eq!(port_of("events", 8), Some(4038));
        assert_eq!(port_of("home", 1), Some(4102));
        assert_eq!(port_of("home", 3), Some(4043));
        assert_eq!(port_of("api", 0), None);
        assert_eq!(port_of("api", 9), None);
        assert_eq!(port_of("relay", 1), Some(8889));
        assert_eq!(port_of("relay", 2), None, "one relay per machine");
        assert_eq!(port_of("agent", 2), None);
        let mut all: Vec<u16> = ["api", "chat", "events", "home"].iter().flat_map(|s| (2..=MAX_REPLICAS).map(move |i| port_of(s, i).unwrap())).collect();
        assert!(all.iter().all(|p| (4012..=4048).contains(p)));
        let n = all.len();
        all.sort();
        all.dedup();
        assert_eq!(all.len(), n, "no two instances share a port");
        for taken in [4000, 4100, 4101, 4102, 4300, 4301, 8889, 9300] {
            assert!(!all.contains(&taken), "{taken}");
        }
        assert_eq!((check_key("api", 1), check_key("api", 3)), ("api".to_owned(), "api-3".to_owned()));
        let api = svc("api").unwrap();
        assert_eq!((hub_dial(&api, 1), hub_dial(&api, 2)), ("api:4000".to_owned(), "api-2:4000".to_owned()));
        assert_eq!(hub_dial(&svc("events").unwrap(), 3), "events-3:4100");
        let hosts: BTreeMap<String, String> = [("api".to_owned(), "127.0.0.5".to_owned())].into();
        assert_eq!(hub_probe_url(&api, 1, &hosts), "http://127.0.0.5:4000/api/health");
        assert_eq!(hub_probe_url(&api, 2, &hosts), "http://api-2:4000/api/health");
        assert_eq!(hub_probe_url(&svc("relay").unwrap(), 1, &BTreeMap::new()), "http://relay:9300/health");
        assert_eq!(hub_probe_url(&svc("home").unwrap(), 1, &BTreeMap::new()), "http://home:4100/health");
    }

    #[test]
    fn a_count_is_one_to_eight_for_a_service_the_node_registers() {
        let svcs: BTreeSet<String> = ["api", "chat", "relay", "agent"].map(String::from).into();
        let ask = |pairs: &[(&str, u64)]| -> BTreeMap<String, u64> { pairs.iter().map(|(k, v)| (k.to_string(), *v)).collect() };
        let ok = replicas_allowed(&svcs, Some(&ask(&[("api", 3), ("chat", 2)]))).unwrap();
        assert_eq!(ok, [("api".to_owned(), 3), ("chat".to_owned(), 2)].into());
        assert!(replicas_allowed(&svcs, Some(&ask(&[("api", 0)]))).is_err());
        assert!(replicas_allowed(&svcs, Some(&ask(&[("api", 9)]))).is_err());
        assert!(replicas_allowed(&svcs, Some(&ask(&[("relay", 2)]))).is_err(), "one relay per machine");
        assert!(replicas_allowed(&svcs, Some(&ask(&[("agent", 2)]))).is_err());
        assert!(replicas_allowed(&svcs, Some(&ask(&[("home", 2)]))).is_err(), "home isn't in this registration");
        let old = replicas_allowed(&svcs, None).unwrap();
        assert_eq!(old, [("api".to_owned(), 1), ("chat".to_owned(), 1)].into(), "an old registration with no replicas means 1 of each");
        let guest = node("guest", "10.66.0.9", false);
        let theirs = allowed(&guest, &["agent".into()]).unwrap();
        assert!(replicas_allowed(&theirs, Some(&ask(&[("api", 2)]))).is_err(), "an untrusted node can't name api, so it can't ask for more of it");
        let body: Services = serde_json::from_str(r#"{"services":["api"]}"#).unwrap();
        assert!(body.replicas.is_none());
        let body: Services = serde_json::from_str(r#"{"services":["api"],"replicas":{"api":3},"later":true}"#).unwrap();
        assert_eq!(body.replicas.unwrap()["api"], 3);
    }

    fn with_instances(services: &[&str], replicas: &[(&str, u8)], healthy_keys: &[&str]) -> NodeInfo {
        let mut i = NodeInfo { services: services.iter().map(|s| s.to_string()).collect(), replicas: replicas.iter().map(|(k, v)| (k.to_string(), *v)).collect(), ..Default::default() };
        for k in healthy_keys {
            i.checks.insert(k.to_string(), healthy());
        }
        i
    }

    #[test]
    fn every_healthy_instance_of_the_best_tier_shares_the_traffic() {
        let mut reg = vec![node("thinkpad", "10.66.0.3", true), node("mini", "10.66.0.4", true), node("spare", "10.66.0.5", true)];
        reg[2].priority = 200;
        let mut f = Fleet::default();
        f.nodes.insert("thinkpad".into(), with_instances(&["api", "home"], &[("api", 3)], &["api", "api-2", "api-3", "home"]));
        f.nodes.insert("mini".into(), with_instances(&["api"], &[], &["api"]));
        f.nodes.insert("spare".into(), with_instances(&["api"], &[("api", 2)], &["api", "api-2"]));
        let up = f.upstreams(&reg, false, None);
        assert_eq!(up["api"], ["10.66.0.3:4000", "10.66.0.3:4012", "10.66.0.3:4013", "10.66.0.4:4000"], "two machines at one priority share one tier");
        assert_eq!(up["home"], ["10.66.0.3:4102"]);
        f.nodes.get_mut("thinkpad").unwrap().checks.insert("api-2".into(), Check::default());
        assert_eq!(f.upstreams(&reg, false, None)["api"], ["10.66.0.3:4000", "10.66.0.3:4013", "10.66.0.4:4000"], "one down leaves the others");
        f.nodes.get_mut("thinkpad").unwrap().checks.insert("api-9".into(), healthy());
        assert_eq!(f.upstreams(&reg, false, None)["api"].len(), 3, "a check past the registered count is never routed");
        for k in ["api", "api-3"] {
            f.nodes.get_mut("thinkpad").unwrap().checks.insert(k.into(), Check::default());
        }
        f.nodes.get_mut("mini").unwrap().checks.insert("api".into(), Check::default());
        assert_eq!(f.upstreams(&reg, false, None).get("api"), None, "the whole node tier down: the hub's tier, caddy's own config");
        f.hub_replicas.insert("api".into(), 3);
        f.hub.insert("api-2".into(), healthy());
        f.hub.insert("api-3".into(), Check::default());
        assert_eq!(f.upstreams(&reg, false, None)["api"], [HUB_UPSTREAM, "api-2:4000"], "the hub's own healthy instances");
        f.hub.insert("api".into(), Check::default());
        f.hub.insert("api-2".into(), Check::default());
        assert_eq!(f.upstreams(&reg, false, None)["api"], ["10.66.0.5:4000", "10.66.0.5:4012"], "the hub's tier down: the backup node's");
    }

    #[test]
    fn realtime_stays_on_the_hub_until_nodes_are_turned_on() {
        let reg = vec![node("thinkpad", "10.66.0.3", true)];
        let mut f = Fleet::default();
        f.nodes.insert("thinkpad".into(), with_instances(&["chat"], &[("chat", 2)], &["chat", "chat-2"]));
        assert_eq!(f.upstreams(&reg, false, None).get("chat"), None, "FLEET_SCALE_REALTIME off: no node gets chat");
        f.hub_replicas.insert("chat".into(), 2);
        f.hub.insert("chat-2".into(), healthy());
        assert_eq!(f.upstreams(&reg, false, None)["chat"], [HUB_UPSTREAM, "chat-2:4100"], "the hub's own count is CHAT_REPLICAS, so a roll can surge it");
        assert_eq!(f.upstreams(&reg, true, None)["chat"], ["10.66.0.3:4100", "10.66.0.3:4022"]);
    }

    #[test]
    fn a_surge_raises_the_hubs_count_and_lowering_it_forgets_the_extra_instance() {
        let reg: Vec<Node> = Vec::new();
        let mut f = Fleet::default();
        assert!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1).unwrap_err().contains("no healthy"), "a lone hub api can't drain");
        f.set_hub_replicas("api", 2);
        assert!(f.registered(HUB_MACHINE, "api", 2));
        assert!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1).is_err(), "the surge instance counts only once fleet saw it healthy");
        f.hub.insert("api-2".into(), healthy());
        assert_eq!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1), Ok(true));
        assert_eq!(f.upstreams(&reg, false, None)["api"], [HUB_UPSTREAM, "api-2:4000"]);
        lease(&mut f, HUB_MACHINE, "api", 2, 1000);
        f.set_hub_replicas("api", 1);
        assert!(!f.hub.contains_key("api-2") && f.drains.is_empty(), "the removed instance's check and drain go with it");
        assert_eq!(f.upstreams(&reg, false, None).get("api"), None);
    }

    fn rolling_fleet() -> (Vec<Node>, Fleet) {
        let reg = vec![node("thinkpad", "10.66.0.3", true)];
        let mut f = Fleet::default();
        f.nodes.insert("thinkpad".into(), with_instances(&["api", "home"], &[("api", 3)], &["api", "api-2", "api-3", "home"]));
        (reg, f)
    }

    fn lease(f: &mut Fleet, machine: &str, service: &str, i: u8, until: i64) {
        f.drains.insert(drain_key(machine, service, i), DrainLease { machine: machine.into(), service: service.into(), i, roll: "r1".into(), since: 0, until });
    }

    #[test]
    fn one_drain_per_service_and_a_drained_instance_leaves_caddy() {
        let (reg, mut f) = rolling_fleet();
        assert_eq!(f.may_drain(&reg, false, "thinkpad", "api", 2), Ok(true));
        lease(&mut f, "thinkpad", "api", 2, 1000);
        assert_eq!(f.upstreams(&reg, false, None)["api"], ["10.66.0.3:4000", "10.66.0.3:4013"], "the drained one is out of caddy's list");
        assert_eq!(f.may_drain(&reg, false, "thinkpad", "api", 2), Ok(false), "asking again for the same one is fine");
        let second = f.may_drain(&reg, false, "thinkpad", "api", 3).unwrap_err();
        assert!(second.contains("already draining"), "{second}");
        assert!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1).is_err(), "one drain per service, fleet-wide, the hub too");
        assert_eq!(f.may_drain(&reg, false, "thinkpad", "home", 1), Ok(true), "another service may drain at the same time");
        assert!(f.may_drain(&reg, false, "thinkpad", "api", 4).unwrap_err().contains("isn't registered"));
        assert!(f.may_drain(&reg, false, "elsewhere", "api", 1).is_err());
        assert!(f.may_drain(&reg, false, "thinkpad", "relay", 1).is_err(), "relay isn't rolled");
    }

    #[test]
    fn the_last_healthy_instance_is_never_drained() {
        let (reg, mut f) = rolling_fleet();
        for k in ["api-2", "api-3"] {
            f.nodes.get_mut("thinkpad").unwrap().checks.insert(k.into(), Check::default());
        }
        assert_eq!(f.may_drain(&reg, false, "thinkpad", "api", 1), Ok(true), "the hub's api still counts while it is healthy");
        f.hub.insert("api".into(), Check::default());
        let why = f.may_drain(&reg, false, "thinkpad", "api", 1).unwrap_err();
        assert!(why.contains("no healthy api"), "{why}");
        assert!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1).is_ok(), "the hub's own api may drain while the node's is healthy");
        f.nodes.get_mut("thinkpad").unwrap().checks.insert("api".into(), Check::default());
        f.hub.insert("api".into(), healthy());
        assert!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1).unwrap_err().contains("no healthy api"), "a single hub instance with nothing else: deploy.sh surges first");
        f.hub_replicas.insert("api".into(), 2);
        f.hub.insert("api-2".into(), healthy());
        assert_eq!(f.may_drain(&reg, false, HUB_MACHINE, "api", 1), Ok(true), "with the surge instance up it may");
        lease(&mut f, HUB_MACHINE, "api", 1, 1000);
        assert_eq!(f.upstreams(&reg, false, None)["api"], ["api-2:4000"], "the hub's first instance out, its surge in");
    }

    #[test]
    fn a_drain_past_its_lease_is_cleared() {
        let (reg, mut f) = rolling_fleet();
        lease(&mut f, "thinkpad", "api", 2, 500);
        assert!(f.expire(499).is_empty());
        let gone = f.expire(500);
        assert_eq!(gone.len(), 1);
        assert_eq!((gone[0].machine.as_str(), gone[0].i), ("thinkpad", 2));
        assert!(f.drains.is_empty());
        assert_eq!(f.upstreams(&reg, false, None)["api"].len(), 3, "health decides again");
    }

    #[test]
    fn done_needs_two_passes_in_a_row() {
        assert!(!passed_twice(&[]));
        assert!(!passed_twice(&[true]));
        assert!(!passed_twice(&[true, false, true, false]));
        assert!(passed_twice(&[false, true, true]));
    }

    #[test]
    fn a_fleet_restart_keeps_a_drain_and_the_roll() {
        let (reg, mut f) = rolling_fleet();
        lease(&mut f, "thinkpad", "api", 2, 1000);
        f.rolls.insert("thinkpad/api".into(), Roll { id: "r1".into(), machine: "thinkpad".into(), service: "api".into(), n: 3, k: 2, phase: "restarting".into(), instance: 2, started: 1, updated: 900, ..Default::default() });
        f.note(RollEvent { at: 900, machine: "thinkpad".into(), service: "api".into(), i: 2, k: 2, n: 3, phase: "restarting".into(), build: Some("a3f8c53".into()) });
        let dir = scratch("rolls");
        write_state(&dir, &serde_json::to_vec_pretty(&f).unwrap()).unwrap();
        let back = load(&dir);
        assert!(back.draining("thinkpad", "api", 2));
        assert_eq!(back.upstreams(&reg, false, None)["api"], ["10.66.0.3:4000", "10.66.0.3:4013"]);
        assert_eq!(back.rolls["thinkpad/api"].phase, "restarting");
        assert!(back.rolls["thinkpad/api"].active(950));
        assert!(!back.rolls["thinkpad/api"].active(900 + ROLL_STALE_SECS), "a roll nobody touched for 10 minutes isn't active");
        assert_eq!(back.events.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_event_ring_keeps_the_last_200() {
        let mut f = Fleet::default();
        for at in 0..250 {
            f.note(RollEvent { at, ..Default::default() });
        }
        assert_eq!(f.events.len(), EVENTS_KEPT);
        assert_eq!(f.events.front().map(|e| e.at), Some(50));
    }

    #[test]
    fn a_roll_request_is_checked_before_anything_moves() {
        let ok = |j: &str| roll_problem(&serde_json::from_str::<RollReq>(j).unwrap());
        assert_eq!(ok(r#"{"roll":"r-1","service":"api","i":2,"k":2,"n":3,"phase":"restarting","from":"a3f8c53","to":"9d01e22"}"#), None);
        assert_eq!(ok(r#"{"service":"home","i":1,"phase":"done"}"#), None);
        assert!(ok(r#"{"service":"relay","i":1,"phase":"restarting"}"#).is_some());
        assert!(ok(r#"{"service":"api","i":9,"phase":"restarting"}"#).is_some());
        assert!(ok(r#"{"service":"api","i":1,"phase":"exploding"}"#).is_some());
        assert!(count_problem(&serde_json::from_str::<RollReq>(r#"{"service":"api","i":1,"k":4,"n":3,"phase":"done"}"#).unwrap()).is_some());
        assert!(count_problem(&serde_json::from_str::<RollReq>(r#"{"service":"api","i":1,"k":1,"n":9,"phase":"done"}"#).unwrap()).is_some());
        assert!(ok(r#"{"service":"api","i":1,"phase":"done","to":"$(reboot)"}"#).is_some());
        assert!(ok(r#"{"roll":"a/b","service":"api","i":1,"phase":"done"}"#).is_some());
    }

    #[test]
    fn an_instance_above_the_registered_count_is_a_conflict_and_a_bad_body_is_not() {
        let (_, f) = rolling_fleet();
        let req = |j: &str| serde_json::from_str::<RollReq>(j).unwrap();
        assert_eq!(roll_refusal(&f, "thinkpad", &req(r#"{"roll":"t1","service":"api","i":2,"k":2,"n":3,"phase":"restarting"}"#)), None);
        let (status, why) = roll_refusal(&f, "thinkpad", &req(r#"{"roll":"t1","service":"api","i":4,"k":4,"n":3,"phase":"restarting"}"#)).unwrap();
        assert_eq!(status, StatusCode::CONFLICT, "{why}");
        assert!(why.contains("api-4 isn't registered"), "{why}");
        assert_eq!(roll_refusal(&f, "thinkpad", &req(r#"{"service":"api","i":4,"phase":"done"}"#)).map(|r| r.0), Some(StatusCode::CONFLICT));
        assert_eq!(roll_refusal(&f, "elsewhere", &req(r#"{"service":"api","i":1,"phase":"restarting"}"#)).map(|r| r.0), Some(StatusCode::CONFLICT));
        assert_eq!(roll_refusal(&f, "thinkpad", &req(r#"{"service":"api","i":9,"phase":"restarting"}"#)).map(|r| r.0), Some(StatusCode::BAD_REQUEST));
        assert_eq!(roll_refusal(&f, "thinkpad", &req(r#"{"service":"relay","i":1,"phase":"restarting"}"#)).map(|r| r.0), Some(StatusCode::BAD_REQUEST));
        assert_eq!(roll_refusal(&f, "thinkpad", &req(r#"{"service":"api","i":2,"k":3,"n":2,"phase":"restarting"}"#)).map(|r| r.0), Some(StatusCode::BAD_REQUEST));
    }

    #[test]
    fn a_route_is_found_by_any_dial_fleet_could_have_pushed() {
        let ips = vec!["10.66.0.3".to_owned()];
        assert_eq!(dial_service("10.66.0.3:4013", &ips).map(|s| s.name), Some("api"));
        assert_eq!(dial_service("10.66.0.3:4022", &ips).map(|s| s.name), Some("chat"));
        assert_eq!(dial_service("10.66.0.3:4101", &ips).map(|s| s.name), Some("events"));
        assert_eq!(dial_service("api-3:4000", &ips).map(|s| s.name), Some("api"));
        assert_eq!(dial_service("events-2:4100", &ips).map(|s| s.name), Some("events"));
        assert_eq!(dial_service("10.66.0.9:4013", &ips).map(|s| s.name), None, "not a paired address");
        assert_eq!(dial_service("10.66.0.3:4301", &ips).map(|s| s.name), None, "node-ctl is never an upstream");
        assert_eq!(dial_service("video:7880", &ips).map(|s| s.name), None);
        assert_eq!(dial_service("api-9:4000", &ips).map(|s| s.name), None);
        let servers = json!({ "srv0": { "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "10.66.0.3:4000" }, { "dial": "10.66.0.3:4012" }, { "dial": "10.66.0.3:4013" } ] } ] } ] } });
        let plan = plan_caddy(&servers, &BTreeMap::new(), &ips);
        assert_eq!(plan, vec![("/srv0/routes/0/handle/0/upstreams".to_owned(), json!([{ "dial": "api:4000" }]))], "a route with no hub dial is still fleet's, and goes back to the hub");
    }

    #[test]
    fn handle_errors_is_never_rewritten() {
        let servers = json!({ "srv0": {
            "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "api:4000" } ] } ] } ],
            "errors": { "routes": [ { "handle": [ { "handler": "reverse_proxy", "upstreams": [ { "dial": "api:4000" } ] } ] } ] }
        } });
        let mut want = BTreeMap::new();
        want.insert("api", vec!["10.66.0.3:4000".to_owned()]);
        let plan = plan_caddy(&servers, &want, &["10.66.0.3".to_owned()]);
        assert!(!plan.is_empty());
        assert!(plan.iter().all(|(p, _)| p.starts_with("/srv0/routes/")), "{plan:?}");
        let next = apply_plan(&servers, &plan).unwrap();
        assert_eq!(next["srv0"]["errors"], servers["srv0"]["errors"]);
    }

    #[test]
    fn a_tier_is_spread_by_least_conn_with_a_short_dial() {
        assert_eq!(load_balancing()["selection_policy"]["policy"], "least_conn");
        assert_eq!(load_balancing()["try_duration"], 2_000_000_000u64);
        assert_eq!(transport(None), json!({ "protocol": "http", "dial_timeout": 1_000_000_000u64 }));
        let mine = json!({ "protocol": "http", "read_buffer_size": 4096 });
        assert_eq!(transport(Some(&mine)), json!({ "protocol": "http", "read_buffer_size": 4096, "dial_timeout": 1_000_000_000u64 }), "a transport the Caddyfile set keeps its fields");
    }

    #[test]
    fn the_hub_counts_come_from_its_env() {
        let env: BTreeMap<&str, &str> = [("API_REPLICAS", "3"), ("CHAT_REPLICAS", "9"), ("HOME_REPLICAS", "x")].into();
        let get = |k: &str| env.get(k).map(|v| v.to_string());
        let r = hub_replicas(&get);
        assert_eq!(r, [("api".to_owned(), 3), ("chat".to_owned(), 1), ("events".to_owned(), 1), ("home".to_owned(), 1)].into());
        let f = Fleet { hub_replicas: r, ..Default::default() };
        assert_eq!(f.hub_keys(), ["api", "api-2", "api-3", "chat", "events", "home", "relay"].map(String::from).into());
        assert!(f.hub_healthy("api", 1), "the hub's first instance counts before fleet has checked it");
        assert!(!f.hub_healthy("api", 2), "an extra one only once it passed");
    }

    #[test]
    fn a_registration_keeps_only_the_checks_of_its_instances() {
        let mut i = with_instances(&["api", "agent", "relay"], &[("api", 2)], &["api", "api-2", "api-3", "relay", "chat"]);
        let keep = i.check_keys();
        i.checks.retain(|k, _| keep.contains(k));
        assert_eq!(i.checks.keys().cloned().collect::<Vec<_>>(), ["api", "api-2", "relay"]);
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
