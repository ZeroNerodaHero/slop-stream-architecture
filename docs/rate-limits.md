# Rate limits

Every route has a limit (api/src/ratelimit.rs; video/src/limits.rs for the video box). Past
it the answer is `429` with `Retry-After` (seconds) and `{"error": "...", "retry_after": n}`.

- **Key.** "account / IP" means the login when the cookie is a real one, else the address
  Caddy saw (`X-Forwarded-For`). The handlers' own older limits (signup, login, DMs, follows,
  people search, chat images, chat videos, error reports) still apply on top.
- **Not counted.** Requests with no `X-Forwarded-For` (they came from inside the compose
  network: video's publisher calls, the tests run inside, the dummy box), and a request
  carrying the dummy password (`X-Dummy-Password`, or the older `?password=`) on a
  `/api/streamers/{name}...` or `/api/streams/{name}/...` route whose name starts with
  `DUMMY_PREFIX`. The password on any other route is counted like anyone's
  (`test-streamers.md`).
- **New names.** A write to `/api/streamers/{name}/...` (or go-live) on a name the caller has not
  written this hour counts toward 20 distinct names per hour per account/IP: this is what
  stops a logged-out script from creating unlimited names and filling the bucket with uploads.
- **Off switch.** `RATE_LIMITS=off` in `.env` turns the route limits off (load tests, seeding).
  `scripts/seed.sh` and `scripts/dummy-groups.sh` also clear `rl:route:*`.
- **Redis down.** Route limits let the request through and log a warning.

Expected usage is an estimate from reading the code and frontend (poll intervals, per page
load, per action), not a measurement.

| Changed | Endpoint (method + path) | What it does | Limit before | Limit now | Key | Window | Expected usage (estimate) |
|---|---|---|---|---|---|---|---|
| ✅ | `POST /api/signup` | Create an account | 20 / IP | 20 / IP **+ 30 / IP** (auth tier) | IP | 1 h; 1 min | rare (once per person) |
| ✅ | `POST /api/login` | Log in | 10 / name+IP, 100 / IP | same **+ 30 / IP**, now with Retry-After | name+IP, IP | 15 min; 1 min | low (per login) |
| ✅ | `GET /api/oauth/{provider}/start`, `GET /api/oauth/{provider}/callback`, `POST /api/oauth/signup`, `POST /api/oauth/{provider}/unlink` | Google / Discord login: start, the provider's redirect back, pick a name, unlink | `POST /api/oauth/signup` shares signup's 20 / IP / hour | **30 / IP** (oauth tier) | IP | 1 min; 1 h | low (once per login; a callback is two outbound https calls) |
| ✅ | `GET /api/oauth/providers`, `GET /api/oauth/identities`, `GET /api/oauth/signup` | Which providers are on; this login's linked ones; the pending name pick | none | **600** (read tier) | account / IP | 1 min | low (login form, security tab) |
| ✅ | `POST /api/logout`, `POST /api/logout-all` | End this / every login | none | **30 / IP** | IP | 1 min | rare |
| ✅ | `POST /api/password` | Change password | 10 tries / name+IP (shared with login) | same **+ 30 / IP** | name+IP, IP | 15 min; 1 min | rare |
| ✅ | `POST /api/name` | Rename account | 10 tries / name+IP (shared with login) | same **+ 30 / IP** | name+IP, IP | 15 min; 1 min | rare |
| ✅ | `GET /api/me` | Who am I | none | **600** (read tier) | account / IP | 1 min | high (every page load) |
| ✅ | `GET /api/health` | Box health (probes postgres, redis, video, S3) | none | **60 / IP** | IP | 1 min | low (monitor every 15 s) |
| ✅ | `GET /api/streamers/{name}` | Profile card | none | **600** | account / IP | 1 min | high (watch page, hover cards) |
| ✅ | `PUT /api/streamers/{name}` | Save status/bio | none | **120** + **20 new names** | account / IP | 1 min; 1 h | low (per edit) |
| ✅ | `GET /api/streamers/{name}/sessions` | Past streams | none | **600** | account / IP | 1 min | medium (profile page) |
| ✅ | `POST /api/streams/{name}/go-live` | Start a stream | none | **10** + **20 new names** | account / IP | 10 min; 1 h | rare (per stream) |
| ✅ | `POST /api/streams/{name}/heartbeat` | Publisher keepalive | none | **120** | name+IP | 1 min | high (every 15 s per live streamer) |
| ✅ | `POST /api/streams/{name}/attached`, `/viewers`, `/stop` | Publisher/video bookkeeping | none | **120** (video's own internal calls are not counted) | name+IP | 1 min | medium (per stream event, mostly internal) |
| ✅ | `POST /api/streams/{name}/watch` | Open a watch page | none | **120** (write tier) | account / IP | 1 min | high (per watch page load) |
| ✅ | `GET /api/streamers/{name}/avatar`, `/thumbs`, `/thumbs/{id}`, `/offline`, `/assets`, `/assets/{id}` | Read pictures & scene assets | none | **600** | account / IP | 1 min | very high (every card/image) |
| ✅ | `PUT /api/streamers/{name}/avatar`, `/thumbs`, `/offline`, `/assets` | Upload pictures & scene assets | none | **60** (upload tier) + **20 new names** | account / IP | 1 h | low (per upload) |
| ✅ | `DELETE /api/streamers/{name}/avatar`, `/thumbs/{id}`, `/offline`, `/assets/{id}` | Remove an upload | none | **120** + **20 new names** | account / IP | 1 min; 1 h | rare |
| ✅ | `PUT /api/streamers/{name}/offline-note`, `/about`, `/socials` | Edit profile text | none | **120** + **20 new names** | account / IP | 1 min; 1 h | low |
| ✅ | `PUT /api/streamers/{name}/presence` | Set presence status | none | **120** + **20 new names** | account / IP | 1 min; 1 h | low (per status change) |
| ✅ | `GET /api/streamers/{name}/about-page`, `/about-blocks`, `/about-blocks/draft`, `GET /about-file/{id}` | Read the about page & its files | none | **600** | account / IP | 1 min | medium (profile page) |
| ✅ | `PUT /api/streamers/{name}/about-page`, `PUT /about-file` | Save about page / upload its file | none | **60** + **20 new names** | account / IP | 1 h | low |
| ✅ | `PUT /api/streamers/{name}/about-blocks`, `POST /about-blocks/publish` | Save the about draft / publish it | none | **120** (write) | account / IP | 1 min | medium (autosave while editing) |
| ✅ | `GET /watch/`, `GET /watch/{*rest}` | HTML watch page with preview tags | none | **120 / IP** | IP | 1 min | high (shared links, unfurl bots) |
| ✅ | `POST /api/streamers/{name}/follow`, `/unfollow` | Follow / unfollow | 120 / account | same **+ 120** (write tier) | account | 1 h; 1 min | low (per click) |
| ✅ | `GET /api/following`, `/api/people`, `/api/recent` | Sidebar lists | none | **600** | account / IP | 1 min | high (every page load) |
| ✅ | `GET /api/search` | People search (typed into) | 180 / IP | same **+ 600** | IP; account / IP | 1 min | medium (per keystroke pause) |
| ✅ | `GET /api/names/{name}` | Is a name free (sign-up name step, typed into) | none | **60** (search tier) | account / IP | 1 min | medium (per keystroke pause) |
| ✅ | `GET /api/explore`, `GET /api/groups` | Browse / my groups | none | **600** | account / IP | 1 min | medium |
| ✅ | `POST /api/groups` | Create group | owner cap (2 groups) only | **120** + cap | account | 1 min | rare |
| ✅ | `GET /api/groups/{group}`, `/messages`, `/members`, `/roles`, `/bans`, `/icon`, `/banner` | Read a group room (`/members` and `/messages` also in pages: `?limit=&after=` / `?channel=&before=`, one request per page scrolled to) | none | **600** | account / IP | 1 min | high (room page) |
| ✅ | `DELETE /api/groups/{group}` | Delete group | none | **120** (moderate tier) | account | 10 min | rare (owner) |
| ✅ | `POST /api/groups/{group}/join`, `/leave` | Join / leave | members cap (8) only | **120** | account | 1 min | low |
| ✅ | `POST/PUT /api/groups/{group}/channels`, `PUT/DELETE /channels/{channel}`, `PUT /channels/{channel}/cooldown`, `PUT /channels/{channel}/roles` | Channel setup | channel cap (20) only | **120** (moderate) | account | 10 min | rare (owner/mod) |
| ✅ | `POST/DELETE /api/groups/{group}/channels/{channel}/pins/{message}` | Pin / unpin a channel's line | 50 pins / channel only | **120** (moderate) | account | 10 min | low (mods, a click each) |
| ✅ | `GET /api/groups/{group}/channels/{channel}/pins` | A channel's pinned lines | none | **600** (read tier) | account / IP | 1 min | low (per open of the pins list, and per pin while it is open) |
| ✅ | `PUT/DELETE /api/groups/{group}/channels/{channel}/mute` | Mute a channel | none | **120** | account | 1 min | low |
| ✅ | `PUT /api/groups/{group}/channels/{channel}/read` | Read marker | none | **120** | account | 1 min | high (as messages are read) |
| ✅ | `POST /api/groups/{group}/voice/{channel}/join` | A grant to join a voice channel (`voice.md`) | none (new) | **120** (write tier) | account | 1 min | low (per voice channel joined; a grant lasts 30 s) |
| ✅ | `POST /api/voice/redeem`, `/attached`, `/left`, `/beat` | The voice server's calls: redeem a grant, who is in voice | none (new) | **120** (write tier) by the table, but never counted: inside only (anything through Caddy is a 404) | n/a | 1 min | medium (per join and leave, a beat every 15 s), internal only |
| ✅ | `PUT /api/groups/{group}/icon`, `/banner` | Upload group pictures | none | **60** (upload) | account | 1 h | rare (owner) |
| ✅ | `PUT /api/groups/{group}/about`, `/access`, `/order`, `/owner-role` | Group settings | none | **120** (moderate) | account | 10 min | rare (owner/mod) |
| ✅ | `POST /roles`, `PUT/DELETE /roles/{id}`, `POST /roles/{id}/members`, `DELETE /roles/{id}/members/{name}` | Roles | none | **120** (moderate) | account | 10 min | rare (owner/mod) |
| ✅ | `POST /owners`, `DELETE /owners/{name}`, `POST /transfer` | Ownership | none | **120** (moderate) | account | 10 min | rare (owner) |
| ✅ | `POST /kick`, `POST /timeout`, `DELETE /timeout/{name}`, `POST /ban`, `DELETE /bans/{name}` | Moderation actions | none | **120** (moderate) | account | 10 min | low (mods, spikes during raids) |
| ✅ | `DELETE /api/streams/{name}/chat/{id}`, `POST /bans`, `DELETE /bans/{user}`, `POST /timeouts`, `DELETE /timeouts/{user}`, `POST/DELETE /jannies`, `POST/DELETE /api/jannies` | A stream chat's jannies (`jannies.md`) | 30 a minute per login (`rl:janny:<id>`) on the deletes, bans and timeouts | **120** (moderate) | account | 10 min | low (jannies, spikes during raids) |
| ✅ | `GET /api/dms`, `GET /api/dm/{name}` | DM list / thread | none | **600** | account | 1 min | medium |
| ✅ | `POST /api/dm/{name}` | Send a DM | 60 / account | same (now with Retry-After) **+ 120** | account | 1 min | medium (per message) |
| ✅ | `PUT /api/dm/{name}/read` | DM read marker | none | **120** | account | 1 min | medium |
| ✅ | `PUT /api/dm/{name}/react` | React to a DM line | 120 / account | **120** | account | 1 min | medium (a click each) |
| ✅ | `GET /api/dm/{name}/search` | Search a DM thread | none | **60** (search tier) | account | 1 min | low |
| ✅ | `POST /api/dm/{name}/call` (and `/accept`, `/decline`, `/end`) | DM voice call | 10 rings / account | **120** (write tier) | account | 1 min | low (a click each) |
| ✅ | `POST /api/dm/{name}` with `kind: "sealed"` | Send a sealed (shield) DM | none (new) | the plaintext send's 60 / account (`rl:dm:name:<name>`, shared) **+ 120** (write tier) | account | 1 min | medium (per message) |
| ✅ | `PUT /api/dm/{name}/shield` | Turn a DM thread's shield on or off | none (new) | **30 / account** (`rl:dmshield:<id>`) **+ 120** (write tier) | account | 1 h; 1 min | rare (a click each) |
| ✅ | `POST /api/dm/{name}/shield/request` | Ask a friend to turn on shield together (`SHIELD_OPTIN`) | none (new) | **10 / account** (`rl:dmshieldreq:<id>`) and, after a decline, **1 hour** before asking that person again (`shield:optin:declined:<lo>:<hi>:<requester>`, 429) **+ 120** (write tier) | account; pair | 1 h; 1 min | rare (a click each) |
| ✅ | `POST /api/dm/{name}/shield/cancel`, `/shield/decline`, `/shield/off` | Take back my ask, say no to theirs, or turn one shielded chat off from settings | none (new) | the shield toggle's **30 / account** (`rl:dmshield:<id>`, shared) **+ 120** (write tier) | account | 1 h; 1 min | rare (a click each) |
| ✅ | `POST /api/dm/{name}/delete-plaintext` | Delete my old unencrypted lines in a thread (500 a batch, one `dm_delete_many` frame each) | none (new) | **5 / account** (`rl:dmpurge:<id>`) **+ 120** (write tier) | account | 1 h; 1 min | rare (a click each) |
| ✅ | `POST /api/dm/{name}/shield/nudge` | Ask a friend to set up private messaging | none (new) | **1 / pair** (`shield:nudge:<lo>:<hi>`, `SET NX`; a repeat is a 204 that does nothing) **+ 120** (write tier) | pair; account | 24 h; 1 min | rare |
| ✅ | `POST /api/shield/media/check?kind=image\|audio\|preview` | Moderate a sealed file before it is encrypted; nothing is kept but the `uploads` sha row | none (new) | the plaintext buckets, shared: `rl:chatimg:<id>` 30, `rl:chataudio:<id>` 20, `rl:unfurl:<id>` 20 (preview) **+ 60** (upload) | account | 10 min; 1 min; 1 h | low (per attached file in a shield chat) |
| ✅ | `POST /api/shield/media/check/video` | Moderate a sealed video (poster and frames) | none (new) | `rl:chatvid:<id>` 5, shared **+ 12** (video-upload) | account | 10 min; 1 h | low (per video) |
| ✅ | `POST /api/shield/blobs` | Upload an encrypted file, one per check ticket | none (new) | **200 MB / account** (`rl:shieldbytes:<id>`, `INCRBY` the body length) **+ 60** (upload) | account | 1 h | low (per attached file) |
| ✅ | `GET /api/shield/blobs/{id}` | Fetch an encrypted file | none (new) | **600** (read tier) | account | 1 min | medium (per sealed file shown) |
| ✅ | `DELETE /api/shield/blobs/{id}` | Site admin takedown of an encrypted file | none (new) | **120** (moderate) | account | 10 min | rare |
| ✅ | `POST /api/shield/unfurl` | Link preview card for a sealed message, fetched by the sender | none (new) | `rl:unfurl:<id>` 20 (shared, on a page cache miss) **+ 120** (write tier) | account | 1 min | low (per sent link, off in settings) |
| ✅ | `GET /api/shield/passkeys` | My passkey unlock rows (wrapped seeds, `shield.md`) | none (new) | **120 / account** (`rl:shieldpk:get:<id>`) **+ 600** (read tier) | account | 1 h; 1 min | low (per unlock sheet or settings open) |
| ✅ | `POST /api/shield/passkeys`, `DELETE /api/shield/passkeys/{cred}` | Add or remove a passkey unlock (cap 10 per account) | none (new) | **10 / account** (`rl:shieldpk:<id>`, shared by add and remove) **+ 120** (write tier) | account | 24 h; 1 min | rare (a click each) |
| ✅ | `PATCH /api/shield/passkeys/{cred}` | Rename a passkey | none (new) | **120** (write tier) | account | 1 min | rare |
| ✅ | `POST /api/shield/passkeys/{cred}/used` | Stamp a passkey's last use | none (new) | **60 / account** (`rl:shieldpk:used:<id>`) **+ 120** (write tier) | account | 1 h; 1 min | low (per passkey unlock) |
| ✅ | `POST /api/shield/links` | Start linking a phone by QR (one live link per account; a new one cancels the old) | none (new) | **10 / account** (`rl:shieldlink:<id>`) and **40 / account** (`rl:shieldlink:day:<id>`) **+ 120** (write tier) | account | 10 min; 24 h; 1 min | rare (a click each) |
| ✅ | `POST /api/shield/links/join` | A locked phone joins a link by QR or typed code | none (new) | **10 / account** (`rl:shieldlinkjoin:<id>`) and **30 / ip** (`rl:shieldlinkjoin:ip:<ip>`) **+ 120** (write tier) | account; ip | 10 min; 1 h; 1 min | rare (per scan) |
| ✅ | `POST /api/shield/links/{id}/commit`, `/reveal`, `/seal`, `/done`, `DELETE /api/shield/links/{id}` | Link steps; 3 wrong-session or out-of-order calls kill the link | none (new) | **120** (write tier) | account | 1 min | rare (a few per link) |
| ✅ | `GET /api/shield/links/{id}` | Poll a link's state while its frames are missing (every 2 s, 120 s max) | none (new) | **600** (read tier) | account | 1 min | rare (per link) |
| ✅ | `GET /api/groups/{group}/shield`, `/shield/keys` | A private group's epochs, my wraps, keepers, members' keys | none (new) | **600** (read tier) | account | 1 min | low (per open of a private group) |
| ✅ | `POST /api/groups/{group}/shield` | Make a group private (epoch 1 and a wrap per member) | none (new) | **120** (moderate) | account | 10 min | rare (owner, once) |
| ✅ | `POST /api/groups/{group}/shield/epochs`, `/shield/rotation/claim`, `/shield/wraps` | New epoch after a leave, kick or ban; its lease; key handover to joiners | none (new); the lease is `shield:rot:<group>` (`SET NX PX 30000`) | **120** (write tier) | account | 1 min | low (per removal, per join) |
| ✅ | `PUT /api/groups/{group}/keepers` | Pick a private group's keepers | none (new) | **120** (moderate) | account | 10 min | rare (owner) |
| ✅ | `POST/GET /api/groups/{group}/invites`, `DELETE /invites/{code}` | A private group's invite links | none (new) | **120** (moderate) / **600** (read) | account | 10 min; 1 min | rare (owner/keepers) |
| ✅ | `GET/POST /api/groups/join/{code}` | Preview and use an invite link | **20 / account** (`rl:invite:<id>`) on the POST (new) | **600** (read) / **120** (write tier) | account | 1 h; 1 min | low |
| ✅ | `GET /api/groups/{group}/join-requests`, `POST /join-requests/{name}/approve`, `/deny`, `DELETE /join-requests/mine` | Join requests to a private group | none (new) | **600** (read) / **120** (moderate) / **120** (write tier, withdraw) | account | 1 min; 10 min | low |
| ✅ | `POST /api/groups/{group}/channels/{channel}/sealed` | Send a sealed line to a private group | **3 / account / group** (`rl:sealed:<id>:<group>`), plus the say checks (timeouts, role and channel cooldowns) (new) | **120** (write tier) | account | 10 s; 1 min | medium (per message) |
| ✅ | `GET /api/groups/{group}/channels/{channel}/sealed` | A private channel's sealed lines | none (new) | **600** (read tier) | account | 1 min | medium (per channel open and page) |
| ✅ | `PUT /api/groups/{group}/channels/{channel}/sealed/{id}/react` | React to a sealed line | **10 / account** (`rl:sealedreact:<id>`) (new) | **120** (write tier) | account | 10 s; 1 min | medium (a click each) |
| ✅ | `POST /api/groups/{group}/emotes` | Upload a group emote | 30 / account | same (Retry-After) **+ 60** (upload) | account | 1 h | rare (owner, emotes power) |
| ✅ | `PATCH`, `DELETE /api/groups/{group}/emotes/{id}` | Rename, delete a group emote | none | **120** (moderate) | account | 10 min | rare |
| ✅ | `POST /api/chat-images` | Upload a chat image | 30 / account | same (Retry-After) **+ 60** (upload) | account | 10 min; 1 h | low (per pasted image) |
| ✅ | `GET /api/chat-images/{id}` | Show a chat image | none | **600** | account / IP | 1 min | high (images in chat) |
| ✅ | (no endpoint: the unfurl worker) | Fetch a linked page for a link preview, on a cache miss | none | **20 / account** (`rl:unfurl:<id>`); over it the line simply gets no preview | account | 1 min | low (one per line with a link) |
| ✅ | `POST /api/streams/{name}/chat/{id}/embed/hide`, `POST /api/groups/{group}/channels/{channel}/messages/{id}/embed/hide`, `POST /api/dm/{name}/embed/hide` | Hide a line's link preview | none | moderation tier / write tier, plus the janny or group mod pace (stream, group) | account | 1 min; 10 min | rare |
| ✅ | `POST /api/chat-videos` | Upload a chat video (10 MB, 30 s) | 5 / account | same (Retry-After) **+ 12** (video-upload) | account | 10 min; 1 h | low (per video) |
| ✅ | `GET /api/chat-videos/{id}` | Play a chat video (Range, 206) | none | **600** | account / IP | 1 min | medium (one request per seek or buffer) |
| ✅ | `GET /api/models`, `/models/{id}`, `/models/{id}/thumb` | Demo VRM models | none | **600** | account / IP | 1 min | low (go-live page) |
| ✅ | `GET /api/notifications` | Inbox | none | **600** | account | 1 min | medium (per open) |
| ✅ | `PUT /api/notifications/read`, `/settings` | Mark read / settings | none | **120** | account | 1 min | low |
| ✅ | `POST /api/errors` | Page error reports | 60 / IP + global cap | same **+ 120 / IP** | IP | 10 min; 1 min | low (on page errors) |
| ✅ | `GET /api/errors` | Read error reports | admin / ops token only | **600** | account / IP | 1 min | rare (admin) |
| ✅ | `GET /api/streams` (home service) | Live list for the home page | none | **300 / IP** | IP | 1 min | high (every home load) |
| ✅ | `GET /chat/{name}`, `GET /chat/{server}/{channel}` (WebSocket) | Open a chat room socket | 8 sockets / IP / room; lines: 2/60 s anon, 3/10 s logged in, 3 at once then 1/s for a test stream's own grant in its own room (the dummy box, `chat.md`); reactions (login only): 10 at once, then 1/s | same **+ 60 opens / IP** | IP | 1 min | medium (per watch/room page) |
| ✅ | `GET /chat/{name}/before`, `/around/{id}` (+ `{server}/{channel}` forms) | Chat history | none | **300 / IP** | IP | 1 min | medium (scrollback) |
| ✅ | `GET /chat/{name}/search`, `/chat/{server}/{channel}/search` | Search chat history | none | **60 / IP** | IP | 1 min | low |
| ✅ | `GET /events` (WebSocket) | Presence & push socket | none | **60 opens / IP** and **20 open at once / IP** | IP | 1 min | medium (one per browser, reconnects) |
| ✅ | events socket `watch` / `unwatch` frames | Subscribe to names/topics | none | **1000 watched at once / socket**, **2000 frames / socket** | socket | 1 min | high on page load (sidebar follows) |
| ✅ | `GET /`, `/health`, `/api/monitor` (monitor box) | Uptime dashboard | none | **120 / IP** (in memory) | IP | 1 min | low (ops only) |
| ✅ | `GET /ws` (video SFU signaling WebSocket) | Publish / watch handshake | peers: 4 / IP / room, 16 / IP, 12 previews / IP | same **+ 60 opens / IP** | IP | 1 min | medium (per watch page, reconnects) |
| ✅ | `GET /voice` (voice SFU WebSocket, the voice server's `/ws`) | Voice channel handshake (`voice.md`) | none (new) | **60 opens / IP** (`limits.rs`) + 4 voice peers / IP | IP | 1 min | low (per voice join, reconnects) |
| ✅ | `GET /thumb/{file}` (video) | Live stream still | none | **3000 / IP** | IP | 1 min | very high (every home card every 5 s) |
| ✅ | `GET /live`, `/viewers`, `/health` (video), `/online` (events), `/health` (chat/events/home) | Internal probes | none | **600 / IP** when reached through Caddy; internal calls not counted | IP | 1 min | high but internal only |
