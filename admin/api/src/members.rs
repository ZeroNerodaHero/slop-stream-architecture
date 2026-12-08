use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::audit::Action;
use crate::user::{group_slug, no_user, user_id};
use crate::{auth, signed_in, App, Refusal};

pub(crate) const BOT_GROUP: &str = "bot";
pub(crate) const GROUPS_PER_MEMBER: i64 = 100;
const MEMBERSHIP_LOCK: i32 = 839_202;
const EVENTS_KEY: &str = "events";
const EVENTS_KEEP: usize = 1000;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Member,
    Owner,
    Custom(Uuid),
}

impl Role {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Role, Refusal> {
        match raw.map(str::trim).unwrap_or("member") {
            "" | "member" => Ok(Role::Member),
            "owner" => Ok(Role::Owner),
            other => Uuid::parse_str(other).map(Role::Custom).map_err(|_| Refusal(StatusCode::BAD_REQUEST, "role: member, owner or a role id", "role")),
        }
    }

    fn label(&self) -> String {
        match self {
            Role::Member => "member".into(),
            Role::Owner => "owner".into(),
            Role::Custom(id) => id.to_string(),
        }
    }
}

pub(crate) fn same_site_write(headers: &HeaderMap) -> Result<(), Refusal> {
    let json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
        .unwrap_or(false);
    if !json {
        return Err(Refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, "send json", "json"));
    }
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if site != "same-origin" && site != "none" {
            return Err(Refusal(StatusCode::FORBIDDEN, "cross-site write refused", "same-origin"));
        }
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
        let bare = origin.split_once("://").map(|(_, h)| h).unwrap_or("");
        if host.is_empty() || !bare.eq_ignore_ascii_case(host) {
            return Err(Refusal(StatusCode::FORBIDDEN, "cross-site write refused", "same-origin"));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct AddBody {
    group: String,
    role: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct RemoveBody {
    group: String,
}

fn bad_body(e: JsonRejection) -> Refusal {
    log::info!("admin write body: {e}");
    Refusal(StatusCode::BAD_REQUEST, "send group and role as json", "json")
}

fn audit_failed(e: std::io::Error) -> Refusal {
    log::error!("audit: write: {e}");
    Refusal(StatusCode::SERVICE_UNAVAILABLE, "audit log failed, nothing changed", "retry")
}

async fn lock_user(tx: &mut sqlx::PgConnection, user: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1, hashtext($2::text))").bind(MEMBERSHIP_LOCK).bind(user).execute(&mut *tx).await?;
    Ok(())
}

async fn tell(app: &App, group: &str, what: &str, data: Value) {
    let added: Result<String, redis::RedisError> = redis::cmd("XADD")
        .arg(EVENTS_KEY)
        .arg("MAXLEN")
        .arg("~")
        .arg(EVENTS_KEEP)
        .arg("*")
        .arg("type")
        .arg("group")
        .arg("name")
        .arg(group)
        .arg("what")
        .arg(what)
        .arg("data")
        .arg(data.to_string())
        .query_async(&mut app.redis.clone())
        .await;
    if let Err(e) = added {
        log::warn!("events: xadd: {e}");
    }
}

async fn member_count(app: &App, group: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM memberships WHERE group_name = $1").bind(group).fetch_one(&app.db).await.unwrap_or(0)
}

pub(crate) async fn add(State(app): State<App>, headers: HeaderMap, Path(id): Path<String>, body: Result<Json<AddBody>, JsonRejection>) -> Result<Response, Refusal> {
    let actor = signed_in(&app, &headers).await?;
    same_site_write(&headers)?;
    let user = user_id(&id)?;
    let Json(body) = body.map_err(bad_body)?;
    let group = group_slug(&body.group)?;
    let role = Role::parse(body.role.as_deref())?;
    if group == BOT_GROUP {
        return Err(Refusal(StatusCode::FORBIDDEN, "the bot group is automatic", "group"));
    }

    let mut tx = app.rw.begin().await?;
    lock_user(&mut tx, user).await?;
    let Some(name): Option<String> = sqlx::query_scalar("SELECT name FROM streamers WHERE id = $1").bind(user).fetch_optional(&mut *tx).await? else {
        return Err(no_user());
    };
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&group).fetch_one(&mut *tx).await?;
    if !exists {
        return Err(Refusal(StatusCode::NOT_FOUND, "no such group", "group"));
    }
    let already: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2)")
        .bind(user)
        .bind(&group)
        .fetch_one(&mut *tx)
        .await?;
    if already {
        return Err(Refusal(StatusCode::CONFLICT, "already in that group", "group"));
    }
    let banned: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM bans WHERE user_id = $1 AND group_name = $2)")
        .bind(user)
        .bind(&group)
        .fetch_one(&mut *tx)
        .await?;
    if banned {
        return Err(Refusal(StatusCode::CONFLICT, "banned there, unban first", "group"));
    }
    let held: i64 = sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1").bind(user).fetch_one(&mut *tx).await?;
    if held >= GROUPS_PER_MEMBER {
        return Err(Refusal(StatusCode::CONFLICT, "at the 100 group limit", "group"));
    }
    if let Role::Custom(role_id) = role {
        let ours: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM roles WHERE id = $1 AND group_name = $2)")
            .bind(role_id)
            .bind(&group)
            .fetch_one(&mut *tx)
            .await?;
        if !ours {
            return Err(Refusal(StatusCode::BAD_REQUEST, "that role is not in this group", "role"));
        }
    }
    sqlx::query("INSERT INTO memberships (name, group_name, user_id, owner) VALUES ($1, $2, $3, $4)")
        .bind(&name)
        .bind(&group)
        .bind(user)
        .bind(role == Role::Owner)
        .execute(&mut *tx)
        .await?;
    if let Role::Custom(role_id) = role {
        sqlx::query("INSERT INTO role_members (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING").bind(user).bind(role_id).execute(&mut *tx).await?;
    }
    let ip = auth::client_ip(&headers);
    let label = role.label();
    app.audit
        .write(&Action { actor: &actor, ip: &ip, action: "group.add", target_id: user, target_name: &name, group: &group, role: &label })
        .await
        .map_err(audit_failed)?;
    tx.commit().await?;

    let row: Option<(Option<i64>, i64)> = sqlx::query_as(
        "SELECT (EXTRACT(EPOCH FROM st.avatar_at))::bigint, (EXTRACT(EPOCH FROM m.joined_at))::bigint
         FROM memberships m JOIN streamers st ON st.id = m.user_id WHERE m.user_id = $1 AND m.group_name = $2",
    )
    .bind(user)
    .bind(&group)
    .fetch_optional(&app.db)
    .await
    .unwrap_or(None);
    let (avatar, joined) = row.unwrap_or((None, 0));
    let members = member_count(&app, &group).await;
    tell(&app, &group, "joined", json!({ "who": name, "avatar": avatar, "joined": joined, "members": members })).await;
    Ok(crate::private(StatusCode::NO_CONTENT.into_response()))
}

