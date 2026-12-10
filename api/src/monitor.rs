use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, DurationRound, SecondsFormat, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio::task::JoinSet;

use crate::agent::{round, ApiHealth, ApiRun, Container, Link, Sample};
use crate::monitor_gate::Gate;
use crate::timings;

const PAGE: &str = include_str!("monitor.html");
const LOGIN: &str = include_str!("monitor-login.html");
const ICON_32: &[u8] = include_bytes!("stats-icon-32.png");
const ICON_180: &[u8] = include_bytes!("stats-icon-180.png");
const STORE_FILE: &str = "monitor.json";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const KEEP_HOURS: usize = 24 * 7;
const KEEP_EVENTS: usize = 200;
const KEEP_POLLS: usize = 10;
const POLL_PATH: &str = "/api/health";
const AGENT_PATH: &str = "/health";
const KEEP_ERRORS: usize = 100;
const ERRORS_PULL: usize = 50;
const DEPLOYS_KEEP: usize = 1000;
const DEPLOYS_FRESH: Duration = Duration::from_secs(30);
const DEPLOYS_FULL_EVERY: Duration = Duration::from_secs(600);
pub(crate) const MAX_FLEET_TARGETS: usize = 20;
const METRICS_FILE: &str = "metrics.json";
const METRICS_SAVE_EVERY: Duration = Duration::from_secs(300);
const TIERS: [(&str, i64, usize); 3] = [("1h", 15, 240), ("24h", 120, 720), ("7d", 900, 672)];
const HOST_SERIES: [&str; 16] = ["cpu_pct", "steal_pct", "iowait_pct", "load1", "mem_used", "swap_used", "disk_used", "rx_bps", "tx_bps", "psi_cpu", "psi_memory", "psi_io", "net_ms", "rtt_ms", "server_ms", "lag_ms"];
const PUSH_MAX_BYTES: usize = 8 << 20;
const PUSH_KEEP: usize = 240;
const CONTAINER_SERIES: [&str; 7] = ["cpu_pct", "mem_bytes", "rx_bps", "tx_bps", "read_bps", "write_bps", "pids"];

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Target {
    name: String,
    url: String,
    token: Option<String>,
    #[serde(default)]
    off: bool,
    #[serde(default)]
    fleet: bool,
}

impl std::fmt::Debug for Target {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Target")
            .field("name", &self.name)
            .field("url", &self.url)
            .field("token", &self.token.as_ref().map(|_| "<set>"))
            .field("off", &self.off)
            .field("fleet", &self.fleet)
            .finish()
    }
}

const FLEET_EVERY: Duration = Duration::from_secs(30);
const FLEET_FILE: &str = "fleet-targets.json";
const FLEET_NET: &str = "10.66.0.0/16";
const FLEET_AGENT_PORT: u16 = 4300;
const FLEET_API_PORT: u16 = 4000;
const OVERVIEW: [&str; 13] = ["version", "deployed_at", "build", "env", "live", "video", "postgres", "redis", "debug_db", "errors_dropped", "up_secs", "video_up_secs", "video_build"];
const FLEET_DROP_AFTER: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Net {
    base: u32,
    mask: u32,
}

impl Net {
    fn parse(s: &str) -> Option<Net> {
        let (addr, bits) = s.trim().split_once('/')?;
        let ip: std::net::Ipv4Addr = addr.parse().ok()?;
        let bits: u32 = bits.parse().ok().filter(|b| *b <= 32)?;
        let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
        Some(Net { base: u32::from(ip) & mask, mask })
    }

    fn contains(&self, ip: std::net::Ipv4Addr) -> bool {
        u32::from(ip) & self.mask == self.base
    }
}

struct Config {
    targets: Vec<Target>,
    targets_url: Option<String>,
    targets_token: Option<String>,
    fleet_net: Net,
    probes: Vec<Target>,
    webhook: Option<String>,
    check_every: Duration,
    errors_every: Duration,
    metrics_every: Duration,
    down_after: u32,
    data_dir: PathBuf,
    port: u16,
    push_port: Option<u16>,
    build: String,
    hub_ip: Option<String>,
}

#[derive(Clone)]
struct App {
    cfg: Arc<Config>,
    targets: Arc<std::sync::RwLock<Arc<Vec<Target>>>>,
    machines: Arc<std::sync::RwLock<HashMap<String, Machine>>>,
    rolls: Arc<std::sync::RwLock<Value>>,
    store: Arc<Mutex<Store>>,
    metrics: Arc<Mutex<HashMap<String, History>>>,
    faults: Arc<Mutex<crate::fault_log::Log>>,
    started: Instant,
    boxes: reqwest::Client,
    fleet_http: reqwest::Client,
    reach: reqwest::Client,
    hooks: reqwest::Client,
    gate: Arc<Gate>,
    deploy_log: Arc<Mutex<DeployCache>>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Store {
    targets: Vec<TargetState>,
    probes: Vec<TargetState>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
enum Status {
    #[default]
    Unknown,
    Up,
    Down,
    Off,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct TargetState {
    name: String,
    url: String,
    status: Status,
    since: Option<DateTime<Utc>>,
    failures: u32,
    failing_since: Option<DateTime<Utc>>,
    checked_at: Option<DateTime<Utc>>,
    last_ok: Option<DateTime<Utc>>,
    latency_ms: Option<u64>,
    http_status: Option<u16>,
    reason: Option<String>,
    health: Option<Value>,
    health_path: Option<String>,
    hours: VecDeque<Hour>,
    recent: VecDeque<ApiRun>,
    events: VecDeque<Event>,
    errors: Vec<Value>,
    errors_status: Option<String>,
    errors_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Hour {
    start: DateTime<Utc>,
    checks: u32,
    failed: u32,
}

#[derive(Serialize, Deserialize, Clone)]
struct Event {
    at: DateTime<Utc>,
    kind: String,
    text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Point {
    t: i64,
    n: u32,
    h: Vec<Option<f64>>,
    c: BTreeMap<String, Vec<Option<f64>>>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct History {
    latest: Option<Sample>,
    tiers: Vec<VecDeque<Point>>,
    status: Option<String>,
    checked_at: Option<DateTime<Utc>>,
    agent: Option<Value>,
    timings: timings::History,
    agent_failures: u32,
    agent_down: bool,
    pushed_at: Option<DateTime<Utc>>,
}

fn agent_check(h: &mut History, name: &str, result: Result<(), &str>, down_after: u32) -> Option<(&'static str, String)> {
    match result {
        Ok(()) => {
            h.agent_failures = 0;
            if !h.agent_down {
                return None;
            }
            h.agent_down = false;
            Some(("agent-up", format!("{name} agent UP")))
        }
        Err(why) => {
            h.agent_failures += 1;
            if h.agent_down || h.agent_failures < down_after {
                return None;
            }
            h.agent_down = true;
            Some(("agent-down", format!("{name} agent DOWN: {why}")))
        }
    }
}

fn host_values(s: &Sample) -> Vec<Option<f64>> {
    let h = &s.host;
    let b = |v: Option<u64>| v.map(|x| x as f64);
    let net = h.net.as_ref();
    let link = s.link.as_ref();
    vec![
        h.cpu_pct,
        h.steal_pct,
        h.iowait_pct,
        h.load1,
        b(h.mem_used),
        b(h.swap_used),
        h.disk.first().map(|d| d.used as f64),
        net.and_then(|n| n.rx_bps),
        net.and_then(|n| n.tx_bps),
        h.pressure.cpu,
        h.pressure.memory,
        h.pressure.io,
        link.and_then(|l| l.rtt_ms).map(|r| r / 2.0),
        link.and_then(|l| l.rtt_ms),
        link.and_then(|l| l.server_ms),
        link.and_then(|l| l.lag_ms),
    ]
}

fn container_values(c: &Container) -> Vec<Option<f64>> {
    let b = |v: Option<u64>| v.map(|x| x as f64);
    vec![c.cpu_pct, b(c.mem_bytes), c.rx_bps, c.tx_bps, c.read_bps, c.write_bps, b(c.pids)]
}

fn compact(v: f64) -> f64 {
    round(v, if v.abs() >= 1000.0 { 0 } else { 2 })
}

fn mix(into: &mut [Option<f64>], new: &[Option<f64>], n: u32) {
    for (a, b) in into.iter_mut().zip(new) {
        *a = match (*a, *b) {
            (Some(x), Some(y)) => Some(compact((x * n as f64 + y) / (n as f64 + 1.0))),
            (None, y) => y,
            (x, None) => x,
        };
    }
}

fn fold(tier: &mut VecDeque<Point>, width: i64, keep: usize, t: i64, h: &[Option<f64>], c: &BTreeMap<String, Vec<Option<f64>>>) {
    let start = t - t.rem_euclid(width);
    match tier.back_mut() {
        Some(p) if p.t == start => {
            mix(&mut p.h, h, p.n);
            for (name, vals) in c {
                match p.c.get_mut(name) {
                    Some(old) => mix(old, vals, p.n),
                    None => {
                        p.c.insert(name.clone(), vals.clone());
                    }
                }
            }
            p.n += 1;
        }
        Some(p) if p.t > start => {}
        _ => tier.push_back(Point { t: start, n: 1, h: h.to_vec(), c: c.clone() }),
    }
    let oldest = start - width * keep as i64;
    while tier.len() > keep || tier.front().is_some_and(|p| p.t <= oldest) {
        tier.pop_front();
    }
}

impl History {
    fn add(&mut self, mut s: Sample) {
        if self.latest.as_ref().is_some_and(|l| l.at >= s.at) {
            return;
        }
        let rows = std::mem::take(&mut s.timings);
        self.timings.add(s.at.timestamp(), &rows);
        self.tiers.resize_with(TIERS.len(), VecDeque::new);
        let h: Vec<Option<f64>> = host_values(&s).into_iter().map(|v| v.map(compact)).collect();
        let c: BTreeMap<String, Vec<Option<f64>>> = s
            .containers
            .iter()
            .filter(|c| c.state == "running")
            .map(|c| (c.name.clone(), container_values(c).into_iter().map(|v| v.map(compact)).collect()))
            .collect();
        for (tier, (_, width, keep)) in self.tiers.iter_mut().zip(TIERS) {
            fold(tier, width, keep, s.at.timestamp(), &h, &c);
        }
        self.latest = Some(s);
    }

    fn series(&self, tier: usize) -> Value {
        let empty = VecDeque::new();
        let pts = self.tiers.get(tier).unwrap_or(&empty);
        let host: serde_json::Map<String, Value> =
            HOST_SERIES.iter().enumerate().map(|(i, name)| (name.to_string(), json!(pts.iter().map(|p| p.h.get(i).copied().flatten()).collect::<Vec<_>>()))).collect();
        let names: BTreeSet<&String> = pts.iter().flat_map(|p| p.c.keys()).collect();
        let containers: serde_json::Map<String, Value> = names
            .into_iter()
            .map(|name| {
                let per: serde_json::Map<String, Value> = CONTAINER_SERIES
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (s.to_string(), json!(pts.iter().map(|p| p.c.get(name).and_then(|v| v.get(i).copied().flatten())).collect::<Vec<_>>())))
                    .collect();
                (name.clone(), Value::Object(per))
            })
            .collect();
        json!({
            "t": pts.iter().map(|p| p.t).collect::<Vec<_>>(),
            "host": host,
            "containers": containers,
        })
    }

    fn summary(&self) -> Value {
        let latest = self.latest.as_ref();
        json!({
            "status": self.status,
            "checked_at": self.checked_at,
            "at": latest.map(|s| s.at),
            "host": latest.map(|s| &s.host),
            "containers": latest.map(|s| s.containers.iter().filter(|c| c.state == "running").count()),
            "problems": latest.map(|s| &s.problems),
            "site": latest.and_then(|s| s.site.as_ref()),
        })
    }
}

struct Probe {
    ok: bool,
    status: Option<u16>,
    latency_ms: u64,
    body: Option<Value>,
    reason: Option<String>,
}

async fn health_at(client: &reqwest::Client, url: &str, path: &str) -> Probe {
    let t0 = Instant::now();
    let res = client.get(format!("{url}{path}")).send().await;
    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Err(e) => Probe { ok: false, status: None, latency_ms, body: None, reason: Some(error_text(&e)) },
        Ok(res) => {
            let status = res.status().as_u16();
            let body: Option<Value> = res.json().await.ok();
            if path == AGENT_PATH {
                let agent = body.as_ref().filter(|b| b.get("ok").and_then(Value::as_bool) == Some(true) && b.get("samples").is_some());
                let ok = status == 200 && agent.is_some();
                let body = agent.map(|b| json!({ "ok": true, "agent_up_secs": b.get("up_secs"), "agent_build": b.get("build") }));
                let reason = (!ok).then(|| if status == 200 { format!("{status}, but not an agent's {AGENT_PATH}") } else { describe_failure(status, None) });
                return Probe { ok, status: Some(status), latency_ms, body, reason };
            }
            let ok = status == 200;
            let reason = (!ok).then(|| describe_failure(status, body.as_ref()));
            Probe { ok, status: Some(status), latency_ms, body, reason }
        }
    }
}

async fn probe(client: &reqwest::Client, url: &str, first: &str) -> (Probe, &'static str) {
    let (first, other) = if first == AGENT_PATH { (AGENT_PATH, POLL_PATH) } else { (POLL_PATH, AGENT_PATH) };
    let p = health_at(client, url, first).await;
    if p.status != Some(404) {
        return (p, first);
    }
    let q = health_at(client, url, other).await;
    if q.ok {
        (q, other)
    } else {
        (p, first)
    }
}

async fn reach(client: &reqwest::Client, url: &str) -> Probe {
    let t0 = Instant::now();
    let res = client.get(url).send().await;
    let latency_ms = t0.elapsed().as_millis() as u64;
    match res {
        Ok(res) => {
            let status = res.status().as_u16();
            let ok = status < 500;
            Probe { ok, status: Some(status), latency_ms, body: None, reason: (!ok).then(|| format!("{status}: the server answers with an error")) }
        }
        Err(e) => Probe { ok: false, status: None, latency_ms, body: None, reason: Some(error_text(&e)) },
    }
}

fn probe_timing(url: &str, p: &Probe) -> timings::Timing {
    let us = p.latency_ms * 1000;
    timings::Timing {
        kind: "probe".into(),
        method: "GET".into(),
        name: url.to_owned(),
        src: "monitor".into(),
        n: 1,
        err: (!p.ok) as u64,
        sum_us: us,
        max_us: us,
        b: vec![(timings::bucket(us) as u16, 1)],
        ..Default::default()
    }
}

fn error_text(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return format!("no answer in {}s", PROBE_TIMEOUT.as_secs());
    }
    let mut parts: Vec<String> = vec![];
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(e);
    while let Some(err) = cur {
        let s = err.to_string();
        let wrapper = s.starts_with("error sending request") || s.starts_with("client error") || s.starts_with("error trying to connect");
        let repeat = parts.last().is_some_and(|p| p.contains(&s));
        if !wrapper && !repeat {
            parts.push(s);
        }
        cur = err.source();
    }
    if parts.is_empty() {
        parts.push(e.to_string());
    }
    let text = parts.join(": ");
    let text = match e.url() {
        Some(u) => text.replace(&format!(" for url ({u})"), ""),
        None => text,
    };
    text.chars().take(200).collect()
}

fn describe_failure(status: u16, body: Option<&Value>) -> String {
    if let Some(err) = body.and_then(|b| b.get("error")).and_then(Value::as_str) {
        return format!("{status}: {err}");
    }
    let down: Vec<&str> = ["postgres", "redis"]
        .into_iter()
        .filter(|k| body.and_then(|b| b.get(*k)).and_then(Value::as_bool) == Some(false))
        .collect();
    match (status, down.is_empty()) {
        (_, false) => format!("{status}: {} down", down.join(" and ")),
        (502 | 503 | 504, true) if body.is_none() => format!("{status}: caddy answers, the api behind it does not"),
        _ => format!("{status}"),
    }
}

fn fleet_api_url(agent: &str) -> Option<String> {
    url_ip(agent).map(|ip| format!("http://{ip}:{FLEET_API_PORT}"))
}

fn with_api(p: &mut Probe, api: Probe) {
    let Some(Value::Object(body)) = p.body.as_mut() else { return };
    if let Some(Value::Object(a)) = &api.body {
        for k in OVERVIEW {
            if let Some(v) = a.get(k) {
                body.insert(k.into(), v.clone());
            }
        }
    }
    if !api.ok {
        body.insert("api_reason".into(), json!(api.reason.unwrap_or_else(|| "no answer".into())));
    }
}

fn apply(t: &mut TargetState, p: Probe, now: DateTime<Utc>, down_after: u32) -> Vec<String> {
    let who = t.name.clone();
    apply_as(t, &who, p, now, down_after)
}

fn apply_as(t: &mut TargetState, who: &str, p: Probe, now: DateTime<Utc>, down_after: u32) -> Vec<String> {
    let hour = now.duration_trunc(TimeDelta::hours(1)).unwrap_or(now);
    match t.hours.back_mut() {
        Some(h) if h.start == hour => {
            h.checks += 1;
            h.failed += (!p.ok) as u32;
        }
        _ => t.hours.push_back(Hour { start: hour, checks: 1, failed: (!p.ok) as u32 }),
    }
    while t.hours.len() > KEEP_HOURS {
        t.hours.pop_front();
    }

    let mut changes: Vec<(&str, String)> = vec![];
    if let (Some(prev), Some(cur)) = (t.health.as_ref(), p.body.as_ref()) {
        for (field, what) in [("up_secs", "api"), ("video_up_secs", "video"), ("agent_up_secs", "agent")] {
            if let (Some(a), Some(b)) = (prev.get(field).and_then(Value::as_u64), cur.get(field).and_then(Value::as_u64)) {
                if b < a {
                    changes.push(("restart", format!("{what} restarted (had been up {})", human(a))));
                }
            }
        }
        for (field, what) in [("build", "api build"), ("video_build", "video build"), ("agent_build", "agent build"), ("version", "release")] {
            if let (Some(a), Some(b)) = (prev.get(field).and_then(Value::as_str), cur.get(field).and_then(Value::as_str)) {
                if a != b {
                    changes.push(("build", format!("{what} {a} → {b}")));
                }
            }
        }
    }
    for (kind, text) in changes {
        push_event(t, now, kind, text);
    }

    let mut alerts = vec![];
    if p.ok {
        t.last_ok = Some(now);
        let was = t.status;
        t.failures = 0;
        t.failing_since = None;
        if was != Status::Up {
            let text = match (was, t.since) {
                (Status::Down, Some(since)) => format!("{who} UP after {}", human((now - since).num_seconds().max(0) as u64)),
                _ => format!("{who} UP"),
            };
            push_event(t, now, "up", text.clone());
            if was == Status::Down {
                alerts.push(text);
            }
            t.status = Status::Up;
            t.since = Some(now);
        }
    } else {
        t.failures += 1;
        if t.failing_since.is_none() {
            t.failing_since = Some(now);
        }
        if t.status != Status::Down && t.failures >= down_after {
            let text = format!("{who} DOWN: {}", p.reason.clone().unwrap_or_else(|| "no answer".into()));
            push_event(t, now, "down", text.clone());
            alerts.push(text);
            t.status = Status::Down;
            t.since = t.failing_since;
        }
    }

    t.recent.push_front(ApiRun { at: Some(now), ok: p.ok, status: p.status, ms: p.latency_ms, error: p.reason.as_deref().map(crate::agent::api_error) });
    t.recent.truncate(KEEP_POLLS);
    t.checked_at = Some(now);
    t.latency_ms = Some(p.latency_ms);
    t.http_status = p.status;
    t.reason = p.reason;
    if p.body.is_some() {
        t.health = p.body;
    }
    alerts
}

fn push_event(t: &mut TargetState, at: DateTime<Utc>, kind: &str, text: String) {
    t.events.push_back(Event { at, kind: kind.into(), text });
    while t.events.len() > KEEP_EVENTS {
        t.events.pop_front();
    }
}

fn human(secs: u64) -> String {
    let (d, h, m, s) = (secs / 86400, secs % 86400 / 3600, secs % 3600 / 60, secs % 60);
    match (d, h, m) {
        (0, 0, 0) => format!("{s}s"),
        (0, 0, _) => format!("{m}m {s:02}s"),
        (0, _, _) => format!("{h}h {m:02}m"),
        _ => format!("{d}d {h}h"),
    }
}

fn uptime(hours: &VecDeque<Hour>, last: usize) -> Option<f64> {
    let (checks, failed) = hours.iter().rev().take(last).fold((0u64, 0u64), |(c, f), h| (c + h.checks as u64, f + h.failed as u64));
    (checks > 0).then(|| 100.0 * (checks - failed) as f64 / checks as f64)
}

async fn pull_errors(client: &reqwest::Client, t: &Target) -> Result<Vec<Value>, String> {
    let Some(token) = &t.token else { return Err("no OPS_TOKEN for this box".into()) };
    let res = client
        .get(format!("{}/api/errors?limit={ERRORS_PULL}", t.url))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| error_text(&e))?;
    match res.status().as_u16() {
        200 => res.json::<Vec<Value>>().await.map_err(|e| format!("bad json: {e}")),
        401 => Err("401: token refused. OPS_TOKENS here and OPS_TOKEN in that box's .env must match".into()),
        404 => Err("404: that box has no ADMIN_NAMES and no OPS_TOKEN, so the route is off".into()),
        503 => Err("503: that api has no debug database".into()),
        code => Err(format!("{code}")),
    }
}

#[derive(Deserialize)]
struct MetricsAnswer {
    #[serde(default)]
    agent: Option<Value>,
    #[serde(default)]
    samples: Vec<Sample>,
}

async fn pull_metrics(client: &reqwest::Client, t: &Target, since: Option<DateTime<Utc>>) -> Result<MetricsAnswer, String> {
    let Some(token) = &t.token else { return Err("no OPS_TOKEN for this box".into()) };
    let since = since.unwrap_or(DateTime::UNIX_EPOCH).to_rfc3339_opts(SecondsFormat::Micros, true);
    let res = client.get(format!("{}/api/metrics", t.url)).query(&[("since", since)]).bearer_auth(token).send().await.map_err(|e| error_text(&e))?;
    match res.status().as_u16() {
        200 => res.json::<MetricsAnswer>().await.map_err(|e| format!("bad json: {e}")),
        401 => Err("401: token refused. OPS_TOKENS here and OPS_TOKEN in that box's .env must match".into()),
        404 => Err("404: that box has no OPS_TOKEN for its agent, or its Caddyfile predates /api/metrics".into()),
        code @ (502 | 503 | 504) => Err(format!("{code}: caddy answers, the agent behind it does not")),
        code => Err(format!("{code}")),
    }
}

fn merge_errors(t: &mut TargetState, rows: Vec<Value>) {
    let known: HashSet<i64> = t.errors.iter().filter_map(|r| r.get("id").and_then(Value::as_i64)).collect();
    t.errors.extend(rows.into_iter().filter(|r| r.get("id").and_then(Value::as_i64).is_some_and(|id| !known.contains(&id))));
    t.errors.sort_by_key(|r| std::cmp::Reverse(r.get("id").and_then(Value::as_i64).unwrap_or(0)));
    t.errors.truncate(KEEP_ERRORS);
}

async fn load(dir: &Path) -> Store {
    let path = dir.join(STORE_FILE);
    match tokio::fs::read(&path).await {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(store) => store,
            Err(e) => {
                let bad = dir.join(format!("{STORE_FILE}.bad"));
                log::warn!("{} is not readable ({e}); starting over, the old one is at {}", path.display(), bad.display());
                let _ = tokio::fs::rename(&path, &bad).await;
                Store::default()
            }
        },
        Err(_) => Store::default(),
    }
}

async fn save(store: &Store, dir: &Path) -> anyhow::Result<()> {
    let tmp = dir.join(format!("{STORE_FILE}.tmp"));
    tokio::fs::write(&tmp, serde_json::to_vec(store)?).await?;
    tokio::fs::rename(&tmp, dir.join(STORE_FILE)).await?;
    Ok(())
}

async fn load_metrics(dir: &Path, names: &[String]) -> HashMap<String, History> {
    let path = dir.join(METRICS_FILE);
    let mut stored: HashMap<String, History> = match tokio::fs::read(&path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log::warn!("{} is not readable ({e}); metrics history starts over", path.display());
            HashMap::new()
        }),
        Err(_) => HashMap::new(),
    };
    names.iter().map(|n| (n.clone(), stored.remove(n).unwrap_or_default())).collect()
}

