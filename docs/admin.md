# admin site

`https://admin.nodentity.xyz`: user and group search for site admins. Its own service, apart from the
main site: `admin/api` (a small Rust server) and `admin/web` (Vite + React, served by its own caddy),
in their own compose project `admin` on the data node (eve). It reads, and writes one thing: a user's group cap.

## who gets in (for now)

While the site is being built it has one shared login, a username and a password from the node's
`.env`: `ADMIN_LOGIN_USER` and `ADMIN_LOGIN_PASSWORD` (`test` / `test` today, and the compose
default when unset). OAuth with the main site's accounts comes later and replaces it.

- `POST /api/login {username, password}`: both are compared as sha-256 digests in constant time,
  and both are always compared. a wrong pair is `401 wrong username or password`.
- failed logins are counted per ip in redis (`adminsite:fails:<ip>`, 10 min). after 10 fails that
  ip gets `429 too many tries, wait a bit` until the window ends, the right pair included.
- a right pair sets `admin_session` (HttpOnly, Secure, SameSite=Strict, Max-Age 12 h). redis keeps
  `adminsite:session:<sha256 of the token>` for 12 h, holding a mark of the current username and
  password, so changing either in `.env` and redeploying closes every open session.
- `POST /api/logout` deletes the session and clears the cookie.
- `GET /api/me` is `{"user": "test"}` or `{"user": null}`.

Every data call (`/api/users`, `/api/groups`) checks the session server-side; without one it is
`403 log in needed`. There is no signup.

## admin accounts

