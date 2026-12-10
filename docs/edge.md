# edge and data node (no GCP)

Two machines run the site.

| machine | where | runs | keeps |
| --- | --- | --- | --- |
| **edge**: OVH b3-8 `40.160.95.7` | Virginia | caddy (TLS, routing), nginx edge cache, fleet, video, voice, stats, agent | nothing that matters: pages, caches, stats history, backups of the node |
| **data node**: the ThinkPad `eve-thinkpad-t490` | home | api ×3, chat, events, home, relay, dummy, postgres, redis, seaweedfs (s3), agent, node-ctl | every account, chat, upload |

They talk over WireGuard `10.66.7.0/24`: the edge is `10.66.7.1` (`wg0`, udp 51820), the node
dials out to it (`wg-slop`, keepalive 25 s, `wg-quick@wg-slop` enabled at boot). The home router
forwards nothing.

```
browser ─ Cloudflare ─ edge caddy :443 ─┬─ signed-out GET /api/*, /watch/* ─ nginx cache ─ caddy :8081 ─┐
                                        ├─ everything else (api, chat, events, home, relay) ───────────┤─ wg ─ ThinkPad
                                        └─ /ws /voice /thumb ─ video, voice (on the edge)             ┘
```

## files

- `fleet/edge.yml`: the edge overlay. `COMPOSE_FILE=docker-compose.yml:fleet/hub.yml:fleet/edge.yml`.
  database, redis, s3, api, chat, events, home and dummy are in the inactive `core` profile, fleet
  reads the node's postgres and redis at `CORE_IP`, video and voice reach the api through caddy's
  internal `:8081` (voice's own redeem, attached, left and beat, the ones with no forwarding headers, go on
  without `X-Forwarded-For`, which the api refuses on them). voice listens on `10.66.7.1:7881` too, so the node's api reaches it at `VOICE_URL`.
  `FLEET_SCALE_REALTIME=1`, because the edge has no chat or events of its own.
- `frontend/Caddyfile.edge`: the edge's caddy. `scripts/deploy.sh` picks it when `COMPOSE_FILE` has
  `fleet/edge.yml`.
- `frontend/edge-cache.conf`: nginx in front of caddy `:8081` for signed-out reads.
- `frontend/maintenance.html`: the page shown while the node is away.
- `fleet/node-core.yml`: added by `scripts/node.sh` when the node runs database, redis or s3. the
  apps use the local `database`, `redis` and `s3`, and postgres and redis are published on the
  node's tunnel address for the edge's fleet.
- `scripts/backup-pull.sh`: the edge pulls a backup from the node every night.
- `scripts/node-host.sh`: once on the node. lid close and sleep do nothing, and docker keeps its
  data in `/home/docker` (`/var` is 22 GB, `/home` 833 GB).

## edge cache

Caddy sends a request to nginx only when it is a `GET`/`HEAD` with no `login=` cookie and no
`Authorization` header. nginx keeps an answer only when the api said so:

- `public, max-age=0, s-maxage=60, stale-while-revalidate=30` (`media::anon_public`): a profile
  (`/api/streamers/<name>`), `/api/groups`, `/api/groups/<group>`, `/api/explore`, `/api/recent`,
  and only when the request was signed out. Signed in, they stay `private, no-store`.
- what already had a public `Cache-Control`: `/api/streams` (5 s), avatars, thumbs, emotes, chat
  pictures and videos (a day), models and assets (a year), `/watch/<name>` (15 s).
- never: anything `private`/`no-store`, anything with `Set-Cookie`, any write, DMs, private groups,
  admin, stats.

Every answer through nginx has `X-Edge-Cache: HIT|MISS|EXPIRED|STALE|UPDATING|BYPASS`. A cached
answer never crosses the tunnel. nginx also serves a stale copy while the node is down.

Check it:

```
curl -sI https://nodentity.xyz/api/streamers/<name> | grep -i -e x-edge-cache -e cache-control   # MISS, then HIT
curl -sI -H 'Cookie: login=<64 hex>' https://nodentity.xyz/api/streamers/<name> | grep -i -e x-edge-cache -e cache-control   # no header, private
```

