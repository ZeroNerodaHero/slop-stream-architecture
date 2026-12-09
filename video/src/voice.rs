use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::ice::mdns::MulticastDnsMode;
use webrtc::ice::network_type::NetworkType;
use webrtc::ice::udp_mux::{UDPMuxDefault, UDPMuxParams};
use webrtc::ice::udp_network::UDPNetwork;
use webrtc::ice_transport::ice_candidate_pair::RTCIceCandidatePair;
use webrtc::ice_transport::ice_candidate_type::RTCIceCandidateType;
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use webrtc::track::track_local::{TrackLocal, TrackLocalWriter};
use webrtc::track::track_remote::TrackRemote;

use crate::media::{opus_voice_capability, voice_media_setup, vp8_capability};
use crate::{env_port, forwarded_ip, limits, media_socket, valid_name};

const MAX_SEATS: usize = 16;
const MAX_SDP_BYTES: usize = 128 * 1024;
const MAX_MEDIA_LINES: usize = 16;
const MAX_VIDEO_LINES: usize = 2 + 2 * (MAX_SEATS - 1);
const KEYFRAME_GAP: Duration = Duration::from_millis(300);
const MAX_PEERS_PER_IP: usize = 64;
const MAX_USER_CHARS: usize = 32;
const JOIN_TIMEOUT: Duration = Duration::from_secs(10);
const API_TIMEOUT: Duration = Duration::from_millis(1500);
const BEAT_EVERY: Duration = Duration::from_secs(15);
const ATTACH_RETRY: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(2), Duration::from_secs(4)];
const REFUSED_FIRST: Duration = Duration::from_secs(15);
const REFUSED_MAX: Duration = Duration::from_secs(300);
const PING_EVERY: Duration = Duration::from_secs(30);
const IDLE_LIMIT: Duration = Duration::from_secs(90);
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const REFUSE_TIMEOUT: Duration = Duration::from_secs(2);
const FRAME_WINDOW: Duration = Duration::from_secs(10);
const MAX_STATE_FRAMES: usize = 30;
const MAX_SDP_FRAMES: usize = MAX_VIDEO_LINES + 8;

#[derive(Clone)]
struct Voice {
    public_ip: String,
    udp_port: u16,
    mux: Arc<UDPMuxDefault>,
    open: bool,
    api: Api,
    state: Arc<Mutex<Rooms>>,
    next_id: Arc<AtomicU64>,
}

#[derive(Clone)]
struct Api {
    url: String,
    secret: Option<Arc<str>>,
    http: reqwest::Client,
}

#[derive(Deserialize)]
struct Redeemed {
    user_id: String,
    name: String,
    server: String,
    channel: String,
    #[serde(default)]
    muted: bool,
    #[serde(default)]
    tab: Option<String>,
}

impl Api {
    async fn post(&self, path: &str, body: &serde_json::Value) -> Result<reqwest::Response, ()> {
        let Some(secret) = &self.secret else { return Err(()) };
        let req = self.http.post(format!("{}{path}", self.url)).header("x-voice-secret", &**secret).json(body);
        crate::timings::call("POST", path, req)
            .await
            .map_err(|e| log::warn!("voice: api unreachable for {path}: {}", e.without_url()))
    }

    async fn redeem(&self, grant: &str) -> Result<Redeemed, &'static str> {
        let res = self
            .post("/api/voice/redeem", &serde_json::json!({ "grant": grant }))
            .await
            .map_err(|()| "api unreachable")?;
        let status = res.status();
        if !status.is_success() {
            log::warn!("voice: api answered {status} to redeem");
            return Err("bad grant");
        }
        let who = res.json::<Redeemed>().await.map_err(|e| {
            log::warn!("voice: redeem reply: {}", e.without_url());
            "bad grant"
        })?;
        if !valid_room(&format!("{}/{}", who.server, who.channel)) || !valid_user(&who.name) {
            log::warn!("voice: redeem named a room or person we cannot seat");
            return Err("bad grant");
        }
        Ok(who)
    }

    async fn beat(&self, peers: Vec<serde_json::Value>) -> Vec<(String, String)> {
        #[derive(Deserialize)]
        struct Missing {
            user_id: String,
            server: String,
        }
        #[derive(Deserialize)]
        struct Beat {
            #[serde(default)]
            missing: Vec<Missing>,
        }
        match self.post("/api/voice/beat", &serde_json::json!({ "peers": peers })).await {
            Ok(res) if res.status().is_success() => match res.json::<Beat>().await {
                Ok(beat) => beat.missing.into_iter().map(|m| (m.user_id, m.server)).collect(),
                Err(e) => {
                    log::warn!("voice: beat reply: {}", e.without_url());
                    Vec::new()
                }
            },
            Ok(res) => {
                log::warn!("voice: api answered {} to /api/voice/beat", res.status());
                Vec::new()
            }
            Err(()) => Vec::new(),
        }
    }
}

fn unseats(status: u16, error: Option<&str>) -> bool {
    matches!(status, 403 | 404) && !matches!(error, Some("bad secret" | "no such route"))
}

fn renamed_under(status: u16, sent: &str, now: &str) -> bool {
    status == 404 && sent != now
}

fn server_of(room: &str) -> &str {
    room.split_once('/').map_or(room, |(server, _)| server)
}

fn refused_wait(refusals: u32) -> Duration {
    REFUSED_FIRST.saturating_mul(1 << refusals.saturating_sub(1).min(8)).min(REFUSED_MAX)
}

struct Presence {
    api: Api,
    id: u64,
    took: Mutex<Vec<u64>>,
    answered: AtomicBool,
    kick: Arc<Notify>,
    muted: Arc<AtomicBool>,
    user_id: String,
    server: String,
    channel: Mutex<String>,
    gone: AtomicBool,
    bye: Notify,
    refusals: AtomicU32,
    refused_until: Mutex<Option<tokio::time::Instant>>,
    turn: tokio::sync::Mutex<Option<tokio::time::Instant>>,
}

impl Presence {
    fn new(api: Api, id: u64, user_id: String, server: String, channel: String) -> Self {
        Presence {
            api,
            id,
            took: Mutex::default(),
            answered: AtomicBool::new(false),
            kick: Arc::new(Notify::new()),
            muted: Arc::default(),
            user_id,
            server,
            channel: Mutex::new(channel),
            gone: AtomicBool::new(false),
            bye: Notify::new(),
            refusals: AtomicU32::new(0),
            refused_until: Mutex::new(None),
            turn: Default::default(),
        }
    }

    fn going(&self) {
        self.gone.store(true, Ordering::SeqCst);
        self.bye.notify_one();
    }

    fn unseat(&self) {
        self.going();
        self.kick.notify_one();
    }

    async fn attached(self: Arc<Self>, seat: usize, since: Option<tokio::time::Instant>) {
        let mut last = self.turn.lock().await;
        if since.is_some_and(|since| last.is_some_and(|at| at >= since)) {
            return;
        }
        let mut waits = ATTACH_RETRY.iter();
        loop {
            if self.gone.load(Ordering::SeqCst) || self.holding_off() {
                return;
            }
            let channel = self.channel.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let muted = self.muted.load(Ordering::SeqCst);
            let body = serde_json::json!({ "user_id": self.user_id, "server": self.server, "channel": channel, "seat": seat, "id": self.id, "muted": muted });
            match self.api.post("/api/voice/attached", &body).await {
                Ok(res) if res.status().is_success() => {
                    *last = Some(tokio::time::Instant::now());
                    self.refusals.store(0, Ordering::SeqCst);
                    *self.refused_until.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    self.took.lock().unwrap_or_else(|e| e.into_inner()).clear();
                    return;
                }
                Ok(res) if res.status().is_client_error() => {
                    let status = res.status();
                    let said = res.json::<serde_json::Value>().await.ok().and_then(|v| v["error"].as_str().map(str::to_owned));
                    if unseats(status.as_u16(), said.as_deref()) {
                        let now = self.channel.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        if renamed_under(status.as_u16(), &channel, &now) {
                            log::warn!("voice: api answered {status} to attached for a channel renamed since, asking again");
                            continue;
                        }
                        log::warn!("voice: api answered {status} to attached, the seat is let go");
                        self.unseat();
                        return;
                    }
                    let wait = refused_wait(self.refusals.fetch_add(1, Ordering::SeqCst) + 1);
                    log::warn!("voice: api answered {status} to attached, a beat tries again in {}s", wait.as_secs());
                    *self.refused_until.lock().unwrap_or_else(|e| e.into_inner()) = Some(tokio::time::Instant::now() + wait);
                    return;
                }
                Ok(res) => log::warn!("voice: api answered {} to attached", res.status()),
                Err(()) => {}
            }
            let Some(&wait) = waits.next() else {
                log::warn!("voice: attached failed {} times; a beat that misses them tries again", ATTACH_RETRY.len() + 1);
                return;
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.bye.notified() => return,
            }
        }
    }

    fn holding_off(&self) -> bool {
        self.refused_until.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|until| tokio::time::Instant::now() < until)
    }

    async fn left(&self, voice: &Voice) {
        self.going();
        let _turn = self.turn.lock().await;
        let took = self.took.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let body = serde_json::json!({ "user_id": self.user_id, "server": self.server, "id": self.id, "took": took });
        let mut waits = ATTACH_RETRY.iter();
        loop {
            if voice.sits_in(&self.user_id, &self.server) {
                return;
            }
            match self.api.post("/api/voice/left", &body).await {
                Ok(res) if res.status().is_success() => return,
                Ok(res) if !res.status().is_server_error() => {
                    log::warn!("voice: api answered {} to left", res.status());
                    return;
                }
                Ok(res) => log::warn!("voice: api answered {} to left", res.status()),
                Err(()) => {}
            }
            let Some(&wait) = waits.next() else {
                log::warn!("voice: left failed {} times; the api's sweep takes them out", ATTACH_RETRY.len() + 1);
                return;
            };
            tokio::time::sleep(wait).await;
        }
    }
}

#[derive(Default)]
struct Rooms {
    rooms: HashMap<String, Room>,
    per_ip: HashMap<IpAddr, usize>,
}

struct Room {
    seats: Seats<Sitter>,
    tx: watch::Sender<Snapshot>,
}

type Snapshot = Arc<Vec<Option<Sitter>>>;

#[derive(Clone)]
struct Sitter {
    user: String,
    uid: Option<String>,
    tab: Option<String>,
    ip: IpAddr,
    presence: Option<Arc<Presence>>,
    id: u64,
    mic: Arc<TrackLocalStaticRTP>,
    muted: Arc<AtomicBool>,
    kick: Arc<Notify>,
    replaced: Arc<Notify>,
    show: Show,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Kind {
    Camera,
    Screen,
}

impl Kind {
    const ALL: [Kind; 2] = [Kind::Camera, Kind::Screen];

    fn word(self) -> &'static str {
        match self {
            Kind::Camera => "camera",
            Kind::Screen => "screen",
        }
    }

    fn of(word: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.word() == word)
    }
}

#[derive(Clone)]
struct Show {
    tracks: [Arc<TrackLocalStaticRTP>; 2],
    keys: [Arc<Notify>; 2],
    on: [bool; 2],
    mute: bool,
    deaf: bool,
}

