use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method};
use axum::middleware::Next;
use axum::response::Response;
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgPool, PgPoolOptions};

use crate::AppState;

pub(crate) const MAX_LAG_SECS: f64 = 2.0;
pub(crate) const BREAKER_SECS: i64 = 30;
pub(crate) const WRITE_MEMORY_SECS: u64 = 10;
const WATCH_EVERY: Duration = Duration::from_secs(2);
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const POOL_SIZE: u32 = 4;

pub(crate) struct Replica {
    pub(crate) pool: PgPool,
    ok: AtomicBool,
    broken_until: AtomicI64,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

pub(crate) fn caught_up(streaming: bool, lag_secs: Option<f64>) -> bool {
    streaming && lag_secs.is_some_and(|l| l <= MAX_LAG_SECS)
}

impl Replica {
    pub(crate) fn from_env() -> Option<Arc<Replica>> {
        let url = std::env::var("DATABASE_REPLICA_URL").ok().filter(|u| !u.trim().is_empty())?;
        let pool = PgPoolOptions::new().max_connections(POOL_SIZE).acquire_timeout(Duration::from_secs(1)).connect_lazy(&url).ok()?;
        let r = Arc::new(Replica { pool, ok: AtomicBool::new(false), broken_until: AtomicI64::new(0) });
        tokio::spawn(watch(r.clone()));
        log::info!("read replica configured: opt-in routes read from it while it is under {MAX_LAG_SECS}s behind");
        Some(r)
    }

    pub(crate) fn usable(&self, at: i64) -> bool {
        self.ok.load(Ordering::Relaxed) && at >= self.broken_until.load(Ordering::Relaxed)
    }

    pub(crate) fn trip(&self, at: i64) {
        if self.broken_until.swap(at + BREAKER_SECS, Ordering::Relaxed) < at {
            log::warn!("read replica failed: reading from the primary for {BREAKER_SECS}s");
        }
    }

    #[cfg(test)]
    pub(crate) fn set_ok(&self, ok: bool) {
        self.ok.store(ok, Ordering::Relaxed);
    }
}

async fn lag(pool: &PgPool) -> Result<(bool, Option<f64>), sqlx::Error> {
    sqlx::query_as::<_, (bool, Option<f64>)>(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming'), \
         CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0::float8 \
         ELSE EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp())::float8 END",
    )
    .fetch_one(pool)
    .await
}

async fn watch(r: Arc<Replica>) {
    let mut tick = tokio::time::interval(WATCH_EVERY);
    loop {
        tick.tick().await;
        let fresh = match tokio::time::timeout(PROBE_TIMEOUT * 2, lag(&r.pool)).await {
            Ok(Ok((streaming, lag))) => caught_up(streaming, lag),
            _ => false,
        };
        if r.ok.swap(fresh, Ordering::Relaxed) != fresh {
            log::info!("read replica {}", if fresh { "in the pool" } else { "out of the pool (lagging or unreachable)" });
        }
    }
}

pub(crate) fn writer_key(headers: &HeaderMap) -> String {
    let who = crate::auth::cookie_token(headers).unwrap_or_else(|| crate::auth::client_ip(headers));
    let h = Sha256::digest(who.as_bytes());
    format!("replica:wrote:{}", h.iter().take(16).map(|b| format!("{b:02x}")).collect::<String>())
}

pub(crate) fn is_write(method: &Method) -> bool {
    !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

pub(crate) async fn remember_writes(State(s): State<AppState>, req: Request, next: Next) -> Response {
    if s.replica.is_none() || !is_write(req.method()) {
        return next.run(req).await;
    }
    let key = writer_key(req.headers());
    let res = next.run(req).await;
    if res.status().is_success() || res.status().is_redirection() {
        if let Ok(lsn) = sqlx::query_scalar::<_, String>("SELECT pg_current_wal_lsn()::text").fetch_one(&s.db).await {
            let _: Result<(), _> = redis::cmd("SET").arg(&key).arg(&lsn).arg("EX").arg(WRITE_MEMORY_SECS).query_async(&mut s.redis.clone()).await;
        }
    }
    res
}

pub(crate) async fn reads(s: &AppState, headers: &HeaderMap) -> Option<Arc<Replica>> {
    let r = s.replica.clone()?;
    let at = now();
    if !r.usable(at) {
        return None;
    }
    let wrote: Option<String> = redis::cmd("GET").arg(writer_key(headers)).query_async(&mut s.redis.clone()).await.unwrap_or(None);
    let Some(lsn) = wrote else { return Some(r) };
    match tokio::time::timeout(PROBE_TIMEOUT, sqlx::query_scalar::<_, bool>("SELECT pg_last_wal_replay_lsn() >= $1::pg_lsn").bind(&lsn).fetch_one(&r.pool)).await {
        Ok(Ok(true)) => Some(r),
        Ok(Ok(false)) => None,
        _ => {
            r.trip(at);
            None
        }
    }
}

pub(crate) fn failed(r: &Replica) {
    r.trip(now());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_streaming_replica_under_two_seconds_reads() {
        assert!(caught_up(true, Some(0.0)));
        assert!(caught_up(true, Some(2.0)));
        assert!(!caught_up(true, Some(2.5)));
        assert!(!caught_up(false, Some(0.0)));
        assert!(!caught_up(true, None));
    }

    #[tokio::test]
    async fn the_breaker_keeps_reads_on_the_primary_for_thirty_seconds() {
        let r = Replica { pool: PgPoolOptions::new().connect_lazy("postgres://x@127.0.0.1:1/x").unwrap(), ok: AtomicBool::new(false), broken_until: AtomicI64::new(0) };
        assert!(!r.usable(100));
        r.set_ok(true);
        assert!(r.usable(100));
        r.trip(100);
        assert!(!r.usable(129));
        assert!(r.usable(130));
    }

    #[test]
    fn writes_are_remembered_per_login_and_reads_are_not() {
        assert!(is_write(&Method::POST) && is_write(&Method::DELETE) && is_write(&Method::PUT) && is_write(&Method::PATCH));
        assert!(!is_write(&Method::GET) && !is_write(&Method::HEAD));
        let mut a = HeaderMap::new();
        a.insert("cookie", format!("login={}", "a".repeat(64)).parse().unwrap());
        let mut b = HeaderMap::new();
        b.insert("cookie", format!("login={}", "b".repeat(64)).parse().unwrap());
        assert_ne!(writer_key(&a), writer_key(&b));
        assert_eq!(writer_key(&a), writer_key(&a.clone()));
        assert!(!writer_key(&a).contains(&"a".repeat(64)));
    }
}
