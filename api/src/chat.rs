use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRef, Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Json;
use axum::Router;
use crate::timings::Redis;
use redis::streams::{StreamId, StreamMaxlen, StreamRangeReply, StreamReadOptions, StreamReadReply};
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tokio::sync::{broadcast, mpsc, watch};

use uuid::Uuid;

use crate::auth::{client_ip, is_claimed, whoami, NICK_HAS_ACCOUNT};
use crate::groups::{badges_of, Badge, BOT_GROUP};
use crate::events::Frame;
use crate::history;
use crate::rt::RtOut;
use crate::reactions::{self, Reaction};
use crate::socket::{first_text, frame_of, id_parts, locked, ping, send, send_frame, Beat, Heartbeat, IpSlot, IpSlots, DRAIN_LIMIT, MAX_FRAME_BYTES, READ_BLOCK_MS, SEND_TIMEOUT};
use crate::{owns_session, Name, Owner};

const HISTORY_LINES: usize = 200;
pub(crate) const KEEP_LINES: usize = 500;
pub(crate) const MAX_TEXT_CHARS: usize = 1500;
const MAX_NICK_CHARS: usize = 24;
pub(crate) const ROOM_TTL_SECS: i64 = 7 * 24 * 3600;
const ANON_TIER: Tier = Tier { burst: 2.0, window: Duration::from_secs(60) };
const LOGIN_TIER: Tier = Tier { burst: 3.0, window: Duration::from_secs(10) };
const REACT_TIER: Tier = Tier { burst: 10.0, window: Duration::from_secs(10) };
const TEST_OWNER_TIER: Tier = Tier { burst: 3.0, window: Duration::from_secs(3) };
const SWEEP_EVERY: Duration = Duration::from_secs(60);
pub(crate) const SLOW_DOWN: &str = "slow down";
pub(crate) const MAX_SOCKETS_PER_IP: usize = 8;
const MAX_CHAT_SOCKETS_PER_IP: usize = 32;
const EVERY_CHANNEL: &str = "*";
pub(crate) const FILL_LIMIT: usize = 100;

#[derive(Clone)]
pub(crate) struct ChatState {
    pub(crate) db: PgPool,
    pub(crate) redis: Redis,
    client: redis::Client,
    rooms: Rooms,
    sockets: IpSlots,
    pub(crate) rt_sockets: IpSlots,
    pub(crate) gateway: crate::events::Gateway,
    pub(crate) limiter: Arc<Limiter>,
    pub(crate) reacts: Arc<Limiter>,
    pub(crate) shutdown: watch::Receiver<bool>,
    dummy_prefix: String,
    hide_test: bool,
    pub(crate) persist: bool,
    admins: Vec<Uuid>,
}

impl ChatState {
    pub(crate) fn is_admin(&self, who: Option<&Who>) -> bool {
        who.and_then(|w| w.user_id).is_some_and(|id| self.is_admin_id(id))
    }

    pub(crate) fn is_admin_id(&self, id: Uuid) -> bool {
        self.admins.contains(&id)
    }

    pub(crate) fn room_count(&self, room: &str) -> usize {
        self.rooms.count(room)
    }
}

impl FromRef<ChatState> for PgPool {
    fn from_ref(s: &ChatState) -> PgPool {
        s.db.clone()
    }
}

#[derive(Clone)]
pub(crate) struct Rooms(Arc<RoomsInner>);

struct RoomsInner {
    rooms: std::sync::Mutex<HashMap<String, Room>>,
    dirty: std::sync::Mutex<HashSet<String>>,
    nudge: tokio::sync::Notify,
    me: Arc<str>,
}

impl Default for Rooms {
    fn default() -> Self {
        Rooms::new(crate::room_count::instance())
    }
}

struct Room {
    tx: broadcast::Sender<Event>,
    subs: HashMap<u64, Sub>,
    others: usize,
    heard: bool,
}

struct Sub {
    ip: Arc<str>,
    peek: bool,
}

static NEXT_SUB: AtomicU64 = AtomicU64::new(1);

pub(crate) struct Lease {
    rooms: Rooms,
    name: Arc<str>,
    id: u64,
}

impl Lease {
    pub(crate) fn set_peek(&self, peek: bool) {
        self.rooms.mark(&self.name, self.id, peek);
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.rooms.release(&self.name, self.id);
    }
}

pub(crate) struct Joined {
    pub(crate) rx: broadcast::Receiver<Event>,
    pub(crate) lease: Lease,
}

impl Room {
    fn viewers(&self) -> usize {
        self.subs.values().filter(|sub| !sub.peek).count()
    }

    fn count(&self) -> usize {
        self.others + self.viewers()
    }

    fn from_ip(&self, ip: &str) -> usize {
        self.subs.values().filter(|sub| sub.ip.as_ref() == ip).count()
    }
}

impl Rooms {
    pub(crate) fn new(me: String) -> Rooms {
        Rooms(Arc::new(RoomsInner {
            rooms: std::sync::Mutex::new(HashMap::new()),
            dirty: std::sync::Mutex::new(HashSet::new()),
            nudge: tokio::sync::Notify::new(),
            me: me.into(),
        }))
    }

    pub(crate) fn is_empty(&self) -> bool {
        locked(&self.0.rooms).is_empty()
    }

    fn has(&self, name: &str) -> bool {
        locked(&self.0.rooms).contains_key(name)
    }

    #[cfg(test)]
    pub(crate) fn viewers(&self, name: &str) -> usize {
        locked(&self.0.rooms).get(name).map_or(0, Room::viewers)
    }

    pub(crate) fn count(&self, name: &str) -> usize {
        locked(&self.0.rooms).get(name).map_or(0, Room::count)
    }

    #[cfg(test)]
    fn enter(&self, name: &str, ip: &str, open: impl FnOnce(broadcast::Sender<Event>)) -> Option<Joined> {
        self.enter_as(name, ip, false, open)
    }

    fn enter_as(&self, name: &str, ip: &str, peek: bool, open: impl FnOnce(broadcast::Sender<Event>)) -> Option<Joined> {
        let mut rooms = locked(&self.0.rooms);
        let fresh = !rooms.contains_key(name);
        let room = rooms.entry(name.to_owned()).or_insert_with(|| Room { tx: broadcast::channel(256).0, subs: HashMap::new(), others: 0, heard: false });
        if room.from_ip(ip) >= MAX_SOCKETS_PER_IP {
            return None;
        }
        let id = NEXT_SUB.fetch_add(1, Ordering::Relaxed);
        room.subs.insert(id, Sub { ip: ip.into(), peek });
        let rx = room.tx.subscribe();
        if fresh {
            open(room.tx.clone());
        }
        let _ = room.tx.send(Event::count(room.count()));
        drop(rooms);
        self.touch(name);
        Some(Joined { rx, lease: Lease { rooms: self.clone(), name: name.into(), id } })
    }

    #[cfg(test)]
    pub(crate) fn enter_for_test(&self, name: &str, ip: &str) -> Joined {
        self.enter(name, ip, |_| {}).expect("room for one more")
    }

    #[cfg(test)]
    pub(crate) fn peek_for_test(&self, name: &str, ip: &str) -> Option<Joined> {
        self.enter_as(name, ip, true, |_| {})
    }

    fn mark(&self, name: &str, id: u64, peek: bool) {
        let mut rooms = locked(&self.0.rooms);
        let Some(room) = rooms.get_mut(name) else { return };
        let Some(sub) = room.subs.get_mut(&id) else { return };
        if sub.peek == peek {
            return;
        }
        sub.peek = peek;
        let _ = room.tx.send(Event::count(room.count()));
        drop(rooms);
        self.touch(name);
    }

    fn release(&self, name: &str, id: u64) {
        let mut rooms = locked(&self.0.rooms);
        let Some(room) = rooms.get_mut(name) else { return };
        if room.subs.remove(&id).is_none() {
            return;
        }
        if room.subs.is_empty() {
            rooms.remove(name);
        } else {
            let _ = room.tx.send(Event::count(room.count()));
        }
        drop(rooms);
        self.touch(name);
    }

    fn heard(&self, name: &str, said: &str) {
        let others = crate::room_count::others(said, &self.0.me);
        let mut rooms = locked(&self.0.rooms);
        let Some(room) = rooms.get_mut(name) else { return };
        room.heard = true;
        if room.others == others {
            return;
        }
        room.others = others;
        let _ = room.tx.send(Event::count(room.count()));
    }

    fn touch(&self, name: &str) {
        locked(&self.0.dirty).insert(name.to_owned());
        self.0.nudge.notify_one();
    }

    pub(crate) async fn publish(&self, redis: &Redis, every: bool) {
        let mut names: Vec<String> = std::mem::take(&mut *locked(&self.0.dirty)).into_iter().collect();
        if every {
            names.extend(locked(&self.0.rooms).keys().filter(|name| !names.contains(name)).cloned().collect::<Vec<_>>());
        }
        for name in names {
            let (viewers, force) = locked(&self.0.rooms).get(&name).map_or((0, false), |room| (room.viewers(), !room.heard));
            if let Err(e) = crate::room_count::publish(redis, &name, &react_key(&name), &self.0.me, viewers, force, (KEEP_REACTS, ROOM_TTL_SECS)).await {
                log::warn!("{name}: cannot share the viewer count: {e}");
                locked(&self.0.dirty).insert(name);
            }
        }
    }

    pub(crate) async fn keep_counts(self, redis: Redis) {
        let mut every = tokio::time::interval(crate::room_count::REFRESH);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let all = tokio::select! {
                _ = self.0.nudge.notified() => {
                    tokio::time::sleep(crate::room_count::SETTLE).await;
                    false
                }
                _ = every.tick() => true,
            };
            self.publish(&redis, all).await;
        }
    }
}

#[derive(Clone)]
pub(crate) enum Event {
    Line(Arc<Line>, Utf8Bytes, Frame),
    Count(usize, Utf8Bytes),
    React(Arc<React>, Utf8Bytes, Frame),
    Delete(Arc<str>, Utf8Bytes, Frame),
    Embed(Arc<EmbedUpdate>, Utf8Bytes, Frame),
    Mode(Utf8Bytes, Frame),
    Standing(Arc<Chatter>, Utf8Bytes, Frame),
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ChatMode {
    Everyone,
    Accounts,
    Followers,
    #[serde(rename = "followers_1h")]
    FollowersHour,
}

impl ChatMode {
    pub(crate) fn parse(raw: &str) -> Option<ChatMode> {
        match raw {
            "everyone" => Some(ChatMode::Everyone),
            "accounts" => Some(ChatMode::Accounts),
            "followers" => Some(ChatMode::Followers),
            "followers_1h" => Some(ChatMode::FollowersHour),
            _ => None,
        }
    }

    pub(crate) fn word(self) -> &'static str {
        match self {
            ChatMode::Everyone => "everyone",
            ChatMode::Accounts => "accounts",
            ChatMode::Followers => "followers",
            ChatMode::FollowersHour => "followers_1h",
        }
    }
}

pub(crate) async fn chat_mode_of(db: &PgPool, room: &str) -> Result<ChatMode, sqlx::Error> {
    let raw: Option<String> = sqlx::query_scalar("SELECT chat_mode FROM streamers WHERE name = $1").bind(room).fetch_optional(db).await?;
    Ok(raw.as_deref().and_then(ChatMode::parse).unwrap_or(ChatMode::Everyone))
}

pub(crate) async fn mode_now(db: &PgPool, room: &str) -> ChatMode {
    chat_mode_of(db, room).await.unwrap_or_else(|e| {
        log::warn!("{room}: cannot read the chat mode: {e}");
        ChatMode::Everyone
    })
}

pub(crate) async fn publish_mode(r: &mut Redis, room: &str, mode: ChatMode) -> Result<(), crate::ApiError> {
    let key = react_key(room);
    let _: (Option<String>, bool) = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_REACTS), "*", &[("mode", mode.word())])
        .expire(&key, ROOM_TTL_SECS)
        .query_async(r)
        .await?;
    Ok(())
}

impl Event {
    pub(crate) fn line(line: Line, topic: &str) -> Self {
        let legacy = frame_of(&Out::Message(&line));
        let rt = frame_of(&RtOut::Message { topic, line: &line });
        Event::Line(Arc::new(line), legacy, rt)
    }

    pub(crate) fn count(count: usize) -> Self {
        Event::Count(count, frame_of(&Out::Count { count }))
    }

    pub(crate) fn react(react: React, topic: &str) -> Self {
        let legacy = frame_of(&Out::React(&react));
        let rt = frame_of(&RtOut::React { topic, react: &react });
        Event::React(Arc::new(react), legacy, rt)
    }

    pub(crate) fn delete(id: &str, topic: &str) -> Self {
        Event::Delete(id.into(), frame_of(&Out::Delete { id }), frame_of(&RtOut::Delete { topic, id }))
    }

    pub(crate) fn embed(update: EmbedUpdate, topic: &str) -> Self {
        let legacy = frame_of(&Out::Embed(&update));
        let rt = frame_of(&RtOut::Embed { topic, update: &update });
        Event::Embed(Arc::new(update), legacy, rt)
    }

    pub(crate) fn mode(mode: ChatMode, topic: &str) -> Self {
        Event::Mode(frame_of(&Out::Mode { mode }), frame_of(&RtOut::Mode { topic, mode }))
    }

    pub(crate) fn standing(push: StandingPush, topic: &str) -> Self {
        let legacy = frame_of(&Out::Standing(&push.is));
        let rt = frame_of(&RtOut::Standing { topic, standing: &push.is });
        Event::Standing(Arc::new(push.to), legacy, rt)
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct EmbedUpdate {
    pub(crate) id: String,
    pub(crate) embed: Option<crate::unfurl::Embed>,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Line {
    pub(crate) id: String,
    pub(crate) from: String,
    pub(crate) text: String,
    pub(crate) streamer: bool,
    pub(crate) verified: bool,
    pub(crate) groups: Vec<Badge>,
    pub(crate) avatar: Option<i64>,
    pub(crate) oauth_verified: bool,
    #[serde(skip)]
    pub(crate) user_id: Option<Uuid>,
    pub(crate) at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) image: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) video: Option<Video>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) audio: Option<Audio>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reply: Option<Reply>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) reactions: Vec<Reaction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) embed: Option<crate::unfurl::Embed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source: Option<crate::multichat::External>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) guest: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct React {
    pub(crate) id: String,
    pub(crate) emoji: String,
    pub(crate) who: String,
    pub(crate) on: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub(crate) struct Video {
    pub(crate) id: String,
    pub(crate) poster: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) bytes: Option<u64>,
}

fn known<T: std::str::FromStr + PartialEq + Default>(raw: Option<&str>) -> Option<T> {
    raw?.trim().parse::<T>().ok().filter(|n| *n != T::default())
}

impl Video {
    pub(crate) fn parse(raw: Option<&str>) -> Option<Video> {
        let mut parts = raw?.split(',');
        let id = Uuid::parse_str(parts.next()?.trim()).ok()?;
        let poster = Uuid::parse_str(parts.next()?.trim()).ok()?;
        Some(Video {
            id: id.to_string(),
            poster: poster.to_string(),
            duration_ms: known(parts.next()),
            width: known(parts.next()),
            height: known(parts.next()),
            bytes: known(parts.next()),
        })
    }

    pub(crate) fn stored(&self) -> String {
        if self.duration_ms.is_none() && self.width.is_none() && self.height.is_none() && self.bytes.is_none() {
            return format!("{},{}", self.id, self.poster);
        }
        format!(
            "{},{},{},{},{},{}",
            self.id,
            self.poster,
            self.duration_ms.unwrap_or(0),
            self.width.unwrap_or(0),
            self.height.unwrap_or(0),
            self.bytes.unwrap_or(0)
        )
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Audio {
    pub(crate) id: String,
    pub(crate) duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) peaks: Option<Peaks>,
}

impl Audio {
    pub(crate) fn parse(raw: Option<&str>) -> Option<Audio> {
        let mut parts = raw?.split(',');
        let id = Uuid::parse_str(parts.next()?.trim()).ok()?;
        let duration_ms = parts.next()?.trim().parse::<u64>().ok()?;
        let peaks = parts.next().and_then(Peaks::parse);
        Some(Audio { id: id.to_string(), duration_ms, peaks })
    }

    pub(crate) fn stored(&self) -> String {
        match &self.peaks {
            Some(peaks) => format!("{},{},{}", self.id, self.duration_ms, peaks.stored()),
            None => format!("{},{}", self.id, self.duration_ms),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Peaks(Vec<u8>);

impl Peaks {
    pub(crate) const MAX: usize = 64;
    const TOP: u8 = 100;

    pub(crate) fn of(levels: &[f64]) -> Option<Peaks> {
        if levels.is_empty() || levels.len() > Self::MAX {
            return None;
        }
        levels
            .iter()
            .map(|&v| (v.is_finite() && (0.0..=1.0).contains(&v)).then(|| (v * f64::from(Self::TOP)).round() as u8))
            .collect::<Option<Vec<u8>>>()
            .map(Peaks)
    }

    pub(crate) fn of_kept(kept: &[i16]) -> Option<Peaks> {
        if kept.is_empty() || kept.len() > Self::MAX {
            return None;
        }
        kept.iter().map(|&v| u8::try_from(v).ok().filter(|&v| v <= Self::TOP)).collect::<Option<Vec<u8>>>().map(Peaks)
    }

    pub(crate) fn kept(&self) -> Vec<i16> {
        self.0.iter().map(|&v| i16::from(v)).collect()
    }

    fn parse(raw: &str) -> Option<Peaks> {
        let raw = raw.trim();
        if raw.is_empty() || raw.len() % 2 != 0 || raw.len() > Self::MAX * 2 || !raw.is_ascii() {
            return None;
        }
        (0..raw.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&raw[i..i + 2], 16).ok().filter(|&v| v <= Self::TOP))
            .collect::<Option<Vec<u8>>>()
            .map(Peaks)
    }

    fn stored(&self) -> String {
        self.0.iter().map(|v| format!("{v:02x}")).collect()
    }
}

impl Serialize for Peaks {
    fn serialize<S: serde::Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        out.collect_seq(self.0.iter().map(|&v| f64::from(v) / f64::from(Self::TOP)))
    }
}

impl<'de> Deserialize<'de> for Peaks {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Peaks, D::Error> {
        let levels = Vec::<f64>::deserialize(input)?;
        Peaks::of(&levels).ok_or_else(|| serde::de::Error::custom("bad peaks"))
    }
}

const REPLY_QUOTE_CHARS: usize = 120;
pub(crate) const NO_SUCH_LINE: &str = "no such line";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Reply {
    pub(crate) id: String,
    pub(crate) from: String,
    pub(crate) text: String,
    #[serde(default)]
    pub(crate) streamer: bool,
    #[serde(default)]
    pub(crate) verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) avatar: Option<i64>,
    #[serde(default)]
    pub(crate) images: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) video: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) audio: bool,
}