impl Show {
    fn new(id: u64) -> Self {
        let track = |kind: Kind| Arc::new(TrackLocalStaticRTP::new(vp8_capability(), format!("{}{id}", kind.word()), format!("seat{id}")));
        Show {
            tracks: [track(Kind::Camera), track(Kind::Screen)],
            keys: [Arc::new(Notify::new()), Arc::new(Notify::new())],
            on: [false; 2],
            mute: false,
            deaf: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Mute,
    Unmute,
    Disconnect,
    Count,
    Rename,
}

#[derive(Deserialize)]
struct Order {
    action: Action,
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    server: String,
    #[serde(default)]
    tab: Option<String>,
    #[serde(default)]
    channel: Option<String>,
    #[serde(default)]
    to: Option<String>,
}

impl Rooms {
    fn moderate(&self, uid: &str, server: &str, action: Action, tab: Option<&str>) -> usize {
        let mut n = 0;
        let everywhere = server.is_empty() && action == Action::Disconnect;
        for (name, room) in &self.rooms {
            if !everywhere && name.split_once('/').is_none_or(|(s, _)| s != server) {
                continue;
            }
            let theirs = room.seats.0.iter().flatten().filter(|s| s.uid.as_deref() == Some(uid));
            for sitter in theirs.filter(|s| tab.is_none() || s.tab.as_deref() != tab) {
                match action {
                    Action::Mute => sitter.muted.store(true, Ordering::SeqCst),
                    Action::Unmute => sitter.muted.store(false, Ordering::SeqCst),
                    Action::Disconnect => {
                        if let Some(presence) = &sitter.presence {
                            presence.going();
                        }
                        sitter.kick.notify_one();
                    }
                    Action::Count | Action::Rename => {}
                }
                n += 1;
            }
        }
        n
    }

    fn rename(&mut self, server: &str, from: &str, to: &str) -> usize {
        let (old, new) = (format!("{server}/{from}"), format!("{server}/{to}"));
        if old == new || !self.rooms.contains_key(&old) {
            return 0;
        }
        if self.rooms.contains_key(&new) {
            log::warn!("voice {old}: renamed to {new}, which already has seats; both stay as they are");
            return 0;
        }
        let Some(room) = self.rooms.remove(&old) else { return 0 };
        for presence in room.seats.0.iter().flatten().filter_map(|s| s.presence.as_ref()) {
            *presence.channel.lock().unwrap_or_else(|e| e.into_inner()) = to.to_owned();
        }
        let n = room.seats.taken();
        self.rooms.insert(new, room);
        n
    }

    fn let_go(&mut self, seat: usize, id: u64) {
        let Some(name) = self.rooms.iter().find(|(_, r)| r.seats.0.get(seat).is_some_and(|s| s.as_ref().is_some_and(|s| s.id == id))).map(|(n, _)| n.clone()) else {
            return;
        };
        let Some(room) = self.rooms.get_mut(&name) else { return };
        room.seats.free(seat);
        if room.seats.taken() == 0 {
            self.rooms.remove(&name);
        } else {
            room.tx.send_replace(Arc::new(room.seats.snapshot()));
        }
    }

    fn holding(&mut self, seat: usize, id: u64) -> Option<&mut Room> {
        self.rooms.values_mut().find(|r| r.seats.0.get(seat).is_some_and(|s| s.as_ref().is_some_and(|s| s.id == id)))
    }

    fn fits(&self, uid: Option<&str>, into: &str) -> bool {
        self.rooms.get(into).is_none_or(|room| room.seats.0.iter().any(|s| s.as_ref().is_none_or(|s| uid.is_some() && s.uid.as_deref() == uid)))
    }

    fn replace(&mut self, uid: &str, into: &str) -> Vec<(String, Sitter)> {
        let mut gone = Vec::new();
        let mut emptied = Vec::new();
        for (name, room) in &mut self.rooms {
            let before = gone.len();
            for slot in &mut room.seats.0 {
                if slot.as_ref().is_some_and(|s| s.uid.as_deref() == Some(uid)) {
                    if let Some(old) = slot.take() {
                        if let Some(presence) = &old.presence {
                            presence.going();
                        }
                        old.replaced.notify_one();
                        gone.push((name.clone(), old));
                    }
                }
            }
            if gone.len() == before || name == into {
                continue;
            }
            if room.seats.taken() == 0 {
                emptied.push(name.clone());
            } else {
                room.tx.send_replace(Arc::new(room.seats.snapshot()));
            }
        }
        for name in emptied {
            self.rooms.remove(&name);
        }
        gone
    }
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn inside(headers: &HeaderMap, secret: Option<&str>) -> Result<(), StatusCode> {
    if headers.contains_key("x-forwarded-for") {
        return Err(StatusCode::NOT_FOUND);
    }
    let secret = secret.ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let given = headers.get("x-voice-secret").and_then(|v| v.to_str().ok()).unwrap_or("");
    if given.is_empty() || !same(given, secret) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

struct Seats<T>(Vec<Option<T>>);

impl<T> Seats<T> {
    fn new() -> Self {
        Seats((0..MAX_SEATS).map(|_| None).collect())
    }

    fn take(&mut self, who: T) -> Option<usize> {
        let seat = self.0.iter().position(Option::is_none)?;
        self.0[seat] = Some(who);
        Some(seat)
    }

    fn free(&mut self, seat: usize) -> Option<T> {
        self.0.get_mut(seat)?.take()
    }

    fn taken(&self) -> usize {
        self.0.iter().filter(|s| s.is_some()).count()
    }
}

impl<T: Clone> Seats<T> {
    fn snapshot(&self) -> Vec<Option<T>> {
        self.0.clone()
    }
}

fn line_of(seat: usize, own: usize) -> usize {
    if seat < own {
        seat + 1
    } else {
        seat
    }
}

#[derive(Default)]
struct Numbering {
    dropped: u16,
}

impl Numbering {
    fn skip(&mut self) {
        self.dropped = self.dropped.wrapping_add(1);
    }

    fn of(&self, seq: u16) -> u16 {
        seq.wrapping_sub(self.dropped)
    }
}

#[derive(Deserialize)]
struct Join {
    role: String,
    grant: Option<String>,
    room: Option<String>,
    user: Option<String>,
    sdp: String,
}

#[derive(Debug, PartialEq)]
enum Claim {
    Grant(String),
    Open { room: String, user: String },
}

fn read_join(text: &str, open: bool, granting: bool) -> Result<(Claim, String), &'static str> {
    let join = serde_json::from_str::<Join>(text).map_err(|_| "bad json")?;
    if join.role != "voice" {
        return Err("bad join");
    }
    let claim = match (join.grant, join.room, join.user) {
        (Some(_), _, _) if !granting => return Err("voice is not open"),
        (Some(grant), _, _) if valid_grant(&grant) => Claim::Grant(grant),
        (Some(_), _, _) => return Err("bad grant"),
        (None, _, _) if !open => return Err("bad grant"),
        (None, Some(room), Some(user)) if valid_room(&room) && valid_user(&user) => Claim::Open { room, user },
        (None, _, _) => return Err("bad join"),
    };
    Ok((claim, join.sdp))
}

fn valid_grant(grant: &str) -> bool {
    grant.len() == 64 && grant.bytes().all(|b| b.is_ascii_hexdigit())
}

fn read_labels(text: &str) -> HashMap<String, String> {
    #[derive(Deserialize)]
    struct Labels {
        #[serde(default)]
        video: HashMap<String, String>,
    }
    serde_json::from_str::<Labels>(text).map(|l| l.video).unwrap_or_default()
}

fn sending_kinds(offer: &[Section], labels: &HashMap<String, String>) -> Option<HashMap<String, Kind>> {
    let mut kinds = HashMap::new();
    for s in offer.iter().filter(|s| s.kind == Media::Video && s.sends) {
        let mid = s.mid.clone()?;
        let kind = Kind::of(labels.get(&mid)?)?;
        if kinds.values().any(|&k| k == kind) {
            return None;
        }
        kinds.insert(mid, kind);
    }
    Some(kinds)
}

#[derive(Deserialize, Default)]
struct Said {
    sdp: Option<String>,
    state: Option<SelfState>,
}

#[derive(Deserialize, Debug, PartialEq)]
struct SelfState {
    #[serde(default)]
    mute: bool,
    #[serde(default)]
    deaf: bool,
}

#[derive(Serialize)]
struct SeatInfo<'a> {
    seat: usize,
    user: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    uid: Option<&'a str>,
    line: usize,
    mute: bool,
    deaf: bool,
    video: Vec<Shown>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Shown {
    kind: &'static str,
    mid: Option<String>,
}

pub async fn run() -> anyhow::Result<()> {
    let public_ip = std::env::var("PUBLIC_IP").unwrap_or_else(|_| "127.0.0.1".into());
    let ws_port = env_port("VOICE_WS_PORT", 7881);
    let udp_port = env_port("VOICE_UDP_PORT", 7883);
    let open = std::env::var("VOICE_DEV_OPEN").is_ok_and(|v| v.trim() == "1");
    let api_url = std::env::var("API_URL")
        .ok()
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| "http://api:4000".into())
        .trim_end_matches('/')
        .to_owned();
    let secret = std::env::var("VOICE_SECRET").ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());

    if public_ip.parse::<Ipv4Addr>().is_err() {
        anyhow::bail!("PUBLIC_IP={public_ip:?} is not an ipv4 address");
    }
    let mux = UDPMuxDefault::new(UDPMuxParams::new(media_socket(udp_port)?));
    log::info!("voice: media on udp {udp_port}, advertising {public_ip}");
    if secret.is_some() {
        log::info!("voice: grants are redeemed with the api at {api_url}");
    }
    if open {
        log::warn!("voice: VOICE_DEV_OPEN=1, anyone may join any room");
    } else if secret.is_none() {
        log::info!("voice: closed (VOICE_SECRET is empty; VOICE_DEV_OPEN=1 opens it)");
    }

    let voice = Voice {
        public_ip,
        udp_port,
        mux,
        open,
        api: Api {
            url: api_url,
            secret: secret.map(Arc::from),
            http: reqwest::Client::builder().timeout(API_TIMEOUT).build()?,
        },
        state: Arc::default(),
        next_id: Arc::default(),
    };
    if voice.api.secret.is_some() {
        tokio::spawn(beat(voice.clone()));
    }
    let router = Router::new()
        .route("/health", get(health))
        .route("/ws", get(ws))
        .route_layer(axum::middleware::from_fn_with_state(limits::Limits::default(), limits::layer))
        .route("/internal/voice", post(moderate))
        .with_state(voice)
        .layer(axum::middleware::from_fn(crate::timings::http));

    let addr = SocketAddr::from(([0, 0, 0, 0], ws_port));
    log::info!("voice: websocket on {addr}/ws");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async {
            use tokio::signal::unix::{signal, SignalKind};
            let mut term = signal(SignalKind::terminate()).expect("sigterm handler");
            let mut int = signal(SignalKind::interrupt()).expect("sigint handler");
            tokio::select! {
                _ = term.recv() => {}
                _ = int.recv() => {}
            }
            log::info!("voice: shutting down");
        })
        .await?;
    Ok(())
}

async fn moderate(State(voice): State<Voice>, headers: HeaderMap, body: Result<Json<Order>, axum::extract::rejection::JsonRejection>) -> Result<Json<serde_json::Value>, StatusCode> {
    inside(&headers, voice.api.secret.as_deref())?;
    let Json(order) = body.map_err(|_| StatusCode::BAD_REQUEST)?;
    if order.action == Action::Rename {
        let (Some(from), Some(to)) = (order.channel.as_deref(), order.to.as_deref()) else { return Err(StatusCode::BAD_REQUEST) };
        if !valid_room(&format!("{}/{from}", order.server)) || !valid_room(&format!("{}/{to}", order.server)) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let n = voice.state.lock().unwrap_or_else(|e| e.into_inner()).rename(&order.server, from, to);
        log::info!("voice: {}/{from} is {}/{to} now, {n} seat(s) moved", order.server, order.server);
        return Ok(Json(serde_json::json!({ "seats": n })));
    }
    if order.user_id.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let n = voice.state.lock().unwrap_or_else(|e| e.into_inner()).moderate(&order.user_id, &order.server, order.action, order.tab.as_deref());
    if order.action == Action::Count {
        log::info!("voice: count, {n} seat(s) in {} but this tab's", order.server);
    } else if order.server.is_empty() {
        log::info!("voice: {:?} on {n} seat(s) in every room", order.action);
    } else {
        log::info!("voice: {:?} on {n} seat(s) in {}", order.action, order.server);
    }
    Ok(Json(serde_json::json!({ "seats": n })))
}

async fn health(State(voice): State<Voice>) -> Json<serde_json::Value> {
    let state = voice.state.lock().unwrap_or_else(|e| e.into_inner());
    let peers: usize = state.rooms.values().map(|r| r.seats.taken()).sum();
    Json(serde_json::json!({ "ok": true, "rooms": state.rooms.len(), "peers": peers }))
}

async fn beat(voice: Voice) {
    let mut tick = tokio::time::interval(BEAT_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let peers = voice.seated();
        if peers.is_empty() {
            continue;
        }
        let asked = tokio::time::Instant::now();
        for (uid, server) in voice.api.beat(peers).await {
            if let Some((presence, seat)) = voice.presence_of(&uid, &server) {
                log::info!("voice {server}: the api has no seat for someone seated, attaching again");
                tokio::spawn(presence.attached(seat, Some(asked)));
            }
        }
    }
}

async fn ws(
    State(voice): State<Voice>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> impl IntoResponse {
    let ip = forwarded_ip(&headers).unwrap_or(from.ip());
    upgrade
        .max_message_size(2 * MAX_SDP_BYTES)
        .max_frame_size(2 * MAX_SDP_BYTES)
        .on_upgrade(move |socket| handle(voice, socket, ip))
}

struct Sat {
    seat: usize,
    mic: Arc<TrackLocalStaticRTP>,
    seats: watch::Receiver<Snapshot>,
    muted: Arc<AtomicBool>,
    kick: Arc<Notify>,
    replaced: Arc<Notify>,
}

struct Held {
    voice: Voice,
    ip: IpAddr,
    over: bool,
    seat: Option<(usize, u64)>,
}

impl Drop for Held {
    fn drop(&mut self) {
        let mut state = self.voice.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((seat, id)) = self.seat.take() {
            state.let_go(seat, id);
        }
        if let Some(n) = state.per_ip.get_mut(&self.ip) {
            *n -= 1;
            if *n == 0 {
                state.per_ip.remove(&self.ip);
            }
        }
    }
}

impl Voice {
    fn hold_ip(&self, ip: IpAddr) -> Option<Held> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let n = state.per_ip.entry(ip).or_default();
        if *n > MAX_PEERS_PER_IP {
            return None;
        }
        *n += 1;
        Some(Held { voice: self.clone(), ip, over: *n > MAX_PEERS_PER_IP, seat: None })
    }

    fn within_cap(&self, held: &Held, uid: Option<&str>) -> bool {
        if !held.over {
            return true;
        }
        let Some(uid) = uid else { return false };
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.rooms.values().any(|room| room.seats.0.iter().flatten().any(|s| s.ip == held.ip && s.uid.as_deref() == Some(uid)))
    }

    fn sit(&self, held: &mut Held, name: &str, user: &str, presence: Option<&Arc<Presence>>, tab: Option<&str>, muted: bool) -> Option<Sat> {
        let id = presence.map_or_else(|| self.next_id.fetch_add(1, Ordering::Relaxed), |p| p.id);
        let uid = presence.map(|p| p.user_id.as_str());
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.fits(uid, name) {
            return None;
        }
        if let Some(presence) = presence {
            let old = state.replace(&presence.user_id, name);
            if !old.is_empty() {
                log::info!("voice {name}: {user} joined again, {} older seat(s) of theirs let go", old.len());
            }
            let mut took = presence.took.lock().unwrap_or_else(|e| e.into_inner());
            for (_, sitter) in old.iter().filter(|(room, _)| server_of(room) == server_of(name)) {
                took.push(sitter.id);
                if let Some(before) = &sitter.presence {
                    took.extend(before.took.lock().unwrap_or_else(|e| e.into_inner()).iter());
                }
            }
        }
        let room = state.rooms.entry(name.to_owned()).or_insert_with(|| Room {
            seats: Seats::new(),
            tx: watch::Sender::new(Arc::new(Vec::new())),
        });
        let mic = Arc::new(TrackLocalStaticRTP::new(opus_voice_capability(), format!("mic{id}"), "voice".to_owned()));
        let kick = presence.map_or_else(|| Arc::new(Notify::new()), |p| p.kick.clone());
        let said_muted = muted;
        let muted = presence.map_or_else(Arc::default, |p| p.muted.clone());
        muted.store(said_muted, Ordering::SeqCst);
        let replaced = Arc::new(Notify::new());
        let sitter = Sitter {
            user: user.to_owned(),
            uid: uid.map(str::to_owned),
            tab: tab.map(str::to_owned),
            ip: held.ip,
            presence: presence.cloned(),
            id,
            mic: mic.clone(),
            muted: muted.clone(),
            kick: kick.clone(),
            replaced: replaced.clone(),
            show: Show::new(id),
        };
        let Some(seat) = room.seats.take(sitter) else {
            if room.seats.taken() == 0 {
                state.rooms.remove(name);
            }
            return None;
        };
        held.seat = Some((seat, id));
        let snapshot = Arc::new(room.seats.snapshot());
        room.tx.send_replace(snapshot);
        Some(Sat { seat, mic, seats: room.tx.subscribe(), muted, kick, replaced })
    }

    fn show(&self, seat: usize, id: u64, change: impl FnOnce(&mut Show)) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(room) = state.holding(seat, id) else { return };
        let Some(Some(sitter)) = room.seats.0.get_mut(seat).filter(|s| s.as_ref().is_some_and(|s| s.id == id)) else { return };
        let was = (sitter.show.on, sitter.show.mute, sitter.show.deaf);
        change(&mut sitter.show);
        if was != (sitter.show.on, sitter.show.mute, sitter.show.deaf) {
            let snapshot = Arc::new(room.seats.snapshot());
            room.tx.send_replace(snapshot);
        }
    }

    fn seated(&self) -> Vec<serde_json::Value> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .rooms
            .iter()
            .flat_map(|(name, room)| {
                let server = name.split_once('/').map_or(name.as_str(), |(server, _)| server);
                room.seats.0.iter().flatten().filter_map(move |s| {
                    s.uid.as_ref().map(|uid| serde_json::json!({ "user_id": uid, "server": server, "id": s.id }))
                })
            })
            .collect()
    }

    fn presence_of(&self, uid: &str, server: &str) -> Option<(Arc<Presence>, usize)> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.rooms.iter().filter(|(name, _)| name.split_once('/').is_some_and(|(s, _)| s == server)).find_map(|(_, room)| {
            room.seats.0.iter().enumerate().find_map(|(seat, s)| {
                let p = s.as_ref()?.presence.as_ref()?;
                (p.user_id == uid && p.answered.load(Ordering::SeqCst) && !p.gone.load(Ordering::SeqCst)).then(|| (p.clone(), seat))
            })
        })
    }

    fn sits_in(&self, uid: &str, server: &str) -> bool {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.rooms.iter().any(|(name, room)| {
            name.split_once('/').is_some_and(|(s, _)| s == server) && room.seats.0.iter().flatten().any(|s| s.uid.as_deref() == Some(uid))
        })
    }
}

