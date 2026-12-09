use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::group::{line_ms, KEEP_LINES};
use crate::search::private;
use crate::{signed_in, App, Refusal};

const MAX_TZ_MINUTES: i64 = 14 * 60;
const MAX_ROOMS: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Window {
    pub(crate) start: i64,
    pub(crate) step: i64,
    pub(crate) n: i64,
}

pub(crate) fn window(range: &str, now: i64, tz_minutes: i64) -> Option<Window> {
    let (step, n) = match range {
        "24h" => (3600, 24),
        "7d" => (6 * 3600, 28),
        "30d" => (86400, 30),
        _ => return None,
    };
    let off = tz_minutes.clamp(-MAX_TZ_MINUTES, MAX_TZ_MINUTES) * 60;
    let end = (now + off).div_euclid(step) * step + step - off;
    Some(Window { start: end - n * step, step, n })
}

pub(crate) fn fill(n: i64, rows: &[(i32, i64)]) -> Vec<i64> {
    let mut out = vec![0; n.max(0) as usize];
    for &(i, c) in rows {
        if let Some(slot) = usize::try_from(i).ok().and_then(|i| out.get_mut(i)) {
            *slot += c;
        }
    }
    out
}

pub(crate) fn running(base: i64, per: &[i64]) -> Vec<i64> {
    per.iter()
        .scan(base, |acc, c| {
            *acc += c;
            Some(*acc)
        })
        .collect()
}

struct Counted {
    key: &'static str,
    table: &'static str,
    column: &'static str,
    cumulative: bool,
}

const COUNTED: [Counted; 11] = [
    Counted { key: "signups", table: "streamers", column: "created_at", cumulative: true },
    Counted { key: "groups", table: "groups", column: "created_at", cumulative: true },
    Counted { key: "joins", table: "memberships", column: "joined_at", cumulative: true },
    Counted { key: "follows", table: "follows", column: "followed_at", cumulative: true },
    Counted { key: "links", table: "oauth_identities", column: "created_at", cumulative: false },
    Counted { key: "channels", table: "channels", column: "created_at", cumulative: true },
    Counted { key: "emotes", table: "group_emotes", column: "created_at", cumulative: true },
    Counted { key: "bans", table: "bans", column: "banned_at", cumulative: false },
    Counted { key: "stream_bans", table: "stream_bans", column: "banned_at", cumulative: false },
    Counted { key: "destinations", table: "stream_destinations", column: "created_at", cumulative: false },
    Counted { key: "streams", table: "stream_sessions", column: "started_at", cumulative: true },
];

async fn per_bucket(app: &App, w: Window, table: &str, column: &str) -> Result<Vec<i64>, sqlx::Error> {
    let sql = format!(
        "SELECT floor((EXTRACT(EPOCH FROM {column}) - $1) / $2)::int, count(*)
         FROM {table}
         WHERE {column} >= to_timestamp($1) AND {column} < to_timestamp($1 + $2 * $3)
         GROUP BY 1"
    );
    let rows: Vec<(i32, i64)> = sqlx::query_as(&sql).bind(w.start as f64).bind(w.step as f64).bind(w.n as f64).fetch_all(&app.db).await?;
    Ok(fill(w.n, &rows))
}

async fn before(app: &App, w: Window, table: &str, column: &str) -> Result<i64, sqlx::Error> {
    let sql = format!("SELECT count(*) FROM {table} WHERE {column} < to_timestamp($1)");
    sqlx::query_scalar(&sql).bind(w.start as f64).fetch_one(&app.db).await
}

