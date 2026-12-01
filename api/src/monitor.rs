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

use crate::agent::{round, ApiHealth, ApiRun, Container, Sample};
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
pub(crate) const MAX_FLEET_TARGETS: usize = 20;
const METRICS_FILE: &str = "metrics.json";
const METRICS_SAVE_EVERY: Duration = Duration::from_secs(300);
const TIERS: [(&str, i64, usize); 3] = [("1h", 15, 240), ("24h", 120, 720), ("7d", 900, 672)];
const HOST_SERIES: [&str; 12] = ["cpu_pct", "steal_pct", "iowait_pct", "load1", "mem_used", "swap_used", "disk_used", "rx_bps", "tx_bps", "psi_cpu", "psi_memory", "psi_io"];
const CONTAINER_SERIES: [&str; 7] = ["cpu_pct", "mem_bytes", "rx_bps", "tx_bps", "read_bps", "write_bps", "pids"];

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
struct Target {
    name: String,
    url: String,
    token: Option<String>,
    #[serde(default)]
    off: bool,
}

const FLEET_EVERY: Duration = Duration::from_secs(30);
const FLEET_FILE: &str = "fleet-targets.json";

struct Config {
    targets: Vec<Target>,
    targets_url: Option<String>,
    probes: Vec<Target>,
    webhook: Option<String>,
    check_every: Duration,
    errors_every: Duration,
    metrics_every: Duration,
    down_after: u32,
    data_dir: PathBuf,
    port: u16,
    build: String,
}

#[derive(Clone)]
struct App {
    cfg: Arc<Config>,
    targets: Arc<std::sync::RwLock<Arc<Vec<Target>>>>,
    store: Arc<Mutex<Store>>,
    metrics: Arc<Mutex<HashMap<String, History>>>,
    faults: Arc<Mutex<crate::fault_log::Log>>,
    started: Instant,
    boxes: reqwest::Client,
    reach: reqwest::Client,
    hooks: reqwest::Client,
    gate: Arc<Gate>,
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
        Ok(res) => Probe { ok: true, status: Some(res.status().as_u16()), latency_ms, body: None, reason: None },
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
        if t.token.is_none() {
            s.errors_status = Some("no OPS_TOKEN for this box".into());
        }
    }
    Store { targets: out, probes: line_up("PROBES", stored.probes, probes) }
}

impl App {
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

fn fleet_targets(body: &[u8]) -> Result<Vec<Target>, String> {
    #[derive(Deserialize)]
    struct Row {
        name: String,
        url: String,
        token: Option<String>,
        #[serde(default)]
        state: String,
    }
    let rows: Vec<Row> = serde_json::from_slice(body).map_err(|e| format!("bad json: {e}"))?;
    Ok(rows
        .into_iter()
        .filter(|r| !r.name.is_empty() && (r.url.starts_with("http://") || r.url.starts_with("https://")))
        .take(MAX_FLEET_TARGETS)
        .map(|r| Target { name: r.name, url: r.url.trim_end_matches('/').to_owned(), token: r.token.filter(|t| !t.is_empty()), off: r.state == "offline-expected" })
        .collect())
}

fn with_fleet(fixed: &[Target], fleet: &[Target]) -> Vec<Target> {
    let mut out = fixed.to_vec();
    for t in fleet {
        if !out.iter().any(|o| o.name == t.name) {
            out.push(t.clone());
        }
    }
    out
}

async fn fetch_fleet(client: &reqwest::Client, url: &str, token: Option<&str>) -> Result<Vec<Target>, String> {
    let mut req = client.get(url);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let r = req.send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("{} answered {}", url, r.status().as_u16()));
    }
    fleet_targets(&r.bytes().await.map_err(|e| e.to_string())?)
}

async fn first_fleet(cfg: &Config, client: &reqwest::Client) -> Vec<Target> {
    let Some(url) = &cfg.targets_url else { return vec![] };
    match fetch_fleet(client, url, fleet_token().as_deref()).await {
        Ok(t) => {
            let _ = tokio::fs::write(cfg.data_dir.join(FLEET_FILE), serde_json::to_vec(&t).unwrap_or_default()).await;
            t
        }
        Err(e) => {
            log::warn!("STATS_TARGETS_URL: {e}. using the last list it gave");
            tokio::fs::read(cfg.data_dir.join(FLEET_FILE)).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
        }
    }
}

fn fleet_token() -> Option<String> {
    env::var("STATS_TARGETS_TOKEN").ok().filter(|t| !t.trim().is_empty()).or_else(|| env::var("OPS_TOKEN").ok()).map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
}

