use std::collections::{BTreeMap, HashSet};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::search::private;
use crate::{signed_in, App, Refusal};

const MAX_SLUG_CHARS: usize = 64;
const MAX_MEMBERS: i64 = 200;
const MAX_EMOTES: i64 = 100;
const MAX_CHANNELS: i64 = 100;
pub(crate) const KEEP_LINES: i64 = 500;
const DAY_MS: i64 = 86_400_000;
const WEEK_MS: i64 = 7 * DAY_MS;

pub(crate) fn line_ms(id: &str) -> Option<i64> {
    id.split('-').next()?.parse().ok()
}

fn uid_of(fields: &[String]) -> Option<&str> {
    fields.chunks(2).find(|kv| kv.len() == 2 && kv[0] == "uid").map(|kv| kv[1].as_str()).filter(|u| !u.is_empty())
}

#[derive(Default)]
struct Tally {
    lines: usize,
    day: usize,
    week: usize,
    posters: HashSet<String>,
    last: Option<i64>,
    capped: bool,
}

impl Tally {
    fn add(&mut self, now: i64, lines: &[(i64, Option<&str>)], capped: bool) {
        self.lines += lines.len();
        self.capped |= capped;
        for &(at, uid) in lines {
            self.last = self.last.max(Some(at));
            if now - at <= DAY_MS {
                self.day += 1;
            }
            if now - at <= WEEK_MS {
                self.week += 1;
                if let Some(u) = uid {
                    self.posters.insert(u.to_owned());
                }
            }
        }
    }
}

pub(crate) fn slug(raw: &str) -> Result<String, Refusal> {
    let g = raw.trim().to_lowercase();
    if g.is_empty() || g.chars().count() > MAX_SLUG_CHARS || g.chars().any(char::is_control) || g.contains('/') {
        return Err(Refusal(StatusCode::BAD_REQUEST, "not a group name", "group"));
    }
    Ok(g)
}