## share cards (link previews)

Every page the edge serves from `/srv` is `og-shell.html`: `index.html` with its `<title>nodentity</title>`
swapped at build time (`frontend/scripts/share-shell.ts`) for a caddy template action, delimiters `[[og` `]]`:

```
[[og httpInclude (print "/api/og/head" .OriginalReq.URL.EscapedPath)]]
```

Caddy (`share_head` in `frontend/Caddyfile.edge`) asks itself for `/api/og/head/<path>`, which goes
without cookies to nginx (cached 5 min, `s-maxage=300`) and on to the api (`api/src/share.rs`). The
api answers the `<title>`, description, Open Graph and Twitter tags:

- `/groups/<name>`: `join <title>` (`join <title> · nodentity` in `<title>`), the about cut to 150
  (or `<n> members`, `1 member`), theme-color, and `/api/og/groups/<name>.png?v=<hash>`. With no
  title the name loses its `-<tag>` suffix. A private, adult, bot or
  missing group gets the site card, word for word, so nothing about it leaks.
  The url and image use the group's current slug. An old slug (`group_slugs`) gets a 301 to
  `/groups/<slug>` with the rest of the path and the query kept: `@group_page` in the Caddyfile
  sends every `/groups/*` page through the head first and passes anything but a 2xx straight on.
- `/watch/<name>` stays the api's own page (`profile.rs`), with the same tags from `share::watch_head`:
  the live thumbnail when live, else `/api/og/watch/<name>.png`. The description is the status line
  alone (the bio, the offline note, or `online, not live` and the like), with no call to action.
- anything else: the site card, `/api/og/site.png`.

Every value is HTML-escaped, and `[ ] { }` too, because caddy runs the included head as a template.
When the api is down or refuses (429), nginx answers `<title>nodentity</title>` (`@no_head`), and if
even that fails caddy serves the plain `index.html` (`@shell_unshared`), so the page always loads.

The cards are 1200x630 PNGs drawn by resvg with Geist Bold and Geist Mono SemiBold (`api/src/share/`, both OFL). Watch and site
cards: banner or color fill, a dark fade, the icon or the generated face at 160 px and the name.
The site card has `nodentity.xyz` top right and the invite line bottom right. The watch card has the
site logo (`api/src/share/logo.png`, the 192 px app icon) top right and the person's group badge
bottom right, drawn like the chat badge (the group icon or its letter, then the badge words in the
group color), or nothing there with no badge. The badge is in the watch image's `?v=` hash, so a
new badge, color or icon is a new url. Group cards (`group_svg`): the banner or
the dark base, tinted with the group color (the site accent `#4f8bff` when it has none), the icon or
face at 208 px, the name and `<n> members`, a `join now` button in the group color with white or
black text, whichever contrasts more (always at least 4.5:1), and the logo plus
`nodentity.xyz/groups/<slug>` top right, with the `>inb4 dis ip-grabber` greentext (Geist Mono
SemiBold, 29 px `#789922` with a 6 px white outline, no box; the 33 px address and its 57 px logo, which has a 3 px
outline, sit 5 px apart) top left on the same line; the address shrinks before it reaches it. `GROUP_RENDER` is in the group `?v=` hash; bump it when the
group card changes so Discord refetches. At most two draw at once, each api keeps
96 for 10 min, `?v=` changes when the group or profile changes, and `/api/og/*.png` is limited to
30 a minute per address (`share-card` in `ratelimit.rs`).

Check it:

```
curl -s -A 'Discordbot/2.0' https://nodentity.xyz/groups/<name> | grep -e '<title' -e 'og:' -e 'twitter:'
```

## maintenance page

fleet health-checks the node's api every 5 s. When no api is healthy anywhere it writes
`/maint/down` (`MAINT_FLAG`), and caddy serves `frontend/maintenance.html` as `503` with
`Retry-After: 30` and `no-store` for every page, `{"error": ...}` 503 for `/api/*`. When an api is
healthy again fleet removes the flag and the site is back by itself. A request that fails on the
way (502/503/504) gets the same page, so it shows even before the flag.

