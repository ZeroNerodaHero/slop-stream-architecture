use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::fleet_sign::{self, Nonces, Signed};

const DOCKER_TIMEOUT: Duration = Duration::from_secs(10);
const STOP_GRACE_SECS: u64 = 10;
const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(STOP_GRACE_SECS * 2 + 10);
const MAX_BODY: usize = 4 * 1024;
pub(crate) const SHELL: &[&str] = &["/bin/sh"];
const HELLO_EVERY: Duration = Duration::from_secs(10);
const FLEET_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_WANTED: usize = 16;
const MAX_REPLICAS: u64 = 8;

struct Config {
    port: u16,
    docker: String,
    secret: Vec<u8>,
    hub_ip: Option<IpAddr>,
    project: String,
    name: Option<String>,
    fleet_url: String,
    wanted: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Heard {
    Knows(BTreeSet<String>),
    Old,
    Down,
}

pub(crate) fn wanted_body(text: &str) -> Option<(BTreeSet<String>, Vec<u8>)> {
    let v: Value = serde_json::from_str(text).ok()?;
    let name_ok = |n: &str| (1..=32).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let list = v.get("services")?.as_array()?;
    if list.len() > MAX_WANTED {
        return None;
    }
    let services: BTreeSet<String> = list.iter().map(|s| s.as_str().filter(|n| name_ok(n)).map(str::to_owned)).collect::<Option<_>>()?;
    let mut body = json!({ "services": services });
    if let Some(r) = v.get("replicas") {
        let r = r.as_object()?;
        if r.len() > MAX_WANTED {
            return None;
        }
        let replicas: BTreeMap<String, u64> = r.iter().map(|(k, n)| n.as_u64().filter(|n| (1..=MAX_REPLICAS).contains(n) && name_ok(k)).map(|n| (k.clone(), n))).collect::<Option<_>>()?;
        body["replicas"] = json!(replicas);
    }
    Some((services, serde_json::to_vec(&body).ok()?))
}

pub(crate) fn due(wanted: &BTreeSet<String>, heard: &Heard, since: Option<Duration>) -> bool {
    let stale = since.is_none_or(|d| d >= crate::fleet::REREGISTER_EVERY);
    match heard {
        Heard::Down => false,
        Heard::Old => stale,
        Heard::Knows(k) => k != wanted || stale,
    }
}

async fn to_fleet(http: &reqwest::Client, cfg: &Config, name: &str, path: &str, body: &[u8]) -> Result<(u16, String), String> {
    let ts = chrono::Utc::now().timestamp().to_string();
    let nonce = crate::fleet_gate::random_hex(16);
    let sig = fleet_sign::sign(&cfg.secret, "POST", path, &ts, &nonce, body);
    let res = http
        .post(format!("{}{path}", cfg.fleet_url))
        .header("content-type", "application/json")
        .header(fleet_sign::H_NODE, name)
        .header(fleet_sign::H_TS, ts)
        .header(fleet_sign::H_NONCE, nonce)
        .header(fleet_sign::H_SIG, sig)
        .body(body.to_vec())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let code = res.status().as_u16();
    Ok((code, res.text().await.unwrap_or_default()))
}

async fn hear(http: &reqwest::Client, cfg: &Config, name: &str) -> Heard {
    match to_fleet(http, cfg, name, "/node/hello", b"{}").await {
        Ok((200, body)) => {
            let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let known = v.get("services").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect());
            known.map(Heard::Knows).unwrap_or(Heard::Old)
        }
        Ok((404, _)) => Heard::Old,
        _ => Heard::Down,
    }
}

