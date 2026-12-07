# admin site

`https://admin.nodentity.xyz`: user and group search for site admins. Its own service, apart from the
main site: `admin/api` (a small Rust server) and `admin/web` (Vite + React, served by its own caddy),
in their own compose project `admin` on the data node (eve). Read-only for now.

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
badge, tag or owner name), 25 a page, exact name first, newest next.

The admin api connects as `admin_ro`, a postgres role with `default_transaction_read_only`, a 5 s
statement timeout, and `SELECT` on only these columns:

| table | columns |
| --- | --- |
| streamers | id, name, created_at, is_test |
| groups | name, title, tag, badge, color, created_at, public, adult_content |
| memberships | user_id, group_name, owner, joined_at |
| oauth_identities | user_id, provider, email |
| site_jannies | user_id |

No password hashes, logins, avatars, chat or dms. `./scripts/deploy.sh admin role` (re)makes the role
and its grants from `ADMIN_DB_PASSWORD`.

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
./scripts/deploy.sh admin          # make ADMIN_DB_PASSWORD, ADMIN_LOGIN_USER, ADMIN_LOGIN_PASSWORD if missing, admin_ro, build, up, health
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