async fn save_metrics(app: &App) {
    let bytes = {
        let m = app.metrics.lock().await;
        serde_json::to_vec(&*m)
    };
    let dir = &app.cfg.data_dir;
    let tmp = dir.join(format!("{METRICS_FILE}.tmp"));
    let result = match bytes {
        Ok(b) => match tokio::fs::write(&tmp, b).await {
            Ok(()) => tokio::fs::rename(&tmp, dir.join(METRICS_FILE)).await.map_err(anyhow::Error::from),
            Err(e) => Err(e.into()),
        },
        Err(e) => Err(e.into()),
    };
    if let Err(e) = result {
        log::error!("could not write {}: {e}", dir.join(METRICS_FILE).display());
    }
}

fn line_up(what: &str, mut stored: Vec<TargetState>, want: &[Target]) -> Vec<TargetState> {
    let mut out = Vec::with_capacity(want.len());
    for t in want {
        let mut s = match stored.iter().position(|s| s.name == t.name) {
            Some(i) => stored.swap_remove(i),
            None => TargetState { name: t.name.clone(), ..Default::default() },
        };
        if s.url != t.url {
            s.health_path = None;
        }
        s.url = t.url.clone();
        out.push(s);
    }
    for gone in &stored {
        log::info!("{}: not in {what} any more, its history goes", gone.name);
    }
    out
}

fn reconcile(stored: Store, targets: &[Target], probes: &[Target]) -> Store {
    let mut out = line_up("TARGETS", stored.targets, targets);
    for (s, t) in out.iter_mut().zip(targets) {
        if t.fleet {
            s.errors.clear();
            s.errors_status = None;
        } else if t.token.is_none() {
            s.errors_status = Some("no OPS_TOKEN for this box".into());
        }
    }
    Store { targets: out, probes: line_up("PROBES", stored.probes, probes) }
}

impl App {
    fn client(&self, t: &Target) -> reqwest::Client {
        if t.fleet { self.fleet_http.clone() } else { self.boxes.clone() }
    }

    fn targets(&self) -> Arc<Vec<Target>> {
        self.targets.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

fn mark_off(states: &mut [TargetState], targets: &[Target], now: DateTime<Utc>) {
    for s in states.iter_mut() {
        let off = targets.iter().any(|t| t.name == s.name && t.off);
        if off && s.status != Status::Off {
            s.status = Status::Off;
            s.since = Some(now);
            s.failures = 0;
            s.failing_since = None;
            push_event(s, now, "off", format!("{} switched off on purpose", s.name));
        } else if !off && s.status == Status::Off {
            s.status = Status::Unknown;
            s.since = Some(now);
            push_event(s, now, "on", format!("{} switched back on", s.name));
        }
    }
}

fn fleet_url(raw: &str, net: &Net) -> Result<String, &'static str> {
    let u = url::Url::parse(raw).map_err(|_| "not a url")?;
    if u.scheme() != "http" {
        return Err("not http");
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("has a login in it");
    }
    if u.query().is_some() || u.fragment().is_some() {
        return Err("has a query");
    }
    if !matches!(u.path(), "" | "/") {
        return Err("has a path");
    }
    let Some(url::Host::Ipv4(ip)) = u.host() else { return Err("not an ipv4 address") };
    if !net.contains(ip) {
        return Err("outside STATS_FLEET_NET");
    }
    if u.port() != Some(FLEET_AGENT_PORT) {
        return Err("not the agent port 4300");
    }
    Ok(format!("http://{ip}:{FLEET_AGENT_PORT}"))
}

fn fleet_name_ok(name: &str) -> bool {
    !name.is_empty() && name.len() <= 32 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[derive(Debug, PartialEq)]
struct FleetRow {
    target: Target,
    state: String,
    machine: Machine,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
struct Machine {
    ip: Option<String>,
    priority: Option<u16>,
    trusted: Option<bool>,
    state: Option<String>,
}

fn url_ip(raw: &str) -> Option<String> {
    match url::Url::parse(raw).ok()?.host() {
        Some(url::Host::Ipv4(ip)) => Some(ip.to_string()),
        _ => None,
    }
}

fn net_ip(raw: &str, net: &Net) -> Option<String> {
    raw.trim().parse::<std::net::Ipv4Addr>().ok().filter(|ip| net.contains(*ip)).map(|ip| ip.to_string())
}

#[derive(Default)]
struct FleetTracker {
    current: Vec<Target>,
    machines: HashMap<String, Machine>,
    missing: HashMap<String, u32>,
    seen_online: HashSet<String>,
    warned: HashSet<String>,
}

impl FleetTracker {
    fn warn_once(&mut self, key: String, msg: impl FnOnce() -> String) {
        if self.warned.insert(key) {
            log::warn!("{}", msg());
        }
    }

    fn rows(&mut self, body: &[u8], net: &Net) -> Result<Vec<FleetRow>, String> {
        #[derive(Deserialize)]
        struct Row {
            name: String,
            url: String,
            token: Option<String>,
            #[serde(default)]
            state: String,
            #[serde(default)]
            ip: Option<Value>,
            #[serde(default)]
            priority: Option<Value>,
            #[serde(default)]
            trusted: Option<Value>,
        }
        let rows: Vec<Row> = serde_json::from_slice(body).map_err(|e| format!("bad json: {e}"))?;
        let mut out: Vec<FleetRow> = Vec::new();
        for r in rows {
            if !fleet_name_ok(&r.name) {
                self.warn_once(format!("name\u{1f}{}", r.name), || format!("STATS_TARGETS_URL: skipping a machine with a bad name {:?}", r.name));
                continue;
            }
            let url = match fleet_url(&r.url, net) {
                Ok(u) => u,
                Err(why) => {
                    self.warn_once(format!("url\u{1f}{}", r.name), || format!("STATS_TARGETS_URL: skipping {}: its url {why}", r.name));
                    continue;
                }
            };
            if out.iter().any(|o| o.target.name == r.name) {
                continue;
            }
            if out.len() >= MAX_FLEET_TARGETS {
                self.warn_once(format!("cap\u{1f}{}", r.name), || format!("STATS_TARGETS_URL: skipping {}: past the {MAX_FLEET_TARGETS}-machine cap", r.name));
                continue;
            }
            let machine = Machine {
                ip: r.ip.as_ref().and_then(Value::as_str).and_then(|ip| net_ip(ip, net)).or_else(|| url_ip(&url)),
                priority: r.priority.as_ref().and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()),
                trusted: r.trusted.as_ref().and_then(Value::as_bool),
                state: Some(r.state.clone()).filter(|s| !s.is_empty()),
            };
            out.push(FleetRow { target: Target { name: r.name, url, token: r.token.filter(|t| !t.is_empty()), off: false, fleet: true }, state: r.state, machine });
        }
        Ok(out)
    }

    fn seed(&mut self, saved: Vec<Target>, net: &Net) {
        self.current = saved
            .into_iter()
            .filter(|t| fleet_name_ok(&t.name) && fleet_url(&t.url, net).is_ok())
            .take(MAX_FLEET_TARGETS)
            .map(|t| Target { fleet: true, ..t })
            .collect();
    }

    fn update(&mut self, rows: Vec<FleetRow>) -> Vec<Target> {
        let known: HashSet<String> = self.current.iter().map(|t| t.name.clone()).collect();
        let mut kept = Vec::new();
        for old in std::mem::take(&mut self.current) {
            if rows.iter().any(|r| r.target.name == old.name) {
                continue;
            }
            let n = self.missing.entry(old.name.clone()).or_insert(0);
            *n += 1;
            if *n < FLEET_DROP_AFTER {
                kept.push(old);
            } else {
                log::info!("{}: missing from STATS_TARGETS_URL {FLEET_DROP_AFTER} times in a row, its history goes", old.name);
                self.missing.remove(&old.name);
                self.seen_online.remove(&old.name);
            }
        }
        let mut room = MAX_FLEET_TARGETS.saturating_sub(kept.len());
        let mut new_room = room.saturating_sub(rows.iter().filter(|r| known.contains(&r.target.name)).count());
        let mut out = Vec::with_capacity(MAX_FLEET_TARGETS);
        for r in rows {
            let is_new = !known.contains(&r.target.name);
            if room == 0 || (is_new && new_room == 0) {
                self.warn_once(format!("cap\u{1f}{}", r.target.name), || format!("STATS_TARGETS_URL: {} waits, {MAX_FLEET_TARGETS} machines are already watched", r.target.name));
                continue;
            }
            room -= 1;
            if is_new {
                new_room -= 1;
            }
            let mut t = r.target;
            if r.state == "online" {
                self.seen_online.insert(t.name.clone());
            }
            t.off = r.state == "offline-expected" || (r.state == "unknown" && !self.seen_online.contains(&t.name));
            self.missing.remove(&t.name);
            self.machines.insert(t.name.clone(), r.machine);
            out.push(t);
        }
        out.extend(kept);
        self.machines.retain(|name, _| out.iter().any(|t| &t.name == name));
        self.current = out.clone();
        out
    }

    fn machines(&self) -> HashMap<String, Machine> {
        self.current
            .iter()
            .map(|t| (t.name.clone(), self.machines.get(&t.name).cloned().unwrap_or_else(|| Machine { ip: url_ip(&t.url), ..Default::default() })))
            .collect()
    }

    fn with_static(&mut self, fixed: &[Target], fleet: &[Target]) -> Vec<Target> {
        let mut out = fixed.to_vec();
        for t in fleet {
            if out.iter().any(|o| o.name == t.name) {
                self.warn_once(format!("clash\u{1f}{}", t.name), || format!("STATS_TARGETS_URL: {} is also in STATS_TARGETS, the static one wins", t.name));
            } else {
                out.push(t.clone());
            }
        }
        out
    }
}

fn fleet_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder().timeout(PROBE_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build()
}

async fn fetch_fleet(client: &reqwest::Client, url: &str, token: &str) -> Result<Vec<u8>, String> {
    let r = client.get(url).bearer_auth(token).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("{} answered {}", url, r.status().as_u16()));
    }
    Ok(r.bytes().await.map_err(|e| e.to_string())?.to_vec())
}

async fn write_private(path: &Path, bytes: Vec<u8>) -> std::io::Result<()> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut tmp = path.clone().into_os_string();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        let _ = std::fs::remove_file(&tmp);
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &path)
    })
    .await
    .map_err(std::io::Error::other)?
}

async fn save_fleet(dir: &Path, fleet: &[Target]) {
    let path = dir.join(FLEET_FILE);
    if let Err(e) = write_private(&path, serde_json::to_vec(fleet).unwrap_or_default()).await {
        log::error!("could not write {}: {e}", path.display());
    }
}

async fn first_fleet(cfg: &Config, client: &reqwest::Client, tracker: &mut FleetTracker) -> Vec<Target> {
    let (Some(url), Some(token)) = (&cfg.targets_url, &cfg.targets_token) else { return vec![] };
    let saved: Vec<Target> = tokio::fs::read(cfg.data_dir.join(FLEET_FILE)).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    tracker.seed(saved, &cfg.fleet_net);
    let rows = match fetch_fleet(client, url, token).await {
        Ok(body) => tracker.rows(&body, &cfg.fleet_net),
        Err(e) => Err(e),
    };
    match rows {
        Ok(rows) => {
            let fleet = tracker.update(rows);
            save_fleet(&cfg.data_dir, &fleet).await;
            fleet
        }
        Err(e) => {
            log::warn!("STATS_TARGETS_URL: {e}. using the last list it gave");
            tracker.current.clone()
        }
    }
}

fn fleet_source(url: Option<String>, token: Option<String>, ops: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(url) = url else { return (None, None) };
    match token {
        None => {
            log::error!("STATS_TARGETS_URL is set but STATS_TARGETS_TOKEN (TARGETS_TOKEN here) is empty: not watching paired machines");
            (None, None)
        }
        Some(t) if Some(t.as_str()) == ops => {
            log::error!("STATS_TARGETS_TOKEN is the same as OPS_TOKEN: give it its own token. not watching paired machines until then");
            (None, None)
        }
        Some(t) => (Some(url), Some(t)),
    }
}