pub(crate) async fn remove(State(app): State<App>, headers: HeaderMap, Path(id): Path<String>, body: Result<Json<RemoveBody>, JsonRejection>) -> Result<Response, Refusal> {
    let actor = signed_in(&app, &headers).await?;
    same_site_write(&headers)?;
    let user = user_id(&id)?;
    let Json(body) = body.map_err(bad_body)?;
    let group = group_slug(&body.group)?;
    if group == BOT_GROUP {
        return Err(Refusal(StatusCode::FORBIDDEN, "the bot group is automatic", "group"));
    }

    let mut tx = app.rw.begin().await?;
    lock_user(&mut tx, user).await?;
    let Some(name): Option<String> = sqlx::query_scalar("SELECT name FROM streamers WHERE id = $1").bind(user).fetch_optional(&mut *tx).await? else {
        return Err(no_user());
    };
    let Some(owner): Option<bool> = sqlx::query_scalar("SELECT owner FROM memberships WHERE user_id = $1 AND group_name = $2")
        .bind(user)
        .bind(&group)
        .fetch_optional(&mut *tx)
        .await?
    else {
        return Err(Refusal(StatusCode::NOT_FOUND, "not in that group", "group"));
    };
    let (members, owners): (i64, i64) = sqlx::query_as("SELECT count(*), count(*) FILTER (WHERE owner) FROM memberships WHERE group_name = $1")
        .bind(&group)
        .fetch_one(&mut *tx)
        .await?;
    if members <= 1 {
        return Err(Refusal(StatusCode::CONFLICT, "last member, the group would empty", "group"));
    }
    if owner && owners <= 1 {
        return Err(Refusal(StatusCode::CONFLICT, "a group keeps one owner", "group"));
    }
    sqlx::query("DELETE FROM role_members WHERE user_id = $1 AND role_id IN (SELECT id FROM roles WHERE group_name = $2)")
        .bind(user)
        .bind(&group)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM memberships WHERE user_id = $1 AND group_name = $2").bind(user).bind(&group).execute(&mut *tx).await?;
    let ip = auth::client_ip(&headers);
    let label = if owner { "owner" } else { "member" };
    app.audit
        .write(&Action { actor: &actor, ip: &ip, action: "group.remove", target_id: user, target_name: &name, group: &group, role: label })
        .await
        .map_err(audit_failed)?;
    tx.commit().await?;

    let members = member_count(&app, &group).await;
    tell(&app, &group, "left", json!({ "who": name, "by": "kick", "members": members })).await;
    Ok(crate::private(StatusCode::NO_CONTENT.into_response()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn roles_parse() {
        assert_eq!(Role::parse(None).unwrap(), Role::Member);
        assert_eq!(Role::parse(Some(" owner ")).unwrap(), Role::Owner);
        let id = Uuid::from_u128(rand::random());
        assert_eq!(Role::parse(Some(&id.to_string())).unwrap(), Role::Custom(id));
        assert!(Role::parse(Some("admin")).is_err());
    }

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, HeaderValue::from_static(v));
        }
        h
    }

    #[test]
    fn writes_need_json_from_the_same_site() {
        let host = ("host", "admin.nodentity.xyz");
        assert!(same_site_write(&headers(&[host, ("content-type", "application/json")])).is_ok());
        assert!(same_site_write(&headers(&[host, ("content-type", "application/json; charset=utf-8"), ("origin", "https://admin.nodentity.xyz"), ("sec-fetch-site", "same-origin")])).is_ok());
        assert_eq!(same_site_write(&headers(&[host])).unwrap_err().0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(same_site_write(&headers(&[host, ("content-type", "text/plain")])).unwrap_err().0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(same_site_write(&headers(&[host, ("content-type", "application/json"), ("origin", "https://evil.example")])).unwrap_err().0, StatusCode::FORBIDDEN);
        assert_eq!(same_site_write(&headers(&[host, ("content-type", "application/json"), ("sec-fetch-site", "cross-site")])).unwrap_err().0, StatusCode::FORBIDDEN);
        assert_eq!(same_site_write(&headers(&[host, ("content-type", "application/json"), ("sec-fetch-site", "same-site")])).unwrap_err().0, StatusCode::FORBIDDEN);
    }
}
