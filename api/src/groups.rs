use std::collections::HashMap;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use redis::streams::StreamRangeReply;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::Me;
use crate::chat::{clean_text, line_from, room_key, with_faces, Line};
use crate::notify;
use crate::presence;
use crate::{valid_name, ApiError, ApiResult, AppState};

pub(crate) const BOT_GROUP: &str = "bot";
const JOIN_SEGMENT: &str = "join";

fn reserved_group(name: &str) -> bool {
    name == BOT_GROUP || name == JOIN_SEGMENT
}
const MAX_BADGE_CHARS: usize = 12;
const MAX_ABOUT_CHARS: usize = 200;
pub(crate) const MAX_TAB_TITLE_CHARS: usize = 60;
pub(crate) const RENAME_DAYS: i32 = 180;
pub(crate) const GROUPS_PER_MEMBER: i64 = 100;
const MEMBERSHIP_LOCK: i32 = 839_202;
const SLUG_LOCK: i64 = 839_203;
pub(crate) const DEFAULT_GROUPS_PER_OWNER: i64 = 2;
const TEXT_CHANNELS_PER_SERVER: i64 = 20;
const VOICE_CHANNELS_PER_SERVER: i64 = 4;
const MESSAGES_PER_CHANNEL: usize = 100;
pub(crate) const GENERAL: &str = "general";
const VOICE_CHANNEL: &str = "voice";
const CHANNEL_KINDS: [&str; 2] = ["text", "voice"];
const RESERVED_CHANNELS: &[&str] = &["before", "search", "by", "around"];
const MAX_CHANNEL_COOLDOWN_SECS: i32 = 3600;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Badge {
    pub(crate) name: String,
    pub(crate) badge: String,
    pub(crate) color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) icon: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) about: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) members: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) banner: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) text_color: Option<String>,
}

type BadgeRow = (String, String, String, Option<i64>, String, i64, Option<i64>, Option<String>, Option<String>);

const BADGE_COLUMNS: &str = "g.name, g.badge, g.color, (EXTRACT(EPOCH FROM g.icon_at))::bigint, g.about,
        (SELECT count(*) FROM memberships c WHERE c.group_name = g.name),
        (EXTRACT(EPOCH FROM g.banner_at))::bigint, g.title, g.text_color";

pub(crate) const BADGE_GROUP: &str = "SELECT p.group_name FROM memberships p JOIN groups pg ON pg.name = p.group_name
     WHERE p.user_id = $1 AND NOT pg.adult_content
     ORDER BY p.is_primary DESC, p.joined_at LIMIT 1";

impl From<BadgeRow> for Badge {
    fn from((name, badge, color, icon, about, members, banner, title, text_color): BadgeRow) -> Self {
        let about = Some(about).filter(|a| !a.is_empty());
        let title = title.filter(|t| !t.is_empty());
        Badge { name, badge, color, icon, about, members: Some(members), banner, title, text_color }
    }
}

pub(crate) async fn badges_of(db: &PgPool, user: Option<Uuid>, bot: bool) -> Result<Vec<Badge>, sqlx::Error> {
    let rows: Vec<BadgeRow> = sqlx::query_as(&format!(
        "SELECT {BADGE_COLUMNS} FROM groups g
         LEFT JOIN memberships m ON m.group_name = g.name AND m.user_id = $1
         WHERE (g.name = $2 AND $3)
            OR g.name = ({BADGE_GROUP})
         ORDER BY g.name = $2 DESC"
    ))
    .bind(user)
    .bind(BOT_GROUP)
    .bind(bot)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(Badge::from).collect())
}

pub(crate) async fn badge_of(db: &PgPool, name: &str) -> Result<Option<Badge>, sqlx::Error> {
    Ok(badges_by_name(db, &[name.to_owned()]).await?.remove(name))
}

pub(crate) async fn badges_by_name(db: &PgPool, names: &[String]) -> Result<HashMap<String, Badge>, sqlx::Error> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(String, String, String, String, Option<i64>, String, i64, Option<i64>, Option<String>, Option<String>)> = sqlx::query_as(&format!(
        "SELECT DISTINCT ON (st.name) st.name, {BADGE_COLUMNS} FROM streamers st
         JOIN memberships m ON m.user_id = st.id
         JOIN groups g ON g.name = m.group_name
         WHERE st.name = ANY($1) AND st.password_hash IS NOT NULL AND NOT g.adult_content
         ORDER BY st.name, m.is_primary DESC, m.joined_at"
    ))
    .bind(names)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(who, name, badge, color, icon, about, members, banner, title, text_color)| (who, Badge::from((name, badge, color, icon, about, members, banner, title, text_color))))
        .collect())
}

pub(crate) async fn badges_named(db: &PgPool, names: &[String]) -> Result<Vec<Badge>, sqlx::Error> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<BadgeRow> = sqlx::query_as(&format!("SELECT {BADGE_COLUMNS} FROM groups g WHERE g.name = ANY($1)")).bind(names).fetch_all(db).await?;
    Ok(rows.into_iter().map(Badge::from).collect())
}

fn not_logged_in() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "not logged in")
}

fn no_such_group() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such group")
}

pub(crate) fn group_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim().to_lowercase();
    if valid_name(&name) {
        Ok(name)
    } else {
        Err(ApiError::bad_name())
    }
}

fn tagged(title: &str, tag: i32) -> String {
    let suffix = format!("-{tag:04}");
    let keep = 32usize.saturating_sub(suffix.len());
    let head: String = title.chars().take(keep).collect();
    format!("{head}{suffix}")
}

fn random_tag() -> i32 {
    let mut buf = [0u8; 2];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut buf);
    i32::from(u16::from_le_bytes(buf) % 10_000)
}

fn clean_badge(raw: &str) -> Result<String, ApiError> {
    let badge: String = clean_text(raw).split_whitespace().collect::<Vec<_>>().join(" ");
    if (1..=MAX_BADGE_CHARS).contains(&badge.chars().count()) {
        Ok(badge)
    } else {
        Err(ApiError::new(StatusCode::BAD_REQUEST, "badge: 1 to 12 characters"))
    }
}

pub(crate) fn clean_color(raw: &str) -> Result<String, ApiError> {
    let color = raw.trim().to_lowercase();
    let hex = color.strip_prefix('#').unwrap_or("");
    if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(color)
    } else {
        Err(ApiError::new(StatusCode::BAD_REQUEST, "color: #rrggbb"))
    }
}

pub(crate) fn clean_text_color(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    match raw.map(str::trim) {
        None | Some("" | "auto") => Ok(None),
        Some(hex) => clean_color(hex).map(Some).map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "text color: #rrggbb or auto")),
    }
}

pub(crate) fn clean_about(raw: &str) -> String {
    clean_text(raw).chars().take(MAX_ABOUT_CHARS).collect()
}

pub(crate) fn clean_tab_title(raw: &str) -> Result<Option<String>, ApiError> {
    let title = clean_text(raw).split_whitespace().collect::<Vec<_>>().join(" ");
    match title.chars().count() {
        0 => Ok(None),
        n if n <= MAX_TAB_TITLE_CHARS => Ok(Some(title)),
        _ => Err(ApiError::new(StatusCode::BAD_REQUEST, format!("tab title: {MAX_TAB_TITLE_CHARS} characters at most"))),
    }
}

fn shown_title(name: &str, title: Option<&str>) -> String {
    match title.filter(|t| !t.is_empty()) {
        Some(t) => t.to_string(),
        None => {
            let bare = name.trim_end_matches(|c: char| c.is_ascii_digit());
            match bare.strip_suffix('-') {
                Some(head) if !head.is_empty() && bare.len() < name.len() => head.to_string(),
                _ => name.to_string(),
            }
        }
    }
}

fn rename_wait(days: i64) -> ApiError {
    ApiError::new(StatusCode::CONFLICT, format!("rename in {days}d")).code("rename_cooldown")
}

pub(crate) struct Renamed {
    pub(crate) title: String,
    pub(crate) renamed_at: Option<i64>,
    pub(crate) slug: String,
}

pub(crate) fn slug_for(title: &str, tag: Option<i32>) -> String {
    match tag {
        Some(tag) => tagged(title, tag),
        None => title.to_string(),
    }
}

async fn lock_slugs(tx: &mut sqlx::PgConnection) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(SLUG_LOCK).execute(&mut *tx).await.map(|_| ())
}

pub(crate) async fn key_of(db: &PgPool, slug: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT name FROM groups WHERE name = $1 UNION ALL SELECT group_name FROM group_slugs WHERE slug = $1 LIMIT 1").bind(slug).fetch_optional(db).await
}

pub(crate) async fn alias_of(db: &PgPool, slug: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT group_name FROM group_slugs WHERE slug = $1 AND group_name <> $1").bind(slug).fetch_optional(db).await
}

pub(crate) async fn slug_of(db: &PgPool, group: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT COALESCE(slug, name) FROM groups WHERE name = $1").bind(group).fetch_optional(db).await
}

pub(crate) fn group_segment(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("/api/groups/")?;
    let (slug, tail) = rest.find('/').map_or((rest, ""), |i| rest.split_at(i));
    (valid_name(slug) && !reserved_group(slug)).then_some((slug, tail))
}

pub(crate) async fn alias_paths(State(s): State<AppState>, mut req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    if let Some((slug, tail)) = group_segment(req.uri().path()) {
        if let Ok(Some(key)) = alias_of(&s.db, slug).await {
            let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
            if let Ok(uri) = format!("/api/groups/{key}{tail}{query}").parse() {
                *req.uri_mut() = uri;
            }
        }
    }
    next.run(req).await
}

pub(crate) async fn rename_group(db: &PgPool, group: &str, raw: &str) -> Result<Renamed, ApiError> {
    let title = group_name(raw)?;
    if reserved_group(&title) {
        return Err(ApiError::new(StatusCode::CONFLICT, "name taken"));
    }
    let mut tx = db.begin().await?;
    lock_slugs(&mut tx).await?;
    let (now, tag, slug, at, wait): (Option<String>, Option<i32>, String, Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT title, tag, COALESCE(slug, name), (EXTRACT(EPOCH FROM renamed_at))::bigint,
                CASE WHEN renamed_at > now() - make_interval(days => $2)
                     THEN GREATEST(1, ceil(EXTRACT(EPOCH FROM (renamed_at + make_interval(days => $2) - now())) / 86400))::bigint END
         FROM groups WHERE name = $1 FOR UPDATE",
    )
    .bind(group)
    .bind(RENAME_DAYS)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(no_such_group)?;
    if shown_title(group, now.as_deref()) == title {
        return Ok(Renamed { title, renamed_at: at, slug });
    }
    if let Some(days) = wait {
        return Err(rename_wait(days));
    }
    let next = slug_for(&title, tag);
    if next != group {
        let taken: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1) OR EXISTS (SELECT 1 FROM group_slugs WHERE slug = $1 AND group_name <> $2)",
        )
        .bind(&next)
        .bind(group)
        .fetch_one(&mut *tx)
        .await?;
        if taken || reserved_group(&next) {
            return Err(ApiError::new(StatusCode::CONFLICT, "name taken"));
        }
        sqlx::query("INSERT INTO group_slugs (slug, group_name) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING").bind(&next).bind(group).execute(&mut *tx).await?;
    }
    let at: i64 = sqlx::query_scalar("UPDATE groups SET title = $2, renamed_at = now(), slug = NULLIF($3, name) WHERE name = $1 RETURNING (EXTRACT(EPOCH FROM renamed_at))::bigint")
        .bind(group)
        .bind(&title)
        .bind(&next)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Renamed { title, renamed_at: Some(at), slug: next })
}

async fn held_memberships(tx: &mut sqlx::PgConnection, user: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1, hashtext($2::text))").bind(MEMBERSHIP_LOCK).bind(user).execute(&mut *tx).await?;
    sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1").bind(user).fetch_one(&mut *tx).await
}

fn too_many_groups() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, format!("you can be in up to {GROUPS_PER_MEMBER} groups")).code("group_limit")
}