fn keep_metrics(m: &mut HashMap<String, History>, names: &[String]) {
    m.retain(|name, _| names.contains(name));
    for name in names {
        m.entry(name.clone()).or_default();
    }
}

const ROLLS_EVERY: Duration = Duration::from_secs(30);
const ROLLS_BUSY_EVERY: Duration = Duration::from_secs(5);

fn rolls_url(targets_url: &str) -> Option<String> {
    let mut u = url::Url::parse(targets_url).ok()?;
    u.set_path("/rolls");
    u.set_query(None);
    Some(u.into())
}

fn roll_for(rolls: &Value, machine: &str) -> Option<Value> {
    let r = rolls.get("active")?.as_array()?.iter().filter(|r| r.get("machine").and_then(Value::as_str) == Some(machine)).max_by_key(|r| r.get("updated").and_then(Value::as_i64).unwrap_or(0))?;
    let since = r.get("updated").and_then(Value::as_i64).and_then(|t| DateTime::<Utc>::from_timestamp(t, 0));
    Some(json!({
        "service": r.get("service").and_then(Value::as_str)?,
        "k": r.get("k").and_then(Value::as_u64).unwrap_or(0),
        "n": r.get("n").and_then(Value::as_u64).unwrap_or(0),
        "phase": r.get("phase").and_then(Value::as_str).unwrap_or(""),
        "instance": r.get("instance").and_then(Value::as_u64),
        "since": since,
    }))
}

fn roll_events(rolls: &Value, seen: Option<i64>) -> (Vec<(String, DateTime<Utc>, String)>, Option<i64>) {
    let list = rolls.get("recent").and_then(Value::as_array).cloned().unwrap_or_default();
    let newest = list.iter().filter_map(|e| e.get("at").and_then(Value::as_i64)).max().or(seen);
    let Some(seen) = seen else { return (vec![], newest) };
    let mut out: Vec<(String, DateTime<Utc>, String)> = list
        .iter()
        .filter_map(|e| {
            let at = e.get("at").and_then(Value::as_i64).filter(|at| *at > seen)?;
            let machine = e.get("machine").and_then(Value::as_str)?.to_owned();
            let service = e.get("service").and_then(Value::as_str)?;
            let text = format!(
                "roll {service} {}/{} {} (instance {}){}",
                e.get("k").and_then(Value::as_u64).unwrap_or(0),
                e.get("n").and_then(Value::as_u64).unwrap_or(0),
                e.get("phase").and_then(Value::as_str).unwrap_or(""),
                e.get("i").and_then(Value::as_u64).unwrap_or(1),
                e.get("build").and_then(Value::as_str).map(|b| format!(" {b}")).unwrap_or_default()
            );
            Some((machine, DateTime::<Utc>::from_timestamp(at, 0)?, text))
        })
        .collect();
    out.sort_by_key(|(_, at, _)| *at);
    (out, newest)
}

fn target_of_machine(cfg: &Config, targets: &[Target], machine: &str) -> Option<String> {
    if machine == crate::fleet::HUB_MACHINE {
        return cfg.targets.first().filter(|t| !t.fleet).map(|t| t.name.clone());
    }
    targets.iter().find(|t| t.fleet && t.name == machine).map(|t| t.name.clone())
}

async fn rolls_loop(app: App) {
    let (Some(url), Some(token)) = (app.cfg.targets_url.as_deref().and_then(rolls_url), app.cfg.targets_token.clone()) else { return };
    let mut seen: Option<i64> = None;
    let mut failing = false;
    loop {
        let got = fetch_fleet(&app.fleet_http, &url, &token).await.and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| e.to_string()));
        let wait = match got {
            Ok(v) => {
                failing = false;
                let (events, newest) = roll_events(&v, seen);
                seen = newest;
                if !events.is_empty() {
                    let targets = app.targets();
                    let mut store = app.store.lock().await;
                    for (machine, at, text) in events {
                        let Some(name) = target_of_machine(&app.cfg, &targets, &machine) else { continue };
                        if let Some(t) = store.targets.iter_mut().find(|t| t.name == name) {
                            push_event(t, at, "roll", text);
                        }
                    }
                }
                let busy = v.get("active").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
                *app.rolls.write().unwrap_or_else(|e| e.into_inner()) = v;
                if busy { ROLLS_BUSY_EVERY } else { ROLLS_EVERY }
            }
            Err(e) => {
                if !failing {
                    log::info!("{url}: {e}. the machine cards show no roll progress until it answers");
                }
                failing = true;
                *app.rolls.write().unwrap_or_else(|e| e.into_inner()) = Value::Null;
                ROLLS_EVERY
            }
        };
        tokio::time::sleep(wait).await;
    }
}

async fn fleet_loop(app: App, mut tracker: FleetTracker) {
    let (Some(url), Some(token)) = (app.cfg.targets_url.clone(), app.cfg.targets_token.clone()) else { return };
    let mut failing = false;
    let mut tick = tokio::time::interval(FLEET_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let rows = match fetch_fleet(&app.fleet_http, &url, &token).await {
            Ok(body) => tracker.rows(&body, &app.cfg.fleet_net),
            Err(e) => Err(e),
        };
        let rows = match rows {
            Ok(r) => {
                if failing {
                    log::info!("STATS_TARGETS_URL answers again");
                }
                failing = false;
                r
            }
            Err(e) => {
                if !failing {
                    log::warn!("STATS_TARGETS_URL: {e}. keeping the last list");
                }
                failing = true;
                continue;
            }
        };
        let fleet = tracker.update(rows);
        *app.machines.write().unwrap_or_else(|e| e.into_inner()) = tracker.machines();
        let want = tracker.with_static(&app.cfg.targets, &fleet);
        if *app.targets() == want {
            continue;
        }
        save_fleet(&app.cfg.data_dir, &fleet).await;
        let now = Utc::now();
        let names = box_names(&want, &app.cfg);
        {
            let mut store = app.store.lock().await;
            let stored = std::mem::take(&mut *store);
            *store = reconcile(stored, &want, &app.cfg.probes);
            mark_off(&mut store.targets, &want, now);
            *app.targets.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(want);
            if let Err(e) = save(&store, &app.cfg.data_dir).await {
                log::error!("could not write {}: {e}", app.cfg.data_dir.join(STORE_FILE).display());
            }
        }
        keep_metrics(&mut *app.metrics.lock().await, &names);
        app.faults.lock().await.keep_boxes(&names, now.timestamp_millis());
    }
}

fn box_names(targets: &[Target], cfg: &Config) -> Vec<String> {
    let mut names: Vec<String> = targets.iter().map(|t| t.name.clone()).collect();
    for p in &cfg.probes {
        if !names.contains(&p.name) {
            names.push(p.name.clone());
        }
    }
    names
}

async fn check_loop(app: App) {
    let mut tick = tokio::time::interval(app.cfg.check_every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let now = Utc::now();
        let targets = app.targets();
        let paths: HashMap<String, Option<String>> = app.store.lock().await.targets.iter().map(|t| (t.name.clone(), t.health_path.clone())).collect();
        let mut set = JoinSet::new();
        for (i, t) in targets.iter().enumerate().filter(|(_, t)| !t.off) {
            let (client, url, first) = (app.client(t), t.url.clone(), paths.get(&t.name).cloned().flatten().unwrap_or_else(|| POLL_PATH.into()));
            let api = if t.fleet { fleet_api_url(&t.url) } else { None };
            set.spawn(async move {
                let (mut p, path) = probe(&client, &url, &first).await;
                if let Some(api) = api.filter(|_| p.ok) {
                    with_api(&mut p, health_at(&client, &api, POLL_PATH).await);
                }
                (i, p, Some(path))
            });
        }
        let probes = targets.len();
        for (i, t) in app.cfg.probes.iter().enumerate() {
            let (client, url) = (app.reach.clone(), t.url.clone());
            set.spawn(async move { (probes + i, reach(&client, &url).await, None) });
        }
        let mut alerts = vec![];
        let mut reached = vec![];
        {
            let mut store = app.store.lock().await;
            while let Some(Ok((i, p, path))) = set.join_next().await {
                if i >= probes {
                    let t = &app.cfg.probes[i - probes];
                    reached.push((t.name.clone(), probe_timing(&t.url, &p), p.reason.clone(), p.latency_ms));
                    alerts.extend(apply_as(&mut store.probes[i - probes], &format!("{} probe", t.name), p, now, app.cfg.down_after));
                    continue;
                }
                let Some(t) = store.targets.iter_mut().find(|s| s.name == targets[i].name) else { continue };
                if t.status == Status::Off {
                    continue;
                }
                if p.ok {
                    t.health_path = path.map(str::to_owned);
                }
                alerts.extend(apply(t, p, now, app.cfg.down_after));
            }
            if let Err(e) = save(&store, &app.cfg.data_dir).await {
                log::error!("could not write {}: {e}", app.cfg.data_dir.join(STORE_FILE).display());
            }
        }
        if !reached.is_empty() {
            let mut m = app.metrics.lock().await;
            let mut log = app.faults.lock().await;
            let now_ms = now.timestamp_millis();
            for (name, row, why, ms) in reached {
                let Some(h) = m.get_mut(&name) else { continue };
                if let Some(why) = why {
                    log.merge(&name, &row.key(), &[timings::Fault { at: now_ms, code: "down".into(), msg: why, ms: ms as f64 }], now_ms);
                }
                h.timings.add(now.timestamp(), &[row]);
            }
        }
        for text in alerts {
            log::warn!("{text}");
            alert(&app, &text).await;
        }
    }
}

async fn errors_loop(app: App) {
    let mut tick = tokio::time::interval(app.cfg.errors_every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let mut set = JoinSet::new();
        for t in app.targets().iter().filter(|t| t.token.is_some() && !t.off && !t.fleet) {
            let (client, t) = (app.client(t), t.clone());
            set.spawn(async move { (t.name.clone(), pull_errors(&client, &t).await) });
        }
        let now = Utc::now();
        let mut store = app.store.lock().await;
        while let Some(Ok((name, result))) = set.join_next().await {
            let Some(t) = store.targets.iter_mut().find(|s| s.name == name) else { continue };
            t.errors_at = Some(now);
            match result {
                Ok(rows) => {
                    merge_errors(t, rows);
                    t.errors_status = None;
                }
                Err(why) => t.errors_status = Some(why),
            }
        }
    }
}

async fn metrics_loop(app: App) {
    let mut tick = tokio::time::interval(app.cfg.metrics_every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut saved = Instant::now();
    loop {
        tick.tick().await;
        let targets = app.targets();
        let pull_from = Utc::now();
        let (since, pushing): (Vec<Option<DateTime<Utc>>>, Vec<bool>) = {
            let m = app.metrics.lock().await;
            targets.iter().map(|t| m.get(&t.name)).map(|h| (h.and_then(|h| h.latest.as_ref()).map(|s| s.at), h.is_some_and(|h| push_is_fresh(h.pushed_at, pull_from, app.cfg.metrics_every)))).unzip()
        };
        let mut set = JoinSet::new();
        for (i, t) in targets.iter().enumerate().filter(|(i, t)| !t.off && !pushing[*i]) {
            let (client, t, since) = (app.client(t), t.clone(), since[i]);
            set.spawn(async move { (t.name.clone(), pull_metrics(&client, &t, since).await) });
        }
        let mut results = vec![];
        while let Some(Ok(r)) = set.join_next().await {
            results.push(r);
        }
        let now = Utc::now();
        let mut changes = vec![];
        let mut wanted = vec![];
        {
            let mut m = app.metrics.lock().await;
            for (name, result) in results {
                let has_token = targets.iter().any(|t| t.name == name && t.token.is_some());
                let Some(h) = m.get_mut(&name) else { continue };
                h.checked_at = Some(now);
                if has_token {
                    if let Some(change) = agent_check(h, &name, result.as_ref().map(|_| ()).map_err(String::as_str), app.cfg.down_after) {
                        changes.push((name.clone(), change));
                    }
                }
                match result {
                    Ok(answer) => {
                        let mut samples = answer.samples;
                        samples.sort_by_key(|s| s.at);
                        let lines = erroring_lines(&samples);
                        if !lines.is_empty() {
                            wanted.push((name.clone(), lines));
                        }
                        for s in samples {
                            h.add(s);
                        }
                        h.agent = answer.agent;
                        h.status = None;
                    }
                    Err(why) => h.status = Some(why),
                }
            }
        }
        let mut alerts = vec![];
        if !changes.is_empty() {
            let mut store = app.store.lock().await;
            for (name, (kind, text)) in changes {
                let Some(t) = store.targets.iter_mut().find(|t| t.name == name) else { continue };
                if t.status != Status::Up {
                    continue;
                }
                push_event(t, now, kind, text.clone());
                alerts.push(text);
            }
        }
        for text in alerts {
            log::warn!("{text}");
            alert(&app, &text).await;
        }
        capture_faults(&app, wanted).await;
        if saved.elapsed() >= METRICS_SAVE_EVERY {
            save_metrics(&app).await;
            save_faults(&app).await;
            saved = Instant::now();
        }
    }
}

fn push_is_fresh(pushed_at: Option<DateTime<Utc>>, now: DateTime<Utc>, every: Duration) -> bool {
    let window = TimeDelta::from_std(every * 3).unwrap_or(TimeDelta::seconds(45));
    pushed_at.is_some_and(|p| now - p < window)
}

fn pusher(targets: &[Target], headers: &axum::http::HeaderMap) -> Option<String> {
    use sha2::{Digest, Sha256};
    let given = headers.get(axum::http::header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")?.trim();
    if given.is_empty() {
        return None;
    }
    let given = Sha256::digest(given);
    targets.iter().find(|t| t.token.as_deref().is_some_and(|tok| Sha256::digest(tok) == given)).map(|t| t.name.clone())
}

#[derive(Deserialize)]
struct PushBody {
    #[serde(default)]
    link: Option<Link>,
    #[serde(default)]
    agent: Option<Value>,
    #[serde(default)]
    samples: Vec<Sample>,
}

fn stamp_link(samples: &mut [Sample], link: Option<Link>, received: DateTime<Utc>) {
    let Some(last) = samples.last_mut() else { return };
    let mut link = link.unwrap_or_default();
    let age = (received - last.at).num_microseconds().unwrap_or(0) as f64 / 1000.0;
    link.lag_ms = Some(round((age - link.offset_ms.unwrap_or(0.0)).max(0.0), 2));
    last.link = Some(link);
}

async fn push(State(app): State<App>, headers: axum::http::HeaderMap, body: axum::body::Bytes) -> Response {
    let received = Utc::now();
    let Some(name) = pusher(&app.targets(), &headers) else {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "token refused" }))).into_response();
    };
    let body: PushBody = match serde_json::from_slice(&body) {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": format!("bad push: {e}") }))).into_response(),
    };
    let mut samples = body.samples;
    samples.sort_by_key(|s| s.at);
    let extra = samples.len().saturating_sub(PUSH_KEEP);
    samples.drain(..extra);
    stamp_link(&mut samples, body.link, received);
    let acked = samples.last().map(|s| s.at);
    let lines = erroring_lines(&samples);
    let change = {
        let mut m = app.metrics.lock().await;
        let h = m.entry(name.clone()).or_default();
        h.checked_at = Some(received);
        h.pushed_at = Some(received);
        for s in samples {
            h.add(s);
        }
        if body.agent.is_some() {
            h.agent = body.agent;
        }
        h.status = None;
        agent_check(h, &name, Ok(()), app.cfg.down_after)
    };
    if let Some((kind, text)) = change {
        let mut store = app.store.lock().await;
        if let Some(t) = store.targets.iter_mut().find(|t| t.name == name && t.status == Status::Up) {
            push_event(t, received, kind, text.clone());
            log::info!("{text}");
        }
    }
    if !lines.is_empty() {
        let app = app.clone();
        tokio::spawn(async move { capture_faults(&app, vec![(name, lines)]).await });
    }
    Json(json!({ "received_at": received, "replied_at": Utc::now(), "acked": acked })).into_response()
}

fn push_router(app: App) -> Router {
    Router::new()
        .route("/push", post(push))
        .layer(axum::extract::DefaultBodyLimit::max(PUSH_MAX_BYTES))
        .with_state(app)
        .layer(axum::middleware::map_response(crate::agent::no_store))
}

fn erroring_lines(samples: &[Sample]) -> Vec<(String, u64)> {
    let mut by: HashMap<String, u64> = HashMap::new();
    for t in samples.iter().flat_map(|s| s.timings.iter()).filter(|t| t.err > 0 || t.e4 > 0) {
        *by.entry(t.key()).or_default() += t.err + t.e4;
    }
    let mut out: Vec<(String, u64)> = by.into_iter().collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out.truncate(crate::fault_log::PULL_PER_ROUND);
    out
}

fn fault_rows(v: &Value) -> Vec<timings::Fault> {
    v.get("rows").and_then(Value::as_array).into_iter().flatten().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect()
}

async fn capture_faults(app: &App, wanted: Vec<(String, Vec<(String, u64)>)>) {
    let mut set = JoinSet::new();
    for (name, lines) in wanted {
        let Some(t) = app.targets().iter().find(|t| t.name == name && t.token.is_some()).cloned() else { continue };
        for (key, _) in lines {
            let (client, t, name) = (app.client(&t), t.clone(), name.clone());
            set.spawn(async move {
                let got = pull_faults(&client, &t, &key).await;
                (name, key, got)
            });
        }
    }
    let mut got = vec![];
    while let Some(Ok(r)) = set.join_next().await {
        got.push(r);
    }
    let now = Utc::now().timestamp_millis();
    let mut log = app.faults.lock().await;
    for (name, key, res) in got {
        match res {
            Ok(v) => {
                log.merge(&name, &key, &fault_rows(&v), now);
            }
            Err(e) => log::debug!("{name}: errors of {}: {e}", key.replace('\u{1f}', " ")),
        }
    }
    log.prune(now);
}

async fn save_faults(app: &App) {
    let log = app.faults.lock().await;
    if let Err(e) = crate::fault_log::save(&log, &app.cfg.data_dir).await {
        log::error!("could not write {}: {e}", app.cfg.data_dir.join(crate::fault_log::FILE).display());
    }
}

async fn alert(app: &App, text: &str) {
    let Some(url) = &app.cfg.webhook else { return };
    match app.hooks.post(url).json(&json!({ "content": text, "text": text })).send().await {
        Ok(res) if res.status().is_success() => {}
        Ok(res) => log::warn!("the webhook answered {}", res.status()),
        Err(e) => log::warn!("the webhook: {}", error_text(&e)),
    }
}

