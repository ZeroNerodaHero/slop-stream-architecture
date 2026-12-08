use std::collections::BTreeMap;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::search::private;
use crate::{signed_in, App, Refusal};

const MAX_ABOUT_CHARS: usize = 2000;
const MAX_FOLLOWS: i64 = 600;
const MAX_GROUP_CHARS: usize = 64;

pub(crate) fn user_id(raw: &str) -> Result<Uuid, Refusal> {
    Uuid::parse_str(raw.trim()).map_err(|_| Refusal(StatusCode::BAD_REQUEST, "not a user id", "user"))
}

pub(crate) fn group_slug(raw: &str) -> Result<String, Refusal> {
    let g = raw.trim().to_lowercase();
    if g.is_empty() || g.chars().count() > MAX_GROUP_CHARS || g.chars().any(char::is_control) {
        return Err(Refusal(StatusCode::BAD_REQUEST, "not a group name", "group"));
    }
    Ok(g)
}

pub(crate) fn no_user() -> Refusal {
    Refusal(StatusCode::NOT_FOUND, "no such user", "user")
}

fn clip(s: String, n: usize) -> String {
    if s.chars().count() <= n {
        s
    } else {
        s.chars().take(n).collect()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Tie {
    Friend,
    Sent,
    Received,
}

pub(crate) fn tie(they_follow: bool, follows_them: bool) -> Option<Tie> {
    match (they_follow, follows_them) {
        (true, true) => Some(Tie::Friend),
        (true, false) => Some(Tie::Sent),
        (false, true) => Some(Tie::Received),
        (false, false) => None,
    }
}

pub(crate) async fn detail(State(app): State<App>, headers: HeaderMap, Path(id): Path<String>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let id = user_id(&id)?;
    let Some(u) = sqlx::query(
        "SELECT s.id, s.name, s.bio, s.about, s.status, s.offline_note, s.created_at, s.renamed_at, s.offline_at, s.is_test,
                s.chat_mode, s.external_chat,
                (EXTRACT(EPOCH FROM s.avatar_at))::bigint AS avatar,
                (SELECT max(l.last_seen) FROM logins l WHERE l.user_id = s.id) AS last_seen,
                (SELECT j.added_at FROM site_jannies j WHERE j.user_id = s.id) AS janny_since
         FROM streamers s WHERE s.id = $1",
    )
    .bind(id)
    .fetch_optional(&app.db)
    .await?
    else {
        return Err(no_user());
    };

    let oauth: Vec<Value> = sqlx::query("SELECT provider, display_name, email, created_at FROM oauth_identities WHERE user_id = $1 ORDER BY created_at")
        .bind(id)
        .fetch_all(&app.db)
        .await?
        .iter()
        .map(|r| {
            json!({
                "provider": r.get::<String, _>("provider"),
                "display_name": r.get::<Option<String>, _>("display_name"),
                "email": r.get::<Option<String>, _>("email"),
                "linked_at": r.get::<DateTime<Utc>, _>("created_at"),
            })
        })
        .collect();

    let groups: Vec<Value> = sqlx::query(
        "SELECT m.group_name, g.title, g.badge, g.color, m.owner, m.is_primary, m.joined_at,
                COALESCE((SELECT json_agg(json_build_object('id', r.id, 'name', r.name, 'color', r.color) ORDER BY r.name)
                          FROM role_members rm JOIN roles r ON r.id = rm.role_id
                          WHERE rm.user_id = m.user_id AND r.group_name = m.group_name), '[]'::json) AS roles
         FROM memberships m JOIN groups g ON g.name = m.group_name
         WHERE m.user_id = $1
         ORDER BY m.is_primary DESC, m.joined_at",
    )
    .bind(id)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| {
        json!({
            "name": r.get::<String, _>("group_name"),
            "title": r.get::<Option<String>, _>("title"),
            "badge": r.get::<String, _>("badge"),
            "color": r.get::<String, _>("color"),
            "owner": r.get::<bool, _>("owner"),
            "primary": r.get::<bool, _>("is_primary"),
            "joined_at": r.get::<DateTime<Utc>, _>("joined_at"),
            "roles": r.get::<Value, _>("roles"),
        })
    })
    .collect();
    let primary = groups.iter().find(|g| g["primary"] == true).map(|g| g["name"].clone());

    let bans: Vec<Value> = sqlx::query(
        "SELECT b.group_name, b.reason, b.banned_at, by_s.name AS by_name
         FROM bans b LEFT JOIN streamers by_s ON by_s.id = b.by_id
         WHERE b.user_id = $1 ORDER BY b.banned_at DESC",
    )
    .bind(id)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| json!({ "group": r.get::<String, _>("group_name"), "reason": r.get::<String, _>("reason"), "at": r.get::<DateTime<Utc>, _>("banned_at"), "by": r.get::<Option<String>, _>("by_name") }))
    .collect();

    let timeouts: Vec<Value> = sqlx::query("SELECT group_name, until, reason FROM timeouts WHERE user_id = $1 AND until > now() ORDER BY until DESC")
        .bind(id)
        .fetch_all(&app.db)
        .await?
        .iter()
        .map(|r| json!({ "group": r.get::<String, _>("group_name"), "until": r.get::<DateTime<Utc>, _>("until"), "reason": r.get::<String, _>("reason") }))
        .collect();

    let stream_bans: Vec<Value> = sqlx::query(
        "SELECT st.name, sb.reason, sb.banned_at FROM stream_bans sb JOIN streamers st ON st.id = sb.stream_id
         WHERE sb.user_id = $1 ORDER BY sb.banned_at DESC",
    )
    .bind(id)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| json!({ "stream": r.get::<String, _>("name"), "reason": r.get::<String, _>("reason"), "at": r.get::<DateTime<Utc>, _>("banned_at") }))
    .collect();

    let stream_timeouts: Vec<Value> = sqlx::query(
        "SELECT st.name, t.until, t.reason FROM stream_timeouts t JOIN streamers st ON st.id = t.stream_id
         WHERE t.user_id = $1 AND t.until > now() ORDER BY t.until DESC",
    )
    .bind(id)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| json!({ "stream": r.get::<String, _>("name"), "until": r.get::<DateTime<Utc>, _>("until"), "reason": r.get::<String, _>("reason") }))
    .collect();

    let janny_on: Vec<String> = sqlx::query_scalar("SELECT st.name FROM stream_jannies sj JOIN streamers st ON st.id = sj.stream_id WHERE sj.user_id = $1 ORDER BY st.name")
        .bind(id)
        .fetch_all(&app.db)
        .await?;

    let stream = sqlx::query(
        "SELECT count(*) AS sessions, max(started_at) AS last_started, COALESCE(max(peak_viewers), 0) AS peak,
                COALESCE(bool_or(ended_at IS NULL), false) AS live
         FROM stream_sessions WHERE streamer = $1",
    )
    .bind(id)
    .fetch_one(&app.db)
    .await?;
    let destinations: Vec<Value> = sqlx::query("SELECT platform, external_name, enabled FROM stream_destinations WHERE user_id = $1 ORDER BY platform, created_at")
        .bind(id)
        .fetch_all(&app.db)
        .await?
        .iter()
        .map(|r| json!({ "platform": r.get::<String, _>("platform"), "name": r.get::<Option<String>, _>("external_name"), "enabled": r.get::<bool, _>("enabled") }))
        .collect();

    let counts = sqlx::query(
        "SELECT (SELECT count(*) FROM chat_lines WHERE user_id = $1) AS messages,
                (SELECT count(*) FROM dms WHERE from_id = $1) AS dms_sent,
                (SELECT count(*) FROM dms WHERE to_id = $1) AS dms_received,
                (SELECT count(*) FROM follows WHERE followed_id = $1) AS followers,
                (SELECT count(*) FROM follows WHERE follower_id = $1) AS following",
    )
    .bind(id)
    .fetch_one(&app.db)
    .await?;

    let follows = sqlx::query(
        "WITH o AS (SELECT followed_id AS id, followed_at AS at FROM follows WHERE follower_id = $1),
              i AS (SELECT follower_id AS id, followed_at AS at FROM follows WHERE followed_id = $1)
         SELECT s.id, s.name, (EXTRACT(EPOCH FROM s.avatar_at))::bigint AS avatar, o.at AS out_at, i.at AS in_at
         FROM (SELECT id FROM o UNION SELECT id FROM i) ids
         JOIN streamers s ON s.id = ids.id
         LEFT JOIN o ON o.id = s.id
         LEFT JOIN i ON i.id = s.id
         ORDER BY s.name
         LIMIT $2",
    )
    .bind(id)
    .bind(MAX_FOLLOWS)
    .fetch_all(&app.db)
    .await?;
    let mut ties: BTreeMap<&'static str, Vec<Value>> = BTreeMap::from([("friends", vec![]), ("sent", vec![]), ("received", vec![])]);
    for r in &follows {
        let out_at: Option<DateTime<Utc>> = r.get("out_at");
        let in_at: Option<DateTime<Utc>> = r.get("in_at");
        let Some(t) = tie(out_at.is_some(), in_at.is_some()) else { continue };
        let since = out_at.max(in_at);
        let key = match t {
            Tie::Friend => "friends",
            Tie::Sent => "sent",
            Tie::Received => "received",
        };
        ties.entry(key).or_default().push(json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "avatar": r.get::<Option<i64>, _>("avatar"), "since": since }));
    }

    let audit = app.audit.for_target(id).await;

    Ok(private(json!({
        "user": {
            "id": u.get::<Uuid, _>("id"),
            "name": u.get::<String, _>("name"),
            "bio": u.get::<String, _>("bio"),
            "about": clip(u.get::<String, _>("about"), MAX_ABOUT_CHARS),
            "status": u.get::<String, _>("status"),
            "offline_note": u.get::<String, _>("offline_note"),
            "created_at": u.get::<DateTime<Utc>, _>("created_at"),
            "renamed_at": u.get::<Option<DateTime<Utc>>, _>("renamed_at"),
            "offline_at": u.get::<Option<DateTime<Utc>>, _>("offline_at"),
            "last_seen": u.get::<Option<DateTime<Utc>>, _>("last_seen"),
            "test": u.get::<bool, _>("is_test"),
            "chat_mode": u.get::<String, _>("chat_mode"),
            "external_chat": u.get::<String, _>("external_chat"),
            "avatar": u.get::<Option<i64>, _>("avatar"),
            "janny_since": u.get::<Option<DateTime<Utc>>, _>("janny_since"),
        },
        "oauth": oauth,
        "primary": primary,
        "groups": groups,
        "bans": bans,
        "timeouts": timeouts,
        "stream_bans": stream_bans,
        "stream_timeouts": stream_timeouts,
        "janny_on": janny_on,
        "stream": {
            "live": stream.get::<bool, _>("live"),
            "sessions": stream.get::<i64, _>("sessions"),
            "last_started": stream.get::<Option<DateTime<Utc>>, _>("last_started"),
            "peak_viewers": stream.get::<i32, _>("peak"),
            "destinations": destinations,
        },
        "counts": {
            "messages": counts.get::<i64, _>("messages"),
            "dms_sent": counts.get::<i64, _>("dms_sent"),
            "dms_received": counts.get::<i64, _>("dms_received"),
            "followers": counts.get::<i64, _>("followers"),
            "following": counts.get::<i64, _>("following"),
            "groups": groups.len(),
        },
        "friends": ties.remove("friends").unwrap_or_default(),
        "requests_sent": ties.remove("sent").unwrap_or_default(),
        "requests_received": ties.remove("received").unwrap_or_default(),
        "follows_capped": follows.len() as i64 >= MAX_FOLLOWS,
        "audit": audit,
    })))
}

