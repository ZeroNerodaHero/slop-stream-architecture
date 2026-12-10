use axum::extract::rejection::QueryRejection;
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::release::{self, build_ok};
use crate::{auth, ApiError, ApiResult, AppState};

pub(crate) const EVENT_KINDS: [&str; 2] = ["chunk_reload", "chunk_stuck"];
const MAX_EVENT_BYTES: usize = 256;
const PER_IP: i64 = 20;
const TOTAL: i64 = 3000;
const WINDOW_SECS: i64 = 600;
const DEFAULT_LIST: i64 = 40;
pub(crate) const MAX_LIST: i64 = 1000;
const EVENT_DAYS: i32 = 7;
const KEEP_EVENT_DAYS: i32 = 30;

#[derive(Deserialize)]
struct ClientEvent {
    build: String,
    kind: String,
}

pub(crate) fn event_ok(body: &str) -> Option<(String, &'static str)> {
    let e = serde_json::from_str::<ClientEvent>(body).ok()?;
    let kind = EVENT_KINDS.iter().find(|k| **k == e.kind.trim())?;
    let build = e.build.trim();
    build_ok(build).then(|| (build.to_owned(), *kind))
}

async fn over(s: &AppState, ip: &str) -> bool {
    match auth::bump(s, &format!("rl:cev:ip:{ip}"), WINDOW_SECS).await {
        Ok(n) if n > PER_IP => true,
        Ok(_) => auth::bump(s, "rl:cev:all", WINDOW_SECS).await.map_or(true, |t| t > TOTAL),
        Err(_) => true,
    }
}

async fn post_event(State(s): State<AppState>, headers: HeaderMap, body: String) -> StatusCode {
    let Some((build, kind)) = event_ok(&body) else { return StatusCode::BAD_REQUEST };
    if over(&s, &auth::client_ip(&headers)).await {
        return StatusCode::NO_CONTENT;
    }
    let written = sqlx::query(
        "INSERT INTO client_build_events (hour, build, kind, n) VALUES (date_trunc('hour', now()), $1, $2, 1)
         ON CONFLICT (hour, build, kind) DO UPDATE SET n = client_build_events.n + 1",
    )
    .bind(&build)
    .bind(kind)
    .execute(&s.db)
    .await;
    if let Err(e) = written {
        log::warn!("client event {kind} for {build}: {e}");
    }
    StatusCode::NO_CONTENT
}

#[derive(Deserialize, Default)]
struct ListQuery {
    limit: Option<i64>,
    after: Option<i64>,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct EventRow {
    pub(crate) hour: DateTime<Utc>,
    pub(crate) build: String,
    pub(crate) kind: String,
    pub(crate) n: i64,
}

#[derive(Serialize)]
struct DeployLog {
    deploys: Vec<release::Deploy>,
    events: Vec<EventRow>,
    event_days: i32,
}

pub(crate) async fn events(db: &sqlx::PgPool) -> Result<Vec<EventRow>, sqlx::Error> {
    sqlx::query("DELETE FROM client_build_events WHERE hour < now() - make_interval(days => $1)").bind(KEEP_EVENT_DAYS).execute(db).await?;
    let rows: Vec<(DateTime<Utc>, String, String, i64)> = sqlx::query_as(
        "SELECT hour, build, kind, n FROM client_build_events WHERE hour > now() - make_interval(days => $1) ORDER BY hour DESC, build, kind LIMIT 2000",
    )
    .bind(EVENT_DAYS)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|(hour, build, kind, n)| EventRow { hour, build, kind, n }).collect())
}

async fn list(State(s): State<AppState>, headers: HeaderMap, q: Result<Query<ListQuery>, QueryRejection>) -> ApiResult<DeployLog> {
    if s.admins.is_empty() && s.ops_token.is_none() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such route"));
    }
    if !crate::debug::is_admin(&s, &headers).await? {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "admins only"));
    }
    let Query(q) = q?;
    let limit = q.limit.unwrap_or(DEFAULT_LIST).clamp(1, MAX_LIST);
    let deploys = release::list(&s.db, limit, q.after.unwrap_or(0).max(0)).await?;
    let events = events(&s.db).await?;
    Ok(Json(DeployLog { deploys, events, event_days: EVENT_DAYS }))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/deploys", get(list))
        .route("/api/client-events", post(post_event).layer(DefaultBodyLimit::max(MAX_EVENT_BYTES)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_event_is_a_known_kind_and_a_build_tag() {
        assert_eq!(event_ok(r#"{"build":"aa18f3d","kind":"chunk_reload"}"#), Some(("aa18f3d".into(), "chunk_reload")));
        assert_eq!(event_ok(r#"{"build":" v563 ","kind":"chunk_stuck"}"#), Some(("v563".into(), "chunk_stuck")));
        assert_eq!(event_ok(r#"{"build":"aa18f3d","kind":"pageview"}"#), None);
        assert_eq!(event_ok(r#"{"build":"../x","kind":"chunk_reload"}"#), None);
        assert_eq!(event_ok(r#"{"build":"","kind":"chunk_reload"}"#), None);
        assert_eq!(event_ok(&format!(r#"{{"build":"{}","kind":"chunk_reload"}}"#, "a".repeat(41))), None);
        assert_eq!(event_ok("chunk_reload"), None);
    }

    #[tokio::test]
    #[ignore]
    async fn client_events_add_up_per_build_per_hour() {
        let pool = crate::auth::tests::test_db().await;
        let build = format!("t{}", std::process::id());
        for kind in ["chunk_reload", "chunk_reload", "chunk_stuck"] {
            sqlx::query(
                "INSERT INTO client_build_events (hour, build, kind, n) VALUES (date_trunc('hour', now()), $1, $2, 1)
                 ON CONFLICT (hour, build, kind) DO UPDATE SET n = client_build_events.n + 1",
            )
            .bind(&build)
            .bind(kind)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query("INSERT INTO client_build_events (hour, build, kind, n) VALUES (now() - interval '40 days', $1, 'chunk_reload', 9)").bind(&build).execute(&pool).await.unwrap();
        let rows: Vec<(String, i64)> = events(&pool).await.unwrap().into_iter().filter(|r| r.build == build).map(|r| (r.kind, r.n)).collect();
        assert_eq!(rows, vec![("chunk_reload".into(), 2), ("chunk_stuck".into(), 1)]);
        let old: i64 = sqlx::query_scalar("SELECT count(*) FROM client_build_events WHERE build = $1 AND hour < now() - interval '30 days'").bind(&build).fetch_one(&pool).await.unwrap();
        assert_eq!(old, 0);
    }
}
