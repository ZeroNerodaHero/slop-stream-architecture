mod gate;
mod search;

use std::env;
use std::net::SocketAddr;

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use redis::aio::ConnectionManager;
use serde::Deserialize;
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use uuid::Uuid;

use crate::gate::{cookie, Cookie};

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) db: PgPool,
    pub(crate) redis: ConnectionManager,
    pub(crate) admin_names: Vec<String>,
    pub(crate) gate_password: String,
}

#[derive(Debug)]
pub(crate) struct Refusal(StatusCode, &'static str, &'static str);

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        let mut res = (self.0, Json(json!({ "error": self.1, "need": self.2 }))).into_response();
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        res
    }
}

impl From<sqlx::Error> for Refusal {
    fn from(e: sqlx::Error) -> Self {
        log::error!("database: {e}");
        Refusal(StatusCode::SERVICE_UNAVAILABLE, "database is busy", "retry")
    }
}

impl From<redis::RedisError> for Refusal {
    fn from(e: redis::RedisError) -> Self {
        log::error!("redis: {e}");
        Refusal(StatusCode::SERVICE_UNAVAILABLE, "sessions are busy", "retry")
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Admin {
    pub(crate) id: Uuid,
    pub(crate) name: String,
}

pub(crate) fn admin_names_from(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|n| n.trim().to_lowercase())
        .filter(|n| !n.is_empty() && n.len() <= 64 && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .collect()
}

pub(crate) async fn admin_row(app: &App, id: Uuid) -> Result<Option<Admin>, sqlx::Error> {
    let row: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT s.id, s.name FROM streamers s JOIN admin_pins p ON p.user_id = s.id WHERE s.id = $1 AND p.name = ANY($2) LIMIT 1",
    )
    .bind(id)
    .bind(&app.admin_names)
    .fetch_optional(&app.db)
    .await?;
    Ok(row.map(|(id, name)| Admin { id, name }))
}

pub(crate) async fn signed_in(app: &App, headers: &HeaderMap) -> Result<Admin, Refusal> {
    if !gate::gate_open(app, headers).await? {
        return Err(Refusal(StatusCode::FORBIDDEN, "password needed", "gate"));
    }
    let Some(id) = gate::login_of(app, headers).await? else {
        return Err(Refusal(StatusCode::FORBIDDEN, "log in needed", "login"));
    };
    match admin_row(app, id).await? {
        Some(admin) => Ok(admin),
        None => Err(Refusal(StatusCode::FORBIDDEN, "admins only", "admin")),
    }
}

async fn health() -> &'static str {
    "ok"
}

async fn me(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    let gate = gate::gate_open(&app, &headers).await?;
    let mut user = None;
    let mut admin = false;
    if gate {
        if let Some(id) = gate::login_of(&app, &headers).await? {
            if let Some(a) = admin_row(&app, id).await? {
                admin = true;
                user = Some(json!({ "id": a.id, "name": a.name }));
            } else {
                user = Some(json!({ "id": id }));
            }
        }
    }
    let mut res = Json(json!({ "gate": gate, "user": user, "admin": admin })).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(res)
}

#[derive(Deserialize)]
struct EnterQuery {
    code: Option<String>,
}

fn redirect(to: &'static str, set: &[String]) -> Response {
    let mut res = StatusCode::SEE_OTHER.into_response();
    let h = res.headers_mut();
    h.insert(header::LOCATION, HeaderValue::from_static(to));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    for c in set {
        if let Ok(v) = HeaderValue::from_str(c) {
            h.append(header::SET_COOKIE, v);
        }
    }
    res
}

async fn enter(State(app): State<App>, headers: HeaderMap, Query(q): Query<EnterQuery>) -> Result<Response, Refusal> {
    if !gate::gate_open(&app, &headers).await? {
        return Ok(redirect("/", &[]));
    }
    let Some(code) = q.code.filter(|c| gate::is_token(c)) else {
        return Ok(redirect("/", &[]));
    };
    let Some(id) = gate::take_code(&app, &code).await? else {
        return Ok(redirect("/", &[]));
    };
    let Some(admin) = admin_row(&app, id).await? else {
        return Err(Refusal(StatusCode::FORBIDDEN, "admins only", "admin"));
    };
    let token = gate::open_login(&app, admin.id).await?;
    log::info!("{} came in", admin.name);
    Ok(redirect("/", &[cookie(Cookie::Login, Some(&token))]))
}

#[derive(Deserialize)]
struct GateBody {
    password: String,
}

async fn open_gate(State(app): State<App>, headers: HeaderMap, body: Option<Json<GateBody>>) -> Result<Response, Refusal> {
    let Some(Json(body)) = body else {
        return Err(Refusal(StatusCode::BAD_REQUEST, "password needed", "gate"));
    };
    gate::limit_tries(&app, &headers).await?;
    if !gate::password_matches(&app.gate_password, &body.password) {
        return Err(Refusal(StatusCode::FORBIDDEN, "wrong password", "gate"));
    }
    let token = gate::open_gate(&app).await?;
    let mut res = StatusCode::NO_CONTENT.into_response();
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    if let Ok(v) = HeaderValue::from_str(&cookie(Cookie::Gate, Some(&token))) {
        h.append(header::SET_COOKIE, v);
    }
    Ok(res)
}

async fn logout(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    gate::close(&app, &headers).await?;
    let mut res = StatusCode::NO_CONTENT.into_response();
    let h = res.headers_mut();
    for c in [cookie(Cookie::Gate, None), cookie(Cookie::Login, None)] {
        if let Ok(v) = HeaderValue::from_str(&c) {
            h.append(header::SET_COOKIE, v);
        }
    }
    Ok(res)
}

pub(crate) fn router(app: App) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/me", get(me))
        .route("/api/gate", post(open_gate))
        .route("/api/logout", post(logout))
        .route("/api/enter", get(enter))
        .route("/api/users", get(search::users))
        .route("/api/groups", get(search::groups))
        .with_state(app)
}

#[tokio::main]
async fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let db_url = env::var("DATABASE_URL").expect("DATABASE_URL");
    let redis_url = env::var("REDIS_URL").expect("REDIS_URL");
    let port: u16 = env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4700);
    let admin_names = admin_names_from(&env::var("ADMIN_NAMES").unwrap_or_default());
    let gate_password = env::var("ADMIN_GATE_PASSWORD").unwrap_or_default();
    if gate_password.is_empty() {
        log::warn!("ADMIN_GATE_PASSWORD is empty, so the gate opens for no one");
    }
    if admin_names.is_empty() {
        log::warn!("ADMIN_NAMES is empty, so no one is an admin here");
    }
    let db = PgPoolOptions::new().max_connections(4).connect(&db_url).await.expect("connect to postgres");
    let client = redis::Client::open(redis_url).expect("redis url");
    let redis = ConnectionManager::new(client).await.expect("connect to redis");
    let app = App { db, redis, admin_names, gate_password };
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    log::info!("admin api on {addr}");
    axum::serve(listener, router(app))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admin_names_are_trimmed_lowercase_handles() {
        assert_eq!(admin_names_from(" Billy, eve ,,bad name,x;y"), vec!["billy".to_owned(), "eve".to_owned()]);
        assert!(admin_names_from("").is_empty());
    }
}