impl Reply {
    pub(crate) fn of(line: &Line) -> Reply {
        Reply {
            id: line.id.clone(),
            from: line.from.clone(),
            text: line.text.chars().take(REPLY_QUOTE_CHARS).collect(),
            streamer: line.streamer,
            verified: line.verified,
            avatar: line.avatar,
            images: line.images.len(),
            video: line.video.is_some(),
            audio: line.audio.is_some(),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum In {
    Hello(Hello),
    Say {
        text: String,
        #[serde(default)]
        image: Option<String>,
        #[serde(default)]
        images: Vec<String>,
        #[serde(default)]
        video: Option<String>,
        #[serde(default)]
        audio: Option<String>,
        #[serde(default)]
        channel: Option<String>,
        #[serde(default)]
        reply: Option<String>,
    },
    Join { channel: String },
    Since { since: HashMap<String, String> },
    React {
        id: String,
        emoji: String,
        on: bool,
        #[serde(default)]
        channel: Option<String>,
    },
}

#[derive(Deserialize, Default, Clone)]
pub(crate) struct Hello {
    pub(crate) nick: Option<String>,
    pub(crate) session: Option<i64>,
    pub(crate) token: Option<i64>,
    pub(crate) bot: Option<bool>,
    #[serde(default)]
    pub(crate) since: Option<String>,
    #[serde(default)]
    pub(crate) guest: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Out<'a> {
    Ready {
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        reader: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        guest: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<ChatMode>,
        #[serde(skip_serializing_if = "Option::is_none")]
        standing: Option<&'a Standing>,
    },
    Mode { mode: ChatMode },
    Standing(&'a Standing),
    Message(&'a Line),
    Count { count: usize },
    #[serde(rename = "message")]
    ChannelMessage {
        channel: &'a str,
        #[serde(flatten)]
        line: &'a Line,
    },
    #[serde(rename = "count")]
    ChannelCount { channel: &'a str, count: usize },
    Error { error: &'a str },
    #[serde(rename = "error")]
    Slow { error: &'a str, wait: u64 },
    React(&'a React),
    Delete { id: &'a str },
    #[serde(rename = "delete")]
    ChannelDelete { channel: &'a str, id: &'a str },
    Embed(&'a EmbedUpdate),
    #[serde(rename = "embed")]
    ChannelEmbed {
        channel: &'a str,
        #[serde(flatten)]
        update: &'a EmbedUpdate,
    },
    #[serde(rename = "react")]
    ChannelReact {
        channel: &'a str,
        #[serde(flatten)]
        react: &'a React,
    },
    #[serde(rename = "error")]
    ReactRefused {
        error: &'a str,
        react: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        wait: Option<u64>,
    },
}

fn slow(wait: Duration) -> Out<'static> {
    Out::Slow { error: SLOW_DOWN, wait: (wait.as_secs_f64() * 1000.0).ceil() as u64 }
}

pub async fn run(db: PgPool, redis_url: &str, port: u16) -> anyhow::Result<()> {
    let client = redis::Client::open(redis_url)?;
    let redis = crate::connect_redis(redis_url).await;
    let (stop, shutdown) = watch::channel(false);
    let dummy_prefix = std::env::var("DUMMY_PREFIX").unwrap_or_else(|_| "dummy-".into());
    let persist = history::enabled();
    log::info!("chat history {}", if persist { "on" } else { "off" });
    let admin_names: Vec<String> = std::env::var("ADMIN_NAMES")
        .unwrap_or_default()
        .split(',')
        .map(|n| n.trim().to_lowercase())
        .filter(|n| crate::valid_name(n))
        .collect();
    let admins: Vec<Uuid> = crate::debug::admins_with_accounts(&db, admin_names).await?.into_iter().map(|a| a.id).collect();
    let limits = crate::ratelimit::ByIp { redis: redis.clone(), rule: crate::ratelimit::chat_rule };
    let gateway = crate::events::Gateway::new(db.clone(), redis.clone(), client.clone(), shutdown.clone(), dummy_prefix.clone(), admins.clone());
    let sockets = gateway.registry();
    let limiter = Limiter::new().sharing(redis.clone());
    let reacts = Limiter::for_reactions().sharing(redis.clone());
    let state = ChatState {
        db,
        redis,
        client,
        rooms: Rooms::default(),
        sockets: IpSlots::new(MAX_CHAT_SOCKETS_PER_IP),
        rt_sockets: IpSlots::new(crate::rt::MAX_SOCKETS_PER_IP),
        gateway,
        limiter: Arc::new(limiter),
        reacts: Arc::new(reacts),
        shutdown,
        dummy_prefix,
        hide_test: crate::test_streamers::hide_from_env(),
        persist,
        admins,
    };
    let rooms = state.rooms.clone();
    let counts = state.redis.clone();
    tokio::spawn(rooms.clone().keep_counts(counts.clone()));
    let router = router(state, limits);

    let addr: SocketAddr = crate::listen_on(port);
    log::info!("chat on {addr}");
    crate::timings::serve();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            crate::drain_on_signal().await;
            let _ = stop.send(true);
        })
        .await?;
    let deadline = Instant::now() + DRAIN_LIMIT;
    while !(rooms.is_empty() && sockets.is_empty() && pending_inserts() == 0) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if pending_inserts() > 0 {
        log::warn!("{} history insert(s) still running at exit; their lines stay in redis", pending_inserts());
    }
    rooms.publish(&counts, true).await;
    Ok(())
}

static PENDING_INSERTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn pending_inserts() -> usize {
    PENDING_INSERTS.load(std::sync::atomic::Ordering::Relaxed)
}

pub(crate) struct PendingInsert;

impl PendingInsert {
    pub(crate) fn hold() -> Self {
        PENDING_INSERTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        PendingInsert
    }
}

impl Drop for PendingInsert {
    fn drop(&mut self) {
        PENDING_INSERTS.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn router(state: ChatState, limits: crate::ratelimit::ByIp) -> Router {
    Router::new()
        .route("/health", get(|State(s): State<ChatState>| crate::ready_health(s.redis.clone())))
        .route("/online", get(|State(s): State<ChatState>| async move { Json(s.gateway.online()) }))
        .route("/chat/{name}", get(ws))
        .route("/chat/{server}/{channel}", get(ws_channel))
        .merge(crate::rt::routes())
        .merge(history::routes())
        .route_layer(axum::middleware::from_fn_with_state(limits, crate::ratelimit::by_ip))
        .layer(axum::middleware::map_response(crate::media::no_store_by_default))
        .layer(axum::middleware::map_response(crate::machine::served_by))
        .layer(axum::middleware::from_fn(crate::timings::http))
        .with_state(state)
}

pub(crate) fn socket_slot(slots: &IpSlots, headers: &HeaderMap) -> Result<Option<IpSlot>, Response> {
    match crate::ratelimit::forwarded_ip(headers) {
        Some(ip) => match slots.take(ip) {
            Some(slot) => Ok(Some(slot)),
            None => Err(crate::ratelimit::too_many(30, "too many sockets from here")),
        },
        None => Ok(None),
    }
}

async fn ws(State(s): State<ChatState>, Name(name): Name, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let slot = match socket_slot(&s.sockets, &headers) {
        Ok(slot) => slot,
        Err(refused) => return refused,
    };
    let ip = client_ip(&headers);
    upgrade
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| crate::timings::session("ws", "/chat/{name}", async move {
            let _slot = slot;
            handle(s, name, None, ip, headers, socket).await
        }))
        .into_response()
}

async fn ws_channel(State(s): State<ChatState>, Path((server, channel)): Path<(String, String)>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let slot = match socket_slot(&s.sockets, &headers) {
        Ok(slot) => slot,
        Err(refused) => return refused,
    };
    let upgrade = upgrade.max_message_size(MAX_FRAME_BYTES).max_frame_size(MAX_FRAME_BYTES);
    let ip = client_ip(&headers);
    if channel == EVERY_CHANNEL {
        return match server_of(&s.db, &server).await {
            Ok(server) => upgrade.on_upgrade(move |socket| crate::timings::session("ws", "/chat/{server}/{channel}", async move {
                let _slot = slot;
                handle_server(s, server, ip, headers, socket).await
            })),
            Err(err) => refuse(upgrade, err),
        };
    }
    match crate::groups::channel_room(&s.db, &server, &channel).await {
        Ok((server, room)) => upgrade.on_upgrade(move |socket| crate::timings::session("ws", "/chat/{server}/{channel}", async move {
            let _slot = slot;
            handle(s, room, Some(server), ip, headers, socket).await
        })),
        Err(err) => refuse(upgrade, err),
    }
}

fn refuse(upgrade: WebSocketUpgrade, err: crate::ApiError) -> Response {
    let message = err.message().to_owned();
    upgrade.on_upgrade(move |mut socket| async move {
        let _ = send(&mut socket, &Out::Error { error: &message }).await;
    })
}

pub(crate) async fn server_of(db: &PgPool, raw: &str) -> Result<String, crate::ApiError> {
    let (server, _) = crate::groups::channel_names(raw, "general")?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM groups WHERE name = $1)").bind(&server).fetch_one(db).await?;
    if !exists {
        return Err(crate::ApiError::new(axum::http::StatusCode::NOT_FOUND, "not a server"));
    }
    Ok(server)
}

pub(crate) struct Who {
    pub(crate) from: String,
    streamer: bool,
    pub(crate) verified: bool,
    groups: Vec<Badge>,
    pub(crate) user_id: Option<Uuid>,
    pub(crate) guest: Option<crate::guests::Guest>,
}

impl Who {
    fn is_bot(&self) -> bool {
        self.groups.iter().any(|g| g.name == BOT_GROUP)
    }
}

pub(crate) enum Unknown {
    Refused(&'static str),
    Busy,
    Reader,
}

const BAD_NICK: &str = "bad nick. 1 to 24 letters, digits, _ -";
pub(crate) const READING_ONLY: &str = "reading only. pick a name to talk";

async fn identify(s: &ChatState, room: &str, headers: &HeaderMap, hello: &Hello, ip: &str) -> Result<Who, Unknown> {
    identify_as(s, room, whoami(&s.db, headers).await, hello, ip).await
}

pub(crate) async fn identify_as(s: &ChatState, room: &str, me: Result<Option<crate::auth::Account>, sqlx::Error>, hello: &Hello, ip: &str) -> Result<Who, Unknown> {
    let me = match me {
        Ok(me) => me,
        Err(e) => {
            log::warn!("{room}: cannot read the login: {e}");
            return Err(Unknown::Busy);
        }
    };
    let owns = match (hello.session, hello.token) {
        (Some(session), Some(token)) => match owns_session(&s.db, room, &Owner { session, token }).await {
            Ok(owns) => owns,
            Err(e) => {
                log::warn!("{room}: cannot check the streamer's session: {e}");
                return Err(Unknown::Busy);
            }
        },
        _ => false,
    };
    let streamer = owns || me.as_ref().is_some_and(|a| a.name == room);
    let from = if streamer {
        room.to_owned()
    } else if let Some(me) = &me {
        me.name.clone()
    } else {
        let nick = hello.nick.as_deref().map(clean_nick).unwrap_or_default();
        if nick.is_empty() {
            return Err(Unknown::Reader);
        }
        if !valid_nick(&nick) {
            return Err(Unknown::Refused(BAD_NICK));
        }
        let lower = nick.to_lowercase();
        if lower.starts_with(&s.dummy_prefix) {
            return Err(Unknown::Refused("that nick belongs to the fake streams. pick another"));
        }
        match is_claimed(&s.db, &lower).await {
            Ok(false) => nick,
            Ok(true) => return Err(Unknown::Refused(NICK_HAS_ACCOUNT)),
            Err(e) => {
                log::warn!("{room}: cannot check whether {nick} is claimed: {e}");
                return Err(Unknown::Busy);
            }
        }
    };
    let verified = me.as_ref().is_some_and(|a| a.name == from);
    let bot = hello.bot == Some(true);
    let groups = if verified || bot {
        match badges_of(&s.db, me.as_ref().filter(|_| verified).map(|a| a.id), bot).await {
            Ok(groups) => groups,
            Err(e) => {
                log::warn!("{room}: cannot read the groups of {from}: {e}");
                return Err(Unknown::Busy);
            }
        }
    } else {
        Vec::new()
    };
    let user_id = if verified { me.as_ref().map(|a| a.id) } else { None };
    let guest = if !streamer && me.is_none() {
        match crate::guests::identify(&s.db, hello.guest.as_deref(), &from, ip).await {
            Ok(guest) => Some(guest),
            Err(e) => {
                log::warn!("{room}: cannot keep the guest {from}: {e}");
                return Err(Unknown::Busy);
            }
        }
    } else {
        None
    };
    Ok(Who { from, streamer, verified, groups, user_id, guest })
}

async fn face_now(db: &PgPool, room: &str, w: &Who) -> Face {
    const BY_ID: &str = concat!("SELECT (EXTRACT(EPOCH FROM s.avatar_at))::bigint, ", crate::oauth::linked_sql!("s"), " FROM streamers s WHERE s.id = $1");
    const BY_NAME: &str = concat!("SELECT (EXTRACT(EPOCH FROM s.avatar_at))::bigint, ", crate::oauth::linked_sql!("s"), " FROM streamers s WHERE s.name = $1");
    let query = match (w.user_id, w.streamer) {
        (Some(id), _) => sqlx::query_as(BY_ID).bind(id),
        (None, true) => sqlx::query_as(BY_NAME).bind(&w.from),
        (None, false) => return Face::default(),
    };
    let looked: Result<Result<Option<FaceRow>, sqlx::Error>, _> = tokio::time::timeout(Duration::from_secs(2), query.fetch_optional(db)).await;
    match looked {
        Ok(Ok(row)) => row.map(|(avatar, oauth_verified)| Face { avatar, oauth_verified }).unwrap_or_default(),
        Ok(Err(e)) => {
            log::warn!("{room}: cannot read the picture of {}: {e}", w.from);
            Face::default()
        }
        Err(_) => {
            log::warn!("{room}: reading the picture of {} timed out", w.from);
            Face::default()
        }
    }
}

type FaceRow = (Option<i64>, bool);

type FacesRow = (Uuid, String, Option<i64>, Vec<String>, bool);

#[derive(Debug, Default, PartialEq, Eq, Clone, Copy)]
struct Face {
    avatar: Option<i64>,
    oauth_verified: bool,
}

enum FaceKey<'a> {
    Id(Uuid),
    Name(&'a str),
}

fn face_key(line: &Line) -> Option<FaceKey<'_>> {
    match (line.verified, line.user_id, line.streamer) {
        (true, Some(id), _) => Some(FaceKey::Id(id)),
        (false, _, true) => Some(FaceKey::Name(&line.from)),
        _ => None,
    }
}

pub(crate) async fn with_faces<'a>(db: &PgPool, lines: impl IntoIterator<Item = &'a mut Line>) {
    let lines: Vec<&mut Line> = lines.into_iter().collect();
    let mut ids: Vec<Uuid> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    for line in &lines {
        match face_key(line) {
            Some(FaceKey::Id(id)) if !ids.contains(&id) => ids.push(id),
            Some(FaceKey::Name(name)) if !names.iter().any(|n| n == name) => names.push(name.to_owned()),
            _ => {}
        }
    }
    if ids.is_empty() && names.is_empty() {
        return;
    }
    let rows: Vec<FacesRow> = match tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query_as(concat!(
            "SELECT s.id, s.name, (EXTRACT(EPOCH FROM s.avatar_at))::bigint,
                    ARRAY(SELECT h.name FROM held_names h WHERE h.user_id = s.id AND h.until > now())::text[], ",
            crate::oauth::linked_sql!("s"),
            " FROM streamers s WHERE s.id = ANY($1::uuid[]) OR s.name = ANY($2::text[])",
        ))
        .bind(&ids)
        .bind(&names)
        .fetch_all(db),
    )
    .await
    {
        Ok(Ok(rows)) => rows,
        Ok(Err(e)) => {
            log::warn!("cannot read the pictures for {} lines: {e}", lines.len());
            return;
        }
        Err(_) => {
            log::warn!("reading the pictures for {} lines timed out", lines.len());
            return;
        }
    };
    for line in lines {
        let row = match face_key(line) {
            Some(FaceKey::Id(id)) => rows
                .iter()
                .find(|(row, _, _, _, _)| *row == id)
                .filter(|(_, name, _, held, _)| *name == line.from || held.iter().any(|h| *h == line.from)),
            Some(FaceKey::Name(name)) => rows.iter().find(|(_, row, _, _, _)| row == name),
            None => continue,
        };
        line.avatar = row.and_then(|(_, _, v, _, _)| *v);
        line.oauth_verified = row.is_some_and(|(_, _, _, _, linked)| *linked);
    }
}

async fn handle(s: ChatState, name: String, server: Option<String>, ip: String, headers: HeaderMap, mut socket: WebSocket) {
    let Some(first) = first_text(&mut socket).await else { return };
    let Ok(In::Hello(hello)) = serde_json::from_str::<In>(&first) else {
        let _ = send(&mut socket, &Out::Error { error: "say hello first" }).await;
        return;
    };
    let (mut who, reader) = match identify(&s, &name, &headers, &hello, &ip).await {
        Ok(who) => (Some(who), false),
        Err(Unknown::Refused(why)) => {
            let _ = send(&mut socket, &Out::Error { error: why }).await;
            return;
        }
        Err(Unknown::Busy) => (None, false),
        Err(Unknown::Reader) => (None, true),
    };
    if let Some(server) = &server {
        let channel = name.strip_prefix(server.as_str()).and_then(|rest| rest.strip_prefix('/')).unwrap_or("");
        let user = who.as_ref().and_then(|w| w.user_id);
        match crate::groups::may_see_text(&s.db, server, channel, user, s.is_admin(who.as_ref())).await {
            Ok(true) => {}
            Ok(false) => {
                let _ = send(&mut socket, &Out::Error { error: "no such channel" }).await;
                return;
            }
            Err(e) => {
                log::warn!("{name}: cannot read the channel's roles: {e}");
                let _ = send(&mut socket, &Out::Error { error: "chat is busy, try again" }).await;
                return;
            }
        }
    }

    let Some(Joined { mut rx, lease: _lease }) = s.join(&name, &ip).await else {
        let _ = send(&mut socket, &Out::Error { error: "too many tabs" }).await;
        return;
    };
    let mode = if server.is_none() { Some(mode_now(&s.db, &name).await).filter(|m| *m != ChatMode::Everyone) } else { None };
    let hearer = who.as_ref().map(Chatter::of).unwrap_or_default();
    let standing = if server.is_none() { standing_now(&s.db, &name, &hearer).await } else { None };
    let guest = who.as_ref().and_then(|w| w.guest.as_ref()).map(|g| g.token.as_str());
    if send(&mut socket, &Out::Ready { reader, guest, mode, standing: standing.as_ref() }).await.is_err() {
        return;
    }
    let mut last_seen = (0, 0);
    if let Some(since) = hello.since.as_deref().filter(|id| is_stream_id(id)) {
        last_seen = id_parts(since);
        let mut failed = false;
        for line in after(&s, &name, since, viewer_of(&who)).await {
            let id = id_parts(&line.id);
            if id <= last_seen {
                continue;
            }
            last_seen = id;
            if send(&mut socket, &Out::Message(&line)).await.is_err() {
                failed = true;
                break;
            }
        }
        if failed {
            return;
        }
    }
    let shown = |who: &Option<Who>| match who {
        Some(w) => format!("{}{}{}", w.from, if w.streamer { " (streamer)" } else { "" }, if w.is_bot() { " (bot)" } else { "" }),
        None if reader => "a reader".to_owned(),
        None => "somebody (database down, reading only)".to_owned(),
    };
    log::info!("{name}: {} joined", shown(&who));

    let test_room = test_room_of(&s, &name, server.as_deref()).await;
    let mut speaker = Speaker::of(who.as_ref(), &hello, &ip, test_room);
    let mut beat = Heartbeat::standard();
    let mut shutdown = s.shutdown.clone();
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                Ok(Event::Line(line, frame, _)) => {
                    let id = id_parts(&line.id);
                    if id <= last_seen { continue; }
                    last_seen = id;
                    if line.source.is_some() && !crate::multichat::shows(&s.db, &name, who.as_ref().is_some_and(|w| w.streamer), viewer_of(&who)).await { continue; }
                    if send_frame(&mut socket, frame).await.is_err() { break; }
                }
                Ok(Event::Standing(to, frame, _)) => {
                    if !who.as_ref().map(Chatter::of).unwrap_or_default().hears(&to) { continue; }
                    if send_frame(&mut socket, frame).await.is_err() { break; }
                }
                Ok(Event::Count(_, frame) | Event::React(_, frame, _) | Event::Delete(_, frame, _) | Event::Embed(_, frame, _) | Event::Mode(frame, _)) => {
                    if send_frame(&mut socket, frame).await.is_err() { break; }
                }
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    let missed = format!("missed {n} lines");
                    if send(&mut socket, &Out::Error { error: &missed }).await.is_err() { break; }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
            b = beat.next() => {
                if b == Beat::Silent {
                    log::info!("{name}: {} went silent, dropping", shown(&who));
                    break;
                }
                if !ping(&mut socket).await { break; }
            }
            _ = shutdown.changed() => {
                let goodbye = Message::Close(Some(CloseFrame { code: 1001, reason: "draining".into() }));
                let _ = tokio::time::timeout(SEND_TIMEOUT, socket.send(goodbye)).await;
                break;
            }
            incoming = socket.recv() => {
                beat.heard();
                crate::timings::heard(&incoming);
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => continue,
                };
                let (text, image, images, video, audio, reply) = match serde_json::from_str::<In>(&text) {
                    Ok(In::Say { .. }) if reader => {
                        let _ = send(&mut socket, &Out::Error { error: READING_ONLY }).await;
                        continue;
                    }
                    Ok(In::Say { text, image, images, video, audio, reply, .. }) => (text, image, images, video, audio, reply),
                    Ok(In::React { id, .. }) if reader => {
                        let _ = send(&mut socket, &Out::ReactRefused { error: reactions::LOG_IN, react: &id, wait: None }).await;
                        continue;
                    }
                    Ok(In::React { id, emoji, on, .. }) => {
                        let reacted = on_react(&s, &name, &name, server.as_deref(), &mut who, &mut speaker, (&headers, &hello, &ip, test_room), (&id, &emoji, on)).await;
                        if let Err((error, wait)) = reacted {
                            let _ = send(&mut socket, &Out::ReactRefused { error, react: &id, wait }).await;
                        }
                        continue;
                    }
                    _ => continue,
                };
                let (text, images, video, audio) = match parse_say(text, image, images, video, audio) {
                    Ok(Some(say)) => say,
                    Ok(None) => continue,
                    Err(why) => {
                        let _ = send(&mut socket, &Out::Error { error: why }).await;
                        continue;
                    }
                };
                if let Err(wait) = s.limiter.take(&speaker, &name).await {
                    let _ = send(&mut socket, &slow(wait)).await;
                    continue;
                }
                if who.is_none() {
                    match identify(&s, &name, &headers, &hello, &ip).await {
                        Ok(w) => {
                            who = Some(w);
                            speaker = Speaker::of(who.as_ref(), &hello, &ip, test_room);
                            log::info!("{name}: the reader is {}", shown(&who));
                        }
                        Err(Unknown::Refused(why)) => {
                            let _ = send(&mut socket, &Out::Error { error: why }).await;
                            break;
                        }
                        Err(Unknown::Busy) => {
                            let _ = send(&mut socket, &Out::Error { error: "chat is busy, try again" }).await;
                            continue;
                        }
                        Err(Unknown::Reader) => {
                            let _ = send(&mut socket, &Out::Error { error: READING_ONLY }).await;
                            continue;
                        }
                    }
                }
                let Some(w) = who.as_ref() else { continue };
                if let Err(why) = accept(&s, &name, server.as_deref(), w, &text, &images, (video.as_deref(), audio.as_deref()), reply.as_deref()).await {
                    let _ = send(&mut socket, &why.frame()).await;
                    continue;
                }
            }
        }
    }

    log::info!("{name}: {} left", shown(&who));
}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Tier {
    burst: f64,
    window: Duration,
}

impl Tier {
    fn per_sec(self) -> f64 {
        self.burst / self.window.as_secs_f64()
    }
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

impl Bucket {
    fn new(tier: Tier, now: Instant) -> Self {
        Bucket { tokens: tier.burst, at: now }
    }

    fn refill(&mut self, tier: Tier, now: Instant) {
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * tier.per_sec()).min(tier.burst);
        self.at = now;
    }

    fn take(&mut self, tier: Tier, now: Instant) -> Result<(), Duration> {
        self.refill(tier, now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            return Ok(());
        }
        Err(Duration::from_secs_f64((1.0 - self.tokens) / tier.per_sec()))
    }

    fn is_full(&self, tier: Tier, now: Instant) -> bool {
        self.tokens + now.duration_since(self.at).as_secs_f64() * tier.per_sec() >= tier.burst
    }
}

#[derive(Hash, PartialEq, Eq, Clone, Debug)]
pub(crate) enum Speaker {
    Account(Uuid),
    Streamer(String),
    TestOwner(String),
    Nick(String, String),
}

fn is_test_room(prefix: &str, hide: bool, room: &str, is_test: bool) -> bool {
    !hide && is_test && !prefix.is_empty() && room.starts_with(prefix)
}

pub(crate) async fn test_room_of(s: &ChatState, room: &str, server: Option<&str>) -> bool {
    if server.is_some() || !is_test_room(&s.dummy_prefix, s.hide_test, room, true) {
        return false;
    }
    match sqlx::query_scalar::<_, bool>("SELECT is_test FROM streamers WHERE name = $1").bind(room).fetch_optional(&s.db).await {
        Ok(is_test) => is_test_room(&s.dummy_prefix, s.hide_test, room, is_test.unwrap_or(false)),
        Err(e) => {
            log::warn!("{room}: cannot read whether it is a test stream: {e}");
            false
        }
    }
}

impl Speaker {
    pub(crate) fn of(who: Option<&Who>, hello: &Hello, ip: &str, test_room: bool) -> Speaker {
        match who {
            Some(Who { user_id: Some(id), .. }) => Speaker::Account(*id),
            Some(w) if w.streamer && test_room => Speaker::TestOwner(w.from.clone()),
            Some(w) if w.streamer => Speaker::Streamer(w.from.clone()),
            Some(w) => Speaker::Nick(ip.to_owned(), w.from.to_lowercase()),
            None => Speaker::Nick(ip.to_owned(), hello.nick.as_deref().map(clean_nick).unwrap_or_default().to_lowercase()),
        }
    }

    fn tier(&self) -> Tier {
        match self {
            Speaker::Account(_) | Speaker::Streamer(_) => LOGIN_TIER,
            Speaker::TestOwner(_) => TEST_OWNER_TIER,
            Speaker::Nick(..) => ANON_TIER,
        }
    }
}

pub(crate) struct Limiter {
    inner: std::sync::Mutex<Buckets>,
    tier: fn(&Speaker) -> Tier,
    kind: &'static str,
    shared: Option<Redis>,
}

struct Buckets {
    by_speaker: HashMap<(Speaker, String), Bucket>,
    swept: Instant,
}

impl Limiter {
    fn new() -> Self {
        Limiter { inner: std::sync::Mutex::new(Buckets { by_speaker: HashMap::new(), swept: Instant::now() }), tier: Speaker::tier, kind: "say", shared: None }
    }

    fn for_reactions() -> Self {
        Limiter { tier: |_| REACT_TIER, kind: "react", ..Limiter::new() }
    }

    fn sharing(self, redis: Redis) -> Self {
        Limiter { shared: Some(redis), ..self }
    }

    pub(crate) async fn take(&self, speaker: &Speaker, room: &str) -> Result<(), Duration> {
        let Some(redis) = &self.shared else { return self.take_at(speaker, room, Instant::now()) };
        let tier = (self.tier)(speaker);
        let key = bucket_key(self.kind, speaker, room);
        let shared = match take_shared(redis, &key, tier).await {
            Ok(wait_ms) => Some(wait_ms),
            Err(e) => {
                log::warn!("chat {} bucket: redis: {e}. this instance's own bucket decides", self.kind);
                None
            }
        };
        decide(shared, || self.take_at(speaker, room, Instant::now()))
    }

    fn take_at(&self, speaker: &Speaker, room: &str, now: Instant) -> Result<(), Duration> {
        let tier = (self.tier)(speaker);
        let mut inner = self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let Buckets { by_speaker, swept } = &mut *inner;
        if now.duration_since(*swept) >= SWEEP_EVERY {
            *swept = now;
            by_speaker.retain(|(speaker, _), bucket| !bucket.is_full((self.tier)(speaker), now));
        }
        by_speaker.entry((speaker.clone(), room.to_owned())).or_insert_with(|| Bucket::new(tier, now)).take(tier, now)
    }
}

const TAKE: &str = r"
local burst = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local got = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(got[1]) or burst
local at = tonumber(got[2]) or now
tokens = math.min(burst, tokens + math.max(0, now - at) * rate)
local wait = 0
if tokens >= 1 then
  tokens = tokens - 1
else
  wait = math.ceil((1 - tokens) / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate) + 1000)
return wait
";

const SHARED_LIMIT: Duration = Duration::from_secs(1);

fn bucket_key(kind: &str, speaker: &Speaker, room: &str) -> String {
    let who = match speaker {
        Speaker::Account(id) => format!("a:{id}"),
        Speaker::Streamer(name) => format!("s:{name}"),
        Speaker::TestOwner(name) => format!("t:{name}"),
        Speaker::Nick(ip, nick) => format!("n:{ip}:{nick}"),
    };
    format!("chatbucket:{kind}:{room}|{who}")
}

async fn take_shared(redis: &Redis, key: &str, tier: Tier) -> Result<u64, String> {
    let mut con = redis.clone();
    let mut cmd = redis::cmd("EVAL");
    cmd.arg(TAKE).arg(1).arg(key).arg(tier.burst).arg(tier.per_sec() / 1000.0);
    match tokio::time::timeout(SHARED_LIMIT, cmd.query_async::<u64>(&mut con)).await {
        Ok(Ok(wait_ms)) => Ok(wait_ms),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("timed out".into()),
    }
}

fn decide(shared: Option<u64>, local: impl FnOnce() -> Result<(), Duration>) -> Result<(), Duration> {
    match shared {
        Some(0) => Ok(()),
        Some(wait_ms) => Err(Duration::from_millis(wait_ms)),
        None => local(),
    }
}

#[allow(clippy::type_complexity)]
pub(crate) fn parse_say(text: String, image: Option<String>, images: Vec<String>, video: Option<String>, audio: Option<String>) -> Result<Option<(String, Vec<String>, Option<String>, Option<String>)>, &'static str> {
    let text = clean_lines(&text);
    let images = picture_ids(image, images)?;
    let video = video_id(video)?;
    let audio = audio_id(audio)?;
    let chars = crate::emotes::shown_chars(&text);
    if chars == 0 && images.is_empty() && video.is_none() && audio.is_none() {
        return Ok(None);
    }
    if chars > MAX_TEXT_CHARS || text.chars().count() > crate::emotes::max_raw_chars(MAX_TEXT_CHARS) {
        return Err("too long");
    }
    Ok(Some((text, images, video, audio)))
}

pub(crate) fn audio_id(audio: Option<String>) -> Result<Option<String>, &'static str> {
    match audio.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(raw) => Uuid::parse_str(raw).map(|id| Some(id.to_string())).map_err(|_| BAD_AUDIO),
    }
}