pub(crate) async fn add_member(db: &PgPool, user: Uuid, name: &str, group: &str) -> Result<bool, ApiError> {
    let mut tx = db.begin().await?;
    let held = held_memberships(&mut tx, user).await?;
    let already: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2)")
        .bind(user)
        .bind(group)
        .fetch_one(&mut *tx)
        .await?;
    if already {
        return Ok(false);
    }
    if held >= GROUPS_PER_MEMBER {
        return Err(too_many_groups());
    }
    let done = sqlx::query("INSERT INTO memberships (name, group_name, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
        .bind(name)
        .bind(group)
        .bind(user)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(done.rows_affected() > 0)
}

pub(crate) async fn drop_member(db: &PgPool, user: Uuid, group: &str) -> Result<(bool, Option<i64>), sqlx::Error> {
    crate::shield_groups::remove(db, user, group).await
}

pub(crate) async fn set_favorite(db: &PgPool, user: Uuid, group: &str, on: bool) -> Result<(), ApiError> {
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(group).fetch_one(db).await?;
    if !exists {
        return Err(no_such_group());
    }
    if !member(db, user, group).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join it first"));
    }
    if on {
        sqlx::query(
            "INSERT INTO user_group_favorites (user_id, group_name)
             SELECT user_id, group_name FROM memberships WHERE user_id = $1 AND group_name = $2
             ON CONFLICT DO NOTHING",
        )
        .bind(user)
        .bind(group)
        .execute(db)
        .await?;
    } else {
        sqlx::query("DELETE FROM user_group_favorites WHERE user_id = $1 AND group_name = $2").bind(user).bind(group).execute(db).await?;
    }
    Ok(())
}

async fn favorite(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    set_favorite(&s.db, me.id, &group, true).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn unfavorite(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    set_favorite(&s.db, me.id, &group, false).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn groups_per_owner_from_env() -> i64 {
    groups_per_owner_from(std::env::var("GROUPS_PER_OWNER").ok().as_deref())
}

fn groups_per_owner_from(raw: Option<&str>) -> i64 {
    let Some(raw) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return DEFAULT_GROUPS_PER_OWNER;
    };
    match raw.parse::<i64>() {
        Ok(n) if n > GROUPS_PER_MEMBER => {
            log::warn!("GROUPS_PER_OWNER={raw:?} is more than the {GROUPS_PER_MEMBER} groups a login may be in, using {GROUPS_PER_MEMBER}");
            GROUPS_PER_MEMBER
        }
        Ok(n) if n >= 1 => n,
        _ => {
            log::warn!("GROUPS_PER_OWNER={raw:?} is not a count of 1 or more, using {DEFAULT_GROUPS_PER_OWNER}");
            DEFAULT_GROUPS_PER_OWNER
        }
    }
}

pub(crate) async fn owner_cap<'e>(db: impl sqlx::PgExecutor<'e>, user: Uuid, default: i64) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COALESCE((SELECT groups_cap::bigint FROM streamers WHERE id = $1), $2)").bind(user).bind(default).fetch_one(db).await
}

pub(crate) async fn groups_owned(db: &PgPool, user: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1 AND owner").bind(user).fetch_one(db).await
}

pub(crate) fn owned_cap_words(cap: i64) -> String {
    if cap == 1 {
        "a group already. one each".into()
    } else {
        format!("{cap} groups already. that is the cap")
    }
}

pub(crate) async fn member_count(db: &PgPool, group: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT count(*) FROM memberships WHERE group_name = $1").bind(group).fetch_one(db).await
}

pub(crate) async fn tell(s: &AppState, group: &str, what: &str, data: Value) {
    presence::publish_group(&mut s.redis.clone(), group, what, &data).await;
}

type GroupRow = (String, String, String, String, Option<String>, i64, bool, bool, Option<String>, Option<i32>, Option<i64>, bool, bool, Option<String>, String);

fn group_json((name, badge, color, about, made_by, members, mine, public, title, tag, icon, primary, favorite, text_color, slug): GroupRow) -> Value {
    json!({
        "name": name,
        "slug": slug,
        "badge": badge,
        "color": color,
        "text_color": text_color,
        "about": about,
        "made_by": made_by,
        "members": members,
        "mine": mine,
        "public": public,
        "title": title,
        "tag": tag,
        "icon": icon,
        "primary": primary,
        "favorite": favorite,
        "automatic": name == BOT_GROUP,
    })
}

async fn list(State(s): State<AppState>, Me(me): Me) -> ApiResult {
    let rows = listed(&s.db, me.as_ref().map(|a| a.id)).await?;
    Ok(Json(Value::Array(rows.into_iter().map(group_json).collect())))
}

async fn listed(db: &PgPool, me: Option<Uuid>) -> Result<Vec<GroupRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT g.name, g.badge, g.color, g.about, maker.name,
                (SELECT count(*) FROM memberships m WHERE m.group_name = g.name),
                EXISTS (SELECT 1 FROM memberships m WHERE m.group_name = g.name AND m.user_id = $1),
                g.public, g.title, g.tag, (EXTRACT(EPOCH FROM g.icon_at))::bigint,
                EXISTS (SELECT 1 FROM memberships m WHERE m.group_name = g.name AND m.user_id = $1 AND m.is_primary),
                EXISTS (SELECT 1 FROM user_group_favorites f WHERE f.group_name = g.name AND f.user_id = $1),
                g.text_color, COALESCE(g.slug, g.name)
         FROM groups g
         LEFT JOIN streamers maker ON maker.id = g.created_by_id
         WHERE (g.public AND NOT g.adult_content) OR g.name = $2
            OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_name = g.name AND m.user_id = $1)
         ORDER BY g.name = $2 DESC, g.created_at, g.name",
    )
    .bind(me)
    .bind(BOT_GROUP)
    .fetch_all(db)
    .await
}

#[derive(Deserialize)]
struct NewGroup {
    name: String,
    badge: String,
    color: String,
    #[serde(default)]
    text_color: Option<String>,
    #[serde(default)]
    about: String,
    #[serde(default = "default_public")]
    public: bool,
}

fn default_public() -> bool {
    true
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn make_group(
    db: &PgPool,
    maker: Uuid,
    maker_name: &str,
    title: &str,
    badge: &str,
    color: &str,
    about: &str,
    public: bool,
    per_owner: i64,
) -> Result<(String, i32), ApiError> {
    let mut tx = db.begin().await?;
    let held = held_memberships(&mut tx, maker).await?;
    let owned: i64 = sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1 AND owner").bind(maker).fetch_one(&mut *tx).await?;
    let per_owner = owner_cap(&mut *tx, maker, per_owner).await?;
    if owned >= per_owner {
        let one = per_owner == 1;
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("you own {}: delete {}, or name another owner and step down first", owned_cap_words(per_owner), if one { "it" } else { "one" }),
        ));
    }
    if held >= GROUPS_PER_MEMBER {
        return Err(too_many_groups());
    }
    lock_slugs(&mut tx).await?;
    for _ in 0..8 {
        let tag = random_tag();
        let slug = tagged(title, tag);
        let made: Option<String> = sqlx::query_scalar(
            "WITH g AS (
                INSERT INTO groups (name, badge, color, about, created_by, created_by_id, public, title, tag)
                SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
                WHERE NOT EXISTS (SELECT 1 FROM group_slugs WHERE slug = $1)
                ON CONFLICT (name) DO NOTHING RETURNING name
             ),
             c AS (
                INSERT INTO channels (server, name, about, created_by_id, home)
                SELECT name, $11, '', $6, true FROM g RETURNING server
             ),
             v AS (
                INSERT INTO channels (server, name, about, created_by_id, position, kind)
                SELECT name, $10, '', $6, 1, 'voice' FROM g
             )
             INSERT INTO memberships (name, group_name, user_id, owner)
             SELECT $5, g.name, $6, true FROM g JOIN c ON c.server = g.name RETURNING group_name",
        )
        .bind(&slug)
        .bind(badge)
        .bind(color)
        .bind(about)
        .bind(maker_name)
        .bind(maker)
        .bind(public)
        .bind(title)
        .bind(tag)
        .bind(VOICE_CHANNEL)
        .bind(GENERAL)
        .fetch_optional(&mut *tx)
        .await?;
        if made.is_some() {
            tx.commit().await?;
            return Ok((slug, tag));
        }
    }
    Err(ApiError::new(StatusCode::CONFLICT, "name taken"))
}

async fn create(State(s): State<AppState>, Me(me): Me, body: Result<Json<NewGroup>, JsonRejection>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let maker = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let title = group_name(&body.name)?;
    let badge = clean_badge(&body.badge)?;
    let color = clean_color(&body.color)?;
    let text_color = clean_text_color(body.text_color.as_deref())?;
    let about = clean_about(&body.about);
    if reserved_group(&title) {
        return Err(ApiError::new(StatusCode::CONFLICT, "name taken"));
    }
    let (slug, tag) = make_group(&s.db, maker.id, &maker.name, &title, &badge, &color, &about, body.public, s.groups_per_owner).await?;
    if text_color.is_some() {
        sqlx::query("UPDATE groups SET text_color = $2 WHERE name = $1").bind(&slug).bind(&text_color).execute(&s.db).await?;
    }
    log::info!("{}: made the group {slug} ({badge})", maker.name);
    Ok((StatusCode::CREATED, Json(group_json((slug.clone(), badge, color, about, Some(maker.name.clone()), 1, true, body.public, Some(title), Some(tag), None, false, false, text_color, slug)))))
}

