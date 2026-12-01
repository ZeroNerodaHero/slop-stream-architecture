# debugging

how you find out something broke, and what. three layers, each cheap.

- **is the box up** — a monitor polls every box and tells you. our own code: `api monitor`, one container, one json file, one page. it runs on test-machine as the stats site, https://stats.nodentity.xyz, in a compose project of its own (`monitor/`), and the same compose file runs it on a machine of its own, which is the only place that sees test-machine itself die.

**never restart the monitor during app deploys.** a full `./scripts/deploy.sh`, `--pull`, `api`, `frontend`, any named service, `docker compose down` or `up` of the app: none of them stop, restart or recreate it, and nothing you add to them should. only `./scripts/deploy.sh stats` deploys it. a monitor that goes down with the app sees nothing of the outage it is for. how that holds: `docs/metrics.md`, "the monitor and app deploys".
- **what broke for a person** — the pages report their own failures to `/api/errors`. the api keeps them in a separate `debug` database. `/admin` shows them, and so does the monitor, for every box at once.
- **what is the box doing** — `api agent` on every box: cpu, steal, load, memory, swap, disk, network, pressure, and every container's cpu, memory, network, disk io, restarts and uptime, every 15 s. the monitor keeps an hour, a day and a week of it and the stats page graphs it (`docs/metrics.md`). the same pull brings each route's, sql statement's, redis command's and s3, video and voice call's count, errors and p50/p95/p99/max, in a table on the box's tab: where a slow page spends its time.
- **what is the browser being told** — the messages inspector (`status.md`): a setting in the user modal keeps the frames this browser sends and gets on its three sockets (the events socket, which lives in a shared worker and so never shows in a tab's devtools; the chat; the video setup), the last 1000, with a filter, in a panel that floats over the page. tokens are taken out before anything is kept. nothing leaves the browser: frames are not failures, and the report budget below would go in seconds.

built: the health answer, the error reports, the debug database, `/admin`, the monitor (`api monitor`, its page, its compose project with its own caddy), the agent and its graphs, the stats site. not built: a monitor box of its own (the compose file is ready; the machine is not, `docs/metrics.md` says how to move it), a shell script for a one-off look at a box (there is no `status.sh` in the repo), the watcher bot, grafana. see the end.

## the shape

```mermaid
flowchart LR
  subgraph prod["test-machine"]
    pfe[pages] -->|"POST /api/errors<br/>same origin · sendBeacon"| papi[api]
    pstats["monitor · api monitor · own compose project<br/>stats.nodentity.xyz · password"] -->|"health · errors · metrics"| papi
    pstats -->|"/api/metrics"| pagent["agent<br/>docker + /proc"]
    papi --> pdb[(stream db)]
    papi --> pdbg[(debug db)]
    papi -.->|"GET /health"| pvideo[video]
  end
  subgraph dev["dev droplet"]
    dfe[pages] --> dapi[api]
    dapi --> ddb[(stream db)]
    dapi --> ddbg[(debug db)]
  end
  subgraph mon["monitor box · loopback only"]
    monitor["api monitor<br/>polls · remembers · alerts · one page"]
    file[("monitor.json")]
  end
  monitor --> file
  monitor -->|"GET /api/health every 15s<br/>GET /api/errors every minute"| papi
  monitor -->|"same"| dapi
  monitor -->|"webhook on down and up"| you[you]
  you -->|"ssh -L 3002 · http://localhost:3002"| monitor
  you -->|"https://stats.nodentity.xyz · sign-in cookie"| pstats
  you -->|"https://prod-ip/admin · login cookie"| papi
```

## four rules

1. **the monitor is somewhere else, and it pulls.** a dead droplet cannot post "i am dead". and it is our code, built from this repo like everything else: one more `api` subcommand, not a product nobody here has read.
2. **the browser reports to its own origin.** never to the monitor. the droplets have self-signed certs, and a browser silently refuses a cross-origin call to a second self-signed box you never clicked through. same origin also means `sendBeacon` with no cors, the same trick `stop` uses when a tab closes.
3. **debug plumbing can never hurt the app.** its own database, a lazy pool, every failure logged and swallowed, body capped, rate limited. the api starts and serves with the debug database gone.
4. **everything carries `env` and `build`.** which droplet, which commit. without those the error table is noise after the second deploy.

## env and build

- `ENV_NAME` in `.env`: `prod`, `dev`, whatever you call the box. empty or missing, `deploy.sh` writes this machine's hostname into `.env` once (lowercased, `a-z 0-9 -`, 32 chars at most) and never touches a value that is set; an empty value left by hand is `unnamed` in the api. (not `ENV`: `sh` reads `$ENV` as a startup file.) the api puts it in every health answer and every stored error.
- `BUILD`: `deploy.sh`, `ship.sh` and the action set it to the last commit that touched what the images are built from (`image-paths`: `api/`, `video/`, `frontend/` minus the Caddyfile, `Cargo.*`, `.dockerignore`, the workflow; 7 characters; the image tag), plus `-dirty` when those have edits or new files (docs, tests and the script itself do not count), and passes it as a build arg to `pages`, `api`, `video`, `dummy`: in the compose file and again on the `compose build` command line, so the `sudo docker` fallback (which resets the environment) cannot lose it. it is baked into the image, so a container reports the commit it was built from, not the commit on disk. built by hand without `deploy.sh`: `dev`, or `BUILD=$(git rev-parse --short HEAD) docker compose up -d --build`. the pages get it as `__BUILD__` (vite `define`).
- the release: `v<n>`, a git tag the action puts on every push to `main` it built images for (one more than the highest so far; the four images carry it as a second tag, `stream-<x>:v<n>`, and as the label `org.opencontainers.image.version`). not baked into any image: `deploy.sh` works out the highest `v<n>` reaching HEAD (`v<n>+<commit>` when the images are newer than that tag: the action still running, `--build` of unpushed work, a `ship.sh`; `--images v<n>` names one outright) and, once `/api/health` answered 200, runs `api release <version> <commit>` in the api container — one row in `deploys` (`schema.sql`, `api/src/release.rs`) per run that ended well, the newest of which is `version` and `deployed_at` in the health answer. in the database, not `.env`, so a release that moved only the pages is reported without the api container being recreated for it, and a restart does not lose it. before the first release, or on a stack built by hand without `deploy.sh`: `null`.
- the price: a new commit is a new image for every service, cache hit or not. a full `./scripts/deploy.sh` after a commit therefore swaps `video` too and ends every live stream, where before it only swapped what the build changed. the script says so before `up`, the same warning `./scripts/deploy.sh video` prints. `./scripts/deploy.sh --pull` and `./scripts/deploy.sh api` still touch only what changed.

## health

`GET /api/health`:

```json
{ "ok": true, "env": "prod", "version": "v13", "deployed_at": "2026-10-27T19:21:18Z",
  "build": "d668007", "up_secs": 8123,
  "postgres": true, "redis": true, "debug_db": true, "errors_dropped": 0,
  "video": true, "video_up_secs": 8120, "video_build": "d668007", "live": 3,
  "s3": true, "s3_bucket": "stream", "s3_endpoint": "http://s3:8333" }
```

- 200 when postgres and redis answer, 503 otherwise, like before. `deploy.sh` and the image healthchecks still key on the status.
- `version` is the release the last `deploy.sh` run that ended well recorded (`v13`; `v12+a1f05a2` for a tree past the last tag), `deployed_at` when; both `null` before the first. the postgres probe is that very read (the newest row of `deploys`), so a `version` is also proof the database answers. `build` stays the commit the api image was built from: the two differ by design, and `v13` with `build d668007` reads "release 13, whose api is the image from d668007".
- the probes run concurrently, and the optional ones (debug database, video, the bucket) are capped at 1.5s each, so the answer fits inside the image healthcheck's 3s timeout.
- `s3` is whether a `HEAD` of the bucket answered 2xx inside 1.5s. `s3_endpoint` is `http://s3:8333` while `S3_ENDPOINT` is `off`, otherwise the url in `.env`; `s3_bucket` is the bucket name. not part of `ok`: a bucket the api cannot reach does not 503 the site. the container's login is not in this answer.
- `video` is whether `video`'s `GET /health` answered 2xx inside 1.5s (an old video build that still says `ok` counts); `live` is its room count; `video_up_secs` how long it has run; `video_build` its commit, `null` on a build older than this. all `null` when it did not answer. the api already degrades without video, so that is not a 503.
- `errors_dropped`: how many reports the rate limit refused in the current 10-minute window. a number that climbs is a page in a loop somewhere.
- `up_secs` resets when a process restarts. a monitor that sees it go backwards knows "api restarted at 03:12" with no docker access. same for `video_up_secs`.
- `video`'s own `GET /health` is json now: `{ ok, up_secs, build, live }`. still inside the compose network.

the free deep check: `GET /thumb/dummy-mango.jpg` is 200 only when a dummy is publishing *and* ffmpeg is decoding it. with `DUMMY_STREAMS=1` that is the whole media path on that box, end to end, refreshed every 5s. it does not prove udp from outside; that is the watcher bot, later.

## what the pages report

one function, `report()` in `frontend/src/infra/report.ts`. five places call it:

- `<RouterProvider onError>` — a render crash inside a page, once per crash, with react's component stack and the route pattern (`/watch/:name`), so one broken page is one row however many names hit it. `createRoot(root, { onUncaughtError })` stays as the last resort for a crash outside the router (the crash page itself, say).
- `window` `error` — a throw in a handler or a timer. react does not see those.
- `window` `unhandledrejection` — a promise nobody caught.
- `failed` in `watch-atoms.ts` and `publish-atoms.ts` — the ones that matter here: `no video. udp blocked?`, `connection failed`, `connection lost`, `session lost`. these are not crashes, they are the product not working. a failed watch attempt is exactly one report: the page does not retry on its own out of `failed`, the person presses retry.
- `request()` in `api.ts` on a 5xx the api itself answered — the api dying, seen from outside. not caddy's 502/504 while the api restarts, not a network failure (those are the box being down, and the monitor's job). sent after the body is read, so it carries the api's own error text; the path goes without its query string. a go-live refused with a 4xx (reserved name, a claimed name, 409) is not a report: the api said no, nothing broke.