#[derive(Debug, PartialEq)]
enum Wake {
    Kick,
    Replaced,
    Seats(bool),
}

async fn woken(kick: &Notify, replaced: &Notify, seats: &mut watch::Receiver<Snapshot>) -> Wake {
    tokio::select! {
        biased;
        _ = kick.notified() => Wake::Kick,
        _ = replaced.notified() => Wake::Replaced,
        changed = seats.changed() => Wake::Seats(changed.is_ok()),
    }
}

async fn refuse(socket: &mut WebSocket, error: &str) {
    let _ = tokio::time::timeout(REFUSE_TIMEOUT, async {
        let _ = send(socket, &serde_json::json!({ "error": error })).await;
        let _ = socket.send(Message::Close(None)).await;
    })
    .await;
}

struct Budget {
    most: usize,
    at: VecDeque<tokio::time::Instant>,
}

impl Budget {
    fn new(most: usize) -> Self {
        Budget { most, at: VecDeque::new() }
    }

    fn take(&mut self, now: tokio::time::Instant) -> bool {
        while self.at.front().is_some_and(|&t| now.saturating_duration_since(t) >= FRAME_WINDOW) {
            self.at.pop_front();
        }
        if self.at.len() >= self.most {
            return false;
        }
        self.at.push_back(now);
        true
    }

    fn frees(&self) -> Option<tokio::time::Instant> {
        self.at.front().map(|&t| t + FRAME_WINDOW)
    }
}

#[derive(Debug, PartialEq)]
enum Heard {
    Take,
    Hold,
    Close,
}

struct Frames {
    states: Budget,
    offers: Budget,
    held: Option<SelfState>,
}

impl Frames {
    fn new() -> Self {
        Frames { states: Budget::new(MAX_STATE_FRAMES), offers: Budget::new(MAX_SDP_FRAMES), held: None }
    }

    fn hear(&mut self, said: &mut Said, now: tokio::time::Instant) -> Heard {
        if said.sdp.is_some() {
            if !self.offers.take(now) {
                return Heard::Close;
            }
        } else if !self.states.take(now) {
            if let Some(state) = said.state.take() {
                self.held = Some(state);
            }
            return Heard::Hold;
        }
        if said.state.is_some() {
            self.held = None;
        }
        Heard::Take
    }

    fn due(&self) -> Option<tokio::time::Instant> {
        self.held.as_ref().and(self.states.frees())
    }

    fn release(&mut self, now: tokio::time::Instant) -> Option<SelfState> {
        if self.held.is_none() || !self.states.take(now) {
            return None;
        }
        self.held.take()
    }
}

async fn send(socket: &mut WebSocket, msg: &serde_json::Value) -> anyhow::Result<()> {
    let text = Message::Text(serde_json::to_string(msg)?.into());
    tokio::time::timeout(SEND_TIMEOUT, socket.send(text)).await??;
    Ok(())
}

fn valid_room(room: &str) -> bool {
    room.split_once('/').is_some_and(|(server, channel)| valid_name(server) && valid_name(channel))
}

fn valid_user(user: &str) -> bool {
    !user.trim().is_empty() && user.chars().count() <= MAX_USER_CHARS && !user.chars().any(char::is_control)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Media {
    Audio,
    Video,
    Other,
}

#[derive(Clone, Debug)]
struct Section {
    kind: Media,
    mid: Option<String>,
    sends: bool,
    receives: bool,
}

fn sections(sdp: &str) -> Vec<Section> {
    let mut sections: Vec<Section> = Vec::new();
    for line in sdp.lines() {
        let line = line.trim_end();
        if let Some(rest) = line.strip_prefix("m=") {
            let kind = match rest.split(' ').next() {
                Some("audio") => Media::Audio,
                Some("video") => Media::Video,
                _ => Media::Other,
            };
            sections.push(Section { kind, mid: None, sends: true, receives: true });
        } else if let Some(section) = sections.last_mut() {
            if let Some(mid) = line.strip_prefix("a=mid:") {
                section.mid = Some(mid.trim().to_owned());
            } else if line == "a=sendonly" {
                section.receives = false;
            } else if line == "a=recvonly" {
                section.sends = false;
            } else if line == "a=inactive" {
                section.sends = false;
                section.receives = false;
            }
        }
    }
    sections
}

fn check_offer(sdp: &str) -> Option<Vec<Section>> {
    if sdp.len() > MAX_SDP_BYTES {
        return None;
    }
    let sections = sections(sdp);
    let count = |kind: Media| sections.iter().filter(|s| s.kind == kind).count();
    let ok = sections.first().is_some_and(|s| s.kind == Media::Audio && s.sends)
        && count(Media::Audio) <= MAX_MEDIA_LINES
        && count(Media::Video) <= MAX_VIDEO_LINES
        && count(Media::Other) == 0
        && sections.iter().filter(|s| s.kind == Media::Video && s.sends).count() <= 2
        && sections.iter().all(|s| s.mid.is_some());
    ok.then_some(sections)
}

fn same_audio(first: &[Section], next: &[Section]) -> bool {
    let mids = |offer: &[Section]| offer.iter().filter(|s| s.kind == Media::Audio).map(|s| s.mid.clone()).collect::<Vec<_>>();
    mids(first) == mids(next) && next[0].sends
}

fn keeps_lines(last: &[Section], next: &[Section]) -> bool {
    next.len() >= last.len() && last.iter().zip(next).all(|(was, now)| was.kind == now.kind && was.mid == now.mid)
}

fn fresh_video_lines(have: &[&str], offer: &[Section]) -> Option<usize> {
    let new = offer
        .iter()
        .filter(|s| s.kind == Media::Video && s.receives && !s.sends)
        .filter(|s| !have.iter().any(|&mid| s.mid.as_deref() == Some(mid)))
        .count();
    (have.len() + new <= MAX_VIDEO_LINES).then_some(new)
}

async fn handle(voice: Voice, mut socket: WebSocket, ip: IpAddr) {
    let text = match tokio::time::timeout(JOIN_TIMEOUT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text.to_string(),
        _ => return,
    };
    if !voice.open && voice.api.secret.is_none() {
        return refuse(&mut socket, "voice is not open").await;
    }
    let (claim, sdp) = match read_join(&text, voice.open, voice.api.secret.is_some()) {
        Ok(join) => join,
        Err(e) => return refuse(&mut socket, e).await,
    };
    let Some(offer) = check_offer(&sdp) else {
        return refuse(&mut socket, "bad offer").await;
    };
    let Some(mut held) = voice.hold_ip(ip) else {
        return refuse(&mut socket, "too many voice peers from this address").await;
    };
    let (room, user, presence, muted, tab) = match claim {
        Claim::Open { room, user } => (room, user, None, false, None),
        Claim::Grant(grant) => match voice.api.redeem(&grant).await {
            Ok(who) => {
                let room = format!("{}/{}", who.server, who.channel);
                let id = voice.next_id.fetch_add(1, Ordering::Relaxed);
                let presence = Presence::new(voice.api.clone(), id, who.user_id, who.server, who.channel);
                (room, who.name, Some(Arc::new(presence)), who.muted, who.tab)
            }
            Err(e) => return refuse(&mut socket, e).await,
        },
    };
    if !voice.within_cap(&held, presence.as_ref().map(|p| p.user_id.as_str())) {
        return refuse(&mut socket, "too many voice peers from this address").await;
    }
    let Some(mut sat) = voice.sit(&mut held, &room, &user, presence.as_ref(), tab.as_deref(), muted) else {
        return refuse(&mut socket, "room full").await;
    };
    let tag = format!("voice {room} seat {}", sat.seat);
    log::info!("{tag}: {user} joined");
    let joined = Joined { labels: read_labels(&text) };
    talk(&voice, &mut socket, &tag, sdp, &offer, &mut sat, presence.clone(), joined).await;
    log::info!("{tag}: {user} left");
    drop(held);
    if let Some(presence) = presence {
        presence.left(&voice).await;
    }
}

struct Line {
    sender: Arc<RTCRtpSender>,
    idle: Arc<TrackLocalStaticRTP>,
    bound: Option<u64>,
}

struct Joined {
    labels: HashMap<String, String>,
}

#[allow(clippy::too_many_arguments)]
async fn talk(
    voice: &Voice,
    socket: &mut WebSocket,
    tag: &str,
    sdp: String,
    offer: &[Section],
    sat: &mut Sat,
    presence: Option<Arc<Presence>>,
    joined: Joined,
) {
    let (seat, seats) = (sat.seat, &mut sat.seats);
    let Some(me) = seats.borrow().get(seat).cloned().flatten() else {
        return refuse(socket, "server error").await;
    };
    let Some(kinds) = sending_kinds(offer, &joined.labels) else {
        return refuse(socket, "bad offer").await;
    };
    let session = crate::timings::Session::open("webrtc", "call");
    let connecting = Arc::new(crate::timings::Setup::start("webrtc", "call"));
    let dead = Arc::new(Notify::new());
    let linked = Arc::new(AtomicBool::new(false));
    let peer = match voice_peer(voice, tag, dead.clone(), linked.clone(), connecting.clone()).await {
        Ok(peer) => Arc::new(peer),
        Err(e) => {
            log::error!("{tag}: peer setup: {e}");
            return refuse(socket, "server error").await;
        }
    };

    let mut idles = Vec::new();
    let mut video = Video::default();
    let setup = async {
        peer.add_transceiver_from_kind(
            RTPCodecType::Audio,
            Some(RTCRtpTransceiverInit { direction: RTCRtpTransceiverDirection::Recvonly, send_encodings: vec![] }),
        )
        .await?;
        let heard = offer.iter().filter(|s| s.kind == Media::Audio && s.receives && !s.sends).count();
        for i in 1..heard + 1 {
            let idle = Arc::new(TrackLocalStaticRTP::new(opus_voice_capability(), format!("line{i}"), "voice".to_owned()));
            add_line(&peer, idle.clone()).await?;
            idles.push(idle);
        }
        anyhow::Ok(video.add_lines(&peer, offer).await?)
    };
    let video_idles = match setup.await {
        Ok(video_idles) => video_idles,
        Err(e) => {
            log::error!("{tag}: transceivers: {e}");
            let _ = peer.close().await;
            return refuse(socket, "server error").await;
        }
    };

    let mic_mid = offer[0].mid.clone();
    let writer = sat.mic.clone();
    let muted = sat.muted.clone();
    let shown = Shower { kinds: Arc::new(Mutex::new(kinds.clone())), show: me.show.clone(), peer: Arc::downgrade(&peer) };
    let showing = shown.clone();
    let ingest = crate::timings::line("session", "webrtc", "call", crate::timings::Dir::In);
    let delivery = crate::timings::line("session", "webrtc", "call", crate::timings::Dir::Out);
    peer.on_track(Box::new(move |track, _, transceiver| {
        let (ingest, delivery) = (ingest.clone(), delivery.clone());
        let mic = writer.clone();
        let mic_mid = mic_mid.clone();
        let muted = muted.clone();
        let showing = showing.clone();
        tokio::spawn(async move {
            if transceiver.mid().map(|m| m.to_string()) != mic_mid {
                return showing.forward(track, transceiver.mid().map(|m| m.to_string())).await;
            }
            let mut numbering = Numbering::default();
            while let Ok((mut packet, _)) = track.read_rtp().await {
                let size = crate::timings::packet_bytes(packet.payload.len());
                ingest.count(1, size);
                if muted.load(Ordering::SeqCst) {
                    numbering.skip();
                    continue;
                }
                packet.header.sequence_number = numbering.of(packet.header.sequence_number);
                packet.header.extension = false;
                packet.header.extensions.clear();
                if let Ok(written) = mic.write_rtp(&packet).await {
                    crate::timings::delivered(&delivery, written, size);
                }
            }
        });
        Box::pin(async {})
    }));

    let answer = match negotiate(&peer, sdp).await {
        Ok(answer) => answer,
        Err(e) => {
            log::warn!("{tag}: negotiate: {e}");
            let _ = peer.close().await;
            return refuse(socket, "could not negotiate").await;
        }
    };

    let mut lines: Vec<Option<Line>> = (0..offer.len()).map(|_| None).collect();
    for t in peer.get_transceivers().await {
        let Some(mid) = t.mid() else { continue };
        let Some(i) = offer.iter().position(|s| s.mid.as_deref() == Some(mid.as_str())) else { continue };
        if i == 0 || offer[i].kind != Media::Audio || t.direction() != RTCRtpTransceiverDirection::Sendonly {
            continue;
        }
        let sender = t.sender().await;
        let Some(id) = sender.track().await.map(|t| t.id().to_owned()) else { continue };
        let Some(idle) = idles.iter().find(|idle| idle.id() == id) else { continue };
        lines[i] = Some(Line { sender, idle: idle.clone(), bound: None });
    }
    video.collect(&peer, offer, &video_idles).await;
    voice.show(seat, me.id, |s| s.on = on_of(&kinds));

    if send(socket, &serde_json::json!({ "sdp": answer })).await.is_ok() {
        if let Some(presence) = presence {
            presence.answered.store(true, Ordering::SeqCst);
            tokio::spawn(presence.attached(seat, None));
        }
        let mut current = seats.borrow_and_update().clone();
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        let mut heard = tokio::time::Instant::now();
        let mut tell = true;
        let mut frames = Frames::new();
        loop {
            if tell {
                rebind(tag, &mut lines, &current, seat).await;
                let mids = video.rebind(tag, &current, seat).await;
                if send(socket, &seats_event(&current, seat, &mids)).await.is_err() {
                    break;
                }
            }
            tell = true;
            let due = frames.due();
            tokio::select! {
                _ = tokio::time::sleep_until(due.unwrap_or_else(tokio::time::Instant::now)), if due.is_some() => {
                    tell = false;
                    if let Some(state) = frames.release(tokio::time::Instant::now()) {
                        voice.show(seat, me.id, |s| (s.mute, s.deaf) = (state.mute, state.deaf));
                    }
                }
                _ = ping.tick() => {
                    tell = false;
                    if heard.elapsed() > IDLE_LIMIT {
                        log::info!("{tag}: the page went silent, dropping");
                        break;
                    }
                    if !matches!(tokio::time::timeout(SEND_TIMEOUT, socket.send(Message::Ping(Default::default()))).await, Ok(Ok(()))) {
                        break;
                    }
                }
                msg = socket.recv() => match { heard = tokio::time::Instant::now(); msg } {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(Message::Text(text))) => {
                        let mut said = serde_json::from_str::<Said>(&text).unwrap_or_default();
                        match frames.hear(&mut said, heard) {
                            Heard::Take => {}
                            Heard::Hold => {
                                tell = false;
                                continue;
                            }
                            Heard::Close => {
                                log::warn!("{tag}: too many frames");
                                refuse(socket, "too many frames").await;
                                break;
                            }
                        }
                        if let Some(state) = said.state {
                            voice.show(seat, me.id, |s| (s.mute, s.deaf) = (state.mute, state.deaf));
                        }
                        let Some(sdp) = said.sdp else {
                            tell = false;
                            continue;
                        };
                        match renegotiate(tag, &peer, offer, &text, sdp, &shown, &mut video).await {
                            Ok((answer, kinds)) => {
                                voice.show(seat, me.id, |s| s.on = on_of(&kinds));
                                if send(socket, &serde_json::json!({ "sdp": answer })).await.is_err() {
                                    break;
                                }
                            }
                            Err(why) => {
                                refuse(socket, why).await;
                                break;
                            }
                        }
                    }
                    _ => tell = false,
                },
                wake = woken(&sat.kick, &sat.replaced, seats) => match wake {
                    Wake::Kick => {
                        log::info!("{tag}: disconnected by the api");
                        let _ = peer.close().await;
                        refuse(socket, "disconnected").await;
                        break;
                    }
                    Wake::Replaced => {
                        log::info!("{tag}: replaced by a newer join of the same account");
                        let _ = tokio::time::timeout(Duration::from_secs(1), refuse(socket, "replaced")).await;
                        break;
                    }
                    Wake::Seats(false) => break,
                    Wake::Seats(true) => current = seats.borrow_and_update().clone(),
                },
                _ = dead.notified() => {
                    let why = gone_word(linked.load(Ordering::SeqCst), voice.udp_port);
                    session.fail(&why);
                    log::info!("{tag}: peer gone: {why}");
                    refuse(socket, &why).await;
                    break;
                }
            }
        }
    }
    connecting.done(false);
    let _ = peer.close().await;
    drop(session);
}