async fn reregister_loop(cfg: Arc<Config>) {
    let Some(name) = cfg.name.clone() else {
        return log::warn!("node-ctl: no MACHINE_NAME, so it can't send this node's registration to fleet again");
    };
    let Ok(http) = reqwest::Client::builder().timeout(FLEET_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build() else { return };
    log::info!("node-ctl: keeps {} registered with fleet at {}", cfg.wanted.display(), cfg.fleet_url);
    let mut last: Option<Instant> = None;
    let mut failing = false;
    let mut unreadable = false;
    let mut tick = tokio::time::interval(HELLO_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let Ok(text) = std::fs::read_to_string(&cfg.wanted) else { continue };
        let Some((services, body)) = wanted_body(&text) else {
            if !std::mem::replace(&mut unreadable, true) {
                log::warn!("node-ctl: {} isn't a registration it can send", cfg.wanted.display());
            }
            continue;
        };
        unreadable = false;
        let heard = hear(&http, &cfg, &name).await;
        if !due(&services, &heard, last.map(|t| t.elapsed())) {
            continue;
        }
        match to_fleet(&http, &cfg, &name, "/node/register", &body).await {
            Ok((200, _)) => {
                last = Some(Instant::now());
                if matches!(&heard, Heard::Knows(k) if *k != services) || std::mem::replace(&mut failing, false) {
                    log::info!("node-ctl: fleet has this node's registration again: {services:?}");
                }
            }
            Ok((code, why)) => {
                if !std::mem::replace(&mut failing, true) {
                    log::warn!("node-ctl: fleet refused the registration: {code} {}", why.chars().take(200).collect::<String>());
                }
            }
            Err(e) => {
                if !std::mem::replace(&mut failing, true) {
                    log::warn!("node-ctl: can't send the registration to fleet: {e}");
                }
            }
        }
    }
}

#[derive(Clone)]
struct App {
    cfg: Arc<Config>,
    nonces: Arc<Nonces>,
}

fn refuse(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

pub(crate) fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

fn check(app: &App, method: &Method, uri: &Uri, headers: &HeaderMap, peer: SocketAddr, body: &[u8]) -> Result<(), Response> {
    if let Some(hub) = app.cfg.hub_ip {
        if peer.ip() != hub {
            return Err(refuse(StatusCode::FORBIDDEN, "only the hub may call node-ctl"));
        }
    }
    let Some((_, ts, nonce, sig)) = fleet_sign::from_headers(headers) else {
        return Err(refuse(StatusCode::UNAUTHORIZED, "unsigned"));
    };
    let path = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    fleet_sign::verify(&app.cfg.secret, "hub", method.as_str(), path, Signed { ts: &ts, nonce: &nonce, sig: &sig }, body, chrono::Utc::now().timestamp(), &app.nonces)
        .map_err(|r| refuse(StatusCode::UNAUTHORIZED, r.text()))
}

async fn docker(app: &App, method: &str, path: &str, body: Option<&[u8]>) -> Result<(u16, Value), Response> {
    docker_within(app, method, path, body, DOCKER_TIMEOUT).await
}

async fn docker_within(app: &App, method: &str, path: &str, body: Option<&[u8]>, timeout: Duration) -> Result<(u16, Value), Response> {
    match crate::unix_http::request(&app.cfg.docker, method, path, body, timeout).await {
        Ok((code, b)) => Ok((code, serde_json::from_slice(&b).unwrap_or(Value::Null))),
        Err(e) => {
            log::warn!("docker {method} {path}: {e}");
            Err(refuse(StatusCode::BAD_GATEWAY, "docker proxy did not answer"))
        }
    }
}

pub(crate) fn in_project(c: &Value, project: &str) -> bool {
    c.pointer("/Labels/com.docker.compose.project").or_else(|| c.pointer("/Config/Labels/com.docker.compose.project")).and_then(Value::as_str) == Some(project)
}

pub(crate) const EXEC_SERVICES: [&str; 4] = ["api", "chat", "events", "home"];

fn service(c: &Value) -> &str {
    c.pointer("/Labels/com.docker.compose.service").or_else(|| c.pointer("/Config/Labels/com.docker.compose.service")).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn mounts_engine_socket(c: &Value) -> bool {
    let sock = |p: &str| {
        let p = p.trim_end_matches('/');
        p.ends_with("docker.sock") || p.ends_with("podman.sock") || p.ends_with("containerd.sock")
    };
    let host_dir = |p: &str| matches!(p.trim_end_matches('/'), "" | "/var/run" | "/run" | "/var/run/docker" | "/var/lib/docker" | "/proc");
    for m in c.get("Mounts").and_then(Value::as_array).into_iter().flatten() {
        let src = m.get("Source").and_then(Value::as_str).unwrap_or("");
        let dst = m.get("Destination").and_then(Value::as_str).unwrap_or("");
        let bind = m.get("Type").and_then(Value::as_str).is_none_or(|t| t == "bind");
        if sock(src) || sock(dst) || (bind && host_dir(src)) {
            return true;
        }
    }
    for b in c.pointer("/HostConfig/Binds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let mut parts = b.split(':');
        let (src, dst) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if sock(src) || sock(dst) || host_dir(src) {
            return true;
        }
    }
    false
}

pub(crate) fn exec_service(c: &Value) -> bool {
    let svc = service(c);
    if EXEC_SERVICES.contains(&svc) {
        return true;
    }
    let role = c.pointer("/Labels/slop.role").or_else(|| c.pointer("/Config/Labels/slop.role")).and_then(Value::as_str);
    match svc.rsplit_once('-') {
        Some((base, i)) => EXEC_SERVICES.contains(&base) && role == Some(base) && matches!(i, "2" | "3" | "4" | "5" | "6" | "7" | "8"),
        None => false,
    }
}

pub(crate) fn shell_ok(c: &Value) -> bool {
    exec_service(c) && !mounts_engine_socket(c) && c.pointer("/HostConfig/Privileged").and_then(Value::as_bool) != Some(true)
}

pub(crate) fn summary(c: &Value) -> Value {
    let label = |k: &str| c.get("Labels").and_then(|l| l.get(k)).and_then(Value::as_str).unwrap_or("");
    let name = c.get("Names").and_then(Value::as_array).and_then(|n| n.first()).and_then(Value::as_str).unwrap_or("").trim_start_matches('/');
    json!({
        "id": c.get("Id").and_then(Value::as_str).unwrap_or(""),
        "name": name,
        "service": label("com.docker.compose.service"),
        "image": c.get("Image").and_then(Value::as_str).unwrap_or(""),
        "state": c.get("State").and_then(Value::as_str).unwrap_or(""),
        "status": c.get("Status").and_then(Value::as_str).unwrap_or(""),
        "shell": shell_ok(c),
    })
}

async fn allowed(app: &App, id: &str) -> Result<Value, Response> {
    if !valid_id(id) {
        return Err(refuse(StatusCode::BAD_REQUEST, "bad container id"));
    }
    match docker(app, "GET", &format!("/containers/{id}/json"), None).await? {
        (200, c) if in_project(&c, &app.cfg.project) && !mounts_engine_socket(&c) => Ok(c),
        (200, c) if in_project(&c, &app.cfg.project) => Err(refuse(StatusCode::FORBIDDEN, "that container holds the docker socket: hands off")),
        (200, _) | (404, _) => Err(refuse(StatusCode::FORBIDDEN, "not a container of this stack")),
        (code, _) => Err(refuse(StatusCode::BAD_GATEWAY, &format!("docker answered {code}"))),
    }
}

async fn list(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, uri: Uri, headers: HeaderMap) -> Response {
    if let Err(r) = check(&app, &method, &uri, &headers, peer, b"") {
        return r;
    }
    let (code, all) = match docker(&app, "GET", "/containers/json?all=1", None).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if code != 200 {
        return refuse(StatusCode::BAD_GATEWAY, &format!("docker answered {code}"));
    }
    let out: Vec<Value> = all.as_array().into_iter().flatten().filter(|c| in_project(c, &app.cfg.project)).map(summary).collect();
    Json(json!({ "containers": out })).into_response()
}

async fn action(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, Path((id, what)): Path<(String, String)>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(r) = check(&app, &method, &uri, &headers, peer, &body) {
        return r;
    }
    if !matches!(what.as_str(), "start" | "stop" | "restart") {
        return refuse(StatusCode::NOT_FOUND, "start, stop or restart");
    }
    if let Err(r) = allowed(&app, &id).await {
        return r;
    }
    let path = if what == "start" { format!("/containers/{id}/start") } else { format!("/containers/{id}/{what}?t={STOP_GRACE_SECS}") };
    match docker_within(&app, "POST", &path, Some(b""), LIFECYCLE_TIMEOUT).await {
        Ok((204 | 304, _)) => Json(json!({ "ok": true })).into_response(),
        Ok((code, v)) => refuse(StatusCode::BAD_GATEWAY, &format!("docker answered {code}: {}", v.get("message").and_then(Value::as_str).unwrap_or(""))),
        Err(r) => r,
    }
}

#[derive(Deserialize)]
pub(crate) struct Resize {
    pub(crate) cols: u16,
    pub(crate) rows: u16,
}

#[derive(Deserialize)]
pub(crate) struct Control {
    pub(crate) resize: Option<Resize>,
}

async fn exec(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if let Err(r) = check(&app, &method, &uri, &headers, peer, b"") {
        return r;
    }
    match allowed(&app, &id).await {
        Ok(c) if shell_ok(&c) => {}
        Ok(_) => return refuse(StatusCode::FORBIDDEN, "a shell only opens in api, chat, events or home"),
        Err(r) => return r,
    }
    let create = json!({ "AttachStdin": true, "AttachStdout": true, "AttachStderr": true, "Tty": true, "Cmd": SHELL, "Env": ["TERM=xterm-256color"] });
    let body = serde_json::to_vec(&create).unwrap_or_default();
    let exec_id = match docker(&app, "POST", &format!("/containers/{id}/exec"), Some(&body)).await {
        Ok((201, v)) => match v.get("Id").and_then(Value::as_str) {
            Some(e) if valid_id(e) => e.to_owned(),
            _ => return refuse(StatusCode::BAD_GATEWAY, "docker gave no exec id"),
        },
        Ok((code, _)) => return refuse(StatusCode::BAD_GATEWAY, &format!("exec create: docker answered {code}")),
        Err(r) => return r,
    };
    log::info!("shell into {id} (exec {exec_id})");
    upgrade.on_upgrade(move |ws| pump(app, ws, exec_id))
}

async fn pump(app: App, ws: WebSocket, exec_id: String) {
    let start = br#"{"Detach":false,"Tty":true}"#;
    let (stream, early) = match crate::unix_http::hijack(&app.cfg.docker, &format!("/exec/{exec_id}/start"), start, DOCKER_TIMEOUT).await {
        Ok(v) => v,
        Err(e) => {
            log::warn!("exec start {exec_id}: {e}");
            let (mut tx, _) = ws.split();
            let _ = tx.send(Message::Close(None)).await;
            return;
        }
    };
    let (mut rd, mut wr) = tokio::io::split(stream);
    let (mut tx, mut rx) = ws.split();
    if !early.is_empty() && tx.send(Message::Binary(early.into())).await.is_err() {
        return;
    }
    let out = async {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match rd.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(Message::Binary(Bytes::copy_from_slice(&buf[..n]))).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = tx.send(Message::Close(None)).await;
    };
    let inp = async {
        while let Some(Ok(m)) = rx.next().await {
            match m {
                Message::Binary(b) => {
                    if wr.write_all(&b).await.is_err() {
                        break;
                    }
                }
                Message::Text(t) => {
                    if let Ok(Control { resize: Some(r) }) = serde_json::from_str::<Control>(t.as_str()) {
                        let path = format!("/exec/{exec_id}/resize?h={}&w={}", r.rows.clamp(1, 500), r.cols.clamp(1, 500));
                        let _ = crate::unix_http::request(&app.cfg.docker, "POST", &path, Some(b""), DOCKER_TIMEOUT).await;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = wr.shutdown().await;
    };
    tokio::select! {
        _ = out => {}
        _ = inp => {}
    }
    log::info!("shell {exec_id} closed");
}

async fn health() -> Response {
    Json(json!({ "ok": true })).into_response()
}

async fn nothing() -> Response {
    refuse(StatusCode::NOT_FOUND, "node-ctl only lists, starts, stops, restarts and opens a shell")
}

fn router(app: App) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/containers", get(list))
        .route("/containers/{id}/{what}", post(action))
        .route("/exec/{id}", get(exec))
        .fallback(nothing)
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY))
        .with_state(app)
}

fn config() -> anyhow::Result<Config> {
    let get = |k: &str| env::var(k).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    let secret_file = get("NODE_SECRET_FILE").unwrap_or_else(|| "/run/node_secret".into());
    let secret = std::fs::read_to_string(&secret_file).map_err(|e| anyhow::anyhow!("{secret_file}: {e}"))?.trim().as_bytes().to_vec();
    anyhow::ensure!(secret.len() >= 32, "{secret_file} is too short to be a node secret");
    let hub = get("HUB_IP").unwrap_or_else(|| "10.66.0.1".into());
    let hub_ip = match get("CTL_CHECK_SOURCE").as_deref() {
        Some("0") => None,
        _ => Some(hub.parse()?),
    };
    Ok(Config {
        port: get("PORT").and_then(|p| p.parse().ok()).unwrap_or(4301),
        docker: get("DOCKER_HOST").unwrap_or_else(|| "tcp://ctl-docker:2375".into()),
        secret,
        hub_ip,
        project: get("COMPOSE_PROJECT").unwrap_or_else(|| "stream".into()),
        name: get("MACHINE_NAME").filter(|n| crate::fleet::node_name_ok(n)),
        fleet_url: get("FLEET_URL").unwrap_or_else(|| format!("http://{hub}:4400")).trim_end_matches('/').to_owned(),
        wanted: PathBuf::from(get("WANTED_FILE").unwrap_or_else(|| "/run/wanted/registration.json".into())),
    })
}

pub async fn run() -> anyhow::Result<()> {
    let cfg = Arc::new(config()?);
    match cfg.hub_ip {
        Some(ip) => log::info!("node-ctl: signed requests from {ip} only, containers of project {}", cfg.project),
        None => log::warn!("node-ctl: CTL_CHECK_SOURCE=0, signed requests are accepted from any address"),
    }
    tokio::spawn(reregister_loop(cfg.clone()));
    let app = App { cfg: cfg.clone(), nonces: Arc::new(Nonces::default()) };
    let addr = SocketAddr::from(([0, 0, 0, 0], cfg.port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    log::info!("node-ctl on {addr}, docker at {}", cfg.docker);
    axum::serve(listener, router(app).into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(crate::wait_for_signal()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shell_only_opens_in_app_services_without_the_docker_socket() {
        let app = |svc: &str| json!({ "Labels": { "com.docker.compose.project": "stream", "com.docker.compose.service": svc }, "Mounts": [] });
        for svc in EXEC_SERVICES {
            assert!(shell_ok(&app(svc)), "{svc}");
        }
        for svc in ["ctl-docker", "agent-docker", "node-ctl", "agent", "database-replica", "redis-replica", "frontend", ""] {
            assert!(!shell_ok(&app(svc)), "{svc}");
        }
        let proxy = json!({ "Config": { "Labels": { "com.docker.compose.service": "api" } }, "Mounts": [{ "Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/var/run/docker.sock" }] });
        assert!(mounts_engine_socket(&proxy) && !shell_ok(&proxy), "a socket mount wins over the service name");
        let podman = json!({ "Mounts": [{ "Type": "bind", "Source": "/run/user/1000/podman/podman.sock", "Destination": "/sock" }] });
        assert!(mounts_engine_socket(&podman));
        let run_dir = json!({ "Mounts": [{ "Type": "bind", "Source": "/var/run", "Destination": "/host-run" }] });
        assert!(mounts_engine_socket(&run_dir));
        let binds = json!({ "HostConfig": { "Binds": ["/:/host:ro"] } });
        assert!(mounts_engine_socket(&binds));
        let tmpfs = json!({ "Mounts": [{ "Type": "tmpfs", "Source": "", "Destination": "/run" }, { "Type": "volume", "Source": "/var/lib/docker/volumes/x/_data", "Destination": "/data" }] });
        assert!(!mounts_engine_socket(&tmpfs));
        let mut privileged = app("api");
        privileged["HostConfig"] = json!({ "Privileged": true });
        assert!(!shell_ok(&privileged));
    }

    #[test]
    fn an_app_instance_has_a_shell_when_its_role_label_says_so() {
        let inst = |svc: &str, role: Option<&str>| {
            let mut labels = json!({ "com.docker.compose.project": "stream", "com.docker.compose.service": svc });
            if let Some(r) = role {
                labels["slop.role"] = json!(r);
            }
            json!({ "Labels": labels, "Mounts": [] })
        };
        for (svc, role) in [("api-2", "api"), ("chat-8", "chat"), ("events-3", "events"), ("home-2", "home")] {
            assert!(shell_ok(&inst(svc, Some(role))), "{svc}");
        }
        assert!(shell_ok(&json!({ "Config": { "Labels": { "com.docker.compose.service": "api-2", "slop.role": "api" } } })), "labels from an inspect");
        for (svc, role) in [("api-2", None), ("api-2", Some("chat")), ("api-9", Some("api")), ("api-1", Some("api")), ("api-+2", Some("api")), ("api-02", Some("api")), ("agent-2", Some("agent")), ("relay-2", Some("relay")), ("node-ctl", Some("api")), ("ctl-docker-2", Some("ctl-docker"))] {
            assert!(!shell_ok(&inst(svc, role)), "{svc} {role:?}");
        }
        let mut holder = inst("api-2", Some("api"));
        holder["Mounts"] = json!([{ "Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/var/run/docker.sock" }]);
        assert!(!shell_ok(&holder), "the socket-holder refusal (F17) still wins");
    }

    #[test]
    fn the_wanted_registration_is_sent_as_written_and_nothing_else() {
        let (s, body) = wanted_body(r#"{"services":["api","relay","agent"],"replicas":{"api":3},"extra":"x"}"#).unwrap();
        assert_eq!(s, ["agent", "api", "relay"].map(String::from).into());
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({ "services": ["agent", "api", "relay"], "replicas": { "api": 3 } }));
        let (_, plain) = wanted_body(r#"{"services":[]}"#).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&plain).unwrap(), json!({ "services": [] }), "an old file has no replicas, and none are made up");
        assert!(wanted_body(r#"{"services":["API"]}"#).is_none());
        assert!(wanted_body(r#"{"services":["api"],"replicas":{"api":9}}"#).is_none());
        assert!(wanted_body(r#"{"services":"api"}"#).is_none());
        assert!(wanted_body("not json").is_none());
    }

    #[test]
    fn it_registers_again_when_fleet_forgot_or_a_minute_passed() {
        let want: BTreeSet<String> = ["api", "relay"].map(String::from).into();
        let minute = crate::fleet::REREGISTER_EVERY;
        let soon = Some(Duration::from_secs(10));
        assert!(due(&want, &Heard::Knows(BTreeSet::new()), soon), "fleet restarted and lost it: right away");
        assert!(due(&want, &Heard::Knows(["api".to_owned()].into()), soon));
        assert!(!due(&want, &Heard::Knows(want.clone()), soon));
        assert!(due(&want, &Heard::Knows(want.clone()), Some(minute)));
        assert!(due(&want, &Heard::Knows(want.clone()), None), "the first time after node-ctl starts");
        assert!(!due(&want, &Heard::Old, soon), "an older fleet without /node/hello gets it every minute");
        assert!(due(&want, &Heard::Old, Some(minute)));
        assert!(!due(&want, &Heard::Down, None), "nothing is sent while fleet can't be reached");
    }

    #[test]
    fn only_plain_ids() {
        assert!(valid_id("stream-api-1"));
        assert!(valid_id("0123abcdef"));
        assert!(!valid_id(""));
        assert!(!valid_id("../create"));
        assert!(!valid_id("a/b"));
        assert!(!valid_id("a%2Fb"));
        assert!(!valid_id(&"a".repeat(129)));
    }

    #[test]
    fn only_this_stacks_containers() {
        let mine = json!({ "Id": "abc", "Names": ["/api"], "Labels": { "com.docker.compose.project": "stream", "com.docker.compose.service": "api" }, "State": "running", "Status": "Up 2 hours", "Image": "stream-api" });
        let other = json!({ "Id": "def", "Names": ["/x"], "Labels": { "com.docker.compose.project": "other" } });
        let inspect = json!({ "Config": { "Labels": { "com.docker.compose.project": "stream" } } });
        assert!(in_project(&mine, "stream"));
        assert!(!in_project(&other, "stream"));
        assert!(!in_project(&json!({}), "stream"));
        assert!(in_project(&inspect, "stream"));
        assert_eq!(summary(&mine), json!({ "id": "abc", "name": "api", "service": "api", "image": "stream-api", "state": "running", "status": "Up 2 hours", "shell": true }));
    }

    #[test]
    fn resize_messages() {
        let c: Control = serde_json::from_str(r#"{"resize":{"cols":120,"rows":40}}"#).unwrap();
        let r = c.resize.unwrap();
        assert_eq!((r.cols, r.rows), (120, 40));
        assert!(serde_json::from_str::<Control>(r#"{"resize":{"cols":-1,"rows":40}}"#).is_err());
    }
}