pub(crate) async fn audio_of(db: &sqlx::PgPool, id: Option<&str>, who: Option<Uuid>) -> Result<Option<Audio>, AudioRefusal> {
    let Some(id) = id else { return Ok(None) };
    match crate::media::check(db, crate::media::Kind::Audio, id, who).await? {
        Ok(()) => {}
        Err(crate::media::Refusal::Missing) => return Err(AudioRefusal::Words(NO_SUCH_AUDIO)),
        Err(crate::media::Refusal::NotYours) => return Err(AudioRefusal::Words(NOT_YOUR_AUDIO)),
    }
    match crate::chat_audio::meta_of(db, id).await? {
        Some((duration_ms, peaks)) => Ok(Some(Audio { id: id.to_owned(), duration_ms, peaks })),
        None => Err(AudioRefusal::Words(NO_SUCH_AUDIO)),
    }
}

pub(crate) enum AudioRefusal {
    Words(&'static str),
    Db(sqlx::Error),
}

impl From<sqlx::Error> for AudioRefusal {
    fn from(e: sqlx::Error) -> Self {
        AudioRefusal::Db(e)
    }
}

pub(crate) const BAD_AUDIO: &str = "bad voice message";
pub(crate) const NO_SUCH_AUDIO: &str = "no such voice message";
pub(crate) const NOT_YOUR_AUDIO: &str = "not your voice message";

pub(crate) fn video_id(video: Option<String>) -> Result<Option<String>, &'static str> {
    match video.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(raw) => Uuid::parse_str(raw).map(|id| Some(id.to_string())).map_err(|_| "bad video"),
    }
}

async fn video_of(db: &sqlx::PgPool, name: &str, id: Option<&str>, who: Option<Uuid>) -> Result<Option<Video>, &'static str> {
    let Some(id) = id else { return Ok(None) };
    let busy = |e: sqlx::Error| {
        log::warn!("{name}: video: {e}");
        "chat is busy, try again"
    };
    match crate::media::check(db, crate::media::Kind::Video, id, who).await.map_err(busy)? {
        Ok(()) => {}
        Err(crate::media::Refusal::Missing) => return Err("no such video"),
        Err(crate::media::Refusal::NotYours) => return Err(NOT_YOUR_VIDEO),
    }
    match crate::chat_videos::video_of(db, id).await.map_err(busy)? {
        Some(video) => Ok(Some(video)),
        None => Err("no such video"),
    }
}

pub(crate) const NOT_YOUR_PICTURE: &str = "not your picture";
pub(crate) const NOT_YOUR_VIDEO: &str = "not your video";

const STREAM_CHAT_VIDEO: bool = false;
const NO_STREAM_VIDEO: &str = "videos are off in stream chat for now";

fn stream_video_refusal(server: Option<&str>, video: Option<&str>, on: bool) -> Option<&'static str> {
    (server.is_none() && video.is_some() && !on).then_some(NO_STREAM_VIDEO)
}

pub(crate) async fn mark_posted(db: &sqlx::PgPool, place: &crate::media::Place, images: &[String], video: Option<&Video>, audio: Option<&Audio>) -> Result<(), sqlx::Error> {
    use crate::media::{mark_posted, Kind};
    let mut pictures: Vec<&str> = images.iter().map(String::as_str).collect();
    if let Some(video) = video {
        pictures.push(&video.poster);
        mark_posted(db, Kind::Video, &[&video.id], place).await?;
    }
    if let Some(audio) = audio {
        mark_posted(db, Kind::Audio, &[&audio.id], place).await?;
    }
    mark_posted(db, Kind::Image, &pictures, place).await
}

pub(crate) enum Refused {
    Words(&'static str),
    Wait(&'static str, u64),
}

impl Refused {
    pub(crate) fn parts(&self) -> (&'static str, Option<u64>) {
        match self {
            Refused::Words(error) => (error, None),
            Refused::Wait(error, wait) => (error, Some(*wait)),
        }
    }

    fn frame(&self) -> Out<'static> {
        match self {
            Refused::Words(error) => Out::Error { error },
            Refused::Wait(error, wait) => Out::Slow { error, wait: *wait },
        }
    }
}

impl From<&'static str> for Refused {
    fn from(words: &'static str) -> Self {
        Refused::Words(words)
    }
}

const TIMED_OUT: &str = "timed out";
const COOLDOWN: &str = "cooldown";
const CHANNEL_COOLDOWN: &str = "channel cooldown";

type Membership = (bool, bool, Option<i64>, i32, i32, bool);
type Cooldowns = Vec<(String, i64, &'static str)>;

async fn say_standing(db: &PgPool, server: &str, channel: &str, id: Uuid, admin: bool) -> Result<(bool, Cooldowns), Refused> {
    let standing: Result<Option<Membership>, sqlx::Error> = sqlx::query_as(
        "SELECT m.owner,
                EXISTS (SELECT 1 FROM role_members rm JOIN roles r ON r.id = rm.role_id
                         WHERE rm.user_id = $1 AND r.group_name = $2 AND (r.perms & 4) <> 0),
                (SELECT (EXTRACT(EPOCH FROM (t.until - now())) * 1000)::bigint FROM timeouts t
                  WHERE t.group_name = $2 AND t.user_id = $1 AND t.until > now()),
                (SELECT COALESCE(max(r.cooldown), 0) FROM role_members rm JOIN roles r ON r.id = rm.role_id
                  WHERE rm.user_id = $1 AND r.group_name = $2),
                COALESCE((SELECT c.cooldown FROM channels c WHERE c.server = $2 AND c.name = $3 AND c.kind = 'text'), 0),
                EXISTS (SELECT 1 FROM groups g WHERE g.name = $2 AND g.shield_id IS NOT NULL)
         FROM memberships m WHERE m.user_id = $1 AND m.group_name = $2",
    )
    .bind(id)
    .bind(server)
    .bind(channel)
    .fetch_optional(db)
    .await;
    let (owner, manages, timed_out, role_secs, channel_secs, shielded) = match standing {
        Ok(Some(standing)) => standing,
        Ok(None) => return Err("join the server first".into()),
        Err(e) => {
            log::warn!("{server}/{channel}: membership: {e}");
            return Err("chat is busy, try again".into());
        }
    };
    if let Some(ms) = timed_out {
        return Err(Refused::Wait(TIMED_OUT, ms.max(1) as u64));
    }
    let mut cooldowns: Cooldowns = Vec::new();
    let free = owner || admin;
    if role_secs > 0 && !free {
        cooldowns.push((format!("cd:{server}:{id}"), i64::from(role_secs) * 1000, COOLDOWN));
    }
    if channel_secs > 0 && !free && !manages {
        cooldowns.push((format!("cdc:{server}/{channel}:{id}"), i64::from(channel_secs) * 1000, CHANNEL_COOLDOWN));
    }
    Ok((shielded, cooldowns))
}

async fn spend_cooldowns(redis: &Redis, room: &str, cooldowns: &Cooldowns) -> Result<(), Refused> {
    if cooldowns.is_empty() {
        return Ok(());
    }
    let mut r = redis.clone();
    let mut look = redis::pipe();
    for (key, _, _) in cooldowns {
        look.cmd("PTTL").arg(key);
    }
    let left: Vec<i64> = match look.query_async(&mut r).await {
        Ok(left) => left,
        Err(e) => {
            log::warn!("{room}: cooldown: {e}");
            return Err("chat is down, try again".into());
        }
    };
    if let Some((ms, words)) = cooldowns.iter().zip(&left).filter(|(_, ms)| **ms > 0).map(|((_, _, words), ms)| (*ms, *words)).max() {
        return Err(Refused::Wait(words, ms as u64));
    }
    let mut set = redis::pipe();
    for (key, ms, _) in cooldowns {
        set.cmd("SET").arg(key).arg("1").arg("PX").arg(*ms).ignore();
    }
    if let Err(e) = set.query_async::<()>(&mut r).await {
        log::warn!("{room}: cooldown: {e}");
        return Err("chat is down, try again".into());
    }
    Ok(())
}

pub(crate) async fn may_say(db: &PgPool, redis: &Redis, server: &str, channel: &str, id: Uuid, admin: bool) -> Result<(), Refused> {
    let (_, cooldowns) = say_standing(db, server, channel, id, admin).await?;
    spend_cooldowns(redis, &format!("{server}/{channel}"), &cooldowns).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn accept(s: &ChatState, room: &str, server: Option<&str>, w: &Who, text: &str, images: &[String], (video, audio): (Option<&str>, Option<&str>), reply: Option<&str>) -> Result<Option<String>, Refused> {
    let mut cooldowns: Cooldowns = Vec::new();
    if let Some(server) = server {
        let Some(id) = w.user_id else { return Err("join the server first".into()) };
        let channel = room.strip_prefix(server).and_then(|rest| rest.strip_prefix('/')).unwrap_or("");
        let (shielded, owed) = say_standing(&s.db, server, channel, id, s.is_admin(Some(w))).await?;
        if shielded {
            return Err(crate::shield_groups::SHIELDED.into());
        }
        cooldowns = owed;
    }
    if server.is_none() {
        if let Some(refused) = stream_refusal(s, room, w).await {
            return Err(refused);
        }
    }
    if let Some(words) = stream_video_refusal(server, video, STREAM_CHAT_VIDEO) {
        return Err(words.into());
    }
    let uploader = w.user_id.filter(|_| w.verified);
    pictures_exist(&s.db, room, images, uploader).await?;
    let video = video_of(&s.db, room, video, uploader).await?;
    let audio = match audio_of(&s.db, audio, uploader).await {
        Ok(audio) => audio,
        Err(AudioRefusal::Words(words)) => return Err(words.into()),
        Err(AudioRefusal::Db(e)) => {
            log::warn!("{room}: audio: {e}");
            return Err("chat is busy, try again".into());
        }
    };
    pictures_allowed(&s.db, room, server, images, video.as_ref()).await?;
    let settled = crate::emotes::settle(&s.db, w.user_id.filter(|_| w.verified), text).await;
    let text = settled.as_str();
    let reply = match reply {
        Some(id) => Some(reply_to(s, room, id).await?),
        None => None,
    };
    let (face, mentions) = tokio::join!(face_now(&s.db, room, w), crate::mentions::resolve(&s.db, text));
    let avatar = face.avatar.map(|v| v.to_string());
    spend_cooldowns(&s.redis, room, &cooldowns).await?;
    let mut r = s.redis.clone();
    if !images.is_empty() || video.is_some() || audio.is_some() {
        if let Err(e) = mark_posted(&s.db, &crate::media::Place::room(room, server), images, video.as_ref(), audio.as_ref()).await {
            log::warn!("{room}: posted: {e}");
            return Err("chat is busy, try again".into());
        }
    }
    let groups = if w.groups.is_empty() { String::new() } else { serde_json::to_string(&w.groups).unwrap_or_default() };
    let uid = w.user_id.map(|id| id.to_string());
    let mut fields = vec![("from", w.from.as_str()), ("text", text), ("streamer", if w.streamer { "1" } else { "0" }), ("v", if w.verified { "1" } else { "0" })];
    if !groups.is_empty() {
        fields.push(("g", groups.as_str()));
    }
    if let Some(avatar) = &avatar {
        fields.push(("a", avatar.as_str()));
    }
    if let Some(uid) = &uid {
        fields.push(("uid", uid.as_str()));
    }
    if face.oauth_verified {
        fields.push(("o", "1"));
    }
    if let Some(image) = images.first() {
        fields.push(("img", image.as_str()));
    }
    let rest = if images.len() > 1 { Some(images[1..].join(",")) } else { None };
    if let Some(rest) = &rest {
        fields.push(("imgs", rest.as_str()));
    }
    let vid = video.as_ref().map(Video::stored);
    if let Some(vid) = &vid {
        fields.push(("vid", vid.as_str()));
    }
    let aud = audio.as_ref().map(Audio::stored);
    if let Some(aud) = &aud {
        fields.push(("aud", aud.as_str()));
    }
    let quoted = reply.as_ref().and_then(|r| serde_json::to_string(r).ok());
    if let Some(quoted) = &quoted {
        fields.push(("r", quoted.as_str()));
    }
    let named = mentions.join(",");
    if !named.is_empty() {
        fields.push(("m", named.as_str()));
    }
    let guest = w.guest.as_ref().filter(|_| server.is_none()).map(|g| g.id.as_str());
    if let Some(guest) = guest {
        fields.push(("gid", guest));
    }
    let key = room_key(room);
    let added: Result<(Option<String>, bool), _> = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_LINES), "*", &fields)
        .expire(&key, ROOM_TTL_SECS)
        .query_async(&mut r)
        .await;
    let id = match added {
        Ok((id, _)) => id,
        Err(e) => {
            log::warn!("{room}: xadd: {e}");
            return Err("chat is down, try again".into());
        }
    };
    let named = if w.verified { mentions.clone() } else { Vec::new() };
    if s.persist {
        if let Some(id) = &id {
            remember(s, room, id, (w, guest), text, images, (vid.as_deref(), aud.as_deref()), reply, mentions);
        }
    }
    if let (Some(id), Some(user)) = (&id, w.user_id.filter(|_| w.verified)) {
        if let Some(url) = crate::unfurl::wanted(text) {
            let job = crate::unfurl::Job::Room { room: room.to_owned(), server: server.map(str::to_owned), id: id.clone(), user, url, at: crate::unfurl::now_ms() };
            crate::unfurl::enqueue(&mut r, &job).await;
        }
    }
    if let Some(actor) = w.user_id {
        notify_line(s, server, room, actor, text, named);
    }
    Ok(id)
}

const BANNED: &str = "you are banned from this chat";

pub(crate) const IP_BAN_SECS: i64 = 24 * 3600;
pub(crate) const ACCOUNTS_ONLY: &str = "chat is accounts only · log in";
pub(crate) const FOLLOWERS_ONLY: &str = "chat is followers only · follow to talk";
pub(crate) const FOLLOW_AGE: &str = "follow for 1h to chat";
pub(crate) const FOLLOW_AGE_SECS: i64 = 3600;

type StandingRow = (bool, Option<i64>, Option<String>, Option<String>, bool, Option<i64>);

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Chatter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) user: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) guest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) ip_hash: Option<String>,
}

impl Chatter {
    pub(crate) fn of(w: &Who) -> Chatter {
        if w.streamer {
            return Chatter::default();
        }
        match (w.user_id.filter(|_| w.verified), &w.guest) {
            (Some(user), _) => Chatter { user: Some(user), ..Chatter::default() },
            (None, Some(guest)) => Chatter { user: None, guest: Some(guest.id.clone()), ip_hash: guest.ip_hash.clone() },
            (None, None) => Chatter::default(),
        }
    }

    pub(crate) fn hears(&self, target: &Chatter) -> bool {
        match target.user {
            Some(user) => self.user == Some(user),
            None => self.user.is_none() && ((self.guest.is_some() && self.guest == target.guest) || (self.ip_hash.is_some() && self.ip_hash == target.ip_hash)),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Standing {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) banned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) reason: String,
}

impl Standing {
    pub(crate) fn is_clear(&self) -> bool {
        !self.banned && self.timeout_ms.is_none()
    }

    fn of_row((banned, wait, reason, ..): &StandingRow) -> Standing {
        match (banned, wait) {
            (true, _) => Standing { banned: true, ..Standing::default() },
            (false, Some(ms)) => Standing { banned: false, timeout_ms: Some((*ms).max(1) as u64), reason: reason.clone().unwrap_or_default() },
            (false, None) => Standing::default(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct StandingPush {
    pub(crate) to: Chatter,
    pub(crate) is: Standing,
}

pub(crate) async fn publish_standing(r: &mut Redis, room: &str, push: &StandingPush) -> Result<(), crate::ApiError> {
    let stored = serde_json::to_string(push).unwrap_or_default();
    let key = react_key(room);
    let _: (Option<String>, bool) = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_REACTS), "*", &[("st", stored.as_str())])
        .expire(&key, ROOM_TTL_SECS)
        .query_async(r)
        .await?;
    Ok(())
}

async fn stream_refusal(s: &ChatState, room: &str, w: &Who) -> Option<Refused> {
    match standing_in(&s.db, room, w, s.is_admin(Some(w))).await {
        Ok(refused) => refused,
        Err(e) => {
            log::warn!("{room}: bans: {e}");
            Some("chat is busy, try again".into())
        }
    }
}

pub(crate) async fn standing_of(db: &PgPool, room: &str, who: &Chatter) -> Result<Standing, sqlx::Error> {
    Ok(standing_row(db, room, who).await?.as_ref().map(Standing::of_row).unwrap_or_default())
}

pub(crate) async fn standing_now(db: &PgPool, room: &str, who: &Chatter) -> Option<Standing> {
    match standing_of(db, room, who).await {
        Ok(standing) => Some(standing).filter(|s| !s.is_clear()),
        Err(e) => {
            log::warn!("{room}: cannot read the standing: {e}");
            None
        }
    }
}

pub(crate) async fn standing_in(db: &PgPool, room: &str, w: &Who, admin: bool) -> Result<Option<Refused>, sqlx::Error> {
    let who = Chatter::of(w);
    let Some(row) = standing_row(db, room, &who).await? else { return Ok(None) };
    let standing = Standing::of_row(&row);
    if standing.banned {
        return Ok(Some(BANNED.into()));
    }
    if let Some(ms) = standing.timeout_ms {
        return Ok(Some(Refused::Wait(TIMED_OUT, ms)));
    }
    let (_, _, _, mode, moderates, followed_secs) = row;
    let mode = mode.as_deref().and_then(ChatMode::parse).unwrap_or(ChatMode::Everyone);
    Ok(mode_refusal(mode, who.user.is_some(), admin || moderates, followed_secs).map(Refused::from))
}

async fn standing_row(db: &PgPool, room: &str, who: &Chatter) -> Result<Option<StandingRow>, sqlx::Error> {
    let row: StandingRow = if let Some(user) = who.user {
        sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM stream_bans b JOIN streamers r ON r.id = b.stream_id WHERE r.name = $1 AND b.user_id = $2),
                    (SELECT (EXTRACT(EPOCH FROM (t.until - now())) * 1000)::bigint FROM stream_timeouts t JOIN streamers r ON r.id = t.stream_id
                      WHERE r.name = $1 AND t.user_id = $2 AND t.until > now()),
                    (SELECT t.reason FROM stream_timeouts t JOIN streamers r ON r.id = t.stream_id
                      WHERE r.name = $1 AND t.user_id = $2 AND t.until > now()),
                    (SELECT r.chat_mode FROM streamers r WHERE r.name = $1),
                    (EXISTS (SELECT 1 FROM streamers r WHERE r.name = $1 AND r.id = $2)
                      OR EXISTS (SELECT 1 FROM site_jannies j WHERE j.user_id = $2)
                      OR EXISTS (SELECT 1 FROM stream_jannies j JOIN streamers r ON r.id = j.stream_id WHERE r.name = $1 AND j.user_id = $2)),
                    (SELECT floor(EXTRACT(EPOCH FROM (now() - f.followed_at)))::bigint FROM follows f JOIN streamers r ON r.id = f.followed_id
                      WHERE r.name = $1 AND f.follower_id = $2)",
        )
        .bind(room)
        .bind(user)
        .fetch_one(db)
        .await?
    } else if let Some(guest) = &who.guest {
        sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM stream_guest_bans b JOIN streamers r ON r.id = b.stream_id
                             WHERE r.name = $1 AND (b.guest_id = $2 OR (b.ip_hash = $3 AND b.banned_at > now() - make_interval(secs => $4)))),
                    (SELECT max((EXTRACT(EPOCH FROM (t.until - now())) * 1000)::bigint) FROM stream_guest_timeouts t JOIN streamers r ON r.id = t.stream_id
                      WHERE r.name = $1 AND (t.guest_id = $2 OR t.ip_hash = $3) AND t.until > now()),
                    (SELECT t.reason FROM stream_guest_timeouts t JOIN streamers r ON r.id = t.stream_id
                      WHERE r.name = $1 AND (t.guest_id = $2 OR t.ip_hash = $3) AND t.until > now() ORDER BY t.until DESC LIMIT 1),
                    (SELECT r.chat_mode FROM streamers r WHERE r.name = $1),
                    false,
                    NULL::bigint",
        )
        .bind(room)
        .bind(guest)
        .bind(&who.ip_hash)
        .bind(IP_BAN_SECS as f64)
        .fetch_one(db)
        .await?
    } else {
        return Ok(None);
    };
    Ok(Some(row))
}

fn mode_refusal(mode: ChatMode, account: bool, moderates: bool, followed_secs: Option<i64>) -> Option<&'static str> {
    if moderates {
        return None;
    }
    match mode {
        ChatMode::Everyone => None,
        _ if !account => Some(ACCOUNTS_ONLY),
        ChatMode::Followers if followed_secs.is_none() => Some(FOLLOWERS_ONLY),
        ChatMode::FollowersHour if followed_secs.is_none_or(|secs| secs < FOLLOW_AGE_SECS) => Some(FOLLOW_AGE),
        _ => None,
    }
}

pub(crate) async fn remove_line(db: &PgPool, r: &mut Redis, room: &str, id: &str) -> Result<(), crate::ApiError> {
    let _: i64 = r.xdel(room_key(room), &[id]).await?;
    sqlx::query("DELETE FROM chat_lines WHERE room = $1 AND id = $2").bind(room).bind(id).execute(db).await?;
    sqlx::query("DELETE FROM chat_reactions WHERE room = $1 AND line_id = $2").bind(room).bind(id).execute(db).await?;
    sqlx::query("DELETE FROM chat_embeds WHERE room = $1 AND line_id = $2").bind(room).bind(id).execute(db).await?;
    let key = react_key(room);
    let _: (Option<String>, bool) = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_REACTS), "*", &[("del", id)])
        .expire(&key, ROOM_TTL_SECS)
        .query_async(r)
        .await?;
    Ok(())
}

pub(crate) async fn publish_embed(r: &mut Redis, room: &str, id: &str, embed: Option<&crate::unfurl::Embed>) -> Result<(), crate::ApiError> {
    let stored = embed.and_then(|e| serde_json::to_string(e).ok()).unwrap_or_default();
    let key = react_key(room);
    let _: (Option<String>, bool) = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_REACTS), "*", &[("emb", id), ("e", stored.as_str())])
        .expire(&key, ROOM_TTL_SECS)
        .query_async(r)
        .await?;
    Ok(())
}

async fn reply_to(s: &ChatState, room: &str, id: &str) -> Result<Reply, Refused> {
    if !is_stream_id(id) {
        return Err(NO_SUCH_LINE.into());
    }
    match history::line_at(&s.db, &mut s.redis.clone(), room, id).await {
        Ok(Some(line)) => Ok(Reply::of(&line)),
        Ok(None) => Err(NO_SUCH_LINE.into()),
        Err(_) => Err("chat is busy, try again".into()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn on_react(
    s: &ChatState,
    at: &str,
    room: &str,
    server: Option<&str>,
    who: &mut Option<Who>,
    speaker: &mut Speaker,
    (headers, hello, ip, test_room): (&HeaderMap, &Hello, &str, bool),
    (id, emoji, on): (&str, &str, bool),
) -> Result<(), (&'static str, Option<u64>)> {
    if !is_stream_id(id) {
        return Err((NO_SUCH_LINE, None));
    }
    let Some(emoji) = reactions::shaped(emoji) else {
        return Err((reactions::NOT_A_REACTION, None));
    };
    if let Err(wait) = s.reacts.take(speaker, at).await {
        return Err((SLOW_DOWN, Some((wait.as_secs_f64() * 1000.0).ceil() as u64)));
    }
    if who.is_none() {
        if let Ok(w) = identify(s, at, headers, hello, ip).await {
            *speaker = Speaker::of(Some(&w), hello, ip, test_room);
            *who = Some(w);
        }
    }
    let Some(w) = who.as_ref() else { return Err(("chat is busy, try again", None)) };
    react(s, room, server, w, id, &emoji, on).await.map_err(|why| (why, None))
}

pub(crate) async fn react(s: &ChatState, room: &str, server: Option<&str>, w: &Who, id: &str, emoji: &str, on: bool) -> Result<(), &'static str> {
    let Some(user) = w.user_id.filter(|_| w.verified) else { return Err(reactions::LOG_IN) };
    if let Some(server) = server {
        let timed_out: Result<Option<bool>, sqlx::Error> = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM timeouts t WHERE t.group_name = $2 AND t.user_id = $1 AND t.until > now())
             FROM memberships m WHERE m.user_id = $1 AND m.group_name = $2",
        )
        .bind(user)
        .bind(server)
        .fetch_optional(&s.db)
        .await;
        match timed_out {
            Ok(Some(false)) => {}
            Ok(Some(true)) => return Err(TIMED_OUT),
            Ok(None) => return Err("join the server first"),
            Err(e) => {
                log::warn!("{room}: membership: {e}");
                return Err("chat is busy, try again");
            }
        }
    }
    if server.is_none() {
        match stream_refusal(s, room, w).await {
            None => {}
            Some(Refused::Wait(words, _) | Refused::Words(words)) => return Err(words),
        }
    }
    if on {
        match reactions::may_put(&s.db, user, emoji).await {
            Ok(true) => {}
            Ok(false) => return Err(reactions::NOT_YOURS),
            Err(e) => {
                log::warn!("{room}: reaction emote: {e}");
                return Err("chat is busy, try again");
            }
        }
    }
    if on {
        match history::line_at(&s.db, &mut s.redis.clone(), room, id).await {
            Ok(Some(_)) => {}
            Ok(None) => return Err(NO_SUCH_LINE),
            Err(_) => return Err("chat is busy, try again"),
        }
    }
    match reactions::set_line(&s.db, room, id, user, emoji, on).await {
        Ok(reactions::Set::Changed) => {}
        Ok(reactions::Set::Same) => return Ok(()),
        Ok(reactions::Set::TooMany) => return Err(reactions::TOO_MANY),
        Err(e) => {
            log::warn!("{room}: reaction: {e}");
            return Err("chat is busy, try again");
        }
    }
    let key = react_key(room);
    let fields = [("l", id), ("e", emoji), ("w", w.from.as_str()), ("on", if on { "1" } else { "0" })];
    let added: Result<(Option<String>, bool), _> = redis::pipe()
        .atomic()
        .xadd_maxlen(&key, StreamMaxlen::Approx(KEEP_REACTS), "*", &fields)
        .expire(&key, ROOM_TTL_SECS)
        .query_async(&mut s.redis.clone())
        .await;
    if let Err(e) = added {
        log::warn!("{room}: reaction xadd: {e}");
    }
    Ok(())
}

