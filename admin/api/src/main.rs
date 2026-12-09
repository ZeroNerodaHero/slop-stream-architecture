mod accounts;
mod audit;
mod auth;
mod cap;
mod group;
mod overview;
mod search;
mod site;
mod user;

use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;

use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use redis::aio::ConnectionManager;
use serde::Deserialize;
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

use crate::audit::Audit;
use crate::auth::{cookie, Admin, Login};

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) db: PgPool,
    pub(crate) rw: PgPool,
    pub(crate) groups_per_owner: i64,
    pub(crate) audit: Audit,
    pub(crate) redis: ConnectionManager,
    pub(crate) login: Login,
    pub(crate) probes: site::Probes,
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

pub(crate) async fn signed_in_admin(app: &App, headers: &HeaderMap) -> Result<Admin, Refusal> {
    match auth::signed_in_as(app, headers).await? {
        Some(admin) => Ok(admin),
        None => Err(Refusal(StatusCode::FORBIDDEN, "log in needed", "login")),
    }
}

pub(crate) async fn signed_in(app: &App, headers: &HeaderMap) -> Result<String, Refusal> {
    signed_in_admin(app, headers).await.map(|a| a.name)
}

pub(crate) fn private(mut res: Response) -> Response {
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    res
}

pub(crate) fn with_cookie(mut res: Response, c: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(c) {
        res.headers_mut().append(header::SET_COOKIE, v);
    }
    private(res)
}

async fn health() -> &'static str {
    "ok"
}

async fn me(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    let user = auth::signed_in_as(&app, &headers).await?.map(|a| a.name);
    Ok(private(Json(json!({ "user": user })).into_response()))
}

#[derive(Deserialize)]
struct LoginBody {
    username: String,
    password: String,
}

async fn log_in(State(app): State<App>, headers: HeaderMap, body: Option<Json<LoginBody>>) -> Result<Response, Refusal> {
    let Some(Json(body)) = body else {
        return Err(Refusal(StatusCode::BAD_REQUEST, "username and password needed", "login"));
    };
    auth::too_many_fails(&app, &headers, &body.username).await?;
    let found = if app.login.matches(&body.username, &body.password) {
        Some((Admin { name: app.login.user.clone(), id: None }, None))
    } else {
        accounts::check(&app.db, &body.username, &body.password).await?.map(|f| (Admin { name: f.name, id: Some(f.id) }, Some(f.generation)))
    };
    let Some((admin, generation)) = found else {
        auth::count_fail(&app, &headers, &body.username).await?;
        let mut entry = audit::line("", &headers, "login.failed");
        entry["username"] = json!(accounts::shown_name(&body.username));
        app.audit.try_write(&entry).await;
        log::warn!("a failed admin login from {}", auth::client_ip(&headers));
        return Err(Refusal(StatusCode::UNAUTHORIZED, "wrong username or password", "login"));
    };
    let token = match (admin.id, generation) {
        (Some(id), Some(generation)) => {
            accounts::touch(&app.rw, id).await;
            auth::open_account_session(&app, id, generation).await?
        }
        _ => auth::open_session(&app).await?,
    };
    let mut entry = audit::line(&admin.name, &headers, "login");
    entry["username"] = json!(admin.name);
    app.audit.try_write(&entry).await;
    log::info!("{} logged in from {}", admin.name, auth::client_ip(&headers));
    Ok(with_cookie(Json(json!({ "user": admin.name })).into_response(), &cookie(Some(&token))))
}

async fn log_out(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    let user = auth::signed_in_as(&app, &headers).await?;
    auth::close_session(&app, &headers).await?;
    if let Some(user) = user {
        let mut entry = audit::line(&user.name, &headers, "logout");
        entry["username"] = json!(user.name);
        app.audit.try_write(&entry).await;
    }
    Ok(with_cookie(StatusCode::NO_CONTENT.into_response(), &cookie(None)))
}

pub(crate) fn router(app: App) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/me", get(me))
        .route("/api/login", post(log_in))
        .route("/api/logout", post(log_out))
        .route("/api/users", get(search::users))
        .route("/api/groups", get(search::groups))
        .route("/api/users/{id}", get(user::detail))
        .route("/api/users/{id}/groups-cap", put(cap::set))
        .route("/api/groups/{name}", get(group::detail))
        .route("/api/audit", get(audit::list))
        .route("/api/overview", get(overview::overview))
        .route("/api/site", get(site::stats))
        .route("/api/admins", get(accounts::list).post(accounts::create))
        .route("/api/admins/{id}/password", post(accounts::reset))
        .route("/api/admins/{id}/revoke", post(accounts::revoke))
        .with_state(app)
}

#[tokio::main]
async fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args: Vec<String> = env::args().skip(1).collect();
    if !args.is_empty() {
        std::process::exit(cli(&args).await);
    }
    let db_url = env::var("DATABASE_URL").expect("DATABASE_URL");
    let redis_url = env::var("REDIS_URL").expect("REDIS_URL");
    let port: u16 = env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4700);
    let login = Login { user: env::var("ADMIN_LOGIN_USER").unwrap_or_default(), password: env::var("ADMIN_LOGIN_PASSWORD").unwrap_or_default() };
    if !login.is_set() {
        log::warn!("ADMIN_LOGIN_USER or ADMIN_LOGIN_PASSWORD is empty, so no one can log in");
    }
    let audit_path = PathBuf::from(env::var("ADMIN_AUDIT_FILE").unwrap_or_else(|_| "/var/lib/admin-audit/actions.jsonl".into()));
    let rw_url = env::var("ADMIN_RW_DATABASE_URL").expect("ADMIN_RW_DATABASE_URL");
    let groups_per_owner = cap::default_from(env::var("GROUPS_PER_OWNER").ok().as_deref());
    let db = PgPoolOptions::new().max_connections(4).connect(&db_url).await.expect("connect to postgres");
    let rw = PgPoolOptions::new().max_connections(1).connect_lazy(&rw_url).expect("admin_rw url");
    let client = redis::Client::open(redis_url).expect("redis url");
    let redis = ConnectionManager::new(client).await.expect("connect to redis");
    accounts::warm();
    let app = App { db, rw, groups_per_owner, audit: Audit::new(audit_path), redis, login, probes: site::Probes::from_env() };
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

async fn cli(args: &[String]) -> i32 {
    let [cmd, name] = args else {
        eprintln!("usage: admin-api add <name>");
        return 2;
    };
    if cmd != "add" {
        eprintln!("usage: admin-api add <name>");
        return 2;
    }
    let Ok(rw_url) = env::var("ADMIN_RW_DATABASE_URL") else {
        eprintln!("no ADMIN_RW_DATABASE_URL");
        return 2;
    };
    let rw = match PgPoolOptions::new().max_connections(1).connect(&rw_url).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("could not reach the database: {e}");
            return 1;
        }
    };
    let audit = Audit::new(PathBuf::from(env::var("ADMIN_AUDIT_FILE").unwrap_or_else(|_| "/var/lib/admin-audit/actions.jsonl".into())));
    match accounts::cli_add(name, &rw, &audit, &env::var("ADMIN_LOGIN_USER").unwrap_or_default()).await {
        Ok(password) => {
            eprintln!("admin {} made. its password, shown this once:", name.trim().to_lowercase());
            println!("{password}");
            0
        }
        Err(why) => {
            eprintln!("{why}");
            1
        }
    }
}