async fn join(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<axum::response::Response, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    if group == BOT_GROUP {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "bot is automatic: a bot's chat socket says so. nobody joins it"));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&group).fetch_one(&s.db).await?;
    if !exists {
        return Err(no_such_group());
    }
    let already: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2)")
        .bind(me.id)
        .bind(&group)
        .fetch_one(&s.db)
        .await?;
    if already {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if crate::group_mod::banned(&s.db, me.id, &group).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "you are banned"));
    }
    if let Some(asked) = crate::shield_groups::join_instead(&s, &me, &group).await? {
        return Ok(asked);
    }
    if !add_member(&s.db, me.id, &me.name, &group).await? {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    log::info!("{}: joined {group}", me.name);
    let row: Option<(Option<i64>, i64)> = sqlx::query_as(
        "SELECT (EXTRACT(EPOCH FROM st.avatar_at))::bigint, (EXTRACT(EPOCH FROM m.joined_at))::bigint
         FROM memberships m JOIN streamers st ON st.id = m.user_id WHERE m.user_id = $1 AND m.group_name = $2",
    )
    .bind(me.id)
    .bind(&group)
    .fetch_optional(&s.db)
    .await?;
    let (avatar, joined) = row.unwrap_or((None, 0));
    let members = member_count(&s.db, &group).await?;
    tell(&s, &group, "joined", json!({ "who": me.name, "avatar": avatar, "joined": joined, "members": members })).await;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn leave(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    let owner: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2 AND owner)")
        .bind(me.id)
        .bind(&group)
        .fetch_one(&s.db)
        .await?;
    if owner {
        let owners: i64 = sqlx::query_scalar("SELECT count(*) FROM memberships WHERE group_name = $1 AND owner").bind(&group).fetch_one(&s.db).await?;
        let members: i64 = sqlx::query_scalar("SELECT count(*) FROM memberships WHERE group_name = $1").bind(&group).fetch_one(&s.db).await?;
        if owners <= 1 && members > 1 {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "name another owner first"));
        }
    }
    crate::group_mod::drop_roles(&s.db, &group, me.id).await?;
    let (gone, rotate) = drop_member(&s.db, me.id, &group).await?;
    if gone {
        log::info!("{}: left {group}", me.name);
        crate::voice::drop_from_voice(&s, &group, me.id).await;
        let members = member_count(&s.db, &group).await?;
        tell(&s, &group, "left", json!({ "who": me.name, "by": "leave", "members": members })).await;
        crate::shield_groups::tell_rotate(&s, &group, "leave", rotate).await;
    }
    delete_if_empty(&s, &group).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_primary(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    let done = sqlx::query(
        "UPDATE memberships SET is_primary = (group_name = $2)
         WHERE user_id = $1 AND EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2)",
    )
    .bind(me.id)
    .bind(&group)
    .execute(&s.db)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join it first"));
    }
    log::info!("{}: primary group {group}", me.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn clear_primary(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    sqlx::query("UPDATE memberships SET is_primary = false WHERE user_id = $1 AND group_name = $2 AND is_primary")
        .bind(me.id)
        .bind(&group)
        .execute(&s.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn delete_if_empty(s: &AppState, group: &str) -> Result<(), sqlx::Error> {
    if group == BOT_GROUP {
        return Ok(());
    }
    if member_count(&s.db, group).await? > 0 {
        return Ok(());
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(group).fetch_one(&s.db).await?;
    if !exists {
        return Ok(());
    }
    crate::emotes::drop_group(s, group).await;
    let _ = crate::s3::delete(&s.s3, &format!("groups/{group}/icon.jpg")).await;
    crate::group_mod::drop_banner(s, group).await;
    sqlx::query("DELETE FROM groups WHERE name = $1").bind(group).execute(&s.db).await?;
    crate::voice::forget_group(s, group).await;
    log::info!("deleted {group}: nobody left");
    tell(s, group, "deleted", json!({})).await;
    Ok(())
}

async fn remove(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let who = me.ok_or_else(not_logged_in)?;
    let group = group_name(&group)?;
    if group == BOT_GROUP {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "bot is built in"));
    }
    let made_by: Option<Option<Uuid>> = sqlx::query_scalar("SELECT created_by_id FROM groups WHERE name = $1").bind(&group).fetch_optional(&s.db).await?;
    let Some(made_by) = made_by else { return Err(no_such_group()) };
    let owner: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2 AND owner)")
        .bind(who.id)
        .bind(&group)
        .fetch_one(&s.db)
        .await?;
    if made_by != Some(who.id) && !owner && !s.admins.iter().any(|a| a.id == who.id) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "not your group"));
    }
    crate::emotes::drop_group(&s, &group).await;
    let _ = crate::s3::delete(&s.s3, &format!("groups/{group}/icon.jpg")).await;
    crate::group_mod::drop_banner(&s, &group).await;
    sqlx::query("DELETE FROM groups WHERE name = $1").bind(&group).execute(&s.db).await?;
    crate::voice::forget_group(&s, &group).await;
    log::info!("{}: deleted the group {group}", who.name);
    tell(&s, &group, "deleted", json!({})).await;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn channel_names(server: &str, channel: &str) -> Result<(String, String), ApiError> {
    let server = group_name(server)?;
    let channel = group_name(channel)?;
    if server == BOT_GROUP {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "bot is not a server"));
    }
    if RESERVED_CHANNELS.contains(&channel.as_str()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "that name is reserved"));
    }
    Ok((server, channel))
}

pub(crate) async fn channel_room(db: &PgPool, server: &str, channel: &str) -> Result<(String, String), ApiError> {
    let (server, channel) = channel_names(server, channel)?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channels WHERE server = $1 AND name = $2)")
        .bind(&server)
        .bind(&channel)
        .fetch_one(db)
        .await?;
    if !exists {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    }
    let room = format!("{server}/{channel}");
    Ok((server, room))
}

pub(crate) async fn member(db: &PgPool, user: Uuid, group: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND group_name = $2)")
        .bind(user)
        .bind(group)
        .fetch_one(db)
        .await
}

pub(crate) fn sees_sql(user: &str, admin: &str) -> String {
    let channels_bit = crate::group_mod::CHANNELS;
    format!(
        "({admin}
          OR EXISTS (SELECT 1 FROM memberships om WHERE om.group_name = c.server AND om.user_id = {user} AND om.owner)
          OR EXISTS (SELECT 1 FROM role_members rm JOIN roles r ON r.id = rm.role_id
                     WHERE r.group_name = c.server AND rm.user_id = {user} AND (r.perms & {channels_bit}) <> 0)
          OR NOT EXISTS (SELECT 1 FROM channel_roles cr WHERE cr.server = c.server AND cr.channel = c.name)
          OR EXISTS (SELECT 1 FROM channel_roles cr JOIN role_members rm ON rm.role_id = cr.role_id
                     WHERE cr.server = c.server AND cr.channel = c.name AND rm.user_id = {user}))"
    )
}

pub(crate) async fn visible_channels(db: &PgPool, server: &str, user: Option<Uuid>, admin: bool) -> Result<Vec<String>, sqlx::Error> {
    let sql = format!("SELECT c.name FROM channels c WHERE c.server = $1 AND {} ORDER BY c.position, c.created_at, c.name", sees_sql("$2", "$3"));
    sqlx::query_scalar(&sql).bind(server).bind(user).bind(admin).fetch_all(db).await
}

pub(crate) async fn may_see(db: &PgPool, server: &str, channel: &str, user: Option<Uuid>, admin: bool) -> Result<bool, sqlx::Error> {
    let sql = format!("SELECT EXISTS (SELECT 1 FROM channels c WHERE c.server = $1 AND c.name = $4 AND {})", sees_sql("$2", "$3"));
    sqlx::query_scalar(&sql).bind(server).bind(user).bind(admin).bind(channel).fetch_one(db).await
}

pub(crate) async fn is_home(db: &PgPool, server: &str, channel: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM channels WHERE server = $1 AND name = $2 AND home)").bind(server).bind(channel).fetch_one(db).await
}

pub(crate) async fn visible_text_channels(db: &PgPool, server: &str, user: Option<Uuid>, admin: bool) -> Result<Vec<String>, sqlx::Error> {
    let sql = format!(
        "SELECT c.name FROM channels c WHERE c.server = $1 AND c.kind = 'text' AND {} AND {} ORDER BY c.position, c.created_at, c.name",
        sees_sql("$2", "$3"),
        shield_sql("$2", "$3")
    );
    sqlx::query_scalar(&sql).bind(server).bind(user).bind(admin).fetch_all(db).await
}

pub(crate) fn shield_sql(user: &str, admin: &str) -> String {
    format!(
        "({admin}
          OR NOT EXISTS (SELECT 1 FROM groups sg WHERE sg.name = c.server AND sg.shield_id IS NOT NULL)
          OR EXISTS (SELECT 1 FROM memberships sm WHERE sm.group_name = c.server AND sm.user_id = {user}))"
    )
}

pub(crate) async fn may_see_text(db: &PgPool, server: &str, channel: &str, user: Option<Uuid>, admin: bool) -> Result<bool, sqlx::Error> {
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM channels c WHERE c.server = $1 AND c.name = $4 AND c.kind = 'text' AND {} AND {})",
        sees_sql("$2", "$3"),
        shield_sql("$2", "$3")
    );
    sqlx::query_scalar(&sql).bind(server).bind(user).bind(admin).bind(channel).fetch_one(db).await
}

#[derive(Serialize)]
pub(crate) struct ChannelView {
    name: String,
    about: String,
    home: bool,
    can_delete: bool,
    can_edit: bool,
    made_by: Option<String>,
    cooldown: i32,
    kind: String,
    user_limit: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    uid: Option<Uuid>,
}

type ChannelRow = (String, String, Option<Uuid>, Option<String>, i32, String, i32, bool, Uuid);

pub(crate) async fn channels_of(s: &AppState, server: &str, user: Option<Uuid>, admin: bool) -> Result<Vec<ChannelView>, sqlx::Error> {
    let may_manage = match user {
        Some(id) => crate::group_mod::allows(s, id, server, crate::group_mod::CHANNELS).await?,
        None => false,
    };
    let sql = format!(
        "SELECT c.name, c.about, c.created_by_id, maker.name, c.cooldown, c.kind, c.user_limit, c.home, c.uid FROM channels c
         LEFT JOIN streamers maker ON maker.id = c.created_by_id
         WHERE c.server = $1 AND {} ORDER BY c.position, c.created_at, c.name",
        sees_sql("$2", "$3")
    );
    let rows: Vec<ChannelRow> = sqlx::query_as(&sql).bind(server).bind(user).bind(admin).fetch_all(&s.db).await?;
    Ok(rows
        .into_iter()
        .map(|(name, about, made_by_id, made_by, cooldown, kind, user_limit, home, uid)| {
            let mine = user.is_some() && made_by_id == user;
            let can_edit = mine || may_manage || admin;
            let can_delete = !home && can_edit;
            ChannelView { home, can_delete, can_edit, made_by: made_by.filter(|_| !home), name, about, cooldown, kind, user_limit, uid: Some(uid) }
        })
        .collect())
}

pub(crate) async fn live_in(s: &AppState, group: &str) -> Result<Vec<String>, ApiError> {
    let mut living = live_members(&s.db, &live_names(s).await?).await?;
    Ok(living.remove(group).unwrap_or_default())
}

#[derive(Serialize)]
struct ServerView {
    name: String,
    slug: String,
    badge: String,
    color: String,
    text_color: Option<String>,
    about: String,
    members: i64,
    mine: bool,
    owner: bool,
    public: bool,
    title: Option<String>,
    tag: Option<i32>,
    icon: Option<i64>,
    banner: Option<i64>,
    can_channels: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    joined_at: Option<i64>,
    created_at: i64,
    favorite: bool,
    live: Vec<String>,
    channels: Vec<ChannelView>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    muted: Vec<String>,
}

async fn live_names(s: &AppState) -> Result<Vec<String>, ApiError> {
    Ok(crate::live_set(s).await?.iter().cloned().collect())
}

async fn live_members(db: &PgPool, names: &[String]) -> Result<HashMap<String, Vec<String>>, sqlx::Error> {
    let mut by_group: HashMap<String, Vec<String>> = HashMap::new();
    if names.is_empty() {
        return Ok(by_group);
    }
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT m.group_name, s.name FROM memberships m
         JOIN streamers s ON s.id = m.user_id
         WHERE s.name = ANY($1) AND m.group_name <> $2
         ORDER BY s.name",
    )
    .bind(names)
    .bind(BOT_GROUP)
    .fetch_all(db)
    .await?;
    for (group, name) in rows {
        by_group.entry(group).or_default().push(name);
    }
    Ok(by_group)
}

struct ExploreRow {
    name: String,
    slug: String,
    badge: String,
    color: String,
    text_color: Option<String>,
    about: String,
    members: i64,
    mine: bool,
    public: bool,
    title: Option<String>,
    tag: Option<i32>,
    icon: Option<i64>,
    banner: Option<i64>,
    can_channels: bool,
    joined_at: Option<i64>,
    created_at: i64,
    favorite: bool,
    channel: Option<String>,
    channel_about: Option<String>,
    can_edit: bool,
    home: Option<bool>,
    made_by: Option<String>,
    cooldown: Option<i32>,
    kind: Option<String>,
    user_limit: Option<i32>,
}

impl<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> for ExploreRow {
    fn from_row(row: &'r sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(Self {
            name: row.try_get("name")?,
            slug: row.try_get("slug")?,
            badge: row.try_get("badge")?,
            color: row.try_get("color")?,
            text_color: row.try_get("text_color")?,
            about: row.try_get("about")?,
            members: row.try_get("members")?,
            mine: row.try_get("mine")?,
            public: row.try_get("public")?,
            title: row.try_get("title")?,
            tag: row.try_get("tag")?,
            icon: row.try_get("icon")?,
            banner: row.try_get("banner")?,
            can_channels: row.try_get("can_channels")?,
            joined_at: row.try_get("joined_at")?,
            created_at: row.try_get("created_at")?,
            favorite: row.try_get("favorite")?,
            channel: row.try_get("channel")?,
            channel_about: row.try_get("channel_about")?,
            can_edit: row.try_get("can_edit")?,
            home: row.try_get("home")?,
            made_by: row.try_get("made_by")?,
            cooldown: row.try_get("cooldown")?,
            kind: row.try_get("kind")?,
            user_limit: row.try_get("user_limit")?,
        })
    }
}

fn live_first(mut servers: Vec<ServerView>) -> Vec<ServerView> {
    servers.sort_by(|a, b| a.live.is_empty().cmp(&b.live.is_empty()));
    servers
}