async fn page(State(app): State<App>, headers: axum::http::HeaderMap) -> Response {
    let html = if app.gate.signed_in(&headers) { PAGE } else { LOGIN };
    ([(axum::http::header::VARY, "Cookie")], Html(html)).into_response()
}

async fn icon_small() -> impl IntoResponse {
    ([(axum::http::header::CONTENT_TYPE, "image/png")], ICON_32)
}

async fn icon_large() -> impl IntoResponse {
    ([(axum::http::header::CONTENT_TYPE, "image/png")], ICON_180)
}

async fn monitor_health(State(app): State<App>) -> Json<Value> {
    Json(json!({ "ok": true, "up_secs": app.started.elapsed().as_secs(), "targets": app.targets().len(), "probes": app.cfg.probes.len(), "build": app.cfg.build }))
}

fn hub_errors(v: &mut Value, name: &str, hubs: &[&TargetState]) {
    let mut rows: Vec<Value> = hubs.iter().flat_map(|h| h.errors.iter().map(|r| with_machine(r, &h.name))).filter(|r| r["machine"] == name).collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r.get("id").and_then(Value::as_i64).unwrap_or(0)));
    rows.truncate(ERRORS_PULL);
    let read: Vec<&&TargetState> = hubs.iter().filter(|h| h.errors_status.is_none() && h.errors_at.is_some()).collect();
    v["fleet"] = json!(true);
    v["errors"] = json!(rows);
    v["errors_at"] = json!(read.iter().filter_map(|h| h.errors_at).max());
    v["errors_status"] = match (read.is_empty(), hubs.iter().find_map(|h| h.errors_status.as_deref())) {
        (false, _) => Value::Null,
        (true, Some(why)) => json!(format!("this machine's reports are kept with the hub's, and those can't be read: {why}")),
        (true, None) => json!("this machine's reports are kept with the hub's, not read yet"),
    };
}

async fn state(State(app): State<App>) -> Json<Value> {
    let store = app.store.lock().await;
    let metrics = app.metrics.lock().await;
    let fleet: HashSet<String> = app.targets().iter().filter(|t| t.fleet).map(|t| t.name.clone()).collect();
    let hubs: Vec<&TargetState> = store.targets.iter().filter(|t| !fleet.contains(&t.name)).collect();
    let targets: Vec<Value> = store
        .targets
        .iter()
        .map(|t| {
            let mut v = view(t);
            if fleet.contains(&t.name) {
                hub_errors(&mut v, &t.name, &hubs);
            }
            v["metrics"] = metrics.get(&t.name).map(History::summary).unwrap_or(Value::Null);
            v
        })
        .collect();
    Json(json!({
        "now": Utc::now(),
        "monitor": {
            "build": app.cfg.build,
            "up_secs": app.started.elapsed().as_secs(),
            "check_every_secs": app.cfg.check_every.as_secs(),
            "errors_every_secs": app.cfg.errors_every.as_secs(),
            "metrics_every_secs": app.cfg.metrics_every.as_secs(),
            "down_after": app.cfg.down_after,
            "webhook": app.cfg.webhook.is_some(),
            "user": app.gate.user(),
        },
        "targets": targets,
        "probes": store.probes.iter().map(probe_view).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize)]
struct SeriesQuery {
    target: String,
    range: Option<String>,
}

fn polled(app: &App, store: &Store, target: &str) -> Option<ApiHealth> {
    let t = store.targets.iter().find(|t| t.name == target).filter(|t| !t.recent.is_empty())?;
    Some(ApiHealth { from: "monitor".into(), path: t.health_path.clone().unwrap_or_else(|| POLL_PATH.into()), every_secs: app.cfg.check_every.as_secs(), runs: t.recent.iter().cloned().collect() })
}

fn with_poll(s: &Sample, poll: Option<ApiHealth>) -> Sample {
    let mut s = s.clone();
    if let Some(poll) = poll {
        let who = if poll.path == AGENT_PATH { "agent" } else { "api" };
        let i = s.containers.iter().position(|c| c.first_of(who)).or_else(|| s.containers.iter().position(|c| c.name == who)).or_else(|| s.containers.iter().position(|c| c.service.as_deref() == Some(who)));
        if let Some(c) = i.map(|i| &mut s.containers[i]) {
            c.api = Some(poll);
        }
    }
    s
}

async fn series(State(app): State<App>, Query(q): Query<SeriesQuery>) -> Response {
    let range = q.range.unwrap_or_else(|| "1h".into());
    let Some(tier) = TIERS.iter().position(|(name, _, _)| *name == range) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "range: 1h, 24h or 7d" }))).into_response();
    };
    let poll = polled(&app, &*app.store.lock().await, &q.target);
    let m = app.metrics.lock().await;
    let Some(h) = m.get(&q.target) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "no such box" }))).into_response();
    };
    let mut out = h.series(tier);
    out["target"] = json!(q.target);
    out["range"] = json!(range);
    out["bucket_secs"] = json!(TIERS[tier].1);
    out["now"] = json!(Utc::now());
    out["latest"] = json!(h.latest.as_ref().map(|l| with_poll(l, poll)));
    out["status"] = json!(h.status);
    out["checked_at"] = json!(h.checked_at);
    out["agent"] = json!(h.agent);
    Json(out).into_response()
}

fn image_tag(image: &str) -> Option<String> {
    let image = image.trim();
    let short = |d: &str| d.trim_start_matches("sha256:").chars().take(12).collect::<String>();
    if image.starts_with("sha256:") {
        return Some(short(image)).filter(|s| !s.is_empty());
    }
    let (base, digest) = match image.split_once('@') {
        Some((b, d)) => (b, Some(d)),
        None => (image, None),
    };
    let last = base.rsplit('/').next().unwrap_or(base);
    match last.split_once(':') {
        Some((_, tag)) if !tag.is_empty() => Some(tag.to_owned()),
        _ => digest.map(short).filter(|s| !s.is_empty()),
    }
}

fn machine_view(t: &Target, hub: bool, meta: Option<&Machine>, hub_ip: Option<&str>, s: Option<&TargetState>, h: Option<&History>) -> Value {
    let latest = h.and_then(|h| h.latest.as_ref());
    let containers: Vec<Value> = latest
        .map(|l| {
            l.containers
                .iter()
                .map(|c| {
                    json!({
                        "name": c.name,
                        "service": c.service,
                        "project": c.project,
                        "tag": image_tag(&c.image),
                        "state": c.state,
                        "health": c.health,
                        "up_since": c.up_since,
                        "restarts": c.restarts,
                        "cpu_pct": c.cpu_pct,
                        "mem_bytes": c.mem_bytes,
                        "mem_limit": c.mem_limit,
                        "exit_code": c.exit_code,
                        "check": c.check,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let (role, ip, priority, trusted) = if hub {
        ("hub", hub_ip.map(str::to_owned), Some(crate::fleet::HUB_PRIORITY), Some(true))
    } else if t.fleet {
        ("node", meta.and_then(|m| m.ip.clone()), meta.and_then(|m| m.priority), meta.and_then(|m| m.trusted))
    } else {
        ("box", None, None, None)
    };
    json!({
        "name": t.name,
        "role": role,
        "ip": ip,
        "priority": priority,
        "trusted": trusted,
        "fleet_state": if t.fleet { meta.and_then(|m| m.state.clone()) } else { None },
        "status": s.map(|s| s.status).unwrap_or_default(),
        "since": s.and_then(|s| s.since),
        "last_ok": s.and_then(|s| s.last_ok),
        "checked_at": s.and_then(|s| s.checked_at),
        "reason": s.and_then(|s| s.reason.clone()),
        "seen": latest.map(|l| l.at),
        "agent_build": h.and_then(|h| h.agent.as_ref()).and_then(|a| a.get("build")).and_then(Value::as_str),
        "metrics_status": h.and_then(|h| h.status.clone()),
        "containers": containers,
    })
}

async fn machines(State(app): State<App>) -> Json<Value> {
    let targets = app.targets();
    let meta = app.machines.read().unwrap_or_else(|e| e.into_inner()).clone();
    let hub = app.cfg.targets.first().map(|t| t.name.clone());
    let rolls = app.rolls.read().unwrap_or_else(|e| e.into_inner()).clone();
    let store = app.store.lock().await;
    let m = app.metrics.lock().await;
    let out: Vec<Value> = targets
        .iter()
        .map(|t| {
            let is_hub = !t.fleet && hub.as_deref() == Some(t.name.as_str());
            let mut v = machine_view(t, is_hub, meta.get(&t.name), app.cfg.hub_ip.as_deref(), store.targets.iter().find(|s| s.name == t.name), m.get(&t.name));
            let machine = if is_hub { Some(crate::fleet::HUB_MACHINE) } else if t.fleet { Some(t.name.as_str()) } else { None };
            if let Some(r) = machine.and_then(|name| roll_for(&rolls, name)) {
                v["roll"] = r;
            }
            v
        })
        .collect();
    Json(json!({ "now": Utc::now(), "machines": out }))
}

async fn pull_deploys(client: &reqwest::Client, t: &Target, after: i64) -> Result<Value, String> {
    let Some(token) = &t.token else { return Err("no OPS_TOKEN for this box".into()) };
    let res = client
        .get(format!("{}/api/deploys", t.url))
        .query(&[("limit", DEPLOYS_KEEP as i64), ("after", after)])
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| error_text(&e))?;
    match res.status().as_u16() {
        200 => res.json::<Value>().await.map_err(|e| format!("bad json: {e}")).and_then(|v| if v.get("deploys").is_some_and(Value::is_array) { Ok(v) } else { Err("no deploys in the answer".into()) }),
        401 => Err("401: token refused. OPS_TOKENS here and OPS_TOKEN in that box's .env must match".into()),
        404 => Err("404: that api predates /api/deploys, or has no ADMIN_NAMES and no OPS_TOKEN".into()),
        code => Err(format!("{code}")),
    }
}

#[derive(Default)]
struct DeployCache {
    checked: Option<Instant>,
    full_at: Option<Instant>,
    from: Option<String>,
    deploys: Vec<Value>,
    events: Value,
    event_days: Value,
    tried: Vec<Value>,
    version: u64,
    any: bool,
}

fn deploy_id(v: &Value) -> i64 {
    v.get("id").and_then(Value::as_i64).unwrap_or(0)
}

fn merge_deploys(old: &[Value], got: Vec<Value>, full: bool) -> Vec<Value> {
    let mut out: Vec<Value> = got.into_iter().filter(|v| deploy_id(v) > 0).collect();
    if !full {
        let seen: HashSet<i64> = out.iter().map(deploy_id).collect();
        out.extend(old.iter().filter(|v| !seen.contains(&deploy_id(v))).cloned());
    }
    out.sort_by_key(|v| std::cmp::Reverse(deploy_id(v)));
    out.dedup_by_key(|v| deploy_id(v));
    out.truncate(DEPLOYS_KEEP);
    out
}

async fn refresh_deploys(app: &App, c: &mut DeployCache) {
    if c.checked.is_some_and(|at| at.elapsed() < DEPLOYS_FRESH) {
        return;
    }
    let full = !c.any || c.full_at.map_or(true, |at| at.elapsed() >= DEPLOYS_FULL_EVERY);
    let after = if full { 0 } else { c.deploys.first().map(deploy_id).unwrap_or(0) };
    let mut targets: Vec<Target> = app.targets().iter().filter(|t| t.token.is_some() && !t.off).cloned().collect();
    targets.sort_by_key(|t| t.fleet);
    let mut tried = vec![];
    for t in targets {
        match pull_deploys(&app.client(&t), &t, after).await {
            Ok(mut v) => {
                let got = v.get_mut("deploys").map(Value::take).and_then(|d| serde_json::from_value::<Vec<Value>>(d).ok()).unwrap_or_default();
                let next = merge_deploys(&c.deploys, got, full);
                if next != c.deploys || !c.any {
                    c.version += 1;
                    c.deploys = next;
                }
                c.events = v.get_mut("events").map(Value::take).unwrap_or(Value::Null);
                c.event_days = v.get_mut("event_days").map(Value::take).unwrap_or(Value::Null);
                c.from = Some(t.name.clone());
                c.any = true;
                if full {
                    c.full_at = Some(Instant::now());
                }
                break;
            }
            Err(e) => tried.push(json!({ "target": t.name, "error": e })),
        }
    }
    c.tried = tried;
    c.checked = Some(Instant::now());
}

#[derive(Deserialize, Default)]
struct DeploysQuery {
    have: Option<u64>,
}

fn deploy_answer(c: &DeployCache, have: Option<u64>) -> Value {
    if !c.any {
        return json!({ "from": null, "log": null, "tried": c.tried });
    }
    let mut log = json!({ "events": c.events, "event_days": c.event_days, "version": c.version, "count": c.deploys.len(), "keep": DEPLOYS_KEEP });
    if have == Some(c.version) {
        log["same"] = json!(true);
    } else {
        log["deploys"] = json!(c.deploys);
    }
    json!({ "from": c.from, "log": log, "tried": c.tried })
}

async fn deploys(State(app): State<App>, q: Result<Query<DeploysQuery>, axum::extract::rejection::QueryRejection>) -> Json<Value> {
    let have = q.ok().and_then(|Query(q)| q.have);
    let mut out = {
        let mut c = app.deploy_log.lock().await;
        refresh_deploys(&app, &mut c).await;
        deploy_answer(&c, have)
    };
    let hub = app.cfg.targets.first().map(|t| t.name.clone());
    let m = app.metrics.lock().await;
    let machines: Vec<Value> = app
        .targets()
        .iter()
        .map(|t| {
            let agent = m.get(&t.name).and_then(|h| h.agent.as_ref());
            json!({
                "name": t.name,
                "hub": !t.fleet && hub.as_deref() == Some(t.name.as_str()),
                "agent_build": agent.and_then(|a| a.get("build")),
                "pages": agent.and_then(|a| a.get("pages")).filter(|p| !p.is_null()),
                "reported": agent.is_some(),
            })
        })
        .collect();
    out["machines"] = json!(machines);
    out["now"] = json!(Utc::now());
    Json(out)
}

#[derive(Deserialize)]
struct TargetQuery {
    target: String,
}

fn probed(store: &Store) -> Vec<crate::architecture::Probed> {
    store
        .probes
        .iter()
        .map(|p| crate::architecture::Probed {
            name: p.name.clone(),
            url: p.url.clone(),
            view: probe_view(p),
            host: store.targets.iter().find(|t| t.name == p.name).map(|t| json!({ "name": t.name, "status": t.status, "since": t.since, "reason": t.reason, "last_ok": t.last_ok, "checked_at": t.checked_at })),
        })
        .collect()
}

#[derive(Deserialize)]
struct ArchQuery {
    target: Option<String>,
}

async fn architecture(State(app): State<App>, Query(q): Query<ArchQuery>) -> Response {
    let Some(target) = q.target else { return every_architecture(&app).await };
    let q = TargetQuery { target };
    let (poll, probes) = {
        let store = app.store.lock().await;
        (polled(&app, &store, &q.target), probed(&store))
    };
    let m = app.metrics.lock().await;
    let Some(h) = m.get(&q.target).filter(|_| app.targets().iter().any(|t| t.name == q.target)) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "no such box" }))).into_response();
    };
    let mut out = match &h.latest {
        Some(s) => crate::architecture::graph(&with_poll(s, poll)),
        None => json!({ "at": null, "nodes": [], "edges": [], "networks": [] }),
    };
    crate::architecture::add_probes(&mut out, &probes);
    out["target"] = json!(q.target);
    out["status"] = json!(h.status);
    out["now"] = json!(Utc::now());
    Json(out).into_response()
}

async fn every_architecture(app: &App) -> Response {
    let targets = app.targets();
    let hub = app.cfg.targets.first().map(|t| t.name.clone());
    let (machines, probes) = {
        let store = app.store.lock().await;
        let m = app.metrics.lock().await;
        let mut machines: Vec<crate::architecture::Machine> = targets
            .iter()
            .map(|t| {
                let is_hub = !t.fleet && hub.as_deref() == Some(t.name.as_str());
                let s = store.targets.iter().find(|s| s.name == t.name);
                crate::architecture::Machine {
                    name: t.name.clone(),
                    role: if is_hub { "hub" } else if t.fleet { "node" } else { "box" },
                    status: json!({ "status": s.map(|s| s.status).unwrap_or_default(), "reason": s.and_then(|s| s.reason.clone()), "last_ok": s.and_then(|s| s.last_ok), "metrics": m.get(&t.name).and_then(|h| h.status.clone()) }),
                    sample: m.get(&t.name).and_then(|h| h.latest.as_ref()).map(|l| with_poll(l, polled(app, &store, &t.name))),
                }
            })
            .collect();
        machines.sort_by_key(|m| m.role != "hub");
        (machines, probed(&store))
    };
    let mut out = crate::architecture::merged(&machines, &probes);
    out["now"] = json!(Utc::now());
    Json(out).into_response()
}

#[derive(Deserialize)]
struct TimingQuery {
    target: Option<String>,
    key: Option<String>,
    range: Option<String>,
}

fn timing_tier(range: &Option<String>) -> Result<(usize, &'static str), Response> {
    let range = range.as_deref().unwrap_or("1h");
    timings::TIERS
        .iter()
        .position(|(name, _, _)| *name == range)
        .map(|i| (i, timings::TIERS[i].0))
        .ok_or_else(|| (StatusCode::BAD_REQUEST, Json(json!({ "error": "range: 1h, 24h or 7d" }))).into_response())
}

async fn timing_table(State(app): State<App>, Query(q): Query<TimingQuery>) -> Response {
    let (tier, range) = match timing_tier(&q.range) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let now = Utc::now().timestamp();
    let m = app.metrics.lock().await;
    let mut rows = vec![];
    let mut totals = vec![];
    let mut all = timings::Totals::default();
    let mut dropped = serde_json::Map::new();
    for name in box_names(&app.targets(), &app.cfg).iter().filter(|n| q.target.as_ref().is_none_or(|want| want == *n)) {
        if let Some(h) = m.get(name) {
            let (r, kinds) = h.timings.table(tier, now, name);
            rows.extend(r);
            totals.extend(kinds.rows(Some(name)));
            all.merge(&kinds);
            if h.timings.dropped() > 0 {
                dropped.insert(name.clone(), json!(h.timings.dropped()));
            }
        }
    }
    totals.extend(all.rows(None));
    Json(json!({
        "range": range,
        "bucket_secs": timings::TIERS[tier].1,
        "now": Utc::now(),
        "targets": app.targets().iter().map(|t| t.name.clone()).collect::<Vec<_>>(),
        "dropped": dropped,
        "rows": rows,
        "totals": totals,
    }))
    .into_response()
}

