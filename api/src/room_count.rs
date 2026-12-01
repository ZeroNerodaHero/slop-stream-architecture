use std::time::Duration;

use crate::timings::Redis;

pub(crate) const FRESH_SECS: i64 = 30;
pub(crate) const REFRESH: Duration = Duration::from_secs(10);
pub(crate) const SETTLE: Duration = Duration::from_millis(100);
pub(crate) const FIELD: &str = "cnt";
const KEY_TTL_SECS: i64 = 60;
const LIMIT: Duration = Duration::from_secs(2);

const PUBLISH: &str = r"
local t = redis.call('TIME')
local now = tonumber(t[1])
local me = 'h:' .. ARGV[1]
if tonumber(ARGV[2]) > 0 then
  redis.call('HSET', KEYS[1], me, ARGV[2] .. ':' .. now)
else
  redis.call('HDEL', KEYS[1], me)
end
local all = redis.call('HGETALL', KEYS[1])
local names = {}
local counts = {}
for i = 1, #all, 2 do
  local f = all[i]
  if string.sub(f, 1, 2) == 'h:' then
    local n, at = string.match(all[i + 1], '^(%d+):(%d+)$')
    if n and now - tonumber(at) <= tonumber(ARGV[3]) then
      local host = string.sub(f, 3)
      table.insert(names, host)
      counts[host] = n
    else
      redis.call('HDEL', KEYS[1], f)
    end
  end
end
table.sort(names)
local parts = {}
for _, host in ipairs(names) do
  table.insert(parts, host .. '=' .. counts[host])
end
local said = table.concat(parts, ',')
local before = redis.call('HGET', KEYS[1], 'said') or ''
if #names == 0 then
  redis.call('DEL', KEYS[1])
else
  redis.call('HSET', KEYS[1], 'said', said)
  redis.call('EXPIRE', KEYS[1], ARGV[4])
end
if said ~= before or ARGV[8] == '1' then
  redis.call('XADD', KEYS[2], 'MAXLEN', '~', ARGV[5], '*', ARGV[7], said)
  redis.call('EXPIRE', KEYS[2], ARGV[6])
end
return said
";

pub(crate) fn key(room: &str) -> String {
    format!("roomcount:{room}")
}

pub(crate) fn instance() -> String {
    let host = std::env::var("HOSTNAME").ok().filter(|h| !h.trim().is_empty()).unwrap_or_else(|| "chat".into());
    clean(&format!("{host}-{:08x}", rand::random::<u32>()))
}

fn clean(raw: &str) -> String {
    raw.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')).collect()
}

pub(crate) fn others(said: &str, me: &str) -> usize {
    said.split(',')
        .filter_map(|part| part.split_once('='))
        .filter(|(host, _)| *host != me)
        .filter_map(|(_, n)| n.parse::<usize>().ok())
        .sum()
}

pub(crate) async fn publish(redis: &Redis, room: &str, stream: &str, me: &str, viewers: usize, force: bool, (keep, stream_ttl): (usize, i64)) -> Result<String, String> {
    let mut con = redis.clone();
    let mut cmd = redis::cmd("EVAL");
    cmd
        .arg(PUBLISH)
        .arg(2)
        .arg(key(room))
        .arg(stream)
        .arg(me)
        .arg(viewers)
        .arg(FRESH_SECS)
        .arg(KEY_TTL_SECS)
        .arg(keep)
        .arg(stream_ttl)
        .arg(FIELD)
        .arg(if force { "1" } else { "0" });
    match tokio::time::timeout(LIMIT, cmd.query_async::<String>(&mut con)).await {
        Ok(Ok(said)) => Ok(said),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("timed out".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn others_sums_every_instance_but_this_one() {
        assert_eq!(others("a-1=3,b-2=5,c-3=1", "b-2"), 4);
        assert_eq!(others("a-1=3", "a-1"), 0);
        assert_eq!(others("", "a-1"), 0);
        assert_eq!(others("a-1=x,b-2=2,junk", "z"), 2);
    }

    #[test]
    fn an_instance_name_is_safe_in_the_said_list() {
        let me = clean("box,one=2:x");
        assert_eq!(me, "boxone2x");
        let made = instance();
        assert!(!made.is_empty() && made.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')), "{made}");
        assert_ne!(instance(), instance(), "two processes on one host are two instances");
    }
}