async fn fleet_loop(app: App) {
    let Some(url) = app.cfg.targets_url.clone() else { return };
    let token = fleet_token();
    let mut failing = false;
    let mut tick = tokio::time::interval(FLEET_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        let fleet = match fetch_fleet(&app.boxes, &url, token.as_deref()).await {
            Ok(t) => {
                if failing {
                    log::info!("STATS_TARGETS_URL answers again");
                }
                failing = false;
                t
            }
            Err(e) => {
                if !failing {
                    log::warn!("STATS_TARGETS_URL: {e}. keeping the last list");
                }
                failing = true;
                continue;
            }
        };
        let want = with_fleet(&app.cfg.targets, &fleet);
        if *app.targets() == want {
            continue;
        }
        let _ = tokio::fs::write(app.cfg.data_dir.join(FLEET_FILE), serde_json::to_vec(&fleet).unwrap_or_default()).await;
        let mut store = app.store.lock().await;
        let stored = std::mem::take(&mut *store);
        *store = reconcile(stored, &want, &app.cfg.probes);
        mark_off(&mut store.targets, &want, Utc::now());
        *app.targets.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(want);
        if let Err(e) = save(&store, &app.cfg.data_dir).await {
            log::error!("could not write {}: {e}", app.cfg.data_dir.join(STORE_FILE).display());
        }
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
            let (client, url, first) = (app.boxes.clone(), t.url.clone(), paths.get(&t.name).cloned().flatten().unwrap_or_else(|| POLL_PATH.into()));
            set.spawn(async move {
                let (p, path) = probe(&client, &url, &first).await;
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
                if let Some(why) = why {
                    log.merge(&name, &row.key(), &[timings::Fault { at: now_ms, code: "down".into(), msg: why, ms: ms as f64 }], now_ms);
                }
                m.entry(name).or_default().timings.add(now.timestamp(), &[row]);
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
        for t in app.targets().iter().filter(|t| t.token.is_some() && !t.off) {
            let (client, t) = (app.boxes.clone(), t.clone());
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
        let since: Vec<Option<DateTime<Utc>>> = {
            let m = app.metrics.lock().await;
            targets.iter().map(|t| m.get(&t.name).and_then(|h| h.latest.as_ref()).map(|s| s.at)).collect()
        };
        let mut set = JoinSet::new();
        for (i, t) in targets.iter().enumerate().filter(|(_, t)| !t.off) {
            let (client, t, since) = (app.boxes.clone(), t.clone(), since[i]);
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
                let h = m.entry(name.clone()).or_default();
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
            let (client, t, name) = (app.boxes.clone(), t.clone(), name.clone());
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

async fn state(State(app): State<App>) -> Json<Value> {
    let store = app.store.lock().await;
    let metrics = app.metrics.lock().await;
    let targets: Vec<Value> = store
        .targets
        .iter()
        .map(|t| {
            let mut v = view(t);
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
        let i = s.containers.iter().position(|c| c.name == who).or_else(|| s.containers.iter().position(|c| c.service.as_deref() == Some(who)));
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

async fn architecture(State(app): State<App>, Query(q): Query<TargetQuery>) -> Response {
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
        Some(t) if !key.starts_with("monitor\u{1f}") => pull_faults(&app.boxes, &t, key).await,
        _ => Ok(json!({ "rows": [] })),
    };
    let now = Utc::now().timestamp_millis();
    let mut log = app.faults.lock().await;
    if let Ok(v) = &live {
        log.merge(name, key, &fault_rows(v), now);
    }
    let mut out = log.answer(name, key, now - width * count as i64 * 1000);
    drop(log);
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
        "events": t.events.iter().rev().take(30).collect::<Vec<_>>(),
        "errors": t.errors.iter().take(ERRORS_PULL).collect::<Vec<_>>(),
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
            Target { name, url, token, off: false }
        })
        .collect();
    let probes = urls("PROBES", &env::var("PROBES").unwrap_or_default()).into_iter().map(|(name, url)| Target { name, url, token: None, off: false }).collect();
    Config {
        targets,
        targets_url: env::var("TARGETS_URL").ok().map(|u| u.trim().to_owned()).filter(|u| u.starts_with("http://") || u.starts_with("https://")),
        probes,
        webhook: env::var("ALERT_WEBHOOK").ok().map(|w| w.trim().to_owned()).filter(|w| !w.is_empty()),
        check_every: env_secs("CHECK_EVERY_SECS", 15),
        errors_every: env_secs("ERRORS_EVERY_SECS", 60),
        metrics_every: env_secs("METRICS_EVERY_SECS", 15),
        down_after: env::var("DOWN_AFTER").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(3),
        data_dir: PathBuf::from(env::var("DATA_DIR").unwrap_or_else(|_| "/data".into())),
        port: env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3002),
        build: env::var("BUILD").ok().filter(|b| !b.trim().is_empty()).unwrap_or_else(|| "dev".into()),
    }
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
        log::info!("probing every {}s, any http answer counts as up: {}", cfg.check_every.as_secs(), cfg.probes.iter().map(|t| format!("{}={}", t.name, t.url)).collect::<Vec<_>>().join(", "));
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
    let targets = with_fleet(&cfg.targets, &first_fleet(&cfg, &boxes).await);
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
        store: Arc::new(Mutex::new(store)),
        metrics: Arc::new(Mutex::new(metrics)),
        faults: Arc::new(Mutex::new(faults)),
        started: Instant::now(),
        boxes,
        reach: reqwest::Client::builder().timeout(PROBE_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build()?,
        hooks: reqwest::Client::builder().timeout(PROBE_TIMEOUT).build()?,
        gate,
    };
    tokio::spawn(check_loop(app.clone()));
    tokio::spawn(errors_loop(app.clone()));
    tokio::spawn(metrics_loop(app.clone()));
    tokio::spawn(fleet_loop(app.clone()));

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
        Target { name: name.into(), url: url.into(), token: None, off: false }
    }

    #[test]
    fn fleet_lists_machines_and_their_state() {
        let body = br#"[
            {"name":"pc1","url":"http://10.66.0.2:4300/","token":"t1","state":"online"},
            {"name":"pc2","url":"http://10.66.0.3:4300","token":null,"state":"offline-expected"},
            {"name":"","url":"http://10.66.0.4:4300","token":"x","state":"online"},
            {"name":"bad","url":"file:///etc/passwd","token":"x","state":"online"}
        ]"#;
        let t = fleet_targets(body).unwrap();
        assert_eq!(t, vec![
            Target { name: "pc1".into(), url: "http://10.66.0.2:4300".into(), token: Some("t1".into()), off: false },
            Target { name: "pc2".into(), url: "http://10.66.0.3:4300".into(), token: None, off: true },
        ]);
        assert!(fleet_targets(b"{}").is_err());
        let many: Vec<Value> = (0..50).map(|i| json!({ "name": format!("n{i}"), "url": "http://10.66.0.9:4300", "token": "t", "state": "online" })).collect();
        assert_eq!(fleet_targets(&serde_json::to_vec(&many).unwrap()).unwrap().len(), MAX_FLEET_TARGETS);
    }

    #[test]
    fn static_targets_win_over_a_fleet_name() {
        let fixed = vec![tgt("test-machine", "https://frontend"), tgt("relay", "http://10.128.0.3:4300")];
        let fleet = vec![tgt("relay", "http://10.66.0.9:4300"), tgt("pc1", "http://10.66.0.2:4300")];
        let all = with_fleet(&fixed, &fleet);
        assert_eq!(all.iter().map(|t| (t.name.as_str(), t.url.as_str())).collect::<Vec<_>>(), vec![
            ("test-machine", "https://frontend"),
            ("relay", "http://10.128.0.3:4300"),
            ("pc1", "http://10.66.0.2:4300"),
        ]);
        assert_eq!(with_fleet(&fixed, &[]), fixed);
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

    fn gated(gate: Gate) -> App {
        let target = Target { name: "prod".into(), url: "http://127.0.0.1:9".into(), token: None, off: false };
        let mut t = TargetState { name: "prod".into(), url: target.url.clone(), ..Default::default() };
        merge_errors(&mut t, vec![json!({ "id": 1, "ip": "203.0.113.9", "name": "billy" })]);
        App {
            cfg: Arc::new(Config {
                targets: vec![target.clone()],
                targets_url: None,
                probes: vec![],
                webhook: None,
                check_every: Duration::from_secs(15),
                errors_every: Duration::from_secs(60),
                metrics_every: Duration::from_secs(15),
                down_after: 3,
                data_dir: std::env::temp_dir(),
                port: 0,
                build: "b1".into(),
            }),
            targets: Arc::new(std::sync::RwLock::new(Arc::new(vec![target]))),
            store: Arc::new(Mutex::new(Store { targets: vec![t], probes: vec![] })),
            metrics: Arc::default(),
            faults: Arc::default(),
            started: Instant::now(),
            boxes: quick(false),
            reach: quick(false),
            hooks: quick(false),
            gate: Arc::new(gate),
        }
    }

    const DATA: [&str; 6] = [
        "/api/monitor",
        "/api/monitor/metrics?target=prod&range=1h",
        "/api/monitor/timings?range=1h",
        "/api/monitor/timings/series?target=prod&range=1h&key=x",
        "/api/monitor/timings/errors?target=prod&key=x",
        "/api/monitor/architecture?target=prod",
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
            Target { name: "dev".into(), url: "https://d".into(), token: None, off: false },
            Target { name: "prod".into(), url: "https://new".into(), token: Some("t".into()), off: false },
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
    async fn a_probe_counts_any_answer_and_no_answer_is_down() {
        let base = serve(
            Router::new()
                .route("/", get(|| async { (StatusCode::NOT_FOUND, "404 page not found") }))
                .route("/moved", get(|| async { (StatusCode::FOUND, [(axum::http::header::LOCATION, "http://127.0.0.1:9/")], "") })),
        )
        .await;
        let p = reach(&quick(false), &format!("{base}/")).await;
        assert_eq!((p.ok, p.status, p.reason), (true, Some(404), None));
        let p = reach(&quick(false), &format!("{base}/moved")).await;
        assert_eq!((p.ok, p.status), (true, Some(302)), "a redirect is an answer, not followed");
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
        let probes = vec![Target { name: "relay".into(), url: "https://relay.nodentity.xyz".into(), token: None, off: false }];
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

    #[test]
    fn durations_read_well() {
        assert_eq!(human(42), "42s");
        assert_eq!(human(125), "2m 05s");
        assert_eq!(human(3600 * 4 + 60 * 12), "4h 12m");
        assert_eq!(human(86400 * 3 + 3600 * 4), "3d 4h");
    }
}