async fn timing_series(State(app): State<App>, Query(q): Query<TimingQuery>) -> Response {
    let (tier, range) = match timing_tier(&q.range) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let now = Utc::now().timestamp();
    let m = app.metrics.lock().await;
    let found = q.target.as_ref().and_then(|t| m.get(t)).zip(q.key.as_ref()).and_then(|(h, key)| h.timings.detail(key, tier, now));
    match found {
        Some(mut v) => {
            v["target"] = json!(q.target);
            v["range"] = json!(range);
            v["now"] = json!(Utc::now());
            Json(v).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "no such box or line" }))).into_response(),
    }
}

async fn pull_faults(client: &reqwest::Client, t: &Target, key: &str) -> Result<Value, String> {
    let Some(token) = &t.token else { return Err("no OPS_TOKEN for this box".into()) };
    let res = client.get(format!("{}/api/metrics", t.url)).query(&[("errors", key)]).bearer_auth(token).send().await.map_err(|e| error_text(&e))?;
    let code = res.status().as_u16();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    match code {
        200 if body.get("rows").is_some_and(Value::is_array) => Ok(body),
        200 => Err("that box's agent keeps no error history yet: its build predates it, redeploy it".into()),
        401 => Err("401: token refused. OPS_TOKENS here and OPS_TOKEN in that box's .env must match".into()),
        404 => Err("404: that box has no OPS_TOKEN for its agent".into()),
        _ => Err(body.get("error").and_then(Value::as_str).map_or_else(|| format!("{code}"), str::to_owned)),
    }
}

async fn timing_faults(State(app): State<App>, Query(q): Query<TimingQuery>) -> Response {
    let (Some(name), Some(key)) = (q.target.as_ref(), q.key.as_ref()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "target and key" }))).into_response();
    };
    let target = app.targets().iter().find(|t| t.name == *name).cloned();
    if target.is_none() && !app.cfg.probes.iter().any(|p| p.name == *name) {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "no such box" }))).into_response();
    }
    let (tier, range) = match timing_tier(&q.range) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let (_, width, count) = timings::TIERS[tier];
    let live = match target {
        Some(t) if !key.starts_with("monitor\u{1f}") => pull_faults(&app.client(&t), &t, key).await,
        _ => Ok(json!({ "rows": [] })),
    };
    let now = Utc::now().timestamp_millis();
    let mut log = app.faults.lock().await;
    if let Ok(v) = &live {
        log.merge(name, key, &fault_rows(v), now);
    }
    let mut out = log.answer(name, key, now - width * count as i64 * 1000);
    drop(log);
    let machine = live.as_ref().ok().and_then(|v| v.get("machine")).and_then(Value::as_str).map(|m| crate::machine::clean(Some(m))).unwrap_or_else(|| name.clone());
    tag_machine(&mut out, &machine);
    match live {
        Ok(v) => out["started"] = v.get("started").cloned().unwrap_or(Value::Null),
        Err(e) if out["kept"].as_u64().unwrap_or(0) > 0 || out["since"].is_number() => out["live_error"] = json!(e),
        Err(e) => return (StatusCode::BAD_GATEWAY, Json(json!({ "error": e }))).into_response(),
    }
    out["target"] = json!(name);
    out["key"] = json!(key);
    out["range"] = json!(range);
    Json(out).into_response()
}

fn with_machine(row: &Value, fallback: &str) -> Value {
    let mut r = row.clone();
    if r.is_object() && r.get("machine").and_then(Value::as_str).is_none_or(str::is_empty) {
        let from = r.get("env").and_then(Value::as_str).filter(|e| !e.is_empty()).unwrap_or(fallback).to_owned();
        r["machine"] = json!(from);
    }
    r
}

fn tag_machine(out: &mut Value, machine: &str) {
    out["machine"] = json!(machine);
    if let Some(rows) = out.get_mut("rows").and_then(Value::as_array_mut) {
        for r in rows.iter_mut().filter(|r| r.is_object()) {
            if r.get("machine").and_then(Value::as_str).is_none_or(str::is_empty) {
                r["machine"] = json!(machine);
            }
        }
    }
}

fn view(t: &TargetState) -> Value {
    json!({
        "name": t.name,
        "url": t.url,
        "status": t.status,
        "since": t.since,
        "failures": t.failures,
        "checked_at": t.checked_at,
        "last_ok": t.last_ok,
        "health_path": t.health_path.as_deref().unwrap_or(POLL_PATH),
        "latency_ms": t.latency_ms,
        "http_status": t.http_status,
        "reason": t.reason,
        "health": t.health,
        "uptime_24h": uptime(&t.hours, 24),
        "uptime_7d": uptime(&t.hours, KEEP_HOURS),
        "hours": t.hours.iter().rev().take(24).collect::<Vec<_>>(),
        "events": t.events.iter().rev().take(30).map(|e| json!({ "at": e.at, "kind": e.kind, "text": e.text, "machine": t.name })).collect::<Vec<_>>(),
        "errors": t.errors.iter().take(ERRORS_PULL).map(|r| with_machine(r, &t.name)).collect::<Vec<_>>(),
        "errors_status": t.errors_status,
        "errors_at": t.errors_at,
    })
}

fn probe_view(t: &TargetState) -> Value {
    json!({
        "name": t.name,
        "url": t.url,
        "status": t.status,
        "since": t.since,
        "failures": t.failures,
        "checked_at": t.checked_at,
        "last_ok": t.last_ok,
        "latency_ms": t.latency_ms,
        "http_status": t.http_status,
        "reason": t.reason,
        "uptime_24h": uptime(&t.hours, 24),
        "uptime_7d": uptime(&t.hours, KEEP_HOURS),
        "hours": t.hours.iter().rev().take(24).collect::<Vec<_>>(),
        "recent": t.recent,
        "events": t.events.iter().rev().take(10).collect::<Vec<_>>(),
    })
}

fn parse_pairs(what: &str, s: &str) -> Vec<(String, String)> {
    s.split(',')
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .filter_map(|e| match e.split_once('=') {
            Some((k, v)) if !k.trim().is_empty() && !v.trim().is_empty() => Some((k.trim().to_owned(), v.trim().to_owned())),
            _ => {
                log::warn!("{what}: cannot read {e:?}, want name=value");
                None
            }
        })
        .collect()
}

fn env_secs(key: &str, default: u64) -> Duration {
    Duration::from_secs(env::var(key).ok().and_then(|v| v.parse().ok()).filter(|s| *s > 0).unwrap_or(default))
}

fn urls(what: &str, raw: &str) -> Vec<(String, String)> {
    let mut seen: Vec<String> = vec![];
    parse_pairs(what, raw)
        .into_iter()
        .filter_map(|(name, url)| {
            let url = url.trim_end_matches('/').to_owned();
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                log::warn!("{what}: {name}={url} is not a url, skipped");
                return None;
            }
            if seen.contains(&name) {
                log::warn!("{what}: {name} is listed twice, the first one counts");
                return None;
            }
            seen.push(name.clone());
            Some((name, url))
        })
        .collect()
}

fn config() -> Config {
    let one_token = env::var("OPS_TOKEN").ok().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty());
    let tokens = parse_pairs("OPS_TOKENS", &env::var("OPS_TOKENS").unwrap_or_default());
    let targets = urls("TARGETS", &env::var("TARGETS").unwrap_or_default())
        .into_iter()
        .map(|(name, url)| {
            let token = tokens.iter().find(|(n, _)| *n == name).map(|(_, t)| t.clone()).or_else(|| one_token.clone());
            Target { name, url, token, off: false, fleet: false }
        })
        .collect();
    let probes = urls("PROBES", &env::var("PROBES").unwrap_or_default()).into_iter().map(|(name, url)| Target { name, url, token: None, off: false, fleet: false }).collect();
    let targets_url = env::var("TARGETS_URL").ok().map(|u| u.trim().to_owned()).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
    let targets_token = env::var("TARGETS_TOKEN").ok().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty());
    let (targets_url, targets_token) = fleet_source(targets_url, targets_token, one_token.as_deref());
    let fleet_net = match env::var("STATS_FLEET_NET").ok().filter(|v| !v.trim().is_empty()) {
        None => Net::parse(FLEET_NET).unwrap_or(Net { base: 0x0a42_0000, mask: 0xffff_0000 }),
        Some(v) => Net::parse(&v).unwrap_or_else(|| {
            log::error!("STATS_FLEET_NET={v} is not an ipv4 a.b.c.d/n; using {FLEET_NET}");
            Net::parse(FLEET_NET).unwrap_or(Net { base: 0x0a42_0000, mask: 0xffff_0000 })
        }),
    };
    let hub_ip = hub_ip(env::var("STATS_HUB_WG_IP").ok().as_deref(), targets_url.as_deref(), &fleet_net);
    Config {
        targets,
        targets_url,
        targets_token,
        fleet_net,
        probes,
        webhook: env::var("ALERT_WEBHOOK").ok().map(|w| w.trim().to_owned()).filter(|w| !w.is_empty()),
        check_every: env_secs("CHECK_EVERY_SECS", 15),
        errors_every: env_secs("ERRORS_EVERY_SECS", 60),
        metrics_every: env_secs("METRICS_EVERY_SECS", 15),
        down_after: env::var("DOWN_AFTER").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(3),
        data_dir: PathBuf::from(env::var("DATA_DIR").unwrap_or_else(|_| "/data".into())),
        port: env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3002),
        push_port: env::var("PUSH_PORT").ok().and_then(|p| p.trim().parse().ok()).filter(|p| *p > 0),
        build: env::var("BUILD").ok().filter(|b| !b.trim().is_empty()).unwrap_or_else(|| "dev".into()),
        hub_ip,
    }
}

fn hub_ip(set: Option<&str>, targets_url: Option<&str>, net: &Net) -> Option<String> {
    if let Some(v) = set.map(str::trim).filter(|v| !v.is_empty()) {
        return v.parse::<std::net::Ipv4Addr>().ok().map(|ip| ip.to_string()).or_else(|| {
            log::warn!("STATS_HUB_WG_IP={v} is not an ipv4 address, ignored");
            None
        });
    }
    targets_url.and_then(url_ip).filter(|ip| net_ip(ip, net).is_some())
}

pub async fn run() -> anyhow::Result<()> {
    let cfg = Arc::new(config());
    match cfg.targets.len() {
        0 => log::warn!("TARGETS is empty: nothing to watch. prod=https://1.2.3.4,dev=https://… in .env, then docker compose up -d"),
        n => log::info!("watching {n} box(es) every {}s: {}", cfg.check_every.as_secs(), cfg.targets.iter().map(|t| format!("{}={}", t.name, t.url)).collect::<Vec<_>>().join(", ")),
    }
    for t in cfg.targets.iter().filter(|t| t.token.is_none()) {
        log::info!("{}: no OPS_TOKEN, so no error reports from it", t.name);
    }
    if !cfg.probes.is_empty() {
        log::info!("probing every {}s, an http answer under 500 counts as up: {}", cfg.check_every.as_secs(), cfg.probes.iter().map(|t| format!("{}={}", t.name, t.url)).collect::<Vec<_>>().join(", "));
    }
    let gate = Arc::new(Gate::from_env());
    if gate.is_demo() {
        log::warn!("STATS_PASSWORD is the demo password: anyone can sign in to this page as {} / test. set STATS_USER and STATS_PASSWORD in .env", gate.user());
    }
    if env::var("PUBLIC").is_ok_and(|p| p.trim() == "true") {
        log::warn!("PUBLIC=true is ignored: the page always asks for STATS_USER and STATS_PASSWORD");
    }
    if cfg.webhook.is_none() {
        log::info!("no ALERT_WEBHOOK: down and up are logged here and shown on the page, nothing is posted");
    }

    tokio::fs::create_dir_all(&cfg.data_dir).await?;
    let boxes = reqwest::Client::builder().timeout(PROBE_TIMEOUT).danger_accept_invalid_certs(true).build()?;
    if let Some(url) = &cfg.targets_url {
        log::info!("also watching the paired machines {url} lists, re-read every {}s", FLEET_EVERY.as_secs());
    }
    let fleet_http = fleet_client()?;
    let mut tracker = FleetTracker::default();
    let fleet = first_fleet(&cfg, &fleet_http, &mut tracker).await;
    let targets = tracker.with_static(&cfg.targets, &fleet);
    let mut store = reconcile(load(&cfg.data_dir).await, &targets, &cfg.probes);
    mark_off(&mut store.targets, &targets, Utc::now());
    save(&store, &cfg.data_dir).await?;
    let names = box_names(&targets, &cfg);
    let metrics = load_metrics(&cfg.data_dir, &names).await;
    let mut faults = crate::fault_log::load(&cfg.data_dir).await;
    let now_ms = Utc::now().timestamp_millis();
    faults.keep_boxes(&names, now_ms);
    faults.prune(now_ms);

    let app = App {
        cfg: cfg.clone(),
        targets: Arc::new(std::sync::RwLock::new(Arc::new(targets))),
        machines: Arc::new(std::sync::RwLock::new(tracker.machines())),
        rolls: Arc::default(),
        store: Arc::new(Mutex::new(store)),
        metrics: Arc::new(Mutex::new(metrics)),
        faults: Arc::new(Mutex::new(faults)),
        started: Instant::now(),
        boxes,
        fleet_http,
        reach: reqwest::Client::builder().timeout(PROBE_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build()?,
        hooks: reqwest::Client::builder().timeout(PROBE_TIMEOUT).build()?,
        gate,
        deploy_log: Arc::default(),
    };
    tokio::spawn(check_loop(app.clone()));
    tokio::spawn(errors_loop(app.clone()));
    tokio::spawn(metrics_loop(app.clone()));
    tokio::spawn(fleet_loop(app.clone(), tracker));
    tokio::spawn(rolls_loop(app.clone()));

    if let Some(port) = cfg.push_port {
        let addr = SocketAddr::from(([0, 0, 0, 0], port));
        let listener = tokio::net::TcpListener::bind(addr).await?;
        log::info!("monitor takes agent pushes on {addr}/push");
        let push_app = push_router(app.clone());
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, push_app).with_graceful_shutdown(crate::wait_for_signal()).await {
                log::error!("push listener: {e}");
            }
        });
    }
    let router = router(app.clone());
    let addr = SocketAddr::from(([0, 0, 0, 0], cfg.port));
    log::info!("monitor on {addr}, store {}", cfg.data_dir.join(STORE_FILE).display());
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(crate::wait_for_signal()).await?;
    save_metrics(&app).await;
    save_faults(&app).await;
    Ok(())
}