## stats

The node's agent pushes its samples to the edge's monitor (`PUSH_URL=http://10.66.7.1:3003/push`,
bearer = the node's ops token) every 15 s. Each push measures the link:

- `network`: half the round trip of the push, minus the monitor's own time
- `server`: the node's api answering `/api/health` locally, no network in it
- `data … old`: how old the newest sample was when it arrived, clock offset taken out

They are the **link to the edge** chart on the node's Host tab of https://stats.nodentity.xyz. A
machine that pushes isn't pulled; one that stops pushing for 45 s is pulled again, and after
`DOWN_AFTER` failed pulls it shows `agent DOWN`. No webhook alerts.

## ssh to the ThinkPad from the edge

```
ssh debian@40.160.95.7
ssh thinkpad            # eve@10.66.7.2 over the tunnel
```

`~/.ssh/config` on the edge has `Host thinkpad` (`HostName 10.66.7.2`, `User eve`,
`IdentityFile ~/.ssh/id_ed25519`). The key is in eve's `~/.ssh/authorized_keys` with
`from="10.66.7.1"`, so it only works from the edge over the tunnel. eve runs `sudo` without a password
only for `git`, `docker`, `systemctl` and `~/STREAM/slop-stream-architecture/scripts/*`. The node's
firewall lets only `10.66.7.1` open connections to `10.66.7.2`. The old GCP tunnel is still up on
the node as `wg-gcp` until GCP is gone: `sudo systemctl disable --now wg-quick@wg-gcp`.

## backups

`slop-backup.timer` on the edge (03:17 America/Chicago, `systemctl list-timers slop-backup.timer`)
runs `scripts/backup-pull.sh` as `debian`. It pulls `stream.dump`, `debug.dump` (pg_dump `-Fc`) and `s3.tar.gz` into `/srv/backups/<date>`, keeps
14 days, `/srv/backups/latest` is the newest. Restore on a fresh node:

```
cat stream.dump | ssh thinkpad 'sudo docker exec -i database pg_restore -U stream -d stream --clean --if-exists'
cat s3.tar.gz | ssh thinkpad 'gunzip | sudo docker exec -i s3 tar -C /data -xf -'
```

## deploy

On the edge: `cd ~/slop-stream-architecture && git pull && ./scripts/deploy.sh --images <tag>`
(fleet, agent, video, voice, caddy, nginx). The one thing it hands the node is the pages: the
node's api serves the `/watch/*` html from its own copy, so whenever the edge publishes pages it also
runs `sudo ./scripts/slop-node --pages <tag>` over `ssh thinkpad` (`NODE_PAGES_SSH`, `NODE_PAGES_DIR`
in `.env` move it). That recreates only the one-shot pages container at that tag, saves nothing and
rolls nothing; if ssh fails the deploy warns with the command to run. The monitor is
`./scripts/deploy.sh stats`. On the node, from the edge:

```
ssh thinkpad
cd ~/STREAM/slop-stream-architecture
sudo git pull --ff-only
sudo ./scripts/slop-node --allow-primary --start        # add --tag <tag> to pin one
```

It keeps the saved choice: api ×3, chat, events, home, relay (via the edge, udp 8189), dummy ×1,
database, redis, s3. The first start was:

```
sudo ./scripts/slop-node --services api,chat,events,home,relay,dummy,database,redis,s3 \
  --allow-primary --relay-via-hub 40.160.95.7 --dummy-streams 1 --replicas api=3 --start
```

The edge's hub released the three primary locks to the node first
(`sudo slop-fleet-hub primary release database|redis|s3 hub`) and forwards the relay
(`sudo slop-fleet-hub relay-forward eve-thinkpad-t490`).

## firewall (edge)

Open to the internet: tcp 22, 80, 443; udp 7882 (video), 7883 (voice), 8189 (relay, forwarded to
the node), 51820 (WireGuard). Everything else listens on `10.66.7.1` or `127.0.0.1` only.