pub(crate) async fn group_roles(State(app): State<App>, headers: HeaderMap, Path(name): Path<String>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let name = group_slug(&name)?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&name).fetch_one(&app.db).await?;
    if !exists {
        return Err(Refusal(StatusCode::NOT_FOUND, "no such group", "group"));
    }
    let roles: Vec<Value> = sqlx::query("SELECT id, name, color FROM roles WHERE group_name = $1 ORDER BY name")
        .bind(&name)
        .fetch_all(&app.db)
        .await?
        .iter()
        .map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "color": r.get::<String, _>("color") }))
        .collect();
    Ok(private(json!({ "group": name, "roles": roles })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_both_ways_make_a_friend_one_way_is_a_request() {
        assert_eq!(tie(true, true), Some(Tie::Friend));
        assert_eq!(tie(true, false), Some(Tie::Sent));
        assert_eq!(tie(false, true), Some(Tie::Received));
        assert_eq!(tie(false, false), None);
    }

    #[test]
    fn ids_and_group_names_are_checked() {
        assert!(user_id("not-a-uuid").is_err());
        assert!(user_id(" 28d3dfdd-434d-4e41-9b7e-1f2a3b4c5d6e ").is_ok());
        assert_eq!(group_slug("  Crew ").unwrap(), "crew");
        assert!(group_slug("").is_err());
        assert!(group_slug(&"x".repeat(65)).is_err());
        assert!(group_slug("a\nb").is_err());
    }
}