async fn live(app: &App, w: Window) -> Result<(Vec<i64>, Vec<i64>), sqlx::Error> {
    let rows: Vec<(i32, i64, i64)> = sqlx::query_as(
        "SELECT g.i, count(ss.started_at), COALESCE(max(ss.peak_viewers), 0)::bigint
         FROM generate_series(0, $3::int - 1) AS g(i)
         LEFT JOIN stream_sessions ss
           ON ss.started_at < to_timestamp($1 + $2 * (g.i + 1))
          AND (ss.ended_at IS NULL OR ss.ended_at >= to_timestamp($1 + $2 * g.i))
         GROUP BY g.i",
    )
    .bind(w.start as f64)
    .bind(w.step as f64)
    .bind(w.n as i32)
    .fetch_all(&app.db)
    .await?;
    let streams: Vec<(i32, i64)> = rows.iter().map(|&(i, c, _)| (i, c)).collect();
    let peaks: Vec<(i32, i64)> = rows.iter().map(|&(i, _, p)| (i, p)).collect();
    Ok((fill(w.n, &streams), fill(w.n, &peaks)))
}

pub(crate) fn bucket_of(w: Window, ms: i64) -> Option<i32> {
    let i = (ms.div_euclid(1000) - w.start).div_euclid(w.step);
    (0..w.n).contains(&i).then_some(i as i32)
}

async fn chat_rooms(app: &App) -> Result<Vec<String>, redis::RedisError> {
    let mut r = app.redis.clone();
    let mut cursor: u64 = 0;
    let mut keys = Vec::new();
    loop {
        let (next, got): (u64, Vec<String>) = redis::cmd("SCAN").arg(cursor).arg("MATCH").arg("chat:*").arg("COUNT").arg(1000).arg("TYPE").arg("stream").query_async(&mut r).await?;
        keys.extend(got);
        cursor = next;
        if cursor == 0 || keys.len() >= MAX_ROOMS {
            break;
        }
    }
    keys.sort();
    keys.dedup();
    keys.truncate(MAX_ROOMS);
    Ok(keys)
}

type Lines = Vec<(String, Vec<String>)>;

async fn messages(app: &App, w: Window) -> Result<Value, redis::RedisError> {
    let rooms = chat_rooms(app).await?;
    if rooms.is_empty() {
        return Ok(json!({ "per": vec![0; w.n as usize], "rooms": 0, "floor": false }));
    }
    let mut pipe = redis::pipe();
    for k in &rooms {
        pipe.cmd("XRANGE").arg(k).arg(w.start * 1000).arg("+").arg("COUNT").arg(KEEP_LINES);
        pipe.cmd("XRANGE").arg(k).arg("-").arg("+").arg("COUNT").arg(1);
        pipe.cmd("XLEN").arg(k);
    }
    let got: Vec<redis::Value> = pipe.query_async(&mut app.redis.clone()).await?;
    let mut rows: Vec<(i32, i64)> = Vec::new();
    let mut floor = false;
    for chunk in got.chunks(3) {
        let [recent, oldest, len] = chunk else { continue };
        let recent: Lines = redis::from_redis_value(recent.clone()).unwrap_or_default();
        let oldest: Lines = redis::from_redis_value(oldest.clone()).unwrap_or_default();
        let len: i64 = redis::from_redis_value(len.clone()).unwrap_or(0);
        let first = oldest.first().and_then(|(id, _)| line_ms(id));
        if len >= KEEP_LINES && first.is_some_and(|ms| ms > w.start * 1000) {
            floor = true;
        }
        rows.extend(recent.iter().filter_map(|(id, _)| bucket_of(w, line_ms(id)?)).map(|i| (i, 1)));
    }
    Ok(json!({ "per": fill(w.n, &rows), "rooms": rooms.len(), "floor": floor }))
}

type Totals = (i64, i64, i64, i64, i64, i64, i64, i64, i64, i64, i64, i64, i64);

