# voice

voice: built, off on the live box. a server (a group) can have voice channels next to its text ones, and people in one talk to each other and show their cameras and screens. the group page's right sidebar lists the voice channels and who is in each ([frontend/src/app/explore/VoicePanel.tsx](../frontend/src/app/explore/VoicePanel.tsx)), and a click puts that channel's call where the chat is ([VoiceRoom.tsx](../frontend/src/app/explore/VoiceRoom.tsx), see [the call view](#the-call-view)). the panel is always there: every group has a voice channel.

the code: [api/src/voice.rs](../api/src/voice.rs) (the join, the grant, who is in voice, the sweep), [video/src/voice.rs](../video/src/voice.rs) (the voice server, `video voice`), [api/migrations/0004-voice-channels.sql](../api/migrations/0004-voice-channels.sql), the room's `voice` in [api/src/group_mod.rs](../api/src/group_mod.rs), the page's call in [voice-atoms.ts](../frontend/src/infra/atoms/voice-atoms.ts) and [voice-video.ts](../frontend/src/infra/atoms/voice-video.ts), and the tests [test/voice.js](../test/voice.js) and [test/voice-video.js](../test/voice-video.js).

```mermaid
sequenceDiagram
  participant P as page
  participant A as api
  participant R as redis
  participant V as voice server
  P->>A: POST /api/groups/{group}/voice/{channel}/join (login cookie)
  A->>R: SET voicegrant:<hex> EX 30 NX
  A-->>P: {url: "/voice", grant, ttl: 30}
  P->>V: /voice websocket: {role: "voice", grant, sdp}
  V->>A: POST /api/voice/redeem {grant} (X-Voice-Secret)
  A->>R: GETDEL voicegrant:<hex>
  A-->>V: {user_id, name, server, channel}
  V-->>P: {sdp: answer}, then seats
  V->>A: POST /api/voice/attached
  A->>R: HSET voice:<server>, SET voiceof:<uid>, SADD voice:servers
  A-)P: group fact "voice" on group:<server> (/events)
```

## channels

a channel is `kind` text or voice (migration 0004; every older channel is text, and `general` always is). `POST /api/groups/{group}/channels` with `kind: "voice"` makes one; no kind is text, any other is 400 `kind is text or voice`.

every group has a voice channel. a new one is made with `general` and a voice channel called `voice`; migration 0005 gave each older group with none a `voice` (`voice-1`, `voice-2`... when a text channel had the name), and leaves a group that has one alone. the last voice channel of a server cannot be deleted: 403 `the last voice channel stays` (renaming it is fine). renaming one with people in it keeps the call whole: the api tells the voice server (`rename`, [the internal routes](#the-internal-routes)), whose room takes the new name, so whoever joins by the new name sits with those already in it. deleting one with people in it takes them out of voice the way a moderator's disconnect does (`{"error":"disconnected"}`), and so does deleting the server, or leaving it. on the page, the left list's `add channel` makes text ones only, and the voice panel has an `add voice channel` row under its channels for the channels power, the same dialog with `kind: "voice"`. a server has 4 voice channels at most, counted apart from its 20 text ones: past that the add is 403 `voice channels: 4 at most`, and the panel's `add voice channel` row (`#group-voice-add`) stays, greyed, with the cap as its tooltip. a group that had more before the cap keeps them; it adds none until it is under 4. the manage dialog's channels tab lists the voice ones under the text ones, a list of their own that reorders within itself (groups.md). the room and the `channel` group fact carry `kind` and `user_limit`.

a voice channel has no lines: chat, history, pins, search and notifications answer it `no such channel`, and the server's chat socket does not list it. the room still does.

`user_limit` is how many may be in at once, 0 for no limit set, and 0 is read as 16. nothing sets it yet: every voice channel is 0.

the `voice` power (32, `VOICE` in group_mod.rs) is for server mute, deafen, disconnect and move. it is in roles and reached like any other power, and nothing uses it yet.

## joining: a grant, then a redeem

two steps, so the voice server never sees a cookie.

1. the page asks `POST /api/groups/{group}/voice/{channel}/join` with its login. the api checks, in order:
   - not logged in: 401 `not logged in`
   - not a member of the server: 403 `join the server first`
   - no such channel, or one this login may not see: 404 `no such channel`
   - a text channel: 400 `not a voice channel`
   - already in voice in another channel (`voiceof:<uid>`): 409 `already in voice`. in this same channel is fine. so is another channel when the voice server says it holds no seat of theirs in that server but this tab's (`count`, [the internal routes](#the-internal-routes)): `voiceof` that no `left` cleared (the voice server crashed or restarted, which says no `left`, and the sweep would take a minute), or this tab moving while its old socket's `left` is still on its way. a second tab that really is in a call there counts, and stays `already in voice`; so does a voice server that does not answer, or does not know `count` (an older one).
   - full (the others in it, from `voice:<server>`, at its `user_limit`, 16 when 0): 409 `channel full`. an owner, the channels power and a site admin are never kept out by this.

   - voice off (VOICE_SECRET unset or empty): 503 `voice is off`, since no voice server could redeem a grant.

   then it makes a grant, 32 random bytes as hex (64 characters), keeps `voicegrant:<hex>` = `{user_id, name, server, channel, tab}` for 30s, and answers `{url: "/voice", grant, ttl: 30}`. the body `{"tab": "<id>"}` is optional: the page's id for itself, 1 to 64 of `a-z A-Z 0-9 _ -` (else 400 `bad tab`), a new random one on every load of the page and kept nowhere, so a second tab (or a duplicated one) is a second id. it rides the grant to the voice server ([seats](#seats)).
2. the page opens the websocket at `/voice` (caddy sends it to `voice:7881/ws`) and its first frame, within 10s, is `{"role":"voice","grant":"<64 hex>","sdp":"<offer>"}`. the voice server redeems the grant with the api once (`POST /api/voice/redeem`), and the room and the name come from that reply, never from the page. the api takes the grant out (GETDEL) and asks the same questions as join again, since the grant may be half a minute old: membership, the channel, a timeout, and `already in voice` with the grant's tab (two grants taken before either seat was attached: once the first is, the second is refused; when both redeem before that, the voice server keeps the newer seat alone, [seats](#seats)). a used grant, one past its 30s, or one no longer the person's to use is `bad grant`; an api that does not answer within 1.5s is `api unreachable`.

the voice server's other refusals: `voice is not open` (no VOICE_SECRET), `bad offer`, `too many voice peers from this address`, `room full` (all 16 seats taken). every refusal (the error frame and the close) is given 2s in all (`REFUSE_TIMEOUT`), so a client that stopped reading holds nothing. after the answer, a peer that fails is said as an error frame before the socket closes: one that never connected is `no audio path: nothing reached the voice server over udp 7883, a firewall is closing it` (its ice gives up 20s in: 5s disconnected and 15s failed), one that did is `voice lost its connection`. the offer's audio: m-line 0 is the mic and the other audio ones (15 at most) are where the others are heard; video m-lines come after ([video](#video)). [video/src/voice.rs](../video/src/voice.rs) has the frames, the seats and the m-lines. the page sends its offers (the join's and the later ones) with m-line 0's udp candidates only ([frontend/src/infra/voice-offer.ts](../frontend/src/infra/voice-offer.ts)): before BUNDLE is agreed the browser gathers for every m-line, and a phone with many networks goes past the 128 KB `bad offer` limit with all of them (an iPhone's audio-only offer measured 72 KB, and a call's video lines add up to 32 more m-lines).

with the voice server started with `VOICE_DEV_OPEN=1` it also takes the old `{"role":"voice","room":"<server>/<channel>","user":"<name>","sdp":"<offer>"}` from anyone, for [test/voice-spike.js](../test/voice-spike.js). those joins are never told to the api. never on the live box.

## seats

a room is one voice channel, `<server>/<channel>`, with 16 seats. each person takes the lowest free one. joins and leaves only swap the track behind each m-line (`replace_track`), so nobody renegotiates. a mic's packets go on to the others with their header extensions dropped, since those carry ids from the sender's own session. a line is one ssrc whoever it carries, so the voice server numbers its packets on from the last (webrtc-rs `enable_seq_transformer`): each browser starts its own numbers anywhere, and one that started behind would be a replay to the listener, dropped for minutes. the voice server sends `{"event":"seats","seats":[{"seat","user","uid","line"}]}` right after the answer and on every join and leave; `line` is the m-line that seat is heard on. `uid` is that seat's account id, left out for a seat without one (VOICE_DEV_OPEN) and by voice servers older than it; the frame only goes to the people seated in that call. "mute for me" and the per-person volume are kept by uid, and the page takes a line's uid from its seat first and from the room's `voice` roster only when the seat has none ([frontend/src/infra/voice-heard.ts](../frontend/src/infra/voice-heard.ts)), so a person the roster does not name yet is still muted and still has the control.

closing the socket, or the peer going failed or closed (the ice timeout), frees the seat. so does a newer join of the same account: an account holds one seat on the voice server. a granted join takes the place of every other seat of its account at once, in whatever room or server those were and whatever their tab (`Rooms::replace`), and each old socket ends with `{"error":"replaced"}`, given 1s to send (for a rejoin most likely nobody hears it: a network that changed left it dead, and its ice would have kept the seat, a silent ghost of the person, up to 20s). so a second tab or device that joins ends the first one's call, which the page does not join again, and nobody fills a channel with their own seats. a room with no free seat still takes someone who already sits in it (their old seat is the one they get); anyone else is `room full` and keeps the seat they had elsewhere. `tab` still tells join's `count` whose seat is asking. dev-open joins have no account and are never replaced. the socket gets a ping every 30s (`PING_EVERY`), so nothing between forgets an idle call, and a page that sent nothing back (a pong, a frame, anything) for 90s (`IDLE_LIMIT`) is gone.

the page ([voice-atoms.ts](../frontend/src/infra/atoms/voice-atoms.ts)) says `connecting to <channel>…` in the bar from the answer until its peer connects, then `in <channel>`. a call that ends shows its reason under the list: the voice server's error word when it sent one, else from what the page saw (`no audio path...` when its own peer failed before connecting, `voice dropped before the audio connected` when only the socket closed before then, `voice dropped: ...` when it had connected, `voice is unreachable` before an answer). a call that was through and dropped (the socket broke, or its ice failed after connecting: a redeploy of the voice server or of caddy, a network that changed) joins again on its own, at most once in 30s: the four fast tries (1s, 2s, 4s, 8s), then one every 10s (`REJOIN_EVERY_MS`) until 2 minutes after the drop (`REJOIN_FOR_MS`), and only then the fail dialog, so a voice server whose image swap takes a minute still gets its pages back. while the browser says it is offline (`navigator.onLine` false) that run spends no try: the page stays in `joining` with no timer and starts a fresh run on the window's `online` event, when that comes within 10 minutes (`PARK_FOR_MS`; later it fails instead, so a laptop waking hours later does not open a mic on its own). leaving by hand, or joining elsewhere, drops the timer and the listener. a video offer that got no answer in 10s is the same dropped call (`voice dropped: no answer to a video offer`), so it joins again too. a first join is not such a run: it has the four fast tries only and does not wait for the network. `no audio path` is never tried again, first join or not (it is in `FINAL`): the same network would fail the same way 20s later, with a seat and a chime for the others each time. the pure decision is `retryStep` ([voice-mic.ts](../frontend/src/infra/voice-mic.ts), [voice-rejoin.test.ts](../frontend/tests/voice-rejoin.test.ts)). a moderator's `disconnected` and the other words of the voice server end it as before. `disconnected` is final before the peer connects too (it is in `FINAL`, [voice-mic.ts](../frontend/src/infra/voice-mic.ts)): a page still connecting when a moderator disconnects it, or when its channel or server is deleted, does not join again on its own. a voice server that restarts says no such word: the page sees only its socket close or its ice fail (`voice is unreachable...`, `voice dropped...`, `voice lost its connection`), which are tried again as before. both sides log what ice did: the voice server its ice states and the pair that won (`ice pair (local) ... <-> (remote) ...`), the page `voice: ice ...` and `voice: peer ...` in the console.

## video

a seat shows at most two pictures, its camera and its screen, VP8 only (the voice server has no other video codec, and the page puts VP8 alone on its video lines so the offer stays small). the voice server keeps two tracks per seat for them, `camera<id>` and `screen<id>`.

- **the page always offers.** after the join's answer it may offer again at any time, `{"sdp":"<offer>","video":{"<mid>":"camera","<mid>":"screen"}}`, and gets `{"sdp":"<answer>"}`; one offer at a time, so the two sides never cross. `video` names the page's own sending video m-lines; a sending one not named, a kind twice, more than two sending, more than 32 video m-lines, or audio m-lines not the first offer's are `bad offer`, and end the call. so is an offer that does not start with every m-line of the last accepted one, same kind and mid in the same order (`keeps_lines`): a browser only appends m-lines and turns old ones inactive, and the page never stops a transceiver, so its slots are never reused under a new mid. with that a peer's video lines cannot grow past the 32 over any number of offers, and `Video::add_lines` refuses a line past it too.
- **a frame budget.** after the join a socket may send 30 frames without an sdp (`MAX_STATE_FRAMES`: state frames, and anything unreadable) and 40 with one (`MAX_SDP_FRAMES`) in any 10s (`FRAME_WINDOW`); the next one is `too many frames` and ends the call. the page sends a state frame per mute or deafen click (push to talk sends none) and an offer per own camera or screen toggle and per frame that lists more pictures than it has lines, 32 lines at most. a frame with no sdp is answered with nothing; a state that changed reaches everyone, the sender too, as the room's seats frame.
- **on and off.** a camera turned on is a sendonly line, made the first time and reused after; off is the same line inactive. what sends is what shows.
- **seeing the others.** each seat in the seats frame has `video: [{"kind","mid"}]`: what it shows, and the mid of the page's recvonly video line that carries it, null while the page has no free one. the page adds recvonly video lines when a frame lists more pictures than it has lines, and offers. a line only swaps tracks (`replace_track`), like the audio ones.
- **keyframes.** a line given a new picture asks that picture's sender for a keyframe (an RTCP PLI), so a new viewer has a picture at once (about 100-250ms locally); a viewer's own PLI or FIR is passed on the same way. at most one per 300ms per track.
- **caps, on the sender.** a camera 640x360 at 24fps and 600 kbps, a screen up to 1920x1080 at 15fps and 1.5 Mbps (`sendEncodings` and the capture constraints, voice-video.ts). the voice server asks for TWCC, so the browser adapts under those.
- **mute and deafen for the tiles.** the page says `{"state":{"mute":bool,"deaf":bool}}` on every change, and each seat in the seats frame has `mute` and `deaf`. they are only the page's word: what is sent is the page's own doing. a moderator's server mute is the voice server dropping the mic's packets, and a disconnect ends the socket, so it ends that seat's pictures too.

the camera is the one picked in the user modal's voice tab (`settings.voiceCamera`); a new pick moves a camera that is on with `replaceTrack`, nothing offered. [test/voice-video.js](../test/voice-video.js) runs three chromes with fake devices against a `video voice` started with VOICE_DEV_OPEN=1: everyone's audio and cameras decode at everyone else, a screen shared mid-call decodes next to the camera, a camera off and on again, mute and deafen in the seats frame, a leave.

## the call view

a click on a voice channel in the panel puts `?voice=<channel>` on the page, and the call takes the chat's place ([VoiceRoom.tsx](../frontend/src/app/explore/VoiceRoom.tsx)); a click on a text channel (or back) gives the chat back, and the call goes on. the panel's row controls (signal, mute, deafen, leave) still work from either.

- **not in it:** a card with the channel's name and about line, who is in it (faces with their presence square), and `join voice`. in another channel already, it says joining moves you. a call of this channel that failed is not in it: the card is back, with the reason in short words under the button (`voiceFailWords`), and `join voice` tries again.
- **in it:** a tile per person, their camera or their face, a ring while their mic's level says they talk, their mute and deafen (and a server mute, red, once the room says it). a shared screen is a tile of its own. a click on a tile puts it big with the rest in a strip under it; a click on it again puts the grid back.
- **the bar:** mic, deafen, camera, screen (where the browser can share one), the voice tab, leave. a phone's is pinned to the foot over the safe area, with the tiles in one or two columns. the mic button (the room's bar, the pip, the phone's call bar and its sheet) shows what is heard: disabled with `server muted` under a moderator's mute (read from the call's room rows), off while deafened, and `mic lost` as before. a server-muted mic lights no speaking ring of its own.
- **while it connects:** the header says `connecting…`, or `retrying…` between tries. a phone has no header, so the same word sits over its bar.
- **a rename:** renaming the voice channel in view moves `?voice=` to the new name (replacing the history entry), for everyone looking at it.
- **a call that ended:** the fail dialog is titled `call ended` when the call had been through (its peer connected once, `everLinked`), `failed to join` when it never was. closing it is kept with the call (`acked` on the failed call in `voiceCallAtom`), so it does not come back on a remount, a route change or a rename; the red mark on the pending row opens it again. off the group's page, where the pip or the phone's call bar was showing, the same dialog opens once in their place. the api's own refusals have words too: `channel full`, `timed out`, `already in voice`, and a moderator's `disconnected`. the decisions are in [voice-call.ts](../frontend/src/infra/voice-call.ts) ([voice-call.test.ts](../frontend/tests/voice-call.test.ts)).

## the mic

the page opens the mic once ([voice-atoms.ts](../frontend/src/infra/atoms/voice-atoms.ts), "the mic"), for the call and for the user modal's voice tab together: whoever holds it shares the one getUserMedia stream and the one AudioContext, and the last to let go stops the tracks and closes the context. raw mic → rnnoise (voice isolation) → the noise gate ([voice-gate-worklet.js](../frontend/src/infra/voice-gate-worklet.js)) → the track m-line 0 sends. the tab's meter reads an analyser before the gate. a new device or a new setting opens a new mic and swaps it onto the call's sender (`replaceTrack`): no new offer, the seat stays.

a mic that dies in a call (its raw track ends: the permission was taken back, the only headset was unplugged) is opened again at once. when that fails and the raw track is not live the mic is **lost** (`voiceMicLostAtom`): the sent track is turned off, the room is told the seat is muted (the `state` frame says `mute: true`, whatever the mute button says), the own tile shows muted, and the mic buttons (the voice panel's, the room's and the pip's bars) show the muted mic with the tooltip `mic lost`; the panel's is red, like a server mute. a click on one tries again. so does every `devicechange`, whether or not the list of devices changed, and a change of the `microphone` permission where the browser has `navigator.permissions` and knows that name (it is skipped where either is missing). the first open that works clears it, and so does the last holder letting go. the decisions are in [voice-mic.ts](../frontend/src/infra/voice-mic.ts) (`micLostAfter`, `micOpenOf`, `seatMuted`).

a join with no mic ends at once, without the four tries: `NotFoundError` reads `no microphone found.`, `NotReadableError` (another app holds it) `another app is using your mic.`, `NotAllowedError` `your browser blocked the mic.`; only the last has `allow it to talk` in its raw line.

the voice tab's settings, kept in this browser (`settings.voice*` in localStorage):

- **voice isolation** (on by default): rnnoise in an AudioWorklet (`@sapphi-red/web-noise-suppressor`), its wasm fetched the first time it is on. the browser's `noiseSuppression` is off while it is on, so the voice is not cleaned twice. needs a 48kHz context; where it cannot run (no web audio, firefox at another rate) the tab says so and the browser's suppression is used: the mic was opened with `noiseSuppression` off before rnnoise was tried, so it is opened once more with it on and built without rnnoise (the gate stays), and the first stream is closed. if that second open fails the first mic is kept, uncleaned. rnnoise is not tried again until a device or a setting changes.
- **echo cancellation** and **auto gain**: getUserMedia constraints, on by default.
- **input mode**: voice activity, where the gate opens over the input sensitivity (dB on the meter's scale, a mark on the meter; all the way left is always open), or push to talk.
- **push to talk**: a key (`KeyboardEvent.code`, default backtick) and a release delay (default 200ms). while in a call the mic's track is enabled only while the key is down, not while typing in a box. the page's own keys only: it does nothing while another window or tab has the focus, and losing the focus lets the key go. mute and deafen are over both modes. the voice panel's mic button goes green while the key has the mic open.

## who is in voice

the voice server tells the api, and the api keeps it in redis:

- `attached` once a person has their answer: the api writes their field in `voice:<server>`, `voiceof:<uid>`, adds the server to `voice:servers`, opens a `voice_sessions` row, and tells the group `voice`. it carries `id`, the voice server's own number for that seat (a counter, new for every join), kept in the field, and `muted`, whether the seat's mic is server muted right now: when it is and `voicemuted:<server>` does not have them (a redis that restarted empty), the api puts them back in the set, since the seat's mute was the api's own word at the redeem or a moderator's since. an older voice server says no `muted` and nothing is put back.
- `left` when their seat frees, whether or not it ever got its answer: the field and `voiceof` go, the group hears `voice_left`, and the row gets its `left_at`, in that order. once the field is taken the rest is done whatever fails: a `voice_sessions` write that errors is a warning in the api's log (the row stays open until their next `attached` in that server closes it) and the answer is still `{left: true}`, so nobody stays listed, or stuck on `already in voice`, for a database that was out. when there was no field to take, the write's error is the answer and a retry loses nothing. it carries the seat's `id` and `took`, the ids of the seats it replaced in that server (theirs said no `left`, below), and the api takes the field only when its `id` is one of those: a `left` that comes late does not take out a newer seat's field, and closes no session. a field with no `id`, or a `left` with none (an older voice server or api, during a deploy), is taken as before.
- one `beat` every 15s naming everyone it has seated: each one's `beat` is set to now. a beat never brings back someone who left. its answer, `{beat, missing}`, names the peers the api had no field for, and the voice server sends `attached` for each again while their seat is held: an `attached` whose tries all failed, a redis that restarted empty, an api that was out for longer than the sweep. a seat still negotiating (no answer sent yet) is not attached by a beat, nor is one that was told to go (a disconnect, a replace) while its socket closes.

an `attached` the api does not take (unreachable within 1.5s, or a 5xx) is tried again after 1s, 2s and 4s, then left to the next beat that finds them missing. a 403 or a 404 (not a member any more, a channel they cannot see or that is gone, timed out) lets the seat go the way a moderator's disconnect does, `{"error":"disconnected"}`; the api sends the same disconnect itself when it refuses a group seat so. the guard's own `bad secret` and `no such route` unseat nobody. any other 4xx is not tried again right away: a beat that finds them missing tries after 15s, doubling to 5 minutes. a `left` the api does not take (unreachable, or a 5xx) is tried again after the same 1s, 2s and 4s, then left to the sweep; a 4xx is the api's answer and is not tried again. before each try the voice server looks again, and an account that sits in that server once more (a rejoin) ends the tries. the `attached` calls and the `left` of one seat go one at a time, and a seat let go stops its tries, so neither can bring back someone who left. a seat replaced by a newer one in the same server says no `left` (the newer seat's `attached` moves the field), and the newer one's `left` takes the field of either.

the api's sweep looks every 15s and takes out, the same way `left` does, everyone whose beat is more than 45s old: a voice server that dies says nothing, and its people are gone within a minute. the sweep does not run while voice is off. a call from the voice server that fails is a warning in its log; nobody is dropped for it, and someone seated whose `attached` never got through, or whom redis lost, is in the room again within a beat of the api answering (above).

the facts go to `group:<server>` on `/events`, both `{who, uid, channel}`: `voice` and `voice_left`. a channel kept to roles (`channel_roles`) is not everyone's to hear about: its `voice` and `voice_left`, and the `voice_mute` of someone seated in it, are published with an `only` field on the stream entry, the ids of the members who see the channel at that moment (the `sees_sql` rule: its roles' holders, owners, the channels power), the site admins and the person the fact is about (`tell_room` → `tell_seers`, voice.rs). the events gateway gives such a frame only to the watchers signed in as one of them (`hears`, events.rs), so a signed-out watcher, or a member without the role, hears nothing; the frame itself is unchanged. an open channel's facts carry no `only` and go to every watcher as before. a channel that is gone by the time the fact is told (a `voice_left` after its channel or its group was deleted) is told to the person and the site admins alone, since nobody can say any more who saw it; the `unchannel` or `deleted` fact that follows clears it for the rest. an `only` the gateway cannot read is nobody. the room (`GET /api/groups/{group}`) has `voice`, `{"<channel>": [{name, uid, since}]}`, only the channels this login sees; with redis down it is `{}`.

the page folds a fact into the room it has ([frontend/src/infra/voice-facts.ts](../frontend/src/infra/voice-facts.ts), `withVoiceChange`): a `voice` moves that uid to the named channel (or off the list when this login does not have the channel), a second `voice` for a seat already listed there changes nothing, and a `voice_left` or `voice_mute` for someone not listed changes nothing. a room GET is read at one moment and answers later, so while one is in flight (the group page's `loadRoom`, the call's `loadCallRoom`) the `voice`, `voice_left`, `voice_mute` and `channel_renamed` facts that arrive are kept and replayed in order onto the answer before it is stored (`replayVoice`): a leave or join during the load is not undone by an answer read before it. a `voice` naming a channel the answer does not have is read under the name a rename heard after it gave that channel.

### redis keys

| key | what | lives |
|---|---|---|
| `voicegrant:<hex>` | one grant: `{user_id, name, server, channel, tab}` (`tab` when the join named one) | 30s, or until redeemed (GETDEL) |
| `voice:<server>` | hash, user id to `{name, channel, seat, since, beat, session, id}` (`since` and `beat` unix ms, `session` the row's id, `id` the voice server's number for the seat, absent when an older voice server attached it) | while anyone is in voice there |
| `voiceof:<uid>` | `<server>/<channel>` this person is in | until they leave or are swept |
| `voice:servers` | set of servers that have had anyone in voice, for the sweep | a server goes when its hash is empty |
| `voicemuted:<server>` | set of user ids a moderator muted in this server's voice | until a moderator unmutes them, or the group is deleted (`forget_group`). redis keeps nothing over a restart: someone muted who is seated then is put back by their seat's next `attached`, someone muted who is not in voice is forgotten |

### voice_sessions

one row per stay: `id`, `server`, `channel`, `user_id`, `joined_at`, `left_at` (null while still in). it goes with its channel (and follows a rename) and with the account. an `attached` writes it first, then the fact; a `left` sends the fact first, then writes.

## the internal routes

`POST /api/voice/redeem {grant}`, `POST /api/voice/attached {user_id, server, channel, seat, id?, muted?}`, `POST /api/voice/left {user_id, server, id?, took?}`, `POST /api/voice/beat {peers: [{user_id, server}]}` → `{beat, missing: [{user_id, server}]}`. only the voice server calls them, from inside the compose network, and each has the same guard:

- anything caddy passed (it always sets `X-Forwarded-For`) is a 404 `no such route`.
- with VOICE_SECRET unset or empty, voice is off: 503 `voice is off`.
- `X-Voice-Secret` missing or not equal to VOICE_SECRET (compared in constant time): 403 `bad secret`.

neither the secret nor a grant is ever logged.

join looks at VOICE_SECRET too, last: with voice off it hands out no grants and answers 503 `voice is off`, which the page shows as a quiet line. a grant brought to a voice server with no secret is still `voice is not open`.

## moderating voice

a moderator (the kick power, or the voice power; an owner, a site admin) can mute someone's mic or take them out of voice, from the voice row's card or the member's info (`GroupMod.tsx`). never themselves, an owner only by an owner.

- `POST /api/groups/:group/voice-mute {name, muted}` puts their id in `voicemuted:<server>` (or takes it out), tells the voice server, and sends a `voice_mute {who, uid, muted}` fact every time the request goes through, whether or not the set changed, so a set that redis lost does not leave pages showing a mute that was lifted (to who sees their channel when they sit in a kept one, [who is in voice](#who-is-in-voice)). the room's `voice` marks the seat `muted: true`, as does the `voice` fact when they come back. the voice server drops every packet from a muted mic, so the page cannot lift it, and numbers the ones after on from the last it carried: a mute leaves no gap in the line (one past 2^15 packets, ~11 minutes, would have the listener's srtp drop what follows as old). a redeem says `muted` for someone muted before they came.
- `POST /api/groups/:group/voice-disconnect {name}` ends their socket with `{"error":"disconnected"}` and takes their seat out of the room at once: the voice server closes their peer first and says why after, so it does not wait on them taking the frame. they may join again.
- a kick, a ban and a timeout drop them out of voice the same way. `may_talk` refuses a timed out member (403 `timed out`) until it ends, and a kicked or banned one is no member.
- all of these (`drop_from_voice`) send the voice server the disconnect whatever `voiceof` says: the voice server knows who is seated, and redis may be behind it (a seat not attached yet, an `attached` still being tried). a seat that slips past one is let go at its next `attached` (403 or 404, [who is in voice](#who-is-in-voice)).
- losing sight of the channel they sit in drops them the same way (`drop_unseeing`, voice.rs): after a channel's roles are set (`PUT .../channels/{channel}/roles`, that channel's seats), and after a role is taken from a member, a role is edited or deleted, or an owner is made a member again (every seat of the server), each seated person is asked `may_see` for their channel again and the ones it refuses are disconnected. their rejoin is the join's 404.
- `POST /api/logout-all` ends the account's call (`drop_everywhere`: the server `voiceof:<uid>` names). a grant not yet redeemed still redeems for its 30s; there is no index of grants by account.
- deleting a group drops its voice after the group's row is gone, so nobody dropped can join again, and deletes `voicemuted:<server>` (`forget_group`, from the owner's delete and from the delete of a group its last member left).

the api tells the voice server on `POST /internal/voice {action: mute|unmute|disconnect|count, user_id, server, tab?}` or `{action: "rename", server, channel, to}` at VOICE_URL (`http://voice:7881`), with `X-Voice-Secret`: the guard of the internal routes above, on its side. caddy sends `/voice` alone there, so `/internal/voice` is not reachable from outside. a voice server that does not answer is a warning: the mute stands in redis for the next join, and a disconnect still takes the seat out of the room. `count` touches nothing and answers how many seats the person holds in that server, those of `tab` left out (join's `already in voice`). `rename` gives the room of `<server>/<channel>` the name `<server>/<to>`, seats and all, and answers how many seats it moved; when the new name already has a room of its own (a join that came between the rename and the word), both are left as they are. an older voice server answers it 400, a warning in the api's log.

## limits

- 16 seats a room (`MAX_SEATS` in video/src/voice.rs), and 16 a channel at join while `user_limit` is 0.
- one seat an account, across every room of the voice server.
- 4 voice peers per address (`MAX_PEERS_PER_IP`). a join that would be the fifth is let as far as its redeem, one at a time, and goes on only when its account already holds a seat from that address, the one it is about to replace (`within_cap`): a rejoin is not refused by its own dead seat. anyone else, and a join with no account, is `too many voice peers from this address`.
- the join route is in the api's write tier, 120 a minute per account (`is_moderation` in [api/src/ratelimit.rs](../api/src/ratelimit.rs) keeps `/voice/` out of the moderate tier).
- `/voice` is the voice server's `/ws`, 60 opens a minute per address ([video/src/limits.rs](../video/src/limits.rs)), like the stream's.
- a grant: 30s, one use.

the rows are in [rate-limits.md](rate-limits.md).

## no TURN

media is udp only, on one port, 7883 (`VOICE_UDP_PORT`; the websocket is 7881, `VOICE_WS_PORT`, inside only), advertised as `PUBLIC_IP`, the same as streams on 7882. there is no TURN server and no tcp fallback: someone whose network blocks udp cannot be in voice, as they cannot watch a stream.

## turning it on

**needs Billy's approval first. nothing here is done on the live box until he says so.** voice is in compose under the `voice` profile, so a plain `up -d` never starts it. deploy.sh starts it only once `VOICE_SECRET` is set in `.env`: then every run that redeploys video (a full deploy, `./scripts/deploy.sh video`, a changed docker-compose.yml) brings voice to the same image, and `./scripts/deploy.sh voice` does just voice. without the secret it says voice is off and skips it.

1. a secret in `.env`: `VOICE_SECRET=` set to the output of `openssl rand -hex 32`. the api and the voice container both read it ([docker-compose.yml](../docker-compose.yml)); never commit or paste it.
2. 7883 is in `UDP_PORTS` in [scripts/deploy.sh](../scripts/deploy.sh) (`"7882 7883"`), so ufw and the firewall reminder have it.
3. open 7883/udp in the VM's firewall (the cloud provider's: security group, VPC rule, cloud firewall), as 7882 is.
4. recreate the api so it reads the secret, and start the voice server: `./scripts/deploy.sh api voice` (or by hand, `docker compose --profile voice up -d voice`).
5. recreate the frontend so caddy has the `/voice` route ([frontend/Caddyfile](../frontend/Caddyfile)). `npm run dev` proxies `/voice` to the backend too ([vite.config.mts](../frontend/vite.config.mts)).

a join that gets its answer and then ends with `no audio path` (before this word: a bare `voice dropped` about 20s in) is udp 7883 not getting from the browser to the voice container: step 3, the provider firewall, is the usual one. video on 7882 working says nothing about 7883.

to check it: the voice container's `/health` on 7881 answers `{ok, rooms, peers}` (its healthcheck), and `VOICE=1 ./scripts/test.sh voice` against a local stack started the same way.

to turn it off again: `docker compose stop voice` and empty VOICE_SECRET (then recreate the api). the internal routes go back to 503 and the sweep stops.
