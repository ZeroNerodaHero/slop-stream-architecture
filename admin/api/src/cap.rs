use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;

use crate::auth::client_ip;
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
    let Some(row) = sqlx::query("SELECT name, groups_cap FROM streamers WHERE id = $1").bind(id).fetch_optional(&app.db).await? else {
        return Err(no_user());
    };
    let name: String = row.get("name");
    let before: Option<i32> = row.get("groups_cap");
    let done = sqlx::query("UPDATE streamers SET groups_cap = $2 WHERE id = $1").bind(id).bind(cap).execute(&app.rw).await?;
    if done.rows_affected() == 0 {
        return Err(no_user());
    }
    let line = json!({
        "at": Utc::now().to_rfc3339(),
        "actor": actor,
        "ip": client_ip(&headers),
        "action": "groups_cap.set",
        "target_id": id,
        "target_name": name,
        "from": before,
        "to": cap,
    });
    if let Err(e) = app.audit.write(&line).await {
        log::error!("audit: could not write {line}: {e}");
    }
    Ok(private(Json(json!({ "groups_cap": cap, "default": app.groups_per_owner })).into_response()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_are_1_to_100_or_null() {
        assert_eq!(clean(None).unwrap(), None);
        assert_eq!(clean(Some(1)).unwrap(), Some(1));
        assert_eq!(clean(Some(100)).unwrap(), Some(100));
        assert!(clean(Some(0)).is_err());
        assert!(clean(Some(101)).is_err());
        assert!(clean(Some(-3)).is_err());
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
}