fn router(app: App) -> Router {
    let data = Router::new()
        .route("/api/monitor", get(state))
        .route("/api/monitor/metrics", get(series))
        .route("/api/monitor/timings", get(timing_table))
        .route("/api/monitor/timings/series", get(timing_series))
        .route("/api/monitor/timings/errors", get(timing_faults))
        .route("/api/monitor/architecture", get(architecture))
        .route("/api/monitor/machines", get(machines))
        .route("/api/monitor/deploys", get(deploys))
        .route_layer(axum::middleware::from_fn_with_state(app.gate.clone(), crate::monitor_gate::require));
    let doors = Router::new()
        .route("/api/monitor/login", post(crate::monitor_gate::login))
        .route("/api/monitor/logout", post(crate::monitor_gate::logout))
        .with_state(app.gate.clone());
    Router::new()
        .route("/", get(page))
        .route("/favicon.ico", get(icon_small))
        .route("/icon-32.png", get(icon_small))
        .route("/icon.png", get(icon_large))
        .route("/health", get(monitor_health))
        .merge(data)
        .with_state(app)
        .merge(doors)
        .route_layer(axum::middleware::from_fn_with_state(crate::ratelimit::Local::default(), crate::ratelimit::local))
        .layer(axum::middleware::map_response(crate::agent::no_store))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tgt(name: &str, url: &str) -> Target {
        Target { name: name.into(), url: url.into(), token: None, off: false, fleet: false }
    }

    fn net() -> Net {
        Net::parse(FLEET_NET).unwrap()
    }

    fn rows(t: &mut FleetTracker, body: Value) -> Vec<FleetRow> {
        t.rows(&serde_json::to_vec(&body).unwrap(), &net()).unwrap()
    }

    fn feed(t: &mut FleetTracker, body: Value) -> Vec<Target> {
        let r = rows(t, body);
        t.update(r)
    }

    fn row(name: &str, ip: &str, state: &str) -> Value {
        json!({ "name": name, "url": format!("http://{ip}:4300"), "token": "t", "state": state })
    }

    fn names(t: &[Target]) -> Vec<&str> {
        t.iter().map(|t| t.name.as_str()).collect()
    }

    #[test]
    fn fleet_urls_must_be_plain_agents_on_the_tunnel() {
        let n = net();
        assert_eq!(fleet_url("http://10.66.0.2:4300", &n), Ok("http://10.66.0.2:4300".into()));
        assert_eq!(fleet_url("http://10.66.3.9:4300/", &n), Ok("http://10.66.3.9:4300".into()));
        for (bad, why) in [
            ("https://10.66.0.2:4300", "not http"),
            ("file:///etc/passwd", "not http"),
            ("gopher://10.66.0.2:4300", "not http"),
            ("http://user:pw@10.66.0.2:4300", "has a login in it"),
            ("http://user@10.66.0.2:4300", "has a login in it"),
            ("http://10.66.0.2:4300/?x=1", "has a query"),
            ("http://10.66.0.2:4300/#x", "has a query"),
            ("http://10.66.0.2:4300/api/errors", "has a path"),
            ("http://169.254.169.254:4300", "outside STATS_FLEET_NET"),
            ("http://127.0.0.1:4300", "outside STATS_FLEET_NET"),
            ("http://10.67.0.2:4300", "outside STATS_FLEET_NET"),
            ("http://metadata.google.internal:4300", "not an ipv4 address"),
            ("http://[::1]:4300", "not an ipv4 address"),
            ("http://10.66.0.2", "not the agent port 4300"),
            ("http://10.66.0.2:80", "not the agent port 4300"),
            ("http://10.66.0.2:2375", "not the agent port 4300"),
            ("not a url", "not a url"),
        ] {
            assert_eq!(fleet_url(bad, &n), Err(why), "{bad}");
        }
        let wide = Net::parse("127.0.0.0/8").unwrap();
        assert!(fleet_url("http://127.0.0.1:4300", &wide).is_ok());
        assert!(Net::parse("10.66.0.0/33").is_none() && Net::parse("10.66.0.0").is_none() && Net::parse("x/8").is_none());
    }

    #[test]
    fn old_fleet_rows_without_the_machine_fields_still_parse() {
        let mut t = FleetTracker::default();
        let got = feed(&mut t, json!([row("pc1", "10.66.0.3", "online"), {"name":"pc2","url":"http://10.66.0.4:4300","token":"t"}]));
        assert_eq!(names(&got), ["pc1", "pc2"]);
        let m = t.machines();
        assert_eq!(m["pc1"], Machine { ip: Some("10.66.0.3".into()), priority: None, trusted: None, state: Some("online".into()) });
        assert_eq!(m["pc2"], Machine { ip: Some("10.66.0.4".into()), ..Default::default() });
    }

    #[test]
    fn new_fleet_fields_are_carried_and_bad_ones_drop_alone() {
        let mut t = FleetTracker::default();
        let got = feed(&mut t, json!([
            {"name":"eve","url":"http://10.66.0.3:4300","token":"t","state":"unreachable","ip":"10.66.0.3","priority":1,"trusted":true},
            {"name":"odd","url":"http://10.66.0.5:4300","token":"t","state":"online","ip":"169.254.169.254","priority":"x","trusted":"yes"},
            {"name":"big","url":"http://10.66.0.6:4300","token":"t","state":"online","priority":70000}
        ]));
        assert_eq!(names(&got), ["eve", "odd", "big"]);
        let m = t.machines();
        assert_eq!(m["eve"], Machine { ip: Some("10.66.0.3".into()), priority: Some(1), trusted: Some(true), state: Some("unreachable".into()) });
        assert_eq!(m["odd"], Machine { ip: Some("10.66.0.5".into()), priority: None, trusted: None, state: Some("online".into()) });
        assert_eq!(m["big"].priority, None);
    }

    #[test]
    fn a_fleet_state_change_keeps_the_target_and_only_moves_the_machine() {
        let mut t = FleetTracker::default();
        let a = feed(&mut t, json!([{"name":"eve","url":"http://10.66.0.3:4300","token":"t","state":"online","priority":1}]));
        let b = feed(&mut t, json!([{"name":"eve","url":"http://10.66.0.3:4300","token":"t","state":"unreachable","priority":1}]));
        assert_eq!(a, b, "the watched target is the same, so nothing reconciles");
        assert_eq!(t.machines()["eve"].state.as_deref(), Some("unreachable"));
        feed(&mut t, json!([]));
        assert_eq!(t.machines()["eve"].state.as_deref(), Some("unreachable"), "a missing machine keeps its last facts while it waits");
        feed(&mut t, json!([]));
        feed(&mut t, json!([]));
        assert!(t.machines().is_empty() && t.machines.is_empty());
    }

    #[test]
    fn saved_fleet_targets_still_load_and_get_their_ip_from_the_url() {
        let saved: Vec<Target> = serde_json::from_value(json!([{"name":"eve","url":"http://10.66.0.3:4300","token":"t","off":false,"fleet":true}])).unwrap();
        let mut t = FleetTracker::default();
        t.seed(saved, &net());
        assert_eq!(t.machines()["eve"], Machine { ip: Some("10.66.0.3".into()), ..Default::default() });
    }

    #[test]
    fn the_hub_ip_comes_from_the_env_or_the_fleet_url() {
        let n = net();
        assert_eq!(hub_ip(Some("10.66.0.9"), Some("http://10.66.0.1:4400/stats-targets"), &n).as_deref(), Some("10.66.0.9"));
        assert_eq!(hub_ip(Some(" "), Some("http://10.66.0.1:4400/stats-targets"), &n).as_deref(), Some("10.66.0.1"));
        assert_eq!(hub_ip(Some("nope"), Some("http://10.66.0.1:4400/stats-targets"), &n), None);
        assert_eq!(hub_ip(None, Some("http://fleet:4400/stats-targets"), &n), None);
        assert_eq!(hub_ip(None, Some("http://127.0.0.1:4400/stats-targets"), &n), None);
        assert_eq!(hub_ip(None, None, &n), None);
    }

    #[test]
    fn image_tags_are_the_tag_alone() {
        for (image, want) in [
            ("ghcr.io/owner/stream-api:30b022d", Some("30b022d")),
            ("localhost:5000/stream-api:abc", Some("abc")),
            ("redis:7-alpine", Some("7-alpine")),
            ("localhost:5000/stream-api", None),
            ("caddy", None),
            ("postgres@sha256:0123456789abcdef0123", Some("0123456789ab")),
            ("postgres:17@sha256:0123456789abcdef0123", Some("17")),
            ("sha256:fedcba9876543210", Some("fedcba987654")),
            ("", None),
        ] {
            assert_eq!(image_tag(image).as_deref(), want, "{image}");
        }
    }

    #[test]
    fn the_machine_view_has_no_token_url_or_registry_path() {
        let t = Target { name: "eve".into(), url: "http://10.66.0.3:4300".into(), token: Some("sekret-token".into()), off: false, fleet: true };
        let meta = Machine { ip: Some("10.66.0.3".into()), priority: Some(1), trusted: Some(false), state: Some("unreachable".into()) };
        let s = TargetState { name: "eve".into(), url: t.url.clone(), status: Status::Down, reason: Some("no answer in 5s".into()), ..Default::default() };
        let mut h = History::default();
        h.latest = Some(Sample { at: at(60), containers: vec![Container { name: "api".into(), image: "ghcr.io/owner/stream-api:30b022d".into(), state: "running".into(), health: Some("unhealthy".into()), restarts: Some(2), ..Default::default() }], ..Default::default() });
        h.agent = Some(json!({ "build": "30b022d", "up_secs": 5 }));
        let v = machine_view(&t, false, Some(&meta), Some("10.66.0.1"), Some(&s), Some(&h));
        assert_eq!((v["role"].as_str(), v["ip"].as_str(), v["priority"].as_u64(), v["trusted"].as_bool(), v["fleet_state"].as_str()), (Some("node"), Some("10.66.0.3"), Some(1), Some(false), Some("unreachable")));
        assert_eq!((v["status"].as_str(), v["agent_build"].as_str(), v["seen"].as_str()), (Some("down"), Some("30b022d"), Some(at(60).to_rfc3339_opts(SecondsFormat::AutoSi, true).as_str())));
        assert_eq!((v["containers"][0]["tag"].as_str(), v["containers"][0]["health"].as_str(), v["containers"][0]["restarts"].as_u64()), (Some("30b022d"), Some("unhealthy"), Some(2)));
        let text = v.to_string();
        for leak in ["sekret-token", "token", "ghcr.io", ":4300", "\"url\""] {
            assert!(!text.contains(leak), "the machine view has {leak} in it: {text}");
        }
        let hub = machine_view(&Target { fleet: false, ..t.clone() }, true, None, Some("10.66.0.1"), None, None);
        assert_eq!((hub["role"].as_str(), hub["ip"].as_str(), hub["priority"].as_u64(), hub["trusted"].as_bool(), hub["fleet_state"].as_str()), (Some("hub"), Some("10.66.0.1"), Some(100), Some(true), None));
        assert_eq!(hub["containers"], json!([]));
        let other = machine_view(&Target { fleet: false, ..t }, false, Some(&meta), Some("10.66.0.1"), None, None);
        assert_eq!((other["role"].as_str(), other["ip"].as_str(), other["priority"].as_u64()), (Some("box"), None, None));
    }

    #[test]
    fn fleet_lists_machines_and_their_state() {
        let mut t = FleetTracker::default();
        let body = json!([
            {"name":"pc1","url":"http://10.66.0.2:4300/","token":"t1","state":"online"},
            {"name":"pc2","url":"http://10.66.0.3:4300","token":null,"state":"offline-expected"},
            {"name":"pc3","url":"http://10.66.0.4:4300","token":"","state":"unknown"},
            {"name":"","url":"http://10.66.0.5:4300","token":"x","state":"online"},
            {"name":"Bad Name","url":"http://10.66.0.5:4300","token":"x","state":"online"},
            {"name":"bad","url":"file:///etc/passwd","token":"x","state":"online"},
            {"name":"meta","url":"http://169.254.169.254:4300","token":"x","state":"online"}
        ]);
        let got = feed(&mut t, body.clone());
        assert_eq!(got, vec![
            Target { name: "pc1".into(), url: "http://10.66.0.2:4300".into(), token: Some("t1".into()), off: false, fleet: true },
            Target { name: "pc2".into(), url: "http://10.66.0.3:4300".into(), token: None, off: true, fleet: true },
            Target { name: "pc3".into(), url: "http://10.66.0.4:4300".into(), token: None, off: true, fleet: true },
        ]);
        assert_eq!(t.warned.len(), 4);
        rows(&mut t, body);
        assert_eq!(t.warned.len(), 4, "each drop warns once per name");
        assert!(t.rows(b"{}", &net()).is_err());
    }

    #[test]
    fn a_new_machine_is_off_until_its_first_online_then_unknown_is_on() {
        let mut t = FleetTracker::default();
        assert!(feed(&mut t, json!([row("pc1", "10.66.0.2", "unknown")]))[0].off);
        assert!(!feed(&mut t, json!([row("pc1", "10.66.0.2", "online")]))[0].off);
        assert!(!feed(&mut t, json!([row("pc1", "10.66.0.2", "unknown")]))[0].off);
        assert!(!feed(&mut t, json!([row("pc1", "10.66.0.2", "unreachable")]))[0].off);
        assert!(feed(&mut t, json!([row("pc1", "10.66.0.2", "offline-expected")]))[0].off);
    }

    #[test]
    fn the_fleet_cap_is_twenty_and_warns_once_per_name() {
        let mut t = FleetTracker::default();
        let many: Vec<Value> = (0..25).map(|i| row(&format!("n{i}"), &format!("10.66.0.{}", i + 2), "online")).collect();
        let got = feed(&mut t, json!(many));
        assert_eq!(got.len(), MAX_FLEET_TARGETS);
        assert_eq!(t.warned.iter().filter(|w| w.starts_with("cap")).count(), 5);
    }

    #[test]
    fn at_the_cap_a_missing_machine_still_gets_three_strikes() {
        let mut t = FleetTracker::default();
        let list = |r: std::ops::Range<usize>| json!(r.map(|i| row(&format!("n{i}"), &format!("10.66.0.{}", i + 2), "online")).collect::<Vec<_>>());
        assert_eq!(feed(&mut t, list(0..20)).len(), MAX_FLEET_TARGETS);
        for strike in 1..FLEET_DROP_AFTER {
            let got = feed(&mut t, list(1..21));
            assert_eq!(got.len(), MAX_FLEET_TARGETS);
            assert!(names(&got).contains(&"n0"), "strike {strike}: n0 is kept");
            assert!(!names(&got).contains(&"n20"), "strike {strike}: the new machine waits for room");
        }
        let got = feed(&mut t, list(1..21));
        assert_eq!(got.len(), MAX_FLEET_TARGETS);
        assert!(!names(&got).contains(&"n0"), "third strike: n0 goes");
        assert!(names(&got).contains(&"n20"), "and the new machine takes its place");
        assert_eq!(t.warned.iter().filter(|w| w.starts_with("cap")).count(), 1);
    }

    #[test]
    fn an_empty_or_short_list_drops_nobody_until_three_in_a_row() {
        let mut t = FleetTracker::default();
        let both = json!([row("pc1", "10.66.0.2", "online"), row("pc2", "10.66.0.3", "online")]);
        assert_eq!(names(&feed(&mut t, both.clone())), ["pc1", "pc2"]);
        assert_eq!(names(&t.update(vec![])), ["pc1", "pc2"], "one empty list right after a full one changes nothing");
        assert_eq!(names(&t.update(vec![])), ["pc1", "pc2"], "nor does a second");
        assert_eq!(names(&feed(&mut t, both.clone())), ["pc1", "pc2"], "coming back resets the count");
        let one = json!([row("pc1", "10.66.0.2", "online")]);
        assert_eq!(names(&feed(&mut t, one.clone())), ["pc1", "pc2"]);
        assert_eq!(names(&feed(&mut t, one.clone())), ["pc1", "pc2"]);
        assert_eq!(names(&feed(&mut t, one)), ["pc1"], "gone from three lists in a row: dropped");
        assert_eq!(names(&t.update(vec![])), ["pc1"]);
        assert_eq!(names(&t.update(vec![])), ["pc1"]);
        assert!(t.update(vec![]).is_empty());
    }

    #[test]
    fn a_saved_list_is_checked_again_before_it_is_used() {
        let mut t = FleetTracker::default();
        t.seed(vec![tgt("pc1", "http://10.66.0.2:4300"), tgt("evil", "http://169.254.169.254:4300"), tgt("x y", "http://10.66.0.3:4300")], &net());
        assert_eq!(names(&t.current), ["pc1"]);
        assert!(t.current[0].fleet);
        assert_eq!(names(&t.update(vec![])), ["pc1"]);
    }

    #[test]
    fn static_targets_win_over_a_fleet_name() {
        let mut t = FleetTracker::default();
        let fixed = vec![tgt("test-machine", "https://frontend"), tgt("relay", "http://10.128.0.3:4300")];
        let fleet = vec![tgt("relay", "http://10.66.0.9:4300"), tgt("pc1", "http://10.66.0.2:4300")];
        let all = t.with_static(&fixed, &fleet);
        assert_eq!(all.iter().map(|t| (t.name.as_str(), t.url.as_str())).collect::<Vec<_>>(), vec![
            ("test-machine", "https://frontend"),
            ("relay", "http://10.128.0.3:4300"),
            ("pc1", "http://10.66.0.2:4300"),
        ]);
        t.with_static(&fixed, &fleet);
        assert_eq!(t.warned.len(), 1);
        assert_eq!(t.with_static(&fixed, &[]), fixed);
    }

    #[test]
    fn the_fleet_token_must_be_its_own() {
        let url = Some("http://10.66.0.1:4400/stats-targets".to_owned());
        assert_eq!(fleet_source(url.clone(), Some("fleet-only".into()), Some("ops")), (url.clone(), Some("fleet-only".into())));
        assert_eq!(fleet_source(url.clone(), None, Some("ops")), (None, None));
        assert_eq!(fleet_source(url, Some("ops".into()), Some("ops")), (None, None));
        assert_eq!(fleet_source(None, Some("t".into()), None), (None, None));
    }

    #[test]
    fn every_error_fault_and_event_names_its_machine() {
        assert_eq!(with_machine(&json!({ "machine": "pc1", "env": "x" }), "prod")["machine"], "pc1");
        assert_eq!(with_machine(&json!({ "machine": "", "env": "pc2" }), "prod")["machine"], "pc2");
        assert_eq!(with_machine(&json!({ "message": "boom" }), "prod")["machine"], "prod");
        let mut out = json!({ "rows": [{ "code": "500" }, { "code": "502", "machine": "pc9" }] });
        tag_machine(&mut out, "pc1");
        assert_eq!(out["machine"], "pc1");
        assert_eq!(out["rows"][0]["machine"], "pc1");
        assert_eq!(out["rows"][1]["machine"], "pc9");
        let mut t = TargetState { name: "pc1".into(), ..Default::default() };
        push_event(&mut t, at(100), "down", "pc1 is down".into());
        t.errors.push(json!({ "id": 1, "env": "hubbox", "machine": "hub", "message": "x" }));
        let v = view(&t);
        assert_eq!(v["events"][0]["machine"], "pc1");
        assert_eq!(v["errors"][0]["machine"], "hub");
    }

    #[test]
    fn debug_never_prints_a_token() {
        let t = Target { name: "pc1".into(), url: "http://10.66.0.2:4300".into(), token: Some("s3cret-token".into()), off: false, fleet: true };
        let shown = format!("{t:?} {:?}", vec![t.clone()]);
        assert!(!shown.contains("s3cret-token") && shown.contains("<set>"), "{shown}");
        assert!(format!("{:?}", tgt("a", "b")).contains("token: None"));
    }

    #[tokio::test]
    async fn the_fleet_file_is_private_and_replaced_whole() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("monitor-fleet-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FLEET_FILE), "old").unwrap();
        std::fs::set_permissions(dir.join(FLEET_FILE), std::fs::Permissions::from_mode(0o644)).unwrap();
        let t = Target { name: "pc1".into(), url: "http://10.66.0.2:4300".into(), token: Some("tok".into()), off: false, fleet: true };
        save_fleet(&dir, std::slice::from_ref(&t)).await;
        let meta = std::fs::metadata(dir.join(FLEET_FILE)).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        let back: Vec<Target> = serde_json::from_slice(&std::fs::read(dir.join(FLEET_FILE)).unwrap()).unwrap();
        assert_eq!(back, vec![t]);
        assert!(!dir.join(format!("{FLEET_FILE}.tmp")).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn metrics_follow_the_target_list() {
        let mut m: HashMap<String, History> = HashMap::new();
        m.insert("pc1".into(), History::default());
        m.insert("gone".into(), History::default());
        keep_metrics(&mut m, &["pc1".to_owned(), "pc2".to_owned()]);
        let mut keys: Vec<&String> = m.keys().collect();
        keys.sort();
        assert_eq!(keys, ["pc1", "pc2"]);
    }

    #[tokio::test]
    async fn fleet_targets_are_polled_without_following_redirects() {
        let base = serve(Router::new().route("/health", get(|| async { (StatusCode::FOUND, [(axum::http::header::LOCATION, "http://169.254.169.254/")], "") }))).await;
        let r = fleet_client().unwrap().get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::FOUND);
        let app = gated(Gate::new("billy", "hunter2"));
        let fleet = Target { fleet: true, ..tgt("pc1", "http://10.66.0.2:4300") };
        let r = app.client(&fleet).get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(r.status(), StatusCode::FOUND);
    }

    #[test]
    fn a_machine_switched_off_on_purpose_is_off_not_down_and_comes_back_unknown() {
        let mut targets = vec![tgt("pc1", "http://10.66.0.2:4300")];
        let mut store = reconcile(Store::default(), &targets, &[]);
        store.targets[0].status = Status::Down;
        targets[0].off = true;
        mark_off(&mut store.targets, &targets, at(100));
        assert_eq!(store.targets[0].status, Status::Off);
        assert_eq!(store.targets[0].events.back().map(|e| e.kind.as_str()), Some("off"));
        mark_off(&mut store.targets, &targets, at(200));
        assert_eq!(store.targets[0].since, Some(at(100)));
        targets[0].off = false;
        mark_off(&mut store.targets, &targets, at(300));
        assert_eq!(store.targets[0].status, Status::Unknown);
        assert_eq!(serde_json::to_value(Status::Off).unwrap(), json!("off"));
    }

    #[test]
    fn a_fleet_change_keeps_the_history_of_machines_that_stay() {
        let a = vec![tgt("test-machine", "https://frontend"), tgt("pc1", "http://10.66.0.2:4300")];
        let mut store = reconcile(Store::default(), &a, &[]);
        store.targets[1].last_ok = Some(at(5));
        let b = vec![tgt("test-machine", "https://frontend"), tgt("pc2", "http://10.66.0.3:4300"), tgt("pc1", "http://10.66.0.2:4300")];
        let store = reconcile(store, &b, &[]);
        assert_eq!(store.targets.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["test-machine", "pc2", "pc1"]);
        assert_eq!(store.targets[2].last_ok, Some(at(5)));
        let store = reconcile(store, &a[..1], &[]);
        assert_eq!(store.targets.len(), 1);
    }

    #[test]
    fn the_icons_are_pngs_the_page_links() {
        for (icon, side) in [(ICON_32, 32u32), (ICON_180, 180)] {
            assert_eq!(&icon[..8], b"\x89PNG\r\n\x1a\n");
            assert_eq!(u32::from_be_bytes(icon[16..20].try_into().unwrap()), side);
            assert_eq!(u32::from_be_bytes(icon[20..24].try_into().unwrap()), side);
        }
        for href in ["href=\"/icon-32.png\"", "href=\"/icon.png\"", "src=\"/icon.png\""] {
            assert!(PAGE.contains(href), "the page has no {href}");
        }
    }

    fn ok(up_secs: u64, build: &str) -> Probe {
        let body = json!({ "ok": true, "up_secs": up_secs, "build": build, "video_up_secs": up_secs, "video_build": build });
        Probe { ok: true, status: Some(200), latency_ms: 10, body: Some(body), reason: None }
    }
    fn dead() -> Probe {
        Probe { ok: false, status: None, latency_ms: 5000, body: None, reason: Some("no answer in 5s".into()) }
    }
    fn at(secs: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + secs, 0).unwrap()
    }

    #[test]
    fn pairs() {
        assert_eq!(parse_pairs("x", " prod = https://a , dev=https://b/,,"), vec![("prod".to_owned(), "https://a".to_owned()), ("dev".to_owned(), "https://b/".to_owned())]);
        assert!(parse_pairs("x", "nonsense").is_empty());
        assert!(parse_pairs("x", "").is_empty());
    }

    #[test]
    fn up_down_up() {
        let mut t = TargetState { name: "prod".into(), ..Default::default() };
        assert!(apply(&mut t, ok(100, "aaa"), at(0), 3).is_empty());
        assert_eq!(t.status, Status::Up);
        assert_eq!(t.events.back().unwrap().kind, "up");
        assert!(apply(&mut t, dead(), at(15), 3).is_empty());
        assert!(apply(&mut t, dead(), at(30), 3).is_empty());
        assert_eq!((t.status, t.failures), (Status::Up, 2));
        let alerts = apply(&mut t, dead(), at(45), 3);
        assert_eq!(alerts, vec!["prod DOWN: no answer in 5s"]);
        assert_eq!((t.status, t.since), (Status::Down, Some(at(15))));
        let alerts = apply(&mut t, ok(5, "aaa"), at(300), 3);
        assert_eq!(alerts, vec!["prod UP after 4m 45s"]);
        assert_eq!((t.status, t.since, t.failures), (Status::Up, Some(at(300)), 0));
        assert!(t.events.iter().any(|e| e.kind == "restart" && e.text.starts_with("api restarted")));
        let (c, f) = t.hours.iter().fold((0, 0), |(c, f), h| (c + h.checks, f + h.failed));
        assert_eq!((c, f), (5, 3));
        assert_eq!(uptime(&t.hours, 24), Some(40.0));
    }

    #[test]
    fn the_poll_keeps_its_last_ten_newest_first_and_lands_on_the_api_container() {
        let mut t = TargetState::default();
        for i in 0..12 {
            apply(&mut t, if i == 11 { dead() } else { ok(10 + i, "aaa") }, at(i as i64 * 15), 3);
        }
        assert_eq!(t.recent.len(), KEEP_POLLS);
        assert!(!t.recent[0].ok && t.recent[0].error.as_deref() == Some("no answer in 5s"));
        assert!(t.recent[1].ok && t.recent[1].ms == 10 && t.recent[1].at == Some(at(150)));
        let poll = ApiHealth { from: "monitor".into(), path: POLL_PATH.into(), every_secs: 15, runs: t.recent.iter().cloned().collect() };
        let s = Sample { containers: vec![Container { name: "stream-api-1".into(), service: Some("api".into()), ..Default::default() }, Container { name: "chat".into(), ..Default::default() }], ..Default::default() };
        let out = with_poll(&s, Some(poll));
        assert_eq!(out.containers[0].api.as_ref().map(|a| a.runs.len()), Some(KEEP_POLLS));
        assert!(out.containers[1].api.is_none());
        assert!(with_poll(&s, None).containers.iter().all(|c| c.api.is_none()));
    }

    #[test]
    fn the_poll_lands_on_the_first_api_instance_by_its_labels() {
        let poll = ApiHealth { from: "monitor".into(), path: POLL_PATH.into(), every_secs: 15, runs: vec![] };
        let api = |name: &str, i: u8| Container { name: name.into(), service: Some(if i == 1 { "api".into() } else { format!("api-{i}") }), role: Some("api".into()), instance: Some(i), ..Default::default() };
        let s = Sample { containers: vec![api("api-pc1-2", 2), api("api-pc1-3", 3), api("api-pc1", 1)], ..Default::default() };
        let out = with_poll(&s, Some(poll.clone()));
        assert!(out.containers[2].api.is_some() && out.containers[0].api.is_none() && out.containers[1].api.is_none());
        let old = Sample { containers: vec![Container { name: "api".into(), ..Default::default() }], ..Default::default() };
        assert!(with_poll(&old, Some(poll)).containers[0].api.is_some(), "a container from before the labels still gets it by name");
    }

    #[test]
    fn roll_progress_comes_from_fleets_rolls_next_to_its_targets() {
        assert_eq!(rolls_url("http://10.66.0.1:4400/stats-targets").as_deref(), Some("http://10.66.0.1:4400/rolls"));
        assert_eq!(rolls_url("http://fleet:4400/stats-targets?x=1").as_deref(), Some("http://fleet:4400/rolls"));
        assert_eq!(rolls_url("not a url"), None);
        let rolls = json!({
            "active": [
                { "machine": "pc1", "service": "chat", "k": 1, "n": 2, "phase": "done", "instance": 1, "updated": 1_000 },
                { "machine": "pc1", "service": "api", "k": 2, "n": 3, "phase": "restarting", "instance": 2, "updated": 1_010 },
                { "machine": "hub", "service": "home", "k": 1, "n": 1, "phase": "restarting", "instance": 1, "updated": 990 }
            ],
            "recent": [
                { "at": 1_010, "machine": "pc1", "service": "api", "i": 2, "k": 2, "n": 3, "phase": "restarting", "build": "a3f8c53" },
                { "at": 1_000, "machine": "pc1", "service": "chat", "i": 1, "k": 1, "n": 2, "phase": "done" }
            ]
        });
        let r = roll_for(&rolls, "pc1").unwrap();
        assert_eq!((r["service"].as_str(), r["k"].as_u64(), r["n"].as_u64(), r["phase"].as_str()), (Some("api"), Some(2), Some(3), Some("restarting")), "the newest active roll of that machine");
        assert_eq!(r["since"], json!(DateTime::<Utc>::from_timestamp(1_010, 0)));
        assert_eq!(roll_for(&rolls, "hub").unwrap()["service"], "home");
        assert!(roll_for(&rolls, "pc2").is_none() && roll_for(&Value::Null, "pc1").is_none());
        let (first, seen) = roll_events(&rolls, None);
        assert!(first.is_empty() && seen == Some(1_010), "the first read only learns where the ring is");
        let (again, seen) = roll_events(&rolls, seen);
        assert!(again.is_empty() && seen == Some(1_010), "nothing is told twice");
        let mut more = rolls.clone();
        more["recent"].as_array_mut().unwrap().insert(0, json!({ "at": 1_020, "machine": "pc1", "service": "api", "i": 2, "k": 2, "n": 3, "phase": "done", "build": "9d01e22" }));
        let (new, seen) = roll_events(&more, seen);
        assert_eq!(seen, Some(1_020));
        assert_eq!(new.len(), 1);
        assert_eq!((new[0].0.as_str(), new[0].2.as_str()), ("pc1", "roll api 2/3 done (instance 2) 9d01e22"));
    }

    #[test]
    fn a_new_build_is_an_event() {
        let mut t = TargetState::default();
        apply(&mut t, ok(10, "aaa"), at(0), 3);
        apply(&mut t, ok(20, "bbb"), at(15), 3);
        let builds: Vec<&str> = t.events.iter().filter(|e| e.kind == "build").map(|e| e.text.as_str()).collect();
        assert_eq!(builds, vec!["api build aaa → bbb", "video build aaa → bbb"]);
    }

    #[test]
    fn a_new_release_is_an_event() {
        let mut t = TargetState::default();
        let (mut a, mut b) = (ok(10, "aaa"), ok(20, "aaa"));
        a.body.as_mut().unwrap()["version"] = json!("v12");
        b.body.as_mut().unwrap()["version"] = json!("v13");
        apply(&mut t, a, at(0), 3);
        apply(&mut t, b, at(15), 3);
        let builds: Vec<&str> = t.events.iter().filter(|e| e.kind == "build").map(|e| e.text.as_str()).collect();
        assert_eq!(builds, vec!["release v12 → v13"]);
    }

    #[test]
    fn errors_merge_newest_first_without_repeats() {
        let mut t = TargetState::default();
        merge_errors(&mut t, vec![json!({ "id": 2 }), json!({ "id": 1 })]);
        merge_errors(&mut t, vec![json!({ "id": 3 }), json!({ "id": 2 })]);
        let ids: Vec<i64> = t.errors.iter().map(|r| r["id"].as_i64().unwrap()).collect();
        assert_eq!(ids, vec![3, 2, 1]);
    }

    fn dep(id: i64, release: &str) -> Value {
        json!({ "id": id, "release": release })
    }

    #[test]
    fn the_deploy_log_grows_by_id_and_keeps_the_newest_thousand() {
        let old: Vec<Value> = (1..=1000).rev().map(|i| dep(i, &format!("v{i}"))).collect();
        let next = merge_deploys(&old, vec![dep(1002, "v1002"), dep(1001, "v1001"), dep(1000, "v1000-again"), json!({ "release": "no id" })], false);
        assert_eq!(next.len(), DEPLOYS_KEEP);
        assert_eq!(next.iter().take(3).map(deploy_id).collect::<Vec<_>>(), vec![1002, 1001, 1000]);
        assert_eq!(next[2]["release"], "v1000-again");
        assert_eq!(deploy_id(next.last().unwrap()), 3);
        let full = merge_deploys(&next, vec![dep(5, "v5"), dep(7, "v7")], true);
        assert_eq!(full.iter().map(deploy_id).collect::<Vec<_>>(), vec![7, 5]);
        assert_eq!(merge_deploys(&full, vec![], false), full);
    }

    #[test]
    fn the_page_gets_the_rows_only_when_its_copy_is_old() {
        let mut c = DeployCache::default();
        assert_eq!(deploy_answer(&c, None)["log"], Value::Null);
        c.any = true;
        c.version = 4;
        c.deploys = vec![dep(2, "v2"), dep(1, "v1")];
        c.events = json!([]);
        let fresh = deploy_answer(&c, Some(3));
        assert_eq!((fresh["log"]["deploys"].as_array().map(Vec::len), fresh["log"]["version"].as_u64(), fresh["log"]["count"].as_u64()), (Some(2), Some(4), Some(2)));
        let same = deploy_answer(&c, Some(4));
        assert!(same["log"].get("deploys").is_none());
        assert_eq!((same["log"]["same"].as_bool(), same["log"]["count"].as_u64()), (Some(true), Some(2)));
    }

    fn gated(gate: Gate) -> App {
        let target = Target { name: "prod".into(), url: "http://127.0.0.1:9".into(), token: None, off: false, fleet: false };
        let mut t = TargetState { name: "prod".into(), url: target.url.clone(), ..Default::default() };
        merge_errors(&mut t, vec![json!({ "id": 1, "ip": "203.0.113.9", "name": "billy" })]);
        App {
            cfg: Arc::new(Config {
                targets: vec![target.clone()],
                targets_url: None,
                targets_token: None,
                fleet_net: Net::parse(FLEET_NET).unwrap(),
                probes: vec![],
                webhook: None,
                check_every: Duration::from_secs(15),
                errors_every: Duration::from_secs(60),
                metrics_every: Duration::from_secs(15),
                down_after: 3,
                data_dir: std::env::temp_dir(),
                port: 0,
                push_port: None,
                build: "b1".into(),
                hub_ip: Some("10.66.0.1".into()),
            }),
            targets: Arc::new(std::sync::RwLock::new(Arc::new(vec![target]))),
            machines: Arc::default(),
            rolls: Arc::default(),
            store: Arc::new(Mutex::new(Store { targets: vec![t], probes: vec![] })),
            metrics: Arc::default(),
            faults: Arc::default(),
            started: Instant::now(),
            boxes: quick(true),
            fleet_http: fleet_client().unwrap(),
            reach: quick(false),
            hooks: quick(false),
            gate: Arc::new(gate),
            deploy_log: Arc::default(),
        }
    }

    const DATA: [&str; 8] = [
        "/api/monitor",
        "/api/monitor/metrics?target=prod&range=1h",
        "/api/monitor/timings?range=1h",
        "/api/monitor/timings/series?target=prod&range=1h&key=x",
        "/api/monitor/timings/errors?target=prod&key=x",
        "/api/monitor/architecture?target=prod",
        "/api/monitor/machines",
        "/api/monitor/deploys",
    ];

    async fn sign_in(c: &reqwest::Client, base: &str, user: &str, password: &str) -> reqwest::Response {
        c.post(format!("{base}/api/monitor/login")).json(&json!({ "user": user, "password": password })).send().await.unwrap()
    }

    #[tokio::test]
    async fn the_page_is_a_login_form_and_every_data_route_is_401_until_signed_in() {
        let base = serve(router(gated(Gate::new("billy", "hunter2")))).await;
        let c = quick(false);

        let login = c.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(login.status(), 200);
        assert!(login.headers()["cache-control"].to_str().unwrap().contains("no-store"));
        let html = login.text().await.unwrap();
        assert!(html.contains(r#"id="login""#) && html.contains("/api/monitor/login"));
        for leak in ["prod", "203.0.113.9", "/api/monitor/metrics", "setInterval"] {
            assert!(!html.contains(leak), "the login page has {leak} in it");
        }
        assert_eq!(c.get(format!("{base}/health")).send().await.unwrap().status(), 200);

        for path in DATA {
            for cookie in [None, Some("stats_session=nope")] {
                let mut req = c.get(format!("{base}{path}"));
                if let Some(cookie) = cookie {
                    req = req.header("cookie", cookie);
                }
                let res = req.send().await.unwrap();
                assert_eq!(res.status(), 401, "{path} with {cookie:?}");
                assert!(!res.text().await.unwrap().contains("203.0.113.9"));
            }
        }

        assert_eq!(sign_in(&c, &base, "billy", "hunter").await.status(), 401);
        assert_eq!(sign_in(&c, &base, "billy ", "hunter2").await.status(), 401);
        let bad = c.post(format!("{base}/api/monitor/login")).body("user=billy&password=hunter2").send().await.unwrap();
        assert_eq!(bad.status(), 400);

        let ok = sign_in(&c, &base, "billy", "hunter2").await;
        assert_eq!(ok.status(), 204);
        let set = ok.headers()["set-cookie"].to_str().unwrap().to_owned();
        for part in ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"] {
            assert!(set.contains(part), "{set} has no {part}");
        }
        let cookie = set.split(';').next().unwrap().to_owned();

        let page = c.get(format!("{base}/")).header("cookie", &cookie).send().await.unwrap().text().await.unwrap();
        assert!(page.contains("/api/monitor/metrics") && !page.contains(r#"id="login""#), "signed in, / is the dashboard");
        let st = c.get(format!("{base}/api/monitor")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(st.status(), 200);
        let st: Value = st.json().await.unwrap();
        assert_eq!(st["targets"][0]["errors"][0]["ip"], "203.0.113.9", "signed in, the reports are there");
        assert_eq!(st["monitor"]["user"], "billy");
        for path in DATA {
            let res = c.get(format!("{base}{path}")).header("cookie", &cookie).send().await.unwrap();
            assert_ne!(res.status(), 401, "{path} signed in");
        }
        let ms: Value = c.get(format!("{base}/api/monitor/machines")).header("cookie", &cookie).send().await.unwrap().json().await.unwrap();
        assert_eq!((ms["machines"][0]["name"].as_str(), ms["machines"][0]["role"].as_str(), ms["machines"][0]["ip"].as_str(), ms["machines"][0]["priority"].as_u64()), (Some("prod"), Some("hub"), Some("10.66.0.1"), Some(100)));

        let out = c.post(format!("{base}/api/monitor/logout")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(out.status(), 204);
        assert!(out.headers()["set-cookie"].to_str().unwrap().contains("Max-Age=0"));
        assert_eq!(c.get(format!("{base}/api/monitor")).header("cookie", &cookie).send().await.unwrap().status(), 401);
        let again = c.get(format!("{base}/")).header("cookie", &cookie).send().await.unwrap().text().await.unwrap();
        assert!(again.contains(r#"id="login""#), "signed out, / is the form again");
    }

    #[tokio::test]
    async fn ten_wrong_passwords_lock_the_door_for_that_address() {
        let base = serve(router(gated(Gate::new("billy", "hunter2")))).await;
        let c = quick(false);
        for _ in 0..crate::monitor_gate::FAILS_ALLOWED {
            assert_eq!(sign_in(&c, &base, "billy", "guess").await.status(), 401);
        }
        let locked = sign_in(&c, &base, "billy", "hunter2").await;
        assert_eq!(locked.status(), 429, "the right password is refused too while locked");
        assert!(locked.headers().contains_key("retry-after"));
        let other = c.post(format!("{base}/api/monitor/login")).header("x-forwarded-for", "198.51.100.7").json(&json!({ "user": "billy", "password": "hunter2" })).send().await.unwrap();
        assert_eq!(other.status(), 204, "another address still gets in");
    }

    #[test]
    fn reconcile_keeps_history_by_name() {
        let stored = Store { targets: vec![TargetState { name: "prod".into(), url: "https://old".into(), failures: 2, ..Default::default() }], probes: vec![] };
        let targets = vec![
            Target { name: "dev".into(), url: "https://d".into(), token: None, off: false, fleet: false },
            Target { name: "prod".into(), url: "https://new".into(), token: Some("t".into()), off: false, fleet: false },
        ];
        let out = reconcile(stored, &targets, &[]);
        assert_eq!(out.targets.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["dev", "prod"]);
        assert_eq!((out.targets[1].url.as_str(), out.targets[1].failures), ("https://new", 2));
        assert_eq!(out.targets[0].errors_status.as_deref(), Some("no OPS_TOKEN for this box"));
    }

    #[test]
    fn agent_down_after_misses_and_up_once() {
        let mut h = History::default();
        assert_eq!(agent_check(&mut h, "prod", Ok(()), 3), None);
        assert_eq!(agent_check(&mut h, "prod", Err("no answer in 5s"), 3), None);
        assert_eq!(agent_check(&mut h, "prod", Err("no answer in 5s"), 3), None);
        assert_eq!(agent_check(&mut h, "prod", Err("502: caddy answers, the agent behind it does not"), 3), Some(("agent-down", "prod agent DOWN: 502: caddy answers, the agent behind it does not".into())));
        assert_eq!(agent_check(&mut h, "prod", Err("no answer in 5s"), 3), None);
        assert_eq!(agent_check(&mut h, "prod", Ok(()), 3), Some(("agent-up", "prod agent UP".into())));
        assert_eq!(agent_check(&mut h, "prod", Ok(()), 3), None);
        assert_eq!(agent_check(&mut h, "prod", Err("x"), 3), None);
        assert_eq!(h.agent_failures, 1);
    }

    fn sample(secs: i64, cpu: f64, containers: &[(&str, f64)]) -> Sample {
        let mut s = Sample { at: at(secs), ..Default::default() };
        s.host.cpu_pct = Some(cpu);
        s.host.mem_used = Some(1_000_000);
        s.containers = containers
            .iter()
            .map(|(name, cpu)| Container { name: name.to_string(), state: "running".into(), cpu_pct: Some(*cpu), ..Default::default() })
            .collect();
        s.containers.push(Container { name: "stopped".into(), state: "exited".into(), ..Default::default() });
        s
    }

    #[test]
    fn samples_fold_into_the_three_ranges() {
        let mut h = History::default();
        for i in 0..8 {
            h.add(sample(i * 15, (i * 10) as f64, &[("api", 1.0 + i as f64)]));
        }
        assert_eq!(h.tiers[0].len(), 8);
        assert_eq!(h.tiers[1].len(), 1);
        assert_eq!(h.tiers[1][0].n, 8);
        assert_eq!(h.tiers[1][0].h[0], Some(35.0));
        assert_eq!(h.tiers[1][0].c["api"][0], Some(4.5));
        assert!(!h.tiers[1][0].c.contains_key("stopped"));
        h.add(sample(120, 99.0, &[("api", 1.0), ("video", 50.0)]));
        assert_eq!(h.tiers[1].len(), 2);
        assert_eq!(h.tiers[1][1].c["video"][0], Some(50.0));
        h.add(sample(60, 1.0, &[]));
        assert_eq!(h.tiers[0].len(), 9, "an older sample than the newest is ignored");
    }

    #[test]
    fn a_range_keeps_its_window() {
        let mut tier = VecDeque::new();
        for i in 0..300 {
            fold(&mut tier, 15, 240, i * 15, &[Some(1.0)], &BTreeMap::new());
        }
        assert_eq!(tier.len(), 240);
        fold(&mut tier, 15, 240, 300 * 15 + 3600 * 2, &[Some(1.0)], &BTreeMap::new());
        assert_eq!(tier.len(), 1, "after a long gap the old points are past the window");
    }

    #[test]
    fn series_are_columns_with_gaps() {
        let mut h = History::default();
        h.add(sample(0, 10.0, &[("api", 1.0)]));
        h.add(sample(15, 20.0, &[("api", 2.0), ("video", 9.0)]));
        let s = h.series(0);
        assert_eq!(s["t"], json!([at(0).timestamp(), at(15).timestamp()]));
        assert_eq!(s["host"]["cpu_pct"], json!([10.0, 20.0]));
        assert_eq!(s["host"]["mem_used"], json!([1_000_000.0, 1_000_000.0]));
        assert_eq!(s["containers"]["video"]["cpu_pct"], json!([null, 9.0]));
        assert_eq!(s["containers"]["api"]["cpu_pct"], json!([1.0, 2.0]));
        assert_eq!(h.summary()["containers"], json!(2));
        assert_eq!(h.summary()["site"], Value::Null);
        let back: HashMap<String, History> = serde_json::from_slice(&serde_json::to_vec(&HashMap::from([("prod".to_string(), h)])).unwrap()).unwrap();
        assert_eq!(back["prod"].tiers[0].len(), 2);
        let mut h = History::default();
        h.add(Sample { site: Some(crate::agent::Site { live: Some(3), viewers: Some(118), ..Default::default() }), ..sample(30, 5.0, &[]) });
        assert_eq!(h.summary()["site"], json!({ "live": 3, "viewers": 118 }));
    }

    #[tokio::test]
    async fn a_pushing_agent_is_known_by_its_token_and_its_link_is_charted() {
        let app = gated(Gate::new("billy", "hunter2"));
        let node = Target { name: "thinkpad".into(), url: "http://10.66.7.2:4300".into(), token: Some("node-token-0123456789".into()), off: false, fleet: true };
        *app.targets.write().unwrap() = Arc::new(vec![node]);
        let base = serve(push_router(app.clone())).await;
        let c = quick(false);
        let at = |i: i64| Utc::now() - TimeDelta::seconds(30 - i);
        let body = json!({
            "sent_at": Utc::now(),
            "link": { "rtt_ms": 36.0, "server_ms": 2.5, "offset_ms": 0.0 },
            "samples": [ { "at": at(0), "host": { "cpu_pct": 10.0 } }, { "at": at(15), "host": { "cpu_pct": 20.0 } } ],
        });
        let none = c.post(format!("{base}/push")).json(&body).send().await.unwrap();
        assert_eq!(none.status(), 401);
        let wrong = c.post(format!("{base}/push")).bearer_auth("nope").json(&body).send().await.unwrap();
        assert_eq!(wrong.status(), 401);
        let ok = c.post(format!("{base}/push")).bearer_auth("node-token-0123456789").json(&body).send().await.unwrap();
        assert_eq!(ok.status(), 200);
        let reply: crate::agent::PushReply = ok.json().await.unwrap();
        assert!(reply.replied_at >= reply.received_at);
        assert_eq!(reply.acked.map(|a| a.timestamp()), Some(at(15).timestamp()));
        let m = app.metrics.lock().await;
        let h = m.get("thinkpad").expect("a history for the pusher");
        assert!(push_is_fresh(h.pushed_at, Utc::now(), Duration::from_secs(15)));
        let link = h.latest.as_ref().and_then(|s| s.link.clone()).expect("the newest sample carries the link");
        assert!(link.lag_ms.is_some_and(|l| l >= 14_000.0), "the newest sample was 15 s old when it came");
        let series = h.series(0);
        assert_eq!(series["host"]["net_ms"].as_array().and_then(|a| a.last()).and_then(Value::as_f64), Some(18.0));
        assert_eq!(series["host"]["server_ms"].as_array().and_then(|a| a.last()).and_then(Value::as_f64), Some(2.5));
    }

    #[test]
    fn a_machine_that_stopped_pushing_is_pulled_again() {
        let now = Utc::now();
        let every = Duration::from_secs(15);
        assert!(!push_is_fresh(None, now, every));
        assert!(push_is_fresh(Some(now - TimeDelta::seconds(20)), now, every));
        assert!(!push_is_fresh(Some(now - TimeDelta::seconds(46)), now, every));
    }

    async fn serve(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        format!("http://{addr}")
    }

    fn quick(redirects: bool) -> reqwest::Client {
        let b = reqwest::Client::builder().timeout(Duration::from_secs(2));
        if redirects { b } else { b.redirect(reqwest::redirect::Policy::none()) }.build().unwrap()
    }

    #[tokio::test]
    async fn an_agent_box_is_up_on_its_own_health() {
        let agent = serve(Router::new().route("/health", get(|| async { Json(json!({ "ok": true, "up_secs": 9, "build": "b1", "samples": 3 })) }))).await;
        let (p, path) = probe(&quick(true), &agent, POLL_PATH).await;
        assert_eq!((p.ok, p.status, path), (true, Some(200), AGENT_PATH));
        assert_eq!(p.body, Some(json!({ "ok": true, "agent_up_secs": 9, "agent_build": "b1" })));
        let (p, path) = probe(&quick(true), &agent, AGENT_PATH).await;
        assert_eq!((p.ok, path), (true, AGENT_PATH));

        let spa = serve(Router::new().route("/health", get(|| async { "<html>the site</html>" }))).await;
        let (p, path) = probe(&quick(true), &spa, POLL_PATH).await;
        assert_eq!((p.ok, p.status, path), (false, Some(404), POLL_PATH), "a page at /health is not an agent");

        let app = serve(Router::new().route("/api/health", get(|| async { Json(json!({ "ok": true, "up_secs": 5 })) }))).await;
        let (p, path) = probe(&quick(true), &app, AGENT_PATH).await;
        assert_eq!((p.ok, path), (true, POLL_PATH), "a box that was an agent and is an app again finds its way back");
    }

    #[tokio::test]
    async fn a_probe_counts_an_answer_under_500_and_a_5xx_or_no_answer_is_down() {
        let base = serve(
            Router::new()
                .route("/", get(|| async { (StatusCode::NOT_FOUND, "404 page not found") }))
                .route("/busy", get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "no backend") }))
                .route("/broken", get(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "") }))
                .route("/moved", get(|| async { (StatusCode::FOUND, [(axum::http::header::LOCATION, "http://127.0.0.1:9/")], "") })),
        )
        .await;
        let p = reach(&quick(false), &format!("{base}/")).await;
        assert_eq!((p.ok, p.status, p.reason), (true, Some(404), None));
        let p = reach(&quick(false), &format!("{base}/moved")).await;
        assert_eq!((p.ok, p.status), (true, Some(302)), "a redirect is an answer, not followed");
        let p = reach(&quick(false), &format!("{base}/busy")).await;
        assert_eq!((p.ok, p.status, p.reason.as_deref()), (false, Some(503), Some("503: the server answers with an error")), "a 503 is down");
        let p = reach(&quick(false), &format!("{base}/broken")).await;
        assert_eq!((p.ok, p.status), (false, Some(500)));
        assert_eq!(probe_timing("https://relay.nodentity.xyz", &p).err, 1);
        let dead = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap()
        };
        let p = reach(&quick(false), &format!("http://{dead}/")).await;
        assert!(!p.ok && p.status.is_none() && p.reason.as_deref().is_some_and(|r| r.contains("onnect")), "{:?}", p.reason);
        let row = probe_timing("https://relay.nodentity.xyz", &p);
        assert_eq!((row.kind.as_str(), row.src.as_str(), row.n, row.err), ("probe", "monitor", 1, 1));
    }

    #[test]
    fn probes_keep_their_history_and_a_last_seen() {
        let stored = Store { targets: vec![], probes: vec![TargetState { name: "relay".into(), url: "https://relay.nodentity.xyz".into(), failures: 1, ..Default::default() }] };
        let probes = vec![Target { name: "relay".into(), url: "https://relay.nodentity.xyz".into(), token: None, off: false, fleet: false }];
        let mut out = reconcile(stored, &[], &probes);
        assert_eq!(out.probes[0].failures, 1);
        let t = &mut out.probes[0];
        apply(t, Probe { ok: true, status: Some(404), latency_ms: 80, body: None, reason: None }, at(0), 3);
        let alerts: Vec<String> = (1..=3).flat_map(|i| apply_as(t, "relay probe", Probe { ok: false, status: None, latency_ms: 5000, body: None, reason: Some("no answer in 5s".into()) }, at(i * 15), 3)).collect();
        assert_eq!(alerts, vec!["relay probe DOWN: no answer in 5s"], "a probe and a box called relay do not both say relay DOWN");
        let v = probe_view(t);
        assert_eq!((v["status"].as_str(), v["http_status"].as_u64(), v["reason"].as_str()), (Some("down"), None, Some("no answer in 5s")));
        assert_eq!(v["last_ok"], json!(at(0)));
        let back: Store = serde_json::from_str(r#"{"targets":[]}"#).unwrap();
        assert!(back.probes.is_empty(), "a store from before probes still reads");
    }

    #[tokio::test]
    async fn a_fleet_node_gets_its_overview_from_its_own_api_next_to_the_agent() {
        assert_eq!(fleet_api_url("http://10.66.0.3:4300").as_deref(), Some("http://10.66.0.3:4000"));
        assert_eq!(fleet_api_url("https://frontend"), None);
        let agent = serve(Router::new().route("/health", get(|| async { Json(json!({ "ok": true, "up_secs": 9, "build": "a1", "samples": 3 })) }))).await;
        let api = serve(Router::new().route(
            "/api/health",
            get(|| async { Json(json!({ "ok": true, "build": "229a6f8", "env": "eve-thinkpad-t490", "version": "v462", "up_secs": 60, "postgres": true, "redis": true, "debug_db": true, "video": true, "live": 1, "video_build": "v1", "video_up_secs": 70, "errors_dropped": 0, "s3_bucket": "media" })) }),
        ))
        .await;
        let (mut p, path) = probe(&quick(false), &agent, POLL_PATH).await;
        assert_eq!(path, AGENT_PATH);
        with_api(&mut p, health_at(&quick(false), &api, POLL_PATH).await);
        let b = p.body.unwrap();
        assert_eq!((b["build"].as_str(), b["env"].as_str(), b["version"].as_str(), b["live"].as_u64()), (Some("229a6f8"), Some("eve-thinkpad-t490"), Some("v462"), Some(1)));
        assert_eq!((b["agent_build"].as_str(), b["postgres"].as_bool(), b["video_up_secs"].as_u64()), (Some("a1"), Some(true), Some(70)));
        assert!(b.get("s3_bucket").is_none() && b.get("api_reason").is_none(), "{b}");

        let (mut p, _) = probe(&quick(false), &agent, AGENT_PATH).await;
        let gone = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap()
        };
        with_api(&mut p, health_at(&quick(false), &format!("http://{gone}"), POLL_PATH).await);
        assert!(p.ok, "the agent decides up and down, not the api");
        let b = p.body.unwrap();
        assert!(b.get("build").is_none() && b["api_reason"].as_str().is_some_and(|r| !r.is_empty()), "{b}");
    }

    #[tokio::test]
    async fn a_fleet_node_shows_its_reports_from_the_hub_and_never_a_404() {
        let app = gated(Gate::new("billy", "hunter2"));
        let node = Target { name: "eve-thinkpad-t490".into(), url: "http://10.66.0.3:4300".into(), token: Some("node-token".into()), off: false, fleet: true };
        let hub = app.cfg.targets[0].clone();
        *app.targets.write().unwrap() = Arc::new(vec![hub.clone(), node.clone()]);
        {
            let mut store = app.store.lock().await;
            let stored = std::mem::take(&mut *store);
            let mut stale = TargetState { name: node.name.clone(), errors_status: Some("404: that box has no ADMIN_NAMES and no OPS_TOKEN, so the route is off".into()), ..Default::default() };
            merge_errors(&mut stale, vec![json!({ "id": 7, "message": "old" })]);
            *store = reconcile(Store { targets: vec![stored.targets[0].clone(), stale], probes: vec![] }, &[hub.clone(), node.clone()], &[]);
            let h = &mut store.targets[0];
            h.errors_status = None;
            h.errors_at = Some(at(50));
            merge_errors(h, vec![json!({ "id": 2, "machine": "eve-thinkpad-t490", "message": "on the node" }), json!({ "id": 3, "machine": "hub", "message": "on the hub" })]);
        }
        let Json(v) = state(State(app.clone())).await;
        let (h, n) = (&v["targets"][0], &v["targets"][1]);
        assert_eq!(n["fleet"], true);
        assert!(h.get("fleet").is_none());
        assert_eq!(n["errors_status"], Value::Null);
        assert_eq!(n["errors_at"], json!(at(50)));
        let msgs: Vec<&str> = n["errors"].as_array().unwrap().iter().filter_map(|r| r["message"].as_str()).collect();
        assert_eq!(msgs, vec!["on the node"]);
        assert_eq!(h["errors"].as_array().unwrap().len(), 3, "the hub keeps every row");

        app.store.lock().await.targets[0].errors_status = Some("401: token refused".into());
        let Json(v) = state(State(app)).await;
        let why = v["targets"][1]["errors_status"].as_str().unwrap();
        assert!(why.contains("hub") && why.contains("401") && !why.contains("ADMIN_NAMES"), "{why}");
    }

    #[test]
    fn durations_read_well() {
        assert_eq!(human(42), "42s");
        assert_eq!(human(125), "2m 05s");
        assert_eq!(human(3600 * 4 + 60 * 12), "4h 12m");
        assert_eq!(human(86400 * 3 + 3600 * 4), "3d 4h");
    }
}