async fn totals(app: &App) -> Result<Value, sqlx::Error> {
    let t: Totals = sqlx::query_as(
        "SELECT
            (SELECT count(*) FROM streamers),
            (SELECT count(*) FROM streamers WHERE NOT is_test),
            (SELECT count(*) FROM groups),
            (SELECT count(*) FROM memberships),
            (SELECT count(*) FROM follows),
            (SELECT count(*) FROM dms),
            (SELECT count(*) FROM chat_lines),
            (SELECT count(*) FROM stream_sessions),
            (SELECT count(*) FROM stream_sessions WHERE ended_at IS NULL),
            (SELECT count(DISTINCT user_id) FROM logins WHERE last_seen > now() - interval '24 hours'),
            (SELECT count(DISTINCT user_id) FROM logins WHERE last_seen > now() - interval '7 days'),
            (SELECT count(*) FROM channels),
            (SELECT count(*) FROM group_emotes)",
    )
    .fetch_one(&app.db)
    .await?;
    Ok(json!({
        "users": t.0, "real_users": t.1, "groups": t.2, "joins": t.3, "follows": t.4, "dms": t.5, "messages": t.6,
        "streams": t.7, "live_now": t.8, "active_24h": t.9, "active_7d": t.10, "channels": t.11, "emotes": t.12
    }))
}

#[derive(Deserialize)]
pub(crate) struct OverviewQuery {
    range: Option<String>,
    tz: Option<i64>,
}

pub(crate) async fn overview(State(app): State<App>, headers: HeaderMap, Query(q): Query<OverviewQuery>) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let range = q.range.unwrap_or_else(|| "7d".into());
    let Some(w) = window(&range, Utc::now().timestamp(), q.tz.unwrap_or(0)) else {
        return Err(Refusal(StatusCode::BAD_REQUEST, "range: 24h, 7d or 30d", "range"));
    };
    let mut series = Map::new();
    let mut cumulative = Map::new();
    for c in &COUNTED {
        let per = per_bucket(&app, w, c.table, c.column).await?;
        if c.cumulative {
            let base = before(&app, w, c.table, c.column).await?;
            cumulative.insert(c.key.into(), json!(running(base, &per)));
        }
        series.insert(c.key.into(), json!(per));
    }
    let (streams, peaks) = live(&app, w).await?;
    series.insert("live".into(), json!(streams));
    series.insert("peak_viewers".into(), json!(peaks));
    let chat = match messages(&app, w).await {
        Ok(v) => v,
        Err(e) => {
            log::warn!("overview chat counts: {e}");
            Value::Null
        }
    };
    Ok(private(json!({
        "range": range,
        "start": w.start,
        "step": w.step,
        "n": w.n,
        "series": series,
        "cumulative": cumulative,
        "messages": chat,
        "totals": totals(&app).await?,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_buckets_line_up_with_local_midnight() {
        let now = 1_765_260_000;
        let w = window("30d", now, -360).unwrap();
        assert_eq!(w.step, 86400);
        assert_eq!(w.n, 30);
        assert_eq!((w.start - 6 * 3600).rem_euclid(86400), 0);
        let end = w.start + w.n * w.step;
        assert!(end > now && end - now <= 86400);
    }

    #[test]
    fn hour_buckets_end_after_now() {
        let w = window("24h", 7200 + 5, 0).unwrap();
        assert_eq!(w, Window { start: 7200 + 3600 - 24 * 3600, step: 3600, n: 24 });
    }

    #[test]
    fn unknown_ranges_and_wild_offsets_are_handled() {
        assert!(window("1y", 0, 0).is_none());
        assert_eq!(window("7d", 0, 99_999), window("7d", 0, MAX_TZ_MINUTES));
    }

    #[test]
    fn lines_land_in_their_bucket() {
        let w = Window { start: 1000, step: 100, n: 3 };
        assert_eq!(bucket_of(w, 1_000_000), Some(0));
        assert_eq!(bucket_of(w, 1_299_999), Some(2));
        assert_eq!(bucket_of(w, 1_300_000), None);
        assert_eq!(bucket_of(w, 999_999), None);
    }

    #[test]
    fn fill_drops_out_of_range_buckets() {
        assert_eq!(fill(3, &[(0, 2), (2, 1), (5, 9), (-1, 4)]), vec![2, 0, 1]);
    }

    #[test]
    fn running_totals_start_from_the_base() {
        assert_eq!(running(10, &[0, 2, 1]), vec![10, 12, 13]);
    }
}