const NOTIFY_LIMIT: Duration = Duration::from_secs(5);

fn notify_line(s: &ChatState, server: Option<&str>, room: &str, actor: Uuid, text: &str, mentions: Vec<String>) {
    let channel = match server {
        Some(server) => match room.strip_prefix(server).and_then(|rest| rest.strip_prefix('/')) {
            Some(channel) => Some((server.to_owned(), channel.to_owned())),
            None => return,
        },
        None => None,
    };
    if channel.is_none() && mentions.is_empty() {
        return;
    }
    let db = s.db.clone();
    let redis = s.redis.clone();
    let admins = s.admins.clone();
    let room = room.to_owned();
    let text = text.to_owned();
    tokio::spawn(async move {
        let place = match &channel {
            Some((server, channel)) => crate::notify::Place::Channel(server, channel),
            None => crate::notify::Place::Stream(&room),
        };
        let told = if mentions.is_empty() {
            Vec::new()
        } else {
            match tokio::time::timeout(NOTIFY_LIMIT, crate::notify::mentioned(&db, &redis, place, actor, &text, &mentions, &admins)).await {
                Ok(told) => told,
                Err(_) => {
                    log::warn!("{room}: the mention rows for a line timed out");
                    Vec::new()
                }
            }
        };
        if let Some((server, channel)) = &channel {
            if tokio::time::timeout(NOTIFY_LIMIT, crate::notify::channel_line(&db, &redis, server, channel, actor, &text, &admins, &told)).await.is_err() {
                log::warn!("{server}/{channel}: the inbox rows for a line timed out");
            }
        }
    });
}

type Tagged = (Arc<str>, Result<Event, u64>);

async fn follow(s: &ChatState, server: &str, channel: &str, ip: &str, tx: &mpsc::UnboundedSender<Tagged>, joined: &mut Vec<Arc<str>>, leases: &mut Vec<Lease>) -> bool {
    if joined.iter().any(|c| c.as_ref() == channel) {
        return true;
    }
    let Some(Joined { mut rx, lease }) = s.join(&format!("{server}/{channel}"), ip).await else { return false };
    leases.push(lease);
    let channel: Arc<str> = channel.into();
    joined.push(channel.clone());
    let tx = tx.clone();
    tokio::spawn(async move {
        loop {
            let event = tokio::select! {
                _ = tx.closed() => return,
                event = rx.recv() => match event {
                    Ok(event) => Ok(event),
                    Err(broadcast::error::RecvError::Lagged(n)) => Err(n),
                    Err(broadcast::error::RecvError::Closed) => return,
                },
            };
            if tx.send((channel.clone(), event)).is_err() {
                return;
            }
        }
    });
    true
}

pub(crate) fn is_stream_id(id: &str) -> bool {
    let mut parts = id.split('-');
    let (Some(ms), Some(seq), None) = (parts.next(), parts.next(), parts.next()) else { return false };
    !ms.is_empty() && !seq.is_empty() && ms.bytes().all(|b| b.is_ascii_digit()) && seq.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) async fn after(s: &ChatState, room: &str, id: &str, viewer: Option<Uuid>) -> Vec<Line> {
    let mut r = s.redis.clone();
    let reply: Result<StreamRangeReply, _> = r.xrange_count(room_key(room), format!("({id}"), "+", FILL_LIMIT).await;
    match reply {
        Ok(reply) => {
            let mut lines: Vec<Line> = reply.ids.into_iter().filter_map(line_from).collect();
            crate::multichat::keep_visible(&s.db, room, viewer, &mut lines).await;
            with_faces(&s.db, &mut lines).await;
            reactions::with_reactions(&s.db, viewer, lines.iter_mut().map(|l| (room, l))).await;
            crate::unfurl::with_embeds(&s.db, lines.iter_mut().map(|l| (room, l))).await;
            lines
        }
        Err(e) => {
            log::warn!("{room}: xrange: {e}");
            Vec::new()
        }
    }
}

