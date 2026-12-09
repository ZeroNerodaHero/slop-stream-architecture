use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{signed_in, App, Refusal};

pub(crate) const PAGE: i64 = 25;
const MAX_QUERY_CHARS: usize = 100;
const MAX_PAGE: i64 = 400;

#[derive(Deserialize)]
pub(crate) struct SearchQuery {
    q: Option<String>,
    page: Option<i64>,
}

pub(crate) struct Search {
    pub(crate) exact: String,
    pub(crate) like: String,
    pub(crate) page: i64,
}

pub(crate) fn search_from(q: SearchQuery) -> Result<Search, Refusal> {
    let exact = q.q.unwrap_or_default().trim().to_lowercase();
    if exact.chars().count() > MAX_QUERY_CHARS || exact.chars().any(char::is_control) {
        return Err(Refusal(StatusCode::BAD_REQUEST, "search too long", "search"));
    }
    let page = q.page.unwrap_or(1).clamp(1, MAX_PAGE);
    let escaped: String = exact.chars().flat_map(|c| if matches!(c, '%' | '_' | '\\') { vec!['\\', c] } else { vec![c] }).collect();
    Ok(Search { like: format!("%{escaped}%"), exact, page })
}

pub(crate) fn private(v: serde_json::Value) -> Response {
    let mut res = Json(v).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    res
}

type UserRow = (Uuid, String, DateTime<Utc>, bool, bool, Vec<String>, Option<DateTime<Utc>>, Option<i64>);

pub(crate) async fn users(State(app): State<App>, headers: HeaderMap, Query(q): Query<SearchQuery>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let s = search_from(q)?;
    let rows: Vec<UserRow> = sqlx::query_as(
        "SELECT s.id, s.name, s.created_at, s.is_test,
            EXISTS (SELECT 1 FROM site_jannies j WHERE j.user_id = s.id),
            COALESCE((SELECT array_agg(DISTINCT o.provider ORDER BY o.provider) FROM oauth_identities o WHERE o.user_id = s.id), '{}'::text[]),
            (SELECT max(l.last_seen) FROM logins l WHERE l.user_id = s.id),
            (EXTRACT(EPOCH FROM s.avatar_at))::bigint
         FROM streamers s
         WHERE $1 = ''
            OR s.name ILIKE $2
            OR s.id::text = $1
            OR EXISTS (SELECT 1 FROM oauth_identities o WHERE o.user_id = s.id AND o.email ILIKE $2)
         ORDER BY (s.name = $1) DESC, s.created_at DESC, s.id
         LIMIT $3 OFFSET $4",
    )
    .bind(&s.exact)
    .bind(&s.like)
    .bind(PAGE + 1)
    .bind((s.page - 1) * PAGE)
    .fetch_all(&app.db)
    .await?;
    let more = rows.len() as i64 > PAGE;
    let rows: Vec<UserRow> = rows.into_iter().take(PAGE as usize).collect();
    let names: Vec<String> = rows.iter().map(|r| r.1.clone()).collect();
    let seen = crate::site::latest_seen(&app.redis, &names).await?;
    let now = crate::site::now_ms();
    let list: Vec<_> = rows
        .into_iter()
        .map(|(id, name, created_at, is_test, janny, providers, last_login, avatar)| {
            let here_at = seen.get(&name).copied();
            let here = crate::site::is_here(here_at, now);
            let last_active = last_active(last_login, here_at);
            json!({ "id": id, "name": name, "created_at": created_at, "test": is_test, "janny": janny, "providers": providers, "last_active": last_active, "here": here, "avatar": avatar })
        })
        .collect();
    Ok(private(json!({ "rows": list, "page": s.page, "more": more })))
}

pub(crate) fn last_active(last_login: Option<DateTime<Utc>>, here_ms: Option<i64>) -> Option<DateTime<Utc>> {
    let here = here_ms.and_then(DateTime::<Utc>::from_timestamp_millis);
    last_login.max(here)
}

type GroupRow = (String, Option<String>, Option<i32>, String, String, DateTime<Utc>, bool, bool, i64, Vec<String>, Option<i64>);

pub(crate) async fn groups(State(app): State<App>, headers: HeaderMap, Query(q): Query<SearchQuery>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let s = search_from(q)?;
    let rows: Vec<GroupRow> = sqlx::query_as(
        "SELECT g.name, g.title, g.tag, g.badge, g.color, g.created_at, g.public, g.adult_content,
            (SELECT count(*) FROM memberships m WHERE m.group_name = g.name),
            COALESCE((SELECT array_agg(u.name ORDER BY m.joined_at) FROM memberships m JOIN streamers u ON u.id = m.user_id WHERE m.group_name = g.name AND m.owner), '{}'::text[]),
            (EXTRACT(EPOCH FROM g.icon_at))::bigint
         FROM groups g
         WHERE $1 = ''
            OR g.name ILIKE $2
            OR g.title ILIKE $2
            OR g.badge ILIKE $2
            OR g.tag::text = $1
            OR EXISTS (SELECT 1 FROM memberships m JOIN streamers u ON u.id = m.user_id WHERE m.group_name = g.name AND m.owner AND u.name = $1)
         ORDER BY (g.name = $1) DESC, g.created_at DESC, g.name
         LIMIT $3 OFFSET $4",
    )
    .bind(&s.exact)
    .bind(&s.like)
    .bind(PAGE + 1)
    .bind((s.page - 1) * PAGE)
    .fetch_all(&app.db)
    .await?;
    let more = rows.len() as i64 > PAGE;
    let list: Vec<_> = rows
        .into_iter()
        .take(PAGE as usize)
        .map(|(name, title, tag, badge, color, created_at, public, adult, members, owners, icon)| {
            json!({ "name": name, "title": title, "tag": tag, "badge": badge, "color": color, "created_at": created_at, "public": public, "adult": adult, "members": members, "owners": owners, "icon": icon })
        })
        .collect();
    Ok(private(json!({ "rows": list, "page": s.page, "more": more })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_search_escapes_like_wildcards() {
        let s = search_from(SearchQuery { q: Some(" Bi%l_l\\ ".into()), page: None }).unwrap();
        assert_eq!(s.exact, "bi%l_l\\");
        assert_eq!(s.like, "%bi\\%l\\_l\\\\%");
        assert_eq!(s.page, 1);
    }

    #[test]
    fn last_active_is_the_later_of_login_and_presence() {
        let login = DateTime::<Utc>::from_timestamp(1_000, 0);
        assert_eq!(last_active(login, Some(2_000_000)), DateTime::<Utc>::from_timestamp(2_000, 0));
        assert_eq!(last_active(login, Some(500_000)), login);
        assert_eq!(last_active(None, Some(2_000_000)), DateTime::<Utc>::from_timestamp(2_000, 0));
        assert_eq!(last_active(None, None), None);
    }

    #[test]
    fn pages_stay_in_range() {
        assert_eq!(search_from(SearchQuery { q: None, page: Some(0) }).unwrap().page, 1);
        assert_eq!(search_from(SearchQuery { q: None, page: Some(10_000) }).unwrap().page, MAX_PAGE);
        assert!(search_from(SearchQuery { q: Some("x".repeat(101)), page: None }).is_err());
    }
}
