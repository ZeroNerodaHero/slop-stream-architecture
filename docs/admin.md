# admin site

`https://admin.nodentity.xyz`: user and group search for site admins. Its own service, apart from the
main site: `admin/api` (a small Rust server) and `admin/web` (Vite + React, served by its own caddy),
in their own compose project `admin` on the data node (eve). It reads, and it can add a user to a
group or remove them from one.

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

The first version's gate password plus main-site handoff (`ADMIN_GATE_PASSWORD`, `ADMIN_NAMES`) is
gone from the admin service. `GET /api/admin-site/enter` is still in the main api, unused, so the
api did not need a roll; it goes when the main api next changes for OAuth.

## what it reads

`GET /api/users?q=&page=` (name, uuid or oauth email) and `GET /api/groups?q=&page=` (slug, title,
badge, tag or owner name), 25 a page, exact name first, newest next. Rows carry `avatar` / `icon`
(the epoch the picture changed, or null); the page loads them from the main site's
`/api/streamers/<name>/avatar?v=` and `/api/groups/<name>/icon?v=` (the admin CSP allows
`img-src https://nodentity.xyz`), with a letter when there is none.

`GET /api/users/<uuid>` is one user in depth: name, bio, about, status, offline note, joined, last
seen (newest `logins.last_seen`), renamed, chat settings, the avatar version, linked oauth accounts
(provider, display name, email), primary group, every group with owner flag, primary flag, joined
date and group roles, group bans and live timeouts, stream bans and live stream timeouts, the
streams they janny, site janny, stream sessions (count, last start, peak, live now), stream
destinations (platform, name, on/off only), counts (chat lines, dms sent and received, followers,
following, groups), and the newest 20 admin log lines about them.

Friends are mutual follows. A one-way follow is a request: `requests_sent` (they follow, not
followed back) and `requests_received` (follows them, not followed back). Up to 600 follows are
read; `follows_capped` says when there are more.

`GET /api/groups/<slug>/roles` lists a group's roles for the add picker.

The admin api reads as `admin_ro`, a postgres role with `default_transaction_read_only`, a 5 s
statement timeout, and `SELECT` on only these columns:

| table | columns |
| --- | --- |
| streamers | id, name, created_at, is_test, bio, about, status, offline_note, renamed_at, offline_at, chat_mode, external_chat, avatar_at |
| groups | name, title, tag, badge, color, created_at, public, adult_content, icon_at |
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
| dms | from_id, to_id |
| follows | follower_id, followed_id, followed_at |
| roles | id, group_name, name, color |
| role_members | user_id, role_id |

No password hashes, login tokens, oauth tokens, stream keys or urls, message or dm text.

## what it writes

Two calls, both behind the login, both `POST` with `content-type: application/json` (else `415`),
and refused with `403 cross-site write refused` when `Origin` is not this host or `Sec-Fetch-Site`
is not `same-origin`. With the `SameSite=Strict` cookie that is the csrf guard.

- `POST /api/users/<uuid>/groups {group, role}`: role is `member`, `owner` or one of the group's
  role ids (also added to `role_members`). Refused: the `bot` group, a group that does not exist,
  already in it, banned there (`unban first`), 100 groups already (the main site's
  `GROUPS_PER_MEMBER`), a role from another group. It takes the main api's per-user membership
  lock, so it can't race a join past the limit.
- `POST /api/users/<uuid>/groups/remove {group}`: drops the membership and that group's roles.
  Refused: the bot group, not in it, the last member (the main site would delete an empty group),
  the last owner while others remain.

Both publish the main site's `joined` / `left` (`by: kick`) group event on the redis `events`
stream, so open rooms update. A removed user who is in that group's voice stays until they leave.

Writes go through a second role, `admin_rw` (no `default_transaction_read_only`, 5 s timeout):

| table | grants |
| --- | --- |
| streamers | SELECT (id, name) |
| groups | SELECT (name) |
| memberships | SELECT (name, group_name, user_id, owner), INSERT (name, group_name, user_id, owner), DELETE |
| bans | SELECT (group_name, user_id) |
| roles | SELECT (id, group_name) |
| role_members | SELECT (user_id, role_id), INSERT (user_id, role_id), DELETE |

### the admin log

No migration: every write appends a json line to `/var/lib/admin-audit/actions.jsonl` in the
`admin_admin-audit` docker volume (`at`, `actor` (the admin login), `ip`, `action` `group.add` or
`group.remove`, `target_id`, `target_name`, `group`, `role`), fsynced inside the database
transaction, before the commit. If the line can't be written the change rolls back
(`503 audit log failed, nothing changed`). The same line goes to `docker logs admin-api`. Read it
on the node with `sudo docker exec admin-api cat /var/lib/admin-audit/actions.jsonl`.

`./scripts/deploy.sh admin role` (re)makes both roles and their grants from `ADMIN_DB_PASSWORD` and
`ADMIN_RW_DB_PASSWORD`, and deploy makes either password when missing.

## look

Orange accent on paper and dark (`--primary-color` `255 140 58` dark, `160 62 0` paper, 4.5:1 or
better on every background), an orange favicon and `theme-color`. The shape button cycles block,
soft and bubble (`data-shape`, the main site's radius tokens). The main site is unchanged.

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

## next: a group cap per user

The cap is `GROUPS_PER_OWNER` (default 2, `api/src/groups.rs`). The plan:

- an append-only migration: `streamers.groups_cap integer` (null is the default cap), with a check
  of 1 to `GROUPS_PER_MEMBER`.
- `make_group` reads `COALESCE(groups_cap, s.groups_per_owner)`; `/api/me`, login and `/api/groups`
  send the account's own cap, and the create dialog reads it instead of the site-wide number.
- on the admin site, a cap field on each user row. writes need a second role (`admin_rw`, `UPDATE
  (groups_cap) ON streamers` only) or a call into the main api, and an `admin_log` row per change.
