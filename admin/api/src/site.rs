use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Response;
use redis::aio::ConnectionManager;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::search::private;
use crate::{signed_in, App, Refusal};

pub(crate) const HERE_WINDOW_MS: i64 = 90_000;
const SCAN_KEYS_MAX: usize = 20_000;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const PROBE_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone)]
pub(crate) struct Probes {
    pub(crate) video: String,
    pub(crate) voice: String,
}

impl Probes {
    pub(crate) fn from_env() -> Probes {
        let pick = |k: &str, d: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| d.to_owned());
        Probes { video: pick("ADMIN_VIDEO_ADDR", "video:7880"), voice: pick("ADMIN_VOICE_ADDR", "voice:7881") }
    }
}

fn seen_key(name: &str) -> String {
    format!("seen:{name}")
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub(crate) fn is_here(latest_ms: Option<i64>, now: i64) -> bool {
    latest_ms.is_some_and(|t| t >= now - HERE_WINDOW_MS)
}

pub(crate) async fn latest_seen(redis: &ConnectionManager, names: &[String]) -> Result<HashMap<String, i64>, redis::RedisError> {
    if names.is_empty() {
        return Ok(HashMap::new());
    }
    let mut pipe = redis::pipe();
    for n in names {
        pipe.cmd("ZRANGE").arg(seen_key(n)).arg(-1).arg(-1).arg("WITHSCORES");
    }
    let got: Vec<Vec<(String, f64)>> = pipe.query_async(&mut redis.clone()).await?;
    Ok(names.iter().zip(got).filter_map(|(n, top)| top.first().map(|(_, at)| (n.clone(), *at as i64))).collect())
}

async fn here_names(redis: &ConnectionManager) -> Result<Vec<String>, redis::RedisError> {
    let mut r = redis.clone();
    let mut cursor: u64 = 0;
    let mut names = Vec::new();
    loop {
        let (next, keys): (u64, Vec<String>) = redis::cmd("SCAN").arg(cursor).arg("MATCH").arg("seen:*").arg("COUNT").arg(1000).query_async(&mut r).await?;
        names.extend(keys.into_iter().filter_map(|k| k.strip_prefix("seen:").map(str::to_owned)));
        cursor = next;
        if cursor == 0 || names.len() >= SCAN_KEYS_MAX {
            break;
        }
    }
    names.sort();
    names.dedup();
    let now = now_ms();
    let latest = latest_seen(redis, &names).await?;
    Ok(names.into_iter().filter(|n| is_here(latest.get(n).copied(), now)).collect())
}

pub(crate) fn body_json(raw: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(raw).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status = head.lines().next()?.split_whitespace().nth(1)?;
    if !status.starts_with('2') {
        return None;
    }
    serde_json::from_str(body.trim()).ok()
}

async fn probe(addr: &str) -> Option<Value> {
    let host = addr.split(':').next().unwrap_or(addr);
    let ask = async {
        let mut s = TcpStream::connect(addr).await.ok()?;
        s.write_all(format!("GET /health HTTP/1.0\r\nHost: {host}\r\n\r\n").as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        s.take(PROBE_MAX_BYTES as u64).read_to_end(&mut buf).await.ok()?;
        body_json(&buf)
    };
    tokio::time::timeout(PROBE_TIMEOUT, ask).await.ok().flatten()
}

fn count(v: &Option<Value>, key: &str) -> Option<u64> {
    v.as_ref().and_then(|v| v.get(key)).and_then(Value::as_u64)
}

pub(crate) async fn stats(State(app): State<App>, headers: HeaderMap) -> Result<Response, Refusal> {
    signed_in(&app, &headers).await?;
    let names = here_names(&app.redis).await?;
    let (online, video, voice) = tokio::join!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM streamers WHERE name = ANY($1)").bind(&names).fetch_one(&app.db),
        probe(&app.probes.video),
        probe(&app.probes.voice)
    );
    Ok(private(json!({
        "online": online?,
        "live": count(&video, "live"),
        "watching": count(&video, "viewers"),
        "voice": count(&voice, "peers"),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn here_means_seen_in_the_last_window() {
        let now = 1_000_000;
        assert!(is_here(Some(now - 1_000), now));
        assert!(is_here(Some(now - HERE_WINDOW_MS), now));
        assert!(!is_here(Some(now - HERE_WINDOW_MS - 1), now));
        assert!(!is_here(None, now));
    }

    #[test]
    fn a_health_answer_reads_only_when_it_is_ok() {
        let ok = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"live\":6,\"viewers\":0}";
        assert_eq!(body_json(ok).unwrap()["live"], 6);
        assert!(body_json(b"HTTP/1.1 503 Service Unavailable\r\n\r\n{\"live\":1}").is_none());
        assert!(body_json(b"garbage").is_none());
    }
}