fn favorites_first(mut servers: Vec<ServerView>) -> Vec<ServerView> {
    servers.sort_by(|a, b| b.favorite.cmp(&a.favorite));
    servers
}

async fn explore_rows(db: &PgPool, user: Option<Uuid>, admin: bool) -> Result<Vec<ExploreRow>, sqlx::Error> {
    let sql = format!(
        "SELECT g.name, COALESCE(g.slug, g.name) AS slug, g.badge, g.color, g.text_color, g.about,
                (SELECT count(*) FROM memberships m WHERE m.group_name = g.name) AS members,
                EXISTS (SELECT 1 FROM memberships m WHERE m.group_name = g.name AND m.user_id = $1) AS mine,
                g.public, g.title, g.tag,
                (EXTRACT(EPOCH FROM g.icon_at))::bigint AS icon,
                (EXTRACT(EPOCH FROM g.banner_at))::bigint AS banner,
                (
                    EXISTS (SELECT 1 FROM memberships om WHERE om.group_name = g.name AND om.user_id = $1 AND om.owner)
                    OR $2
                    OR EXISTS (
                        SELECT 1 FROM role_members rm JOIN roles r ON r.id = rm.role_id
                        WHERE r.group_name = g.name AND rm.user_id = $1 AND (r.perms & 4) <> 0
                    )
                ) AS can_channels,
                (EXTRACT(EPOCH FROM (SELECT jm.joined_at FROM memberships jm WHERE jm.group_name = g.name AND jm.user_id = $1)))::bigint AS joined_at,
                (EXTRACT(EPOCH FROM g.created_at))::bigint AS created_at,
                EXISTS (SELECT 1 FROM user_group_favorites f WHERE f.group_name = g.name AND f.user_id = $1) AS favorite,
                c.name AS channel, c.about AS channel_about,
                COALESCE(c.name IS NOT NULL AND (
                    c.created_by_id = $1 OR $2
                    OR EXISTS (SELECT 1 FROM memberships om WHERE om.group_name = g.name AND om.user_id = $1 AND om.owner)
                    OR EXISTS (
                        SELECT 1 FROM role_members rm JOIN roles r ON r.id = rm.role_id
                        WHERE r.group_name = g.name AND rm.user_id = $1 AND (r.perms & 4) <> 0
                    )
                ), false) AS can_edit,
                c.home, cm.name AS made_by, c.cooldown, c.kind, c.user_limit
         FROM groups g
         LEFT JOIN channels c ON c.server = g.name AND {}
         LEFT JOIN streamers cm ON cm.id = c.created_by_id
         WHERE g.name <> $3
           AND ((g.public AND NOT g.adult_content) OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_name = g.name AND m.user_id = $1))
         ORDER BY g.created_at, g.name, c.position NULLS LAST, c.created_at, c.name",
        sees_sql("$1", "$2")
    );
    sqlx::query_as(&sql).bind(user).bind(admin).bind(BOT_GROUP).fetch_all(db).await
}

async fn explore(State(s): State<AppState>, Me(me): Me) -> ApiResult {
    let user = me.as_ref().map(|a| a.id);
    let admin = me.as_ref().is_some_and(|a| s.admins.iter().any(|admin| admin.id == a.id));
    let mut living = live_members(&s.db, &live_names(&s).await?).await?;
    let owned: Vec<String> = sqlx::query_scalar("SELECT group_name FROM memberships WHERE user_id = $1 AND owner").bind(user).fetch_all(&s.db).await?;
    let rows = explore_rows(&s.db, user, admin).await?;
    let cap = match user {
        Some(id) => owner_cap(&s.db, id, s.groups_per_owner).await?,
        None => s.groups_per_owner,
    };
    let mut mutes = mutes_of(&s.db, user).await?;
    let mut servers: Vec<ServerView> = Vec::new();
    for row in rows {
        if servers.last().is_none_or(|server| server.name != row.name) {
            let live = living.remove(&row.name).unwrap_or_default();
            let owner = owned.contains(&row.name);
            let muted = if row.mine { mutes.remove(&row.name).unwrap_or_default() } else { Vec::new() };
            servers.push(ServerView {
                name: row.name,
                slug: row.slug,
                badge: row.badge,
                color: row.color,
                text_color: row.text_color,
                about: row.about,
                members: row.members,
                mine: row.mine,
                owner,
                public: row.public,
                title: row.title,
                tag: row.tag,
                icon: row.icon,
                banner: row.banner,
                can_channels: row.can_channels,
                joined_at: row.joined_at,
                created_at: row.created_at,
                favorite: row.favorite,
                live,
                channels: Vec::new(),
                muted
            });
        }
        if let Some(name) = row.channel {
            let home = row.home.unwrap_or(false);
            let made_by = row.made_by.filter(|_| !home);
            servers.last_mut().unwrap().channels.push(ChannelView {
                name,
                about: row.channel_about.unwrap_or_default(),
                home,
                can_delete: !home && row.can_edit,
                can_edit: row.can_edit,
                made_by,
                cooldown: row.cooldown.unwrap_or(0),
                kind: row.kind.unwrap_or_else(|| "text".into()),
                user_limit: row.user_limit.unwrap_or(0),
                uid: None
            });
        }
    }
    let (yours, discover): (Vec<ServerView>, Vec<ServerView>) = servers.into_iter().partition(|server| server.mine);
    Ok(Json(json!({ "yours": favorites_first(live_first(yours)), "discover": live_first(discover), "groups_per_owner": cap })))
}

#[derive(Deserialize)]
struct NewChannel {
    name: String,
    #[serde(default)]
    about: String,
    #[serde(default)]
    kind: Option<String>,
}

fn channel_kind(raw: Option<&str>) -> Result<&'static str, ApiError> {
    match raw {
        None => Ok(CHANNEL_KINDS[0]),
        Some(kind) => CHANNEL_KINDS
            .into_iter()
            .find(|k| *k == kind)
            .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "kind is text or voice")),
    }
}

async fn create_channel(
    State(s): State<AppState>,
    Path(group): Path<String>,
    Me(me): Me,
    body: Result<Json<NewChannel>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let who = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let (server, channel) = channel_names(&group, &body.name)?;
    let about = clean_about(&body.about);
    let kind = channel_kind(body.kind.as_deref())?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&server).fetch_one(&s.db).await?;
    if !exists {
        return Err(no_such_group());
    }
    if !member(&s.db, who.id, &server).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join the server first"));
    }
    if !crate::group_mod::allows(&s, who.id, &server, crate::group_mod::CHANNELS).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "you can't add a channel"));
    }
    add_channel(&s.db, &server, &channel, &about, who.id, kind).await?;
    log::info!("{}: added {kind} #{channel} to {server}", who.name);
    tell(&s, &server, "channel", json!({ "channel": { "name": channel, "about": about, "made_by": who.name, "cooldown": 0, "kind": kind, "user_limit": 0, "home": false } })).await;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "name": channel, "about": about, "home": false, "can_delete": true, "can_edit": true, "made_by": who.name, "cooldown": 0, "kind": kind, "user_limit": 0 })),
    ))
}

fn channels_cap(kind: &str) -> i64 {
    if kind == CHANNEL_KINDS[1] {
        VOICE_CHANNELS_PER_SERVER
    } else {
        TEXT_CHANNELS_PER_SERVER
    }
}

fn channels_full(kind: &str, n: i64) -> Option<String> {
    let cap = channels_cap(kind);
    (n >= cap).then(|| format!("{kind} channels: {cap} at most"))
}

async fn add_channel(db: &PgPool, server: &str, channel: &str, about: &str, by: Uuid, kind: &str) -> Result<(), ApiError> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT 1 FROM groups WHERE name = $1 FOR UPDATE").bind(server).execute(&mut *tx).await?;
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM channels WHERE server = $1 AND kind = $2").bind(server).bind(kind).fetch_one(&mut *tx).await?;
    if let Some(full) = channels_full(kind, n) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, full));
    }
    let added = sqlx::query(
        "INSERT INTO channels (server, name, about, created_by_id, position, kind)
         SELECT $1, $2, $3, $4, COALESCE(max(position), -1) + 1, $5 FROM channels WHERE server = $1
         ON CONFLICT DO NOTHING",
    )
    .bind(server)
    .bind(channel)
    .bind(about)
    .bind(by)
    .bind(kind)
    .execute(&mut *tx)
    .await?;
    if added.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::CONFLICT, "name taken"));
    }
    tx.commit().await?;
    Ok(())
}

#[derive(Deserialize)]
struct ChannelCooldown {
    seconds: i32,
}

async fn set_channel_cooldown(
    State(s): State<AppState>,
    Path((group, channel)): Path<(String, String)>,
    Me(me): Me,
    body: Result<Json<ChannelCooldown>, JsonRejection>,
) -> ApiResult {
    let who = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let (server, channel) = channel_names(&group, &channel)?;
    if !(0..=MAX_CHANNEL_COOLDOWN_SECS).contains(&body.seconds) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("cooldown: 0 to {MAX_CHANNEL_COOLDOWN_SECS} seconds")));
    }
    if !member(&s.db, who.id, &server).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join the server first"));
    }
    if !crate::group_mod::allows(&s, who.id, &server, crate::group_mod::CHANNELS).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "you can't set a channel's cooldown"));
    }
    let done = sqlx::query("UPDATE channels SET cooldown = $3 WHERE server = $1 AND name = $2").bind(&server).bind(&channel).bind(body.seconds).execute(&s.db).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    }
    log::info!("{}: the cooldown of #{channel} in {server} is {}s", who.name, body.seconds);
    tell(&s, &server, "channel_cooldown", json!({ "channel": channel, "cooldown": body.seconds })).await;
    Ok(Json(json!({ "cooldown": body.seconds })))
}

#[derive(Deserialize)]
struct ChannelOrder {
    order: Vec<String>,
}

async fn reorder_channels(State(s): State<AppState>, Path(group): Path<String>, Me(me): Me, body: Result<Json<ChannelOrder>, JsonRejection>) -> ApiResult {
    let who = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let server = group_name(&group)?;
    if server == BOT_GROUP {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "bot is not a server"));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&server).fetch_one(&s.db).await?;
    if !exists {
        return Err(no_such_group());
    }
    if !member(&s.db, who.id, &server).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join the server first"));
    }
    if !crate::group_mod::allows(&s, who.id, &server, crate::group_mod::CHANNELS).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "you can't move the channels"));
    }
    let current: Vec<String> = sqlx::query_scalar("SELECT name FROM channels WHERE server = $1 ORDER BY position, created_at, name").bind(&server).fetch_all(&s.db).await?;
    let mut order: Vec<String> = Vec::with_capacity(current.len());
    for raw in &body.order {
        let name = raw.trim().to_lowercase();
        if !current.contains(&name) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("no such channel: {raw}")));
        }
        if order.contains(&name) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("{name} is named twice")));
        }
        order.push(name);
    }
    let rest: Vec<String> = current.into_iter().filter(|name| !order.contains(name)).collect();
    order.extend(rest);
    let positions: Vec<i32> = (0..order.len() as i32).collect();
    sqlx::query(
        "UPDATE channels c SET position = o.position
         FROM unnest($2::text[], $3::int[]) AS o(name, position)
         WHERE c.server = $1 AND c.name = o.name",
    )
    .bind(&server)
    .bind(&order)
    .bind(&positions)
    .execute(&s.db)
    .await?;
    log::info!("{}: put the channels of {server} in order: {}", who.name, order.join(", "));
    tell(&s, &server, "channel_order", json!({ "order": order })).await;
    Ok(Json(json!({ "order": order })))
}

#[derive(Deserialize)]
struct ChannelEdit {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    about: Option<String>,
}

async fn reaches_channel(db: &PgPool, who: Uuid, server: &str, channel: &str, admin: bool) -> Result<(), ApiError> {
    if !admin && !member(db, who, server).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "join the server first"));
    }
    if !may_see(db, server, channel, Some(who), admin).await? {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    }
    Ok(())
}