Next to the env login, admins can have their own accounts, in `admin_accounts` (migration
`0045-admin-accounts`): username, an argon2id hash (the main api's params: m=19456 KiB, t=2, p=1),
a `generation`, who made it, last login, revoked at and by, and a `streamer_id` left empty for a
later sign-in through the main site. Rows are never deleted.

- the admins page (`/admins`) lists them with the env login on top. add admin, new password and
  revoke each go through a confirm. add and new password show a 32-byte random password
  (base64url, 43 characters) once in a modal with a copy button. it is not stored, logged or sent
  again, only its hash is kept.
- `POST /api/login` tries the env pair first, then the account. a missing or revoked account still
  runs one argon2 check against a dummy hash. fails count per ip and per username
  (`adminsite:fails:u:<sha256 of the name>`), 10 in 10 min each.
- an account session keeps `acct:<id>:<generation>` in redis and is checked against the row on
  every call. new password and revoke both change the generation, and revoke sets `revoked_at`,
  so that account's open sessions end on their next call. a new password for yourself sets you a
  fresh cookie.
- `409` refusals: `you can't revoke yourself`, `can't revoke the last admin` (active accounts in
  the table; the env login doesn't count and can't be revoked), `already revoked`,
  `that admin is revoked`, `that name is taken` (the env username is taken too). revokes take
  an advisory lock so two at once can't drop the last one.
- the audit log gets `admin.created`, `admin.password_reset`, `admin.revoked` and `admin.refused`
  (with `attempt` and `reason`), each with `target_name` and `admin_id`. `login`, `login.failed`
  and `logout` carry `username`.
- break glass, on the node: `./scripts/deploy.sh admin add <name>` runs `admin-api add <name>` in
  the container and prints the new password once.

admin_rw may `SELECT (id, revoked_at)`, `INSERT (id, username, password_hash, created_by)` and
`UPDATE (password_hash, password_set_at, generation, revoked_at, revoked_by, last_login_at)` on
`admin_accounts`, never `DELETE`. admin_ro reads its columns. `scripts/admin.sh` grants them once
the table exists.

The first version's gate password plus main-site handoff (`ADMIN_GATE_PASSWORD`, `ADMIN_NAMES`) is
gone from the admin service. `GET /api/admin-site/enter` is still in the main api, unused, so the
api did not need a roll; it goes when the main api next changes for OAuth.

## what it reads

`GET /api/users?q=&page=` (name, uuid or oauth email) and `GET /api/groups?q=&page=` (slug, title,
badge, tag or owner name), 25 a page, exact name first, newest next. Rows carry `avatar` / `icon`
(the epoch the picture changed, or null); the page loads them from the main site's
`/api/streamers/<name>/avatar?v=` and `/api/groups/<name>/icon?v=` (the admin CSP allows
`img-src https://nodentity.xyz`). A user with no picture gets the same generated face the main site
draws (`admin/web/src/generated-face.ts` and `avatar-data.ts`, copied from `frontend/`); a group with no
icon gets its badge on its color. The user page shows faces in the header and on the streams they mod,
and group icons on each group row.

`GET /api/users/<uuid>` is one user in depth: name, bio, about, status, offline note, joined, last
seen (newest `logins.last_seen`), renamed, chat settings, the avatar version, linked oauth accounts
(provider, display name, email), primary group, every group with owner flag, primary flag, joined
date and group roles, group bans and live timeouts, stream bans and live stream timeouts, the
streams they janny (`mod_of`: id, name, avatar), site janny, stream sessions (count, last start, peak, live now), stream
destinations (platform, name, on/off only), counts (chat lines, dms sent and received, followers,
following, groups), and the newest 20 admin log lines about them.

Who they follow and who follows them is not read, only the two counts; friends and requests are
left out on purpose.

`GET /api/groups/<slug>` is one group in depth, view only: title, badge and color, tag, made,
public and adult flags, tab title, icon version, owners, up to 200 members (owners first, with
primary flag, joined date and group roles), channels (text and voice), roles with member counts,
up to 100 emotes (`:name:`, drawn from the main site's `/api/emotes/<id>`), and counts: members,
joined this week, bans, live timeouts. Message stats come from the chat streams in redis
(`chat:<group>/<channel>`, the newest 500 lines a channel, `chat_lines` is empty while
`CHAT_PERSIST` is off): per channel lines kept and last line, and for the group lines in the last
24 h and 7 d, distinct senders in 7 d, and the last line. Only stream ids (times) and `uid` are
used; text is dropped and never sent. `messages_capped` says a channel hit 500, so counts are a
floor. Clicking anywhere on a groups row opens it.

The admin api reads as `admin_ro`, a postgres role with `default_transaction_read_only`, a 5 s
statement timeout, and `SELECT` on only these columns:

| table | columns |
| --- | --- |
| streamers | id, name, created_at, is_test, bio, about, status, offline_note, renamed_at, offline_at, chat_mode, external_chat, avatar_at, groups_cap |
| groups | name, title, tag, badge, color, created_at, public, adult_content, icon_at, tab_title |
| memberships | user_id, group_name, owner, joined_at, is_primary |
| oauth_identities | user_id, provider, email, display_name, created_at |
| site_jannies | user_id, added_at |
| logins | user_id, last_seen |
| bans | group_name, user_id, by_id, reason, banned_at |
| timeouts | group_name, user_id, until, reason |
| stream_bans | stream_id, user_id, reason, banned_at |
| stream_timeouts | stream_id, user_id, until, reason |
| stream_jannies | stream_id, user_id |
| stream_sessions | streamer, started_at, ended_at, peak_viewers |
| stream_destinations | user_id, platform, external_name, enabled, created_at |
| chat_lines | user_id |
| channels | server, name, kind, created_at, position |
| group_emotes | id, group_name, name, created_by, created_at |
| dms | from_id, to_id |
| follows | follower_id, followed_id, followed_at |
| roles | id, group_name, name, color |
| role_members | user_id, role_id |

No password hashes, login tokens, oauth tokens, stream keys or urls, message or dm text.

## what it writes

Only `streamers.groups_cap`, the most groups one login may own (migration `0037-groups-cap`, 1 to 100,
null means the site default `GROUPS_PER_OWNER`, 2 unless set). The main api reads
`COALESCE(groups_cap, GROUPS_PER_OWNER)` when making a group, naming an owner, handing a group on, and
for `groups_per_owner` in `/api/groups/explore`.

- `PUT /api/users/<uuid>/groups-cap {"cap": 5}` sets it, `{"cap": null}` puts it back to the default.
  The user page has a number, save and reset, each asking to confirm first.
- writes go through `admin_rw`, which holds only `SELECT (id)` and `UPDATE (groups_cap)` on
  `streamers`. Nothing else: group memberships are still read-only, with no add, remove or roles routes.

### the admin log

`/var/lib/admin-audit/actions.jsonl` in the `admin_admin-audit` docker volume. Each cap change appends
`{"action": "groups_cap.set", "actor", "ip", "target_id", "target_name", "from", "to"}`; the user page
shows the newest 20 lines about the user, the older `group.add` / `group.remove` lines included.

## look

Orange accent on paper and dark (`--primary-color` `255 140 58` dark, `160 62 0` paper, 4.5:1 or
better on every background), an orange favicon and `theme-color`. Always block shape (`data-shape="block"` in
`index.html`, square radius tokens), with no shape button. The main site is unchanged.

## where it runs

```
browser ─ Cloudflare (admin A record, proxied) ─ edge caddy :443 admin.nodentity.xyz
        ─ wg ─ eve 10.66.7.2:4600 admin-web (caddy) ─ admin-api :4700 ─ database, redis (stream_default)
```

- `frontend/Caddyfile.edge`: the `https://admin.nodentity.xyz` site, `reverse_proxy {$ADMIN_UPSTREAM:10.66.7.2:4600}`.
  fleet leaves the dial alone: 4600 is no fleet service's port.
- `admin/docker-compose.yml`: `admin-web` publishes only on `ADMIN_BIND` (the node's tunnel address,
  never `0.0.0.0`); `admin-api` has no port and joins `stream_default` for `database` and `redis`.
- nothing is opened on the home router or the node's lan.

## deploy

On the node, from the repo:

```
./scripts/deploy.sh admin          # make ADMIN_DB_PASSWORD, ADMIN_RW_DB_PASSWORD, ADMIN_LOGIN_USER, ADMIN_LOGIN_PASSWORD if missing, both roles, build, up, health
./scripts/deploy.sh admin status
./scripts/deploy.sh admin logs 200
```

Change the login: set `ADMIN_LOGIN_USER` and `ADMIN_LOGIN_PASSWORD` in the node's `.env`, then
`./scripts/deploy.sh admin`. open sessions close.

The edge needs only its caddy reloaded after a pull that changes `frontend/Caddyfile.edge`.

The api must be on `0037-groups-cap` before `./scripts/deploy.sh admin` runs, since the grants name
`groups_cap`.
