use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path as UrlPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite;
use uuid::Uuid;

use crate::fleet::{self, App, Node};
use crate::fleet_gate::{Denied, Session};
use crate::fleet_sign;

pub(crate) const CTL_PORT: u16 = 4301;
const SHELL_IDLE: Duration = Duration::from_secs(10 * 60);
const AGENT_TIMEOUT: Duration = Duration::from_secs(3);

fn refuse(status: StatusCode, msg: &str) -> Response {
    let mut r = (status, Json(json!({ "error": msg }))).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn denied(d: Denied) -> Response {
    let code = match d {
        Denied::WrongHost | Denied::WrongOrigin | Denied::NoCsrf => StatusCode::FORBIDDEN,
        Denied::NoSession => StatusCode::UNAUTHORIZED,
    };
    refuse(code, d.text())
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn ok(v: Value) -> Response {
    let mut r = Json(v).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

pub(crate) struct Audit<'a> {
    pub(crate) session: Option<Uuid>,
    pub(crate) kind: &'a str,
    pub(crate) who: &'a str,
    pub(crate) address: &'a str,
    pub(crate) machine: &'a str,
    pub(crate) container: &'a str,
    pub(crate) detail: &'a str,
    pub(crate) data: Option<&'a [u8]>,
}

pub(crate) async fn audit(app: &App, a: Audit<'_>) -> bool {
    let Some(db) = &app.db else { return false };
    let r = sqlx::query(
        "INSERT INTO fleet_audit (session, kind, who, address, machine, container, detail, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(a.session)
    .bind(a.kind)
    .bind(a.who)
    .bind(a.address)
    .bind(a.machine)
    .bind(a.container)
    .bind(a.detail)
    .bind(a.data)
    .execute(db)
    .await;
    if let Err(e) = &r {
        log::error!("fleet_audit: {e}");
    }
    r.is_ok()
}

fn nonce() -> String {
    crate::fleet_gate::random_hex(16)
}

pub(crate) fn signed(secret: &str, method: &str, path: &str, body: &[u8]) -> [(&'static str, String); 4] {
    let ts = now().to_string();
    let n = nonce();
    let sig = fleet_sign::sign(secret.as_bytes(), method, path, &ts, &n, body);
    [(fleet_sign::H_NODE, "hub".to_owned()), (fleet_sign::H_TS, ts), (fleet_sign::H_NONCE, n), (fleet_sign::H_SIG, sig)]
}

fn node(app: &App, name: &str) -> Result<(Node, String), Response> {
    let n = fleet::registry(&app.cfg.dir)?.into_iter().find(|n| n.name == name).ok_or_else(|| refuse(StatusCode::NOT_FOUND, "no such machine"))?;
    let secret = fleet::node_file(&app.cfg.dir, &n.name, "secret").ok_or_else(|| refuse(StatusCode::SERVICE_UNAVAILABLE, "no secret for that machine"))?;
    Ok((n, secret))
}

async fn ctl(app: &App, n: &Node, secret: &str, method: Method, path: &str) -> Result<Value, Response> {
    let mut req = app.ctl_http.request(method.clone(), format!("http://{}:{}{}", n.ip, app.cfg.ctl_port, path));
    for (k, v) in signed(secret, method.as_str(), path, b"") {
        req = req.header(k, v);
    }
    match req.send().await {
        Ok(r) => {
            let code = r.status();
            let v: Value = r.json().await.unwrap_or(Value::Null);
            if code.is_success() {
                Ok(v)
            } else {
                Err(refuse(StatusCode::BAD_GATEWAY, &format!("node-ctl on {}: {}", n.name, v.get("error").and_then(Value::as_str).unwrap_or(code.as_str()))))
            }
        }
        Err(_) => Err(refuse(StatusCode::BAD_GATEWAY, &format!("node-ctl on {} did not answer", n.name))),
    }
}

async fn agent_sample(app: &App, n: &Node) -> Option<Value> {
    let token = fleet::node_file(&app.cfg.dir, &n.name, "ops_token")?;
    let r = app.http.get(format!("http://{}:4300/api/metrics", n.ip)).bearer_auth(token).timeout(AGENT_TIMEOUT).send().await.ok()?;
    let v: Value = r.json().await.ok()?;
    v.get("samples")?.as_array()?.last().cloned()
}

fn checked(app: &App, method: &Method, headers: &HeaderMap) -> Result<Session, Response> {
    app.gate.check(method, headers, now()).map_err(denied)
}

async fn me(State(app): State<App>, headers: HeaderMap) -> Response {
    if !app.gate.host_ok(&headers) {
        return denied(Denied::WrongHost);
    }
    match app.gate.session(&headers, now()) {
        Some(s) => ok(json!({ "fleet": true, "name": s.name, "csrf": s.csrf })),
        None => ok(json!({ "fleet": true, "name": null, "login": app.db.is_some() })),
    }
}

#[derive(Deserialize)]
struct Login {
    name: String,
    password: String,
    code: String,
}

async fn login(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, body: Bytes) -> Response {
    if !app.gate.host_ok(&headers) {
        return denied(Denied::WrongHost);
    }
    if !app.gate.origin_ok(&headers) {
        return denied(Denied::WrongOrigin);
    }
    let Ok(req) = serde_json::from_slice::<Login>(&body) else { return refuse(StatusCode::BAD_REQUEST, "name, password and code") };
    let Some(db) = app.db.clone() else { return refuse(StatusCode::SERVICE_UNAVAILABLE, "fleet has no DATABASE_URL, so nobody can log in") };
    let name = req.name.trim().to_lowercase();
    let addr = peer.ip().to_string();
    let t = now();
    let keys = vec![format!("name:{name}"), format!("ip:{addr}")];
    if app.gate.locked_out(&keys, t) {
        return refuse(StatusCode::TOO_MANY_REQUESTS, "too many tries. wait 15 minutes");
    }
    let id: Option<Uuid> = if crate::valid_name(&name) && app.admins.contains(&name) {
        sqlx::query_scalar("SELECT user_id FROM admin_pins WHERE name = $1").bind(&name).fetch_optional(&db).await.ok().flatten()
    } else {
        None
    };
    let password_ok = crate::auth::password_matches(&db, id.unwrap_or(Uuid::nil()), &req.password).await;
    let code_ok = app.gate.totp_ok(&name, &req.code, t);
    let short: String = name.chars().take(32).collect();
    if !(id.is_some() && password_ok && code_ok) {
        app.gate.failed(&keys, t);
        audit(&app, Audit { session: None, kind: "login-failed", who: &short, address: &addr, machine: "", container: "", detail: "", data: None }).await;
        return refuse(StatusCode::UNAUTHORIZED, "wrong name, password or code");
    }
    let (token, s) = app.gate.open(&name, t);
    if !audit(&app, Audit { session: None, kind: "login", who: &name, address: &addr, machine: "", container: "", detail: "", data: None }).await {
        app.gate.close(&s.key);
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "the audit log is not writable, so fleet won't open a session");
    }
    let mut r = ok(json!({ "name": s.name, "csrf": s.csrf }));
    if let Ok(v) = HeaderValue::from_str(&app.gate.cookie(&token)) {
        r.headers_mut().insert(header::SET_COOKIE, v);
    }
    r
}

async fn logout(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, method: Method, headers: HeaderMap) -> Response {
    let s = match checked(&app, &method, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    app.gate.close(&s.key);
    audit(&app, Audit { session: None, kind: "logout", who: &s.name, address: &peer.ip().to_string(), machine: "", container: "", detail: "", data: None }).await;
    let mut r = ok(json!({ "ok": true }));
    if let Ok(v) = HeaderValue::from_str(&app.gate.clear_cookie()) {
        r.headers_mut().insert(header::SET_COOKIE, v);
    }
    r
}

pub(crate) fn host_numbers(sample: Option<&Value>) -> Value {
    let Some(s) = sample else { return Value::Null };
    let h = s.get("host").cloned().unwrap_or(Value::Null);
    json!({
        "at": s.get("at"),
        "cpu_pct": h.get("cpu_pct"),
        "mem_used": h.get("mem_used"),
        "mem_total": h.get("mem_total"),
        "disk": h.get("disk"),
        "problems": s.get("problems").cloned().unwrap_or(json!([])),
    })
}

async fn machines(State(app): State<App>, method: Method, headers: HeaderMap) -> Response {
    if let Err(r) = checked(&app, &method, &headers) {
        return r;
    }
    let reg = match fleet::registry(&app.cfg.dir) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let rows: Vec<(Node, Value)> = {
        let f = app.fleet.lock().await;
        reg.iter()
            .map(|n| {
                let info = f.nodes.get(&n.name).cloned().unwrap_or_default();
                (n.clone(), json!({ "name": n.name, "ip": n.ip, "trusted": n.trusted, "state": f.state(&n.name), "services": info.services, "last_seen": info.agent.last_ok }))
            })
            .collect()
    };
    let mut set = tokio::task::JoinSet::new();
    for (i, (n, _)) in rows.iter().enumerate() {
        let (app, n) = (app.clone(), n.clone());
        set.spawn(async move { (i, agent_sample(&app, &n).await) });
    }
    let mut out: Vec<Value> = rows.into_iter().map(|(_, v)| v).collect();
    while let Some(Ok((i, sample))) = set.join_next().await {
        out[i]["host"] = host_numbers(sample.as_ref());
    }
    ok(json!({ "machines": out }))
}

pub(crate) fn merge_containers(ctl: &Value, sample: Option<&Value>) -> Vec<Value> {
    let stats: Vec<Value> = sample.and_then(|s| s.get("containers")).and_then(Value::as_array).cloned().unwrap_or_default();
    ctl.get("containers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|c| {
            let mut c = c.clone();
            if let Some(s) = stats.iter().find(|s| s.get("name") == c.get("name")) {
                for k in ["cpu_pct", "mem_bytes", "rx_bps", "tx_bps", "restarts", "health"] {
                    c[k] = s.get(k).cloned().unwrap_or(Value::Null);
                }
            }
            c
        })
        .collect()
}

async fn containers(State(app): State<App>, UrlPath(name): UrlPath<String>, method: Method, headers: HeaderMap) -> Response {
    if let Err(r) = checked(&app, &method, &headers) {
        return r;
    }
    let (n, secret) = match node(&app, &name) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (listed, sample) = tokio::join!(ctl(&app, &n, &secret, Method::GET, "/containers"), agent_sample(&app, &n));
    match listed {
        Ok(v) => ok(json!({ "machine": n.name, "containers": merge_containers(&v, sample.as_ref()) })),
        Err(r) => r,
    }
}

async fn action(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    UrlPath((name, id, what)): UrlPath<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let s = match checked(&app, &method, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    if !matches!(what.as_str(), "start" | "stop" | "restart") {
        return refuse(StatusCode::NOT_FOUND, "start, stop or restart");
    }
    if !crate::node_ctl::valid_id(&id) {
        return refuse(StatusCode::BAD_REQUEST, "bad container id");
    }
    let (n, secret) = match node(&app, &name) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if !audit(&app, Audit { session: None, kind: "action", who: &s.name, address: &peer.ip().to_string(), machine: &n.name, container: &id, detail: &what, data: None }).await {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "the audit log is not writable, so fleet won't do that");
    }
    match ctl(&app, &n, &secret, Method::POST, &format!("/containers/{id}/{what}")).await {
        Ok(_) => ok(json!({ "ok": true })),
        Err(r) => r,
    }
}

#[derive(Deserialize)]
struct TicketReq {
    machine: String,
    container: String,
}

async fn ticket(State(app): State<App>, method: Method, headers: HeaderMap, body: Bytes) -> Response {
    let s = match checked(&app, &method, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let Ok(req) = serde_json::from_slice::<TicketReq>(&body) else { return refuse(StatusCode::BAD_REQUEST, "machine and container") };
    if !crate::node_ctl::valid_id(&req.container) {
        return refuse(StatusCode::BAD_REQUEST, "bad container id");
    }
    if let Err(r) = node(&app, &req.machine) {
        return r;
    }
    ok(json!({ "ticket": app.gate.ticket(&s, &req.machine, &req.container, now()), "ttl_secs": crate::fleet_gate::TICKET_SECS }))
}

#[derive(Deserialize)]
struct ExecQuery {
    ticket: String,
}

async fn exec(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, Query(q): Query<ExecQuery>, upgrade: WebSocketUpgrade) -> Response {
    let s = match checked(&app, &Method::GET, &headers) {
        Ok(s) => s,
        Err(r) => return r,
    };
    if !app.gate.origin_ok(&headers) {
        return denied(Denied::WrongOrigin);
    }
    let Some(t) = app.gate.take_ticket(&q.ticket, &s, now()) else { return refuse(StatusCode::FORBIDDEN, "no such ticket, or it was used or is older than 60 s") };
    let (n, secret) = match node(&app, &t.machine) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let addr = peer.ip().to_string();
    upgrade.on_upgrade(move |ws| bridge(app, ws, s, n, secret, t.container, addr))
}

struct ShellLog<'a> {
    id: Uuid,
    who: &'a str,
    address: &'a str,
    machine: &'a str,
    container: &'a str,
}

impl<'a> ShellLog<'a> {
    fn at<'b>(&self, kind: &'b str, detail: &'b str, data: Option<&'b [u8]>) -> Audit<'b>
    where
        'a: 'b,
    {
        Audit { session: Some(self.id), kind, who: self.who, address: self.address, machine: self.machine, container: self.container, detail, data }
    }
}

async fn bridge(app: App, ws: WebSocket, s: Session, n: Node, secret: String, container: String, addr: String) {
    let mut raw = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut raw);
    let id = uuid::Builder::from_random_bytes(raw).into_uuid();
    let (mut to_browser, mut from_browser) = ws.split();
    let sh = ShellLog { id, who: &s.name, address: &addr, machine: &n.name, container: &container };
    if !audit(&app, sh.at("shell-start", "", None)).await {
        let _ = to_browser.send(Message::Text("\r\nthe audit log is not writable, so fleet won't open a shell\r\n".into())).await;
        let _ = to_browser.send(Message::Close(None)).await;
        return;
    }
    let path = format!("/exec/{container}");
    let url = format!("ws://{}:{}{}", n.ip, app.cfg.ctl_port, path);
    let mut req = match tungstenite::client::IntoClientRequest::into_client_request(url.as_str()) {
        Ok(r) => r,
        Err(_) => return,
    };
    for (k, v) in signed(&secret, "GET", &path, b"") {
        if let Ok(v) = HeaderValue::from_str(&v) {
            req.headers_mut().insert(k, v);
        }
    }
    let node_ws = match tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(req)).await {
        Ok(Ok((w, _))) => w,
        _ => {
            let _ = to_browser.send(Message::Text(format!("\r\nnode-ctl on {} refused or did not answer\r\n", n.name).into())).await;
            let _ = to_browser.send(Message::Close(None)).await;
            audit(&app, sh.at("shell-end", "node-ctl refused", None)).await;
            return;
        }
    };
    let (mut to_node, mut from_node) = node_ws.split();
    let mut why = "closed";
    loop {
        tokio::select! {
            m = from_browser.next() => match m {
                Some(Ok(Message::Binary(b))) => {
                    if !app.gate.touch(&s.key, now()) { why = "session ended"; break; }
                    if !audit(&app, sh.at("input", "", Some(&b))).await { why = "audit log not writable"; break; }
                    if to_node.send(tungstenite::Message::Binary(b)).await.is_err() { break; }
                }
                Some(Ok(Message::Text(t))) => {
                    if let Ok(crate::node_ctl::Control { resize: Some(r) }) = serde_json::from_str(t.as_str()) {
                        let size = format!("{}x{}", r.cols, r.rows);
                        if !audit(&app, sh.at("resize", &size, None)).await { why = "audit log not writable"; break; }
                        let msg = json!({ "resize": { "cols": r.cols, "rows": r.rows } }).to_string();
                        if to_node.send(tungstenite::Message::Text(msg.into())).await.is_err() { break; }
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
            m = from_node.next() => match m {
                Some(Ok(tungstenite::Message::Binary(b))) => {
                    if to_browser.send(Message::Binary(b)).await.is_err() { break; }
                }
                Some(Ok(tungstenite::Message::Close(_))) | None | Some(Err(_)) => { why = "shell exited"; break; }
                Some(Ok(_)) => {}
            },
            _ = tokio::time::sleep(SHELL_IDLE) => { why = "idle for 10 minutes"; break; }
        }
    }
    let _ = to_node.send(tungstenite::Message::Close(None)).await;
    let _ = to_browser.send(Message::Text(format!("\r\n[{why}]\r\n").into())).await;
    let _ = to_browser.send(Message::Close(None)).await;
    audit(&app, sh.at("shell-end", why, None)).await;
}

async fn stats_targets(State(app): State<App>, headers: HeaderMap) -> Response {
    if !fleet::targets_authorized(&app, &headers) {
        return refuse(StatusCode::UNAUTHORIZED, "needs the hub's TARGETS_TOKEN");
    }
    let reg = match fleet::registry(&app.cfg.dir) {
        Ok(r) => r,
        Err(r) => return r,
    };
    let f = app.fleet.lock().await;
    let out: Vec<Value> = reg
        .iter()
        .take(crate::monitor::MAX_FLEET_TARGETS)
        .map(|n| {
            json!({
                "name": n.name,
                "url": format!("http://{}:4300", n.ip),
                "token": fleet::node_file(&app.cfg.dir, &n.name, "ops_token"),
                "state": f.state(&n.name),
                "ip": n.ip,
                "priority": n.priority,
                "trusted": n.trusted,
            })
        })
        .collect();
    ok(json!(out))
}

fn content_type(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" | "webmanifest" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub(crate) fn page_file(pages: &Path, uri_path: &str) -> PathBuf {
    let rel = Path::new(uri_path.trim_start_matches('/'));
    let clean = !rel.as_os_str().is_empty() && rel.components().all(|c| matches!(c, Component::Normal(_)));
    let candidate = pages.join(rel);
    if clean && candidate.is_file() {
        candidate
    } else {
        pages.join("index.html")
    }
}

async fn pages(State(app): State<App>, method: Method, uri: Uri, headers: HeaderMap) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return refuse(StatusCode::NOT_FOUND, "not here");
    }
    if !app.gate.host_ok(&headers) {
        return denied(Denied::WrongHost);
    }
    let path = uri.path();
    if path.starts_with("/api/") || path.starts_with("/fleet/api/") || path == "/ws" || path.starts_with("/chat/") {
        return refuse(StatusCode::NOT_FOUND, "fleet serves only the fleet page");
    }
    let file = page_file(&app.cfg.pages, path);
    let Ok(bytes) = tokio::fs::read(&file).await else { return refuse(StatusCode::NOT_FOUND, "no pages: mount the built frontend at PAGES_DIR") };
    let index = file.file_name().is_some_and(|f| f == "index.html");
    let mut r = Response::new(Body::from(bytes));
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(&file)));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(if index { "no-store" } else { "public, max-age=3600" }));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    r
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/fleet/api/me", get(me))
        .route("/fleet/api/login", post(login))
        .route("/fleet/api/logout", post(logout))
        .route("/fleet/api/machines", get(machines))
        .route("/fleet/api/machines/{name}/containers", get(containers))
        .route("/fleet/api/machines/{name}/containers/{id}/{what}", post(action))
        .route("/fleet/api/exec-ticket", post(ticket))
        .route("/fleet/api/exec", get(exec))
        .route("/stats-targets", get(stats_targets))
        .fallback(pages)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_never_leave_the_pages_dir() {
        let dir = std::env::temp_dir().join(format!("fleet-pages-{}", crate::fleet_gate::random_hex(4)));
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<html>").unwrap();
        std::fs::write(dir.join("assets/a.js"), "x").unwrap();
        assert_eq!(page_file(&dir, "/assets/a.js"), dir.join("assets/a.js"));
        assert_eq!(page_file(&dir, "/fleet"), dir.join("index.html"));
        assert_eq!(page_file(&dir, "/"), dir.join("index.html"));
        assert_eq!(page_file(&dir, "/../../etc/passwd"), dir.join("index.html"));
        assert_eq!(page_file(&dir, "/assets/../../etc/passwd"), dir.join("index.html"));
        assert_eq!(page_file(&dir, "/assets"), dir.join("index.html"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn signed_calls_verify_on_the_node() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let h = signed(secret, "POST", "/containers/api/restart", b"");
        let get = |k: &str| h.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()).unwrap();
        let nonces = fleet_sign::Nonces::default();
        let s = fleet_sign::Signed { ts: &get(fleet_sign::H_TS), nonce: &get(fleet_sign::H_NONCE), sig: &get(fleet_sign::H_SIG) };
        assert!(fleet_sign::verify(secret.as_bytes(), "hub", "POST", "/containers/api/restart", s, b"", now(), &nonces).is_ok());
        let s = fleet_sign::Signed { ts: &get(fleet_sign::H_TS), nonce: &get(fleet_sign::H_NONCE), sig: &get(fleet_sign::H_SIG) };
        assert_eq!(fleet_sign::verify(secret.as_bytes(), "hub", "POST", "/containers/api/restart", s, b"", now(), &nonces), Err(fleet_sign::Refused::Replay));
        let s = fleet_sign::Signed { ts: &get(fleet_sign::H_TS), nonce: "aaaaaaaaaaaaaaaaaaaaaaaa", sig: &get(fleet_sign::H_SIG) };
        assert_eq!(fleet_sign::verify(secret.as_bytes(), "hub", "POST", "/containers/db/stop", s, b"", now(), &nonces), Err(fleet_sign::Refused::BadSig));
    }

    #[test]
    fn container_rows_pick_up_the_agents_numbers() {
        let ctl = json!({ "containers": [ { "id": "a1", "name": "api", "state": "running" }, { "id": "b2", "name": "chat", "state": "exited" } ] });
        let sample = json!({ "containers": [ { "name": "api", "cpu_pct": 3.5, "mem_bytes": 1000, "rx_bps": 8.0, "tx_bps": 16.0, "restarts": 2 } ] });
        let rows = merge_containers(&ctl, Some(&sample));
        assert_eq!(rows[0]["cpu_pct"], json!(3.5));
        assert_eq!(rows[0]["restarts"], json!(2));
        assert_eq!(rows[1].get("cpu_pct"), None);
        assert_eq!(merge_containers(&ctl, None).len(), 2);
    }

    #[test]
    fn host_numbers_without_a_sample_are_null() {
        assert_eq!(host_numbers(None), Value::Null);
        let s = json!({ "at": "2026-11-30T00:00:00Z", "host": { "cpu_pct": 12.0, "mem_used": 5, "mem_total": 10, "disk": [] }, "problems": ["x"] });
        assert_eq!(host_numbers(Some(&s))["cpu_pct"], json!(12.0));
        assert_eq!(host_numbers(Some(&s))["problems"], json!(["x"]));
    }
}
