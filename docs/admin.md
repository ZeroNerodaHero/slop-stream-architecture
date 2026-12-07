# admin site

`https://admin.nodentity.xyz`: user and group search for site admins. Its own service, apart from the
main site: `admin/api` (a small Rust server) and `admin/web` (Vite + React, served by its own caddy),
in their own compose project `admin` on the data node (eve). Read-only for now.

## who gets in

Two locks, both server-side, checked on every `/api/*` call except `/api/health`, `/api/me`,
`/api/gate`, `/api/enter` and `/api/logout`:

1. **the gate**: one password, `ADMIN_GATE_PASSWORD` in the node's `.env` (`test` when unset, while
   the site is being built). `POST /api/gate {password}` compares sha-256 digests in constant time,
   20 tries per ip per 10 min, and sets `admin_gate` (HttpOnly, Secure, SameSite=Strict, 12 h). The
   redis entry keeps a mark of the password, so a new password closes every open gate.
2. **an admin login**: the same admins as the main site, `ADMIN_NAMES` pinned in `admin_pins`
   (`docs/jannies.md`). The main `login` cookie is host-only on `nodentity.xyz`, so the admin site
   never sees it. Instead:
   - the page links to `https://nodentity.xyz/api/admin-site/enter` (`api/src/admin_site.rs`).
   - the main api reads the `login` cookie. no login: `303 /login`. not an admin: `403 admins only`.
     an admin: a one-time 64-hex code in redis (`adminsite:code:<sha256>`, 60 s, only the hash is
     kept), and `303 https://admin.nodentity.xyz/api/enter?code=…` (`ADMIN_SITE_URL` overrides).
   - the admin api takes the code with `GETDEL`, checks the account is an admin again, and sets
     `admin_login` (HttpOnly, Secure, SameSite=Strict, 12 h, `adminsite:login:<sha256>` in redis).

Anyone else gets `403` with `{"error","need"}`, `need` one of `gate`, `login`, `admin`.
`POST /api/logout` drops both. There is no signup.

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
| admin_pins | name, user_id |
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
./scripts/deploy.sh admin          # make ADMIN_DB_PASSWORD if missing, admin_ro, build, up, health
./scripts/deploy.sh admin status
./scripts/deploy.sh admin logs 200
```

Change the gate: set `ADMIN_GATE_PASSWORD=…` in the node's `.env`, then `./scripts/deploy.sh admin`.
Add an admin: their handle in `ADMIN_NAMES` in the node's `.env`, then roll the api
(`sudo -n ./scripts/slop-node --tag <tag> --roll api`, it pins the name) and `./scripts/deploy.sh admin`.

The edge needs only its caddy reloaded after a pull that changes `frontend/Caddyfile.edge`.

## next: a group cap per user

The cap is `GROUPS_PER_OWNER` (default 2, `api/src/groups.rs`). The plan:

- an append-only migration: `streamers.groups_cap integer` (null is the default cap), with a check
  of 1 to `GROUPS_PER_MEMBER`.
- `make_group` reads `COALESCE(groups_cap, s.groups_per_owner)`; `/api/me`, login and `/api/groups`
  send the account's own cap, and the create dialog reads it instead of the site-wide number.
- on the admin site, a cap field on each user row. writes need a second role (`admin_rw`, `UPDATE
  (groups_cap) ON streamers` only) or a call into the main api, and an `admin_log` row per change.