fn on_of(kinds: &HashMap<String, Kind>) -> [bool; 2] {
    Kind::ALL.map(|k| kinds.values().any(|&v| v == k))
}

async fn renegotiate(
    tag: &str,
    peer: &RTCPeerConnection,
    first: &[Section],
    text: &str,
    sdp: String,
    shown: &Shower,
    video: &mut Video,
) -> Result<(String, HashMap<String, Kind>), &'static str> {
    let offer = check_offer(&sdp).filter(|next| same_audio(first, next) && keeps_lines(&video.offered, next)).ok_or("bad offer")?;
    let have: Vec<&str> = video.lines.iter().map(|l| l.mid.as_str()).collect();
    fresh_video_lines(&have, &offer).ok_or("bad offer")?;
    let kinds = sending_kinds(&offer, &read_labels(text)).ok_or("bad offer")?;
    *shown.kinds.lock().unwrap_or_else(|e| e.into_inner()) = kinds.clone();
    let idles = video.add_lines(peer, &offer).await.map_err(|e| {
        log::error!("{tag}: video transceivers: {e}");
        "server error"
    })?;
    let answer = negotiate(peer, sdp).await.map_err(|e| {
        log::warn!("{tag}: renegotiate: {e}");
        "could not negotiate"
    })?;
    video.collect(peer, &offer, &idles).await;
    Ok((answer, kinds))
}

static STAMPED: AtomicU64 = AtomicU64::new(0);
const STAMP_STEP: u64 = 90 * 100;

fn clock_90k() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64 * 90)
}

#[derive(Default)]
struct Restamp(Option<(u32, u64)>);

impl Restamp {
    fn stamp(&mut self, ts: u32, now: u64, stamped: &AtomicU64) -> u32 {
        let (first, base) = *self.0.get_or_insert_with(|| (ts, now.max(stamped.load(Ordering::Relaxed) + STAMP_STEP)));
        let at = base.saturating_add_signed(ts.wrapping_sub(first) as i32 as i64);
        stamped.fetch_max(at, Ordering::Relaxed);
        at as u32
    }
}

#[derive(Clone)]
struct Shower {
    kinds: Arc<Mutex<HashMap<String, Kind>>>,
    show: Show,
    peer: Weak<RTCPeerConnection>,
}

impl Shower {
    async fn forward(self, track: Arc<TrackRemote>, mid: Option<String>) {
        let kind = mid.and_then(|mid| self.kinds.lock().unwrap_or_else(|e| e.into_inner()).get(&mid).copied());
        let Some(kind) = kind.filter(|_| track.kind() == RTPCodecType::Video) else { return };
        let out = self.show.tracks[kind as usize].clone();
        let key = self.show.keys[kind as usize].clone();
        let (peer, ssrc) = (self.peer.clone(), track.ssrc());
        let asking = tokio::spawn(async move {
            loop {
                key.notified().await;
                let Some(peer) = peer.upgrade() else { break };
                let pli = PictureLossIndication { sender_ssrc: 0, media_ssrc: ssrc };
                let _ = peer.write_rtcp(&[Box::new(pli)]).await;
                drop(peer);
                tokio::time::sleep(KEYFRAME_GAP).await;
            }
        });
        let ingest = crate::timings::line("session", "webrtc", "screen", crate::timings::Dir::In);
        let delivery = crate::timings::line("session", "webrtc", "screen", crate::timings::Dir::Out);
        let mut restamp = Restamp::default();
        while let Ok((mut packet, _)) = track.read_rtp().await {
            packet.header.extension = false;
            packet.header.extensions.clear();
            packet.header.timestamp = restamp.stamp(packet.header.timestamp, clock_90k(), &STAMPED);
            let size = crate::timings::packet_bytes(packet.payload.len());
            ingest.count(1, size);
            if let Ok(written) = out.write_rtp(&packet).await {
                crate::timings::delivered(&delivery, written, size);
            }
        }
        asking.abort();
    }
}

struct Screen {
    mid: String,
    sender: Arc<RTCRtpSender>,
    idle: Arc<TrackLocalStaticRTP>,
    bound: Option<(u64, Kind)>,
    key: Arc<Mutex<Option<Arc<Notify>>>>,
}

#[derive(Default)]
struct Video {
    lines: Vec<Screen>,
    made: usize,
    offered: Vec<Section>,
}

impl Video {
    async fn add_lines(&mut self, peer: &RTCPeerConnection, offer: &[Section]) -> anyhow::Result<Vec<Arc<TrackLocalStaticRTP>>> {
        let have: Vec<&str> = self.lines.iter().map(|l| l.mid.as_str()).collect();
        let Some(new) = fresh_video_lines(&have, offer) else { anyhow::bail!("bad offer") };
        let mut idles = Vec::new();
        for _ in 0..new {
            self.made += 1;
            let idle = Arc::new(TrackLocalStaticRTP::new(vp8_capability(), format!("video{}", self.made), "voice".to_owned()));
            add_line(peer, idle.clone()).await?;
            idles.push(idle);
        }
        Ok(idles)
    }

    async fn collect(&mut self, peer: &RTCPeerConnection, offer: &[Section], idles: &[Arc<TrackLocalStaticRTP>]) {
        self.offered = offer.to_vec();
        for t in peer.get_transceivers().await {
            let Some(mid) = t.mid().map(|m| m.to_string()) else { continue };
            if self.lines.iter().any(|l| l.mid == mid) || !offer.iter().any(|s| s.kind == Media::Video && s.mid.as_deref() == Some(mid.as_str())) {
                continue;
            }
            let sender = t.sender().await;
            let Some(id) = sender.track().await.map(|t| t.id().to_owned()) else { continue };
            let Some(idle) = idles.iter().find(|idle| idle.id() == id) else { continue };
            let key: Arc<Mutex<Option<Arc<Notify>>>> = Arc::default();
            let (reader, bell) = (sender.clone(), key.clone());
            tokio::spawn(async move {
                while let Ok((packets, _)) = reader.read_rtcp().await {
                    let wants = packets.iter().any(|p| {
                        let any = p.as_any();
                        any.downcast_ref::<PictureLossIndication>().is_some() || any.downcast_ref::<FullIntraRequest>().is_some()
                    });
                    if let Some(bell) = wants.then(|| bell.lock().unwrap_or_else(|e| e.into_inner()).clone()).flatten() {
                        bell.notify_one();
                    }
                }
            });
            self.lines.push(Screen { mid, sender, idle: idle.clone(), bound: None, key });
        }
    }

    async fn rebind(&mut self, tag: &str, seats: &[Option<Sitter>], own: usize) -> HashMap<(u64, Kind), String> {
        let wanted: Vec<(u64, Kind, &Show)> = seats
            .iter()
            .enumerate()
            .filter(|&(seat, _)| seat != own)
            .filter_map(|(_, s)| s.as_ref())
            .flat_map(|s| Kind::ALL.into_iter().filter(|&k| s.show.on[k as usize]).map(move |k| (s.id, k, &s.show)))
            .collect();
        for line in &mut self.lines {
            let Some(bound) = line.bound else { continue };
            if wanted.iter().any(|&(id, kind, _)| (id, kind) == bound) {
                continue;
            }
            match line.sender.replace_track(Some(line.idle.clone() as Arc<dyn TrackLocal + Send + Sync>)).await {
                Ok(()) => {
                    line.bound = None;
                    *line.key.lock().unwrap_or_else(|e| e.into_inner()) = None;
                }
                Err(e) => log::warn!("{tag}: video {}: replace track: {e}", line.mid),
            }
        }
        for &(id, kind, show) in &wanted {
            if self.lines.iter().any(|l| l.bound == Some((id, kind))) {
                continue;
            }
            let Some(line) = self.lines.iter_mut().find(|l| l.bound.is_none()) else { break };
            let track = show.tracks[kind as usize].clone();
            match line.sender.replace_track(Some(track as Arc<dyn TrackLocal + Send + Sync>)).await {
                Ok(()) => {
                    line.bound = Some((id, kind));
                    let key = show.keys[kind as usize].clone();
                    key.notify_one();
                    *line.key.lock().unwrap_or_else(|e| e.into_inner()) = Some(key);
                }
                Err(e) => log::warn!("{tag}: video {}: replace track: {e}", line.mid),
            }
        }
        self.lines.iter().filter_map(|l| Some((l.bound?, l.mid.clone()))).collect()
    }
}

async fn add_line(peer: &RTCPeerConnection, idle: Arc<TrackLocalStaticRTP>) -> anyhow::Result<()> {
    let t = peer
        .add_transceiver_from_track(
            idle as Arc<dyn TrackLocal + Send + Sync>,
            Some(RTCRtpTransceiverInit { direction: RTCRtpTransceiverDirection::Sendonly, send_encodings: vec![] }),
        )
        .await?;
    t.sender().await.enable_seq_transformer()?;
    Ok(())
}

fn heard<'a>(sitter: Option<&'a Sitter>, mine: Option<&str>) -> Option<&'a Sitter> {
    sitter.filter(|s| mine.is_none() || s.uid.as_deref() != mine)
}

async fn rebind(tag: &str, lines: &mut [Option<Line>], seats: &[Option<Sitter>], own: usize) {
    let mine = seats.get(own).and_then(Option::as_ref).and_then(|s| s.uid.as_deref());
    for (seat, sitter) in seats.iter().enumerate() {
        if seat == own {
            continue;
        }
        let Some(Some(line)) = lines.get_mut(line_of(seat, own)) else { continue };
        let sitter = heard(sitter.as_ref(), mine);
        let want = sitter.map(|s| s.id);
        if line.bound == want {
            continue;
        }
        let track: Arc<dyn TrackLocal + Send + Sync> = match sitter {
            Some(s) => s.mic.clone(),
            None => line.idle.clone(),
        };
        match line.sender.replace_track(Some(track)).await {
            Ok(()) => line.bound = want,
            Err(e) => log::warn!("{tag}: seat {seat}: replace track: {e}"),
        }
    }
}

fn seats_event(seats: &[Option<Sitter>], own: usize, mids: &HashMap<(u64, Kind), String>) -> serde_json::Value {
    let list: Vec<SeatInfo> = seats
        .iter()
        .enumerate()
        .filter(|&(seat, _)| seat != own)
        .filter_map(|(seat, s)| {
            let s = s.as_ref()?;
            let video = Kind::ALL
                .into_iter()
                .filter(|&k| s.show.on[k as usize])
                .map(|k| Shown { kind: k.word(), mid: mids.get(&(s.id, k)).cloned() })
                .collect();
            Some(SeatInfo { seat, user: &s.user, uid: s.uid.as_deref(), line: line_of(seat, own), mute: s.show.mute, deaf: s.show.deaf, video })
        })
        .collect();
    serde_json::json!({ "event": "seats", "seats": list })
}

async fn negotiate(peer: &RTCPeerConnection, sdp: String) -> anyhow::Result<String> {
    tokio::time::timeout(JOIN_TIMEOUT, async {
        peer.set_remote_description(RTCSessionDescription::offer(sdp)?).await?;
        let answer = peer.create_answer(None).await?;
        let mut gathered = peer.gathering_complete_promise().await;
        peer.set_local_description(answer).await?;
        let _ = gathered.recv().await;
        let local = peer.local_description().await.ok_or_else(|| anyhow::anyhow!("no local description"))?;
        Ok(local.sdp)
    })
    .await
    .map_err(|_| anyhow::anyhow!("negotiation timed out"))?
}

fn gone_word(linked: bool, udp_port: u16) -> String {
    if linked {
        "voice lost its connection".to_owned()
    } else {
        format!("no audio path: nothing reached the voice server over udp {udp_port}, a firewall is closing it")
    }
}