what goes in one report:

| field | what |
|---|---|
| `kind` | `crash` `error` `rejection` `soft` `api` |
| `message` | 500 chars max |
| `stack` | 8000 chars max. the component stack for a crash |
| `page` | `location.pathname`, `/watch/billy` |
| `stream`, `phase` | the stream and the watch/publish phase at the time |
| `build` | `__BUILD__` |
| `ua` | `navigator.userAgent` |
| `extra` | for `soft`: `connectionState`, `iceConnectionState`, and the selected candidate pair from `getStats()` (bytes in and out, rtt, candidate types). that is what separates "udp blocked" from "video is dead" |

the api adds `env`, `ip` (from caddy's `X-Forwarded-For`, like login), `me` (the login, if any) and `at`.

- transport: `navigator.sendBeacon('/api/errors', json)`, fallback `fetch` with `keepalive`. sendBeacon sends `text/plain`, so the api reads the raw body, not the json extractor.
- the same message inside 30s is not sent again. a budget per kind per page load: 20 each, `api` 5; then that kind goes quiet. a render loop otherwise produces thousands, and an api that is down for an hour would crowd out the one crash that mattered.
- a crash shows `CrashPage` ("something broke. a report went out. a reload usually fixes it.", a reload button) instead of react router's default page. it only displays; the report already went.
- production builds emit hidden sourcemaps: a `.map` beside each hashed asset, not referenced from the js, so browsers never fetch it. a minified stack from `/admin` plus that map, through any source-map tool, gives the file and line back.
- `npm run dev` reports too, to whichever backend the proxy points at, with `build: "dev"`.

## the api side

| | route | does |
|---|---|---|
| POST | `/api/errors` | raw body ≤ 16 KB (413 above that), parsed as the json above. 204 always, also when rate limited and when the debug database is down. 400 only for a body that is not that json, or a `kind` outside `crash` `error` `rejection` `soft` `api`. control characters are stripped from every field; `extra` over 2 KB is clipped. 60 per ip per 10 min, 2000 total per 10 min, counted in redis like the login limits: the ip's count is checked first and the total only bumped for a report that passed it, so one page in a loop cannot spend everyone's budget. drops are counted and shown as `errors_dropped` in `/api/health`. redis down: the report is logged, not stored. every accepted report is also one `warn` line in the api log: `docker compose logs -f api` is a working dashboard on day one |
| GET | `/api/errors?limit=&since=&kind=&page=` | newest first, `limit` ≤ 500 (100). needs an admin (below): 401 otherwise, 404 when no admin is configured at all, so the route does not exist for anyone else. 503 `no debug database` when the api has no `DEBUG_DATABASE_URL`; 500 `database error` when it has one and the database does not answer. `since` is rfc3339 ending in `Z`, or url-encoded: a bare `+` in a query string is a space |

who is an admin:

- `ADMIN_NAMES=billy,alice` in `.env`: those accounts, by the login cookie. that is what `/admin` in the pages uses. each name must already have an account on that box (sign up, or `./scripts/deploy.sh passwd <name>`); a name without one is dropped at boot, with an error line in the api log.
- `OPS_TOKEN=<long random string>` in `.env`: `Authorization: Bearer <that>`. for a machine, the monitor later. 16 characters at least; shorter is ignored, with a warn line at boot. `openssl rand -hex 32` makes one.

what a report says about a person: the ip, the login name if there was one, the user agent, and the page path, which for `/watch/billy` is the stream they were watching. kept 14 days, visible to every name in `ADMIN_NAMES` and to whoever holds `OPS_TOKEN`. that is the trade for knowing what broke for whom; keep the admin list short and do not point `/api/errors` at anything that keeps it longer.

## the debug database

a separate **database**, same postgres container. not a table in `stream`, not a schema in it.

- `DEBUG_DATABASE_URL=postgres://stream:${POSTGRES_PASSWORD}@database:5432/debug`. the api makes the database at boot when it is missing (`stream` is the superuser in this compose, its password is `POSTGRES_PASSWORD` in `.env`, which `deploy.sh` makes, and the api already runs its own schema the same way), then its one table.
- a lazy pool, 2 connections, 1s to get one. the api never waits for it and never fails because of it. missing, down, full: the report goes to the log and the request still gets its 204.
- peek: `docker compose exec database psql -U stream -d debug`. wipe: `docker compose exec database psql -U stream -c 'DROP DATABASE debug WITH (FORCE)'`, then `docker compose restart api` and it makes the database again on its way up. `FORCE` because the api's pool keeps a connection open (its healthcheck probes the debug database every 15s); a plain `DROP` says `being accessed by other users`. `pg_dump stream` never sees it.
- rows older than 14 days go, and the table is capped at the newest 20000 rows. housekeeping runs 60s after boot, then hourly.
- a second postgres container with its own volume is the upgrade if this table ever eats the disk. not needed first. a `docker-entrypoint-initdb.d` script was the other way to make the database; it only runs on an empty volume, so an existing droplet would never get it.

```sql
CREATE TABLE IF NOT EXISTS client_errors (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  env text NOT NULL, build text, kind text NOT NULL,
  page text NOT NULL, stream text, phase text, me text, ip text, ua text,
  message text NOT NULL, stack text, extra jsonb
);
CREATE INDEX IF NOT EXISTS client_errors_at_idx ON client_errors (at DESC);
```

## /admin

in the pages, for a name in `ADMIN_NAMES`. the droplet's own `/api/health` at the top (env, build, video, live, uptimes, and "N dropped this window" when the rate limit is refusing reports), then the last errors, newest first, filter by kind and page, click a row for the stack and the extras. refreshes every 10s; after a 401, 404 or 503 it stops polling (nothing will change until someone edits `.env`), and when a refresh fails it keeps the last list with `as of <time>` on it. anyone else sees "log in as an admin".

## the monitor box

`monitor/docker-compose.yml` runs the api image as `api monitor` (`api/src/monitor.rs`), compose project `monitor`: one container, one volume, `restart: unless-stopped`, and a caddy in front under the profile `tls`. on test-machine `./scripts/deploy.sh stats` runs it with `monitor/beside-app.yml`, which puts it on the app's `stream_stats` network as `stats`. on a box of its own (an e2-micro does: it pulls the image, nothing to compile):

```
git clone <repo> && cd slop-stream-architecture/monitor
cp .env.example .env
docker compose --profile tls pull && docker compose --profile tls up -d --no-build
```

with `STATS_TARGETS=prod=https://1.2.3.4,dev=https://5.6.7.8`, `STATS_TOKENS=prod=…,dev=…`, `STATS_ALERT_WEBHOOK=…`, `MONITOR_IMAGE`, `STATS_USER` and `STATS_PASSWORD` in that `.env`. the page is then `https://<its name>` through its caddy, or `ssh -L 3002:127.0.0.1:3002` and http://localhost:3002 without the `tls` profile. moving it off test-machine, step by step: `docs/metrics.md`, "the monitor on a box of its own".

- **stop it**: `docker compose -p monitor stop` (on test-machine, from the repo). `docker compose -p monitor down` removes the containers and keeps the history volume. never with `-v` unless the history should go.
- **logs**: `docker logs -f monitor`. a box going down is a `warn` line with the reason; the monitor itself carries on.

per box in `STATS_TARGETS`:

| every | asks | keeps |
|---|---|---|
| 15s (`CHECK_EVERY_SECS`) | `GET /api/health`, 5s to answer (`/health` when that is a 404 and the box is an agent alone). the self-signed cert is not checked: an ip has no name to check against | up or down and since when; the last answer (build, env, live, video, postgres, redis, debug db, both uptimes); the latency; an hourly tally for the 24h and 7d percentages |
| 60s (`ERRORS_EVERY_SECS`) | `GET /api/errors?limit=50` with that box's token (`STATS_TOKENS=prod=…,dev=…`, or one `OPS_TOKEN` for all) | the newest 100 reports, with stack and extras. a box without a token says so on the page instead |
| 15s (`CHECK_EVERY_SECS`), a probe in `STATS_PROBES` | `GET <url>`, 5s, no redirect followed, no token. any http answer is up (the relay's mediamtx says 404) | the same as a box's health, plus a timing row (kind `probe`) and the misses in its error history |
| 15s (`METRICS_EVERY_SECS`) | `GET /api/metrics` with the same token: that box's agent (`docs/metrics.md`) | the newest sample, and an hour at 15 s, a day at 2 min and a week at 15 min of host and container numbers in `/data/metrics.json`; then the rings of the lines that had errors since, into `/data/errors.json` (500 a line, 20,000 a box, 7 days) |

- **down** is `DOWN_AFTER` (3) failed rounds in a row, dated from the first miss, so one lost packet is not a page. a miss while up shows as "1 missed check: <why>" on the page and nowhere else. **up** again comes with the downtime. an agent that misses as many pulls is an `agent-down` event, and `agent-up` when it is back. all of them go to the log, the page's event list, and `STATS_ALERT_WEBHOOK` when set (an agent going down with its box is left to the box's own alert), as json `{"content": …, "text": …}`: a discord webhook reads the first, slack and most others the second. that webhook is the one thing a monitor cannot keep in-house; leave it empty and the page and the log are the alert.
- the reason is the api's own words when it answered (`503: postgres down`), caddy's code when the api behind it is gone (`502: caddy answers, the api behind it does not`), or the connect error (`tcp connect error: Connection refused`, `no answer in 5s`).
- `up_secs` going backwards is an event too, "api restarted (had been up 3h 12m)", same for video. a new `build` is "api build d668007 → 5ba44d7"; a new `version` is "release v12 → v13". so a deploy reads as two lines and a crash loop as a column of restarts, with no docker access to the box.
- its memory is one file, `/data/monitor.json` in the volume, rewritten after every round as a temp file and a rename. a restart or a rebuild keeps everything; a name removed from `STATS_TARGETS` is forgotten, a renamed one starts over. `docker exec monitor cat /data/monitor.json` is the whole database.
- the page (`api/src/monitor.html`, built into the binary; no node, no vite) polls `GET /api/monitor` every 5s. with more than one box it opens on the machine list, a card per box (up/down/off, cpu, memory, load), a click opens that box and "← machines" at the start of its host line comes back. a box has the host, containers, endpoints and calls tabs. the host tab has the card, in a sidebar whose edge drags from 180 to 600 px: the pill, the 24-hour bar, the health grid (greyed while down, showing the last answer), the events, the error table, a row opening on click, then the host graphs over 1h, 24h or 7d. the rest is in `docs/metrics.md`. plain html and js, every string through `textContent`: the reports come from strangers' browsers.
- the monitor has no login of its own: a caddy in front holds the password (the app's on test-machine, its own `monitor-caddy` elsewhere), or `ssh -L` is the door to its loopback port. `GET /health` on it answers `{ ok, up_secs, targets, build }` for whoever watches the watcher.
- what it is not: proof from outside that video packets flow (the watcher bot, below), or alerts on cpu, memory or disk (the graphs are there, the thresholds are not yet: `docs/metrics.md`).

## the stats site

https://stats.nodentity.xyz is the monitor beside the stack on test-machine: compose project `monitor`, on the app's `stats` network (`stream_stats`) that only caddy shares, its port on loopback only. caddy's `https://stats.nodentity.xyz` block proxies all of it with `Cache-Control: private, no-store` on every answer, and the monitor asks for its own sign-in: a form at `/` until the browser holds a session, a 401 from every `/api/monitor*` data route without one. it watches `STATS_TARGETS` (empty: this box alone, as `https://frontend`) with `STATS_TOKENS` or this box's `OPS_TOKEN`, and posts down and up to `STATS_ALERT_WEBHOOK`. every box runs an `agent` for its numbers, reached at `/api/metrics` with that box's `OPS_TOKEN`.

- **the login**: `STATS_USER=<name>` and `STATS_PASSWORD='<password>'` in `.env`, then `./scripts/deploy.sh stats`. unset, it is the demo login `test` / `test`, and the monitor's log says so at start. a session lasts 7 days, in the monitor's memory: a restart of the monitor signs everyone out. 10 wrong passwords from one address lock it out for 10 minutes (`docs/metrics.md`, "sign in").
- **another vm**: deploy the stack on it with an `OPS_TOKEN` in its `.env`; on test-machine add it to `STATS_TARGETS` (`test-machine=https://frontend,vm2=https://<its ip>`) and its token to `STATS_TOKENS` (`vm2=<token>`); `./scripts/deploy.sh stats`.
- the stats site cannot report test-machine itself down: it is on it. it does report the app on it down (caddy, api, database), since app deploys and outages leave it running. `monitor/` on a box of its own also sees the box die.
- the page goes through the app's caddy, so it is away for the seconds caddy is recreated, unless `STATS_HTTPS_PORT` and a cloudflare origin rule send it to the monitor's own caddy (`docs/metrics.md`, "the page while the app's caddy restarts").

the whole story, what each number means, who can reach what, and the cert: `docs/metrics.md`.

## dev vs prod

a dev *environment* is a second droplet with the same compose and `ENV_NAME=dev` in its `.env` (or nothing, and it is that droplet's hostname). a second stack on the same box does not work, 80/443/7882 collide. laptop dev is already covered: `BACKEND=https://<dev droplet> npm run dev`. the monitor watches both; `env` separates them in every table.

## rolling this out

on a droplet that already runs the stack, the first update is by hand, once: `./scripts/deploy.sh --pull` would run the *old* script, which knows nothing about `BUILD` (and does not hand over to the pulled one), so every image it rebuilt would say `dev`, and later pulls would relabel only what they rebuild. instead:

1. `git pull --ff-only`.
2. in `.env`: `ENV_NAME` (or leave it empty for the hostname), `ADMIN_NAMES`, `OPS_TOKEN` (16+ characters). `./scripts/deploy.sh` appends the missing keys with their defaults, but set them now so the first boot has them.
3. every name in `ADMIN_NAMES` needs an account on that box already: sign up at `/signup`, or `docker compose exec api api passwd <name>` after the api is up. a name without one is dropped at boot with an error line, and `/admin` says "admins only" for it.
4. `./scripts/deploy.sh`, the full one. this round `video` restarts anyway: the new image carries `BUILD`, so it is a new image whatever the cache says. live streams end once.
5. `curl -k https://<ip>/api/health`: `version` is the release the deploy recorded (`v<n>`; `null` until a run ended well after the first tag), `build` is the image tag (the last commit that touched `image-paths`; HEAD when that was the last commit), `debug_db` true, `video` true, `video_build` the same sha. then `/admin` as one of the admin names.

from then on `./scripts/deploy.sh --pull` is the normal update again, and it rebuilds only what the pull changed.

## later, not now

- **the media check**: `GET /thumb/dummy-mango.jpg` is 200 only while a dummy publishes *and* ffmpeg decodes it, the whole media path on that box end to end, refreshed every 5s. one more request in `probe`, with the name per box in `.env`. it still does not prove udp from outside; that is the bot.
- **watcher bot**: a headless webrtc client that subscribes to a dummy from the monitor box and counts frames. the only check that proves udp from outside. small, in rust, same crate, run by `api monitor`.
- **grafana + prometheus + loki**: when there is a second video box and you want egress per box and every container's logs searchable in one place. `/metrics` on video and chat is item 5 in `kubernetes.md`.
- **certificates the monitor can check**: the boxes have `nodentity.xyz` behind cloudflare now, and the monitor sits behind caddy with a login (the stats site), but each origin still has a self-signed cert, so the monitor checks none. a cloudflare origin ca cert per box, and the monitor pinning it, would close that.

## watch startup timings

`frontend/src/infra/watch-perf.ts`: every watch attempt puts its phases on the performance timeline as `watch:<phase>` marks, and `watch:<phase>` measures from the origin (the press on the link when the page took the peer the press warmed, the boot script's start when the page took what index.html's boot script made, else the start of the attempt): `press` or `boot`, `start`, `peer`, `offer`, `ws-open`, `grant`, `setup-sent`, `answer`, `ice-connected`, `first-frame` (`playing` on `#video`). The setup goes out on the warm socket as soon as the offer is ready, beside the grant rather than after it, so `setup-sent` and often `answer` land before `grant`; the page still shows nothing of the stream until the grant says live. They show in devtools' performance panel. `?perfdebug=1` on the url, or `localStorage.perfdebug = '1'`, prints the line with `console.debug` at the first frame (illustrative timings, not a measurement):

```
[watch perf] press 0 · peer 3 · offer 7 · start 172 · ws-open 418 · setup-sent 419 · grant 576 · answer 744 · ice-connected 1161 · first-frame 1694 ms
```

From outside, `node watchperf/measure.js <label>` (kept beside the worktrees, not in the repo) loads `/watch/<a|b|c|d>` cold ten times and presses a link on home ten times, and writes the medians and p90s per phase to `watchperf/<label>.json`. `THROTTLE=<kbit/s>,<ms>` puts chrome's network emulation on the page, to compare two builds served locally as if from far away. `node watchperf/profile.js` prints a cold load's resource timings: the document, every script and stylesheet (bytes on the wire and decoded, start and end), the api calls before the grant, and the grant's own phases.

### a cold load

measured on prod (2026-11-20, median of 6 cold loads, ms from navigation start, a laptop ~90ms from the box):

| | ms |
|---|---|
| tcp + tls | 0 → 185 |
| the document (`/watch/<name>` from the api) | → 361 |
| the main bundle, 345 kB on the wire (1.1 MB js), and the css | 364 → 1322 |
| `watch:start` (the bundle ran, react rendered the page) | 1376 |
| the grant | 1384 → 1499 (115, one round trip) |

so ~70% of the time to the grant was the bundle coming down: one connection, in tcp slow start, where every ~14 kB more is part of another round trip. parsing and running it was ~50ms, the grant itself one round trip. the video socket, opened at `start` too, was open ~365ms later (its own tls handshake), and that, not the grant, held the setup back.

what changed for it:

- **index.html's boot script** (an inline script, before the bundle): on `/watch/<name>` it asks for the grant and makes the peer with its offer and opens the video socket at once, at ~360ms, the same things a press warms. `start` takes them (`takeBoot` in `watch-atoms.ts`), so by the time the bundle runs the grant is in and the socket open, and the setup goes at `start`.
- **the pages split**: groups, a group, go live, admin, log in, sign up and oauth are chunks of their own (`router.tsx`, `React.lazy`). a stream's page loads ~980 kB of js, not 1.1 MB (home and the watch page stay in the main bundle).
- **brotli 11 built beside every asset** (`frontend/scripts/precompress.mjs`, the Caddyfile's `precompressed br`): the js a stream's page loads is ~250 kB on the wire, not 345 kB.

the rest of a cold load is the box's: the document's ~180ms of tls and ~170ms to its first byte, and after the setup one round trip for the answer and ice plus dtls (~0.5-0.8s). what would cut it further is in `.slop-fixes/firstframe-notes.md` (a note beside the worktrees, not in the repo): the boot script sending the setup itself, the grant inside the document, a cdn, more cpu for the box.

## code

- `api/src/debug.rs` — the debug database (create, schema, lazy pool, retention), `POST` and `GET /api/errors`, the admin check.
- `api/src/main.rs` — the wider `/api/health`, `ENV_NAME`, `BUILD`, `started`.
- `video/src/main.rs` — json `/health`.
- `api/src/timings.rs`, `video/src/timings.rs` — each process's timings on `:9300`: routes, calls, sessions and their direction (`docs/metrics.md`).
- `frontend/src/infra/report.ts` — `report()`, the window hooks, the peer snapshot.
- `frontend/src/main.tsx`, `router.tsx`, `app/CrashPage.tsx`, `app/admin/AdminPage.tsx`, the two atoms files, `infra/api.ts`.
- `docker-compose.yml`, `deploy.sh`, the four dockerfiles (`api/`, `video/`, `video/Dockerfile.dummy`, `frontend/`), `.env.example` — `BUILD`, `ENV_NAME`, `ADMIN_NAMES`, `OPS_TOKEN`, `DEBUG_DATABASE_URL`.
- `api/src/monitor.rs` — `api monitor`: the rounds, the events, the file, the webhook, the metrics history, `GET /api/monitor`, `GET /api/monitor/metrics`, `/timings`, `/architecture`. `api/src/monitor.html` — its page. `api/src/architecture.rs` and `architecture.json` — the containers graph.
- `api/src/agent.rs` — `api agent`: the host and container numbers, `GET /api/metrics`. `docker-compose.yml` (`agent`, the `stats` network), the Caddyfile's stats block, `deploy.sh stats`. `api/Cargo.toml` gives reqwest a tls stack for it (rustls with ring, which the tree already had).
- `monitor/docker-compose.yml`, `monitor/Caddyfile`, `monitor/.env.example` — the monitor's own compose project and caddy, on test-machine or a box of its own. `monitor/beside-app.yml` — the overlay that puts it on the app's `stream_stats` network on test-machine.
- `test/errors.js` — a report lands, a bad body is 400, the route hides without an admin, health has the new fields, a thrown error in the page shows up in the api log, `/admin` renders. a step it cannot check off-box (no `OPS_TOKEN`) is `SKIP`, not `PASS`; locally it deletes the rows it inserted afterwards.
- `test/monitor.js` — local only: runs the monitor's compose file as a throwaway project on the stack's network, watching this stack and a dead address. up with the stack's own build, down with a reason after `DOWN_AFTER` rounds, error reports pulled when there is a token (`SKIP` otherwise), the local box's host and container numbers through its agent (`SKIP` without a token), the page shows both and draws a box's graphs, a restart keeps the events. removes everything it made.
