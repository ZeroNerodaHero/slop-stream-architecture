use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;

use crate::audit::line;
use crate::user::{no_user, user_id};
use crate::{private, signed_in, App, Refusal};

pub(crate) const MAX_CAP: i64 = 100;
pub(crate) const DEFAULT_CAP: i64 = 2;

pub(crate) fn default_from(raw: Option<&str>) -> i64 {
    match raw.map(str::trim).filter(|v| !v.is_empty()).map(str::parse::<i64>) {
        Some(Ok(n)) if n > MAX_CAP => MAX_CAP,
        Some(Ok(n)) if n >= 1 => n,
        _ => DEFAULT_CAP,
    }
}

pub(crate) fn clean(cap: Option<i64>) -> Result<Option<i32>, Refusal> {
    match cap {
        None => Ok(None),
        Some(n) if (1..=MAX_CAP).contains(&n) => Ok(Some(n as i32)),
        Some(_) => Err(Refusal(StatusCode::BAD_REQUEST, "pick 1 to 100", "cap")),
    }
}

pub(crate) fn too_low(owned: i64, cap: i64) -> Option<Response> {
    if owned <= cap {
        return None;
    }
    let body = json!({ "error": format!("owns {owned} groups, cap can't be {cap}"), "need": "cap", "owned": owned });
    Some(private((StatusCode::CONFLICT, Json(body)).into_response()))
}

pub(crate) fn unlogged() -> Refusal {
    Refusal(StatusCode::SERVICE_UNAVAILABLE, "audit log failed, nothing changed", "retry")
}

#[derive(Deserialize)]
pub(crate) struct CapBody {
    cap: Option<i64>,
}