async fn edit_channel(
    State(s): State<AppState>,
    Path((group, channel)): Path<(String, String)>,
    Me(me): Me,
    body: Result<Json<ChannelEdit>, JsonRejection>,
) -> ApiResult {
    let who = me.ok_or_else(not_logged_in)?;
    let Json(body) = body?;
    let (server, channel) = channel_names(&group, &channel)?;
    reaches_channel(&s.db, who.id, &server, &channel, s.admins.iter().any(|a| a.id == who.id)).await?;
    if body.name.is_none() && body.about.is_none() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "a name or an about"));
    }
    let name = match &body.name {
        Some(raw) => channel_names(&server, raw)?.1,
        None => channel.clone(),
    };
    let row: Option<ChannelRow> = sqlx::query_as(
        "SELECT c.name, c.about, c.created_by_id, maker.name, c.cooldown, c.kind, c.user_limit, c.home, c.uid FROM channels c
         LEFT JOIN streamers maker ON maker.id = c.created_by_id
         WHERE c.server = $1 AND c.name = $2",
    )
    .bind(&server)
    .bind(&channel)
    .fetch_optional(&s.db)
    .await?;
    let Some((_, was_about, made_by_id, made_by, cooldown, kind, user_limit, home, uid)) = row else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    };
    if made_by_id != Some(who.id) && !crate::group_mod::allows(&s, who.id, &server, crate::group_mod::CHANNELS).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "not your channel"));
    }
    let about = body.about.as_deref().map_or(was_about.clone(), clean_about);
    let view = json!(ChannelView {
        name: name.clone(),
        about: about.clone(),
        home,
        can_delete: !home,
        can_edit: true,
        made_by: made_by.filter(|_| !home),
        cooldown,
        kind: kind.clone(),
        user_limit,
        uid: Some(uid),
    });
    let renaming = name != channel;
    if !renaming && about == was_about {
        return Ok(Json(view));
    }
    let old_room = format!("{server}/{channel}");
    let new_room = format!("{server}/{name}");
    let mut tx = s.db.begin().await?;
    let done = sqlx::query("UPDATE channels SET name = $3, about = $4 WHERE server = $1 AND name = $2")
        .bind(&server)
        .bind(&channel)
        .bind(&name)
        .bind(&about)
        .execute(&mut *tx)
        .await;
    match done {
        Ok(done) if done.rows_affected() == 0 => return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel")),
        Ok(_) => {}
        Err(e) if crate::unique_violation(&e) => return Err(ApiError::new(StatusCode::CONFLICT, "name taken")),
        Err(e) => return Err(e.into()),
    }
    if renaming {
        sqlx::query("UPDATE notifications SET room = $2 WHERE kind IN ('chat', 'mention') AND room = $1").bind(&old_room).bind(&new_room).execute(&mut *tx).await?;
        sqlx::query("UPDATE chat_lines SET room = $2 WHERE room = $1").bind(&old_room).bind(&new_room).execute(&mut *tx).await?;
    }
    let voice = renaming && kind == CHANNEL_KINDS[1];
    if voice {
        crate::voice::rename_room(&s, &server, &channel, &name).await?;
    }
    if let Err(e) = tx.commit().await {
        if voice {
            crate::voice::unrename_room(&s, &server, &channel, &name).await;
        }
        return Err(e.into());
    }
    if renaming {
        if voice {
            if let Err(e) = crate::voice::follow_rename(&s, &server, &channel, &name).await {
                log::warn!("{old_room}: the seats were not moved to {new_room}: {}", e.message());
            }
        } else {
            let moved: Result<(), redis::RedisError> = redis::cmd("RENAME").arg(room_key(&old_room)).arg(room_key(&new_room)).query_async(&mut s.redis.clone()).await;
            if let Err(e) = moved {
                if e.to_string().contains("no such key") {
                    log::debug!("{old_room}: no lines to move");
                } else {
                    log::warn!("{old_room}: the stream was not moved to {new_room}: {e}");
                }
            }
        }
        log::info!("{}: renamed #{channel} in {server} to #{name}", who.name);
        tell(&s, &server, "channel_renamed", json!({ "channel": channel, "name": name })).await;
    }
    if about != was_about {
        log::info!("{}: changed the about of #{name} in {server}", who.name);
        tell(&s, &server, "channel_about", json!({ "channel": name, "about": about })).await;
    }
    Ok(Json(view))
}

async fn delete_channel(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let who = me.ok_or_else(not_logged_in)?;
    let (server, channel) = channel_names(&group, &channel)?;
    reaches_channel(&s.db, who.id, &server, &channel, s.admins.iter().any(|a| a.id == who.id)).await?;
    let row: Option<(Option<Uuid>, bool)> = sqlx::query_as("SELECT created_by_id, home FROM channels WHERE server = $1 AND name = $2")
        .bind(&server)
        .bind(&channel)
        .fetch_optional(&s.db)
        .await?;
    let Some((made_channel, home)) = row else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
    };
    if home {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "the home channel stays"));
    }
    if made_channel != Some(who.id) && !crate::group_mod::allows(&s, who.id, &server, crate::group_mod::CHANNELS).await? {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "not your channel"));
    }
    let deleted = sqlx::query(
        "DELETE FROM channels c WHERE c.server = $1 AND c.name = $2
         AND (c.kind <> 'voice' OR EXISTS (SELECT 1 FROM channels o WHERE o.server = $1 AND o.name <> $2 AND o.kind = 'voice'))",
    )
    .bind(&server)
    .bind(&channel)
    .execute(&s.db)
    .await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "the last voice channel stays"));
    }
    log::info!("{}: removed #{channel} from {server}", who.name);
    crate::voice::drop_channel_from_voice(&s, &server, Some(&channel)).await;
    tell(&s, &server, "unchannel", json!({ "channel": channel })).await;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn muted_in(db: &PgPool, user: Option<Uuid>, server: &str) -> Result<Vec<String>, sqlx::Error> {
    let Some(user) = user else { return Ok(Vec::new()) };
    sqlx::query_scalar("SELECT channel FROM channel_mutes WHERE user_id = $1 AND server = $2 ORDER BY channel")
        .bind(user)
        .bind(server)
        .fetch_all(db)
        .await
}

pub(crate) async fn mutes_of(db: &PgPool, user: Option<Uuid>) -> Result<HashMap<String, Vec<String>>, sqlx::Error> {
    let Some(user) = user else { return Ok(HashMap::new()) };
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT server, channel FROM channel_mutes WHERE user_id = $1 ORDER BY server, channel").bind(user).fetch_all(db).await?;
    Ok(mutes_by_server(rows))
}

fn mutes_by_server(rows: Vec<(String, String)>) -> HashMap<String, Vec<String>> {
    let mut by_server: HashMap<String, Vec<String>> = HashMap::new();
    for (server, channel) in rows {
        by_server.entry(server).or_default().push(channel);
    }
    by_server
}