pub(crate) async fn detail(State(app): State<App>, headers: HeaderMap, Path(name): Path<String>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let name = slug(&name)?;
    let Some(g) = sqlx::query(
        "SELECT g.name, g.title, g.tag, g.badge, g.color, g.created_at, g.public, g.adult_content, g.tab_title,
                (EXTRACT(EPOCH FROM g.icon_at))::bigint AS icon
         FROM groups g WHERE g.name = $1",
    )
    .bind(&name)
    .fetch_optional(&app.db)
    .await?
    else {
        return Err(Refusal(StatusCode::NOT_FOUND, "no such group", "group"));
    };

    let channel_rows = sqlx::query("SELECT name, kind, created_at FROM channels WHERE server = $1 ORDER BY kind, position, name LIMIT $2")
        .bind(&name)
        .bind(MAX_CHANNELS)
        .fetch_all(&app.db)
        .await?;
    let text: Vec<String> = channel_rows.iter().filter(|r| r.get::<String, _>("kind") == "text").map(|r| r.get::<String, _>("name")).collect();
    let mut pipe = redis::pipe();
    for c in &text {
        pipe.cmd("XRANGE").arg(format!("chat:{name}/{c}")).arg("-").arg("+").arg("COUNT").arg(KEEP_LINES);
    }
    let mut redis = app.redis.clone();
    let kept: Vec<Vec<(String, Vec<String>)>> = if text.is_empty() { vec![] } else { pipe.query_async(&mut redis).await? };
    let now = Utc::now().timestamp_millis();
    let mut tally = Tally::default();
    let mut per: BTreeMap<String, (usize, Option<i64>)> = BTreeMap::new();
    for (c, lines) in text.iter().zip(&kept) {
        let at: Vec<(i64, Option<&str>)> = lines.iter().filter_map(|(id, fields)| Some((line_ms(id)?, uid_of(fields)))).collect();
        per.insert(c.clone(), (lines.len(), at.iter().map(|a| a.0).max()));
        tally.add(now, &at, lines.len() >= KEEP_LINES as usize);
    }
    let channels: Vec<Value> = channel_rows
        .iter()
        .map(|r| {
            let n = r.get::<String, _>("name");
            let (messages, last) = per.get(&n).copied().unwrap_or((0, None));
            json!({
                "name": n,
                "kind": r.get::<String, _>("kind"),
                "created_at": r.get::<DateTime<Utc>, _>("created_at"),
                "messages": messages,
                "last_at": last.and_then(DateTime::from_timestamp_millis),
            })
        })
        .collect();
    let text_channels = text.len();

    let counts = sqlx::query(
        "SELECT (SELECT count(*) FROM memberships WHERE group_name = $1) AS members,
                (SELECT count(*) FROM memberships WHERE group_name = $1 AND owner) AS owners,
                (SELECT count(*) FROM memberships WHERE group_name = $1 AND is_primary) AS primaries,
                (SELECT count(*) FROM memberships WHERE group_name = $1 AND joined_at > now() - interval '7 days') AS joined_week,
                (SELECT count(*) FROM group_emotes WHERE group_name = $1) AS emotes,
                (SELECT count(*) FROM bans WHERE group_name = $1) AS bans,
                (SELECT count(*) FROM timeouts WHERE group_name = $1 AND until > now()) AS timeouts",
    )
    .bind(&name)
    .fetch_one(&app.db)
    .await?;

    let members: Vec<Value> = sqlx::query(
        "SELECT s.id, s.name, (EXTRACT(EPOCH FROM s.avatar_at))::bigint AS avatar, m.owner, m.is_primary, m.joined_at,
                COALESCE((SELECT json_agg(json_build_object('id', r.id, 'name', r.name, 'color', r.color) ORDER BY r.name)
                          FROM role_members rm JOIN roles r ON r.id = rm.role_id
                          WHERE rm.user_id = m.user_id AND r.group_name = m.group_name), '[]'::json) AS roles
         FROM memberships m JOIN streamers s ON s.id = m.user_id
         WHERE m.group_name = $1
         ORDER BY m.owner DESC, m.joined_at, s.name
         LIMIT $2",
    )
    .bind(&name)
    .bind(MAX_MEMBERS)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| {
        json!({
            "id": r.get::<Uuid, _>("id"),
            "name": r.get::<String, _>("name"),
            "avatar": r.get::<Option<i64>, _>("avatar"),
            "owner": r.get::<bool, _>("owner"),
            "primary": r.get::<bool, _>("is_primary"),
            "joined_at": r.get::<DateTime<Utc>, _>("joined_at"),
            "roles": r.get::<Value, _>("roles"),
        })
    })
    .collect();
    let owners: Vec<Value> = members.iter().filter(|m| m["owner"] == true).map(|m| json!({ "id": m["id"], "name": m["name"], "avatar": m["avatar"] })).collect();

    let roles: Vec<Value> = sqlx::query(
        "SELECT r.id, r.name, r.color, (SELECT count(*) FROM role_members rm WHERE rm.role_id = r.id) AS members
         FROM roles r WHERE r.group_name = $1 ORDER BY r.name",
    )
    .bind(&name)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "color": r.get::<String, _>("color"), "members": r.get::<i64, _>("members") }))
    .collect();

    let emotes: Vec<Value> = sqlx::query(
        "SELECT e.id, e.name, e.created_at, s.name AS by_name
         FROM group_emotes e LEFT JOIN streamers s ON s.id = e.created_by
         WHERE e.group_name = $1 ORDER BY e.name LIMIT $2",
    )
    .bind(&name)
    .bind(MAX_EMOTES)
    .fetch_all(&app.db)
    .await?
    .iter()
    .map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "created_at": r.get::<DateTime<Utc>, _>("created_at"), "by": r.get::<Option<String>, _>("by_name") }))
    .collect();

    let member_count = counts.get::<i64, _>("members");
    Ok(private(json!({
        "group": {
            "name": g.get::<String, _>("name"),
            "title": g.get::<Option<String>, _>("title"),
            "tag": g.get::<Option<i32>, _>("tag"),
            "badge": g.get::<String, _>("badge"),
            "color": g.get::<String, _>("color"),
            "created_at": g.get::<DateTime<Utc>, _>("created_at"),
            "public": g.get::<bool, _>("public"),
            "adult": g.get::<bool, _>("adult_content"),
            "tab_title": g.get::<Option<String>, _>("tab_title"),
            "icon": g.get::<Option<i64>, _>("icon"),
        },
        "owners": owners,
        "counts": {
            "members": member_count,
            "owners": counts.get::<i64, _>("owners"),
            "primaries": counts.get::<i64, _>("primaries"),
            "joined_week": counts.get::<i64, _>("joined_week"),
            "text_channels": text_channels,
            "voice_channels": channel_rows.len() - text_channels,
            "messages": tally.lines,
            "messages_day": tally.day,
            "messages_week": tally.week,
            "posters_week": tally.posters.len(),
            "emotes": counts.get::<i64, _>("emotes"),
            "roles": roles.len(),
            "bans": counts.get::<i64, _>("bans"),
            "timeouts": counts.get::<i64, _>("timeouts"),
        },
        "last_message": tally.last.and_then(DateTime::from_timestamp_millis),
        "messages_capped": tally.capped,
        "members": members,
        "members_capped": member_count > MAX_MEMBERS,
        "channels": channels,
        "roles": roles,
        "emotes": emotes,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_names_are_checked() {
        assert_eq!(slug("  T4T-7236 ").unwrap(), "t4t-7236");
        assert!(slug("").is_err());
        assert!(slug(&"x".repeat(65)).is_err());
        assert!(slug("a\nb").is_err());
        assert!(slug("a/b").is_err());
    }

    #[test]
    fn kept_lines_count_by_age_and_poster() {
        let now = 10 * WEEK_MS;
        let mut t = Tally::default();
        t.add(now, &[(now - 1000, Some("a")), (now - 2 * DAY_MS, Some("b")), (now - 2 * DAY_MS, Some("a")), (now - 2 * WEEK_MS, Some("c")), (now - 5, None)], false);
        assert_eq!((t.lines, t.day, t.week, t.posters.len(), t.last), (5, 2, 4, 2, Some(now - 5)));
        assert!(!t.capped);
        t.add(now, &[], true);
        assert!(t.capped);
    }

    #[test]
    fn stream_ids_and_uids_are_read() {
        assert_eq!(line_ms("1796634589128-0"), Some(1796634589128));
        assert_eq!(line_ms("x"), None);
        let f: Vec<String> = ["from", "a", "uid", "u1", "text", "uid"].map(String::from).to_vec();
        assert_eq!(uid_of(&f), Some("u1"));
        assert_eq!(uid_of(&["uid".to_string(), String::new()]), None);
    }
}