pub(crate) async fn set(State(app): State<App>, headers: HeaderMap, Path(id): Path<String>, body: Option<Json<CapBody>>) -> Result<Response, Refusal> {
    let actor = signed_in(&app, &headers).await?;
    let id = user_id(&id)?;
    let Some(Json(body)) = body else {
        return Err(Refusal(StatusCode::BAD_REQUEST, "cap needed", "cap"));
    };
    let cap = clean(body.cap)?;
    let Some(row) = sqlx::query("SELECT s.name, s.groups_cap, (SELECT count(*) FROM memberships m WHERE m.user_id = s.id AND m.owner) AS owned FROM streamers s WHERE s.id = $1")
        .bind(id)
        .fetch_optional(&app.db)
        .await?
    else {
        return Err(no_user());
    };
    let name: String = row.get("name");
    let before: Option<i32> = row.get("groups_cap");
    let owned: i64 = row.get("owned");
    let mut entry = line(&actor, &headers, "groups_cap.set");
    entry["target_id"] = json!(id);
    entry["target_name"] = json!(name);
    entry["from"] = json!(before);
    entry["to"] = json!(cap);
    entry["default"] = json!(app.groups_per_owner);
    if let Some(refused) = too_low(owned, cap.map(i64::from).unwrap_or(app.groups_per_owner)) {
        entry["action"] = json!("groups_cap.refused");
        entry["owned"] = json!(owned);
        app.audit.try_write(&entry).await;
        return Ok(refused);
    }
    let mut tx = app.rw.begin().await?;
    let done = sqlx::query("UPDATE streamers SET groups_cap = $2 WHERE id = $1").bind(id).bind(cap).execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(no_user());
    }
    if let Err(e) = app.audit.write(&entry).await {
        log::error!("audit: could not write {entry}, so the cap stays: {e}");
        return Err(unlogged());
    }
    tx.commit().await?;
    Ok(private(Json(json!({ "groups_cap": cap, "default": app.groups_per_owner })).into_response()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::Audit;

    #[test]
    fn caps_are_1_to_100_or_null() {
        assert_eq!(clean(None).unwrap(), None);
        assert_eq!(clean(Some(1)).unwrap(), Some(1));
        assert_eq!(clean(Some(100)).unwrap(), Some(100));
        assert!(clean(Some(0)).is_err());
        assert!(clean(Some(101)).is_err());
        assert!(clean(Some(-3)).is_err());
    }

    #[tokio::test]
    async fn a_cap_below_the_owned_groups_is_refused_with_409() {
        assert!(too_low(2, 2).is_none());
        assert!(too_low(0, 1).is_none());
        let res = too_low(3, 2).expect("refused");
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert_eq!(res.headers()[axum::http::header::CACHE_CONTROL], "private, no-store");
        let bytes = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "owns 3 groups, cap can't be 2");
        assert_eq!(body["need"], "cap");
    }

    #[test]
    fn the_default_follows_the_main_api() {
        assert_eq!(default_from(None), 2);
        assert_eq!(default_from(Some("")), 2);
        assert_eq!(default_from(Some(" 5 ")), 5);
        assert_eq!(default_from(Some("0")), 2);
        assert_eq!(default_from(Some("junk")), 2);
        assert_eq!(default_from(Some("1000")), 100);
    }

    async fn local_app(audit: Audit) -> Option<(App, sqlx::PgPool)> {
        let url = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let (Some(owner), Some(ro), Some(rw), Some(redis_url)) = (url("ADMIN_TEST_OWNER_URL"), url("ADMIN_TEST_RO_URL"), url("ADMIN_TEST_RW_URL"), url("ADMIN_TEST_REDIS_URL")) else {
            eprintln!("skipped: set ADMIN_TEST_OWNER_URL, ADMIN_TEST_RO_URL, ADMIN_TEST_RW_URL and ADMIN_TEST_REDIS_URL to run against a local database");
            return None;
        };
        let owner = sqlx::PgPool::connect(&owner).await.unwrap();
        let db = sqlx::PgPool::connect(&ro).await.unwrap();
        let rw = sqlx::PgPool::connect(&rw).await.unwrap();
        let redis = redis::aio::ConnectionManager::new(redis::Client::open(redis_url).unwrap()).await.unwrap();
        let login = crate::auth::Login { user: "test".into(), password: "test".into() };
        Some((App { db, rw, groups_per_owner: 2, audit, redis, login, probes: crate::site::Probes::from_env() }, owner))
    }

    async fn someone(owner: &sqlx::PgPool, owned: usize) -> (uuid::Uuid, String) {
        let id = uuid::Uuid::from_u128(rand::random());
        let name = format!("audit{}", &id.simple().to_string()[..10]);
        sqlx::query("INSERT INTO streamers (id, name, password_hash) VALUES ($1, $2, 'x')").bind(id).bind(&name).execute(owner).await.unwrap();
        for i in 0..owned {
            let group = format!("{name}-{i}");
            sqlx::query("INSERT INTO groups (name, badge, color) VALUES ($1, 'AUD', '#ff8c3a')").bind(&group).execute(owner).await.unwrap();
            sqlx::query("INSERT INTO memberships (name, group_name, user_id, owner) VALUES ($1, $2, $3, true)").bind(&name).bind(&group).bind(id).execute(owner).await.unwrap();
        }
        (id, name)
    }

    async fn signed_in_headers(app: &App) -> HeaderMap {
        let token = crate::auth::open_session(app).await.unwrap();
        let mut h = HeaderMap::new();
        h.insert(axum::http::header::COOKIE, format!("admin_session={token}").parse().unwrap());
        h.insert("x-forwarded-for", "10.9.9.9".parse().unwrap());
        h
    }

    async fn cap_of(owner: &sqlx::PgPool, id: uuid::Uuid) -> Option<i32> {
        sqlx::query_scalar("SELECT groups_cap FROM streamers WHERE id = $1").bind(id).fetch_one(owner).await.unwrap()
    }

    fn audit_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("admin-cap-audit-{}", uuid::Uuid::from_u128(rand::random())));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn a_cap_change_writes_one_audit_line_and_a_refused_one_is_logged_too() {
        let dir = audit_dir();
        let audit = Audit::new(dir.join("actions.jsonl"));
        let Some((app, owner)) = local_app(audit.clone()).await else { return };
        let headers = signed_in_headers(&app).await;
        let (id, name) = someone(&owner, 2).await;
        let put = |cap: Option<i64>| set(State(app.clone()), headers.clone(), Path(id.to_string()), Some(Json(CapBody { cap })));
        let res = put(Some(3)).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(cap_of(&owner, id).await, Some(3));
        let rows = audit.find(&crate::audit::Filter::default()).await.rows;
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r["action"], "groups_cap.set");
        assert_eq!(r["actor"], "test");
        assert_eq!(r["ip"], "10.9.9.9");
        assert_eq!(r["target_id"], id.to_string());
        assert_eq!(r["target_name"], name);
        assert_eq!(r["from"], serde_json::Value::Null);
        assert_eq!(r["to"], 3);
        assert_eq!(r["default"], 2);
        assert!(r["at"].as_str().is_some_and(|a| chrono::DateTime::parse_from_rfc3339(a).is_ok()));
        let res = put(Some(1)).await.unwrap();
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert_eq!(cap_of(&owner, id).await, Some(3));
        let res = put(None).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(cap_of(&owner, id).await, None);
        let rows = audit.find(&crate::audit::Filter::default()).await.rows;
        let actions: Vec<_> = rows.iter().map(|r| (r["action"].as_str().unwrap().to_owned(), r["from"].clone(), r["to"].clone())).collect();
        assert_eq!(
            actions,
            [
                ("groups_cap.set".to_owned(), json!(3), serde_json::Value::Null),
                ("groups_cap.refused".to_owned(), json!(3), json!(1)),
                ("groups_cap.set".to_owned(), serde_json::Value::Null, json!(3)),
            ]
        );
        assert_eq!(rows[1]["owned"], 2);
        assert_eq!(app.audit.for_target(id).await.len(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn when_the_audit_line_cannot_be_written_the_cap_stays() {
        let dir = audit_dir();
        let audit = Audit::new(dir.join("missing").join("actions.jsonl"));
        let Some((app, owner)) = local_app(audit).await else { return };
        let headers = signed_in_headers(&app).await;
        let (id, _) = someone(&owner, 0).await;
        let err = set(State(app.clone()), headers, Path(id.to_string()), Some(Json(CapBody { cap: Some(5) }))).await.unwrap_err();
        assert_eq!(err.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.1, "audit log failed, nothing changed");
        assert_eq!(cap_of(&owner, id).await, None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