async fn mute_channel(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let (server, channel) = channel_names(&group, &channel)?;
    channel_room(&s.db, &server, &channel).await?;
    sqlx::query("INSERT INTO channel_mutes (user_id, server, channel) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
        .bind(me.id)
        .bind(&server)
        .bind(&channel)
        .execute(&s.db)
        .await?;
    log::info!("{}: muted #{channel} in {server}", me.name);
    Ok(StatusCode::NO_CONTENT)
}

async fn unmute_channel(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let (server, channel) = channel_names(&group, &channel)?;
    channel_room(&s.db, &server, &channel).await?;
    let lifted = sqlx::query("DELETE FROM channel_mutes WHERE user_id = $1 AND server = $2 AND channel = $3")
        .bind(me.id)
        .bind(&server)
        .bind(&channel)
        .execute(&s.db)
        .await?;
    if lifted.rows_affected() > 0 {
        log::info!("{}: unmuted #{channel} in {server}", me.name);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn read_channel(State(s): State<AppState>, Path((group, channel)): Path<(String, String)>, Me(me): Me) -> Result<StatusCode, ApiError> {
    let me = me.ok_or_else(not_logged_in)?;
    let (server, channel) = channel_names(&group, &channel)?;
    let room = notify::room_of(&server, &channel);
    if notify::channel_read(&s.db, me.id, &room).await? {
        presence::publish_chat_read(&mut s.redis.clone(), &me.name, &room).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn messages(State(s): State<AppState>, Path(group): Path<String>, Query(q): Query<MessagesQuery>, Me(me): Me) -> ApiResult {
    let server = group_name(&group)?;
    if server == BOT_GROUP {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "bot is not a server"));
    }
    let limit = q.limit.unwrap_or(MESSAGES_PER_CHANNEL).clamp(1, MESSAGES_PER_CHANNEL);
    let before = match (&q.before, &q.channel) {
        (Some(_), None) => return Err(ApiError::new(StatusCode::BAD_REQUEST, "before needs a channel")),
        (Some(id), Some(_)) => Some(crate::history::stream_id(id)?),
        (None, _) => None,
    };
    let user = me.as_ref().map(|a| a.id);
    let admin = me.as_ref().is_some_and(|a| s.admins.iter().any(|admin| admin.id == a.id));
    let mut channels = visible_text_channels(&s.db, &server, user, admin).await?;
    if channels.is_empty() {
        return Err(no_such_group());
    }
    if let Some(one) = &q.channel {
        if !channels.contains(one) {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "no such channel"));
        }
        channels = vec![one.clone()];
    }
    let top = before.map_or_else(|| "+".to_owned(), |id| format!("({id}"));
    let mut pipe = redis::pipe();
    for channel in &channels {
        pipe.cmd("XREVRANGE").arg(room_key(&format!("{server}/{channel}"))).arg(&top).arg("-").arg("COUNT").arg(limit);
    }
    let replies: Vec<StreamRangeReply> = pipe.query_async(&mut s.redis.clone()).await?;
    let mut pages: Vec<(String, Vec<Line>)> = channels
        .into_iter()
        .zip(replies)
        .map(|(channel, reply)| {
            let mut lines: Vec<Line> = reply.ids.into_iter().filter_map(line_from).collect();
            lines.reverse();
            (channel, lines)
        })
        .collect();
    with_faces(&s.db, pages.iter_mut().flat_map(|(_, lines)| lines.iter_mut())).await;
    let rooms: Vec<String> = pages.iter().map(|(channel, _)| format!("{server}/{channel}")).collect();
    let mut all: Vec<(&str, &mut Line)> = Vec::new();
    for (room, (_, lines)) in rooms.iter().zip(pages.iter_mut()) {
        all.extend(lines.iter_mut().map(|l| (room.as_str(), l)));
    }
    crate::reactions::with_reactions(&s.db, user, all).await;
    let mut all: Vec<(&str, &mut Line)> = Vec::new();
    for (room, (_, lines)) in rooms.iter().zip(pages.iter_mut()) {
        all.extend(lines.iter_mut().map(|l| (room.as_str(), l)));
    }
    crate::unfurl::with_embeds(&s.db, all).await;
    let out: serde_json::Map<String, Value> = pages.into_iter().map(|(channel, lines)| (channel, json!(lines))).collect();
    Ok(Json(Value::Object(out)))
}

#[derive(Deserialize)]
struct MessagesQuery {
    limit: Option<usize>,
    channel: Option<String>,
    before: Option<String>,
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/explore", get(explore).layer(axum::middleware::from_fn(crate::media::anon_public)))
        .route("/api/groups", get(list).layer(axum::middleware::from_fn(crate::media::anon_public)).post(create))
        .route("/api/groups/{group}", get(crate::group_mod::room).layer(axum::middleware::from_fn(crate::media::anon_public)).delete(remove))
        .route("/api/groups/{group}/join", post(join))
        .route("/api/groups/{group}/leave", post(leave))
        .route("/api/groups/{group}/primary", put(set_primary).delete(clear_primary))
        .route("/api/groups/{group}/favorite", post(favorite).delete(unfavorite))
        .route("/api/groups/{group}/channels", post(create_channel).put(reorder_channels))
        .route("/api/groups/{group}/channels/{channel}", put(edit_channel).delete(delete_channel))
        .route("/api/groups/{group}/channels/{channel}/cooldown", put(set_channel_cooldown))
        .route("/api/groups/{group}/channels/{channel}/mute", put(mute_channel).delete(unmute_channel))
        .route("/api/groups/{group}/channels/{channel}/read", put(read_channel))
        .route("/api/groups/{group}/messages", get(messages))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutes_group_by_server() {
        let rows = vec![("a".to_string(), "general".to_string()), ("a".to_string(), "memes".to_string()), ("b".to_string(), "clips".to_string())];
        let by = mutes_by_server(rows);
        assert_eq!(by.len(), 2);
        assert_eq!(by["a"], vec!["general".to_string(), "memes".to_string()]);
        assert_eq!(by["b"], vec!["clips".to_string()]);
        assert!(mutes_by_server(Vec::new()).is_empty());
    }

    #[tokio::test]
    async fn nobody_has_no_mutes() {
        let pool = PgPool::connect_lazy("postgres://nobody@127.0.0.1:1/none").unwrap();
        assert!(mutes_of(&pool, None).await.unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore]
    async fn mutes_are_only_the_callers() {
        use crate::auth::tests::{row, test_db};
        let pool = test_db().await;
        let run = std::process::id();
        let group = format!("mut{run}");
        sqlx::query("INSERT INTO groups (name, badge, color) VALUES ($1, 'MUT', '#5865f2')").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO channels (server, name) VALUES ($1, 'loud'), ($1, 'quiet')").bind(&group).execute(&pool).await.unwrap();
        let me = row(&pool, &format!("mu{run}-me"), Some("h")).await;
        let other = row(&pool, &format!("mu{run}-o"), Some("h")).await;
        sqlx::query("INSERT INTO channel_mutes (user_id, server, channel) VALUES ($1, $3, 'quiet'), ($2, $3, 'loud')").bind(me).bind(other).bind(&group).execute(&pool).await.unwrap();
        let mine = mutes_of(&pool, Some(me)).await.unwrap();
        assert_eq!(mine.get(&group), Some(&vec!["quiet".to_string()]));
        let theirs = mutes_of(&pool, Some(other)).await.unwrap();
        assert_eq!(theirs.get(&group), Some(&vec!["loud".to_string()]));
        sqlx::query("DELETE FROM groups WHERE name = $1").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![me, other]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn a_channel_is_edited_or_deleted_only_by_a_member_who_sees_it() {
        use crate::auth::tests::{row, test_db};
        let pool = test_db().await;
        let run = std::process::id();
        let group = format!("rch{run}");
        sqlx::query("INSERT INTO groups (name, badge, color) VALUES ($1, 'RCH', '#5865f2')").bind(&group).execute(&pool).await.unwrap();
        let gone = row(&pool, &format!("rch{run}-gone"), Some("h")).await;
        let plain = row(&pool, &format!("rch{run}-plain"), Some("h")).await;
        let owner = row(&pool, &format!("rch{run}-own"), Some("h")).await;
        let admin = row(&pool, &format!("rch{run}-adm"), Some("h")).await;
        sqlx::query("INSERT INTO channels (server, name, kind, created_by_id) VALUES ($1, 'lounge', 'voice', $2), ($1, 'staff', 'voice', $3)")
            .bind(&group)
            .bind(gone)
            .bind(plain)
            .execute(&pool)
            .await
            .unwrap();
        let staff: Uuid = sqlx::query_scalar("INSERT INTO roles (group_name, name, color) VALUES ($1, 'staff', '#ffffff') RETURNING id").bind(&group).fetch_one(&pool).await.unwrap();
        sqlx::query("INSERT INTO channel_roles (server, channel, role_id) VALUES ($1, 'staff', $2)").bind(&group).bind(staff).execute(&pool).await.unwrap();
        for user in [plain, owner] {
            sqlx::query("INSERT INTO memberships (name, group_name, user_id, owner) SELECT name, $1, id, id = $3 FROM streamers WHERE id = $2")
                .bind(&group)
                .bind(user)
                .bind(owner)
                .execute(&pool)
                .await
                .unwrap();
        }

        let left = reaches_channel(&pool, gone, &group, "lounge", false).await.unwrap_err();
        assert_eq!((left.status(), left.message()), (StatusCode::FORBIDDEN, "join the server first"), "its maker, once out of the group");
        let unseen = reaches_channel(&pool, plain, &group, "staff", false).await.unwrap_err();
        assert_eq!((unseen.status(), unseen.message()), (StatusCode::NOT_FOUND, "no such channel"), "its maker, once it is kept from them");
        assert_eq!(reaches_channel(&pool, plain, &group, "nope", false).await.unwrap_err().status(), StatusCode::NOT_FOUND);
        assert!(reaches_channel(&pool, plain, &group, "lounge", false).await.is_ok());
        assert!(reaches_channel(&pool, owner, &group, "staff", false).await.is_ok());
        assert!(reaches_channel(&pool, admin, &group, "staff", true).await.is_ok(), "a site admin needs no membership");

        sqlx::query("DELETE FROM groups WHERE name = $1").bind(&group).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![gone, plain, owner, admin]).execute(&pool).await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn an_nsfw_group_is_off_every_list_but_opens_and_joins_by_its_address() {
        use crate::auth::tests::{row, test_db};
        let pool = test_db().await;
        let run = std::process::id();
        let nsfw = format!("nsfw{run}");
        let plain = format!("plain{run}");
        sqlx::query("INSERT INTO groups (name, badge, color, public, adult_content) VALUES ($1, 'NS', '#5865f2', true, true), ($2, 'PL', '#5865f2', true, false)")
            .bind(&nsfw)
            .bind(&plain)
            .execute(&pool)
            .await
            .unwrap();
        let member = row(&pool, &format!("nsm{run}"), Some("h")).await;
        let stranger = row(&pool, &format!("nss{run}"), Some("h")).await;
        assert!(add_member(&pool, member, &format!("nsm{run}"), &nsfw).await.unwrap());
        let names = |rows: Vec<GroupRow>| rows.into_iter().map(|r| r.0).collect::<Vec<_>>();
        for who in [None, Some(stranger)] {
            let listed = names(listed(&pool, who).await.unwrap());
            assert!(listed.contains(&plain), "{who:?}");
            assert!(!listed.contains(&nsfw), "{who:?}");
            for admin in [false, true] {
                let explored: Vec<String> = explore_rows(&pool, who, admin).await.unwrap().into_iter().map(|r| r.name).collect();
                assert!(explored.contains(&plain), "{who:?} {admin}");
                assert!(!explored.contains(&nsfw), "{who:?} {admin}");
            }
        }
        let mine = explore_rows(&pool, Some(member), false).await.unwrap();
        assert!(mine.iter().any(|r| r.name == nsfw && r.mine), "a member keeps it in yours");
        assert!(listed(&pool, Some(member)).await.unwrap().iter().any(|r| r.0 == nsfw && r.6));
        assert_eq!(crate::group_mod::server(&pool, &nsfw).await.unwrap(), nsfw, "the address opens it");
        assert!(add_member(&pool, stranger, &format!("nss{run}"), &nsfw).await.unwrap(), "anyone with the address joins");
        assert!(member_count(&pool, &nsfw).await.unwrap() == 2);
        sqlx::query("DELETE FROM groups WHERE name = ANY($1)").bind(vec![nsfw, plain]).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![member, stranger]).execute(&pool).await.unwrap();
    }

    #[test]
    fn badges() {
        assert_eq!(clean_badge(" vip ").unwrap(), "vip");
        assert_eq!(clean_badge("og\nfan").unwrap(), "og fan");
        assert_eq!(clean_badge("\u{200B}x\u{7}").unwrap(), "x");
        assert!(clean_badge("").is_err());
        assert!(clean_badge("   ").is_err());
        assert!(clean_badge(&"x".repeat(13)).is_err());
        assert_eq!(clean_badge("\u{1F916}").unwrap(), "\u{1F916}");
    }

    #[test]
    fn colors() {
        assert_eq!(clean_color("#5865F2").unwrap(), "#5865f2");
        assert_eq!(clean_color(" #abcdef ").unwrap(), "#abcdef");
        assert!(clean_color("5865f2").is_err());
        assert!(clean_color("#fff").is_err());
        assert!(clean_color("#12345g").is_err());
        assert!(clean_color("").is_err());
    }

    #[test]
    fn a_tab_title_is_trimmed_capped_and_blank_means_the_default() {
        assert_eq!(clean_tab_title("").unwrap(), None);
        assert_eq!(clean_tab_title("  \u{200b} \n ").unwrap(), None);
        assert_eq!(clean_tab_title("  #{channel}   /\n{group} ").unwrap().as_deref(), Some("#{channel} / {group}"));
        assert_eq!(clean_tab_title(&"é".repeat(MAX_TAB_TITLE_CHARS)).unwrap().map(|t| t.chars().count()), Some(MAX_TAB_TITLE_CHARS));
        assert_eq!(clean_tab_title(&"x".repeat(MAX_TAB_TITLE_CHARS + 1)).unwrap_err().status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn text_colors_are_hex_or_auto() {
        assert_eq!(clean_text_color(None).unwrap(), None);
        assert_eq!(clean_text_color(Some("")).unwrap(), None);
        assert_eq!(clean_text_color(Some(" auto ")).unwrap(), None);
        assert_eq!(clean_text_color(Some("#FFFFFF")).unwrap().as_deref(), Some("#ffffff"));
        assert_eq!(clean_text_color(Some("#000000")).unwrap().as_deref(), Some("#000000"));
        for bad in ["white", "#fff", "000000", "#12345g", "#ffffff\" onload=\"x"] {
            assert_eq!(clean_text_color(Some(bad)).unwrap_err().status(), StatusCode::BAD_REQUEST, "{bad}");
        }
    }

    #[test]
    fn group_names_follow_the_name_rule() {
        assert_eq!(group_name(" VIP ").unwrap(), "vip");
        assert!(group_name("").is_err());
        assert!(group_name("a b").is_err());
        assert!(group_name(&"a".repeat(33)).is_err());
    }

    #[test]
    fn the_digits_fit_the_name() {
        assert_eq!(tagged("gaming", 42), "gaming-0042");
        let slug = tagged(&"a".repeat(32), 7);
        assert_eq!(slug.len(), 32);
        assert!(slug.ends_with("-0007"));
        assert!(valid_name(&slug));
    }

    #[test]
    fn the_cap_on_owning_is_said_by_its_size() {
        assert_eq!(owned_cap_words(1), "a group already. one each");
        assert_eq!(owned_cap_words(2), "2 groups already. that is the cap");
        assert_eq!(owned_cap_words(5), "5 groups already. that is the cap");
    }

    #[test]
    fn the_cap_on_owning_stays_within_the_cap_on_being_in() {
        assert_eq!(groups_per_owner_from(Some("1000")), GROUPS_PER_MEMBER);
        assert_eq!(groups_per_owner_from(Some("10")), 10);
        assert_eq!(groups_per_owner_from(Some("8")), 8);
        assert_eq!(groups_per_owner_from(Some("2")), 2);
        assert_eq!(groups_per_owner_from(Some("1")), 1);
        assert_eq!(groups_per_owner_from(Some(" 3 ")), 3);
        for raw in [None, Some(""), Some("  "), Some("0"), Some("-3"), Some("x")] {
            assert_eq!(groups_per_owner_from(raw), DEFAULT_GROUPS_PER_OWNER, "{raw:?}");
        }
    }

    #[test]
    fn about_is_capped() {
        assert_eq!(clean_about("  hi  "), "hi");
        assert_eq!(clean_about(&"x".repeat(300)).chars().count(), MAX_ABOUT_CHARS);
    }

    #[test]
    fn channel_names_keep_the_history_words_free() {
        assert!(channel_names("vip", "before").is_err());
        assert!(channel_names("vip", "search").is_err());
        assert!(channel_names("vip", "by").is_err());
        assert!(channel_names("vip", "around").is_err());
        assert!(channel_names("bot", "general").is_err());
        assert_eq!(channel_names("VIP", "General").unwrap(), ("vip".into(), "general".into()));
    }

    #[test]
    fn a_channel_is_text_unless_it_asks_for_voice() {
        assert_eq!(channel_kind(None).unwrap(), "text");
        assert_eq!(channel_kind(Some("text")).unwrap(), "text");
        assert_eq!(channel_kind(Some("voice")).unwrap(), "voice");
        assert!(channel_kind(Some("video")).is_err());
        assert!(channel_kind(Some("Voice")).is_err());
        assert!(channel_kind(Some("")).is_err());
    }

    #[test]
    fn each_kind_has_its_own_cap() {
        assert_eq!(channels_full("voice", 3), None);
        assert_eq!(channels_full("voice", 4).as_deref(), Some("voice channels: 4 at most"));
        assert_eq!(channels_full("voice", 6).as_deref(), Some("voice channels: 4 at most"));
        assert_eq!(channels_full("text", 19), None);
        assert_eq!(channels_full("text", 20).as_deref(), Some("text channels: 20 at most"));
    }

    async fn group_with(pool: &PgPool, who: Uuid, name: &str, text: usize, voice: usize) {
        sqlx::query("INSERT INTO groups (name, badge, color, created_by_id) VALUES ($1, 'T', '#ffffff', $2)").bind(name).bind(who).execute(pool).await.unwrap();
        let kinds = std::iter::repeat("text").take(text).chain(std::iter::repeat("voice").take(voice));
        for (i, kind) in kinds.enumerate() {
            let channel = if i == 0 { GENERAL.to_string() } else { format!("{kind}-{i}") };
            sqlx::query("INSERT INTO channels (server, name, created_by_id, position, kind, home) VALUES ($1, $2, $3, $4, $5, $6)")
                .bind(name)
                .bind(&channel)
                .bind(who)
                .bind(i as i32)
                .bind(kind)
                .bind(i == 0)
                .execute(pool)
                .await
                .unwrap();
        }
    }

    async fn count_of(pool: &PgPool, server: &str, kind: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM channels WHERE server = $1 AND kind = $2").bind(server).bind(kind).fetch_one(pool).await.unwrap()
    }

    #[tokio::test]
    #[ignore]
    async fn voice_channels_stop_at_four() {
        use axum::response::IntoResponse;
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let who = crate::auth::tests::row(&pool, &format!("vcap-{run}"), Some("hash")).await;

        let fresh = format!("vcap-new-{run}");
        group_with(&pool, who, &fresh, 1, 1).await;
        for i in 2..=4 {
            add_channel(&pool, &fresh, &format!("talk-{i}"), "", who, "voice").await.expect("under the cap");
        }
        let err = add_channel(&pool, &fresh, "talk-5", "", who, "voice").await.expect_err("past the cap");
        assert_eq!(err.message(), "voice channels: 4 at most");
        assert_eq!(err.into_response().status(), StatusCode::FORBIDDEN);
        assert_eq!(count_of(&pool, &fresh, "voice").await, 4);
        add_channel(&pool, &fresh, "clips", "", who, "text").await.expect("text is counted alone");
        let last: String = sqlx::query_scalar("SELECT name FROM channels WHERE server = $1 ORDER BY position DESC LIMIT 1").bind(&fresh).fetch_one(&pool).await.unwrap();
        assert_eq!(last, "clips");

        let old = format!("vcap-old-{run}");
        group_with(&pool, who, &old, 1, 6).await;
        let err = add_channel(&pool, &old, "talk-7", "", who, "voice").await.expect_err("over the cap already");
        assert_eq!(err.message(), "voice channels: 4 at most");
        assert_eq!(count_of(&pool, &old, "voice").await, 6, "nothing is deleted");

        let text = format!("vcap-text-{run}");
        group_with(&pool, who, &text, 19, 4).await;
        add_channel(&pool, &text, "twentieth", "", who, "text").await.expect("the 20th text channel");
        let err = add_channel(&pool, &text, "one-more", "", who, "text").await.expect_err("past 20 text");
        assert_eq!(err.message(), "text channels: 20 at most");
        assert_eq!(count_of(&pool, &text, "text").await, 20);

        let err = add_channel(&pool, &old, GENERAL, "", who, "text").await.expect_err("taken");
        assert_eq!(err.into_response().status(), StatusCode::CONFLICT);

        sqlx::query("DELETE FROM groups WHERE name = ANY($1)").bind(vec![fresh, old, text]).execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = $1").bind(who).execute(&pool).await.unwrap();
    }

    #[test]
    fn the_shown_title_falls_back_to_the_bare_slug() {
        assert_eq!(shown_title("t4t-7236", None), "t4t");
        assert_eq!(shown_title("t4t-7236", Some("")), "t4t");
        assert_eq!(shown_title("t4t-7236", Some("bunni")), "bunni");
        assert_eq!(shown_title("bunni", None), "bunni");
        assert_eq!(shown_title("123", None), "123");
        assert_eq!(shown_title("-0001", None), "-0001");
    }

    #[test]
    fn a_rename_wait_says_the_days_left() {
        use axum::response::IntoResponse;
        let err = rename_wait(142);
        assert_eq!(err.message(), "rename in 142d");
        assert_eq!(err.3, Some("rename_cooldown"));
        assert_eq!(err.into_response().status(), StatusCode::CONFLICT);
    }

    #[test]
    fn only_a_group_path_names_a_segment() {
        assert_eq!(group_segment("/api/groups/t4t-7236"), Some(("t4t-7236", "")));
        assert_eq!(group_segment("/api/groups/t4t-7236/channels/general"), Some(("t4t-7236", "/channels/general")));
        assert_eq!(group_segment("/api/groups/bot/join"), None);
        assert_eq!(group_segment("/api/groups/join/AbC123"), None);
        assert!(reserved_group("join") && reserved_group("bot") && !reserved_group("joiners"));
        assert_eq!(group_segment("/api/groups/"), None);
        assert_eq!(group_segment("/api/groups/A%20B"), None);
        assert_eq!(group_segment("/api/groupsx/a"), None);
        assert_eq!(group_segment("/api/explore"), None);
    }

    #[test]
    fn a_slug_keeps_the_tag() {
        assert_eq!(slug_for("gay", Some(7236)), "gay-7236");
        assert_eq!(slug_for("gay", Some(7)), "gay-0007");
        assert_eq!(slug_for("bunni", None), "bunni");
        assert_eq!(slug_for(&"x".repeat(32), Some(1)).len(), 32);
    }

    #[tokio::test]
    #[ignore]
    async fn a_group_renames_once_per_180_days() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("ren{run}-");
        let name = format!("ren{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        let (slug, tag) = make_group(&pool, who, &name, &format!("{prefix}old"), "T", "#ffffff", "", true, 2).await.expect("made");
        let (other, _) = make_group(&pool, who, &name, &format!("{prefix}new"), "T", "#ffffff", "", true, 2).await.expect("made another");
        assert_eq!(rename_group(&pool, &slug, "BAD NAME!").await.err().unwrap().status(), StatusCode::BAD_REQUEST);
        assert_eq!(rename_group(&pool, &slug, &"x".repeat(33)).await.err().unwrap().status(), StatusCode::BAD_REQUEST);
        assert_eq!(rename_group(&pool, &slug, "").await.err().unwrap().status(), StatusCode::BAD_REQUEST);
        assert_eq!(rename_group(&pool, &slug, "bot").await.err().unwrap().status(), StatusCode::CONFLICT);
        assert_eq!(rename_group(&pool, &format!("{prefix}none"), "fine").await.err().unwrap().status(), StatusCode::NOT_FOUND);
        let same = rename_group(&pool, &slug, &format!("{prefix}old")).await.expect("same name is a no-op");
        assert_eq!((same.title.as_str(), same.renamed_at, same.slug.as_str()), (format!("{prefix}old").as_str(), None, slug.as_str()));
        let first = rename_group(&pool, &slug, &format!(" {}New ", prefix.to_uppercase())).await.expect("first rename");
        assert_eq!(first.title, format!("{prefix}new"));
        assert!(first.renamed_at.is_some());
        assert_eq!(first.slug, tagged(&format!("{prefix}new"), tag));
        let stored: (String, Option<String>, Option<String>) = sqlx::query_as("SELECT name, title, slug FROM groups WHERE name = $1").bind(&slug).fetch_one(&pool).await.unwrap();
        assert_eq!(stored, (slug.clone(), Some(format!("{prefix}new")), Some(first.slug.clone())));
        assert!(member(&pool, who, &slug).await.unwrap());
        assert_eq!(key_of(&pool, &first.slug).await.unwrap().as_deref(), Some(slug.as_str()));
        assert_eq!(key_of(&pool, &slug).await.unwrap().as_deref(), Some(slug.as_str()));
        assert_eq!(alias_of(&pool, &first.slug).await.unwrap().as_deref(), Some(slug.as_str()));
        assert_eq!(alias_of(&pool, &slug).await.unwrap(), None);
        assert_eq!(slug_of(&pool, &slug).await.unwrap().as_deref(), Some(first.slug.as_str()));
        assert_eq!(crate::group_mod::server(&pool, &first.slug).await.unwrap(), slug);
        assert_eq!(badges_named(&pool, std::slice::from_ref(&slug)).await.unwrap()[0].title.as_deref(), Some(format!("{prefix}new").as_str()));
        let err = rename_group(&pool, &slug, &format!("{prefix}again")).await.err().expect("second rename too soon");
        assert_eq!(err.status(), StatusCode::CONFLICT);
        assert_eq!(err.message(), "rename in 180d");
        sqlx::query("UPDATE groups SET renamed_at = now() - interval '179 days' WHERE name = $1").bind(&slug).execute(&pool).await.unwrap();
        assert_eq!(rename_group(&pool, &slug, &format!("{prefix}again")).await.err().expect("a day short").message(), "rename in 1d");
        sqlx::query("UPDATE groups SET renamed_at = now() - interval '180 days' WHERE name = $1").bind(&slug).execute(&pool).await.unwrap();
        let again = rename_group(&pool, &slug, &format!("{prefix}again")).await.expect("after 180 days");
        assert_eq!(again.title, format!("{prefix}again"));
        for old in [&slug, &first.slug, &again.slug] {
            assert_eq!(key_of(&pool, old).await.unwrap().as_deref(), Some(slug.as_str()), "{old} still opens the group");
        }
        assert_eq!(slug_of(&pool, &slug).await.unwrap().as_deref(), Some(again.slug.as_str()));
        sqlx::query("UPDATE groups SET renamed_at = now() - interval '200 days' WHERE name = $1").bind(&other).execute(&pool).await.unwrap();
        let other_tag: i32 = sqlx::query_scalar("SELECT tag FROM groups WHERE name = $1").bind(&other).fetch_one(&pool).await.unwrap();
        if other_tag != tag {
            let shared = rename_group(&pool, &other, &format!("{prefix}again")).await.expect("titles are not unique, slugs are");
            assert_ne!(shared.slug, again.slug);
        }
        sqlx::query("UPDATE groups SET tag = $2, title = 'placeholder', renamed_at = now() - interval '200 days' WHERE name = $1").bind(&other).bind(tag).execute(&pool).await.unwrap();
        assert_eq!(rename_group(&pool, &other, &format!("{prefix}new")).await.err().expect("an old slug is kept").message(), "name taken");
        assert_eq!(rename_group(&pool, &other, &format!("{prefix}again")).await.err().expect("a live slug is kept").message(), "name taken");
        sqlx::query("UPDATE groups SET renamed_at = now() - interval '200 days' WHERE name = $1").bind(&slug).execute(&pool).await.unwrap();
        let back = rename_group(&pool, &slug, &format!("{prefix}old")).await.expect("back to the first name");
        assert_eq!(back.slug, slug);
        let col: Option<String> = sqlx::query_scalar("SELECT slug FROM groups WHERE name = $1").bind(&slug).fetch_one(&pool).await.unwrap();
        assert_eq!(col, None);
        assert_eq!(key_of(&pool, &again.slug).await.unwrap().as_deref(), Some(slug.as_str()));
        let held: i64 = sqlx::query_scalar("SELECT count(*) FROM group_slugs WHERE group_name = $1").bind(&slug).fetch_one(&pool).await.unwrap();
        assert_eq!(held, 2);
        clean_up(&pool, &prefix, who).await;
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM group_slugs WHERE slug LIKE $1").bind(format!("{prefix}%")).fetch_one(&pool).await.unwrap();
        assert_eq!(left, 0);
    }

    #[tokio::test]
    #[ignore]
    async fn a_new_group_never_takes_an_old_slug() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("cl{run}-");
        let name = format!("cl{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        let (slug, _) = make_group(&pool, who, &name, &format!("{prefix}a"), "T", "#ffffff", "", true, 2).await.expect("made");
        let taken: Vec<String> = (0..10_000).map(|t| tagged(&format!("{prefix}b"), t)).collect();
        sqlx::query("INSERT INTO group_slugs (slug, group_name) SELECT s, $2 FROM unnest($1::text[]) AS s").bind(&taken).bind(&slug).execute(&pool).await.unwrap();
        let err = make_group(&pool, who, &name, &format!("{prefix}b"), "T", "#ffffff", "", true, 2).await.expect_err("every slug for it is kept");
        assert_eq!(err.message(), "name taken");
        clean_up(&pool, &prefix, who).await;
    }

    async fn bare_groups(pool: &PgPool, prefix: &str, count: usize) -> Vec<String> {
        let names: Vec<String> = (0..count).map(|i| format!("{prefix}{i}")).collect();
        sqlx::query("INSERT INTO groups (name, badge, color) SELECT n, 'T', '#ffffff' FROM unnest($1::text[]) AS n").bind(&names).execute(pool).await.unwrap();
        names
    }

    async fn memberships_of(pool: &PgPool, user: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM memberships WHERE user_id = $1").bind(user).fetch_one(pool).await.unwrap()
    }

    async fn clean_up(pool: &PgPool, prefix: &str, user: Uuid) {
        sqlx::query("DELETE FROM groups WHERE name LIKE $1").bind(format!("{prefix}%")).execute(pool).await.unwrap();
        sqlx::query("DELETE FROM streamers WHERE id = $1").bind(user).execute(pool).await.unwrap();
    }

    fn is_group_limit(err: ApiError) {
        use axum::response::IntoResponse;
        assert_eq!(err.message(), "you can be in up to 100 groups");
        assert_eq!(err.3, Some("group_limit"));
        assert_eq!(err.into_response().status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    #[ignore]
    async fn the_hundredth_group_fits_and_the_next_is_refused() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("cap{run}-");
        let name = format!("cap{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        let groups = bare_groups(&pool, &prefix, 101).await;
        for group in &groups[..99] {
            assert!(add_member(&pool, who, &name, group).await.unwrap());
        }
        assert!(add_member(&pool, who, &name, &groups[99]).await.expect("the 100th"));
        assert_eq!(memberships_of(&pool, who).await, 100);
        assert!(!add_member(&pool, who, &name, &groups[0]).await.expect("already in it"));
        is_group_limit(add_member(&pool, who, &name, &groups[100]).await.expect_err("the 101st"));
        is_group_limit(make_group(&pool, who, &name, &format!("{prefix}made"), "T", "#ffffff", "", true, 2).await.expect_err("making one is joining one"));
        assert_eq!(memberships_of(&pool, who).await, 100);
        assert!(drop_member(&pool, who, &groups[0]).await.unwrap().0);
        let (slug, _) = make_group(&pool, who, &name, &format!("{prefix}made"), "T", "#ffffff", "", true, 2).await.expect("room again after leaving");
        assert!(slug.starts_with(&prefix));
        assert_eq!(memberships_of(&pool, who).await, 100);
        clean_up(&pool, &prefix, who).await;
    }

    #[tokio::test]
    #[ignore]
    async fn the_owner_cap_still_holds_under_the_member_cap() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("own{run}-");
        let name = format!("own{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        make_group(&pool, who, &name, &format!("{prefix}a"), "T", "#ffffff", "", true, 2).await.expect("first");
        make_group(&pool, who, &name, &format!("{prefix}b"), "T", "#ffffff", "", true, 2).await.expect("second");
        let err = make_group(&pool, who, &name, &format!("{prefix}c"), "T", "#ffffff", "", true, 2).await.expect_err("third");
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert_eq!(memberships_of(&pool, who).await, 2);
        clean_up(&pool, &prefix, who).await;
    }

    #[tokio::test]
    #[ignore]
    async fn a_per_user_cap_overrides_the_default_and_null_goes_back() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("ovr{run}-");
        let name = format!("ovr{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        assert_eq!(owner_cap(&pool, who, 2).await.unwrap(), 2);
        sqlx::query("UPDATE streamers SET groups_cap = 3 WHERE id = $1").bind(who).execute(&pool).await.unwrap();
        assert_eq!(owner_cap(&pool, who, 2).await.unwrap(), 3);
        make_group(&pool, who, &name, &format!("{prefix}a"), "T", "#ffffff", "", true, 2).await.expect("first");
        make_group(&pool, who, &name, &format!("{prefix}b"), "T", "#ffffff", "", true, 2).await.expect("second");
        make_group(&pool, who, &name, &format!("{prefix}c"), "T", "#ffffff", "", true, 2).await.expect("third fits the override");
        let err = make_group(&pool, who, &name, &format!("{prefix}d"), "T", "#ffffff", "", true, 2).await.expect_err("fourth");
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert!(err.message().contains("3 groups already"));
        sqlx::query("UPDATE streamers SET groups_cap = NULL WHERE id = $1").bind(who).execute(&pool).await.unwrap();
        assert_eq!(owner_cap(&pool, who, 2).await.unwrap(), 2);
        let err = make_group(&pool, who, &name, &format!("{prefix}e"), "T", "#ffffff", "", true, 2).await.expect_err("back to the default");
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert!(sqlx::query("UPDATE streamers SET groups_cap = 0 WHERE id = $1").bind(who).execute(&pool).await.is_err());
        assert!(sqlx::query("UPDATE streamers SET groups_cap = 101 WHERE id = $1").bind(who).execute(&pool).await.is_err());
        assert_eq!(memberships_of(&pool, who).await, 3);
        clean_up(&pool, &prefix, who).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn concurrent_joins_cannot_pass_the_cap() {
        let pool = crate::auth::tests::test_db().await;
        let url = std::env::var("TEST_DATABASE_URL").unwrap();
        let wide = sqlx::postgres::PgPoolOptions::new().max_connections(16).connect(&url).await.unwrap();
        let run = std::process::id();
        let prefix = format!("race{run}-");
        let name = format!("race{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        let groups = bare_groups(&pool, &prefix, 120).await;
        for group in &groups[..95] {
            add_member(&pool, who, &name, group).await.unwrap();
        }
        let mut set = tokio::task::JoinSet::new();
        for group in groups[95..].iter().cloned() {
            let db = wide.clone();
            let name = name.clone();
            set.spawn(async move { add_member(&db, who, &name, &group).await });
        }
        let (mut joined, mut refused) = (0, 0);
        while let Some(done) = set.join_next().await {
            match done.unwrap() {
                Ok(true) => joined += 1,
                Ok(false) => panic!("not in these yet"),
                Err(err) => {
                    is_group_limit(err);
                    refused += 1;
                }
            }
        }
        assert_eq!((joined, refused), (5, 20));
        assert_eq!(memberships_of(&pool, who).await, 100);
        clean_up(&pool, &prefix, who).await;
    }

    #[tokio::test]
    #[ignore]
    async fn only_members_favorite_and_leaving_drops_it() {
        let pool = crate::auth::tests::test_db().await;
        let run = std::process::id();
        let prefix = format!("fav{run}-");
        let name = format!("fav{run}");
        let who = crate::auth::tests::row(&pool, &name, Some("hash")).await;
        let groups = bare_groups(&pool, &prefix, 2).await;
        let favorites = |group: String| {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM user_group_favorites WHERE user_id = $1 AND group_name = $2")
                    .bind(who)
                    .bind(group)
                    .fetch_one(&pool)
                    .await
                    .unwrap()
            }
        };
        let err = set_favorite(&pool, who, &groups[0], true).await.expect_err("not a member");
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert_eq!(set_favorite(&pool, who, &format!("{prefix}none"), true).await.expect_err("no group").status(), StatusCode::NOT_FOUND);
        assert_eq!(favorites(groups[0].clone()).await, 0);
        add_member(&pool, who, &name, &groups[0]).await.unwrap();
        add_member(&pool, who, &name, &groups[1]).await.unwrap();
        set_favorite(&pool, who, &groups[0], true).await.expect("a member");
        set_favorite(&pool, who, &groups[0], true).await.expect("twice is once");
        assert_eq!(favorites(groups[0].clone()).await, 1);
        set_favorite(&pool, who, &groups[1], true).await.unwrap();
        set_favorite(&pool, who, &groups[1], false).await.expect("unfavorite");
        assert_eq!(favorites(groups[1].clone()).await, 0);
        assert!(drop_member(&pool, who, &groups[0]).await.unwrap().0);
        assert_eq!(favorites(groups[0].clone()).await, 0, "leaving drops the favorite");
        assert_eq!(set_favorite(&pool, who, &groups[0], true).await.expect_err("left").status(), StatusCode::FORBIDDEN);
        add_member(&pool, who, &name, &groups[0]).await.unwrap();
        assert_eq!(favorites(groups[0].clone()).await, 0, "rejoining starts unstarred");
        clean_up(&pool, &prefix, who).await;
    }

    #[test]
    fn a_badge_serialises_plainly() {
        let b = Badge { name: "bot".into(), badge: "BOT".into(), color: "#5865f2".into(), icon: None, about: None, members: None, banner: None, title: None, text_color: None };
        let text = serde_json::to_string(&vec![b.clone()]).unwrap();
        assert_eq!(text, r##"[{"name":"bot","badge":"BOT","color":"#5865f2"}]"##);
        assert_eq!(serde_json::from_str::<Vec<Badge>>(&text).unwrap(), vec![b]);
        let vip = Badge { name: "vip".into(), badge: "VIP".into(), color: "#ff00aa".into(), icon: Some(1_700_000_000), about: None, members: None, banner: None, title: None, text_color: None };
        let text = serde_json::to_string(&vip).unwrap();
        assert_eq!(text, r##"{"name":"vip","badge":"VIP","color":"#ff00aa","icon":1700000000}"##);
        assert_eq!(serde_json::from_str::<Badge>(&text).unwrap(), vip);
        let card = Badge { about: Some("the vips".into()), members: Some(12), banner: Some(1_700_000_001), ..vip };
        let text = serde_json::to_string(&card).unwrap();
        assert_eq!(text, r##"{"name":"vip","badge":"VIP","color":"#ff00aa","icon":1700000000,"about":"the vips","members":12,"banner":1700000001}"##);
        assert_eq!(serde_json::from_str::<Badge>(&text).unwrap(), card);
        let row: BadgeRow = ("x".into(), "X".into(), "#000000".into(), None, String::new(), 3, None, Some(String::new()), None);
        assert_eq!(Badge::from(row).about, None);
        assert_eq!(Badge::from(("t4t-7236".into(), "T4T".into(), "#000000".into(), None, String::new(), 1, None, None, None)).title, None);
        let titled = Badge { title: Some("t4t".into()), ..card };
        let text = serde_json::to_string(&titled).unwrap();
        assert!(text.ends_with(r##""banner":1700000001,"title":"t4t"}"##));
        assert_eq!(serde_json::from_str::<Badge>(&text).unwrap(), titled);
        let inked = Badge { text_color: Some("#000000".into()), ..titled };
        let text = serde_json::to_string(&inked).unwrap();
        assert!(text.ends_with(r##""title":"t4t","text_color":"#000000"}"##));
        assert_eq!(serde_json::from_str::<Badge>(&text).unwrap(), inked);
        let row: BadgeRow = ("x".into(), "X".into(), "#000000".into(), None, String::new(), 3, None, None, Some("#ffeb3b".into()));
        assert_eq!(Badge::from(row).text_color.as_deref(), Some("#ffeb3b"));
    }
}