async fn handle_server(s: ChatState, server: String, ip: String, headers: HeaderMap, mut socket: WebSocket) {
    let name = format!("{server}/{EVERY_CHANNEL}");
    let Some(first) = first_text(&mut socket).await else { return };
    let Ok(In::Hello(hello)) = serde_json::from_str::<In>(&first) else {
        let _ = send(&mut socket, &Out::Error { error: "say hello first" }).await;
        return;
    };
    let mut who = match identify(&s, &name, &headers, &hello, &ip).await {
        Ok(who) => Some(who),
        Err(Unknown::Refused(why)) => {
            let _ = send(&mut socket, &Out::Error { error: why }).await;
            return;
        }
        Err(Unknown::Reader) => {
            let _ = send(&mut socket, &Out::Error { error: BAD_NICK }).await;
            return;
        }
        Err(Unknown::Busy) => None,
    };
    let shown = |who: &Option<Who>| match who {
        Some(w) => format!("{}{}", w.from, if w.is_bot() { " (bot)" } else { "" }),
        None => "somebody (database down, reading only)".to_owned(),
    };

    let channels: Vec<String> = match crate::groups::visible_text_channels(&s.db, &server, who.as_ref().and_then(|w| w.user_id), s.is_admin(who.as_ref())).await {
        Ok(channels) => channels,
        Err(e) => {
            log::warn!("{name}: cannot list the channels: {e}");
            let _ = send(&mut socket, &Out::Error { error: "chat is busy, try again" }).await;
            return;
        }
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<Tagged>();
    let mut joined: Vec<Arc<str>> = Vec::new();
    let mut leases: Vec<Lease> = Vec::new();
    for channel in &channels {
        if !follow(&s, &server, channel, &ip, &tx, &mut joined, &mut leases).await {
            let _ = send(&mut socket, &Out::Error { error: "too many tabs" }).await;
            return;
        }
    }
    log::info!("{name}: {} joined, {} channels", shown(&who), joined.len());

    let mut last_seen: HashMap<Arc<str>, (u64, u64)> = HashMap::new();
    let test_room = false;
    let mut speaker = Speaker::of(who.as_ref(), &hello, &ip, test_room);
    let mut beat = Heartbeat::standard();
    let mut shutdown = s.shutdown.clone();
    loop {
        tokio::select! {
            tagged = rx.recv() => match tagged {
                Some((channel, Ok(Event::Line(line, ..)))) => {
                    let id = id_parts(&line.id);
                    if last_seen.get(&channel).is_some_and(|seen| id <= *seen) { continue; }
                    last_seen.insert(channel.clone(), id);
                    if send(&mut socket, &Out::ChannelMessage { channel: &channel, line: &line }).await.is_err() { break; }
                }
                Some((channel, Ok(Event::Count(count, _)))) => {
                    if send(&mut socket, &Out::ChannelCount { channel: &channel, count }).await.is_err() { break; }
                }
                Some((channel, Ok(Event::React(react, ..)))) => {
                    if send(&mut socket, &Out::ChannelReact { channel: &channel, react: &react }).await.is_err() { break; }
                }
                Some((channel, Ok(Event::Delete(id, ..)))) => {
                    if send(&mut socket, &Out::ChannelDelete { channel: &channel, id: &id }).await.is_err() { break; }
                }
                Some((channel, Ok(Event::Embed(update, ..)))) => {
                    if send(&mut socket, &Out::ChannelEmbed { channel: &channel, update: &update }).await.is_err() { break; }
                }
                Some((_, Ok(Event::Mode(..) | Event::Standing(..)))) => {}
                Some((_, Err(n))) => {
                    let missed = format!("missed {n} lines");
                    if send(&mut socket, &Out::Error { error: &missed }).await.is_err() { break; }
                }
                None => break,
            },
            b = beat.next() => {
                if b == Beat::Silent {
                    log::info!("{name}: {} went silent, dropping", shown(&who));
                    break;
                }
                if !ping(&mut socket).await { break; }
            }
            _ = shutdown.changed() => {
                let goodbye = Message::Close(Some(CloseFrame { code: 1001, reason: "draining".into() }));
                let _ = tokio::time::timeout(SEND_TIMEOUT, socket.send(goodbye)).await;
                break;
            }
            incoming = socket.recv() => {
                beat.heard();
                crate::timings::heard(&incoming);
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => continue,
                };
                match serde_json::from_str::<In>(&text) {
                    Ok(In::Since { since }) => {
                        for (channel, id) in since {
                            let Some(channel) = joined.iter().find(|c| c.as_ref() == channel).cloned() else { continue };
                            if !is_stream_id(&id) { continue; }
                            let floor = id_parts(&id);
                            if last_seen.get(&channel).is_some_and(|seen| *seen >= floor) { continue; }
                            last_seen.insert(channel.clone(), floor);
                            let room = format!("{server}/{channel}");
                            let mut failed = false;
                            for line in after(&s, &room, &id, viewer_of(&who)).await {
                                let id = id_parts(&line.id);
                                if last_seen.get(&channel).is_some_and(|seen| id <= *seen) { continue; }
                                last_seen.insert(channel.clone(), id);
                                if send(&mut socket, &Out::ChannelMessage { channel: &channel, line: &line }).await.is_err() { failed = true; break; }
                            }
                            if failed { break; }
                        }
                    }
                    Ok(In::Join { channel }) => {
                        let channel = channel.trim().to_lowercase();
                        if joined.iter().any(|c| c.as_ref() == channel) { continue; }
                        if let Err(wait) = s.limiter.take(&speaker, &name).await {
                            let _ = send(&mut socket, &slow(wait)).await;
                            continue;
                        }
                        let user = who.as_ref().and_then(|w| w.user_id);
                        let seen = crate::groups::channel_names(&server, &channel).is_ok()
                            && crate::groups::may_see_text(&s.db, &server, &channel, user, s.is_admin(who.as_ref())).await.unwrap_or(false);
                        if seen && !follow(&s, &server, &channel, &ip, &tx, &mut joined, &mut leases).await {
                            let _ = send(&mut socket, &Out::Error { error: "too many tabs" }).await;
                        }
                    }
                    Ok(In::React { id, emoji, on, channel }) => {
                        let Some(channel) = channel.map(|c| c.trim().to_lowercase()).filter(|c| joined.iter().any(|j| j.as_ref() == c)) else {
                            let _ = send(&mut socket, &Out::ReactRefused { error: "say which channel", react: &id, wait: None }).await;
                            continue;
                        };
                        let room = format!("{server}/{channel}");
                        let reacted = on_react(&s, &name, &room, Some(&server), &mut who, &mut speaker, (&headers, &hello, &ip, test_room), (&id, &emoji, on)).await;
                        if let Err((error, wait)) = reacted {
                            let _ = send(&mut socket, &Out::ReactRefused { error, react: &id, wait }).await;
                        }
                    }
                    Ok(In::Say { text, image, images, video, audio, channel, reply }) => {
                        let Some(channel) = channel.map(|c| c.trim().to_lowercase()).filter(|c| joined.iter().any(|j| j.as_ref() == c)) else {
                            let _ = send(&mut socket, &Out::Error { error: "say which channel" }).await;
                            continue;
                        };
                        let (text, images, video, audio) = match parse_say(text, image, images, video, audio) {
                            Ok(Some(say)) => say,
                            Ok(None) => continue,
                            Err(why) => {
                                let _ = send(&mut socket, &Out::Error { error: why }).await;
                                continue;
                            }
                        };
                        if let Err(wait) = s.limiter.take(&speaker, &name).await {
                            let _ = send(&mut socket, &slow(wait)).await;
                            continue;
                        }
                        if who.is_none() {
                            match identify(&s, &name, &headers, &hello, &ip).await {
                                Ok(w) => {
                                    who = Some(w);
                                    speaker = Speaker::of(who.as_ref(), &hello, &ip, test_room);
                                    log::info!("{name}: the reader is {}", shown(&who));
                                }
                                Err(Unknown::Refused(why)) => {
                                    let _ = send(&mut socket, &Out::Error { error: why }).await;
                                    break;
                                }
                                Err(Unknown::Reader) => {
                                    let _ = send(&mut socket, &Out::Error { error: BAD_NICK }).await;
                                    break;
                                }
                                Err(Unknown::Busy) => {
                                    let _ = send(&mut socket, &Out::Error { error: "chat is busy, try again" }).await;
                                    continue;
                                }
                            }
                        }
                        let Some(w) = who.as_ref() else { continue };
                        let room = format!("{server}/{channel}");
                        if let Err(why) = accept(&s, &room, Some(&server), w, &text, &images, (video.as_deref(), audio.as_deref()), reply.as_deref()).await {
                            let _ = send(&mut socket, &why.frame()).await;
                            continue;
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    log::info!("{name}: {} left", shown(&who));
}

#[allow(clippy::too_many_arguments)]
fn remember(s: &ChatState, room: &str, id: &str, (w, guest): (&Who, Option<&str>), text: &str, images: &[String], (video, audio): (Option<&str>, Option<&str>), reply: Option<Reply>, mentions: Vec<String>) {
    let db = s.db.clone();
    let room = room.to_owned();
    let id = id.to_owned();
    let speaker = w.from.clone();
    let user_id = w.user_id;
    let text = text.to_owned();
    let image = if images.is_empty() { None } else { Some(images.join(",")) };
    let video = video.map(str::to_owned);
    let audio = audio.map(str::to_owned);
    let streamer = w.streamer;
    let verified = w.verified;
    let groups = w.groups.clone();
    let guest = guest.map(str::to_owned);
    let held = PendingInsert::hold();
    tokio::spawn(async move {
        let _held = held;
        let inserted = tokio::time::timeout(
            Duration::from_secs(2),
            history::store(&db, &room, &id, (&speaker, user_id, guest.as_deref()), &text, image.as_deref(), (video.as_deref(), audio.as_deref()), streamer, verified, &groups, reply.as_ref(), &mentions),
        )
        .await;
        match inserted {
            Ok(Ok(())) => {}
            Ok(Err(e)) => log::warn!("{room}: history: {e}"),
            Err(_) => log::warn!("{room}: history insert timed out"),
        }
    });
}

impl ChatState {
    pub(crate) async fn join(&self, name: &str, ip: &str) -> Option<Joined> {
        self.join_as(name, ip, false).await
    }

    pub(crate) async fn join_as(&self, name: &str, ip: &str, peek: bool) -> Option<Joined> {
        let (start, react_start) = if self.rooms.has(name) {
            (None, None)
        } else {
            (last_id(&mut self.redis.clone(), &room_key(name)).await, last_id(&mut self.redis.clone(), &react_key(name)).await)
        };
        let client = self.client.clone();
        let rooms = self.rooms.clone();
        self.rooms.enter_as(name, ip, peek, |tx| {
            tokio::spawn(reader(client, rooms, name.to_owned(), start, react_start, tx));
        })
    }
}

async fn last_id<C: AsyncCommands>(r: &mut C, key: &str) -> Option<String> {
    let reply: StreamRangeReply = r.xrevrange_count(key, "+", "-", 1).await.ok()?;
    Some(reply.ids.first().map(|id| id.id.clone()).unwrap_or_else(|| "0-0".to_owned()))
}

async fn reader(client: redis::Client, rooms: Rooms, name: String, start: Option<String>, react_start: Option<String>, tx: broadcast::Sender<Event>) {
    let key = room_key(&name);
    let rkey = react_key(&name);
    let topic = crate::rt::chat_topic(&name);
    let config = crate::socket::blocking_config(READ_BLOCK_MS);
    let mut con = loop {
        match client.get_multiplexed_async_connection_with_config(&config).await {
            Ok(con) => break con,
            Err(e) => {
                log::warn!("{name}: reader cannot reach redis: {e}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                if tx.receiver_count() == 0 {
                    log::info!("{name}: room empty, reader done");
                    return;
                }
            }
        }
    };
    let mut last = match start {
        Some(id) => id,
        None => last_id(&mut con, &key).await.unwrap_or_else(|| "0-0".to_owned()),
    };
    let mut rlast = match react_start {
        Some(id) => id,
        None => last_id(&mut con, &rkey).await.unwrap_or_else(|| "0-0".to_owned()),
    };
    let options = StreamReadOptions::default().block(READ_BLOCK_MS).count(100);
    while tx.receiver_count() > 0 {
        let reply: Option<StreamReadReply> = match con.xread_options(&[&key, &rkey], &[&last, &rlast], &options).await {
            Ok(reply) => reply,
            Err(e) => {
                log::warn!("{name}: xread: {e}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                if let Ok(fresh) = client.get_multiplexed_async_connection_with_config(&config).await {
                    con = fresh;
                }
                continue;
            }
        };
        let Some(reply) = reply else { continue };
        for stream in reply.keys {
            let reactions = stream.key == rkey;
            for entry in stream.ids {
                if reactions {
                    rlast = entry.id.clone();
                    if let Some(id) = entry.get::<String>("del") {
                        let _ = tx.send(Event::delete(&id, &topic));
                    } else if let Some(id) = entry.get::<String>("emb") {
                        let embed = crate::unfurl::parse_stored(entry.get::<String>("e").as_deref());
                        let _ = tx.send(Event::embed(EmbedUpdate { id, embed }, &topic));
                    } else if let Some(mode) = entry.get::<String>("mode").as_deref().and_then(ChatMode::parse) {
                        let _ = tx.send(Event::mode(mode, &topic));
                    } else if let Some(said) = entry.get::<String>(crate::room_count::FIELD) {
                        rooms.heard(&name, &said);
                    } else if let Some(push) = entry.get::<String>("st").and_then(|raw| serde_json::from_str::<StandingPush>(&raw).ok()) {
                        let _ = tx.send(Event::standing(push, &topic));
                    } else if let Some(react) = react_from(&entry) {
                        let _ = tx.send(Event::react(react, &topic));
                    }
                    continue;
                }
                last = entry.id.clone();
                if let Some(line) = line_from(entry) {
                    let _ = tx.send(Event::line(line, &topic));
                }
            }
        }
    }
    log::info!("{name}: room empty, reader done");
}

pub(crate) fn viewer_of(who: &Option<Who>) -> Option<Uuid> {
    who.as_ref().and_then(|w| w.user_id.filter(|_| w.verified))
}

pub(crate) async fn latest(s: &ChatState, name: &str) -> Result<Vec<Line>, redis::RedisError> {
    let mut r = s.redis.clone();
    let reply: StreamRangeReply = r.xrevrange_count(room_key(name), "+", "-", HISTORY_LINES).await?;
    let mut lines: Vec<Line> = reply.ids.into_iter().filter_map(line_from).collect();
    lines.reverse();
    with_faces(&s.db, &mut lines).await;
    Ok(lines)
}

const MAX_IMAGES: usize = 10;

pub(crate) fn picture_ids(image: Option<String>, images: Vec<String>) -> Result<Vec<String>, &'static str> {
    let raw = if images.is_empty() { image.into_iter().collect::<Vec<_>>() } else { images };
    if raw.len() > MAX_IMAGES {
        return Err("too many pictures");
    }
    let mut out = Vec::new();
    for raw in raw {
        let Ok(id) = Uuid::parse_str(raw.trim()) else { return Err("bad picture") };
        let id = id.to_string();
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

async fn pictures_exist(db: &sqlx::PgPool, name: &str, ids: &[String], who: Option<Uuid>) -> Result<(), &'static str> {
    for id in ids {
        match crate::media::check(db, crate::media::Kind::Image, id, who).await {
            Ok(Ok(())) => {}
            Ok(Err(crate::media::Refusal::Missing)) => return Err("no such picture"),
            Ok(Err(crate::media::Refusal::NotYours)) => return Err(NOT_YOUR_PICTURE),
            Err(e) => {
                log::warn!("{name}: picture: {e}");
                return Err("chat is busy, try again");
            }
        }
    }
    Ok(())
}

async fn pictures_allowed(db: &sqlx::PgPool, name: &str, server: Option<&str>, ids: &[String], video: Option<&Video>) -> Result<(), &'static str> {
    use crate::moderate::{group_place, may_post, PlaceKind};
    let mut all: Vec<&str> = ids.iter().map(String::as_str).collect();
    if let Some(video) = video {
        all.push(&video.poster);
    }
    if all.is_empty() {
        return Ok(());
    }
    let place = match server {
        Some(server) => group_place(db, server).await,
        None => Ok(PlaceKind::Stream),
    };
    let verdict = match place {
        Ok(place) => may_post(db, &all, place).await,
        Err(e) => Err(e),
    };
    match verdict {
        Ok(verdict) => verdict,
        Err(e) => {
            log::warn!("{name}: picture verdicts: {e}");
            Err("chat is busy, try again")
        }
    }
}

pub(crate) fn split_pictures(raw: Option<String>) -> Vec<String> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else { return Vec::new() };
    raw.split(',').map(|part| part.trim().to_string()).filter(|part| !part.is_empty()).collect()
}

pub(crate) fn line_from(entry: StreamId) -> Option<Line> {
    let from: String = entry.get("from")?;
    let text: String = entry.get("text")?;
    let streamer: String = entry.get("streamer").unwrap_or_else(|| "0".to_owned());
    let verified: String = entry.get("v").unwrap_or_else(|| "0".to_owned());
    let groups: Vec<Badge> = entry.get::<String>("g").and_then(|g| serde_json::from_str(&g).ok()).unwrap_or_default();
    let avatar: Option<i64> = entry.get::<String>("a").and_then(|a| a.parse().ok());
    let user_id: Option<Uuid> = entry.get::<String>("uid").and_then(|u| Uuid::parse_str(&u).ok());
    let oauth_verified = entry.get::<String>("o").as_deref() == Some("1");
    let images = {
        let mut images = split_pictures(entry.get::<String>("img"));
        for part in split_pictures(entry.get::<String>("imgs")) {
            if !images.iter().any(|id| id == &part) {
                images.push(part);
            }
        }
        images
    };
    let image = images.first().cloned();
    let video = Video::parse(entry.get::<String>("vid").as_deref());
    let audio = Audio::parse(entry.get::<String>("aud").as_deref());
    let reply: Option<Reply> = entry.get::<String>("r").and_then(|r| serde_json::from_str(&r).ok());
    let mentions = crate::mentions::from_field(entry.get::<String>("m"));
    let source = crate::multichat::external_from(&entry);
    let guest = entry.get::<String>("gid").filter(|g| crate::guests::valid_id(g));
    Some(Line {
        at: id_parts(&entry.id).0,
        id: entry.id,
        from,
        text,
        streamer: streamer == "1",
        verified: verified == "1",
        groups,
        avatar,
        oauth_verified,
        user_id,
        image,
        images,
        video,
        audio,
        reply,
        mentions,
        reactions: Vec::new(),
        embed: None,
        source,
        guest,
    })
}

pub(crate) fn room_key(name: &str) -> String {
    format!("chat:{name}")
}

fn react_key(name: &str) -> String {
    format!("chatr:{name}")
}

const KEEP_REACTS: usize = 200;

fn react_from(entry: &StreamId) -> Option<React> {
    let id: String = entry.get("l")?;
    let emoji: String = entry.get("e")?;
    let who: String = entry.get("w")?;
    let on: String = entry.get("on")?;
    Some(React { id, emoji, who, on: on == "1" })
}

pub(crate) fn clean_nick(raw: &str) -> String {
    raw.trim().chars().take(MAX_NICK_CHARS).collect()
}

pub(crate) fn valid_nick(nick: &str) -> bool {
    !nick.is_empty() && nick.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

const MAX_COMBINING: usize = 4;

pub(crate) fn clean_text(raw: &str) -> String {
    scrub(raw, 2, false).trim().to_owned()
}

const MAX_LINE_BREAKS: usize = 3;

pub(crate) fn clean_lines(raw: &str) -> String {
    let text = scrub(raw, MAX_LINE_BREAKS, true);
    let mut start = 0;
    for (i, c) in text.char_indices() {
        if c == '\n' {
            start = i + 1;
        } else if !c.is_whitespace() {
            break;
        }
    }
    let kept = text[start..].trim_end();
    if kept.contains('\n') {
        kept.to_owned()
    } else {
        kept.trim_start().to_owned()
    }
}

fn scrub(raw: &str, max_breaks: usize, tabs: bool) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut newlines = 0;
    let mut marks = 0;
    for c in raw.chars() {
        if c == '\n' {
            newlines += 1;
            if newlines > max_breaks {
                continue;
            }
        } else if (c.is_control() && !(tabs && c == '\t')) || is_invisible(c) {
            continue;
        } else if !c.is_whitespace() {
            newlines = 0;
        }
        if is_combining(c) {
            marks += 1;
            if marks > MAX_COMBINING {
                continue;
            }
        } else {
            marks = 0;
        }
        out.push(c);
    }
    out
}

fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}' | '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'
    )
}

fn is_combining(c: char) -> bool {
    matches!(c, '\u{0300}'..='\u{036F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_drain_waits_for_history_inserts_in_flight() {
        let before = pending_inserts();
        let a = PendingInsert::hold();
        let b = PendingInsert::hold();
        assert!(pending_inserts() >= before + 2);
        drop(a);
        drop(b);
        assert!(pending_inserts() < before + 2, "a finished insert no longer holds the drain");
    }

    #[test]
    fn a_channel_sits_beside_a_stream_room() {
        let _ = Router::<ChatState>::new()
            .route("/chat/{name}", get(|| async { "stream" }))
            .route("/chat/{server}/{channel}", get(|| async { "channel" }))
            .merge(history::routes());
    }

    #[test]
    fn a_server_sockets_line_carries_its_channel() {
        let line = Line {
            id: "1729000000000-0".into(),
            from: "bob".into(),
            text: "hi".into(),
            streamer: false,
            verified: true,
            groups: Vec::new(),
            avatar: None,
            oauth_verified: false,
            user_id: Some(Uuid::nil()),
            at: 1729000000000,
            image: None,
            images: Vec::new(),
            video: None,
            audio: None,
            reply: None,
            mentions: Vec::new(),
            reactions: Vec::new(),
            embed: None,
            source: None,
            guest: None,
        };
        let text = serde_json::to_string(&Out::ChannelMessage { channel: "general", line: &line }).unwrap();
        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(frame["type"], "message");
        assert_eq!(frame["channel"], "general");
        assert_eq!(frame["id"], "1729000000000-0");
        assert_eq!(frame["from"], "bob");
        assert_eq!(frame["verified"], true);
        assert!(frame.get("user_id").is_none());
        assert_eq!(serde_json::to_string(&Out::ChannelCount { channel: "general", count: 3 }).unwrap(), r#"{"type":"count","channel":"general","count":3}"#);
        assert!(!crate::valid_name(EVERY_CHANNEL));
    }

    #[test]
    fn a_reply_carries_a_short_quote_of_its_line() {
        let long: String = "a".repeat(400);
        let line = Line {
            id: "1729000000000-0".into(),
            from: "ann".into(),
            text: long,
            streamer: false,
            verified: true,
            groups: Vec::new(),
            avatar: Some(1700000000),
            oauth_verified: false,
            user_id: Some(Uuid::nil()),
            at: 1729000000000,
            image: Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e".into()),
            images: vec!["6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e".into()],
            video: None,
            audio: None,
            reply: None,
            mentions: Vec::new(),
            reactions: Vec::new(),
            embed: None,
            source: None,
            guest: None,
        };
        let quote = Reply::of(&line);
        assert_eq!(quote.text.chars().count(), REPLY_QUOTE_CHARS);
        assert_eq!((quote.id.as_str(), quote.from.as_str(), quote.images, quote.avatar), ("1729000000000-0", "ann", 1, Some(1700000000)));
        let answer = Line { id: "1729000000001-0".into(), text: "yes".into(), reply: Some(quote.clone()), ..line.clone() };
        let frame: serde_json::Value = serde_json::to_value(&answer).unwrap();
        assert_eq!(frame["reply"]["id"], "1729000000000-0");
        assert_eq!(frame["reply"]["from"], "ann");
        let plain: serde_json::Value = serde_json::to_value(&line).unwrap();
        assert!(plain.get("reply").is_none(), "a line that answers nothing has no reply key");
        let back: Line = serde_json::from_value(frame).unwrap();
        assert_eq!(back.reply, Some(quote));
        let old: Line = serde_json::from_str(r#"{"id":"1-0","from":"bob","text":"hi","streamer":false,"verified":false,"groups":[],"avatar":null,"oauth_verified":false,"at":1}"#).unwrap();
        assert!(old.reply.is_none());
        match serde_json::from_str::<In>(r#"{"type":"say","text":"yes","reply":"1729000000000-0"}"#).unwrap() {
            In::Say { reply, .. } => assert_eq!(reply.as_deref(), Some("1729000000000-0")),
            _ => panic!("a say"),
        }
    }

    fn counts(rx: &mut broadcast::Receiver<Event>) -> Vec<usize> {
        let mut seen = Vec::new();
        while let Ok(event) = rx.try_recv() {
            if let Event::Count(n, _) = event {
                seen.push(n);
            }
        }
        seen
    }

    #[test]
    fn a_count_heard_from_other_instances_adds_to_this_ones() {
        let rooms = Rooms::new("me".into());
        let Joined { rx: mut watching, lease: _a } = rooms.enter("cats", "1.1.1.1", |_| {}).unwrap();
        assert_eq!(counts(&mut watching), vec![1]);
        rooms.heard("cats", "me=1,other-1=4,other-2=2");
        assert_eq!(rooms.count("cats"), 7);
        assert_eq!(rooms.viewers("cats"), 1, "viewers stays this instance's own");
        assert_eq!(counts(&mut watching), vec![7]);
        rooms.heard("cats", "me=9,other-1=4,other-2=2");
        assert!(counts(&mut watching).is_empty(), "this instance's own entry in the list changes nothing");
        let _b = rooms.enter("cats", "2.2.2.2", |_| {}).unwrap();
        assert_eq!(counts(&mut watching), vec![8], "a local join shows at once, on top of the others");
        rooms.heard("dogs", "other-1=4");
        assert_eq!(rooms.count("dogs"), 0, "a room this instance doesn't hold is not made");
        assert_eq!(locked(&rooms.0.dirty).len(), 1);
    }

    #[test]
    fn a_shared_bucket_decides_and_a_dead_redis_leaves_it_to_this_instance() {
        let mut asked = false;
        assert_eq!(decide(Some(0), || { asked = true; Err(Duration::from_secs(1)) }), Ok(()));
        assert!(!asked, "redis answered: the local bucket is not asked");
        assert_eq!(decide(Some(1500), || Ok(())), Err(Duration::from_millis(1500)));
        assert_eq!(decide(None, || Ok(())), Ok(()));
        assert_eq!(decide(None, || Err(Duration::from_secs(3))), Err(Duration::from_secs(3)));
    }

    #[test]
    fn a_bucket_is_one_per_kind_speaker_and_room() {
        let id = Uuid::nil();
        let keys = [
            bucket_key("say", &Speaker::Account(id), "cats"),
            bucket_key("react", &Speaker::Account(id), "cats"),
            bucket_key("say", &Speaker::Account(id), "dogs"),
            bucket_key("say", &Speaker::Streamer("cats".into()), "cats"),
            bucket_key("say", &Speaker::TestOwner("cats".into()), "cats"),
            bucket_key("say", &Speaker::Nick("1.2.3.4".into(), "al".into()), "cats"),
            bucket_key("say", &Speaker::Nick("1.2.3.4".into(), "bo".into()), "cats"),
            bucket_key("say", &Speaker::Nick("1.2.3.4".into(), "al".into()), "srv/general"),
        ];
        let distinct: HashSet<&String> = keys.iter().collect();
        assert_eq!(distinct.len(), keys.len(), "{keys:?}");
        assert!(keys.iter().all(|k| k.starts_with("chatbucket:")));
    }

    fn test_redis_url() -> String {
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())
    }

    #[tokio::test]
    #[ignore]
    async fn two_instances_share_one_bucket() {
        let redis = crate::connect_redis(&test_redis_url()).await;
        let room = format!("bucket-{}-{}", std::process::id(), rand::random::<u32>());
        let one = Limiter::new().sharing(redis.clone());
        let two = Limiter::new().sharing(redis.clone());
        let al = Speaker::Nick("192.0.2.7".into(), "al".into());
        assert_eq!(one.take(&al, &room).await, Ok(()));
        assert_eq!(two.take(&al, &room).await, Ok(()), "the second of the anon tier's 2, on the other instance");
        let wait = one.take(&al, &room).await.unwrap_err();
        assert!(wait > Duration::from_secs(25) && wait <= Duration::from_secs(30), "{wait:?}");
        assert!(two.take(&al, &room).await.is_err(), "the other instance has no fresh bucket of its own");
        assert_eq!(one.take(&Speaker::Nick("192.0.2.7".into(), "bo".into()), &room).await, Ok(()));
        assert_eq!(one.take(&al, &format!("{room}-x")).await, Ok(()));
        let reacts = Limiter::for_reactions().sharing(redis.clone());
        for _ in 0..10 {
            assert_eq!(reacts.take(&al, &room).await, Ok(()));
        }
        assert!(reacts.take(&al, &room).await.is_err());
        let ttl: i64 = redis::cmd("PTTL").arg(bucket_key("say", &al, &room)).query_async(&mut redis.clone()).await.unwrap();
        assert!(ttl > 0 && ttl <= 61_000, "a bucket is gone once it would be full again: {ttl}");
    }

    async fn settles(rooms: &[&Rooms], room: &str, want: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while rooms.iter().any(|r| r.count(room) != want) {
            assert!(Instant::now() < deadline, "counts {:?}, wanted {want}", rooms.iter().map(|r| r.count(room)).collect::<Vec<_>>());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    #[ignore]
    async fn two_instances_agree_on_a_rooms_count() {
        let url = test_redis_url();
        let redis = crate::connect_redis(&url).await;
        let client = redis::Client::open(url.as_str()).unwrap();
        let room = format!("count-{}-{}", std::process::id(), rand::random::<u32>());
        let start = last_id(&mut redis.clone(), &react_key(&room)).await;
        let a = Rooms::new("inst-a".into());
        let b = Rooms::new("inst-b".into());
        tokio::spawn(a.clone().keep_counts(redis.clone()));
        tokio::spawn(b.clone().keep_counts(redis.clone()));
        let join = |rooms: &Rooms, ip: &str| {
            let (client, mine, name, start) = (client.clone(), rooms.clone(), room.clone(), start.clone());
            rooms.enter(&room, ip, move |tx| {
                tokio::spawn(reader(client, mine, name, start.clone(), start, tx));
            }).unwrap()
        };
        let a1 = join(&a, "1.1.1.1");
        let a2 = join(&a, "2.2.2.2");
        let mut on_b = join(&b, "3.3.3.3");
        settles(&[&a, &b], &room, 3).await;
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut told = Vec::new();
        while !told.contains(&3) && Instant::now() < deadline {
            told.extend(counts(&mut on_b.rx));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(told.contains(&3), "b's socket was told the room's whole count: {told:?}");
        drop(a1);
        settles(&[&a, &b], &room, 2).await;

        let mut r = redis.clone();
        let (now, _): (i64, i64) = redis::cmd("TIME").query_async(&mut r).await.unwrap();
        let _: () = redis::cmd("HSET").arg(crate::room_count::key(&room)).arg("h:ghost").arg(format!("4:{now}")).query_async(&mut r).await.unwrap();
        b.publish(&redis, true).await;
        settles(&[&a, &b], &room, 6).await;
        let stale = now - crate::room_count::FRESH_SECS - 5;
        let _: () = redis::cmd("HSET").arg(crate::room_count::key(&room)).arg("h:ghost").arg(format!("4:{stale}")).query_async(&mut r).await.unwrap();
        a.publish(&redis, true).await;
        settles(&[&a, &b], &room, 2).await;
        let ghost: Option<String> = redis::cmd("HGET").arg(crate::room_count::key(&room)).arg("h:ghost").query_async(&mut r).await.unwrap();
        assert_eq!(ghost, None, "a stale instance is dropped from the hash");

        let peek = b.enter_as(&room, "4.4.4.4", true, |_| {});
        drop(on_b);
        settles(&[&a, &b], &room, 1).await;
        drop(peek);
        let c = Rooms::new("inst-c".into());
        tokio::spawn(c.clone().keep_counts(redis.clone()));
        let start = last_id(&mut redis.clone(), &react_key(&room)).await;
        let (client_c, mine_c, name_c) = (client.clone(), c.clone(), room.clone());
        let peek_c = c.enter_as(&room, "5.5.5.5", true, move |tx| {
            tokio::spawn(reader(client_c, mine_c, name_c, start.clone(), start, tx));
        });
        settles(&[&c], &room, 1).await;
        drop(peek_c);
        drop(a2);
        a.publish(&redis, false).await;
        b.publish(&redis, false).await;
        let left: bool = redis::cmd("EXISTS").arg(crate::room_count::key(&room)).query_async(&mut r).await.unwrap();
        assert!(!left, "an empty room leaves no count behind");
    }

    #[test]
    fn a_room_counts_the_live_set_and_is_gone_when_its_last_lease_drops() {
        let rooms = Rooms::default();
        let mut opened = 0;
        let a = rooms.enter("cats", "1.1.1.1", |_| opened += 1).unwrap();
        let b = rooms.enter("cats", "2.2.2.2", |_| opened += 1).unwrap();
        assert_eq!(opened, 1, "one reader per room");
        assert_eq!(rooms.viewers("cats"), 2);
        let Joined { rx: mut watching, lease: kept } = a;
        assert_eq!(counts(&mut watching), vec![1, 2]);
        drop(b);
        assert_eq!(rooms.viewers("cats"), 1);
        assert_eq!(counts(&mut watching), vec![1]);
        drop(kept);
        assert!(rooms.is_empty());
        assert_eq!(rooms.viewers("cats"), 0);
    }

    #[test]
    fn a_leave_that_never_comes_is_still_a_leave() {
        let rooms = Rooms::default();
        {
            let _forgot = rooms.enter("cats", "1.1.1.1", |_| {}).unwrap();
        }
        assert!(rooms.is_empty(), "no explicit leave: the lease is the leave");
        let lease = rooms.enter("cats", "1.1.1.1", |_| {}).unwrap().lease;
        rooms.release("cats", lease.id);
        assert!(rooms.is_empty());
        let other = rooms.enter("cats", "1.1.1.1", |_| {}).unwrap();
        drop(lease);
        assert_eq!(rooms.viewers("cats"), 1, "a second release of one id takes nothing from somebody else");
        drop(other);
        assert!(rooms.is_empty());
    }

    #[tokio::test]
    async fn a_handler_that_panics_or_is_killed_mid_join_leaves_nothing_behind() {
        let rooms = Rooms::default();
        let mine = rooms.clone();
        let panicked = tokio::spawn(async move {
            let _joined = mine.enter("cats", "1.1.1.1", |_| {}).unwrap();
            tokio::task::yield_now().await;
            panic!("a handler fell over after the join");
        })
        .await;
        assert!(panicked.is_err());
        assert!(rooms.is_empty(), "a panic gives the room back");

        let mine = rooms.clone();
        let (joined, mut told) = tokio::sync::oneshot::channel();
        let killed = tokio::spawn(async move {
            let _joined = mine.enter("cats", "1.1.1.1", |_| {}).unwrap();
            let _ = joined.send(());
            std::future::pending::<()>().await;
        });
        (&mut told).await.unwrap();
        assert_eq!(rooms.viewers("cats"), 1);
        killed.abort();
        assert!(killed.await.unwrap_err().is_cancelled());
        assert!(rooms.is_empty(), "an aborted task gives the room back");
    }

    #[test]
    fn flapping_a_thousand_times_ends_where_it_started() {
        let rooms = Rooms::default();
        let stays = rooms.enter("cats", "9.9.9.9", |_| {}).unwrap();
        let mut opened = 0;
        for n in 0..1000 {
            let ip = format!("1.1.1.{}", n % 7);
            let a = rooms.enter("cats", &ip, |_| opened += 1).unwrap();
            let b = rooms.enter("dogs", &ip, |_| opened += 1).unwrap();
            assert_eq!(rooms.viewers("cats"), 2);
            if n % 2 == 0 {
                drop(a);
                drop(b);
            } else {
                drop(b);
                drop(a);
            }
        }
        assert_eq!(opened, 1000, "dogs is opened and closed each time, cats never again");
        assert_eq!(rooms.viewers("cats"), 1);
        assert_eq!(rooms.viewers("dogs"), 0);
        let Joined { rx: mut watching, lease } = stays;
        let seen = counts(&mut watching);
        assert!(seen.iter().all(|n| *n == 1 || *n == 2), "every count is the size of the set at the time");
        drop(lease);
        assert!(rooms.is_empty());
    }

    #[test]
    fn one_address_holds_at_most_its_tabs_in_a_room_counted_from_the_set() {
        let rooms = Rooms::default();
        let held: Vec<Joined> = (0..MAX_SOCKETS_PER_IP).map(|_| rooms.enter("cats", "1.1.1.1", |_| {}).unwrap()).collect();
        assert!(rooms.enter("cats", "1.1.1.1", |_| {}).is_none());
        assert!(rooms.enter("dogs", "1.1.1.1", |_| {}).is_some_and(|j| j.lease.id > 0));
        let other = rooms.enter("cats", "2.2.2.2", |_| {}).unwrap();
        drop(held);
        assert_eq!(rooms.viewers("cats"), 1);
        assert!(rooms.enter("cats", "1.1.1.1", |_| {}).is_some());
        drop(other);
        assert!(rooms.is_empty());
    }

    #[test]
    fn an_address_holds_at_most_its_chat_sockets() {
        let slots = IpSlots::new(MAX_CHAT_SOCKETS_PER_IP);
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "1.2.3.4, 10.0.0.1".parse().unwrap());
        let held: Vec<Option<IpSlot>> = (0..MAX_CHAT_SOCKETS_PER_IP).map(|_| socket_slot(&slots, &headers).ok().flatten()).collect();
        assert!(held.iter().all(Option::is_some));
        let refused = socket_slot(&slots, &headers).err().expect("one past the cap is refused");
        assert_eq!(refused.status(), axum::http::StatusCode::TOO_MANY_REQUESTS);
        assert!(matches!(socket_slot(&slots, &HeaderMap::new()), Ok(None)), "inside the network nothing is capped");
        drop(held);
        assert_eq!(slots.held("1.2.3.4"), 0);
    }

    #[test]
    fn a_since_id_is_a_stream_id() {
        assert!(is_stream_id("1729000000000-0"));
        assert!(is_stream_id("0-0"));
        assert!(!is_stream_id("garbage"));
        assert!(!is_stream_id("1-2-3"));
        assert!(!is_stream_id("-1"));
        assert!(!is_stream_id("1-"));
        assert!(!is_stream_id(""));
    }

    #[test]
    fn a_say_is_cleaned_before_it_costs() {
        assert_eq!(parse_say("  hi  ".into(), None, Vec::new(), None, None), Ok(Some(("hi".into(), Vec::new(), None, None))));
        assert_eq!(parse_say("   ".into(), None, Vec::new(), None, None), Ok(None));
        assert_eq!(parse_say("   ".into(), None, Vec::new(), Some(" ".into()), None), Ok(None), "an empty video is none");
        assert_eq!(parse_say("x".repeat(MAX_TEXT_CHARS + 1), None, Vec::new(), None, None), Err("too long"));
        assert_eq!(parse_say("x".repeat(MAX_TEXT_CHARS), None, Vec::new(), None, None).map(|s| s.map(|(t, ..)| t.chars().count())), Ok(Some(1500)));
        let code = "\n\n```rs\n\tfn main() {\n\n\n\n\n        go();\n    }\n```  \n\n";
        assert_eq!(parse_say(code.into(), None, Vec::new(), None, None), Ok(Some(("```rs\n\tfn main() {\n\n\n        go();\n    }\n```".into(), Vec::new(), None, None))));
        assert_eq!(parse_say(String::new(), Some("not-an-id".into()), Vec::new(), None, None), Err("bad picture"));
        assert_eq!(parse_say(String::new(), None, Vec::new(), Some("not-an-id".into()), None), Err("bad video"));
        let id = "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e";
        assert_eq!(parse_say(String::new(), Some(id.into()), Vec::new(), None, None), Ok(Some((String::new(), vec![id.into()], None, None))));
        assert_eq!(parse_say(String::new(), None, Vec::new(), Some(id.to_uppercase()), None), Ok(Some((String::new(), Vec::new(), Some(id.into()), None))));
    }

    #[test]
    fn a_voice_message_alone_is_a_line() {
        let id = "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e";
        assert_eq!(parse_say(String::new(), None, Vec::new(), None, Some(id.to_uppercase())), Ok(Some((String::new(), Vec::new(), None, Some(id.into())))));
        assert_eq!(parse_say("  ".into(), None, Vec::new(), None, Some(" ".into())), Ok(None), "an empty voice message is none");
        assert_eq!(parse_say(String::new(), None, Vec::new(), None, Some("nope".into())), Err(BAD_AUDIO));
        let frame: In = serde_json::from_str(&format!(r#"{{"type":"say","text":"","audio":"{id}"}}"#)).unwrap();
        assert!(matches!(frame, In::Say { audio: Some(ref a), .. } if a == id));
        let frame: In = serde_json::from_str(r#"{"type":"say","text":"hi"}"#).unwrap();
        assert!(matches!(frame, In::Say { audio: None, .. }), "an older page's say has no audio");
    }

    #[test]
    fn a_voice_message_is_kept_as_its_id_and_its_length() {
        let a = Audio { id: "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e".into(), duration_ms: 4_250, peaks: None };
        assert_eq!(a.stored(), "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,4250");
        assert_eq!(Audio::parse(Some(&a.stored())), Some(a.clone()));
        assert_eq!(Audio::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e")), None, "no length, no voice message");
        assert_eq!(Audio::parse(Some("x,1")), None);
        assert_eq!(Audio::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,-1")), None);
        assert_eq!(Audio::parse(None), None);
        let json = serde_json::to_value(&a).unwrap();
        assert_eq!(json, serde_json::json!({ "id": "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e", "duration_ms": 4250 }));
        let line: Line = serde_json::from_value(serde_json::json!({
            "id": "1-0", "from": "al", "text": "", "streamer": false, "verified": true, "groups": [],
            "avatar": null, "oauth_verified": false, "at": 0, "audio": json
        }))
        .unwrap();
        assert_eq!(line.audio.as_ref(), Some(&a));
        assert!(Reply::of(&line).audio, "a quote says it answers a voice message");
        let kept: Line = serde_json::from_value(serde_json::json!({
            "id": "1-0", "from": "al", "text": "hi", "streamer": false, "verified": true, "groups": [],
            "avatar": null, "oauth_verified": false, "at": 0
        }))
        .unwrap();
        assert_eq!(kept.audio, None, "a line kept before voice messages reads as none");
        assert!(!serde_json::to_string(&kept).unwrap().contains("audio"));
    }

    #[test]
    fn a_voice_message_keeps_its_waveform() {
        let id = "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e";
        let peaks = Peaks::of(&[0.0, 0.25, 0.5, 1.0]).unwrap();
        let a = Audio { id: id.into(), duration_ms: 4_250, peaks: Some(peaks.clone()) };
        assert_eq!(a.stored(), format!("{id},4250,00193264"));
        assert_eq!(Audio::parse(Some(&a.stored())), Some(a.clone()));
        let json = serde_json::to_value(&a).unwrap();
        assert_eq!(json, serde_json::json!({ "id": id, "duration_ms": 4250, "peaks": [0.0, 0.25, 0.5, 1.0] }));
        assert_eq!(serde_json::from_value::<Audio>(json).unwrap(), a);
        assert_eq!(Audio::parse(Some(&format!("{id},4250,zz"))), Some(Audio { id: id.into(), duration_ms: 4_250, peaks: None }), "a bad waveform reads as flat");
        assert_eq!(Audio::parse(Some(&format!("{id},4250,65"))).unwrap().peaks, None, "over the top is no waveform");
        assert_eq!(Peaks::of_kept(&peaks.kept()), Some(peaks));
    }

    #[test]
    fn a_waveform_is_short_and_between_zero_and_one() {
        assert!(Peaks::of(&[0.5; 40]).is_some());
        assert!(Peaks::of(&[0.5; Peaks::MAX]).is_some());
        assert_eq!(Peaks::of(&[0.5; Peaks::MAX + 1]), None);
        assert_eq!(Peaks::of(&[]), None);
        assert_eq!(Peaks::of(&[0.2, 1.01]), None);
        assert_eq!(Peaks::of(&[-0.01]), None);
        assert_eq!(Peaks::of(&[f64::NAN]), None);
        assert_eq!(Peaks::of(&[f64::INFINITY]), None);
        assert_eq!(Peaks::of_kept(&[101]), None);
        assert_eq!(Peaks::of_kept(&[-1]), None);
        assert!(serde_json::from_value::<Audio>(serde_json::json!({ "id": "a", "duration_ms": 1, "peaks": [2.0] })).is_err());
    }

    #[test]
    fn videos_are_off_in_a_streams_chat() {
        let id = Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e");
        assert!(!STREAM_CHAT_VIDEO, "videos stay off in a stream's chat until it has moderation");
        assert_eq!(stream_video_refusal(None, id, STREAM_CHAT_VIDEO), Some("videos are off in stream chat for now"));
        assert_eq!(stream_video_refusal(None, None, STREAM_CHAT_VIDEO), None, "a line with no video goes");
        assert_eq!(stream_video_refusal(Some("cats"), id, STREAM_CHAT_VIDEO), None, "a group channel keeps its videos");
        assert_eq!(stream_video_refusal(None, id, true), None, "the flag turns them back on");
        let refused: Refused = NO_STREAM_VIDEO.into();
        assert!(matches!(refused.frame(), Out::Error { error: "videos are off in stream chat for now" }), "the socket hears it as an error and stays open");
    }

    #[test]
    fn a_video_is_kept_as_its_id_and_its_posters() {
        let v = Video { id: "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e".into(), poster: "7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e".into(), ..Video::default() };
        assert_eq!(Video::parse(Some(&v.stored())), Some(v.clone()));
        assert_eq!(Video::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e")), None, "no poster, no video");
        assert_eq!(Video::parse(Some("x,y")), None);
        assert_eq!(Video::parse(None), None);
        let json = serde_json::to_value(&v).unwrap();
        assert_eq!(json["poster"], "7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e");
        assert!(json.get("duration_ms").is_none() && json.get("width").is_none(), "an old video sends no facts it does not have");
    }

    #[test]
    fn a_video_keeps_its_length_size_and_bytes() {
        let v = Video {
            id: "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e".into(),
            poster: "7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e".into(),
            duration_ms: Some(14_200),
            width: Some(720),
            height: Some(1280),
            bytes: Some(2_411_724),
        };
        assert_eq!(v.stored(), "6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e,14200,720,1280,2411724");
        assert_eq!(Video::parse(Some(&v.stored())), Some(v.clone()));
        let json = serde_json::to_value(&v).unwrap();
        assert_eq!(json["duration_ms"], 14_200);
        assert_eq!(json["width"], 720);
        assert_eq!(json["height"], 1280);
        assert_eq!(json["bytes"], 2_411_724);
        let old = Video::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e")).unwrap();
        assert_eq!((old.duration_ms, old.width, old.height, old.bytes), (None, None, None, None), "rows from before the size keep working");
        let part = Video::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e,9000,0,0,512")).unwrap();
        assert_eq!((part.duration_ms, part.width, part.height, part.bytes), (Some(9000), None, None, Some(512)), "a zero is unknown");
        let bad = Video::parse(Some("6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e,7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e,x,-4,,9")).unwrap();
        assert_eq!((bad.duration_ms, bad.width, bad.height, bad.bytes), (None, None, None, Some(9)));
        assert_eq!(Video::parse(Some(&v.stored())).unwrap().stored().split(',').nth(1), Some("7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e"), "the poster stays the second field");
    }

    fn about(wait: Duration, secs: f64) -> bool {
        (wait.as_secs_f64() - secs).abs() < 0.01
    }

    #[test]
    fn a_nick_has_two_lines_then_one_every_thirty_seconds() {
        let now = Instant::now();
        let at = |secs: u64| now + Duration::from_secs(secs);
        let mut b = Bucket::new(ANON_TIER, now);
        assert!(b.take(ANON_TIER, now).is_ok());
        assert!(b.take(ANON_TIER, now).is_ok());
        assert!(about(b.take(ANON_TIER, now).unwrap_err(), 30.0));
        assert!(about(b.take(ANON_TIER, at(10)).unwrap_err(), 20.0));
        assert!(b.take(ANON_TIER, at(30)).is_ok());
        assert!(about(b.take(ANON_TIER, at(30)).unwrap_err(), 30.0));
        assert!(b.take(ANON_TIER, at(600)).is_ok());
        assert!(b.take(ANON_TIER, at(600)).is_ok());
        assert!(b.take(ANON_TIER, at(600)).is_err());
    }

    #[test]
    fn a_login_has_three_lines_then_one_every_three_and_a_third_seconds() {
        let now = Instant::now();
        let mut b = Bucket::new(LOGIN_TIER, now);
        for _ in 0..3 {
            assert!(b.take(LOGIN_TIER, now).is_ok());
        }
        assert!(about(b.take(LOGIN_TIER, now).unwrap_err(), 10.0 / 3.0));
        assert!(b.take(LOGIN_TIER, now + Duration::from_millis(3334)).is_ok());
        assert!(b.take(LOGIN_TIER, now + Duration::from_millis(3334)).is_err());
    }

    #[test]
    fn the_bucket_is_the_speakers_not_the_sockets() {
        let limiter = Limiter::new();
        let now = Instant::now();
        let alice = Speaker::Nick("1.2.3.4".into(), "alice".into());
        assert!(limiter.take_at(&alice, "room", now).is_ok());
        assert!(limiter.take_at(&alice, "room", now).is_ok());
        assert!(limiter.take_at(&Speaker::of(None, &Hello { nick: Some("Alice".into()), session: None, token: None, bot: None, since: None, guest: None }, "1.2.3.4", false), "room", now).is_err());
        assert!(limiter.take_at(&alice, "other", now).is_ok());
        assert!(limiter.take_at(&Speaker::Nick("1.2.3.4".into(), "bob".into()), "room", now).is_ok());
        let bob = Speaker::Account(Uuid::nil());
        for _ in 0..3 {
            assert!(limiter.take_at(&bob, "room", now).is_ok());
        }
        assert!(limiter.take_at(&bob, "room", now).is_err());
    }

    #[test]
    fn full_buckets_are_forgotten() {
        let limiter = Limiter::new();
        let now = Instant::now();
        let alice = Speaker::Nick("1.2.3.4".into(), "alice".into());
        let bob = Speaker::Account(Uuid::nil());
        for _ in 0..2 {
            limiter.take_at(&alice, "room", now).unwrap();
        }
        limiter.take_at(&bob, "room", now).unwrap();
        limiter.take_at(&alice, "room", now + Duration::from_secs(30)).unwrap();
        assert_eq!(limiter.inner.lock().unwrap().by_speaker.len(), 2);
        let carol = Speaker::Nick("5.6.7.8".into(), "carol".into());
        limiter.take_at(&carol, "room", now + SWEEP_EVERY).unwrap();
        let kept: Vec<Speaker> = limiter.inner.lock().unwrap().by_speaker.keys().map(|(s, _)| s.clone()).collect();
        assert_eq!(kept.len(), 2, "{kept:?}");
        assert!(kept.contains(&alice) && kept.contains(&carol), "{kept:?}");
    }

    #[test]
    fn who_draws_on_which_bucket() {
        let hello = Hello { nick: Some(" Bob ".into()), session: None, token: None, bot: None, since: None, guest: None };
        let id = Uuid::nil();
        let login = Who { from: "bob".into(), streamer: false, verified: true, groups: Vec::new(), user_id: Some(id), guest: None };
        assert_eq!(Speaker::of(Some(&login), &hello, "1.2.3.4", false), Speaker::Account(id));
        let streamer = Who { from: "room".into(), streamer: true, verified: false, groups: Vec::new(), user_id: None, guest: None };
        assert_eq!(Speaker::of(Some(&streamer), &hello, "1.2.3.4", false), Speaker::Streamer("room".into()));
        let own = Who { from: "room".into(), streamer: true, verified: true, groups: Vec::new(), user_id: Some(id), guest: None };
        assert_eq!(Speaker::of(Some(&own), &hello, "1.2.3.4", false), Speaker::Account(id));
        let nick = Who { from: "Bob".into(), streamer: false, verified: false, groups: Vec::new(), user_id: None, guest: None };
        assert_eq!(Speaker::of(Some(&nick), &hello, "1.2.3.4", false), Speaker::Nick("1.2.3.4".into(), "bob".into()));
        assert_eq!(Speaker::of(None, &hello, "1.2.3.4", false), Speaker::Nick("1.2.3.4".into(), "bob".into()));
        assert_eq!(Speaker::of(None, &Hello { nick: None, session: None, token: None, bot: None, since: None, guest: None }, "1.2.3.4", false), Speaker::Nick("1.2.3.4".into(), String::new()));
        assert_eq!(Speaker::Account(id).tier(), LOGIN_TIER);
        assert_eq!(Speaker::Streamer("room".into()).tier(), LOGIN_TIER);
        assert_eq!(Speaker::Nick("1.2.3.4".into(), "bob".into()).tier(), ANON_TIER);
    }

    #[test]
    fn only_a_test_streams_own_session_chats_fast() {
        let hello = Hello { nick: Some("pixelfan".into()), session: Some(1), token: Some(2), bot: Some(true), since: None, guest: None };
        let id = Uuid::nil();
        let owner = Who { from: "dummy-mango".into(), streamer: true, verified: false, groups: Vec::new(), user_id: None, guest: None };
        let guest = Who { from: "pixelfan".into(), streamer: false, verified: false, groups: Vec::new(), user_id: None, guest: None };
        let login = Who { from: "bob".into(), streamer: false, verified: true, groups: Vec::new(), user_id: Some(id), guest: None };
        let room = is_test_room("dummy-", false, "dummy-mango", true);
        assert!(room);
        assert_eq!(Speaker::of(Some(&owner), &hello, "1.2.3.4", room).tier(), TEST_OWNER_TIER);
        assert_eq!(Speaker::of(Some(&owner), &hello, "1.2.3.4", is_test_room("dummy-", false, "dummy-mango", false)).tier(), LOGIN_TIER);
        assert_eq!(Speaker::of(Some(&guest), &hello, "1.2.3.4", room).tier(), ANON_TIER);
        assert_eq!(Speaker::of(None, &hello, "1.2.3.4", room).tier(), ANON_TIER);
        assert_eq!(Speaker::of(Some(&login), &hello, "1.2.3.4", room).tier(), LOGIN_TIER);
        assert_eq!(Speaker::of(Some(&owner), &hello, "1.2.3.4", is_test_room("dummy-", true, "dummy-mango", true)).tier(), LOGIN_TIER);
        assert!(!is_test_room("dummy-", false, "billy", true));
        assert!(!is_test_room("", false, "dummy-mango", true));
    }

    #[test]
    fn a_test_owner_has_three_lines_then_one_a_second() {
        let now = Instant::now();
        let mut b = Bucket::new(TEST_OWNER_TIER, now);
        for _ in 0..3 {
            assert!(b.take(TEST_OWNER_TIER, now).is_ok());
        }
        assert!(about(b.take(TEST_OWNER_TIER, now).unwrap_err(), 1.0));
        assert!(b.take(TEST_OWNER_TIER, now + Duration::from_millis(1001)).is_ok());
        assert!(b.take(TEST_OWNER_TIER, now + Duration::from_millis(1001)).is_err());
    }

    #[test]
    fn a_refused_line_says_how_long() {
        assert_eq!(serde_json::to_string(&slow(Duration::from_micros(1_234_500))).unwrap(), r#"{"type":"error","error":"slow down","wait":1235}"#);
        assert_eq!(serde_json::to_string(&slow(Duration::from_secs(30))).unwrap(), r#"{"type":"error","error":"slow down","wait":30000}"#);
    }

    #[test]
    fn server_socket_frames_parse() {
        match serde_json::from_str::<In>(r#"{"type":"say","text":"hi","channel":"clips"}"#).unwrap() {
            In::Say { text, channel, .. } => {
                assert_eq!(text, "hi");
                assert_eq!(channel.as_deref(), Some("clips"));
            }
            _ => panic!("not a say"),
        }
        match serde_json::from_str::<In>(r#"{"type":"say","text":"hi"}"#).unwrap() {
            In::Say { channel, .. } => assert_eq!(channel, None),
            _ => panic!("not a say"),
        }
        assert!(matches!(serde_json::from_str::<In>(r#"{"type":"join","channel":"clips"}"#).unwrap(), In::Join { channel } if channel == "clips"));
        match serde_json::from_str::<In>(r#"{"type":"since","since":{"general":"1729000000000-0"}}"#).unwrap() {
            In::Since { since } => assert_eq!(since.get("general").map(String::as_str), Some("1729000000000-0")),
            _ => panic!("not a since"),
        }
    }

    #[test]
    fn a_lines_mentions_ride_the_frame_and_are_left_out_when_none() {
        let entry = |fields: &[(&str, &str)]| {
            let mut entry = StreamId { id: "5-0".into(), ..StreamId::default() };
            for (k, v) in fields {
                entry.map.insert((*k).into(), redis::Value::BulkString(v.as_bytes().to_vec()));
            }
            entry
        };
        let named = line_from(entry(&[("from", "al"), ("text", "hi @bob @carol"), ("v", "1"), ("m", "bob,carol")])).unwrap();
        assert_eq!(named.mentions, vec!["bob", "carol"]);
        let json = serde_json::to_value(&named).unwrap();
        assert_eq!(json["mentions"], serde_json::json!(["bob", "carol"]));
        assert_eq!(json["text"], "hi @bob @carol", "the text is kept as said");
        let Event::Line(_, legacy, rt) = Event::line(named, "chat:al") else { panic!("not a line") };
        assert!(legacy.as_str().contains(r#""mentions":["bob","carol"]"#), "{}", legacy.as_str());
        assert!(rt.as_str().contains(r#""mentions":["bob","carol"]"#), "{}", rt.as_str());
        let plain = line_from(entry(&[("from", "al"), ("text", "hi"), ("v", "1")])).unwrap();
        assert!(plain.mentions.is_empty());
        assert!(!serde_json::to_string(&plain).unwrap().contains("mentions"));
        let pinned: Line = serde_json::from_value(serde_json::json!({
            "id": "5-0", "from": "al", "text": "hi", "streamer": false, "verified": true, "groups": [],
            "avatar": null, "oauth_verified": false, "at": 0
        }))
        .unwrap();
        assert!(pinned.mentions.is_empty(), "a line kept before mentions still reads");
    }

    #[test]
    fn a_delete_frame_names_the_line() {
        assert_eq!(serde_json::to_string(&Out::Delete { id: "1-0" }).unwrap(), r#"{"type":"delete","id":"1-0"}"#);
        assert_eq!(
            serde_json::to_string(&Out::ChannelDelete { channel: "general", id: "1-0" }).unwrap(),
            r#"{"type":"delete","channel":"general","id":"1-0"}"#
        );
        assert!(!BANNED.contains("nick") && !BANNED.contains("account"));
    }

    #[test]
    fn reaction_frames() {
        match serde_json::from_str::<In>(r#"{"type":"react","id":"1729000000000-0","emoji":"👍","on":true,"channel":"clips"}"#).unwrap() {
            In::React { id, emoji, on, channel } => {
                assert_eq!((id.as_str(), emoji.as_str(), on, channel.as_deref()), ("1729000000000-0", "👍", true, Some("clips")));
            }
            _ => panic!("not a react"),
        }
        assert!(matches!(serde_json::from_str::<In>(r#"{"type":"react","id":"1-0","emoji":"👍","on":false}"#).unwrap(), In::React { on: false, channel: None, .. }));
        let react = React { id: "1-0".into(), emoji: "🔥".into(), who: "bob".into(), on: true };
        assert_eq!(serde_json::to_string(&Out::React(&react)).unwrap(), r#"{"type":"react","id":"1-0","emoji":"🔥","who":"bob","on":true}"#);
        assert_eq!(
            serde_json::to_string(&Out::ChannelReact { channel: "general", react: &react }).unwrap(),
            r#"{"type":"react","channel":"general","id":"1-0","emoji":"🔥","who":"bob","on":true}"#
        );
        assert_eq!(
            serde_json::to_string(&Out::ReactRefused { error: SLOW_DOWN, react: "1-0", wait: Some(900) }).unwrap(),
            r#"{"type":"error","error":"slow down","react":"1-0","wait":900}"#
        );
        let mut entry = StreamId { id: "5-0".into(), ..StreamId::default() };
        for (k, v) in [("l", "1-0"), ("e", "🔥"), ("w", "bob"), ("on", "0")] {
            entry.map.insert(k.into(), redis::Value::BulkString(v.as_bytes().to_vec()));
        }
        assert_eq!(react_from(&entry), Some(React { on: false, ..react.clone() }));
        assert_ne!(react_key("bob"), room_key("bob"));
        assert!(!react_key("bob").starts_with("chat:"));
    }

    #[test]
    fn a_reaction_has_its_own_bucket() {
        let limiter = Limiter::for_reactions();
        let me = Speaker::Account(Uuid::nil());
        let now = Instant::now();
        for _ in 0..10 {
            assert!(limiter.take_at(&me, "room", now).is_ok());
        }
        let wait = limiter.take_at(&me, "room", now).unwrap_err();
        assert!(about(wait, 1.0), "{wait:?}");
    }

    #[test]
    fn text_is_trimmed_and_control_free() {
        assert_eq!(clean_text("  hi  "), "hi");
        assert_eq!(clean_lines("  hi  "), "hi");
        assert_eq!(clean_lines("\n \n  a\n    b \n\n"), "  a\n    b");
        assert_eq!(clean_lines("a\n\n\n\n\nb"), "a\n\n\nb");
        assert_eq!(clean_lines("a\tb\u{7}c"), "a\tbc");
        assert_eq!(clean_lines(" \n\t\n "), "");
        assert_eq!(clean_text("a\tb\u{7}c"), "abc");
        assert_eq!(clean_text("a\r\nb"), "a\nb");
        assert_eq!(clean_text("\n\n\nhi\n\n\n"), "hi");
        assert_eq!(clean_text("\u{1F600} ok"), "\u{1F600} ok");
    }

    #[test]
    fn text_newlines_are_capped_at_two() {
        assert_eq!(clean_text("a\n\n\n\n\nb"), "a\n\nb");
        assert_eq!(clean_text("a\n \n \n \nb").matches('\n').count(), 2);
        let tall = format!("a{}b", "\n".repeat(498));
        assert_eq!(clean_text(&tall), "a\n\nb");
    }

    #[test]
    fn text_invisible_format_characters_go() {
        assert_eq!(clean_text("\u{202E}abc\u{200B}\u{FEFF}"), "abc");
        assert_eq!(clean_text("\u{200F}\u{2066}x\u{2069}\u{00AD}"), "x");
        let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
        assert_eq!(clean_text(family), family);
    }

    #[test]
    fn text_combining_marks_are_capped() {
        let zalgo = format!("e{}x", "\u{0301}".repeat(40));
        assert_eq!(clean_text(&zalgo), format!("e{}x", "\u{0301}".repeat(MAX_COMBINING)));
        assert_eq!(clean_text("e\u{0301}\u{0308}a\u{0300}\u{0302}"), "e\u{0301}\u{0308}a\u{0300}\u{0302}");
    }

    #[test]
    fn nicks() {
        assert!(valid_nick("bob"));
        assert!(valid_nick("Bob_1-x"));
        assert!(!valid_nick(""));
        assert!(!valid_nick("bob smith"));
        assert!(!valid_nick("b\u{f6}b"));
        assert!(!valid_nick("bob!"));
        assert_eq!(clean_nick("  bob  "), "bob");
        assert_eq!(clean_nick(&"x".repeat(40)).chars().count(), MAX_NICK_CHARS);
    }

    #[test]
    fn stream_ids_order_like_redis() {
        assert_eq!(id_parts("1729000000000-3"), (1729000000000, 3));
        assert_eq!(id_parts("0-0"), (0, 0));
        assert_eq!(id_parts("garbage"), (0, 0));
        assert_eq!(id_parts(""), (0, 0));
        assert!(id_parts("1729000000000-10") > id_parts("1729000000000-9"));
        assert!(id_parts("1729000000001-0") > id_parts("1729000000000-99"));
    }

    fn pool_that_never_answers() -> PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_secs(5))
            .connect_lazy("postgres://u:p@127.0.0.1:1/x")
            .expect("a pool that is never connected")
    }

    #[tokio::test]
    async fn a_face_at_the_say_waits_two_seconds_at_most() {
        let pool = pool_that_never_answers();
        let who = Who { from: "bob".to_owned(), streamer: false, verified: true, groups: Vec::new(), user_id: Some(Uuid::nil()), guest: None };
        let started = Instant::now();
        let face = face_now(&pool, "room", &who).await;
        let took = started.elapsed();
        assert_eq!(face, Face::default());
        assert!(took < Duration::from_secs(3), "face_now held the socket for {took:?}");
    }

    #[tokio::test]
    async fn faces_on_the_way_out_wait_two_seconds_at_most() {
        let pool = pool_that_never_answers();
        let mut lines = vec![Line {
            id: "1729000000000-0".into(),
            from: "bob".into(),
            text: "hi".into(),
            streamer: false,
            verified: true,
            groups: Vec::new(),
            avatar: Some(7),
            oauth_verified: true,
            user_id: Some(Uuid::nil()),
            at: 1729000000000,
            image: None,
            images: Vec::new(),
            video: None,
            audio: None,
            reply: None,
            mentions: Vec::new(),
            reactions: Vec::new(),
            embed: None,
            source: None,
            guest: None,
        }];
        let started = Instant::now();
        with_faces(&pool, &mut lines).await;
        let took = started.elapsed();
        assert_eq!(lines[0].avatar, Some(7), "a line the database did not answer for is left as written");
        assert!(lines[0].oauth_verified, "and so is its mark");
        assert!(took < Duration::from_secs(3), "with_faces held the socket for {took:?}");
    }

    #[tokio::test]
    #[ignore]
    async fn a_face_follows_a_rename_for_the_hold_and_then_is_the_letter() {
        use crate::auth::tests::{row, test_db};

        let pool = test_db().await;
        let run = std::process::id();
        let alice_name = format!("alice5-{run}");
        let alice = row(&pool, &alice_name, Some("alice-hash")).await;
        sqlx::query("UPDATE streamers SET avatar_at = to_timestamp(1690000000) WHERE id = $1").bind(alice).execute(&pool).await.unwrap();
        let mut lines = vec![Line {
            id: "1729000000000-0".into(),
            from: alice_name.clone(),
            text: "hi".into(),
            streamer: false,
            verified: true,
            groups: Vec::new(),
            avatar: None,
            oauth_verified: false,
            user_id: Some(alice),
            at: 1729000000000,
            image: None,
            images: Vec::new(),
            video: None,
            audio: None,
            reply: None,
            mentions: Vec::new(),
            reactions: Vec::new(),
            embed: None,
            source: None,
            guest: None,
        }];
        with_faces(&pool, &mut lines).await;
        assert_eq!(lines[0].avatar, Some(1690000000));
        assert!(!lines[0].oauth_verified, "nothing linked: no oauth mark");
        sqlx::query("INSERT INTO oauth_identities (user_id, provider, provider_user_id) VALUES ($1, 'google', $2)")
            .bind(alice)
            .bind(format!("face-{run}"))
            .execute(&pool)
            .await
            .unwrap();
        with_faces(&pool, &mut lines).await;
        assert!(lines[0].oauth_verified, "linked: the mark, on her old lines too");

        let bob_name = format!("bob5-{run}");
        sqlx::query("UPDATE streamers SET name = $2, renamed_at = now() WHERE id = $1").bind(alice).bind(&bob_name).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO held_names (name, user_id, until) VALUES ($1, $2, now() + interval '30 days')")
            .bind(&alice_name)
            .bind(alice)
            .execute(&pool)
            .await
            .unwrap();
        lines[0].avatar = None;
        with_faces(&pool, &mut lines).await;
        assert_eq!(lines[0].avatar, Some(1690000000), "the face follows a rename for the hold's length");
        assert!(lines[0].oauth_verified, "and the mark with it");

        sqlx::query("UPDATE held_names SET until = now() - interval '1 second' WHERE name = $1").bind(&alice_name).execute(&pool).await.unwrap();
        with_faces(&pool, &mut lines).await;
        assert_eq!(lines[0].avatar, None, "after the hold the old name is not the account's: the letter");
        assert!(!lines[0].oauth_verified, "nor the mark");

        let stranger = row(&pool, &alice_name, Some("stranger-hash")).await;
        sqlx::query("UPDATE streamers SET avatar_at = to_timestamp(1700000000) WHERE id = $1").bind(stranger).execute(&pool).await.unwrap();
        lines[0].avatar = Some(1690000000);
        with_faces(&pool, &mut lines).await;
        assert_eq!(lines[0].avatar, None, "a stranger on the freed name is nobody's picture on the account's words");
    }

    #[test]
    fn a_socket_opens_with_ready_and_a_hello_can_name_its_last_line() {
        assert_eq!(serde_json::to_string(&Out::Ready { reader: false, guest: None, mode: None, standing: None }).unwrap(), r#"{"type":"ready"}"#);
        assert_eq!(serde_json::to_string(&Out::Ready { reader: true, guest: None, mode: None, standing: None }).unwrap(), r#"{"type":"ready","reader":true}"#);
        assert_eq!(serde_json::to_string(&Out::Ready { reader: false, guest: Some("g.s"), mode: None, standing: None }).unwrap(), r#"{"type":"ready","guest":"g.s"}"#);
        assert_eq!(serde_json::to_string(&Out::Ready { reader: false, guest: None, mode: Some(ChatMode::Followers), standing: None }).unwrap(), r#"{"type":"ready","mode":"followers"}"#);
        let timed = Standing { banned: false, timeout_ms: Some(9000), reason: "calm down".into() };
        assert_eq!(serde_json::to_string(&Out::Ready { reader: false, guest: None, mode: None, standing: Some(&timed) }).unwrap(), r#"{"type":"ready","standing":{"timeout_ms":9000,"reason":"calm down"}}"#);
        assert_eq!(serde_json::to_string(&Out::Mode { mode: ChatMode::Accounts }).unwrap(), r#"{"type":"mode","mode":"accounts"}"#);
        let Event::Mode(_, rt) = Event::mode(ChatMode::Everyone, "chat:bob") else { panic!("not a mode") };
        assert_eq!(rt.as_str(), r#"{"type":"mode","topic":"chat:bob","mode":"everyone"}"#);
    }

    #[test]
    fn a_standing_push_reaches_only_its_target() {
        let ann = Uuid::from_u128(1);
        let bob = Uuid::from_u128(2);
        let account = |id| Chatter { user: Some(id), ..Chatter::default() };
        let guest = |id: &str, hash: Option<&str>| Chatter { user: None, guest: Some(id.into()), ip_hash: hash.map(str::to_owned) };
        assert!(account(ann).hears(&account(ann)));
        assert!(!account(bob).hears(&account(ann)), "another account");
        assert!(!guest("g1", Some("h1")).hears(&account(ann)), "a guest never hears an account's push");
        assert!(guest("g1", Some("h1")).hears(&guest("g1", Some("h1"))));
        assert!(guest("g2", Some("h1")).hears(&guest("g1", Some("h1"))), "the same ip hash, another id");
        assert!(guest("g1", None).hears(&guest("g1", Some("h1"))), "the same id, no ip");
        assert!(!guest("g2", Some("h2")).hears(&guest("g1", Some("h1"))));
        assert!(!guest("g2", None).hears(&guest("g1", None)), "no ip on either side matches nothing by ip");
        assert!(!account(ann).hears(&guest("g1", Some("h1"))), "an account never hears a guest's push");
        assert!(!Chatter::default().hears(&guest("g1", Some("h1"))), "a reader hears nothing");

        let push = StandingPush { to: guest("g1", Some("h1")), is: Standing { banned: false, timeout_ms: Some(60_000), reason: "spam".into() } };
        let stored = serde_json::to_string(&push).unwrap();
        assert_eq!(serde_json::from_str::<StandingPush>(&stored).unwrap(), push, "the push survives redis");
        let Event::Standing(to, legacy, rt) = Event::standing(push.clone(), "chat:bob") else { panic!("not a standing") };
        assert_eq!(*to, push.to);
        assert_eq!(legacy.as_str(), r#"{"type":"standing","timeout_ms":60000,"reason":"spam"}"#);
        assert_eq!(rt.as_str(), r#"{"type":"standing","topic":"chat:bob","timeout_ms":60000,"reason":"spam"}"#);
        assert!(!legacy.as_str().contains("h1") && !legacy.as_str().contains("g1"), "the target is never on the wire");
        let Event::Standing(_, cleared, _) = Event::standing(StandingPush { to: account(ann), is: Standing::default() }, "chat:bob") else { panic!() };
        assert_eq!(cleared.as_str(), r#"{"type":"standing"}"#, "an empty standing lifts it");
        let banned = Standing::of_row(&(true, Some(5), Some("x".into()), None, false, None));
        assert_eq!(banned, Standing { banned: true, ..Standing::default() }, "a ban outranks a timeout");
        assert_eq!(Standing::of_row(&(false, Some(0), None, None, false, None)).timeout_ms, Some(1));
        assert!(Standing::of_row(&(false, None, None, None, false, None)).is_clear());

        let streamer = Who { from: "room".into(), streamer: true, verified: true, groups: Vec::new(), user_id: Some(ann), guest: None };
        assert_eq!(Chatter::of(&streamer), Chatter::default(), "the streamer is never banned");
        let login = Who { from: "bob".into(), streamer: false, verified: true, groups: Vec::new(), user_id: Some(bob), guest: None };
        assert_eq!(Chatter::of(&login), account(bob));
    }

    #[test]
    fn a_chat_mode_is_one_of_four_words() {
        for mode in [ChatMode::Everyone, ChatMode::Accounts, ChatMode::Followers, ChatMode::FollowersHour] {
            assert_eq!(ChatMode::parse(mode.word()), Some(mode));
            assert_eq!(serde_json::to_value(mode).unwrap(), mode.word());
        }
        assert_eq!(ChatMode::FollowersHour.word(), "followers_1h");
        for bad in ["", "Everyone", "account", "follower", " accounts", "off", "followershour", "followers_1"] {
            assert_eq!(ChatMode::parse(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn who_may_talk_in_each_chat_mode() {
        assert_eq!(mode_refusal(ChatMode::Everyone, false, false, None), None);
        assert_eq!(mode_refusal(ChatMode::Accounts, false, false, None), Some(ACCOUNTS_ONLY));
        assert_eq!(mode_refusal(ChatMode::Accounts, true, false, None), None);
        assert_eq!(mode_refusal(ChatMode::Followers, false, false, Some(0)), Some(ACCOUNTS_ONLY), "a guest is told to log in first");
        assert_eq!(mode_refusal(ChatMode::Followers, true, false, None), Some(FOLLOWERS_ONLY));
        assert_eq!(mode_refusal(ChatMode::Followers, true, false, Some(0)), None);
        assert_eq!(mode_refusal(ChatMode::FollowersHour, false, false, Some(7200)), Some(ACCOUNTS_ONLY), "a guest is told to log in first");
        assert_eq!(mode_refusal(ChatMode::FollowersHour, true, false, None), Some(FOLLOW_AGE));
        assert_eq!(mode_refusal(ChatMode::FollowersHour, true, false, Some(59 * 60)), Some(FOLLOW_AGE));
        assert_eq!(mode_refusal(ChatMode::FollowersHour, true, false, Some(FOLLOW_AGE_SECS - 1)), Some(FOLLOW_AGE));
        assert_eq!(mode_refusal(ChatMode::FollowersHour, true, false, Some(FOLLOW_AGE_SECS)), None);
        assert_eq!(mode_refusal(ChatMode::FollowersHour, true, false, Some(61 * 60)), None);
        for mode in [ChatMode::Accounts, ChatMode::Followers, ChatMode::FollowersHour] {
            assert_eq!(mode_refusal(mode, true, true, None), None, "a janny always talks");
            assert_eq!(mode_refusal(mode, true, true, Some(60)), None, "a janny always talks");
        }
        match serde_json::from_str::<In>(r#"{"type":"hello","nick":"bob","since":"1729000000000-3"}"#).unwrap() {
            In::Hello(hello) => assert_eq!(hello.since.as_deref(), Some("1729000000000-3")),
            _ => panic!("not a hello"),
        }
        match serde_json::from_str::<In>(r#"{"type":"hello"}"#).unwrap() {
            In::Hello(hello) => assert!(hello.since.is_none() && hello.nick.is_none()),
            _ => panic!("not a hello"),
        }
    }

    #[test]
    fn a_broadcast_is_written_once_and_every_socket_sends_the_same_bytes() {
        let line = Line {
            id: "1729000000000-0".into(),
            from: "bob".into(),
            text: "hi".into(),
            streamer: false,
            verified: true,
            groups: Vec::new(),
            avatar: Some(7),
            oauth_verified: true,
            user_id: Some(Uuid::nil()),
            at: 1729000000000,
            image: None,
            images: Vec::new(),
            video: None,
            audio: None,
            reply: None,
            mentions: Vec::new(),
            reactions: Vec::new(),
            embed: None,
            source: None,
            guest: None,
        };
        let written = serde_json::to_string(&Out::Message(&line)).unwrap();
        let (tx, mut a) = broadcast::channel(4);
        let mut b = tx.subscribe();
        assert!(tx.send(Event::line(line, "chat:bob")).is_ok());
        let (Ok(Event::Line(_, one, _)), Ok(Event::Line(_, two, _))) = (a.try_recv(), b.try_recv()) else { panic!("no line") };
        assert_eq!(one.as_str(), written);
        assert!(!written.contains("user_id"));
        assert_eq!(one.as_str().as_ptr(), two.as_str().as_ptr(), "the two sockets share one buffer");
        let react = Event::react(React { id: "1729000000000-0".into(), emoji: "🔥".into(), who: "ann".into(), on: true }, "chat:bob");
        let Event::React(r, frame, _) = react else { panic!("not a react") };
        assert_eq!(frame.as_str(), serde_json::to_string(&Out::React(&r)).unwrap());
        let Event::Delete(_, frame, rt) = Event::delete("1729000000000-0", "chat:bob") else { panic!("not a delete") };
        assert_eq!(rt.as_str(), r#"{"type":"delete","topic":"chat:bob","id":"1729000000000-0"}"#);
        assert_eq!(frame.as_str(), r#"{"type":"delete","id":"1729000000000-0"}"#);
        let Event::Count(_, frame) = Event::count(3) else { panic!("not a count") };
        assert_eq!(frame.as_str(), r#"{"type":"count","count":3}"#);
    }

    struct Rig {
        pool: PgPool,
        redis: Redis,
        addr: SocketAddr,
        _stop: watch::Sender<bool>,
    }

    async fn rig() -> Rig {
        let pool = crate::auth::tests::test_db().await;
        let url = std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into());
        let redis = crate::connect_redis(&url).await;
        let (stop, shutdown) = watch::channel(false);
        let client = redis::Client::open(url.as_str()).unwrap();
        let state = ChatState {
            db: pool.clone(),
            redis: redis.clone(),
            client: client.clone(),
            rooms: Rooms::default(),
            sockets: IpSlots::new(MAX_CHAT_SOCKETS_PER_IP),
            rt_sockets: IpSlots::new(crate::rt::MAX_SOCKETS_PER_IP),
            gateway: crate::events::Gateway::new(pool.clone(), redis.clone(), client, shutdown.clone(), "dummy-".into(), Vec::new()),
            limiter: Arc::new(Limiter::new()),
            reacts: Arc::new(Limiter::for_reactions()),
            shutdown,
            dummy_prefix: "dummy-".into(),
            hide_test: false,
            persist: false,
            admins: Vec::new(),
        };
        let limits = crate::ratelimit::ByIp { redis: redis.clone(), rule: crate::ratelimit::chat_rule };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(state, limits);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Rig { pool, redis, addr, _stop: stop }
    }

    async fn say_in(redis: &Redis, room: &str, fields: &[(&str, &str)]) -> String {
        let id: String = redis.clone().xadd(room_key(room), "*", fields).await.unwrap();
        id
    }

    async fn cookie_of(pool: &PgPool, id: Uuid, name: &str) -> String {
        let token = crate::auth::open_login(pool, &crate::auth::Account { id, name: name.to_owned() }).await.unwrap();
        format!("login={token}")
    }

    async fn latest_of(rig: &Rig, path: &str, cookie: Option<&str>) -> (u16, String, serde_json::Value) {
        let mut ask = reqwest::Client::new().get(format!("http://{}{path}", rig.addr));
        if let Some(cookie) = cookie {
            ask = ask.header("cookie", cookie);
        }
        let res = ask.send().await.unwrap();
        let status = res.status().as_u16();
        let cache = res.headers().get("cache-control").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
        (status, cache, res.json().await.unwrap_or(serde_json::Value::Null))
    }

    fn ids_of(answer: &serde_json::Value) -> Vec<String> {
        answer["lines"].as_array().map(|lines| lines.iter().map(|l| l["id"].as_str().unwrap_or("").to_owned()).collect()).unwrap_or_default()
    }

    #[tokio::test]
    #[ignore]
    async fn the_latest_lines_come_over_http_with_the_sockets_rules() {
        use crate::auth::tests::row;

        let rig = rig().await;
        let run = std::process::id();
        let room = format!("hist{run}");
        let ann_name = format!("ann{run}");
        let ann = row(&rig.pool, &ann_name, Some("ann-hash")).await;
        sqlx::query("UPDATE streamers SET avatar_at = to_timestamp(1690000000) WHERE id = $1").bind(ann).execute(&rig.pool).await.unwrap();
        let uid = ann.to_string();
        let one = say_in(&rig.redis, &room, &[("from", ann_name.as_str()), ("text", "one"), ("streamer", "0"), ("v", "1"), ("uid", uid.as_str())]).await;
        let gone = say_in(&rig.redis, &room, &[("from", "bob"), ("text", "deleted"), ("streamer", "0"), ("v", "0")]).await;
        let two = say_in(&rig.redis, &room, &[("from", "bob"), ("text", "two"), ("streamer", "0"), ("v", "0")]).await;
        remove_line(&rig.pool, &mut rig.redis.clone(), &room, &gone).await.unwrap();
        reactions::set_line(&rig.pool, &room, &one, ann, "🔥", true).await.unwrap();

        let (status, cache, answer) = latest_of(&rig, &format!("/chat/{room}/before"), None).await;
        assert_eq!(status, 200, "{answer}");
        assert_eq!(cache, crate::media::PRIVATE_CACHE, "no shared cache may keep a line a moderator then deletes");
        assert_eq!(ids_of(&answer), vec![one.clone(), two.clone()], "oldest first, the deleted line not among them");
        let first = &answer["lines"][0];
        assert_eq!(first["avatar"], 1690000000, "the faces ride along");
        assert_eq!(first["reactions"][0]["emoji"], "🔥");
        assert_eq!(first["reactions"][0]["count"], 1);
        assert!(first["reactions"][0].get("me").is_none(), "nobody asked, so nothing is theirs");
        assert!(first.get("user_id").is_none(), "an account's id never leaves");

        let ann_cookie = cookie_of(&rig.pool, ann, &ann_name).await;
        let (_, _, theirs) = latest_of(&rig, &format!("/chat/{room}/before"), Some(&ann_cookie)).await;
        assert_eq!(theirs["lines"][0]["reactions"][0]["me"], true, "the login's own reaction is marked as the socket marked it");

        let (status, _, older) = latest_of(&rig, &format!("/chat/{room}/before?id={two}"), None).await;
        assert_eq!((status, ids_of(&older)), (200, vec![one.clone()]), "an id still pages back");
        assert_eq!(latest_of(&rig, &format!("/chat/{room}/before?id=garbage"), None).await.0, 400);
        assert_eq!(latest_of(&rig, "/chat/No!Such/before", None).await.0, 400, "the name is checked");
        let (status, _, empty) = latest_of(&rig, &format!("/chat/empty{run}/before"), None).await;
        assert_eq!((status, ids_of(&empty).len()), (200, 0), "a room with nothing said is empty, not missing");

        let server = format!("srv{run}");
        sqlx::query("INSERT INTO groups (name, badge, color, created_by_id) VALUES ($1, 'S', '#ffffff', $2)").bind(&server).bind(ann).execute(&rig.pool).await.unwrap();
        for (i, channel) in ["general", "staff"].iter().enumerate() {
            sqlx::query("INSERT INTO channels (server, name, created_by_id, position, kind, home) VALUES ($1, $2, $3, $4, 'text', $5)")
                .bind(&server)
                .bind(channel)
                .bind(ann)
                .bind(i as i32)
                .bind(i == 0)
                .execute(&rig.pool)
                .await
                .unwrap();
        }
        let staffers: Uuid = sqlx::query_scalar("INSERT INTO roles (group_name, name, color) VALUES ($1, 'staffers', '#ffffff') RETURNING id")
            .bind(&server)
            .fetch_one(&rig.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO channel_roles (server, channel, role_id) VALUES ($1, 'staff', $2)").bind(&server).bind(staffers).execute(&rig.pool).await.unwrap();
        let cy_name = format!("cy{run}");
        let cy = row(&rig.pool, &cy_name, Some("cy-hash")).await;
        sqlx::query("INSERT INTO memberships (name, group_name, user_id) VALUES ($1, $2, $3)").bind(&cy_name).bind(&server).bind(cy).execute(&rig.pool).await.unwrap();
        let cy_cookie = cookie_of(&rig.pool, cy, &cy_name).await;
        let secret = say_in(&rig.redis, &format!("{server}/staff"), &[("from", ann_name.as_str()), ("text", "staff only"), ("streamer", "0"), ("v", "1"), ("uid", uid.as_str())]).await;
        let open = say_in(&rig.redis, &format!("{server}/general"), &[("from", "bob"), ("text", "hi all"), ("streamer", "0"), ("v", "0")]).await;

        let (status, _, answer) = latest_of(&rig, &format!("/chat/{server}/general/before"), None).await;
        assert_eq!((status, ids_of(&answer)), (200, vec![open]), "an open channel is anyone's to read, logged in or not");
        let (status, _, answer) = latest_of(&rig, &format!("/chat/{server}/staff/before"), None).await;
        assert_eq!((status, answer["error"].as_str()), (404, Some("no such channel")), "a kept channel is not there for a stranger");
        assert!(ids_of(&answer).is_empty());
        let (status, _, answer) = latest_of(&rig, &format!("/chat/{server}/staff/before"), Some(&cy_cookie)).await;
        assert_eq!((status, answer["error"].as_str()), (404, Some("no such channel")), "nor for a member without the role");
        sqlx::query("INSERT INTO role_members (user_id, role_id) VALUES ($1, $2)").bind(cy).bind(staffers).execute(&rig.pool).await.unwrap();
        let (status, _, answer) = latest_of(&rig, &format!("/chat/{server}/staff/before"), Some(&cy_cookie)).await;
        assert_eq!((status, ids_of(&answer)), (200, vec![secret]), "with the role it reads as the socket would");
        assert_eq!(latest_of(&rig, &format!("/chat/{server}/nope/before"), None).await.0, 404);
    }

    type Client = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

    async fn socket(rig: &Rig, room: &str, hello: serde_json::Value) -> Client {
        use futures_util::SinkExt;
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/chat/{room}", rig.addr)).await.unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::text(hello.to_string())).await.unwrap();
        ws
    }

    async fn heard(ws: &mut Client, within: Duration) -> Vec<serde_json::Value> {
        use futures_util::StreamExt;
        let mut frames = Vec::new();
        let until = tokio::time::Instant::now() + within;
        while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(until, ws.next()).await {
            if let tokio_tungstenite::tungstenite::Message::Text(text) = frame {
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                if frame["type"] != "count" {
                    frames.push(frame);
                }
            }
        }
        frames
    }

    async fn rt_socket(rig: &Rig, ip: &str, hello: serde_json::Value) -> Client {
        use futures_util::SinkExt;
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut ask = format!("ws://{}/rt", rig.addr).into_client_request().unwrap();
        ask.headers_mut().insert("x-forwarded-for", ip.parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(ask).await.unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::text(hello.to_string())).await.unwrap();
        ws
    }

    async fn rt_say(ws: &mut Client, frame: serde_json::Value) {
        use futures_util::SinkExt;
        ws.send(tokio_tungstenite::tungstenite::Message::text(frame.to_string())).await.unwrap();
    }

    fn standing_frame<'a>(frames: &'a [serde_json::Value], topic: &str) -> Option<&'a serde_json::Value> {
        frames.iter().rev().find(|f| f["type"] == "standing" && f["topic"] == topic)
    }

    #[tokio::test]
    #[ignore]
    async fn a_fresh_guest_on_the_rt_socket_from_a_banned_ip_is_banned_on_join_and_refused() {
        use crate::auth::tests::row;
        use crate::janny::{ban_guest, stream, Rank};

        let rig = rig().await;
        let run = std::process::id();
        let room = format!("rtban{run}");
        let topic = format!("chat:{room}");
        let owner = row(&rig.pool, &room, Some("h")).await;
        let me = crate::auth::Account { id: owner, name: room.clone() };
        let stream = stream(&rig.pool, &room).await.unwrap().unwrap();
        let ip = format!("198.51.100.{}", 1 + run % 200);
        let banned = crate::guests::identify(&rig.pool, None, "first", &ip).await.unwrap();
        ban_guest(&rig.pool, &stream, &me, Rank::Owner, &banned.id, "").await.unwrap();
        let wait = Duration::from_millis(700);

        let mut ws = rt_socket(&rig, &ip, serde_json::json!({ "type": "hello", "v": 1 })).await;
        let frames = heard(&mut ws, wait).await;
        assert_eq!(frames[0]["type"], "ready");
        assert!(frames[0].get("guest").is_none(), "no nick yet, so no guest yet");
        rt_say(&mut ws, serde_json::json!({ "type": "sub", "rev": 1, "topics": [topic] })).await;
        let frames = heard(&mut ws, wait).await;
        let first = standing_frame(&frames, &topic).expect("a standing on joining a stream's room");
        assert!(first.get("banned").is_none(), "a reader with no identity is not banned yet: {first}");

        let ticket: serde_json::Value = reqwest::Client::new()
            .post(format!("http://{}/rt/ticket", rig.addr))
            .header("x-forwarded-for", &ip)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        rt_say(&mut ws, serde_json::json!({ "type": "auth", "ticket": ticket["ticket"], "nick": "freshrt" })).await;
        let frames = heard(&mut ws, wait).await;
        let authed = frames.iter().find(|f| f["type"] == "authed").expect("authed");
        let token = authed["guest"].as_str().expect("the new guest is handed a token").to_owned();
        let fresh = token.split_once('.').unwrap().0.to_owned();
        assert_ne!(fresh, banned.id, "a fresh guest id");
        assert_eq!(standing_frame(&frames, &topic).map(|f| f["banned"].clone()), Some(serde_json::json!(true)), "picking a nick tells the held room its standing: {frames:?}");
        let kept: Option<String> = sqlx::query_scalar("SELECT ip_hash FROM chat_guests WHERE id = $1").bind(&fresh).fetch_one(&rig.pool).await.unwrap();
        assert_eq!(kept, banned.ip_hash, "the fresh guest is kept with its ip hash");

        rt_say(&mut ws, serde_json::json!({ "type": "say", "rid": "r1", "topic": topic, "text": "let me in" })).await;
        let frames = heard(&mut ws, wait).await;
        let answer = frames.iter().find(|f| f["rid"] == "r1").expect("an answer to the say");
        assert_eq!((answer["type"].as_str(), answer["error"].as_str()), (Some("nack"), Some(BANNED)), "the say is refused");

        let mut named = rt_socket(&rig, &ip, serde_json::json!({ "type": "hello", "v": 1, "nick": "freshrt2" })).await;
        let frames = heard(&mut named, wait).await;
        assert!(frames[0]["guest"].as_str().is_some(), "a nick on hello mints at once");
        rt_say(&mut named, serde_json::json!({ "type": "sub", "rev": 1, "topics": [topic] })).await;
        let frames = heard(&mut named, wait).await;
        assert_eq!(standing_frame(&frames, &topic).map(|f| f["banned"].clone()), Some(serde_json::json!(true)), "banned on join by the ip hash");

        let mut elsewhere = rt_socket(&rig, "203.0.113.9", serde_json::json!({ "type": "hello", "v": 1, "nick": "freshrt3" })).await;
        heard(&mut elsewhere, wait).await;
        rt_say(&mut elsewhere, serde_json::json!({ "type": "sub", "rev": 1, "topics": [topic] })).await;
        let frames = heard(&mut elsewhere, wait).await;
        assert!(standing_frame(&frames, &topic).is_some_and(|f| f.get("banned").is_none()), "another ip talks");
        sqlx::query("DELETE FROM streamers WHERE id = $1").bind(owner).execute(&rig.pool).await.unwrap();
    }

    fn texts(frames: &[serde_json::Value]) -> Vec<&str> {
        frames.iter().filter(|f| f["type"] == "message").map(|f| f["text"].as_str().unwrap_or("")).collect()
    }

    #[tokio::test]
    #[ignore]
    async fn a_socket_sends_no_history_and_fills_the_gap_after_its_since() {
        use futures_util::SinkExt;

        let rig = rig().await;
        let run = std::process::id();
        let room = format!("gap{run}");
        let line = |text: &'static str| [("from", "bob"), ("text", text), ("streamer", "0"), ("v", "0")];
        let a = say_in(&rig.redis, &room, &line("a")).await;
        say_in(&rig.redis, &room, &line("b")).await;
        say_in(&rig.redis, &room, &line("c")).await;

        let mut plain = socket(&rig, &room, serde_json::json!({ "type": "hello", "nick": "plain" })).await;
        let first = heard(&mut plain, Duration::from_millis(500)).await;
        assert_eq!(first.len(), 1, "no history on the socket: the lines are the http answer's");
        assert_eq!(first[0]["type"], "ready");
        assert!(first[0]["guest"].as_str().is_some_and(|t| t.contains('.')), "a guest gets its token on ready");

        let mut caught = socket(&rig, &room, serde_json::json!({ "type": "hello", "nick": "late", "since": a })).await;
        let frames = heard(&mut caught, Duration::from_millis(500)).await;
        assert_eq!(frames[0]["type"], "ready");
        assert!(frames.iter().all(|f| f["type"] != "history"));
        assert_eq!(texts(&frames), vec!["b", "c"], "what came after the snapshot's last line, once each and in order");

        let mut reader = socket(&rig, &room, serde_json::json!({ "type": "hello" })).await;
        assert_eq!(heard(&mut reader, Duration::from_millis(500)).await, vec![serde_json::json!({ "type": "ready", "reader": true })], "no nick and no login reads");

        say_in(&rig.redis, &room, &line("d")).await;
        assert_eq!(texts(&heard(&mut caught, Duration::from_millis(1500)).await), vec!["d"], "a live line after the fill comes once");
        assert_eq!(texts(&heard(&mut plain, Duration::from_millis(500)).await), vec!["d"]);
        assert_eq!(texts(&heard(&mut reader, Duration::from_millis(500)).await), vec!["d"], "a reader hears the room live");

        reader.send(tokio_tungstenite::tungstenite::Message::text(r#"{"type":"say","text":"hi"}"#)).await.unwrap();
        let refused = heard(&mut reader, Duration::from_millis(500)).await;
        assert_eq!(refused, vec![serde_json::json!({ "type": "error", "error": READING_ONLY })], "a reader cannot talk");
        reader.send(tokio_tungstenite::tungstenite::Message::text(format!(r#"{{"type":"react","id":"{a}","emoji":"🔥","on":true}}"#))).await.unwrap();
        let refused = heard(&mut reader, Duration::from_millis(500)).await;
        assert_eq!(refused[0]["error"], reactions::LOG_IN, "nor react");
        let kept: Vec<StreamId> = rig.redis.clone().xrange_all::<_, StreamRangeReply>(room_key(&room)).await.unwrap().ids;
        assert_eq!(kept.len(), 4, "the reader's say was never kept");

        let mut bad = socket(&rig, &room, serde_json::json!({ "type": "hello", "nick": "b b" })).await;
        assert_eq!(heard(&mut bad, Duration::from_millis(500)).await[0]["error"], BAD_NICK, "a nick that is there but bad is still refused");

        let mut odd = socket(&rig, &room, serde_json::json!({ "type": "hello", "nick": "odd", "since": "garbage" })).await;
        let frames = heard(&mut odd, Duration::from_millis(500)).await;
        assert_eq!(frames.len(), 1, "a since that is no id fills nothing");
        assert_eq!(frames[0]["type"], "ready");
        let token = frames[0]["guest"].as_str().expect("a guest is handed its token");
        let mut again = socket(&rig, &room, serde_json::json!({ "type": "hello", "nick": "odd", "guest": token })).await;
        assert_eq!(heard(&mut again, Duration::from_millis(500)).await[0]["guest"], token, "a good token is kept");
    }

    fn guest_who(nick: &str, guest: &crate::guests::Guest) -> Who {
        Who { from: nick.to_owned(), streamer: false, verified: false, groups: Vec::new(), user_id: None, guest: Some(guest.clone()) }
    }

    async fn standing(pool: &PgPool, room: &str, who: &Who) -> Option<(&'static str, bool)> {
        standing_in(pool, room, who, false).await.unwrap().map(|r| match r {
            Refused::Words(words) => (words, false),
            Refused::Wait(words, ms) => (words, ms > 0),
        })
    }

    #[tokio::test]
    #[ignore]
    async fn a_guest_is_banned_and_timed_out_by_id_and_by_ip_hash() {
        use crate::auth::tests::{row, test_db};
        use crate::guests::identify;
        use crate::janny::{ban_guest, bans_of, lift_guest_timeout, log_of, stream, timeout_guest, unban_guest, Rank};

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("gban{run}");
        let owner = row(&pool, &room, Some("h")).await;
        let me = crate::auth::Account { id: owner, name: room.clone() };
        let stream = stream(&pool, &room).await.unwrap().unwrap();
        let (home, away) = (format!("198.51.100.{}", run % 200), format!("203.0.113.{}", run % 200));

        let pix = identify(&pool, None, "pix", &home).await.unwrap();
        assert!(pix.ip_hash.is_some() && pix.ip_hash.as_deref() != Some(home.as_str()), "the ip is kept only as its hash");
        assert_eq!(identify(&pool, Some(&pix.token), "pix", &home).await.unwrap().id, pix.id, "a good token is the same guest");
        assert_ne!(identify(&pool, Some(&format!("{}x", pix.token)), "pix", &home).await.unwrap().id, pix.id, "a bad token is a new guest");
        let (seen_nick, seen_hash): (String, Option<String>) = sqlx::query_as("SELECT nick, ip_hash FROM chat_guests WHERE id = $1").bind(&pix.id).fetch_one(&pool).await.unwrap();
        assert_eq!((seen_nick.as_str(), seen_hash.as_deref()), ("pix", pix.ip_hash.as_deref()));
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, None);

        assert_eq!(ban_guest(&pool, &stream, &me, Rank::Owner, "nobodyAtAllxxxxxxxxxxx", "").await.unwrap_err().status(), axum::http::StatusCode::NOT_FOUND);
        assert_eq!(ban_guest(&pool, &stream, &me, Rank::StreamJanny, &pix.id, "spam").await.unwrap(), "pix", "any moderator may ban a guest");
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, Some((BANNED, false)));
        let fresh = identify(&pool, None, "pix2", &home).await.unwrap();
        assert_ne!(fresh.id, pix.id);
        assert_eq!(standing(&pool, &room, &guest_who("pix2", &fresh)).await, Some((BANNED, false)), "cleared storage, same ip hash: still banned");
        let elsewhere = identify(&pool, None, "pix3", &away).await.unwrap();
        assert_eq!(standing(&pool, &room, &guest_who("pix3", &elsewhere)).await, None, "another ip hash and another id is let in");
        let unknown = identify(&pool, None, "pix4", "?").await.unwrap();
        assert_eq!(unknown.ip_hash, None, "no ip, no hash");
        assert_eq!(standing(&pool, &room, &guest_who("pix4", &unknown)).await, None);
        assert_eq!(standing(&pool, &format!("other{run}"), &guest_who("pix", &pix)).await, None, "a ban is one stream's");

        let bans = bans_of(&pool, &stream).await.unwrap();
        let ban = bans["bans"].as_array().unwrap().iter().find(|b| b["guest"] == pix.id.as_str()).expect("the guest is on the list");
        assert_eq!((ban["name"].as_str(), ban["reason"].as_str(), ban["by"].as_str()), (Some("pix"), Some("spam"), Some(room.as_str())));

        assert_eq!(unban_guest(&pool, &stream, &me, &pix.id).await.unwrap().as_deref(), Some("pix"));
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, None, "unbanned");
        assert_eq!(standing(&pool, &room, &guest_who("pix2", &fresh)).await, None);
        assert_eq!(unban_guest(&pool, &stream, &me, &pix.id).await.unwrap(), None, "nothing left to lift");

        assert_eq!(timeout_guest(&pool, &stream, &me, Rank::Owner, &pix.id, 600, "").await.unwrap(), "pix");
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, Some((TIMED_OUT, true)), "timed out, with the time left");
        assert_eq!(standing(&pool, &room, &guest_who("pix2", &fresh)).await, Some((TIMED_OUT, true)), "the same ip hash waits too");
        let listed = bans_of(&pool, &stream).await.unwrap();
        assert!(listed["timeouts"].as_array().unwrap().iter().any(|t| t["guest"] == pix.id.as_str() && t["name"] == "pix"));
        sqlx::query("UPDATE stream_guest_timeouts SET until = now() - interval '1 second' WHERE stream_id = $1").bind(stream.id).execute(&pool).await.unwrap();
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, None, "an expired timeout is none");
        assert_eq!(lift_guest_timeout(&pool, &stream, &me, &pix.id).await.unwrap(), None, "an expired timeout is not lifted twice");

        timeout_guest(&pool, &stream, &me, Rank::Owner, &pix.id, 600, "").await.unwrap();
        assert_eq!(lift_guest_timeout(&pool, &stream, &me, &pix.id).await.unwrap().as_deref(), Some("pix"));
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, None, "lifted");

        let log = log_of(&pool, &stream).await.unwrap();
        let mine: Vec<&str> = log.as_array().unwrap().iter().filter(|e| e["guest"] == pix.id.as_str()).map(|e| e["action"].as_str().unwrap()).collect();
        assert_eq!(mine, vec!["untimeout", "timeout", "timeout", "unban", "ban"]);
        assert!(log.as_array().unwrap().iter().all(|e| e["target"] == "pix"));
        let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM mod_log WHERE stream_id = $1 AND target_guest = $2 AND target_id IS NULL").bind(stream.id).bind(&pix.id).fetch_one(&pool).await.unwrap();
        assert_eq!(kept, 5);

        ban_guest(&pool, &stream, &me, Rank::Owner, &pix.id, "").await.unwrap();
        sqlx::query("UPDATE stream_guest_bans SET banned_at = now() - interval '23 hours' WHERE stream_id = $1").bind(stream.id).execute(&pool).await.unwrap();
        let later = identify(&pool, None, "pix5", &home).await.unwrap();
        assert_eq!(standing(&pool, &room, &guest_who("pix5", &later)).await, Some((BANNED, false)), "inside a day the ip hash is still banned");
        sqlx::query("UPDATE stream_guest_bans SET banned_at = now() - interval '25 hours' WHERE stream_id = $1").bind(stream.id).execute(&pool).await.unwrap();
        let next_day = identify(&pool, None, "pix6", &home).await.unwrap();
        assert_eq!(standing(&pool, &room, &guest_who("pix6", &next_day)).await, None, "after a day a fresh id from the same ip hash talks");
        assert_eq!(standing(&pool, &room, &guest_who("pix", &pix)).await, Some((BANNED, false)), "the banned guest id is banned until lifted");
        let ban_row: i64 = sqlx::query_scalar("SELECT count(*) FROM stream_guest_bans WHERE stream_id = $1").bind(stream.id).fetch_one(&pool).await.unwrap();
        assert_eq!(ban_row, 1, "nothing is deleted to expire the ip hash");
        sqlx::query("DELETE FROM streamers WHERE id = $1").bind(owner).execute(&pool).await.unwrap();
    }

    fn account_who(name: &str, id: Uuid) -> Who {
        Who { from: name.to_owned(), streamer: false, verified: true, groups: Vec::new(), user_id: Some(id), guest: None }
    }

    #[tokio::test]
    #[ignore]
    async fn a_chat_mode_keeps_guests_or_strangers_out_but_never_the_streamer_or_a_janny() {
        use crate::auth::tests::{row, test_db};
        use crate::janny::{log_of, set_chat_mode, stream};

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("cmode{run}");
        let owner = row(&pool, &room, Some("h")).await;
        let stream = stream(&pool, &room).await.unwrap().unwrap();
        let me = crate::auth::Account { id: owner, name: room.clone() };
        let (fan_name, stranger_name, janny_name) = (format!("cmfan{run}"), format!("cmstr{run}"), format!("cmjan{run}"));
        let fan = row(&pool, &fan_name, Some("h")).await;
        let stranger = row(&pool, &stranger_name, Some("h")).await;
        let janny = row(&pool, &janny_name, Some("h")).await;
        sqlx::query("INSERT INTO follows (follower_id, followed_id) VALUES ($1, $2)").bind(fan).bind(owner).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO stream_jannies (stream_id, user_id) VALUES ($1, $2)").bind(owner).bind(janny).execute(&pool).await.unwrap();
        let guest = crate::guests::identify(&pool, None, "cmguest", "198.51.100.77").await.unwrap();
        let (guest, fan_who, stranger_who, janny_who) = (guest_who("cmguest", &guest), account_who(&fan_name, fan), account_who(&stranger_name, stranger), account_who(&janny_name, janny));
        let streamer = Who { from: room.clone(), streamer: true, verified: true, groups: Vec::new(), user_id: Some(owner), guest: None };

        assert_eq!(chat_mode_of(&pool, &room).await.unwrap(), ChatMode::Everyone, "everyone by default");
        assert_eq!(standing(&pool, &room, &guest).await, None, "a guest talks by default");
        assert_eq!(standing(&pool, &room, &stranger_who).await, None);

        assert_eq!(set_chat_mode(&pool, &[], &stream, &crate::auth::Account { id: stranger, name: stranger_name.clone() }, "accounts").await.unwrap_err().status(), axum::http::StatusCode::FORBIDDEN, "not a janny");
        assert_eq!(set_chat_mode(&pool, &[], &stream, &me, "nobody").await.unwrap_err().status(), axum::http::StatusCode::BAD_REQUEST);
        assert_eq!(chat_mode_of(&pool, &room).await.unwrap(), ChatMode::Everyone, "a refused change changes nothing");

        assert_eq!(set_chat_mode(&pool, &[], &stream, &crate::auth::Account { id: janny, name: janny_name.clone() }, "accounts").await.unwrap(), ChatMode::Accounts, "a stream janny sets it");
        assert_eq!(standing(&pool, &room, &guest).await, Some((ACCOUNTS_ONLY, false)));
        assert_eq!(standing(&pool, &room, &stranger_who).await, None, "any account talks");
        assert_eq!(standing(&pool, &room, &fan_who).await, None);

        set_chat_mode(&pool, &[], &stream, &me, "followers").await.unwrap();
        assert_eq!(standing(&pool, &room, &guest).await, Some((ACCOUNTS_ONLY, false)), "a guest is told to log in");
        assert_eq!(standing(&pool, &room, &stranger_who).await, Some((FOLLOWERS_ONLY, false)));
        assert_eq!(standing(&pool, &room, &fan_who).await, None, "a follower talks");
        assert_eq!(standing(&pool, &room, &janny_who).await, None, "a stream janny always talks");
        assert_eq!(standing(&pool, &room, &streamer).await, None, "the streamer always talks");
        assert_eq!(standing(&pool, &room, &account_who(&room, owner)).await, None, "the streamer's account as a plain login too");
        assert!(standing_in(&pool, &room, &stranger_who, true).await.unwrap().is_none(), "an admin always talks");

        set_chat_mode(&pool, &[], &stream, &me, "everyone").await.unwrap();
        assert_eq!(standing(&pool, &room, &guest).await, None, "back to everyone");
        set_chat_mode(&pool, &[], &stream, &me, "everyone").await.unwrap();
        let log = log_of(&pool, &stream).await.unwrap();
        let modes: Vec<&str> = log.as_array().unwrap().iter().filter(|e| e["action"] == "chat mode").map(|e| e["target"].as_str().unwrap()).collect();
        assert_eq!(modes, vec!["everyone", "followers", "accounts"], "each change logged once, newest first");
        for id in [owner, fan, stranger, janny] {
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(id).execute(&pool).await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn followers_1h_lets_a_follower_talk_only_after_an_hour_but_never_holds_the_streamer_or_a_janny() {
        use crate::auth::tests::{row, test_db};
        use crate::janny::{set_chat_mode, stream};

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("cfage{run}");
        let owner = row(&pool, &room, Some("h")).await;
        let stream = stream(&pool, &room).await.unwrap().unwrap();
        let me = crate::auth::Account { id: owner, name: room.clone() };
        let names = [format!("cfnew{run}"), format!("cf59{run}"), format!("cf61{run}"), format!("cfstr{run}"), format!("cfjan{run}"), format!("cfjn{run}")];
        let mut ids = Vec::new();
        for name in &names {
            ids.push(row(&pool, name, Some("h")).await);
        }
        let [fresh, at59, at61, stranger, janny, young_janny] = ids[..] else { panic!("six rows") };
        for (fan, minutes) in [(fresh, 0), (at59, 59), (at61, 61), (young_janny, 1)] {
            sqlx::query("INSERT INTO follows (follower_id, followed_id, followed_at) VALUES ($1, $2, now() - make_interval(mins => $3))")
                .bind(fan)
                .bind(owner)
                .bind(minutes)
                .execute(&pool)
                .await
                .unwrap();
        }
        for j in [janny, young_janny] {
            sqlx::query("INSERT INTO stream_jannies (stream_id, user_id) VALUES ($1, $2)").bind(owner).bind(j).execute(&pool).await.unwrap();
        }
        let guest = crate::guests::identify(&pool, None, "cfguest", "198.51.100.78").await.unwrap();
        let guest = guest_who("cfguest", &guest);
        let streamer = Who { from: room.clone(), streamer: true, verified: true, groups: Vec::new(), user_id: Some(owner), guest: None };

        assert_eq!(set_chat_mode(&pool, &[], &stream, &me, "followers_1h").await.unwrap(), ChatMode::FollowersHour);
        assert_eq!(chat_mode_of(&pool, &room).await.unwrap(), ChatMode::FollowersHour, "the check constraint takes the new word");
        assert_eq!(standing(&pool, &room, &guest).await, Some((ACCOUNTS_ONLY, false)), "a guest is told to log in");
        assert_eq!(standing(&pool, &room, &account_who(&names[3], stranger)).await, Some((FOLLOW_AGE, false)), "not following at all");
        assert_eq!(standing(&pool, &room, &account_who(&names[0], fresh)).await, Some((FOLLOW_AGE, false)), "followed just now");
        assert_eq!(standing(&pool, &room, &account_who(&names[1], at59)).await, Some((FOLLOW_AGE, false)), "59 minutes is not an hour");
        assert_eq!(standing(&pool, &room, &account_who(&names[2], at61)).await, None, "61 minutes talks");
        assert_eq!(standing(&pool, &room, &account_who(&names[4], janny)).await, None, "a janny who never followed talks");
        assert_eq!(standing(&pool, &room, &account_who(&names[5], young_janny)).await, None, "a janny who just followed talks");
        assert_eq!(standing(&pool, &room, &streamer).await, None, "the streamer always talks");
        assert_eq!(standing(&pool, &room, &account_who(&room, owner)).await, None, "the streamer's account as a plain login too");
        assert!(standing_in(&pool, &room, &account_who(&names[1], at59), true).await.unwrap().is_none(), "an admin always talks");

        set_chat_mode(&pool, &[], &stream, &me, "followers").await.unwrap();
        assert_eq!(standing(&pool, &room, &account_who(&names[0], fresh)).await, None, "plain followers only lets a new follower talk");

        for id in std::iter::once(owner).chain(ids) {
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(id).execute(&pool).await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn the_ban_list_and_each_chatters_standing() {
        use crate::auth::tests::{row, test_db};
        use crate::guests::identify;
        use crate::janny::{ban_guest, bans_of, standing_push, stream, timeout_account, timeout_guest, Rank};

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("blist{run}");
        let owner = row(&pool, &room, Some("h")).await;
        let me = crate::auth::Account { id: owner, name: room.clone() };
        let stream = stream(&pool, &room).await.unwrap().unwrap();
        let (banned_name, timed_name) = (format!("blb{run}"), format!("blt{run}"));
        let banned = row(&pool, &banned_name, Some("h")).await;
        let timed = row(&pool, &timed_name, Some("h")).await;
        let home = format!("198.51.100.{}", 100 + run % 100);
        let rude = identify(&pool, None, "rude", &home).await.unwrap();
        let loud = identify(&pool, None, "loud", "203.0.113.200").await.unwrap();
        let account = |id| Chatter { user: Some(id), ..Chatter::default() };
        let as_guest = |g: &crate::guests::Guest| Chatter { user: None, guest: Some(g.id.clone()), ip_hash: g.ip_hash.clone() };

        sqlx::query("INSERT INTO stream_bans (stream_id, user_id, by_id, reason) VALUES ($1, $2, $1, 'spam')").bind(owner).bind(banned).execute(&pool).await.unwrap();
        let long = "x".repeat(300);
        timeout_account(&pool, &stream, &me, &crate::auth::Account { id: timed, name: timed_name.clone() }, 600, &long).await.unwrap();
        let kept: String = sqlx::query_scalar("SELECT reason FROM stream_timeouts WHERE stream_id = $1 AND user_id = $2").bind(owner).bind(timed).fetch_one(&pool).await.unwrap();
        assert_eq!(kept.chars().count(), 200, "a timeout's reason is kept and capped");
        ban_guest(&pool, &stream, &me, Rank::Owner, &rude.id, "rude").await.unwrap();
        timeout_guest(&pool, &stream, &me, Rank::Owner, &loud.id, 300, "calm down").await.unwrap();

        let list = bans_of(&pool, &stream).await.unwrap();
        let find = |arr: &str, name: &str| list[arr].as_array().unwrap().iter().find(|r| r["name"] == name).cloned().unwrap_or_else(|| panic!("{name} not in {arr}"));
        let b = find("bans", &banned_name);
        assert_eq!((b["kind"].as_str(), b["by"].as_str(), b["reason"].as_str()), (Some("ban"), Some(room.as_str()), Some("spam")));
        assert!(b["at"].is_string() && b.get("guest").is_none());
        let t = find("timeouts", &timed_name);
        assert_eq!((t["kind"].as_str(), t["by"].as_str()), (Some("timeout"), Some(room.as_str())));
        assert!(t["until"].is_string() && t["at"].is_string() && t["reason"].as_str().unwrap().len() == 200);
        let g = find("bans", "rude");
        assert_eq!((g["kind"].as_str(), g["guest"].as_str(), g["reason"].as_str()), (Some("ip ban"), Some(rude.id.as_str()), Some("rude")), "a fresh guest ban is an ip ban");
        assert!(g["ends"].is_string(), "the ip part says when it ends");
        let gt = find("timeouts", "loud");
        assert_eq!((gt["kind"].as_str(), gt["guest"].as_str(), gt["reason"].as_str()), (Some("timeout"), Some(loud.id.as_str()), Some("calm down")));
        sqlx::query("UPDATE stream_guest_bans SET banned_at = now() - interval '25 hours' WHERE stream_id = $1").bind(owner).execute(&pool).await.unwrap();
        let later = bans_of(&pool, &stream).await.unwrap();
        let g = later["bans"].as_array().unwrap().iter().find(|r| r["name"] == "rude").unwrap();
        assert_eq!(g["kind"], "ban", "after a day the ip part is over");
        assert!(g["ends"].is_null());
        sqlx::query("UPDATE stream_guest_bans SET banned_at = now() WHERE stream_id = $1").bind(owner).execute(&pool).await.unwrap();

        assert_eq!(standing_of(&pool, &room, &account(banned)).await.unwrap(), Standing { banned: true, ..Standing::default() });
        let st = standing_of(&pool, &room, &account(timed)).await.unwrap();
        assert!(!st.banned && st.timeout_ms.is_some_and(|ms| ms > 590_000 && ms <= 600_000) && st.reason.chars().count() == 200);
        assert!(standing_of(&pool, &room, &account(owner)).await.unwrap().is_clear(), "nothing on the streamer");
        assert_eq!(standing_of(&pool, &room, &as_guest(&rude)).await.unwrap(), Standing { banned: true, ..Standing::default() });
        let sibling = identify(&pool, None, "rude2", &home).await.unwrap();
        assert!(standing_of(&pool, &room, &as_guest(&sibling)).await.unwrap().banned, "the ip hash matches too");
        let st = standing_of(&pool, &room, &as_guest(&loud)).await.unwrap();
        assert_eq!((st.banned, st.reason.as_str()), (false, "calm down"));
        assert!(st.timeout_ms.is_some_and(|ms| ms > 290_000 && ms <= 300_000));
        let stranger = identify(&pool, None, "fine", "192.0.2.77").await.unwrap();
        assert!(standing_of(&pool, &room, &as_guest(&stranger)).await.unwrap().is_clear());

        let push = standing_push(&pool, &stream, as_guest(&rude)).await.unwrap();
        assert_eq!(push.to, as_guest(&rude), "a push is addressed to the guest id and its ip hash");
        assert!(push.is.banned);
        for id in [owner, banned, timed] {
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(id).execute(&pool).await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore]
    async fn a_guest_line_keeps_its_guest_id_in_redis_and_in_history() {
        use crate::auth::tests::test_db;

        let pool = test_db().await;
        let run = std::process::id();
        let room = format!("gline{run}");
        let guest = crate::guests::identify(&pool, None, "pix", "198.51.100.9").await.unwrap();
        history::store(&pool, &room, "1729000000000-0", ("pix", None, Some(&guest.id)), "hi", None, (None, None), false, false, &[], None, &[]).await.unwrap();
        let stored: Option<String> = sqlx::query_scalar("SELECT guest FROM chat_lines WHERE room = $1").bind(&room).fetch_one(&pool).await.unwrap();
        assert_eq!(stored.as_deref(), Some(guest.id.as_str()));
        let mut redis = crate::connect_redis(&std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379/15".into())).await;
        let line = history::line_at(&pool, &mut redis, &room, "1729000000000-0").await.unwrap().expect("the line from history");
        assert_eq!(line.guest.as_deref(), Some(guest.id.as_str()), "a mod can act on an older guest line");
        assert_eq!(serde_json::to_value(&line).unwrap()["guest"], guest.id.as_str());
        let live = say_in(&redis, &room, &[("from", "pix"), ("text", "again"), ("streamer", "0"), ("v", "0"), ("gid", guest.id.as_str())]).await;
        let line = history::line_at(&pool, &mut redis, &room, &live).await.unwrap().expect("the line from redis");
        assert_eq!(line.guest.as_deref(), Some(guest.id.as_str()));
        let forged = say_in(&redis, &room, &[("from", "pix"), ("text", "x"), ("gid", "not an id")]).await;
        assert_eq!(history::line_at(&pool, &mut redis, &room, &forged).await.unwrap().unwrap().guest, None);
        let _: () = redis.del(room_key(&room)).await.unwrap();
        sqlx::query("DELETE FROM chat_lines WHERE room = $1").bind(&room).execute(&pool).await.unwrap();
    }
}
