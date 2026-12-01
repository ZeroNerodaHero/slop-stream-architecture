# rolling deploys and replicas

build order steps 0 to 10 are built on `feat/rolling-deploys` (fleet state that survives a restart, caddy's `stream_close_delay` and one-push sync, the in-process drain, replicas and tiers, rolls, the Caddyfile fallback, `replicas.py`, the node's and the hub's rolls, stats, realtime across instances), and so is step 12, the container roll test (`test/fleet/roll-test.sh`) with `docs/fleet.md` and `docs/scripts-and-config.md` brought up to date. step 11, the browser's 3s hold and the legacy sockets' jitter, is still the plan. the container suites (`test/fleet/*.sh`) were written without docker: `node-test.sh` and `deploy-roll-test.sh` run on the host, and `fleet-test.sh` has run on linux (podman), but `roll-test.sh` still needs its first run there. `FLEET_SCALE_REALTIME` stays off by default (the routing part of design 1, and `docs/fleet.md`, routing, say how to turn it on). the audit below was read from the code on `main` at `a76b2be`; where a step changed what it describes, the step's "as built" notes say so. paths are from the repo root.

## what billy asked for

in his words:

- "implement rolling deploys"
- "have like a paramter to set on how much api instances each thing has. i want test machine api to be a backup but the think pad runs like 3 instances of the api"
- "each one reloads after the next can we daisy chain basically by doing hte following when we start a restart we have the docker emit like a restarting thing then when it is done it emits its done and we do a counter"
- "do this for all the services except for dummy"
- "have it so it that we have multiple instances of things connected to the client and then also update the fe to have logic for this"

what that means here:

1. a count per machine and per service: the thinkpad (`eve-thinkpad-t490`, `10.66.0.3`) runs 3 `api`, and can run more than one `chat`, `events` and `home`. the hub (test-machine, the GCP VM) keeps 1 of each by default and is the backup.
2. a deploy restarts one instance at a time. each one says "restarting", is drained, comes back on the new image, says "done", and a counter goes `k/N`. never all at once. an instance that doesn't come back healthy is rolled back and the roll stops.
3. the browser holds sockets to whichever instance it got, survives its instance going away without a flash, and catches up on what it missed.

## where things stand today

- `fleet` (`api/src/fleet.rs`) knows one instance per service per machine. `SERVICES` (`fleet.rs:41`) pins the port: api 4000, chat 4100, events 4101, home 4102, relay 8889 (checked on 9300). `NodeInfo.services` is a set of names (`fleet.rs:151`), `checks` is keyed by service name (`fleet.rs:152`).
- `Fleet::upstreams` (`fleet.rs:182`) puts every healthy node instance and `@hub` in one list sorted by priority, and `load_balancing()` (`fleet.rs:581`) sets caddy's `first` policy. so today the best upstream takes everything and the rest only get traffic when it is down: failover, not balancing.
- caddy finds the routes fleet owns by their hub dial (`api:4000`, `chat:4100`, `events:4100`, `home:4100`, `relay:8889`; `walk`, `fleet.rs:591`), so the hub's dial must stay in the list or fleet loses the route.
- `sync_caddy` (`fleet.rs:630`) sends one admin request per changed path (upstreams, then health_checks, then load_balancing, per route).
- the node side (`scripts/fleet/node.py`) runs services with `docker compose -p stream -f docker-compose.yml -f fleet/node.yml`, container names `<service>-<node>` (`fleet/node.yml`). `restart` (`node.py:521`) is `up -d --force-recreate` with no drain. `stop` (`node.py:505`) deregisters the whole service from fleet, sleeps `DRAIN_SECS` (30), then `compose stop -t 30`.
- the hub side (`scripts/deploy.sh`) swaps `api chat events home agent` in one `compose up -d` (`redeploy_service`, `deploy.sh:803`), then `check_swapped` waits for them. every app process on the hub restarts at the same moment.
- `FLEET_SCALE_REALTIME` (`fleet.rs:679`, passed by `fleet/hub.yml`) keeps `chat` and `events` hub-only unless it is `1`, because their fan-out "hasn't been proven with two instances" (`docs/fleet.md`, routing). the audit below proves the fan-out and finds what else is in the way.

## design

### 1. replicas: how many of each, where

**the setting.**

- node: `sudo ./scripts/slop-node --replicas api=3,chat=2,events=2,home=1`. saved as `REPLICAS=api=3,chat=2,events=2,home=1` in `/etc/slop-node/node.env` next to `NODE_SERVICES`. a service not named stays at 1. `i` in the manager asks for it too (`r` restarts, and rolls an app service). allowed: `api`, `chat`, `events`, `home`, each 1 to 8. `relay` and `dummy` are refused (see "what is not rolled").
- hub: `API_REPLICAS`, `CHAT_REPLICAS`, `EVENTS_REPLICAS`, `HOME_REPLICAS` in the hub's `.env`, default 1. `deploy.sh` owns them like its other keys, and `fleet/hub.yml` passes them to `fleet`.

**ports.** the first instance keeps the port it has now, so an old fleet, the agent, `pair.sh --check`, the stats tool and everything that dials `api:4000` keeps working. extra instances get a block of their own, all bound to the node's tunnel address:

| service | instance 1 | instance i (2..8) | range |
| --- | --- | --- | --- |
| api | 4000 | 4010 + i | 4012-4018 |
| chat | 4100 | 4020 + i | 4022-4028 |
| events | 4101 | 4030 + i | 4032-4038 |
| home | 4102 | 4040 + i | 4042-4048 |

nothing in the repo uses 4012-4048 (checked against `fleet/node.yml`, `docker-compose.yml`, `scripts/pair.sh`, `scripts/fleet/*`, `api/src/fleet*.rs`, `api/src/node_ctl.rs`). the node's other ports (4300 agent, 4301 node-ctl, 8889 whip, 9300 relay health, 8189/udp relay media) are outside it. inside the container every instance listens on its usual port (4000 or 4100), and each container has its own timings port 9300 that is never published.

the port is a pure function `port_of(service, i)` in `fleet.rs`, used by fleet, `node.py` and the tests. a node never sends a port, only a count, so it can't point caddy at its own node-ctl (4301) or anything else.

**names.**

- node: instance 1 is the compose service `api`, container `api-<node>` (as now). instance i is service `api-<i>`, container `api-<node>-<i>`.
- hub: instance 1 stays `api` (`deploy.sh`, the monitor's `HEALTH_FROM` and the docs depend on that name). instance i is service and container `api-<i>`, reached by caddy and fleet as `api-<i>:4000` on the compose network. nothing new is published on the hub.
- every instance carries the label `slop.role=<service>` and `slop.instance=<i>`, and the env `INSTANCE=<i>`. responses carry `X-Served-Instance: <i>` beside the existing `X-Served-By: <machine>`. `X-Served-By` keeps its format so the stored `client_errors.machine` and the monitor's machine tags don't change.

**how the extra instances are made.** compose can't `--scale` these: `fleet/node.yml` sets `container_name: api-${NODE_NAME}` and a fixed host port, and `docker-compose.yml` sets `container_name: api` on the hub. a new `scripts/fleet/replicas.py` (python 3 stdlib, used by `node.py` as a module and by `deploy.sh` as a command):

1. runs `docker compose <same -f files> config --no-interpolate --format json <service>`. `--no-interpolate` keeps `${POSTGRES_PASSWORD}` and the like as placeholders, so the generated file never holds a secret.
2. copies the merged service as `<service>-<i>`: a new `container_name`, `ports` replaced with the instance's port on `${NODE_IP}` (none on the hub), `INSTANCE` added, the two labels added, `depends_on` dropped, and the network alias `<service>-any` on every instance including the first.
3. writes the generated services to `/etc/slop-node/replicas.json` on a node, or `.replicas.json` in the repo root on the hub (added to `.gitignore`), and adds that file as one more `-f`. compose reads json as yaml.

the `-any` alias lets a sidecar on the same machine reach any instance through docker's dns: `relay`'s `API_URL` moves to `http://api-any:4000`, so it keeps working while instance 1 restarts. `dummy` keeps `http://api:4000` and its current behaviour, as billy asked.

**registration.** `POST /node/register` gains a field, `{"services":["api","chat"],"replicas":{"api":3,"chat":2}}`. fleet checks each count is 1 to 8 and the service is one `allowed()` (`fleet.rs:213`) already lets that node run. `services` keeps its meaning, so `allowed()` and the trusted rules don't change. a missing `replicas` means 1 of each.

- an old node on a new fleet: no `replicas`, one instance on the old port. nothing changes.
- a new node on an old fleet: the `Services` struct (`fleet.rs:330`) doesn't deny unknown fields, so the old fleet takes the registration and routes only instance 1. fleet's reply gains `"replicas"`, and `node.py` says plainly when the reply doesn't have it: `the hub's fleet is older: only the first instance of each service gets traffic. deploy the hub first`.

**health per instance.** `check_once` (`fleet.rs:511`) makes one job per instance. checks are keyed `api`, `api-2`, `api-3` (instance 1 keeps the bare name, so `/routes`, the fleet page and `stale_builds` read the same as before). fleet also checks the hub's own instances now, `http://api-<i>:4000/api/health` over the compose network. it already reaches redis there, and `api:4000` stays the last resort even when fleet calls it unhealthy, as now.

**balancing, tiers and the hub as backup.** caddy has no tiers. its selection policies pick one upstream from those that are available: `first`, `random`, `random_choose`, `least_conn`, `round_robin`, `ip_hash`, `uri_hash`, `header`, `cookie` in every caddy 2, `client_ip_hash` and `query` since 2.7, `weighted_round_robin` since 2.8. `first` won't spread 3 equal instances (the first takes everything). `least_conn`, `round_robin` or `weighted_round_robin` over a list that includes the hub would hand the hub its share of normal traffic. so fleet does the tiers and caddy does the balancing inside one tier:

- fleet groups the healthy, not-draining instances by priority (node priority from the registry, `HUB_PRIORITY` 100 for the hub's instances) and pushes **only the best tier that has at least one healthy instance**. a tier is every instance of that service on every machine with that priority, so two machines both at `ahead` share one.
- the policy is `least_conn`, with `try_duration 2s` and `try_interval 250ms` as now. least-conn counts open requests per upstream, and a websocket is an open request, so new sockets go to the instance holding the fewest. after a roll, the instance that just came back fills up first. `round_robin` would leave it light until users happened to reconnect.
- fleet also sets the transport's `dial_timeout` to 1s on these routes. a dead tunnel peer otherwise stalls each try for caddy's default dial timeout before the next upstream is tried.
- when the best tier is the hub alone, the list is the hub's instances, as today.
- **the hub's route keeps working without fleet.** caddy restarts and `deploy.sh`'s `reload_caddy` bring the Caddyfile back, so routes go back to hub-only until fleet pushes again (within 5s, `SYNC_EVERY`), the same as now.
- **finding the route without the hub dial.** once the best tier is the thinkpad, the pushed list no longer holds `api:4000`, and `walk` (`fleet.rs:591`) would stop recognising the route. `walk` learns to recognise a route by any dial fleet itself could have pushed: the hub names (`api`, `api-<i>`) or `<a registry ip>:<port_of(service, i)>`. the ports are unique per service, so a dial names its service.
- **a hub fallback inside the request.** if every instance in the pushed tier dies at once (the thinkpad loses power), caddy's active check (5s) and fleet (3 failures at 2s) take a few seconds to notice. in that window a request would end in caddy's 502 or 503. a `handle_errors` block in `frontend/Caddyfile` sends those routes to the hub instead:

```
	@streams_down {
		path /api/streams
		expression `{err.status_code} in [502, 503]`
	}
	handle @streams_down {
		reverse_proxy home:4100 {
			import real_ip
		}
	}
	@api_down {
		path /api/*
		expression `{err.status_code} in [502, 503]`
	}
	handle @api_down {
		reverse_proxy api:4000 {
			import real_ip
		}
	}
```

  this goes inside the site's existing `handle_errors`, after its `/watch/*` handler. `/chat/*` and `/rt` go to `chat:4100` and `/events` to `events:4100` the same way. `/api/streams` comes before `/api/*`, as it does in the routes above. `/watch/*` keeps its own error handler (serve `index.html`), so a dead api still shows the shell. the 502/503 here are caddy's own proxy errors (dial failed, no upstream available), not an app answering 503: caddy hands an upstream's 503 to the browser and doesn't run `handle_errors` for it. a body is only lost when the upstream died mid-request, and caddy wouldn't retry that either. `walk` skips everything under `errors`, so fleet never rewrites this fallback.

**flipping priority.** the thinkpad first, the hub as backup:

```
sudo slop-fleet-hub priority eve-thinkpad-t490 ahead
```

`ahead` is 10, ahead of the hub's 100 (`docs/fleet.md`, priority). that is the only command. after it, everything is automatic:

- the thinkpad's healthy instances take all traffic, spread by least-conn.
- one of them down (a roll, a crash) means the other two take it. the hub sees nothing.
- all of them down means fleet pushes the hub's tier. until fleet notices, the Caddyfile fallback catches the requests.
- the thinkpad healthy again (2 passes, `UP_AFTER`) means it takes traffic back.

to put the hub first again: `sudo slop-fleet-hub priority eve-thinkpad-t490 backup` (200).

### 2. the daisy chain: one instance at a time

**the steps, per instance.** one orchestrator per machine runs them: `node.py` on a node, `deploy.sh` on the hub. both call the same fleet endpoints. for instance `k` of `N`:

1. **restarting.** the orchestrator asks fleet for the drain: `POST /node/roll {"roll":"<id>","service":"api","i":2,"k":2,"n":3,"phase":"restarting","from":"<old tag>","to":"<new tag>"}`. it is signed like every node call (`fleet_sign`). the hub's `deploy.sh` sends the same to `POST /hub/roll` with `Authorization: Bearer $OPS_TOKEN` over `10.66.0.1:4400`.
2. **fleet decides.** fleet refuses with 409 when any of these hold:
   - another instance of that service is already draining anywhere (one drain per service, fleet-wide).
   - draining this one would leave no healthy instance of the service outside it. the hub's `api:4000` counts while it is healthy.
   - the instance isn't registered.
   on yes it marks the instance `draining` (persisted in `fleet.json`, with a lease of 180s), drops it from caddy in the same push, and writes the event. the orchestrator waits and asks again on a 409, up to 2 minutes, then stops the roll with nothing restarted.
3. **drain.** the orchestrator waits the service's drain time: api 10s, so requests in flight finish through caddy. chat, events and home wait 3s, enough for caddy to stop sending them new sockets. their open sockets are closed by the process itself in step 4.
4. **restart.** `docker compose up -d --no-deps --force-recreate <svc>-<i>` on the new image, with `stop_grace_period: 40s` on the app services. inside the process (see "in-process drain"), SIGTERM:
   - flips readiness to false.
   - keeps serving for `DRAIN_GRACE` (5s).
   - stops accepting.
   - finishes requests in flight.
   - closes every websocket with 1001.
   - releases what it holds (multichat locks).
   - exits.
5. **wait for ready.** the orchestrator polls the instance's own health on its own port (`http://<NODE_IP>:<port>/api/health` or `/health`) until it answers ok with the new `build`, for at most 90s. then it asks fleet: `POST /node/roll {..."phase":"done"}`. fleet probes the instance right there (2 passes, 1s apart, the same `read_probe`), clears `draining`, pushes it back into caddy and answers `{"ok":true,"healthy":true}`. it answers 409 if it can't see it healthy within 15s.
6. **soak and count.** the orchestrator waits 5s more and checks the instance is still healthy (flapping is caught here, not on the next instance). then it moves the counter to `k/N` and goes to the next instance.

**when an instance doesn't come back.** a timeout in step 5 or 6, a crash loop, or a fleet 409 on `done` all lead to the same thing:

1. the orchestrator recreates that instance on the image it ran before (it reads the image id from `docker inspect` before step 4, not the tag, so a moved tag can't fool it).
2. it waits for it the same way and sends `phase: "rolled-back"`.
3. it stops the roll with a non-zero exit and the last 30 log lines of the failed instance, as `swap_failed` (`deploy.sh:712`) does now.

the other instances never left the old image. on a node, `node.py` also pins `TAG` back to the old tag in `node.env` and says how to retry. a second failure (the old image doesn't come back either) leaves the instance stopped and drained: the others still serve, and the message says so.

**the order.**

| where | order | why |
| --- | --- | --- |
| hub | `pages`, then `fleet`, then api 1..N, chat 1..N, events 1..N, home 1..N, then `agent` | the new fleet must know `/hub/roll` before anything asks it. api first because only the api role runs migrations (`main.rs:1031`, `schema::ensure`), and chat, events and home return before it (`main.rs:1013-1029`), so they must not start on a new image before an api has migrated. pages first because every api instance reads `index.html` from the shared `pages-data` volume at request time (`profile.rs:1253`). |
| node | `pages-<node>`, then api 1..N, chat, events, home | the same. the node's api instances share the node's `pages-data`. |
| machines | the hub first, then each node | a node's roll needs the new fleet. the hub's migration lands before a node's new instances start. |

**when a roll happens.**

- hub: `deploy.sh api`, a full deploy or `--pull` with an api change rolls the app services instead of swapping them together.
- node: `slop-node --start` (and the manager's apply) rolls a service whose image or config changed, instead of a bare `compose up -d`, which recreates every changed container at once. `slop-node --roll [api,chat]` rolls on purpose (the same image is fine: a restart). `r` in the manager rolls that service, not a hard recreate.
- a node follows the hub's tag (`follow_hub_tag`, `node.py:476`). nothing rolls a node by itself: billy runs `slop-node --start` there after the hub's deploy, as now.

**the surge for a single instance.** with one instance (the hub's default) and nothing else healthy for that service, a drain is refused. so `deploy.sh` surges:

1. it starts `<svc>-2` on the new image and waits for it the same way.
2. fleet routes it beside instance 1.
3. it drains and recreates instance 1.
4. it drains and removes `<svc>-2`.

it costs one extra container's memory for a minute (the VM's memory is checked by `mem_mb`, `deploy.sh:48`; the surge is skipped with a warning under 1.5 GB free). with the thinkpad first, the hub's instances carry no traffic and a surge is never needed.

**without fleet.** a hub with no `COMPOSE_FILE=docker-compose.yml:fleet/hub.yml` has no `fleet`, so nothing drains. `deploy.sh` then refuses `*_REPLICAS` above 1 and swaps as it does today, with one warning line. `ROLL=off ./scripts/deploy.sh api` and `slop-node --no-roll` do the same on purpose: the old swap, for when the roll itself is broken.

**where the events go.**

- **fleet** is the record. `Fleet` gains `rolls: BTreeMap<String, Roll>`, keyed `<machine>/<service>`: `{id, from, to, n, k, phase, instance, started, updated, error}`. it also keeps a ring of the last 200 events `{at, machine, service, i, k, n, phase, build}`. both are saved in `fleet.json` with the rest (`save`, `fleet.rs:298`), so a fleet restart mid-roll keeps the drained instance drained.
  - a drain past its 180s lease is cleared by `check_once` with phase `lease-expired`, and health decides from then on. a node that died mid-roll doesn't keep an instance out of caddy forever.
  - fleet logs one line per event: `roll eve-thinkpad-t490 api 2/3 restarting a3f8c53 -> 9d01e22`.
- **`GET /rolls`** on fleet (the `TARGETS_TOKEN` the monitor already has, or the hub's `OPS_TOKEN`) answers `{"active":[...],"recent":[...]}`.
- **the instance itself** logs `draining` on SIGTERM and `ready` on its first healthy answer. readiness in its health answer (`"draining": true`, 503) is the instance's own "restarting". its first ok answer with the new build is its own "done". so the roll still shows in fleet's checks when the orchestrator's calls are lost.
- **the stats page.** the monitor reads `/rolls` beside `/stats-targets` (`docs/fleet.md`, stats integration): every 30s, and every 5s while `active` isn't empty. it is one small json, and the monitor already holds the token. the machine's card shows `api 2/3 restarting · 14s` in the line where it shows state, in the existing text style, and the events list gets the roll events with the machine tag. nothing new is drawn.
- **`slop-stats`** on the machine itself reads `.roll.json` in the repo root. `node.py` and `deploy.sh` rewrite it whole on every step (`{service, k, n, phase, instance, since}`), and it shows as one line under the container rows. no token, no network, so it works when the tunnel is down.

**the in-process drain.** today nothing in the process knows it is draining:

- api `/api/health` (`main.rs:426`) answers 503 only when postgres or redis is down.
- chat, events and home answer `build_health` (`main.rs:470`), a constant `{"ok":true}`.
- on SIGTERM, `with_graceful_shutdown` stops accepting at once (`main.rs:1139`, `chat.rs:632`, `events.rs:330`, `home.rs:76`).

the change:

- a shared `Drain` (an `AtomicBool` and a `watch`) in `socket.rs` beside `DRAIN_LIMIT`.
- `wait_for_signal` (`main.rs:947`) sets it, logs `draining`, sleeps `DRAIN_GRACE` (default 5s, `0` keeps today's behaviour) and only then returns, so axum stops accepting after caddy and fleet have seen the 503.
- api health answers `{"ok":false,"draining":true}` with 503 while draining.
- chat, events and home get a real readiness answer: redis `PING` and not draining. it is still cheap, still `/health`, and still the compose healthcheck's path.
- chat and events already close sockets with 1001 (`chat.rs:1028`, `chat.rs:2018`, `events.rs:1066`, `rt.rs:768`). the reason becomes `draining`, and the code stays 1001: `/rt` in the browser already treats 1001 as "the server restarted, come back in 0 to 1.5s" (`frontend/src/infra/rt/core.ts:376-390`).
- `DRAIN_LIMIT` (2s, `socket.rs:14`) stays: by then the sockets have been told.

**every service, and what is not rolled.**

| service | rolled | how |
| --- | --- | --- |
| api | yes | hub and node, per instance, drained through fleet, api first for migrations |
| chat | yes | the same. holds `/rt` and the legacy `/chat/*` sockets, closed 1001 on drain |
| events | yes | the same. legacy `/events` sockets |
| home | yes | the same. `/api/streams`, no sockets |
| pages | yes, first | a one-shot that swaps files into the volume with renames (`frontend/publish-pages.sh`). it already doesn't interrupt anything, so "rolling" means it runs before the apis that read it |
| fleet | restart, no drain | one per hub. caddy keeps what fleet pushed while fleet is down (`docs/fleet.md`, failure modes), so a restart costs no traffic. its in-memory nonces and fleet page logins go, as now. it restarts before the apps so they can use `/hub/roll` |
| monitor | not part of app deploys | its own compose project, moved only by `deploy.sh stats` (`deploy.sh:4`, `MONITOR_RULE`). one instance, history in a json file. a restart is a few seconds of the stats page, nothing user-facing |
| agent | restart, no drain | stats only, no user traffic |
| video | no | the SFU holds every live WebRTC session in memory. a restart ends every stream (`compose_up` warns, `deploy.sh:557`). rolling it needs a second SFU and moving sessions, a separate project |
| voice | no | the same as video: calls live in that process |
| relay | no | one per machine, and the hub's public 8189/udp is DNATed to exactly one node (`slop-fleet-hub relay-forward`, `scripts/fleet/hub.sh:268`). two instances can't share a udp port, and a restream can't move mid-stream. it keeps today's recreate. it moves its `API_URL` to `api-any` so an api roll doesn't break it |
| postgres, redis | never | the single primary. redis runs without persistence (`--save "" --appendonly no`, `docker-compose.yml`), so a restart drops live keys, chat streams and rate counters. never touched by a roll |
| frontend (caddy) | no, reload only | the one front door. `caddy reload` (`reload_caddy`, `deploy.sh:759`) is graceful for http, and keeps websockets open with `stream_close_delay` (audit A1). a recreate drops every connection, so it stays a deliberate step, run before the apps roll |
| dummy | no | billy's exception. it keeps exactly what it does now (`redeploy_dummy`, `deploy.sh:833`; recreate on the node) |
| database-replica, redis-replica | no | a node's read copy. the api falls back to the primary when it is gone (`docs/fleet.md`, read replicas) |

### 3. the browser

the frontend audit found nine sockets. what each one needs:

- **`/rt`** (the default: events and room chat in one socket in a SharedWorker; `frontend/src/infra/rt/core.ts`). it already does most of it:
  - backoff 250ms doubling to 30s with up to 50% jitter (`frontend/src/infra/rt/wire.ts:132-139`).
  - a 1001 close resets the backoff and waits a random 0 to 1.5s (`core.ts:376-390`).
  - on `ready` it re-sends its set with `since` per chat topic (`core.ts:410`, `core.ts:501-516`). the server replays up to 100 lines from the redis stream, or sends `gap`, and the page fills that over http (`chat-atoms.ts:1073`).
  - any chat instance can take a resumed socket: the room's lines are a redis stream (`chat.rs:1501`) and the ticket is a redis key (`rt.rs:596-627`).

  what it lacks is the look during the 0 to 1.5s:
  - `hangUp` (`core.ts:355-374`) clears presences and counts.
  - your own presence goes `offline` whenever the link isn't open (`frontend/src/infra/events.ts:72`).
  - the chat header goes from `live` to `closed` (`ChatPanel.tsx:1298`).
  - send is disabled (`chat-atoms.ts:396`).

  the fix: a close with 1001, or any close the reconnect fixes within 3s, keeps the last presences, counts, the `live` word and your own presence as they were. sends made in that window wait in the queue and go out on `ready`. after 3s it shows what it shows today. nothing new is drawn: the page stays as it was.

  as built (step 11):
  - the hold lives in `RtCore` (`HOLD_MS` = 3000 in `wire.ts`). a close of a socket whose phase the tabs were shown as `open` starts it; a socket that never got to `ready` doesn't hold, so a first connect that fails shows `closed` as before. the core keeps its real phase and a separate shown phase: while the hold runs, `connecting` and `closed` are not posted to the tabs, so `rtPhaseAtom`, the events link phase (your own presence), the room's `phaseAtom` (the `live` word, send enabled) and `rtHolds` all stay as they were. the core's cached presences, counts and `subbed` stay too, and a tab that attaches during the hold is told `open`.
  - an ask (`say`, `react`) made during the hold is queued in the core, not nacked. on `ready` the core sends the `sub` (with `since`) first, then the queued asks in the order they were made, each once, and they are answered to their tab under their own rid. a tab that leaves drops its queued asks.
  - asks already on the wire when the socket closed are still nacked with `chat is down` at once, as today: the old instance may or may not have taken them, so resending could double a line. the chat puts such a line back in the box.
  - a `ready` inside the hold ends it, clears the core's cached presences and counts (the new socket says them all again after the `sub`) and posts `resumed` to every tab. `onRtResume` (in `rt/client.ts`) passes it on: the events link replays a `link open` to its listeners (so notifications, DMs, the room, home and calls refetch as they do on any reopen), and the room refreshes its latest lines or a group's reactions, as it does on a reopen. none of those refetches draws a skeleton (the DM window only says `loading` for a thread with no lines).
  - if 3s pass with no `ready`, the hold ends: the cached presences, counts and `subbed` go, the queued asks are nacked `chat is down` (the chat puts the text back in the box), and the real phase is posted, so the page shows what it shows today.
- **legacy `/events`** (only with `/rt` off: `?rt=0`). after an open socket closes it waits a flat 3s with no jitter (`frontend/src/infra/events.worker.ts:140-150`, `frontend/src/infra/events.ts:214-226`), so every such browser on a drained instance comes back in the same second. the fix: 1001 waits a random 0 to 1.5s, anything else 3s plus up to 50%. built as `linkRetryDelay` in `frontend/src/infra/frames.ts`, shared by the events worker and the in-tab link; a 1001 also resets the backoff, and a socket that never opened keeps its backoff (3s doubling to 60s, a quarter either way). no hold here: with `/rt` off the events link still shows `closed` and your own presence `offline` for the 0 to 1.5s. it has no resume, and doesn't need one: on `link open` the notifications, DMs, rooms, home and calls each refetch over http (`notification-atoms.ts:356-360`, `dm-atoms.ts:524-531`, `room-atoms.ts:545`, `home-atoms.ts:195`, `call-room-atoms.ts:95-96`), and those reads hit postgres, the same on every instance.
- **legacy `/chat/<room>`** (`/rt` off, and the streamer's own chat): already jittered (`chat-atoms.ts:1561-1564`), resumes with `since` (`chat-atoms.ts:881-885`). it gets the same 1001 fast path and the same 3s hold on `live` and send. built in `ChatRoom.connect`: a close while the room is `open` starts a 3s hold, during which the room stays `open` and a line sent is queued (it shows as sending); the next `hello` (with `since`) clears the hold and sends the queued lines after it, in order. lines already sent on the old socket are not sent again: the `since` replay echoes them and the echo clears them. a 1001 resets the retries and waits a random 0 to 1.5s. after 3s with no hello the room shows `closed` (or `connecting`) and the queued lines go back to the box.
- **video `/ws`, preview, publish, voice.** these go to `video` and `voice`, which aren't rolled, so a roll alone doesn't touch them. a caddy config change does (audit A1): the watch page tears the player down on a close (`watch-atoms.ts:524`, `watch-atoms.ts:551-554`), publishing stops (`publish-atoms.ts:1249`), voice rejoins. the fix is on caddy's side (`stream_close_delay`), not in the page. two small changes ride along: the watch page's retry (3s doubling, no jitter, `watch-atoms.ts:275-284`) and preview's (`preview.ts:85-100`) get up to 50% jitter, so a video restart doesn't bring every watcher back in the same second. both use `jittered` from `rt/wire.ts`.
- **sessions across instances.**
  - the login cookie (`login`) is an opaque token looked up in the postgres `logins` table on every request (`api/src/auth.rs:203-252`). there is no signing key, so any instance takes any cookie.
  - oauth state, signup tokens and the desktop handoff live in redis with GETDEL (`oauth.rs:372`, `oauth.rs:843`, `oauth.rs:914`, `oauth.rs:349-357`).
  - `/rt` tickets are redis keys (`rt.rs:596-627`). the guest key is in postgres (`guests.rs:15`).
  - nothing to change. checked again in step 11: the frontend keeps no session state of its own beyond the cookie, the guest key in `localStorage` and the nick, so a reconnect to another instance needs nothing from the page.
- **chat and DM state.** chat lines and their `since` ids come from the room's redis stream, the same on every instance. DMs, notifications and reads are refetched on reconnect (above). a line sent in the 0 to 1.5s gap waits in the queue (above) instead of failing.
- **the fleet page's terminal** (`app/fleet/FleetTerminal.tsx:47`) talks to `fleet`, which isn't replicated. it is left alone.

## audit

severity: **high** breaks users or data with 3 instances or during a roll; **medium** wrong numbers or weaker limits; **low** cosmetic or a corner case.

### A. single-instance assumptions in the code

| # | where | what breaks with 3 instances or during a roll | severity | fix |
| --- | --- | --- | --- | --- |
| A0 | `fleet/hub.yml` (`fleet`: `user: "0:0"`, `cap_drop: ["ALL"]`, `fleet-data:/data`), `api/Dockerfile` (`mkdir /data && chown app:app /data`), `api/src/fleet.rs` (`load`, `save`, `upstreams`) | fleet's registrations never survived a restart. seen in prod: after a fleet restart `eve-thinkpad-t490` showed `services: []` and upstreams `{}`, caddy went back to the hub's `relay:8889` (there is no relay on the hub: relay runs only on the node, via the hub), and relay.nodentity.xyz answered 503 until `slop-node` was run on the node again. the root cause is the volume's owner: the image makes `/data` owned by `app` (uid 10001, mode 755), docker copies that owner onto a new named volume mounted there (that is how `api monitor` gets a writable `/data`, `docs/api-source-core.md`), and fleet runs as root with every capability dropped, so without `CAP_DAC_OVERRIDE` root may not write a directory it doesn't own. `save` wrote `fleet.json.tmp`, got `EACCES`, and dropped the error, so `fleet.json` never existed and every start was empty. it hid behind three more: `load` turned any parse error into an empty fleet without a word (`unwrap_or_default`), two saves at once wrote the same temp file, and a relay pinned by `relay-forward` was only routed while that node was registered and passing its check, so an empty fleet pushed `relay:8889`. | high | **the cause**: fleet's state moves to its own volume `fleet-state` at `/state` (`DATA_DIR`), a path the image doesn't have, so docker makes it root's and fleet can write it. the old `fleet-data` is mounted read-only at `/data` (`LEGACY_DATA_DIR`), and fleet copies `fleet.json` and the fleet page's 2fa files from it once, if `/state` has none (there was nothing to copy, since nothing could be written there, but a hand-made file is kept). a unit test reads `fleet/hub.yml` and `api/Dockerfile` and fails if fleet's `DATA_DIR` is a directory the image makes. **and around it**: fleet writes its state on start, so a state it can't write says `can't write /state/fleet.json` in the log at once and `/routes` says `"saving": false`; saves are one at a time and `fsync`ed before the rename; a state file that doesn't parse is logged and kept as `fleet.json.bad`, never silently dropped; relay load (runtime only, a float) is no longer written. fleet doesn't touch caddy until it has finished one check round after start (B3, `/routes` says `"ready"`). while `relay-forward` names a trusted node, the relay route is that node's `:8889` alone, whether or not it is registered or passing yet, and never `relay:8889`; `walk` recognises a route by a paired node's dial too, so a route holding only the node's address stays fleet's. **the node heals it**: `node.py` writes what it registers to `/etc/slop-node/wanted/registration.json` (0600, `--stop-all` deletes it), and node-ctl, which already holds the node secret, mounts that directory read-only and every 10s asks fleet `POST /node/hello` (signed like every node call) what it knows. when fleet's services differ from the file it registers again at once, and it re-sends the file every 60s regardless; an older fleet without `/node/hello` (404) gets the 60s re-send only. so a fleet that lost its state is healed within about 10s plus 2 checks, with nobody on the node. `fleet-test.sh` restarts fleet with a node registered for api and relay and asserts that every sample of caddy's upstreams across the restart keeps them, then deletes `fleet.json`, restarts again, asserts the relay never falls back to `relay:8889` and that node-ctl brings the api back. |
| A1 | `frontend/Caddyfile` (no `stream_close_delay` on any `reverse_proxy`), `api/src/fleet.rs:630-656` (`sync_caddy`) | caddy reloads its whole config on every admin change, and by default closes every proxied websocket of the old config when it does, unless `stream_close_delay` is set (caddy 2.7+). each fleet change (a node up or down, a drain, a ready) is one or more reloads: `sync_caddy` sends one request per changed path, upstreams and health_checks and load_balancing per route. that is every `/ws` (video), `/voice`, `/rt`, `/chat/*` and `/events` socket on the site, not just the ones to the instance that moved. a roll of 3 api instances is 6 changes, each of which would drop every viewer's video signalling, and the watch page tears its player down on that close. it already happens today whenever the thinkpad flaps. | high | `stream_close_delay 1h` on every `reverse_proxy` in the Caddyfile, and fleet keeps it on the handlers it rewrites. `sync_caddy` builds the whole changed `servers` object and sends one `PATCH /config/apps/http/servers`, so one change is one reload. confirm it in the fleet test first (step 1): a websocket through caddy stays open across a fleet push, and closes on one without the delay. a drained chat instance still closes its own sockets with 1001, so the delay never keeps a socket on a dead instance. |
| A2 | `api/src/fleet.rs:581` `load_balancing()`, `fleet.rs:182` `upstreams()` | the `first` policy sends everything to the first upstream. 3 equal instances would be 1 busy and 2 idle, and the hub's place in the same list makes it a peer, not a backup. | high (for the goal) | tiers in fleet, `least_conn` inside the tier, `dial_timeout` 1s, and the `handle_errors` hub fallback (design 1). |
| A3 | `api/src/fleet.rs:591` `walk` | it finds a route by its hub dial. with the thinkpad's tier alone in the list, the next sync no longer finds the route and stops managing it. | high (once A2 lands) | recognise any dial fleet could have pushed (design 1). a unit test with a route whose list has no hub dial. |
| A4 | `api/src/fleet.rs:151-152` `NodeInfo`, `fleet.rs:41` `SERVICES` | one instance per service per machine: one port, one check. | high (for the goal) | `replicas` per service, `port_of`, checks per instance, `draining` per instance (design 1 and 2). |
| A5 | `scripts/fleet/node.py:505` `stop`, `node.py:521` `restart` | `stop` deregisters the whole service, and `restart` is a hard `--force-recreate` with no drain. with 3 instances, restarting one would either drop all three from caddy or cut the one without warning. | high | per-instance drain through `/node/roll`, `restart` becomes a roll of one. |
| A6 | `scripts/deploy.sh:803-816` `redeploy_service`, `deploy.sh:973` `swapped_containers` | every app process on the hub restarts at once. with the hub as the only tier, that is a few seconds of 502s on every deploy. | high (today too) | `roll_app` in `deploy.sh` (design 2). `swapped_containers` and `check_swapped` learn the instance names. |
| A7 | `api/src/main.rs:426-468` (`health`), `main.rs:470-473` (`build_health`), `main.rs:947-956` (`wait_for_signal`) | no readiness. api health ignores shutdown; chat, events and home health is a constant ok. on SIGTERM axum stops accepting at once, so anything that dialled before caddy dropped the instance gets a refused or reset connection. without a fleet drain (`docker stop` by hand, a crash) nothing tells caddy before it fails. | high | the in-process drain (design 2): readiness false, `DRAIN_GRACE` before the listener closes, a real `/health` for chat, events and home. |
| A8 | `api/src/chat.rs:165`, `chat.rs:187`, `chat.rs:199` (`Event::count(room.viewers())`), `api/src/rt.rs:1005-1007`, `chat.rs:75` (`rooms_viewers`) | a room's viewer count is the sockets on this instance only. with 3 chat instances, each third of a room sees a different, smaller number. | medium (high once `FLEET_SCALE_REALTIME=1`) | built in step 10 (`api/src/room_count.rs`). each chat process keeps its per-room count in redis, one field per process in `roomcount:<room>`: `h:<instance> = <n>:<unix secs>`, where the instance is `HOSTNAME` plus a random suffix (two host processes on one machine, as in `roll-test.sh`, share a `HOSTNAME`). one Lua script writes the field (deletes it at 0), drops fields older than 30s, and when the list of fresh `instance=n` pairs changed it puts it on the room's reaction stream as a `cnt` entry, so every instance's reader (`reader` in `chat.rs`) hears it. a change is written after a 100ms settle, and every room is rewritten every 10s to stay fresh; a drained chat writes its zeros on the way out. each instance shows the others' sum plus its own live count, so a local join shows at once. a room new on an instance publishes once even if nothing changed, so a peek in a fresh room still learns the others. an old instance ignores `cnt` entries (`react_from` finds no `l`) and isn't counted by new ones until it is rolled. unit tests on `Rooms`, an ignored test with two `Rooms` and their real readers on one redis. |
| A9 | `api/src/chat.rs:1191-1230` (`Limiter`) | the message and reaction token buckets are per process. a user reconnecting to another instance gets a full bucket, and tabs on different instances each get their own. | medium | built in step 10. the bucket moves to redis: one Lua script (`TAKE` in `chat.rs`), a token bucket in a hash `chatbucket:<say\|react>:<room>\|<speaker>` with `tokens` and `at`, refilled on redis's own clock (`TIME`, so instances' clocks don't matter), the same tiers, gone once it would be full again. on a redis error or a reply slower than 1s it doesn't let everything through as `ratelimit.rs` does: the process's own in-memory bucket (the old one) decides, which is still open across instances but keeps a flood from one socket in check. `/rt` holds one socket per browser through the SharedWorker, so in practice this is tabs without SharedWorker and reconnects. an ignored test with two limiters on one redis. |
| A10 | `api/src/socket.rs:108-145` (`IpSlots`, 32 chat and 20 rt at `chat.rs:614-615`, 20 events at `events.rs:357`), `chat.rs:156` (`MAX_SOCKETS_PER_IP`, 8 per room) | sockets per ip are counted per instance, so the real cap is N times the number. | low | left as is, written down here. the caps stop one browser opening hundreds of sockets on one process, and that still holds per process. the per-ip connect rate is already shared (redis, `rt-socket` 60/min in `ratelimit.rs`). with 3 instances the worst case is 60 rt sockets per ip instead of 20. |
| A11 | `api/src/multichat.rs:571-586`, `multichat.rs:620-670` | the per-user Twitch/Kick reader is owned through a redis `SET NX EX 45` lock renewed every 15s. that part is right for N instances. but SIGTERM doesn't release it, so after a restart that user's platform chat is gone for up to 45s plus the 20s sweep. a roll would do that once per api instance. | medium | on drain, the api releases every lock it holds (the existing compare-and-delete) and signals another instance to take it: `PUBLISH multichat:wake <user>`, which the sweep loop also listens for. the gap becomes about a second. a test: two instances, SIGTERM the owner, the other takes the user within 2s. |
| A12 | `api/src/main.rs:1013-1029`, `main.rs:1031` (`schema::ensure` only in the api role) | chat, events and home never migrate. on a new image they can query a column an api hasn't added yet. | medium | the order (api first, design 2). built in step 10: chat, events and home also wait at startup, before they bind, until `schema_migrations` has every migration their build knows (`schema::wait_for_migrations`, polling every 1s), for at most 60s, then start anyway with a warning naming what's missing. a table that isn't there yet counts as nothing applied. a migration from a newer build is no reason to wait. while it waits the process has no listener, so its health fails and a roll waits on it. |
| A13 | `api/src/schema.rs:38-46` | migrations take `pg_advisory_lock(839201)` and each runs in its own transaction, so 3 apis starting together are safe. what a roll adds: an old instance runs against the new schema until it is rolled. | medium (a rule) | a rule in `api/migrations/README.md` and here: a migration must keep the previous build working (add columns nullable or with a default, never rename or drop in the same release; drop in the next one). a failing migration crash-loops the first new api (`main.rs:1031`, `.expect("schema")`), the roll times out on it and rolls it back, and the rest never leave the old image. |
| A14 | `api/src/agent.rs:216-224`, `agent.rs:271-277`, `agent.rs:818`, `api/src/timings.rs:767-775`, `timings.rs:828`, `docker-compose.yml` (`TIMINGS_FROM`, `HEALTH_FROM`, `COUNTS_FROM`), `fleet/node.yml` (the same for nodes) | the agent matches these by exact container name or compose service. a service `api-2` is skipped. `http://api:9300` reads one random instance. a room's count from `COUNTS_FROM` is one instance's. | medium | the agent also matches the `slop.role` label. `replicas.py` writes per-instance entries into the agent's environment in the generated file (`api-2=http://api-2:9300`, ...). the monitor sums `online` across instances of one role. |
| A15 | `api/src/monitor.rs:1379-1388` (`with_poll`), `monitor.rs:296-301` | the monitor puts its `/api/health` poll on the first container named `api` (else the first with service `api`), so other instances get none. container series are keyed by name, so a name that changes splits a series. | low | the poll keys by `slop.role` and `slop.instance`. names are stable per instance (`api-<node>-2` is always instance 2), so series don't split. |
| A16 | `api/src/node_ctl.rs:80` (`EXEC_SERVICES`) | the shell is allowed only where the compose service is exactly `api`, `chat`, `events` or `home`, so instance 2 has no shell on the fleet page. | low | also allow a service matching `^(api\|chat\|events\|home)-[2-8]$` with the label `slop.role` in that list. the socket-holder refusal (Red Team F17) is unchanged. a `ctl-test.sh` case. |
| A17 | `api/src/events.rs:171` (`Hello` takes only `nick`) | the events socket has no resume: DMs, notifications, reads, group and call events sent while a browser was reconnecting aren't replayed. | low | fine: every listener refetches over http on `link open` (design 3). the `/rt` path has `since` for chat topics. kept as is. |
| A18 | `api/src/events.rs:345`, `events.rs:375` | presence entries are keyed `HOSTNAME:<counter>`. a drained instance skips `mark_last` on purpose (`events.rs:1065`, `rt.rs:767`), so a user stays "here" across a restart. a crashed one leaves entries for up to 90s. two instances with one `HOSTNAME` would remove each other's entries. | low | docker's hostname is the container id, unique per container and new on every recreate, so it is fine. `replicas.py` must not set `hostname:`, and a test asserts the generated services have none. |
| A19 | `api/src/dm_calls.rs:315`, `dm_calls.rs:469` | a call's ring timeout and the left-room grace are in-process `sleep`s. | low | fine: if that instance goes, `voice::sweep` on any api instance ends the call (`Due::Missed`, `voice.rs:661-682`, `dm_calls.rs:494-529`). |
| A20 | `api/src/main.rs:1133-1137` (`sweep_sessions`, `voice::sweep`, `analytics::sampler`, `multichat::spawn`, `unfurl::spawn_worker`), `api/src/debug.rs:110-123` (`debug::housekeeping`) | these run in every api instance with no leader. | low | fine, each is safe to run N times. `sweep_sessions` hands each row to one winner (`UPDATE ... RETURNING`). the sampler is `ON CONFLICT DO NOTHING`. voice and DM calls end through an atomic Lua `TAKE`. unfurl is a `BRPOP` queue. housekeeping deletes idempotently. the cost is 3 times the polls to video's `/live` and `/viewers`, a few small requests a minute. multichat is A11. notify, janny, test_streamers, cf_purge and release have no timers (per request, or a cli subcommand). |
| A21 | `api/src/multichat.rs:395` (`RULES`, 10s cache), `main.rs:96` (`live_cache`, 1s), `follows.rs:303-309` (`recent_cache`), `home.rs:35` (the live table, healed every 30s) | caches per process. instances can disagree for up to the cache's age. | low | fine: the same age they have today, just seen from more than one process. |
| A22 | `api/src/auth.rs:88` (`HASHING`, 4), `chat_videos.rs:29`, `chat_audio.rs:35` (2 ffmpeg each), `moderate.rs:22` (`ASKS`) | concurrency caps per process add up across instances on one machine: 3 apis on the thinkpad may run 12 argon2 hashes and 6 ffmpeg jobs at once. | low | fine on a t490 (4 cores, 8 threads). written down so a smaller node doesn't get 3. `slop-node --replicas` warns when the count times 1 core is above the machine's cores. |
| A23 | sessions, CSRF, oauth, turnstile, guest key, `STREAM_KEY_ENC` | none in memory. logins are postgres rows (`auth.rs:203-207`), oauth state is redis with GETDEL (`oauth.rs:843`), CSRF is SameSite=Lax plus the oauth state cookie, turnstile asks Cloudflare (`turnstile.rs:83`) and keeps nothing, the guest key is in postgres (`guests.rs:15`), `STREAM_KEY_ENC` comes from env. | none | nothing to change. every instance on a machine gets the same env file, so env-derived keys match. a node's come from the hub's `.env` through `--fetch-secrets`. |
| A24 | `api/src/ratelimit.rs:173-182` (`hit`), `ratelimit.rs:228` | route limits are redis `INCR`, shared. requests without `X-Forwarded-For` aren't counted, which is what keeps fleet's and caddy's health probes out of the 60/min `/api/health` limit (`ratelimit.rs:62`). | none | nothing to change. caddy's active health checks don't send `X-Forwarded-For` (`import real_ip` is a `header_up` on proxied requests only). the container test checks probes aren't limited. |
| A25 | `api/src/fleet_gate.rs:127-130`, `monitor_gate.rs:27-28`, `fleet_sign.rs:62` | fleet's and the monitor's logins and nonces are in memory. | none | fine: one fleet and one monitor, never replicated. a fleet restart logs the fleet page out, as documented. |
| A26 | `api/src/chat.rs:2143` | the history row goes to postgres in a fire-and-forget task. a SIGTERM during the insert loses the row (the redis copy stays). | low | the drain waits for these: chat holds a `JoinSet` of pending inserts and the drain awaits it (bounded by `DRAIN_LIMIT`). |
| A27 | `frontend/publish-pages.sh` | it deletes assets the new build doesn't have. an open tab on the old build can 404 a lazy chunk. | low | not new and not caused by the roll (it happens on every deploy today). out of scope. |

`FLEET_SCALE_REALTIME`: it is off because "their fanout looks like it goes through redis, but that hasn't been proven with two instances" (`docs/fleet.md`). the read says the fan-out is right:

- chat writes `XADD` to the room's stream (`chat.rs:1501`), and every instance with a socket in the room tails it with `XREAD BLOCK` (`chat.rs:2180-2240`).
- events publishes to the `events` stream (`presence.rs:19`), and every instance tails it (`events.rs:1082-1120`).

a line said on instance A reaches a socket on B. what was wrong is A8, A9 and A11, all built (steps 2 and 10). `roll-test.sh` runs 2 chat instances through a roll with lines said on one and heard through the other. the flag still defaults to off: it is a choice for the hub's `.env`, made once `roll-test.sh` has passed on linux and the hub runs this build. to turn it on: `FLEET_SCALE_REALTIME=1` in the hub's `.env`, `docker compose up -d fleet`, then `sudo ./scripts/slop-node --services api,chat,events --start` on the node (with `--replicas chat=2,events=2` for more than one). turning it off again is removing that one line and `docker compose up -d fleet`.

### B. the plan's own failure modes

| # | what happens | what the plan does |
| --- | --- | --- |
| B1 | fleet is down when a roll starts | `/node/roll` can't be reached, so nothing is drained and nothing restarts. the roll stops with "fleet isn't answering on 10.66.0.1:4400". `--force` rolls anyway on the in-process drain alone: readiness goes false, caddy's own active check (5s) and passive check take the instance out, and `DRAIN_GRACE` must then be at least 7s, which `--force` sets. |
| B2 | fleet dies mid-roll | the drained instance is in `fleet.json`. a fleet that comes back keeps it out until `done` or the 180s lease. the orchestrator's `done` call is retried for 60s, then it rolls back that instance and stops. caddy keeps routing on what was pushed last. |
| B3 | fleet starts and pushes before it has checked anything | `load` brings back `healthy` flags from `fleet.json`, possibly stale. the new fleet doesn't push to caddy until it has run one full check round (about 2s), built in step 0. a fleet that can't read the registry never finishes a round, so it never pushes, which keeps caddy on what it had. |
| B4 | caddy reloads (deploy) mid-roll | a reload brings the Caddyfile back, hub-only, for up to 5s. if the hub's api is the instance being rolled, that is a few seconds with nothing. so `deploy.sh` runs `sync_caddy` before any roll, then `POST /hub/kick` (OPS_TOKEN) to make fleet push now, and waits for `/routes` to show the pushed upstreams before the first drain. a reload by hand mid-roll is caught by fleet's sync within 5s, and the `handle_errors` fallback covers the gap. |
| B5 | caddy is recreated (not reloaded) | every connection drops. that only happens when the Caddyfile changed under a running caddy (`sync_caddy`, `deploy.sh:784`). it stays its own step, before the apps roll, and says so. |
| B6 | the node goes offline mid-roll (power, tunnel) | fleet's checks fail and the node leaves caddy (3 failures). the lease clears the drain. the hub's tier takes the traffic. the roll on that node died with it. `slop-node --start` after it comes back finishes it: each instance is compared to the wanted image, and the ones already on it are skipped. |
| B7 | a bad image (crashes, or healthy but wrong) | a crash or no health in 90s rolls back that instance and stops (design 2). "healthy but wrong" isn't caught by health. the soak (5s) catches a crash right after start. a slower failure is billy's `--tag <old>` and another roll, one instance at a time. |
| B8 | health flaps | `done` needs 2 passes in fleet, then the soak re-checks. fleet's own hysteresis stays (3 down, 2 up, `fleet.rs:25-26`). an instance that flaps during the soak counts as failed and is rolled back. |
| B9 | two rolls of one service at once (the hub's deploy and a node's `--start`) | fleet allows one drain per service, fleet-wide. the second waits on 409, up to 2 minutes. |
| B10 | a drain would leave nothing | fleet refuses it (design 2). with the hub at 1 instance and no node healthy, `deploy.sh` surges. |
| B11 | port collisions | 4012-4048 are free on every machine in the repo's files. `replicas.py` refuses a count above 8. `node.py` checks the port isn't already bound on `NODE_IP` (`ss -ltn`) before it starts an instance, and names the process that holds it. |
| B12 | the node firewall | `pair.sh` doesn't open ports one by one. the DOCKER-USER rule drops any connection to the node's tunnel address that isn't from the hub (`pair.sh:380`, `--ctorigdst <ip> --ctdir ORIGINAL ! -s <hub>`), and ufw allows `in on wg-slop from 10.66.0.1` on every port (`pair.sh:481-484`). so the new ports work with no firewall change, and are still open only to the hub. `pair-test.sh` "node ports and services" learns the new ranges and still asserts every published port is on `NODE_IP`. |
| B13 | the hub's firewall | `slop-fleet-hub`'s `CHAIN_IN` (`hub.sh:191-214`) limits what wg peers may open on the hub (4400, and 5432/6379/7880/8333 for trusted nodes). hub-to-node connections are the hub's own outbound and aren't limited. nothing to change. the relay's DNAT (`hub.sh:268-270`) is untouched. |
| B14 | fleet signing and allowed services | `/node/roll` is a signed node call like `/node/register`: the same `signed_node` (`fleet.rs:313`), source address check, nonce and 30s window. it may only name a service the node registered and a count it registered. `/hub/roll` and `/hub/kick` need the hub's `OPS_TOKEN` (`hub_authorized`, `fleet.rs:424`), so a node can't drain the hub. `allowed()` is unchanged. |
| B15 | stats targets | unchanged: one agent per machine (`/stats-targets`, `docs/fleet.md`). instances show as containers under that machine (A14, A15). |
| B16 | `container_name` collisions | `fleet/node.yml` sets `container_name: api-${NODE_NAME}`, so `--scale` can't work. the generated services each set their own (`api-<node>-<i>`), and compose never sees two services with one name. a test runs `docker compose config` on the generated file and asserts every name is unique. |
| B17 | an old node build on a new fleet, or the reverse | registration (design 1): either way only instance 1 is routed, nothing breaks, and `node.py` says which side is older. an old node has no `/node/roll` calls, so it restarts the way it does today. an old fleet answers 404 on `/node/roll`, and the new `node.py` treats that as B1. it never restarts without a drain unless told `--force`. |
| B18 | mixed builds during a roll | for a minute two builds answer requests. the api is versioned with the pages: `version.json` and the build in each health answer. migrations follow A13. the frontend already copes with a newer backend because old tabs outlive every deploy today. |
| B19 | the generated compose file goes stale | `replicas.py` runs on every apply and roll, from the compose files in that checkout, and replaces the generated file whole. a hand edit is overwritten, and the file's first key says so in a field compose ignores (`x-generated-by: scripts/fleet/replicas.py`). |
| B20 | lowering a count (`--replicas api=1`) | the extra instances are drained one at a time through `/node/roll` with `phase: "removing"`, stopped and removed. then the new count is registered. |
| B21 | `docker compose up` on the node by hand with the old files | it doesn't know the generated file and leaves the extra instances alone (compose doesn't remove services it doesn't know without `--remove-orphans`). `node.py` never passes `--remove-orphans`. |

### C. rollback

- **one instance**: automatic, during the roll (design 2).
- **a whole release**:
  - hub: `TAG=<old> ./scripts/deploy.sh api` with images, or `git checkout <old> && ./scripts/deploy.sh api` with builds. this is a roll too, one instance at a time.
  - node: `sudo ./scripts/slop-node --tag <old> --start` rolls the node back. `--tag auto` follows the hub again later.
- **the roll machinery itself**: `ROLL=off ./scripts/deploy.sh api` and `sudo ./scripts/slop-node --no-roll --start` swap all at once, as today.
- **replicas**: `sudo ./scripts/slop-node --replicas api=1` and `API_REPLICAS=1` in the hub's `.env` (then `./scripts/deploy.sh api`) go back to one instance each.
- **priority**: `sudo slop-fleet-hub priority eve-thinkpad-t490 backup` puts the hub first again.
- **realtime on nodes**: remove `FLEET_SCALE_REALTIME=1` from the hub's `.env` and `docker compose up -d fleet`.
- **the code**: each step below is its own commit, and the fleet changes are backward compatible both ways (B17). reverting the merge and redeploying the hub, then the node, is safe in that order.

## build order

each step builds, passes its tests and changes nothing visible until the next one uses it. rust follows the repo's style: no `cargo fmt` in `api/`, no comments anywhere, migrations append-only (this plan adds none).

0. **fleet keeps its registrations across a restart (A0).**
   - fleet's state on its own volume (`fleet-state:/state`), the old one read-only for a one-time copy.
   - `load` logs and keeps `fleet.json.bad`, `save` is serialised, `fsync`ed and logs a failure, fleet saves on start.
   - no caddy push before the first check round (B3). the `relay-forward` node keeps the relay route with no fallback to `relay:8889`, and `walk` knows a paired node's dial.
   - `POST /node/hello`, node-ctl's re-register loop (10s hello, 60s re-send), `node.py` writing `wanted/registration.json`, and node-ctl mounting it read-only.
   - unit tests: a state file round trip, a bad file kept as `.bad`, an old file still loads, the one-time copy, the relay pinned with no registration and no check, a route found by a node's dial, the compose/Dockerfile check, node-ctl's file parsing and when it re-registers.
   - `fleet-test.sh`: the restart and the lost state (A0 above). `node-test.sh`: the file is written, 0600, mounted read-only, gone after `--stop-all`, back after `--start`.
   - on the hub after the merge: `docker compose up -d fleet` makes `stream_fleet-state`. `docker compose logs fleet | grep -E "can't write|doesn't parse"` must be empty, and `/routes` must say `"saving": true`. to see the old cause for yourself: `docker run --rm -v stream_fleet-data:/v alpine stat -c '%u %a' /v` prints `10001 755`.
1. **caddy keeps sockets across reloads.**
   - caddy stays on `caddy:2-alpine`, not pinned to a minor (billy's call: the hub already runs a current 2.x, which has `stream_close_delay` (2.7), `least_conn` and the transport's `dial_timeout`). the unit test and `fleet-test.sh` are what catch a caddy that lacks them.
   - add `stream_close_delay 1h` to every `reverse_proxy` in `frontend/Caddyfile`.
   - `sync_caddy` sends one `PATCH` of the whole `servers` object. it sends the `Etag` from its `GET` back as `If-Match`, so a config that changed in between (a deploy's `caddy reload`) answers 412 and fleet plans again on the fresh config instead of writing an old one back. what fleet doesn't own on a handler (`stream_close_delay`, headers) is kept as it was, because only the planned fields are changed in the object fleet read.
   - unit tests: every `reverse_proxy` in `frontend/Caddyfile` is a block with `stream_close_delay 1h`; a plan applied to the servers object changes only the planned fields, keeps the delay, escapes `/` and `~` in names, and the next round's plan is empty.
   - verify: `fleet-test.sh` runs a websocket echo upstream (`test/fleet/ws_echo.py`, the client is `test/fleet/ws_hold.py`) behind two routes, `/ws` with the delay and `/ws-nodelay` without, opens one socket on each, makes fleet push 4 times, and asserts the first is still open and the second was closed. the second is the run "with the delay removed", in the same run, so the test proves it sees the bug every time. `caddy list-modules | grep selection_policies` in the test logs the policies the image has.
2. **in-process drain.**
   - `Drain` in `socket.rs` (a flag and a `watch`, one per process). `wait_for_signal` is unchanged, because fleet, the agent, node-ctl and the monitor must not wait; the app roles (api, chat, events, home) use `drain_on_signal`, which sets the flag, logs `draining`, sleeps `DRAIN_GRACE` (default 5s, `0` is today's behaviour, a fraction like `2.5` is fine, anything else is the default) and only then lets axum stop accepting. chat and events tell their sockets (1001, reason `draining`) after the grace, not at the signal, so a socket that reconnects during the grace isn't sent back to an instance that is about to stop.
   - api health is 503 `{"ok":false,"draining":true}` while draining. chat, events and home answer a real `/health`: redis `PING` within 1.5s and not draining, 503 otherwise, still with `build`. each logs `ready` on its first ok answer.
   - multichat (A11): every platform reader sees the drain at the signal (not at exit, so the other api takes over while this one still serves), stops its sources, drops its lock with the compare-and-delete, leaves the kick subscription and the status keys for the next owner, and wakes the others. the wake is an entry on the redis stream `multichat:wake` (capped at about 64), not `PUBLISH`: the code already tails streams with `XREAD BLOCK` and nothing uses pub/sub, and a stream entry isn't lost between two reads. every api tails it and runs its sweep at once, so the gap is about a second instead of 45s plus the 20s sweep. a draining api starts no new reader. at exit `multichat::settle` waits for the readers to finish, at most `DRAIN_LIMIT`.
   - chat (A26): a counter of history inserts in flight (`PendingInsert`, held by each insert task), not a `JoinSet`: the insert is spawned from many places and a shared `JoinSet` would need a lock on the hot path. the drain waits for it to reach 0 beside the rooms and sockets, at most `DRAIN_LIMIT`, and logs what it couldn't wait for.
   - `stop_grace_period: 40s` on api, chat, events and home in `docker-compose.yml`, so docker's default 10s doesn't cut the grace and the drain short.
   - rust unit tests: readiness is 503 with `draining` and with redis down, `DRAIN_GRACE` parsing (`0` is today's behaviour), a drain starts once and every watcher hears it, the insert counter. an ignored redis test (`REDIS_URL=... cargo test -p api -- --ignored a_draining_api_releases`): the release script drops only our own lock, and the hand-over adds a wake. not built here: the two-instance multichat hand-over test, which needs postgres and destinations on; it belongs to `roll-test.sh`.
3. **fleet: replicas, tiers, least-conn.**
   - `port_of`, `replicas` in register, checks per instance, the hub's instances from `*_REPLICAS`.
   - tiered `upstreams`, `least_conn`, `dial_timeout`, the `walk` changes (A3, skip `errors`), the first-round wait (B3).
   - as built:
     - `NodeInfo.replicas` (a count per replicable service, 1 when missing) and `Fleet.hub` (the hub's own checks, keyed like a node's) are saved with the rest; an older `fleet.json` loads with 1 of each, and an older fleet ignores both fields.
     - a registration's `replicas` must name a service the same registration names, one of api, chat, events, home, 1 to 8, or it is a 400. the reply always carries `"replicas"` (every replicable service it registered, 1 when not asked). `/node/hello` and `/routes` show it too. a deregister drops the service's count and checks.
     - fleet checks the hub's instances on the compose network: `http://api:4000/api/health`, `http://api-2:4000/api/health`, ..., and `relay:9300`, the same 3-down/2-up. the hub's first instance starts healthy (fleet assumes the hub is up until it sees otherwise) and an extra one only after 2 passes. `/routes` has `"hub": {"priority": 100, "replicas", "checks"}`. `FLEET_HUB_PROBE_HOSTS=api=127.0.0.5,...` maps a hub name to another address for the probe only; it exists for `fleet-test.sh`, where fleet runs on the host and can't resolve compose names.
     - a tier is every healthy instance with one priority. the hub's tier is its healthy instances at 100. only the best non-empty tier is pushed, in registry order then the hub. when that is the hub's first instance alone, nothing is pushed and caddy keeps the Caddyfile's hub dial. so a node behind the hub (200) gets traffic only when fleet sees every instance of the hub's tier down, and with nothing healthy anywhere the hub's dial stays as the last resort.
     - `health_checks`, `load_balancing` (`least_conn`, `try_duration 2s`, `try_interval 250ms`) and `transport` (`dial_timeout 1s`, keeping any other field the Caddyfile set) go on a route whenever its list isn't the hub's dial alone, a single node instance included, so caddy's own check takes a dead single upstream out and the `handle_errors` fallback (step 5) answers.
     - `FLEET_SCALE_REALTIME` gates nodes only, as its name says: with it off no node gets chat or events, but the hub's own instances are routed as `CHAT_REPLICAS` and `EVENTS_REPLICAS` say. that is what lets `deploy.sh` surge the hub's chat for a roll (a second instance for a minute). keep both at 1 until A8 and A9 land, or each third of a room sees its own count.
     - `walk` knows a route by any dial fleet could have pushed: the hub's `<svc>:<port>` and `<svc>-<i>:<port>`, or a paired address with `port_of(svc, i)`. it never goes into `errors`.
     - `fleet/hub.yml` passes `API_REPLICAS`, `CHAT_REPLICAS`, `EVENTS_REPLICAS`, `HOME_REPLICAS` (default 1) to fleet. a value outside 1 to 8 is logged and read as 1.
   - unit tests: `port_of` and its range (unique, 4012-4048, clear of every other port), the hub's dials and probe urls, a count of 0 or 9 refused and so is one for a service not registered or an untrusted node's, an old registration means 1, the best tier only, two machines at one priority share a tier, one instance down leaves the rest, a check past the count is never routed, the hub's own instances, the backup node when fleet sees the hub down, realtime held on the hub, a route found with no hub dial, `errors` untouched, `least_conn` and `dial_timeout`, the hub counts from env, a registration keeps only its instances' checks.
   - `fleet-test.sh`, reworked for tiers: a new node behind a healthy hub gets nothing pushed, and becomes the tier when the fake hub fails fleet's checks; a promoted node is the tier by itself with `least_conn`; then 3 fake api instances on 127.0.0.1 ports 4000, 4012, 4013 (`fake_node.py` takes a port list and a per-port down flag): 60 requests through caddy land on all three, one down leaves two, all down sends caddy back to the hub, refused counts are 400, and a registration without `replicas` drops back to one instance.
4. **fleet: rolls.**
   - `/node/roll`, `/hub/roll`, `/hub/kick`, `/rolls`.
   - `draining` with the lease, one drain per service, refusing a drain that leaves nothing, `rolls` and the event ring in `fleet.json`.
   - as built:
     - `POST /node/roll` (signed, trusted nodes only, from the node's address) and `POST /hub/roll` (`OPS_TOKEN`) take `{"roll","service","i","k","n","phase","from","to"}`. `service` is api, chat, events or home, `i` 1 to 8, `k` at most `n`, `phase` one of `restarting`, `removing`, `done`, `rolled-back`, the id and builds plain words. a body that breaks one of those is a 400 before fleet looks at its state, with one order (`roll_refusal`): the shape first (service, `i` 1 to 8, phase, words), then whether the machine registered that instance, a 409 for an instance number above its registered count in every phase, and only then `k` and `n`, so `i: 4` on a machine with 3 is a 409 whatever its counters say.
     - `restarting` and `removing` are drains. fleet answers 409 with the reason when the instance isn't registered (a node may only name a service and an instance number it registered), when another instance of that service is draining anywhere, or when no other healthy instance of it would be left (a node's routable instances and the hub's, any priority). on yes it saves the lease (180s) and the roll, pushes caddy before it answers (the orchestrator's 200 means caddy already stopped sending new requests there), and logs `roll eve-thinkpad-t490 api 2/3 restarting (instance 2) a3f8c53`. asking again for the same instance is a 200 that changes nothing.
     - `done` and `rolled-back` probe the instance on its own port (a node's address, or the hub's name on the compose network) until it passes twice in a row, at most 15s, with no lock held. then fleet clears the drain, marks the check healthy (so the push doesn't wait for 2 more rounds), saves, pushes and answers `{"ok":true,"healthy":true,"build"}`. otherwise 409, and the drain stays until a later `done` or the lease. `rolled-back` also sets the roll's `error`.
     - `check_once` clears a lease past 180s, sets the roll's phase to `lease-expired` with the reason, and writes the event; health decides from then on.
     - `Fleet.drains`, `Fleet.rolls` (one per `<machine>/<service>`, the hub is `hub`) and `Fleet.events` (the last 200) are saved in `fleet.json`, so a fleet restart keeps a drained instance out of caddy. a register with a lower count, a deregister and `/node/off` drop that node's drains for instances it no longer has.
     - `GET /rolls` (`TARGETS_TOKEN` or `OPS_TOKEN`) answers `{"active", "recent", "draining"}`: active rolls (restarting or removing, or done with `k < n`, touched in the last 10 minutes), the event ring newest first, and the leases.
     - `POST /hub/kick` (`OPS_TOKEN`) pushes caddy now and answers when the push is done.
   - unit tests: a second drain gets 409 and a drained instance leaves the list, one drain per service fleet-wide (the hub too), another service may drain at once, an unregistered instance or relay is refused, the last healthy instance can't be drained (the hub's api counts while healthy; a lone hub instance needs the surge first), the lease expires, `done` needs two passes in a row, a fleet restart keeps a drain and the roll, the ring keeps 200, a bad roll request is refused before anything moves.
   - `fleet-test.sh`: an unsigned, wrong-address, untrusted or unregistered roll is refused; a drain leaves caddy before the answer; a second drain is 409; `/rolls` shows the roll and its lease; a fleet restart keeps the drain; `done` brings the instance back in the same push; `done` on an instance failing its health is 409 after 15s and accepted once it is healthy (`sign.py` waits up to 30s for an answer, its `timeout`, since fleet holds `done` up to 15s); draining the last healthy instance is refused; `/hub/roll` needs the token and drains and finishes the hub's api; `/hub/kick` answers; the event ring has every step.
5. **the Caddyfile fallback.**
   - the `handle_errors` block (design 1), inside the site's existing one after `/watch/*`: `/api/streams` to `home:4100`, `/api/*` to `api:4000`, `/chat/*`, `/rt` and `/rt/*` to `chat:4100`, `/events` to `events:4100`, each on caddy's own 502 or 503 and each with `stream_close_delay 1h` and `real_ip`. `@api_down` says `not path /api/streams /api/metrics`, so the order caddy sorts the named matchers in doesn't matter and a dead agent's `/api/metrics` isn't sent to the api.
   - verify: `fleet-test.sh` adds the `/api/*` fallback to its Caddyfile, checks fleet never rewrites it (`caddy_routes.py errors`, which `upstreams` and `order` now skip), routes to pc1's three instances, kills the fake node with `SIGKILL` (no check in between), and asserts 10 requests in a row all answer `hub-api`, then that fleet takes the node out and the fallback is still the hub's. the Caddyfile unit test covers the new proxies' `stream_close_delay`. not validated with a real caddy on the machine this was written on (no caddy or docker there): `deploy.sh` runs `caddy validate` before every reload, and `fleet-test.sh` runs a real one.
6. **`scripts/fleet/replicas.py`.**
   - make the generated services, `-any` aliases and agent env entries (A14). no `hostname:` (A18).
   - verify: `node-test.sh` with its fake docker runs it on `fleet/node.yml` and checks:
     - the names and ports.
     - no secret in the output (it greps for a planted password).
     - `docker compose config` accepts the result (when a real docker is there).
   - as built:
     - `python3 scripts/fleet/replicas.py [--node] -f <file>... --out <path> api=3 chat=2` (or `import replicas` from `node.py`). it reads the merged model with `docker compose config --no-interpolate --format json`, so every `${...}` stays a placeholder and no value from an env file can land in the output. `--env-file` is passed through only so compose doesn't read the repo's `.env` for its own settings.
     - `--no-interpolate` can't parse a short volume or port spec whose variable has a `:` in it (`${NODE_DIR:-/etc/slop-node}/node_secret:/run/node_secret:ro` is "too many colons"). node-ctl's two binds in `fleet/node.yml` are now the long syntax with `create_host_path: true`, which compose normalises to exactly what the short form was. a new short spec with `${X:-...}` in `fleet/node.yml` or `docker-compose.yml` breaks the generator; `node-test.sh` runs it on both files with a real compose when there is one.
     - instance 1 gets only additions: `labels` `slop.role` and `slop.instance=1`, `INSTANCE=1`, and the `<svc>-any` alias on its default network. instance i is a copy of the merged service without `container_name`, `ports`, `depends_on`, `hostname`, `build`, `profiles`, `links`, with `container_name: <the first's name>-<i>` (`api-${NODE_NAME:?}-2` on a node, `api-2` on the hub), the same labels and env with its own number, the alias, and on a node `ports: ["${NODE_IP:?}:<port_of>:<4000 or 4100>"]`. the hub's copies publish nothing.
     - the agent's `TIMINGS_FROM` gets `<svc>-<i>=http://<svc>-<i>:9300` per extra instance, `HEALTH_FROM` the same for chat, events and home on `/health`, `COUNTS_FROM` the extra events on `/online`, appended to whatever the merged value was (the hub's `${HEALTH_FROM:-...}` stays a default with the entries after it). with one of each the agent isn't in the file, so it isn't recreated for nothing.
     - on a node the file also sets relay's `API_URL` to `http://api-any:4000`; `fleet/node.yml` keeps `http://api:4000`, so a compose run by hand without the file is what it was. the hub's relay and every `dummy` are left alone.
     - relay and dummy counts are refused with the reason, and so is anything outside 1 to 8 or not one of api, chat, events, home. `port_of` in the script is checked against `fleet.rs` by `node-test.sh`.
     - the api answers `X-Served-Instance: <INSTANCE>` (1 to 8, 1 when unset) beside `X-Served-By`, from the same response layer.
     - the earlier node-test failure "the hub's own compose file is unchanged for relay" wasn't the `stop_grace_period` edit (that check only looked at relay, which didn't change): it parsed `docker-compose.yml` with PyYAML, which a stock python doesn't have. it now reads compose's own json for the hub file, and a second check pins `stop_grace_period: 40s` to exactly api, chat, events and home.
7. **`node.py`: `--replicas`, `--roll`, `--no-roll`, `--force`.**
   - `apply` starts and registers the instances.
   - `stop` drains per instance.
   - `restart` is a roll of one.
   - the roll writes `.roll.json` and rolls back.
   - the manager shows each instance as a row (`api #2`) in the existing row format.
   - verify: `node-test.sh` with the fake docker and a fake fleet:
     - the order of calls (roll restarting, recreate, health, done, next).
     - a timeout leads to a rollback with the old image id and a stop.
     - fleet down stops before anything restarts.
     - `--replicas api=1` drains and removes 2 and 3.
     - the port-in-use check.
   - as built:
     - `--replicas api=3,chat=2` is saved as `REPLICAS` in `node.env` (merged with what was there; all at 1 drops the key) and warns when the app instances outnumber the cores (A22). relay, dummy and anything outside 1 to 8 are refused with the reason. `--start` (or `--services`) applies it. in the manager `i` asks for it and applies; `r` is still restart, which is now a roll for the app services.
     - every apply and roll rewrites `/etc/slop-node/replicas.json` with `replicas.py`, and every compose call after that adds it as a `-f`. the registration (and `wanted/registration.json`, which node-ctl re-sends) carries `"replicas"` for each app service it names; an old fleet's reply without `"replicas"` gets the "deploy the hub first" line when a count is above 1.
     - apply: a lower count first drains each extra instance, highest first, with `phase: "removing"` (an instance fleet says isn't registered is just removed), then `docker stop -t 30` and `docker rm -f` by container name, so an instance the generated file no longer has is still found. then the file is rewritten, and one `compose up -d --no-deps --no-build` brings up pages, every non-app service as before, and every app instance that isn't running (nothing serves on those, so nothing drains). a new instance's port is checked first with `ss -Hltnp` on `NODE_IP`, `0.0.0.0` and `*`; a holder stops the apply before anything starts and is named (`nginx (pid 4242)`). then it registers, saves, and rolls the running app instances whose image id differs from the wanted image's (or whose compose config hash differs from `docker compose config --hash`), in the order api, chat, events, home. an image that isn't pulled yet counts as different.
     - a roll per service: `restarting` (409 is asked again every 5s for up to 120s, then the roll stops with the instance untouched; no answer or a 404 stops with nothing restarted and names `--force`), the drain wait (api 10s, the rest 3s), `up -d --no-deps --no-build --force-recreate <svc>-<i>`, wait up to 90s for an ok health answer on `NODE_IP:<port_of>` (a container that exited or restarted fails at once), `done` (retried on no answer for 60s, a 409 is a failure), a 5s soak that checks health and the container again, then `k/n`. `k/n` counts the instances being rolled, not every instance: `--start` after one image moved is `api 1/1`.
     - a failure prints the instance's last 30 log lines, tags the image id it ran before as `stream-api:rollback-<first 12 of the id>` (local only, so a moved tag can't fool it), recreates the instance with `TAG` set to that for that one call, waits for it, sends `rolled-back`, pins `TAG` in `node.env` to the old container's tag when it had one, and exits non-zero with the retry line. when the old image doesn't come back either, the instance is stopped, the drain stays until its lease, and the message says the others still serve.
     - `.roll.json` (repo root, `SLOP_ROLL_FILE` overrides it) is rewritten on every step: `{machine, service, k, n, phase, instance, since}` plus `error` on a failure. phases: `restarting`, `done`, `rolling-back`, `rolled-back`, `failed`, `removing`, `removed`.
     - `--roll [api,chat]` rolls every running instance of those services (all four when none is named) on the image this machine is set to, after following the hub's tag like `--start`; the same image is fine. `restart` (and `r` in the manager) on an app service is a roll of its instances, on an instance row (`api #2`) a roll of that one. relay, dummy, agent and the rest restart as before.
     - `--no-roll` with `--start` or `--services` puts the running app instances in the one `up` with the rest, which recreates what changed all at once, as before. `--force` skips fleet (no drain request, no `done`) and passes `DRAIN_GRACE=7` for the recreate; `docker-compose.yml` now hands `DRAIN_GRACE` to api, chat, events and home (empty is the 5s default), so the next plain apply sees a different config hash and rolls those instances once more onto the default.
     - stopping a whole app service (unpicking it, `--stop-all`) still deregisters it and waits 30s, which drains all its instances in fleet at once, then stops every instance there is, including ones only `docker compose ps` still knows. per-instance drains are for a roll and a lower count, where the rest keep serving.
     - the manager lists `api #2`, `api #3` under `api` in the existing row format (container `api-<node>-2`). `s` and `x` on an instance row say that `i` sets the count. `--status` lists every instance.
     - tunables for tests only, from the environment: `SLOP_ROLL_TIMES=stop=0,drain_api=0,drain=0,ready=1.5,soak=0,wait=1,retry=0.2,done=1,poll=0.1` and `SLOP_NODE_HEALTH=http://127.0.0.1:<port>/health/{service}/{i}`.
8. **`deploy.sh`: `roll_app`.**
   - `*_REPLICAS`, the surge, `ROLL=off`, caddy before the roll and the kick (B4), and `check_swapped` with instance names.
   - verify: a new `test/fleet/deploy-roll-test.sh` drives `deploy.sh api` against a fake docker (the `node-test.sh` pattern) and a fake fleet, and checks the order (pages, fleet, api..., chat..., events..., home..., agent), the surge with one instance, and `ROLL=off`. `dbpass-test.sh` still passes.
   - as built:
     - **a change to fleet for the surge.** fleet reads the hub's counts from `*_REPLICAS` at start, so a surge `api-2` would never be checked or routed and the drain of `api` would stay refused. `POST /hub/replicas {"service","n"}` (`OPS_TOKEN`, api/chat/events/home, 1 to 8) sets the hub's count until fleet restarts; a lower count forgets the higher instances' checks and drains, like a node's lower registration. it is runtime only (not saved), so a fleet restart mid-surge goes back to `.env`'s count and the surge instance just stops being routed. a unit test covers it. an older fleet answers 404 and `deploy.sh` restarts that service in place with a warning.
     - `use_replicas` runs in every full and partial deploy. without `fleet/hub.yml` in `COMPOSE_FILE` it refuses any `*_REPLICAS` above 1 and removes `.replicas.json`; with it, `replicas.py` writes `.replicas.json` and `deploy.sh` exports `COMPOSE_FILE=<the .env value>:.replicas.json` for every compose call after that. a value outside 1 to 8 stops the deploy.
     - `deploy.sh api` (and `--pull` with an api change) runs `roll_app`; a full deploy runs it before its `compose up -d` when the api and fleet containers are already running, so that `up` finds the app services current. `ROLL=off` or no fleet: the old one-`up` swap, with every instance named, and one warning line.
     - `roll_app`: in images mode, pages are published when the pages container's image isn't the wanted one (`frontend` named too means it ran already; in build mode pages aren't built for an api deploy). then `compose up -d fleet`, waiting up to 60s for its `/health`, `sync_caddy`, `POST /hub/kick` (B4), the removal of instances above the count (drained with `removing`, `docker stop -t 30`, `docker rm -f`; fleet already forgot them after its restart, so its "isn't registered" is fine), then api, chat, events, home, and the agent.
     - per service: instances that aren't running start in one `up` (nothing serves on them). the running ones roll one at a time, `k/n` over those: `POST /hub/roll` restarting (409 asked again every 5s for 120s; no answer, 404 or 401 stops with nothing restarted and names `ROLL=off`), the drain wait (api 10s, the rest 3s), `up -d --no-deps --force-recreate`, wait for docker's health (`healthy`, or `running` 5s with no healthcheck; `unhealthy`, an exit or a restart fails at once; 90s at most), `done`, a 5s soak, `.roll.json`.
     - the surge: with one instance, the first drain is asked once. a 200 means something else carries the service (a node ahead of the hub) and it rolls in place. a 409 means a second one: with at least 1.5 GB available (`MemAvailable`), `POST /hub/replicas n=2`, `.replicas.json` rewritten with `<svc>-2`, `up -d <svc>-2` and wait for it, roll instance 1 (its drain waits on 409 until fleet has seen `<svc>-2` pass twice), drain and remove `<svc>-2`, `n=1`, `.replicas.json` back. under 1.5 GB it warns and recreates in place.
     - a failure prints the instance's last 30 log lines, tags the image id it ran before as `stream-api:rollback-<12 of the id>`, recreates it with `TAG` set to that for the one call, waits, sends `rolled-back`, takes the surge away if there was one, and stops the deploy (`die`). when the old image doesn't come back either, the instance is stopped and stays drained until its lease.
     - fleet is called at `FLEET_URL`, default `http://<HUB_WG_IP or 10.66.0.1>:4400`. the token goes to curl on stdin (`--config -`), never in argv. the reply is kept in one temp file per run so the reason survives the `$(...)` the status code comes back through.
     - `swapped_containers` names every instance (`api api-2 api-3 chat ... agent`), so `check_swapped` checks them all.
     - `.env.example` gains `API_REPLICAS=1`, `CHAT_REPLICAS=1`, `EVENTS_REPLICAS=1`, `HOME_REPLICAS=1`, so `sync_env_keys` writes them into the hub's `.env`. `deploy.sh --help` says how the roll goes and `ROLL=off`.
     - `deploy-roll-test.sh` sources `deploy.sh` without its last line (`main`), with a fake docker that keeps container state in files and a fake fleet that refuses the drain of a lone instance until a surge or a node carries it. it checks the order with a surge per service, a node carrying the traffic, `API_REPLICAS=3` (new ones start, then 1/3 to 3/3, then back to 1 removes 3 then 2), a bad chat image going back with the surge removed and events untouched, too little memory, `ROLL=off`, no fleet (swap as today, replicas refused), fleet down. tunables for it: `FLEET_URL`, `FLEET_WAIT`, `ROLL_DRAIN_API`, `ROLL_DRAIN`, `ROLL_READY`, `ROLL_SOAK`, `ROLL_WAIT`, `ROLL_RETRY`, `ROLL_SETTLE`, `ROLL_FREE_MB`.
     - dummy, video, voice, monitor and relay are untouched by all of this.
9. **stats.**
   - the agent matches by `slop.role` (A14).
   - the monitor polls by role and instance (A15) and reads `/rolls`.
   - the card's roll line, `slop-stats` reads `.roll.json`, node-ctl allows the instance shells (A16).
   - verify: `stats-test.sh` with a fake `.roll.json`, `admin-test.sh` with a fake fleet answering `/rolls`, a `ctl-test.sh` case for `api-2`, and monitor unit tests for the summing.
   - as built:
     - the agent reads `slop.role` and `slop.instance` into each container (`role`, `instance`, only api, chat, events, home and 1 to 8). a `HEALTH_FROM` entry attaches by container name, then compose service, then to the first instance of that role, so a renamed instance 1 still gets `chat`'s probe and `chat-3` never gets it. the running list it filters probes, counts and timings by holds the role for instance 1 too. every `COUNTS_FROM` entry whose name is `events` or `events-<i>` is read and the `/online` maps are summed per name before they become the site's counts: a name on two instances is one person, every socket counts. (the per-instance entries themselves come from `replicas.py`, step 6.)
     - the monitor puts its `/api/health` poll on the container with `slop.role=api` and instance 1 first, then on `api` by name or service as before. series stay keyed by container name, which is stable per instance.
     - the monitor reads fleet's `/rolls` with the `TARGETS_TOKEN` it already has, at the `/stats-targets` url with the path swapped, every 30s and every 5s while `active` isn't empty. an older fleet's 404 is logged once at info and the cards show nothing. `/api/monitor/machines` gains `roll` on a machine with an active roll (the hub's card is fleet's `hub`): `{service, k, n, phase, instance, since}`, the newest by `updated`. the card writes `api 2/3 restarting · 14s` as one `msub` line under its name, the class the card already uses for its "switched off on purpose" line: text only, nothing new drawn. events new since the last read go into that machine's events list as `roll api 2/3 done (instance 2) 9d01e22` (kind `roll`), with the first read only learning where the ring is, so a restart of the monitor doesn't repeat them.
     - `slop-stats` reads `.roll.json` (the path `node.py` writes, `SLOP_ROLL_FILE` overrides it) and shows `roll: api 2/3 restarting (instance 2) · 14s` under the container rows, bold for `rolling-back`, `rolled-back` and `failed`, with the error masked like the log lines. a roll that finished (`done` or `removed` at `k = n`) shows for 10 minutes, then the line goes; a missing or broken file is no line.
     - node-ctl opens a shell in a compose service `api-<2..8>`, `chat-<i>`, `events-<i>`, `home-<i>` only when its `slop.role` label is that service (`api-2` with `slop.role=api`). `api-9`, `api-02`, `agent-2` or an unlabelled `api-2` get none, and the socket-holder refusal (F17) still wins over every name.
     - tests: agent (role matching, the summed online map, `role_of`), monitor (the poll on instance 1 by label, the `/rolls` url, the newest active roll per machine, events not told twice), node_ctl (the instance shells and the refusals). `ctl-test.sh` runs `api-2` with and without the label and with the socket. `admin-test.sh` checks fleet's own `/rolls` auth and shape, then a monitor against a small fake fleet: it asks `/rolls` with its token and the hub's card carries the roll. `stats-test.sh` writes `.roll.json` in its phases.
10. **realtime across instances.**
    - the redis room count (A8): `room_count.rs` holds the Lua and the parsing; `Rooms` keeps `others` per room, a dirty set and a nudge, and `keep_counts` publishes. `ChatState::room_count` is what `/rt`'s retell sends.
    - the redis chat bucket (A9): `Limiter::sharing(redis)` in `chat::run`; `take` is async. a limiter with no redis (tests) is the in-memory bucket alone.
    - chat, events and home waiting for migrations (A12), in `main.rs` before each role's `run`.
    - unit tests: a heard count adds to the local one, a dead redis leaves the bucket to the process, bucket keys are one per kind, speaker and room, `others` parsing, `missing` migrations.
    - ignored tests against a real redis, like the other chat tests (`REDIS_URL`, default `redis://127.0.0.1:6379/15`): `REDIS_URL=redis://127.0.0.1:16379/15 cargo test -p api -- --ignored two_instances` runs `two_instances_share_one_bucket` and `two_instances_agree_on_a_rooms_count` (two `Rooms` with their real readers: joins on both, a stale and a fresh ghost instance, a peek in a fresh room, nothing left once empty). `a_migrated_database_is_waited_for_not_at_all` needs `TEST_DATABASE_URL` too.
11. **frontend.** not built yet.
    - the 3s hold for `/rt` and legacy chat (presence, counts, `live`, the send queue).
    - jitter and the 1001 fast path for legacy events, watch and preview.
    - node unit tests in `frontend/tests/`:
      - `rt-core.test.ts` with the existing `FakeClock`: a 1001 close and a reconnect inside 3s never set the phase to closed and never clear presences, and a send in the gap goes out after `ready`.
      - a new `events-retry.test.ts` for the legacy jitter.
12. **the container roll test** (below), then `FLEET_SCALE_REALTIME` documented (off by default, and how to turn it on for nodes), then `docs/fleet.md` and `docs/scripts-and-config.md` updated to match. built.
    - as built: `test/fleet/roll-test.sh` with `fake-docker-procs`, `load.py` and `ws_client.py` (the test plan below says what each does). written on a mac without docker: the node.py, fake docker and fleet part ran there against a stand-in app (the roll, the event ring, the rollback, the pinned tag), the rest needs its first run on linux.
    - one change to the app for it: api, chat, events and home listen on `BIND` (an ip, default `0.0.0.0`, `listen_addr` in `main.rs`; anything that isn't an address is logged and read as `0.0.0.0`), so the hub's and the node's processes can share port numbers on one host. nothing sets it in compose.

## test plan

**`test/fleet/roll-test.sh`**, structured like `fleet-test.sh`: `ENGINE` picks docker or `sudo podman`, `FLEET_BIN` the api binary (`cargo build -p api` first), the `ok`/`bad` counters, one cleanup trap. no VM, linux only (host networking, `/proc`, `127.0.0.5` on `lo`). it needs 4000, 4012, 4013, 4100, 4022, 14410, 18090, 15439 and 16389 free on 127.0.0.1 and says which one isn't.

- **set up**:
  - postgres (`postgres:17-alpine` on 15439) and redis (`redis:7-alpine` on 16389) containers, on the host network like the test's caddy.
  - no s3: `S3_ENDPOINT` is a closed port, so the api only warns (an s3 url's bucket check is optional at start and in `/api/health`). `VIDEO_URL` is a closed port too.
  - a stub `PAGES_DIR` with an `index.html`, so the api's health says `pages: true` and fleet routes it.
  - a real caddy (`caddy:2-alpine`) with a Caddyfile cut from `frontend/Caddyfile`: `(real_ip)`, the `/api/*` and `@rt` (`/rt /rt/*`) blocks with `stream_close_delay 1h`, and the `@api_down` and `@chat_down` fallbacks in `handle_errors`. `api` and `chat` resolve to 127.0.0.5, the hub.
  - a real `api fleet` with a registry of one trusted node `pc1` at `127.0.0.1`, priority 10, `FLEET_SCALE_REALTIME=1` (so a node may carry chat) and `FLEET_HUB_PROBE_HOSTS` pointing the hub's names at 127.0.0.5.
- **the processes**, every one the real binary on the host, started by `test/fleet/fake-docker-procs` (`proc-start <name> <build>`), with `RATE_LIMITS=off`, `DRAIN_GRACE=2`, `TIMINGS_PORT=0`, `MACHINE_NAME`, `INSTANCE` and `BUILD` set:
  - the hub: an api on 127.0.0.5:4000 (started first, it migrates the database) and a chat on 127.0.0.5:4100.
  - the node `pc1`: api on 4000, 4012, 4013 and chat on 4100, 4022, all on 127.0.0.1, build `old`. two processes can hold one port number on two addresses because each binds `BIND` (an address, default `0.0.0.0`), which api, chat, events and home now read. nothing in compose sets it, so containers are unchanged.
  - a test account signs up on the hub's api, and its login cookie is what the load, the writes and the chat lines use.
- **the roll**: `node.py --roll api,chat`, the real script, with `SLOP_NODE_DIR` holding a `pair.env` for `pc1` (`NODE_IP` and `HUB_IP` 127.0.0.1, no hub ssh, so `--whoami` fails fast and a fake `ssh` refuses anyway), its secret, and `node.env` with `REPLICAS=api=3,chat=2`, and `TAG=new` in its environment. `PATH` starts with a directory whose `docker` is `fake-docker-procs`, which:
  - answers `compose ps` from its pid files, `compose config` with a small model for `replicas.py`, `inspect` with `sha256:<build>` and `test/stream-api:<build>` (so the rollback tags `rollback-<build>`), `logs` with the instance's own log.
  - answers `compose up -d --force-recreate api-2` by sending SIGTERM to that port's process, waiting for it to exit (40s, then SIGKILL), and starting the binary again with `BUILD` set to the env file's `TAG` (`rollback-` stripped). every stop and start goes in `events.log` with the time.
  - with `API_FAIL_START=1` (or an instance name) starts `api-2` as a process that prints a line and exits at once, unless the tag is a `rollback-` one.
  - node.py talks to the real fleet with the real signature, so the drain, the 409s, `done` and `rolled-back` are fleet's own. the roll times are node.py's defaults (`ROLL_TIMES` passes `SLOP_ROLL_TIMES` through for a quicker local run).
- **load**: `test/fleet/load.py run`: 20 clients loop `GET /api/me` (half logged in), `GET /api/health` and `POST /rt/ticket` (so chat's instances are counted too) through caddy, a new connection each request, recording status, `X-Served-By` and `X-Served-Instance`. one more client `PUT`s the test account's status the whole time, to cover writes in flight. `load.py report` reads the records and `events.log`.
- **a websocket**: `test/fleet/ws_client.py run` holds `/rt` through caddy like the browser: `hello`, `ready`, `sub` with `since` set to the newest id it has, answers pings, a 1001 close waits 0 to 1.5s and anything else 250ms doubling with up to 50% jitter (`wire.ts`). a second socket, logged in as the test account, says a line in the account's room every 3.5s straight to a chat instance's own port (4100, then 4022 when that one closes), keeping the acked ids. 3.5s because a logged-in speaker's bucket is 3 lines per 10s. `ws_client.py report` compares.
- **asserts**, after `--roll api,chat`:
  - zero failed requests: every answer 200, no 502 or 503, no connection error, and at least 20 writes went through.
  - the hub served none of them (`X-Served-By: hub`), because the node tier always had two healthy instances.
  - every instance served requests before its stop and after its start (from `events.log`), and its health ends on `build: new`.
  - fleet's event ring has `api 1/3 .. 3/3` and `chat 1/2 .. 2/2`, each `restarting` then `done`, and nothing active or draining at the end. a sampler read `/rolls` every 0.5s during the roll: it saw each of those steps restarting and never two instances of one service draining at once. the fake docker never had two instances of one role down at once either. `.roll.json` ends on `chat 2/2 done`.
  - the socket got every acked line, none twice by id, in id order; it was closed with 1001 at least once and at most once per chat instance, never any other way, and was subscribed again within 2s each time (`RECONNECT_MAX` changes that for a slow machine).
- **rollback**: a second roll, `API_FAIL_START=1 TAG=newer node.py --roll api`, under a second load: api goes to `newer`, api-2 exits at once, goes back to `new`, node.py exits non-zero with `roll stopped: api-2 didn't come up on newer` and the instance's last log lines, fleet's last api event is `api-2 2/3 rolled-back`, nothing stays drained, caddy routes all three again, api-3 is still on `new`, `TAG` is pinned to `new` in `node.env` (which had none), and the load saw zero failures and nothing from the hub.
- a failure prints node.py's output, fleet's log, `events.log`, the reports and the tail of every instance's log (never the env file).
- run: `cargo build -p api && ENGINE=docker ./test/fleet/roll-test.sh`, and `ENGINE="sudo podman"` on linux. about 4 minutes.
- not covered here: the two-instance multichat hand-over (A11), which needs platform credentials, and the browser's look during the gap (`test/rt-roll.js`, below).

**rust unit tests**: fleet (steps 3 and 4), drain and health (step 2), the room count and the bucket (step 10), `node_ctl` (A16). `cargo test -p api`.

**the browser**: the repo's browser tests are plain node scripts that drive the `playwright` library (`test/*.js`, run by `./scripts/test.sh`). there is no `playwright.config`. `test/live-modules.js` is the pattern for a mocked backend: a vite dev server, `context.routeWebSocket`, `page.route`. a new `test/rt-roll.js`:

- serves the app from `vite` with a fake `/rt` through `routeWebSocket`. it answers `hello` with `ready` and `sub` with lines, and the test can close it with 1001.
- `/api/me`, the chat history and the ticket answer through `page.route`.
- asserts:
  - after a 1001 close the page opens a new `/rt` within 2s, and its `sub` carries `since` with the last line's id.
  - the header still says `live` throughout. `#my-presence` never shows `offline`.
  - a line typed during the gap is sent after `ready`, not lost.
  - no chat skeleton appears. the room's lines are the same before and after, plus the replayed ones, no duplicates.
- the same with a plain close (1006) that comes back after 5s: here the page may show `closed`, and must recover with no lost lines.
- `SharedWorker` is deleted in a second run, so the in-tab socket is covered too.
- run: `BACKEND=http://127.0.0.1:5199 npm run dev` in `frontend`, then `node test/rt-roll.js` (`BASE_URL` defaults to `http://localhost:5173`). `./scripts/test.sh http://localhost:5173 rt-roll` runs it too when the url's `/api/health` answers 200; with no stack behind vite it stops at that check, so run the file directly.
- as built: playwright's `routeWebSocket` does not see a `SharedWorker`'s sockets, which go through vite's proxy to `BACKEND`. so the test also serves the same fake `/rt` itself on `127.0.0.1:5199` (`RT_FAKE_PORT`, a stdlib websocket server in the test), and the worker run uses it when vite's `BACKEND` points there; with any other `BACKEND` the worker run says `SKIP` and only the in-tab run counts. the fake holds the new socket's `ready` until the test has typed a line, so the gap is always there to type into. the plain close uses 1011 (a close frame can't carry 1006) and refuses every connect for 5s. with `HOLD_MS` set to 0 the 1001 step fails (send is disabled in the gap), so the test sees the bug.
- not covered in a browser: the legacy `/chat/<room>` hold (`?rt=0`). its logic is in `ChatRoom.connect` and is checked by reading and `tsc`; a run with `?rt=0` and a fake `/chat` socket is the next thing to add.

## morning checklist (draft)

after the PR merges and CI has pushed images for the merge commit. the hub first, then the thinkpad. every step can be undone with the line under it.

**on the hub** (ssh in, `cd` to the repo):

1. `git pull` and look at `.env`: `COMPOSE_FILE=docker-compose.yml:fleet/hub.yml` must be there, or there is no fleet and no roll.
2. `docker compose exec frontend caddy version`: it must be 2.8 or newer (`stream_close_delay`, `least_conn`, `dial_timeout`). the image is `caddy:2-alpine`, so a `docker compose pull frontend` brings the newest 2.x.
3. `./scripts/deploy.sh --pull`. this is the last all-at-once swap on the hub, because the roll is in the new `deploy.sh`.
   - it moves caddy (the Caddyfile changed: one recreate, every socket drops once, browsers come back), pages, fleet, then api, chat, events, home.
   - watch for `healthy: HTTP 200`.
   - undo: `git checkout <old commit> && ./scripts/deploy.sh --pull`.
4. `curl -s -H "authorization: Bearer $(grep ^OPS_TOKEN= .env | cut -d= -f2-)" http://10.66.0.1:4400/routes | python3 -m json.tool | head -40`: the build is new, and the thinkpad is listed with its current services.
5. `./scripts/deploy.sh api`: the first real roll, on the same image. watch the `roll api 1/1 restarting .. done` lines (one instance on the hub, so a surge), and the stats page's machine card.
   - undo: `ROLL=off ./scripts/deploy.sh api`.

**on the thinkpad** (`cd` to the repo):

6. `git pull`.
7. `sudo ./scripts/slop-node --start`. the node follows the hub's tag. this one is still the old manager's swap, since the roll is in the new `node.py`, so each service restarts once and the hub covers.
   - undo: `sudo ./scripts/slop-node --tag <old tag> --start`.
8. `sudo ./scripts/slop-node --replicas api=3`, then `sudo ./scripts/slop-node --start`. it starts `api-eve-thinkpad-t490-2` and `-3` on 4012 and 4013 and registers 3.
   - undo: `sudo ./scripts/slop-node --replicas api=1 --start`.
9. `sudo ./scripts/slop-node --status`: three api rows, healthy.

**on the hub again:**

10. `sudo slop-fleet-hub priority eve-thinkpad-t490 ahead`. within 2s `/routes` shows the api upstreams as the thinkpad's three, and the hub only as the fallback.
    - undo: `sudo slop-fleet-hub priority eve-thinkpad-t490 backup`.
11. `curl -sI https://<site>/api/health | grep -i x-served`, a few times: `X-Served-By: eve-thinkpad-t490`, `X-Served-Instance` 1, 2 and 3.

**the real test, on the thinkpad:**

12. `sudo ./scripts/slop-node --roll api`. watch the stats page or `sudo ./scripts/slop-stats` show `api 1/3 .. 3/3`, with a chat open in a browser: no `closed`, no reload, nothing missed.
13. later, once step 10 of the build order is deployed and `roll-test.sh` has passed with chat on two instances: `FLEET_SCALE_REALTIME=1` in the hub's `.env`, `docker compose up -d fleet`, then `sudo ./scripts/slop-node --replicas api=3,chat=2,events=2 --start`.
    - undo: remove the line, `docker compose up -d fleet`.

if anything is wrong at any point: `sudo slop-fleet-hub priority eve-thinkpad-t490 backup` sends everything to the hub in 2s. that is the one command to remember.