async fn voice_peer(voice: &Voice, tag: &str, dead: Arc<Notify>, linked: Arc<AtomicBool>, setup: Arc<crate::timings::Setup>) -> anyhow::Result<RTCPeerConnection> {
    let (media, registry) = voice_media_setup()?;
    let mut setting = SettingEngine::default();
    setting.set_udp_network(UDPNetwork::Muxed(voice.mux.clone()));
    setting.set_network_types(vec![NetworkType::Udp4]);
    let taken = Arc::new(AtomicBool::new(false));
    setting.set_ip_filter(Box::new(move |ip: IpAddr| {
        ip.is_ipv4() && !ip.is_loopback() && !taken.swap(true, Ordering::SeqCst)
    }));
    setting.set_ice_multicast_dns_mode(MulticastDnsMode::Disabled);
    setting.set_nat_1to1_ips(vec![voice.public_ip.clone()], RTCIceCandidateType::Host);
    setting.set_ice_timeouts(
        Some(Duration::from_secs(5)),
        Some(Duration::from_secs(15)),
        Some(Duration::from_secs(2)),
    );
    let api = APIBuilder::new()
        .with_setting_engine(setting)
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .build();
    let peer = api.new_peer_connection(RTCConfiguration::default()).await?;
    let ice_tag = tag.to_owned();
    peer.on_ice_connection_state_change(Box::new(move |state: RTCIceConnectionState| {
        log::info!("{ice_tag}: ice {state}");
        Box::pin(async {})
    }));
    let pair_tag = tag.to_owned();
    peer.dtls_transport().ice_transport().on_selected_candidate_pair_change(Box::new(move |pair: RTCIceCandidatePair| {
        log::info!("{pair_tag}: ice pair {pair}");
        Box::pin(async {})
    }));
    let tag = tag.to_owned();
    peer.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
        log::info!("{tag}: peer {state}");
        if state == RTCPeerConnectionState::Connected {
            setup.done(true);
            linked.store(true, Ordering::SeqCst);
        }
        if matches!(state, RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed) {
            setup.fail(&format!("peer {state} before it connected"));
            dead.notify_one();
        }
        Box::pin(async {})
    }));
    Ok(peer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_after_another_on_the_same_line_is_stamped_ahead_of_it() {
        let stamped = AtomicU64::new(0);
        let now = 1_000_000_000u64;
        let mut a = Restamp::default();
        assert_eq!(a.stamp(4_000_000_000, now, &stamped), now as u32);
        let last_a = a.stamp(4_000_000_000u32.wrapping_add(900_000), now, &stamped);
        let mut c = Restamp::default();
        let first_c = c.stamp(7, now + 9_000, &stamped);
        assert!(first_c.wrapping_sub(last_a) as i32 > 0, "the next sender on a line starts after the last frame it carried, whatever its own clock says");
        assert_eq!(c.stamp(7 + 3_000, now + 9_000, &stamped), first_c.wrapping_add(3_000), "and keeps its own spacing");
        assert_eq!(c.stamp(4, now, &stamped), first_c.wrapping_sub(3), "a late packet stays behind the ones after it");
        let mut wrapped = Restamp::default();
        let w = wrapped.stamp(u32::MAX - 10, now * 2, &stamped);
        assert_eq!(wrapped.stamp(20, now * 2, &stamped), w.wrapping_add(31), "a sender's clock that wraps carries on");
    }

    fn offer(lines: &[(&str, &str)]) -> String {
        let mut sdp = String::from("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n");
        for (i, (kind, dir)) in lines.iter().enumerate() {
            sdp += &format!("m={kind} 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:{i}\r\na={dir}\r\n");
        }
        sdp
    }

    fn voice_offer(recv: usize) -> String {
        let mut lines = vec![("audio", "sendrecv")];
        lines.extend(std::iter::repeat_n(("audio", "recvonly"), recv));
        offer(&lines)
    }

    fn sitter(user: &str, uid: Option<&str>) -> Sitter {
        let mic = Arc::new(TrackLocalStaticRTP::new(opus_voice_capability(), format!("mic-{user}"), "voice".to_owned()));
        Sitter {
            user: user.to_owned(),
            uid: uid.map(str::to_owned),
            tab: None,
            ip: IpAddr::from([10, 0, 0, 0]),
            presence: None,
            id: 0,
            mic,
            muted: Arc::default(),
            kick: Arc::new(Notify::new()),
            replaced: Arc::new(Notify::new()),
            show: Show::new(0),
        }
    }

    fn room_of(sitters: Vec<Sitter>) -> Room {
        let mut seats = Seats::new();
        for s in sitters {
            seats.take(s);
        }
        Room { seats, tx: watch::Sender::new(Arc::new(Vec::new())) }
    }

    #[test]
    fn a_long_mute_leaves_no_gap_in_the_numbers() {
        let mut numbering = Numbering::default();
        let mut seq: u16 = 60000;
        let mut sent = Vec::new();
        for i in 0..40100u32 {
            if (50..40050).contains(&i) {
                numbering.skip();
            } else {
                sent.push(numbering.of(seq));
            }
            seq = seq.wrapping_add(1);
        }
        assert_eq!(sent.len(), 100);
        assert!(sent.windows(2).all(|w| w[1] == w[0].wrapping_add(1)), "{sent:?}");
        assert_eq!(sent[0], 60000);
    }

    #[test]
    fn a_mute_reaches_every_seat_of_theirs_in_that_server_and_no_other() {
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![sitter("al", Some("u1")), sitter("bo", Some("u2"))]));
        rooms.rooms.insert("g/afk".into(), room_of(vec![sitter("al", Some("u1"))]));
        rooms.rooms.insert("h/lounge".into(), room_of(vec![sitter("al", Some("u1"))]));
        rooms.rooms.insert("g/dev".into(), room_of(vec![sitter("u1", None)]));
        let muted = |rooms: &Rooms, room: &str, seat: usize| rooms.rooms[room].seats.0[seat].as_ref().unwrap().muted.load(Ordering::SeqCst);

        assert_eq!(rooms.moderate("u1", "g", Action::Mute, None), 2);
        assert!(muted(&rooms, "g/lounge", 0) && muted(&rooms, "g/afk", 0));
        assert!(!muted(&rooms, "g/lounge", 1), "not bo");
        assert!(!muted(&rooms, "h/lounge", 0), "not another server");
        assert!(!muted(&rooms, "g/dev", 0), "not a name alone");
        assert_eq!(rooms.moderate("u1", "g", Action::Unmute, None), 2);
        assert!(!muted(&rooms, "g/lounge", 0));
        assert_eq!(rooms.moderate("nobody", "g", Action::Mute, None), 0);
    }

    fn tabbed(user: &str, uid: &str, tab: &str, id: u64) -> Sitter {
        Sitter { tab: Some(tab.to_owned()), id, ..sitter(user, Some(uid)) }
    }

    fn ids(room: &Room) -> Vec<Option<u64>> {
        room.seats.0.iter().map(|s| s.as_ref().map(|s| s.id)).filter(|s| s.is_some()).collect()
    }

    #[tokio::test]
    async fn a_join_takes_every_seat_of_the_account_whatever_the_tab_and_no_one_elses() {
        let mut rooms = Rooms::default();
        let old = tabbed("a", "u1", "t1", 1);
        let bell = old.replaced.clone();
        let second = tabbed("a", "u1", "t2", 2);
        let other_tab = second.replaced.clone();
        let tabless = Sitter { id: 4, ..sitter("a", Some("u1")) };
        let no_tab = tabless.replaced.clone();
        let theirs = tabbed("b", "u2", "t1", 3);
        let quiet = theirs.replaced.clone();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![old, second, theirs, tabless]));
        let seen = rooms.rooms["g/lounge"].tx.subscribe();
        let gone = rooms.replace("u1", "g/lounge");
        assert_eq!(gone.iter().map(|(room, s)| (room.as_str(), s.id)).collect::<Vec<_>>(), [("g/lounge", 1), ("g/lounge", 2), ("g/lounge", 4)]);
        assert_eq!(ids(&rooms.rooms["g/lounge"]), vec![Some(3)], "someone else's same-named tab stays");
        assert!(rooms.rooms["g/lounge"].seats.0[0].is_none(), "the old seat is free for the new join");
        for bell in [bell, other_tab, no_tab] {
            tokio::time::timeout(Duration::from_millis(100), bell.notified()).await.expect("every old socket is told");
        }
        assert!(tokio::time::timeout(Duration::from_millis(50), quiet.notified()).await.is_err(), "someone else is not");
        assert!(!seen.has_changed().unwrap(), "the room the join sits in hears it from the join");
        assert!(rooms.replace("u1", "g/lounge").is_empty());
    }

    #[test]
    fn a_join_leaves_every_other_room_and_server_of_the_account() {
        let api = Api { url: "http://127.0.0.1:9".into(), secret: None, http: reqwest::Client::new() };
        let was = Arc::new(Presence::new(api, 4, "u1".into(), "h".into(), "lounge".into()));
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![tabbed("a", "u1", "t1", 1)]));
        rooms.rooms.insert("g/back".into(), room_of(vec![tabbed("a", "u1", "t2", 2), tabbed("b", "u2", "x", 3)]));
        rooms.rooms.insert("h/lounge".into(), room_of(vec![Sitter { presence: Some(was.clone()), ..tabbed("a", "u1", "t3", 4) }]));
        let mut back = rooms.rooms["g/back"].tx.subscribe();
        let mut left: Vec<u64> = rooms.replace("u1", "g/other").iter().map(|(_, s)| s.id).collect();
        left.sort();
        assert_eq!(left, [1, 2, 4], "another tab, another channel and another server all go");
        assert!(!rooms.rooms.contains_key("g/lounge") && !rooms.rooms.contains_key("h/lounge"), "a room left empty goes");
        assert_eq!(ids(&rooms.rooms["g/back"]), vec![Some(3)]);
        assert!(back.has_changed().unwrap(), "a room it left hears its seats now");
        assert_eq!(back.borrow_and_update().iter().flatten().map(|s| s.id).collect::<Vec<_>>(), vec![3]);
        assert!(was.gone.load(Ordering::SeqCst), "a replaced seat stops telling the api it is attached");
    }

    #[test]
    fn a_full_room_takes_only_someone_already_in_it() {
        let mut rooms = Rooms::default();
        let mut full: Vec<Sitter> = (0..MAX_SEATS as u64 - 1).map(|i| tabbed("x", &format!("o{i}"), "t", i)).collect();
        full.push(tabbed("a", "u1", "t1", 99));
        rooms.rooms.insert("g/lounge".into(), room_of(full));
        rooms.rooms.insert("g/back".into(), room_of(vec![tabbed("c", "u3", "t", 100)]));
        assert!(rooms.fits(Some("u1"), "g/lounge"), "their old seat there is the one they take");
        assert!(!rooms.fits(Some("u3"), "g/lounge"));
        assert!(!rooms.fits(None, "g/lounge"));
        assert!(rooms.fits(Some("u3"), "g/back") && rooms.fits(None, "g/back") && rooms.fits(None, "g/new"));
    }

    async fn bare_voice(api: Api) -> Voice {
        let mux = UDPMuxDefault::new(UDPMuxParams::new(tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap()));
        Voice { public_ip: "127.0.0.1".into(), udp_port: 0, mux, open: false, api, state: Arc::default(), next_id: Arc::default() }
    }

    fn granted(voice: &Voice, uid: &str, server: &str) -> Arc<Presence> {
        let id = voice.next_id.fetch_add(1, Ordering::Relaxed);
        Arc::new(Presence::new(voice.api.clone(), id, uid.into(), server.into(), "lounge".into()))
    }

    fn held(voice: &Voice, n: u8) -> Held {
        voice.hold_ip(IpAddr::from([10, 0, 0, n])).unwrap()
    }

    #[tokio::test]
    async fn one_account_holds_one_seat() {
        let (api, _, bodies) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let (mut h1, mut h2, mut h3, mut h4, mut h5) = (held(&voice, 1), held(&voice, 2), held(&voice, 3), held(&voice, 4), held(&voice, 5));
        let seats = |voice: &Voice| voice.seated().len();

        let first = granted(&voice, "u1", "g");
        let sat1 = voice.sit(&mut h1, "g/lounge", "al", Some(&first), Some("t1"), false).unwrap();
        let other = granted(&voice, "u2", "g");
        voice.sit(&mut h5, "g/lounge", "bo", Some(&other), Some("t1"), false).unwrap();
        let second = granted(&voice, "u1", "g");
        voice.sit(&mut h2, "g/lounge", "al", Some(&second), Some("t2"), false).unwrap();
        assert_eq!(seats(&voice), 2, "a second tab in the same channel takes the first tab's seat");
        tokio::time::timeout(Duration::from_millis(100), sat1.replaced.notified()).await.expect("the first tab's socket is told");
        assert_eq!(*second.took.lock().unwrap(), [first.id]);

        let third = granted(&voice, "u1", "g");
        let sat3 = voice.sit(&mut h3, "g/back", "al", Some(&third), None, false).unwrap();
        assert_eq!(seats(&voice), 2, "another channel of the server, no tab named");
        assert_eq!(*third.took.lock().unwrap(), [second.id, first.id], "the api's field may still be either's");

        let fourth = granted(&voice, "u1", "h");
        voice.sit(&mut h4, "h/lounge", "al", Some(&fourth), Some("t4"), false).unwrap();
        assert_eq!(seats(&voice), 2, "another server");
        tokio::time::timeout(Duration::from_millis(100), sat3.replaced.notified()).await.expect("the seat in the other server is told");
        assert!(fourth.took.lock().unwrap().is_empty(), "another server's field is not this seat's to take");
        assert!(!voice.sits_in("u1", "g") && voice.sits_in("u1", "h") && voice.sits_in("u2", "g"));

        drop((h1, h2));
        first.left(&voice).await;
        second.left(&voice).await;
        drop(h3);
        third.left(&voice).await;
        let said = bodies.lock().unwrap().clone();
        assert_eq!(said.len(), 3, "each seat that left g says so: the api takes only a field that is theirs");
        assert_eq!(said[2], serde_json::json!({ "user_id": "u1", "server": "g", "id": third.id, "took": [second.id, first.id] }));
        assert!(voice.sits_in("u1", "h"), "and the newest seat is still held");
    }

    #[tokio::test]
    async fn a_seat_replaced_in_its_own_server_leaves_the_field_to_the_newer_one() {
        let (api, calls, bodies) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let (mut h1, mut h2) = (held(&voice, 1), held(&voice, 2));
        let old = granted(&voice, "u1", "g");
        voice.sit(&mut h1, "g/lounge", "al", Some(&old), Some("t1"), false).unwrap();
        old.answered.store(true, Ordering::SeqCst);
        old.clone().attached(0, None).await;
        let new = granted(&voice, "u1", "g");
        voice.sit(&mut h2, "g/lounge", "al", Some(&new), Some("t1"), false).unwrap();
        drop(h1);
        old.left(&voice).await;
        assert_eq!(*calls.lock().unwrap(), ["attached"], "the old seat says no left while the newer one sits");
        drop(h2);
        new.left(&voice).await;
        assert_eq!(*calls.lock().unwrap(), ["attached", "left"], "a seat that never got its answer still says left");
        assert_eq!(bodies.lock().unwrap()[1], serde_json::json!({ "user_id": "u1", "server": "g", "id": new.id, "took": [old.id] }));
    }

    #[tokio::test]
    async fn a_beat_attaches_no_seat_before_its_answer_or_after_its_kick() {
        let (api, calls, bodies) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let mut h = held(&voice, 1);
        let p = granted(&voice, "u1", "g");
        let sat = voice.sit(&mut h, "g/lounge", "al", Some(&p), Some("t1"), false).unwrap();
        assert!(voice.presence_of("u1", "g").is_none(), "still negotiating");
        p.answered.store(true, Ordering::SeqCst);
        let (found, seat) = voice.presence_of("u1", "g").expect("answered");
        assert_eq!((found.id, seat), (p.id, sat.seat));
        found.attached(seat, None).await;
        assert_eq!(bodies.lock().unwrap()[0], serde_json::json!({ "user_id": "u1", "server": "g", "channel": "lounge", "seat": sat.seat, "id": p.id, "muted": false }));

        assert_eq!(voice.state.lock().unwrap().moderate("u1", "g", Action::Disconnect, None), 1);
        assert!(voice.presence_of("u1", "g").is_none(), "a kicked seat is not offered to the beat while its socket closes");
        p.clone().attached(sat.seat, Some(tokio::time::Instant::now())).await;
        assert_eq!(*calls.lock().unwrap(), ["attached"], "and attaches no more");
        tokio::time::timeout(Duration::from_millis(100), sat.kick.notified()).await.expect("the socket is told");
    }

    #[tokio::test]
    async fn an_attached_the_api_will_never_take_lets_the_seat_go() {
        for status in [403, 404] {
            let (api, calls, _) = told_api(vec![(status, serde_json::json!({ "error": "join the server first" }))]).await;
            let voice = bare_voice(api).await;
            let mut h = held(&voice, 1);
            let p = granted(&voice, "u1", "g");
            let sat = voice.sit(&mut h, "g/lounge", "al", Some(&p), None, false).unwrap();
            p.answered.store(true, Ordering::SeqCst);
            p.clone().attached(sat.seat, None).await;
            tokio::time::timeout(Duration::from_millis(100), sat.kick.notified()).await.expect("the seat is kicked");
            assert!(p.gone.load(Ordering::SeqCst) && !p.holding_off(), "{status}: gone, not waiting to try again");
            assert!(voice.presence_of("u1", "g").is_none());
            p.clone().attached(sat.seat, Some(tokio::time::Instant::now())).await;
            assert_eq!(*calls.lock().unwrap(), ["attached"]);
        }
        let (api, _, _) = told_api(vec![(403, serde_json::json!({ "error": "bad secret" }))]).await;
        let p = presence(api);
        p.clone().attached(0, None).await;
        assert!(!p.gone.load(Ordering::SeqCst) && p.holding_off(), "a secret that does not match empties no call");
        assert!(tokio::time::timeout(Duration::from_millis(50), p.kick.notified()).await.is_err());
    }

    #[test]
    fn which_refusals_unseat() {
        assert!(unseats(403, Some("join the server first")) && unseats(403, Some("timed out")) && unseats(404, Some("no such channel")) && unseats(404, None));
        assert!(!unseats(403, Some("bad secret")) && !unseats(404, Some("no such route")));
        for transient in [400, 409, 429, 500, 502, 503] {
            assert!(!unseats(transient, Some("join the server first")), "{transient}");
        }
        assert_eq!((server_of("g/lounge"), server_of("g")), ("g", "g"));
    }

    #[test]
    fn a_renamed_channel_keeps_its_room_and_everyone_in_it() {
        let api = Api { url: "http://127.0.0.1:9".into(), secret: None, http: reqwest::Client::new() };
        let presence = Arc::new(Presence::new(api, 7, "u1".into(), "g".into(), "lounge".into()));
        let al = Sitter { presence: Some(presence.clone()), id: 7, ..sitter("al", Some("u1")) };
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![al, tabbed("bo", "u2", "t", 8)]));
        rooms.rooms.insert("h/lounge".into(), room_of(vec![sitter("cy", Some("u3"))]));
        let mut seen = rooms.rooms["g/lounge"].tx.subscribe();
        let order: Order = serde_json::from_str(r#"{"action":"rename","server":"g","channel":"lounge","to":"hall"}"#).unwrap();
        assert_eq!((order.action, order.channel.as_deref(), order.to.as_deref()), (Action::Rename, Some("lounge"), Some("hall")));

        assert_eq!(rooms.rename("g", "lounge", "hall"), 2);
        assert!(!rooms.rooms.contains_key("g/lounge"));
        assert_eq!(ids(&rooms.rooms["g/hall"]), vec![Some(7), Some(8)]);
        assert!(rooms.rooms.contains_key("h/lounge"), "another server's lounge stays");
        assert_eq!(*presence.channel.lock().unwrap(), "hall");
        assert!(!seen.has_changed().unwrap(), "the same room, so its peers keep listening");

        rooms.let_go(0, 7);
        assert_eq!(ids(&rooms.rooms["g/hall"]), vec![Some(8)], "a seat taken before the rename is still let go");
        assert!(seen.has_changed().unwrap());
        rooms.let_go(1, 8);
        assert!(!rooms.rooms.contains_key("g/hall"));
        assert_eq!(rooms.rename("g", "nothing", "x"), 0);
    }

    #[test]
    fn a_rename_onto_a_room_with_seats_leaves_both() {
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/a".into(), room_of(vec![tabbed("al", "u1", "t", 1)]));
        rooms.rooms.insert("g/b".into(), room_of(vec![tabbed("bo", "u2", "t", 2)]));
        assert_eq!(rooms.rename("g", "a", "b"), 0);
        assert_eq!(ids(&rooms.rooms["g/a"]), vec![Some(1)]);
        assert_eq!(ids(&rooms.rooms["g/b"]), vec![Some(2)]);
        rooms.let_go(0, 9);
        assert_eq!(ids(&rooms.rooms["g/a"]), vec![Some(1)], "another sitter's id frees nothing");
    }

    async fn scripted_api(statuses: Vec<u16>) -> (Api, Arc<Mutex<Vec<String>>>) {
        let (api, calls, _) = told_api(statuses.into_iter().map(|status| (status, serde_json::Value::Null)).collect()).await;
        (api, calls)
    }

    type Told = (Api, Arc<Mutex<Vec<String>>>, Arc<Mutex<Vec<serde_json::Value>>>);

    async fn told_api(replies: Vec<(u16, serde_json::Value)>) -> Told {
        let calls: Arc<Mutex<Vec<String>>> = Arc::default();
        let bodies: Arc<Mutex<Vec<serde_json::Value>>> = Arc::default();
        let script = Arc::new(Mutex::new(replies.into_iter()));
        let (seen, said, next) = (calls.clone(), bodies.clone(), script.clone());
        let app = Router::new().route(
            "/api/voice/{what}",
            post(move |axum::extract::Path(what): axum::extract::Path<String>, Json(body): Json<serde_json::Value>| {
                let (seen, said, next) = (seen.clone(), said.clone(), next.clone());
                async move {
                    seen.lock().unwrap().push(what);
                    said.lock().unwrap().push(body);
                    let (status, reply) = next.lock().unwrap().next().unwrap_or((200, serde_json::Value::Null));
                    (StatusCode::from_u16(status).unwrap(), Json(reply))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let api = Api { url, secret: Some(Arc::from("s")), http: reqwest::Client::builder().timeout(API_TIMEOUT).build().unwrap() };
        (api, calls, bodies)
    }

    fn presence(api: Api) -> Arc<Presence> {
        Arc::new(Presence::new(api, 0, "u1".into(), "g".into(), "lounge".into()))
    }

    #[tokio::test]
    async fn an_attached_the_api_did_not_take_is_tried_again() {
        let (api, calls) = scripted_api(vec![503]).await;
        let p = presence(api);
        tokio::time::timeout(Duration::from_secs(5), p.clone().attached(0, None)).await.unwrap();
        assert_eq!(*calls.lock().unwrap(), ["attached", "attached"], "a 503, then again 1s on");
        assert!(p.turn.lock().await.is_some(), "it went through");
        let before = tokio::time::Instant::now() - Duration::from_secs(1);
        p.clone().attached(0, Some(before)).await;
        assert_eq!(calls.lock().unwrap().len(), 2);
        p.clone().attached(0, Some(tokio::time::Instant::now())).await;
        assert_eq!(calls.lock().unwrap().len(), 3);
    }

    #[test]
    fn which_refusals_are_a_rename_under_the_attached() {
        assert!(renamed_under(404, "lounge", "hall"));
        assert!(!renamed_under(404, "lounge", "lounge"), "the name it has now was refused");
        assert!(!renamed_under(403, "lounge", "hall"), "a member who may not talk is let go under any name");
    }

    #[tokio::test]
    async fn an_attached_tried_again_names_the_channel_of_now() {
        let (api, calls, bodies) = told_api(vec![(503, serde_json::Value::Null)]).await;
        let p = presence(api);
        let trying = tokio::spawn(p.clone().attached(0, None));
        tokio::time::sleep(Duration::from_millis(300)).await;
        *p.channel.lock().unwrap() = "hall".into();
        tokio::time::timeout(Duration::from_secs(5), trying).await.unwrap().unwrap();
        assert_eq!(*calls.lock().unwrap(), ["attached", "attached"]);
        let named: Vec<String> = bodies.lock().unwrap().iter().map(|b| b["channel"].as_str().unwrap().to_owned()).collect();
        assert_eq!(named, ["lounge", "hall"], "the retry carries the name the room has by then");
        assert!(!p.gone.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_404_for_a_channel_renamed_since_is_asked_again_by_the_new_name() {
        let slot: Arc<Mutex<Option<Arc<Presence>>>> = Arc::default();
        let named: Arc<Mutex<Vec<String>>> = Arc::default();
        let (seat, seen) = (slot.clone(), named.clone());
        let app = Router::new().route(
            "/api/voice/attached",
            post(move |Json(body): Json<serde_json::Value>| {
                let (seat, seen) = (seat.clone(), seen.clone());
                async move {
                    let channel = body["channel"].as_str().unwrap_or_default().to_owned();
                    seen.lock().unwrap().push(channel.clone());
                    if channel == "hall" {
                        return (StatusCode::OK, Json(serde_json::Value::Null));
                    }
                    if let Some(p) = seat.lock().unwrap().as_ref() {
                        *p.channel.lock().unwrap() = "hall".into();
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "no such channel" })))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let api = Api { url, secret: Some(Arc::from("s")), http: reqwest::Client::builder().timeout(API_TIMEOUT).build().unwrap() };
        let p = presence(api.clone());
        *slot.lock().unwrap() = Some(p.clone());
        tokio::time::timeout(Duration::from_secs(5), p.clone().attached(0, None)).await.unwrap();
        assert_eq!(*named.lock().unwrap(), ["lounge", "hall"], "asked again at once, by the new name");
        assert!(!p.gone.load(Ordering::SeqCst), "nobody is unseated by a rename");
        assert!(p.turn.lock().await.is_some(), "and it went through");
        assert!(tokio::time::timeout(Duration::from_millis(50), p.kick.notified()).await.is_err());

        *slot.lock().unwrap() = None;
        let gone = presence(api);
        *gone.channel.lock().unwrap() = "den".into();
        gone.clone().attached(0, None).await;
        assert_eq!(named.lock().unwrap().last().map(String::as_str), Some("den"));
        assert!(gone.gone.load(Ordering::SeqCst), "a 404 for the name it still has lets the seat go");
    }

    #[tokio::test]
    async fn an_attached_the_api_refused_waits_and_a_seat_let_go_is_not_tried() {
        let (api, calls) = scripted_api(vec![409]).await;
        let p = presence(api.clone());
        p.clone().attached(0, None).await;
        p.clone().attached(0, Some(tokio::time::Instant::now())).await;
        assert_eq!(*calls.lock().unwrap(), ["attached"], "a 4xx that may pass is not asked again right away");
        assert!(!p.gone.load(Ordering::SeqCst), "and the seat is kept");
        *p.refused_until.lock().unwrap() = Some(tokio::time::Instant::now() - Duration::from_millis(1));
        p.clone().attached(0, Some(tokio::time::Instant::now())).await;
        assert_eq!(*calls.lock().unwrap(), ["attached", "attached"], "once the wait is out a beat that misses them attaches again");
        assert!(p.turn.lock().await.is_some(), "and it went through");
        assert_eq!(p.refusals.load(Ordering::SeqCst), 0);
        let (down, calls) = scripted_api(vec![503]).await;
        let p = presence(down);
        let trying = tokio::spawn(p.clone().attached(0, None));
        tokio::time::sleep(Duration::from_millis(200)).await;
        let voice = bare_voice(api).await;
        let t = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(3), p.left(&voice)).await.expect("left does not wait out the retries");
        assert!(t.elapsed() < Duration::from_millis(900), "{:?}", t.elapsed());
        trying.await.unwrap();
        assert_eq!(*calls.lock().unwrap(), ["attached", "left"]);
        p.clone().attached(0, Some(tokio::time::Instant::now())).await;
        assert_eq!(calls.lock().unwrap().len(), 2, "nothing after the seat is let go");
    }

    #[tokio::test]
    async fn a_left_the_api_did_not_take_is_tried_again() {
        let (api, calls, bodies) = told_api(vec![(503, serde_json::Value::Null)]).await;
        let voice = bare_voice(api.clone()).await;
        let p = presence(api);
        tokio::time::timeout(Duration::from_secs(5), p.left(&voice)).await.unwrap();
        assert_eq!(*calls.lock().unwrap(), ["left", "left"], "a 503, then again 1s on");
        let said = bodies.lock().unwrap().clone();
        assert_eq!(said[0], said[1]);

        let (api, calls) = scripted_api(vec![409, 503]).await;
        let voice = bare_voice(api.clone()).await;
        presence(api).left(&voice).await;
        assert_eq!(*calls.lock().unwrap(), ["left"], "a 4xx is the api's answer");
    }

    #[tokio::test]
    async fn a_rejoin_ends_the_tries_of_a_left_that_got_no_answer() {
        let gone = Api { url: "http://127.0.0.1:9".into(), secret: Some(Arc::from("s")), http: reqwest::Client::builder().timeout(API_TIMEOUT).build().unwrap() };
        let (api, calls) = scripted_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let old = Arc::new(Presence::new(gone, voice.next_id.fetch_add(1, Ordering::Relaxed), "u1".into(), "g".into(), "lounge".into()));
        let mut h1 = held(&voice, 1);
        voice.sit(&mut h1, "g/lounge", "al", Some(&old), Some("t1"), false).unwrap();
        drop(h1);
        let leaving = tokio::spawn({
            let (old, voice) = (old.clone(), voice.clone());
            async move { old.left(&voice).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!leaving.is_finished(), "no answer: it waits to try again");
        let mut h2 = held(&voice, 2);
        let new = granted(&voice, "u1", "g");
        voice.sit(&mut h2, "g/lounge", "al", Some(&new), Some("t1"), false).unwrap();
        tokio::time::timeout(Duration::from_secs(3), leaving).await.expect("a rejoin ends the tries").unwrap();
        assert!(calls.lock().unwrap().is_empty() && voice.sits_in("u1", "g"));
    }

    #[tokio::test]
    async fn a_rejoin_from_a_full_address_takes_its_own_seat_and_no_one_else_gets_a_fifth() {
        let (api, _, _) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let ip = IpAddr::from([10, 0, 0, 9]);
        let count = |voice: &Voice| voice.state.lock().unwrap().per_ip.get(&ip).copied().unwrap_or(0);
        let mut helds = Vec::new();
        for i in 0..MAX_PEERS_PER_IP {
            let mut h = voice.hold_ip(ip).unwrap();
            assert!(voice.within_cap(&h, Some(&format!("u{i}"))));
            let p = granted(&voice, &format!("u{i}"), "g");
            voice.sit(&mut h, &format!("g/lounge{}", i / MAX_SEATS), "x", Some(&p), Some("t"), false).unwrap();
            helds.push(h);
        }
        assert!(MAX_PEERS_PER_IP >= 64, "a house, a dorm or a carrier nat fills more than one room");
        let mut elsewhere = held(&voice, 1);
        let far = granted(&voice, "z9", "g");
        voice.sit(&mut elsewhere, "g/lounge", "y", Some(&far), Some("t"), false).unwrap();

        let fifth = voice.hold_ip(ip).expect("one join is let in to be looked at");
        assert!(voice.hold_ip(ip).is_none(), "and only one");
        assert!(!voice.within_cap(&fifth, Some("z7")), "one account past the cap is refused");
        assert!(!voice.within_cap(&fifth, None), "so is a join with no account");
        assert!(!voice.within_cap(&fifth, Some("z9")), "a seat held from another address frees nothing here");
        drop(fifth);
        assert_eq!(count(&voice), MAX_PEERS_PER_IP);

        let mut again = voice.hold_ip(ip).unwrap();
        assert!(voice.within_cap(&again, Some("u0")), "a rejoin is not refused by the seat it replaces");
        let p = granted(&voice, "u0", "g");
        voice.sit(&mut again, "g/lounge0", "x", Some(&p), Some("t"), false).unwrap();
        assert!(voice.hold_ip(ip).is_none(), "nobody else gets in while the old socket closes");
        helds.remove(0);
        assert_eq!(count(&voice), MAX_PEERS_PER_IP);
        assert_eq!(voice.seated().len(), MAX_PEERS_PER_IP + 1);
        let sixth = voice.hold_ip(ip).unwrap();
        assert!(!voice.within_cap(&sixth, Some("z7")), "the cap is as it was once the old seat is gone");
    }

    #[tokio::test]
    async fn an_attached_says_whether_the_seat_is_muted() {
        let (api, _, bodies) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let mut h = held(&voice, 1);
        let p = granted(&voice, "u1", "g");
        let sat = voice.sit(&mut h, "g/lounge", "al", Some(&p), Some("t1"), true).unwrap();
        assert!(sat.muted.load(Ordering::SeqCst));
        p.clone().attached(sat.seat, None).await;
        assert_eq!(bodies.lock().unwrap()[0]["muted"], true, "a seat the redeem muted");
        assert_eq!(voice.state.lock().unwrap().moderate("u1", "g", Action::Unmute, None), 1);
        assert!(!sat.muted.load(Ordering::SeqCst));
        p.clone().attached(sat.seat, None).await;
        assert_eq!(bodies.lock().unwrap()[1]["muted"], false, "a moderator's unmute is the seat's word from then on");
    }

    #[test]
    fn a_refusal_waits_longer_each_time_up_to_five_minutes() {
        let secs: Vec<u64> = (1..=7).map(|n| refused_wait(n).as_secs()).collect();
        assert_eq!(secs, [15, 30, 60, 120, 240, 300, 300]);
        assert_eq!(refused_wait(u32::MAX), REFUSED_MAX);
    }

    #[tokio::test]
    async fn a_disconnect_is_heard_even_before_the_socket_waits_for_it() {
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![sitter("al", Some("u1"))]));
        let kick = rooms.rooms["g/lounge"].seats.0[0].as_ref().unwrap().kick.clone();
        assert_eq!(rooms.moderate("u1", "g", Action::Disconnect, None), 1);
        tokio::time::timeout(Duration::from_millis(100), kick.notified()).await.expect("the disconnect was kept for the socket");
    }

    #[tokio::test]
    async fn a_disconnect_with_no_server_reaches_every_room_of_theirs() {
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![tabbed("al", "u1", "t1", 1), tabbed("bo", "u2", "t9", 2)]));
        rooms.rooms.insert("h/lounge".into(), room_of(vec![tabbed("al", "u1", "t2", 3)]));
        rooms.rooms.insert("dm--a--b/call".into(), room_of(vec![tabbed("al", "u1", "t3", 4)]));
        let kick = |rooms: &Rooms, room: &str, seat: usize| rooms.rooms[room].seats.0[seat].as_ref().unwrap().kick.clone();
        let theirs = [kick(&rooms, "g/lounge", 0), kick(&rooms, "h/lounge", 0), kick(&rooms, "dm--a--b/call", 0)];
        let others = kick(&rooms, "g/lounge", 1);

        for action in [Action::Mute, Action::Unmute, Action::Count, Action::Rename] {
            assert_eq!(rooms.moderate("u1", "", action, None), 0, "{action:?} with no server touches nothing, as before");
        }
        assert!(!rooms.rooms["g/lounge"].seats.0[0].as_ref().unwrap().muted.load(Ordering::SeqCst));
        assert_eq!(rooms.moderate("u9", "", Action::Disconnect, None), 0);
        assert_eq!(rooms.moderate("u1", "", Action::Disconnect, None), 3, "a seat in every server, the api's field or none");
        for kick in theirs {
            tokio::time::timeout(Duration::from_millis(100), kick.notified()).await.expect("every socket of theirs is told");
        }
        assert!(tokio::time::timeout(Duration::from_millis(50), others.notified()).await.is_err(), "nobody else is");
        let o: Order = serde_json::from_str(r#"{"action":"disconnect","user_id":"u1","server":""}"#).unwrap();
        assert_eq!((o.action, o.server.as_str()), (Action::Disconnect, ""));
        let o: Order = serde_json::from_str(r#"{"action":"disconnect","user_id":"u1"}"#).unwrap();
        assert_eq!(o.server, "");
    }

    #[tokio::test]
    async fn a_seat_replaced_alone_in_its_room_is_told_replaced_not_just_dropped() {
        for _ in 0..64 {
            let mut rooms = Rooms::default();
            let old = tabbed("a", "u1", "t1", 1);
            let (kick, replaced) = (old.kick.clone(), old.replaced.clone());
            rooms.rooms.insert("g/lounge".into(), room_of(vec![old]));
            let mut seats = rooms.rooms["g/lounge"].tx.subscribe();
            assert_eq!(rooms.replace("u1", "h/hall").len(), 1);
            assert!(!rooms.rooms.contains_key("g/lounge"), "the room went with its last seat");
            assert!(seats.has_changed().is_err(), "and its seats are closed, which alone would end the socket with no word");
            assert_eq!(woken(&kick, &replaced, &mut seats).await, Wake::Replaced);
            assert_eq!(woken(&kick, &replaced, &mut seats).await, Wake::Seats(false), "told once");
        }
        let mut rooms = Rooms::default();
        let old = tabbed("a", "u1", "t1", 1);
        let (kick, replaced) = (old.kick.clone(), old.replaced.clone());
        rooms.rooms.insert("g/lounge".into(), room_of(vec![old]));
        let mut seats = rooms.rooms["g/lounge"].tx.subscribe();
        rooms.rooms["g/lounge"].tx.send_replace(Arc::new(Vec::new()));
        assert_eq!(woken(&kick, &replaced, &mut seats).await, Wake::Seats(true));
        seats.borrow_and_update();
        rooms.moderate("u1", "g", Action::Disconnect, None);
        replaced.notify_one();
        assert_eq!(woken(&kick, &replaced, &mut seats).await, Wake::Kick, "a disconnect is said before anything else");
    }

    #[tokio::test]
    async fn a_beat_names_each_seat() {
        let (api, _, _) = told_api(Vec::new()).await;
        let voice = bare_voice(api).await;
        let mut h = held(&voice, 1);
        let p = granted(&voice, "u1", "g");
        voice.sit(&mut h, "g/lounge", "al", Some(&p), Some("t1"), false).unwrap();
        assert_eq!(voice.seated(), [serde_json::json!({ "user_id": "u1", "server": "g", "id": p.id })]);
    }

    #[test]
    fn an_order_reads() {
        let o: Order = serde_json::from_str(r#"{"action":"disconnect","user_id":"u1","server":"g"}"#).unwrap();
        assert_eq!((o.action, o.user_id.as_str(), o.server.as_str()), (Action::Disconnect, "u1", "g"));
        assert!(serde_json::from_str::<Order>(r#"{"action":"ban","user_id":"u1","server":"g"}"#).is_err());
        let r: Redeemed = serde_json::from_str(r#"{"user_id":"u","name":"al","server":"g","channel":"lounge"}"#).unwrap();
        assert!(!r.muted, "an older api says nothing: not muted");
        let r: Redeemed = serde_json::from_str(r#"{"user_id":"u","name":"al","server":"g","channel":"lounge","muted":true}"#).unwrap();
        assert!(r.muted);
        assert_eq!(r.tab, None, "an older api names no tab");
        let r: Redeemed = serde_json::from_str(r#"{"user_id":"u","name":"al","server":"g","channel":"lounge","tab":"t1"}"#).unwrap();
        assert_eq!(r.tab.as_deref(), Some("t1"));
        let o: Order = serde_json::from_str(r#"{"action":"count","user_id":"u1","server":"g","tab":"t1"}"#).unwrap();
        assert_eq!((o.action, o.tab.as_deref()), (Action::Count, Some("t1")));
    }

    #[test]
    fn a_count_leaves_out_the_asking_tab_and_touches_nothing() {
        let mut rooms = Rooms::default();
        rooms.rooms.insert("g/lounge".into(), room_of(vec![tabbed("al", "u1", "t1", 1), tabbed("bo", "u2", "t9", 2)]));
        rooms.rooms.insert("g/afk".into(), room_of(vec![tabbed("al", "u1", "t2", 3)]));
        rooms.rooms.insert("h/lounge".into(), room_of(vec![tabbed("al", "u1", "t3", 4)]));
        assert_eq!(rooms.moderate("u1", "g", Action::Count, None), 2, "both tabs in g");
        assert_eq!(rooms.moderate("u1", "g", Action::Count, Some("t1")), 1, "t1 asks: its own seat is not another call, t2's is");
        assert_eq!(rooms.moderate("u1", "g", Action::Count, Some("t2")), 1);
        assert_eq!(rooms.moderate("u1", "g", Action::Count, Some("t3")), 2);
        assert_eq!(rooms.moderate("u1", "h", Action::Count, Some("t3")), 0, "a voice server that holds only this tab's seat");
        assert_eq!(rooms.moderate("u9", "g", Action::Count, None), 0, "a voice server that never saw them (restarted)");
        assert!(!rooms.rooms["g/lounge"].seats.0[0].as_ref().unwrap().muted.load(Ordering::SeqCst));
    }

    #[test]
    fn the_internal_gate() {
        let mut h = HeaderMap::new();
        assert_eq!(inside(&h, Some("s3cret")), Err(StatusCode::FORBIDDEN));
        h.insert("x-voice-secret", "nope".parse().unwrap());
        assert_eq!(inside(&h, Some("s3cret")), Err(StatusCode::FORBIDDEN));
        h.insert("x-voice-secret", "s3cret".parse().unwrap());
        assert_eq!(inside(&h, Some("s3cret")), Ok(()));
        assert_eq!(inside(&h, None), Err(StatusCode::SERVICE_UNAVAILABLE));
        h.insert("x-forwarded-for", "1.2.3.4".parse().unwrap());
        assert_eq!(inside(&h, Some("s3cret")), Err(StatusCode::NOT_FOUND));
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "abcd") && !same("", "a"));
    }

    #[test]
    fn seats_go_lowest_free_first() {
        let mut seats = Seats::new();
        assert_eq!(seats.take("a"), Some(0));
        assert_eq!(seats.take("b"), Some(1));
        assert_eq!(seats.take("c"), Some(2));
        assert_eq!(seats.free(1), Some("b"));
        assert_eq!(seats.take("d"), Some(1));
        assert_eq!(seats.take("e"), Some(3));
        assert_eq!(seats.free(0), Some("a"));
        assert_eq!(seats.free(0), None);
        assert_eq!(seats.take("f"), Some(0));
        assert_eq!(seats.taken(), 4);
    }

    #[test]
    fn full_at_sixteen() {
        let mut seats = Seats::new();
        for i in 0..16 {
            assert_eq!(seats.take(i), Some(i));
        }
        assert_eq!(seats.take(16), None);
        assert_eq!(seats.free(9), Some(9));
        assert_eq!(seats.take(17), Some(9));
        assert_eq!(seats.take(18), None);
    }

    #[test]
    fn no_one_hears_their_own_accounts_other_seats() {
        let other_device = sitter("al", Some("u1"));
        let someone = sitter("bo", Some("u2"));
        let guest = sitter("al", None);
        assert!(heard(Some(&other_device), Some("u1")).is_none());
        assert_eq!(heard(Some(&someone), Some("u1")).map(|s| s.user.as_str()), Some("bo"));
        assert_eq!(heard(Some(&guest), Some("u1")).map(|s| s.user.as_str()), Some("al"));
        assert_eq!(heard(Some(&other_device), None).map(|s| s.user.as_str()), Some("al"));
        assert!(heard(None, Some("u1")).is_none());
    }

    #[test]
    fn own_seat_has_no_line() {
        assert_eq!((1..16).map(|s| line_of(s, 0)).collect::<Vec<_>>(), (1..16).collect::<Vec<_>>());
        assert_eq!(line_of(0, 3), 1);
        assert_eq!(line_of(2, 3), 3);
        assert_eq!(line_of(4, 3), 4);
        assert_eq!(line_of(14, 15), 15);
    }

    #[test]
    fn good_offers() {
        assert_eq!(check_offer(&voice_offer(15)).map(|s| s.len()), Some(16));
        assert_eq!(check_offer(&voice_offer(0)).map(|s| s.len()), Some(1));
        assert!(check_offer(&offer(&[("audio", "sendonly"), ("audio", "recvonly")])).is_some());
    }

    #[test]
    fn video_offers() {
        let mut lines = vec![("audio", "sendrecv")];
        lines.extend(std::iter::repeat_n(("audio", "recvonly"), 15));
        lines.extend([("video", "sendonly"), ("video", "sendonly")]);
        lines.extend(std::iter::repeat_n(("video", "recvonly"), 30));
        let sections = check_offer(&offer(&lines)).expect("a full video offer");
        assert_eq!(sections.iter().filter(|s| s.kind == Media::Video).count(), 32);
        assert!(check_offer(&offer(&[("audio", "sendrecv"), ("video", "inactive"), ("video", "sendonly"), ("video", "sendonly")])).is_some());
    }

    #[test]
    fn what_a_page_sends_is_named() {
        let sections = check_offer(&offer(&[("audio", "sendrecv"), ("video", "sendonly"), ("video", "sendonly"), ("video", "recvonly")])).unwrap();
        let labels = |v: serde_json::Value| read_labels(&serde_json::json!({ "sdp": "x", "video": v }).to_string());
        let kinds = sending_kinds(&sections, &labels(serde_json::json!({ "1": "camera", "2": "screen", "3": "camera" }))).unwrap();
        assert_eq!(kinds, HashMap::from([("1".to_owned(), Kind::Camera), ("2".to_owned(), Kind::Screen)]));
        assert_eq!(on_of(&kinds), [true, true]);
        assert!(sending_kinds(&sections, &labels(serde_json::json!({ "1": "camera" }))).is_none());
        assert!(sending_kinds(&sections, &labels(serde_json::json!({ "1": "camera", "2": "face" }))).is_none());
        assert!(sending_kinds(&sections, &labels(serde_json::json!({ "1": "camera", "2": "camera" }))).is_none());
        let audio = check_offer(&voice_offer(15)).unwrap();
        assert_eq!(sending_kinds(&audio, &read_labels(r#"{"role":"voice","sdp":"x"}"#)), Some(HashMap::new()));
        assert_eq!(on_of(&HashMap::new()), [false, false]);
    }

    #[test]
    fn a_later_offer_keeps_the_audio() {
        let first = check_offer(&voice_offer(3)).unwrap();
        let mut lines = vec![("audio", "sendrecv"), ("audio", "recvonly"), ("audio", "recvonly"), ("audio", "recvonly"), ("video", "sendonly")];
        assert!(same_audio(&first, &check_offer(&offer(&lines)).unwrap()));
        lines.push(("audio", "recvonly"));
        assert!(!same_audio(&first, &check_offer(&offer(&lines)).unwrap()));
        assert!(!same_audio(&first, &check_offer(&voice_offer(2)).unwrap()));
    }

    #[test]
    fn a_later_offer_keeps_every_line_it_had() {
        let lines = |extra: &[(&'static str, &'static str)]| {
            let mut lines = vec![("audio", "sendrecv"), ("audio", "recvonly")];
            lines.extend_from_slice(extra);
            check_offer(&offer(&lines)).unwrap()
        };
        let join = lines(&[]);
        let camera = lines(&[("video", "sendonly")]);
        assert!(keeps_lines(&join, &join));
        assert!(keeps_lines(&join, &camera));
        let off = lines(&[("video", "inactive")]);
        assert!(keeps_lines(&camera, &off));
        let seeing = lines(&[("video", "inactive"), ("video", "recvonly"), ("video", "recvonly")]);
        assert!(keeps_lines(&off, &seeing));
        let screen = lines(&[("video", "sendonly"), ("video", "recvonly"), ("video", "recvonly"), ("video", "sendonly")]);
        assert!(keeps_lines(&seeing, &screen));
        assert!(!keeps_lines(&screen, &seeing));
        assert!(!keeps_lines(&camera, &join));
        let renamed = |mid: &str| {
            let mut next = lines(&[("video", "recvonly"), ("video", "recvonly")]);
            next[3].mid = Some(mid.to_owned());
            next
        };
        assert!(keeps_lines(&renamed("3"), &renamed("3")));
        assert!(!keeps_lines(&renamed("3"), &renamed("k-1")));
        let mut swapped = lines(&[("video", "recvonly"), ("video", "recvonly")]);
        swapped.swap(2, 3);
        assert!(!keeps_lines(&renamed("3"), &swapped));
        let mut other = lines(&[("video", "recvonly")]);
        other[2].kind = Media::Audio;
        assert!(!keeps_lines(&lines(&[("video", "recvonly")]), &other));
    }

    #[test]
    fn video_lines_stop_at_the_cap() {
        let seeing = |n: usize| {
            let mut lines = vec![("audio", "sendrecv"), ("video", "sendonly"), ("video", "inactive")];
            lines.extend(std::iter::repeat_n(("video", "recvonly"), n));
            check_offer(&offer(&lines)).unwrap()
        };
        assert_eq!(fresh_video_lines(&[], &seeing(0)), Some(0));
        assert_eq!(fresh_video_lines(&[], &seeing(30)), Some(30));
        assert_eq!(fresh_video_lines(&["3", "4"], &seeing(3)), Some(1));
        let full: Vec<String> = (0..MAX_VIDEO_LINES).map(|i| format!("old{i}")).collect();
        let full: Vec<&str> = full.iter().map(String::as_str).collect();
        assert_eq!(fresh_video_lines(&full, &seeing(0)), Some(0));
        assert_eq!(fresh_video_lines(&full, &seeing(1)), None);
        assert_eq!(fresh_video_lines(&full[..MAX_VIDEO_LINES - 2], &seeing(2)), Some(2));
        assert_eq!(fresh_video_lines(&full[..MAX_VIDEO_LINES - 2], &seeing(3)), None);
    }

    #[test]
    fn a_socket_has_a_frame_budget() {
        let start = tokio::time::Instant::now();
        let mut budget = Budget::new(3);
        assert!((0..3).all(|i| budget.take(start + Duration::from_secs(i))));
        assert!(!budget.take(start + Duration::from_secs(3)));
        assert!(!budget.take(start + FRAME_WINDOW - Duration::from_millis(1)));
        assert!(budget.take(start + FRAME_WINDOW));
        assert!(!budget.take(start + FRAME_WINDOW));
        assert!(budget.take(start + FRAME_WINDOW + Duration::from_secs(1)));
        assert!(budget.take(start + FRAME_WINDOW + Duration::from_secs(2)));
        assert!(!budget.take(start + FRAME_WINDOW + Duration::from_secs(2)));
        let mut page = Budget::new(MAX_STATE_FRAMES);
        assert!((0..1000u32).all(|i| page.take(start + Duration::from_millis(400) * i)));
        let mut seeing = Budget::new(MAX_SDP_FRAMES);
        assert!((0..MAX_VIDEO_LINES + 4).all(|_| seeing.take(start)));
    }

    #[test]
    fn a_state_frame_over_budget_is_held_and_an_offer_over_budget_closes() {
        let start = tokio::time::Instant::now();
        let state = |mute: bool, deaf: bool| Said { sdp: None, state: Some(SelfState { mute, deaf }) };
        let offer = || Said { sdp: Some("v=0".into()), state: None };
        let mut frames = Frames::new();
        assert!((0..MAX_STATE_FRAMES).all(|i| frames.hear(&mut state(i % 2 == 0, false), start) == Heard::Take));
        assert_eq!(frames.due(), None);
        assert_eq!(frames.hear(&mut state(true, false), start + Duration::from_secs(1)), Heard::Hold);
        assert_eq!(frames.hear(&mut Said::default(), start + Duration::from_secs(2)), Heard::Hold);
        assert_eq!(frames.held, Some(SelfState { mute: true, deaf: false }), "a frame with no state holds nothing");
        assert_eq!(frames.hear(&mut state(false, false), start + Duration::from_secs(3)), Heard::Hold);
        assert_eq!(frames.hear(&mut state(false, true), start + Duration::from_secs(4)), Heard::Hold);
        assert_eq!(frames.held, Some(SelfState { mute: false, deaf: true }), "the latest one is the one kept");
        assert_eq!(frames.due(), Some(start + FRAME_WINDOW));
        assert_eq!(frames.release(start + FRAME_WINDOW - Duration::from_millis(1)), None);
        assert_eq!(frames.release(start + FRAME_WINDOW), Some(SelfState { mute: false, deaf: true }));
        assert_eq!((frames.due(), frames.release(start + FRAME_WINDOW)), (None, None));
        assert_eq!(frames.hear(&mut state(true, false), start + FRAME_WINDOW), Heard::Take);

        let mut frames = Frames::new();
        assert!((0..MAX_STATE_FRAMES).all(|_| frames.hear(&mut state(true, false), start) == Heard::Take));
        assert_eq!(frames.hear(&mut state(false, false), start), Heard::Hold);
        assert!((0..MAX_SDP_FRAMES).all(|_| frames.hear(&mut offer(), start) == Heard::Take), "offers have their own budget");
        assert_eq!(frames.hear(&mut offer(), start), Heard::Close);
        assert!(frames.held.is_some());
        let mut both = Said { sdp: Some("v=0".into()), state: Some(SelfState { mute: true, deaf: true }) };
        assert_eq!(frames.hear(&mut both, start + FRAME_WINDOW), Heard::Take);
        assert_eq!((both.state.is_some(), frames.due()), (true, None), "a newer state that got through drops the held one");
    }

    fn seated(user: &str, id: u64, on: [bool; 2]) -> Sitter {
        let mic = Arc::new(TrackLocalStaticRTP::new(opus_voice_capability(), format!("mic{id}"), "voice".to_owned()));
        let mut show = Show::new(id);
        show.on = on;
        Sitter { show, id, mic, ..sitter(user, None) }
    }

    #[test]
    fn the_seats_frame_says_what_each_shows() {
        let seats = vec![Some(seated("a", 1, [true, false])), Some(seated("b", 2, [true, true])), None, Some(seated("c", 3, [false, false]))];
        let mids = HashMap::from([((2, Kind::Camera), "20".to_owned())]);
        let frame = seats_event(&seats, 0, &mids);
        assert_eq!(
            frame,
            serde_json::json!({ "event": "seats", "seats": [
                { "seat": 1, "user": "b", "line": 1, "mute": false, "deaf": false, "video": [{ "kind": "camera", "mid": "20" }, { "kind": "screen", "mid": null }] },
                { "seat": 3, "user": "c", "line": 3, "mute": false, "deaf": false, "video": [] },
            ] })
        );
    }

    #[test]
    fn the_seats_frame_carries_each_uid() {
        let named = |user: &str, uid: &str, id: u64| Sitter { uid: Some(uid.to_owned()), ..seated(user, id, [false, false]) };
        let seats = vec![Some(named("a", "ua", 1)), Some(named("b", "ub", 2)), Some(seated("c", 3, [false, false]))];
        let frame = seats_event(&seats, 0, &HashMap::new());
        assert_eq!(
            frame,
            serde_json::json!({ "event": "seats", "seats": [
                { "seat": 1, "user": "b", "uid": "ub", "line": 1, "mute": false, "deaf": false, "video": [] },
                { "seat": 2, "user": "c", "line": 2, "mute": false, "deaf": false, "video": [] },
            ] })
        );
    }

    #[test]
    fn bad_offers() {
        assert!(check_offer(&voice_offer(16)).is_none());
        assert!(check_offer(&offer(&[("video", "sendrecv")])).is_none());
        assert!(check_offer(&offer(&[("video", "sendonly"), ("audio", "sendrecv")])).is_none());
        assert!(check_offer(&offer(&[("audio", "sendrecv"), ("application", "sendrecv")])).is_none());
        let mut lines = vec![("audio", "sendrecv")];
        lines.extend(std::iter::repeat_n(("video", "sendonly"), 3));
        assert!(check_offer(&offer(&lines)).is_none());
        let mut lines = vec![("audio", "sendrecv")];
        lines.extend(std::iter::repeat_n(("video", "recvonly"), 33));
        assert!(check_offer(&offer(&lines)).is_none());
        assert!(check_offer(&offer(&[("audio", "recvonly"), ("audio", "recvonly")])).is_none());
        assert!(check_offer(&offer(&[("audio", "inactive")])).is_none());
        assert!(check_offer("v=0\r\n").is_none());
        assert!(check_offer("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n").is_none());
        let big = voice_offer(1) + &"a=x\r\n".repeat(MAX_SDP_BYTES / 5);
        assert!(check_offer(&big).is_none());
    }

    fn browser_offer(candidates: impl Fn(usize) -> usize) -> String {
        let audio = "a=rtpmap:111 opus/48000/2\r\na=rtcp-fb:111 transport-cc\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n".repeat(10);
        let video = "a=rtpmap:96 VP8/90000\r\na=rtcp-fb:96 nack pli\r\na=rtcp-fb:96 transport-cc\r\na=rtcp-fb:96 ccm fir\r\n".repeat(10);
        let lines = MAX_MEDIA_LINES + MAX_VIDEO_LINES;
        let mids = (0..lines).map(|i| i.to_string()).collect::<Vec<_>>().join(" ");
        let mut sdp = format!("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE {mids}\r\n");
        for i in 0..lines {
            let (kind, pt, body) = if i < MAX_MEDIA_LINES { ("audio", 111, &audio) } else { ("video", 96, &video) };
            let dir = if i == 0 { "sendrecv" } else { "recvonly" };
            sdp += &format!("m={kind} 9 UDP/TLS/RTP/SAVPF {pt}\r\nc=IN IP4 0.0.0.0\r\na=mid:{i}\r\na={dir}\r\n{body}");
            for c in 0..candidates(i) {
                sdp += &format!("a=candidate:4034045772 1 udp 2122197247 2001:db8:4b2c:1d00:58f1:{c:x}:9c2e:1a07 {} typ host generation 0 network-id 2 network-cost 10\r\n", 50000 + c);
            }
        }
        sdp
    }

    #[test]
    fn a_phones_offer_fits_once_trimmed() {
        let phone = browser_offer(|_| 24);
        assert!(phone.len() > MAX_SDP_BYTES, "{}", phone.len());
        assert!(check_offer(&phone).is_none());
        let trimmed = browser_offer(|i| if i == 0 { 24 } else { 0 });
        assert!(trimmed.len() < MAX_SDP_BYTES / 2, "{}", trimmed.len());
        assert_eq!(check_offer(&trimmed).map(|s| s.len()), Some(MAX_MEDIA_LINES + MAX_VIDEO_LINES));
    }

    const GRANT: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn frame(v: serde_json::Value) -> String {
        v.to_string()
    }

    #[test]
    fn a_grant_frame() {
        let granted = frame(serde_json::json!({ "role": "voice", "grant": GRANT, "sdp": "x" }));
        assert_eq!(read_join(&granted, false, true), Ok((Claim::Grant(GRANT.into()), "x".into())));
        assert_eq!(read_join(&granted, true, true), Ok((Claim::Grant(GRANT.into()), "x".into())));
        let both = frame(serde_json::json!({ "role": "voice", "grant": GRANT, "room": "a/b", "user": "c", "sdp": "x" }));
        assert_eq!(read_join(&both, true, true), Ok((Claim::Grant(GRANT.into()), "x".into())));
        assert_eq!(read_join(&granted, true, false), Err("voice is not open"));
        for bad in ["", "abc", &GRANT[1..], &format!("{GRANT}0"), &GRANT.replace('a', "g")] {
            let f = frame(serde_json::json!({ "role": "voice", "grant": bad, "sdp": "x" }));
            assert_eq!(read_join(&f, true, true), Err("bad grant"), "{bad:?}");
        }
    }

    #[test]
    fn the_dev_open_frame() {
        let old = frame(serde_json::json!({ "role": "voice", "room": "spike/lounge", "user": "a", "sdp": "x" }));
        let open = Claim::Open { room: "spike/lounge".into(), user: "a".into() };
        assert_eq!(read_join(&old, true, false), Ok((open, "x".into())));
        assert_eq!(read_join(&old, false, true), Err("bad grant"));
        let bad_room = frame(serde_json::json!({ "role": "voice", "room": "Spike", "user": "a", "sdp": "x" }));
        assert_eq!(read_join(&bad_room, true, false), Err("bad join"));
        let no_user = frame(serde_json::json!({ "role": "voice", "room": "spike/lounge", "sdp": "x" }));
        assert_eq!(read_join(&no_user, true, false), Err("bad join"));
    }

    #[test]
    fn frames_that_are_not_joins() {
        assert_eq!(read_join("nope", true, true), Err("bad json"));
        assert_eq!(read_join(&frame(serde_json::json!({ "role": "voice", "grant": GRANT })), true, true), Err("bad json"));
        let watch = frame(serde_json::json!({ "role": "watch", "grant": GRANT, "sdp": "x" }));
        assert_eq!(read_join(&watch, true, true), Err("bad join"));
    }

    #[test]
    fn why_a_peer_went() {
        assert_eq!(gone_word(true, 7883), "voice lost its connection");
        assert!(gone_word(false, 7883).contains("udp 7883"));
    }

    #[test]
    fn rooms_and_users() {
        assert!(valid_room("axiom/general"));
        assert!(!valid_room("axiom"));
        assert!(!valid_room("axiom/"));
        assert!(!valid_room("a/b/c"));
        assert!(!valid_room("Axiom/general"));
        assert!(valid_user("Billy"));
        assert!(!valid_user(" "));
        assert!(!valid_user("a\nb"));
        assert!(!valid_user(&"x".repeat(33)));
    }
}
