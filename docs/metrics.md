# metrics

cpu, memory, disk and network for every container and every box, and the latency and error count of every api route, sql statement, redis command and s3, video and voice call, in our own code, on a page at https://stats.nodentity.xyz, behind its own sign-in (`STATS_USER`, `STATS_PASSWORD`). built: the agent, the endpoint timings, the monitor's history, the page, the stats site, the deploy target. not built yet: alerts on the numbers, `/admin`'s "this box now" panel, video's per-room numbers (end of this page).

## the shape

```mermaid
flowchart LR
  subgraph box["test-machine (every box has the same left half)"]
    docker[("docker engine")]
    proc[("/proc · docker's disk")]
    agent["agent · api agent · :4300<br/>a sample every 15s · keeps the last hour"]
    caddy["frontend · caddy :443<br/>compose project stream"]
    subgraph mon["compose project monitor"]
      stats["monitor · api monitor · :3002<br/>pulls every box · keeps 7 days"]
      mcaddy["monitor-caddy :8443<br/>optional (STATS_HTTPS_PORT)"]
    end
    agent -->|"socket, read-only, GET only"| docker
    agent --> proc
    caddy -->|"/api/metrics + OPS_TOKEN"| agent
    caddy -->|"stats.nodentity.xyz<br/>network stream_stats, alias stats"| stats
    mcaddy --> stats
    stats -->|"https://frontend/api/health · /api/errors · /api/metrics"| caddy
  end
  vm2["another box<br/>same stack, its own agent"]
  stats -->|"https://&lt;its ip&gt;/api/metrics + its OPS_TOKEN"| vm2
  you["you"] -->|"cloudflare → https://stats.nodentity.xyz"| caddy
  you -.->|"with an origin rule to :8443"| mcaddy
```

three pieces, all the api binary, all the api image, nothing new to build or pull:

- **`agent`** (`api agent`, `api/src/agent.rs`) on every box, in the main `docker-compose.yml`, no profile. reads its own box and nothing else.
- **`monitor`** (`api monitor`, `api/src/monitor.rs`) on test-machine only, in a compose project of its own, `monitor` (`monitor/docker-compose.yml`, plus `monitor/beside-app.yml` on a box that also runs the app). app deploys never touch it (below). the same compose file runs it on a box of its own.
- **the page** (`api/src/monitor.html`, built into the binary): plain html and js, canvas for the lines, no library, no build step.

## the agent

every 15 s (`SAMPLE_EVERY_SECS`) one sample, two samples make the rates, the last 240 (`KEEP_SAMPLES`, an hour) stay in memory.

per box, from `/proc` (the host's, bind-mounted read-only at `/host/proc`):

| number | from |
|---|---|
| cpu %, steal %, iowait % of all cores | `/proc/stat`, the change between two samples. steal is the time an e2 shared-core vm loses to its neighbours |
| load 1/5/15, core count | `/proc/loadavg`, `/proc/stat` |
| memory used and total, swap used and total | `/proc/meminfo`: used is total minus `MemAvailable` |
| disk used, free and total | `statvfs` on docker's own filesystem (the named volume `agent-disk` mounted at `/disk`; on the gcp box that is `/`). shown as docker's root dir |
| network in and out, bits per second | `/proc/1/net/dev`, the host's namespace, on the interface of the default route (`/proc/1/net/route`), or `NET_IFACE` |
| pressure cpu / memory / io | `/proc/pressure/*`, the `some` line: % of the last 15 s something waited for that resource. the best single sign of a box that is too small |
| uptime, hostname | `/proc/uptime`, docker's `/info` |

per container, from the docker engine (`/var/run/docker.sock`, mounted read-only):

| number | from |
|---|---|
| name, compose service and project, image, state, health | `GET /containers/json?all=1` |
| restarts, up since | `GET /containers/<id>/json`: `RestartCount`, `State.StartedAt` |
| cpu % of one core, memory in use (minus page cache, like `docker stats`) and the limit if any, network in/out, disk read/write, pids | `GET /containers/<id>/stats?stream=false&one-shot=true`, running containers only |

the agent's docker client is a few lines of http over the unix socket that can only send `GET` (`docker_get` in `agent.rs` writes the method as a constant): there is no code path that creates, starts, stops or execs anything.

`GET /api/metrics` (caddy routes it on the main site to `agent:4300`), with `Authorization: Bearer <OPS_TOKEN>`:

- no `OPS_TOKEN` on the box (16 characters at least): 404, the route is off. a wrong token: 401. both `Cache-Control: private, no-store`.
- `?since=2026-11-24T08:00:00Z`: every sample after that. without it: the newest one.

```json
{ "agent": { "build": "a0f1c24", "up_secs": 113, "every_secs": 15, "keep": 240 },
  "samples": [ {
    "at": "2026-11-24T08:18:37Z",
    "host": { "hostname": "test-machine", "cpus": 2, "up_secs": 1476, "cpu_pct": 14.2, "steal_pct": 0.8, "iowait_pct": 0.1,
              "load1": 1.25, "load5": 1.16, "load15": 0.72, "mem_used": 3371506483, "mem_total": 4100000000,
              "swap_used": 0, "swap_total": 2147479552,
              "disk": [{ "mount": "/var/lib/docker", "used": 14403047424, "total": 21966183424, "avail": 7546358784 }],
              "net": { "iface": "ens4", "rx_bps": 5344, "tx_bps": 2600000 },
              "pressure": { "cpu": 0.09, "memory": 0.0, "io": 0.0 } },
    "containers": [ { "name": "video", "service": "video", "project": "stream", "image": "ghcr.io/you/stream-video:834450b",
                      "state": "running", "health": "healthy", "up_since": "…", "restarts": 0,
                      "cpu_pct": 22.5, "mem_bytes": 61000000, "mem_limit": null, "rx_bps": 310000, "tx_bps": 2500000,
                      "read_bps": 0, "write_bps": 40000, "pids": 19,
                      "networks": ["stream_default"], "ports": [{ "port": 7880, "proto": "tcp", "published": 7880, "loopback": false }],
                      "depends_on": ["api"],
                      "check": { "failing_streak": 0, "interval_secs": 15.0,
                                 "runs": [{ "at": "…", "ms": 4, "exit": 0, "output": "" }] },
                      "api": { "from": "agent", "path": "/health", "every_secs": 15,
                               "runs": [{ "at": "…", "ok": true, "status": 200, "ms": 2 }] } } ],
    "site": { "browsers": 42, "named": 17, "live": 3, "viewers": 118, "calls": 2, "voice": 7 },
    "problems": [] } ] }
```

`networks`, `ports` and `depends_on` come from the same `GET /containers/json` the agent already sends, no new request: the names of the docker networks the container is on (never its addresses), each exposed port with the host port it is published on and whether only on loopback (never the host ip), and the services in compose's `com.docker.compose.depends_on` label. a stopped container also carries `exit_code`, from the inspect it already does. each is left out when empty.

two health signals per container, kept apart:

- `check`, docker's own healthcheck, from the `State.Health` of the inspect the agent already does (read-only, no new request): `failing_streak`, `interval_secs` (its `Config.Healthcheck.Interval`, docker's 30 s when unset) and `runs`, docker's last five results newest first, each its end time, how long it took, its exit code and its output. the output has control characters made spaces, emails, ips, token-like words and url queries masked (the same scrub as the error history), and is cut to 160 characters. no `check`: the container has no healthcheck (its `health` is null too).
- `api`, an http health endpoint answering: `from` who asks, `path` (never the host), `every_secs`, and `runs`, the last ten newest first, each its time, `ok` (a 2xx), `status`, `ms` and a short `error`. the agent asks every name in `HEALTH_FROM` each sample, `name=url` comma separated; compose sets `chat=http://chat:4100/health,events=http://events:4100/health,home=http://home:4100/health,video=http://video:7880/health,voice=http://voice:7881/health,relay=http://relay:9300/health`, and a box's `.env` can set its own `HEALTH_FROM` (empty values fall back to that). a name is a container name, or its compose service. a name whose container is not running is not asked, and its runs go. a timeout is 3 s. the api's `/api/health` is not in the list: that one is the monitor's own poll (below), which goes through the box's caddy like a browser does.

`site`, how the site is used right now, numbers only (never a name, a nick or an address). the agent asks every name in `COUNTS_FROM` each sample, the same `name=url` list, with the same 3 s timeout and only for a running container; compose sets `events=http://events:4100/online,chat=http://chat:4100/online,video=http://video:7880/health,voice=http://voice:7881/health` (a fleet node `events` and `chat`, and `replicas.py` adds `events-N` and `chat-N`), and a box's `.env` can set its own `COUNTS_FROM`. each name says how to read its answer, from what the services already keep:

- `events` and `chat` (each one's `GET /online`, the names with a presence socket on it and how many each: `/events` on the events gateway, `/rt` on chat, which the page uses by default, so `/events` is mostly closed): the answers of every events and chat instance on the box are added up by name, then `named` is how many names, accounts and guest nicks, and `browsers` the presence sockets open now, `/events` and `/rt` together, from those processes' session timings (their `open`, above), so a logged-out visitor counts too. one socket per browser, its tabs share it. never less than the named sockets. chat's room sockets (`/chat/...`) are not presence and not counted.
- `video` (its `GET /health`): `live`, the streams being published, and `viewers`, the players connected to them, added up.
- `voice` (its `GET /health`): `calls`, the rooms with someone seated (an empty room goes), and `voice`, the people seated.

a count whose source did not answer is left out; no `site` when none answered. the sample is the cache: counted once every 15 s, whoever looks.

`problems` names what could not be read in that sample (no socket, no pressure files on an old kernel) instead of failing the whole sample.

the container: `user: "0:0"` (the socket and `/proc` are root's), `read_only`, every capability dropped, `no-new-privileges`, 64 pids, no port published. `GET /health` on `:4300` is for its healthcheck. `/proc` is bind-mounted instead of `pid: host`, so the agent sees the host's numbers but cannot signal a host process.

## the monitor's history

the monitor pulls `/api/metrics` from every box in its `TARGETS` every 15 s (`METRICS_EVERY_SECS`) with that box's token, the same token it already uses for `/api/errors`, and folds each sample into three rings per box:

| range | one point per | points |
|---|---|---|
| 1h | 15 s | 240 |
| 24h | 2 min | 720 |
| 7d | 15 min | 672 |

12 host numbers and 7 per container, averaged into each point. that is a few hundred kilobytes a box, kept in `/data/metrics.json` beside `monitor.json`, written every 5 minutes and when the monitor stops. after a restart it asks each agent for everything since its last point, so the last hour comes back whole even after a crash; the 24h and 7d rings lose at most the 5 minutes since the last write.

a box with a token whose agent misses `DOWN_AFTER` pulls in a row (3, 45 s) gets an `agent-down` event, `<name> agent DOWN: <why>`, and an `agent-up` when it answers again; both go to `STATS_ALERT_WEBHOOK` too. only while the box itself is up: a box that is down or has not answered yet has its own `DOWN`, and an agent event beside it would say the same thing twice.

- `GET /api/monitor` (what the page polls) carries each box's newest sample as `metrics` (its `site` counts too), or `metrics.status` saying why there is none: `no OPS_TOKEN for this box`, `401: ...` (the token is wrong), `404: that box has no OPS_TOKEN for its agent, or its Caddyfile predates /api/metrics`, `no answer in 5s`.
- `GET /api/monitor/metrics?target=<name>&range=1h|24h|7d`: one range of one box as columns, `{ "t": [...], "host": { "cpu_pct": [...], ... }, "containers": { "api": { "cpu_pct": [...], ... } }, "latest": {...} }`.
- `GET /api/monitor/machines`: every watched machine for the containers tab's machines view: `name`, `role` (`hub` for the first box in `STATS_TARGETS`, `node` for a fleet machine, `box` for any other), `ip` (the hub's from `STATS_HUB_WG_IP` or the host of `STATS_TARGETS_URL`; a node's from fleet), `priority` and `trusted` (100 and yes for the hub, from fleet for a node, unknown from an older fleet), `fleet_state`, the monitor's `status`, `since`, `last_ok` and `reason`, `seen` (its newest sample), `agent_build`, and its newest sample's containers (name, service, project, image tag only, state, health and its check, up since, restarts, cpu, memory, exit code). no url, token or registry path.
- `GET /api/monitor/architecture`: every watched box's containers in one graph (below), with `machines`, one per box, the hub first: `name`, `role` (`hub`, `node`, `box`, as for `/machines`), `status` (the monitor's `status`, `reason`, `last_ok`, and the metrics status), `at` (its newest sample), `host: { cpus, mem_total }` and how many `containers`. a box down or with no sample yet is still in `machines`, with its last sample's containers or none. and `fleet`: `controller`, the id of the container running the `fleet` service (by container or compose service name, hub first; null when none runs), `machine` the box it runs on, `managed` the boxes fleet has (the hub and every fleet node, from `STATS_TARGETS` and fleet's list) and `watched` the other boxes in `STATS_TARGETS`, which the monitor watches but fleet does not place. a new fleet node shows up there, and in the tree, with no change to the page.
- `GET /api/monitor/architecture?target=<name>`: one box's containers as a graph, from its newest sample (below), with the box's `host: { cpus, mem_total }` for the page's percentages.
- the monitor's own check of each box (`GET <url>/api/health` every `CHECK_EVERY_SECS`, the one behind up and down; `GET <url>/health` for a box that runs only an agent, below) keeps its last ten results, and both answers above put them on that box's `api` container as its `api`, `from: "monitor"`, `path: "/api/health"`. so the api's http health is what the monitor sees from outside, and each other service's is what its own box's agent sees inside: one box or many, each box's endpoints are its own `HEALTH_FROM`, and its api is the monitor's `STATS_TARGETS` entry.

## the architecture

`api/src/architecture.rs` turns one box's newest sample into `{ nodes, edges, networks }`; the page draws it. no new request to docker and nothing kept: it is worked out on each call.

- a node per container, with its project, service, image, state, health, `check` and `api` (above), exit code, networks, ports, cpu, memory and network now, and `description`, what the service does, from the map. two outside nodes, `(internet)` and `(docker)` (the engine's socket).
- the edges, three kinds (`via`):
  - `map`: the connections the code makes, which docker cannot see, from `api/src/architecture.json`: `from`, `to`, `port`, `proto` when not tcp, what it is for and `dir` (`frontend` to `api:4000`, `api` to `database:5432`, the agent to every process's `:9300`, video and voice out to their viewers over udp). a name there is a container name, or a service name when no container has that name. an edge to a container the box does not run is left out. `services` there gives each name its `tier`, the column it stands in (0 internet, 1 the edge, 2 the processes, 3 media, 4 storage; 2 when unnamed), and its `description`, a sentence or two the page shows in the node's panel. edit them there; a test checks every edge names a service and every service has a description.
  - `depends_on`: compose's start order inside one project, when the map has no edge between the two.
  - `published`: a port published on the host, not on loopback only, from `(internet)`.
- `dir` on every edge: `in` carries what browsers send toward the backend (caddy to the processes, the published ports, the fake streamers), `out` what the backend sends to browsers (video and voice copying packets out to every viewer), `inter` one service to another. compose's start order is `inter`.
- `shared` on an edge between two containers says whether they share a docker network (`over` names them). `false` is drawn red: that connection cannot work. with an agent from before this change there are no networks, `shared` is left out and the page says so.
- `networks`: each docker network and the containers on it.

- a probe (`STATS_PROBES`, below) named like a node on the box, by container or service name, adds its `probe` to that node: one node. a probe with no such node is a `remote` node of its own beside the api, in the lane `box <name>` when a box in `STATS_TARGETS` has its name (with that box's `box` status) or `another box, <host>` when not, with its tier and description from the map, an edge `api` to it (`via: "probe"`) and its map edges to the outside (`relay` to `(internet)`). `state` is `running` while the probe answers and its box, if any, is not down, `down` otherwise; the page draws a down one red and dashed with "seen <how long ago>".

every box in one graph (no `target`): each box's graph as above, merged.

- a container's `id` is `<box>/<name>`, with `machine` its box and `at` its sample's time; `name` stays the container's. one `(internet)` for all of them; each box keeps its own `(docker)`. networks are merged by name, their members the prefixed ids.
- `tag` on every node, its service type, from the first of its role, service, name and image (the part after the last `/`) whose words (split on anything not a letter or digit) name one, in the order of the table `TAGS` in `api/src/architecture.rs`: `edge` caddy, frontend, certs; `data` database, postgres, redis, s3, seaweedfs, minio; `app` api, chat, events, home, pages; `media` video, voice, relay, dummy, mediamtx; `ops` monitor, agent, fleet, ctl, docker; `other` when nothing does. so `database-replica` is data, `monitor-caddy` edge, `agent-docker` and `node-ctl` ops, an `s3` named `blob` on the `seaweedfs` image data. a remote probe node is tagged from its name; the docker socket is ops.
- `revision`, `release` and `image_id` on a container that has them: the first 12 hex of its image's `org.opencontainers.image.revision` label (the commit the images workflow built), its `org.opencontainers.image.version` label when it is `vN`, and the first 12 hex of its image id; all read from the container list the agent already asks docker for.
- `role` and `instance` on a container that has them, from its `slop.role` and `slop.instance` labels (`replicas.py` stamps every instance of api, chat, events and home): `api-eve-thinkpad-t490-2` is `role: api, instance: 2`. null on everything else.
- edges across boxes (`cross: true`, `via: "map"`): a box that runs the `from` of a map edge and not its `to` reaches the hub's `to`, when the box is not the hub and the hub runs it. that is how a fleet node with no postgres, redis or s3 draws its api, chat, events and home to the hub's. the hub reaches no one: a box that runs its own copy keeps its edges to itself. with no hub, the first other box that runs it. every edge inside a box has `cross: false`; no edge is listed twice.
- probes attach as above: by name to the first box's node that has it, the hub's first, or a remote node beside the hub's api.

the edges in the map are the ones the code makes today. a new service, or one that starts talking to another, wants a line there; a container nothing names still shows, in column 2, with its compose edges.

## the page

one screen high on every tab: the page itself never scrolls, only a long table or list scrolls in its own pane, with its header row stuck on top. checked at 1280x800, 1440x900 and 1512x982.

- the icon: the site's face on the site's red (`rgb(248 81 73)`, `--decrease`) instead of its teal, the purple and the blue between them kept (the blue as the halfway of red and purple). the monitor serves it itself, so the tab has it without the main site: `api/src/stats-icon-32.png` at `/favicon.ico` and `/icon-32.png` (the tab), `api/src/stats-icon-180.png` at `/icon.png` (the apple touch icon and the header's left end, before "stats"). both are made from `frontend/public/icon-512.png` by swapping the three colours and scaling down; a new site icon wants them made again.
- one slim bar on top: the tabs **Host**, **Containers**, **Endpoints**, **Calls**, **Deploys** on the left (arrow keys move between them), and on the right the site now, the box, the range (1h, 24h, 7d; not on the architecture, which is live), the search and a status dot.
  - the site now: `● 42 online · 3 live · 118 watching · 7 voice` in one rounded pill, 11 px, a 1 px stroke on a background a step lighter than the bar, as high as the range buttons beside it. the shown box's `site` counts (above), added up over the boxes on "all". online is `browsers`, voice the people seated (the calls in its hover). hover each for what it counts and where from. the round dot: green the counts are fresh (a sample under 3 intervals plus 15 s old); orange on "all" when some box sends none, its hover names which; grey "no counts" when the box's agent sends none (one from before this, `./scripts/deploy.sh stats` there) or has sent nothing lately; red the box is down. a count nothing answered is left out.
  - the box, only when the monitor watches more than one: small grey text after the counts, a dropdown drawn by the page (not the browser's), each box with its up/down dot in the list. "all machines" first where adding up makes sense: endpoints and calls. not on the host tab, where the row of machines picks, and not on the containers tab, whose machines, table and architecture views always show every machine. with one box there is nothing to pick and nothing shows; the counts' hover still says which box they are from.
  - the search: on the container table, every word must match. endpoints and calls have theirs in the bar under the cards instead. `/` focuses whichever the tab shows, escape clears it.
  - the dot: green while every refresh works, its tooltip the monitor's build, uptime, check interval and webhook. red when a refresh or a part of the page fails, its tooltip says what.
- **Host**: the host graphs (cpu with steal and iowait, load, memory, swap, disk, network in and out, pressure) as tiles twice as wide as tall, three to a row (cpu, load, memory / swap, disk, network / pressure), one to a row when the graphs get less than 700 px; under a 720 px window the status goes under the graphs. a header whose value does not fit beside its label puts the value on a second line rather than cutting it (hover the value for all of it). the grid scrolls on its own when they do not all fit, so the page never does, and a tile that changes size redraws at once at the screen's pixels, hover for the value at a time, and beside them the status the monitor always had (up/down, the 24-hour bar, the health grid, events, error reports). the status sidebar is 360 px wide; drag the line between it and the graphs (or focus it and press the arrow keys) for 180 to 600 px, double-click it for 360 again. the width is kept in the browser (`localStorage` `stats.sideWidth`) for every box, and the graphs redraw as it moves. under 720 px, where the status goes under the graphs, there is nothing to drag.
- **the machine row**: on the host tab, under the bar and above the graphs, a row of small cards, one per box, even with one: its name, up, down or off, and cpu, memory (used of total) and load (per cpu) as bars from its last sample (down: why and when last seen; hover a card for how long up, the 24-hour uptime and the memory in bytes). the picked box has a blue edge, and the graphs and the sidebar under the row are its. a click picks another (`#box=<name>`, so a link or a reload keeps it, and the browser's back and forward step between the boxes picked). no `#box=`, or a name the monitor does not watch: the first box. the row scrolls sideways when the cards do not fit. probes no box shares a name with get their card in the sidebar.
- health, the same on every container view: two signals, docker's healthcheck and the http one (above), each green, orange, red or grey.
  - docker: green healthy with its last check under twice its interval old (against the sample's time); orange starting, healthy with a failing streak over 0, or no check in over twice its interval; red unhealthy; grey no healthcheck.
  - http: green the last answer a 2xx, not slow, none of the last ten failed and not stale; orange slow (over 500 ms from the agent, 1.5 s from the monitor, which goes over the network), one of the last ten failed, or the last over twice its interval old plus 5 s; red the last one failed (its status, or "down" with no answer); grey nothing asks it.
  - a container that is not running has both dim grey.
  - in the table, the state column has two small dots, docker then http, a hover on each says which it is and why, then docker's word (healthy, unhealthy, starting, no check) in its colour, or the state for one not running. the state sort puts the worse of the two after the better. the side panel, over its graphs, has a row each: the coloured status, what makes it that colour, the last check's age, the interval, docker's failing streak and exit code, who asks what path, and the recent results as small squares (hover for each), with the newest failure's time, exit code or error and output under them.
  - the architecture panel has the same two rows under "health", and a box's border is its docker health's colour (or the state's for one not running: grey dashed exit 0, orange restarting, red otherwise).
- **Containers**: "machines" first and by default: a card per machine (the hub and each fleet node), with its wireguard ip, role, priority, up or down (and fleet's state for a node), when its newest sample is from and its agent's build, then its containers: health dot (docker's, the same grading as the table, so an unhealthy one is red), state, image tag, uptime, restarts when any, cpu and memory. a machine that is down says so with when it was last seen, and its last known containers are dimmed. a row opens the table on that box, searched for that container. every machine, whatever box the host tab has picked. then "table and graphs", the containers (state and restarts, up since, cpu and memory each with a sparkline, network, pids; an exit 0 is grey, not red). network is one line: the total in plus out, right-aligned in a fixed width so the column lines up, and to its right a bar filling the rest of the cell, split by share, in green (↓) then out red (↑), with both values on it and beside it the graphs of the one picked (the busiest at first; a click picks another). a header click sorts the table by that column, again the other way, with ▲ or ▼ on it, like the endpoints tables: by name at first; up by seconds, cpu by its %, memory by bytes, network by in plus out bit/s, pids by count, state running first. a number column starts with the biggest, and a container that is not running (exited, restarting) stays at the bottom either way. the choice is kept in the browser (`localStorage`, `stats.sort.containers`, `{ col, dir }`), so it holds through the refreshes and a reload. the page's other lists (events, error reports) are newest first and have no columns to sort. or "architecture": the graph fills the space left of the side panel: one scale for boxes, text and lines, as big as fits (a `ResizeObserver` on its pane redoes it when the window or the panel changes size), centred, no bigger than 1.8× and no smaller than 0.75× so the text stays readable; under that the graph scrolls in its own pane, never the page. every machine in one tree, top down (`/api/monitor/architecture` with no target): fleet at the root, "controller on <box>" and how many machines are in fleet and how many only watched (a click opens the controller's container in the panel); under it a group per machine, hub first, its name, role, up or down and how many containers, each joined to fleet by a control line (solid for a box fleet has, dotted for one the monitor only watches); under each group its containers, each on a line off the group's spine. a machine with no containers (down, or no sample yet) still has its group, red and dashed when down, with why. `outside the fleet` (the internet, a remote probe) is a group of its own on the left, joined to nothing; each box's docker socket sits under that box. "group by" at the top right, beside the filter: **machine** (the default, as above) or **feature**: fleet, then a group per service type, edge, app, storage (`data`), streaming (`media`), ops, other, each with how many containers on how many machines, then its containers from every machine, each with its machine written under its name. the groups go left to right and wrap into bands when that fits the pane better (a trunk down the left joins fleet to the lower bands), and each group's containers stand in as many columns as make the whole tree biggest on screen; when even the best is under 0.75×, the one that fits the pane's width is used and the tree scrolls down. a click on a group folds it to its header (▸, `folded`), and the connections of its containers end on the header; a click unfolds it. instances of one service on one machine (the same `role`, or the same compose service once a `-2`..`-8` is taken off, in the same project) are one card, `api-eve-thinkpad-t490 ×3`, its border the worst of them, under the name how many are healthy (`2/3 healthy`), then a row per instance, `#1` `#2` `#3`, each with cpu, memory, network, docker health (a dot, how long ago it was checked in its tip) and the http check; a connection to or from any instance is drawn to the card, and the same connection from several instances is one line. a hover on a row tips that instance and a click opens it in the panel; a click anywhere else on the card opens the first instance (or closes the panel when one of its instances is open). the panel of an instance has a switcher, `‹ #2 of 3 ›` and a chip per instance, and ← and → step through them; the open instance's row is marked on the card. a filter that picks some instances of a card and not the others marks their rows. the open container, one on its own or an instance, is kept in the url as `node=<machine>/<name>`, so a reload or a shared link opens the same panel. every container shows the commit it runs as 7 hex digits (`d9f3698`), from its image's `org.opencontainers.image.revision` label, else a hex image tag, else, dim, its image id (a third-party image with no commit on it; never red): on a card's api line or under its name, and on each instance's row, before the http check. the sha is red when it is outdated: for each service (its `role`, or the compose service with `-N` taken off), across every machine, of the running containers with a commit, the one with the highest `vN` release label sets the current commit, or with no release labels the commit most of them run (a tie to the newest started); any other commit is red. a rollback image (`rollback-…` tag) keeps the labels of the release it was, so it reads as that older commit. the site's own release (`/api/health`) is not used, since a partial deploy (only pages, only the stats) is normal. a card whose instances run more than one commit says `mixed versions` in red under its name, its tip listing each instance's commit and release. a service with one instance is a card of its own as before. a container's border is its health (above), a stripe down its left edge and a chip in its corner its service type's colour (`tag`: edge cyan, app blue, data yellow, media pink, ops orange, other grey; no chip when grouped by feature, where the group says it). the connections between containers are drawn over the tree at half strength, an edge from one machine to another (`cross`) dashed. a container's panel says which machine it is on, its cpu share is of that machine's cores, its sparklines from that machine's history, and a name more than one machine runs is written `api (eve-thinkpad-t490)` in the connection lists.
  - over the graph, on the left, the service types with their counts, the legend: a click filters by that type. on the right, the filter: chips for what is chosen (a click on one drops it), `clear`, and a `filter` button with the count, a menu of three lists: machines (role, up or down, containers), service types, and containers, with a search over name, machine and type. nothing chosen by default. machines and types narrow each other (a data container on eve-thinkpad-t490), a chosen container is added on top. nothing is taken out: what matches has a blue frame and full colour, its edges stay lit, what they reach is half dimmed, the rest faint. the side panel lists only the chosen ones' connections and the caption counts them. the same in either grouping: a group with a match, and fleet, keep their colour, the control lines down to the matches are lit, and a folded group with a match is framed. the choice is in the url, `#tab=containers&view=arch&group=feature&am=<machines>&at=<types>&ac=<box/container ids>&fold=<groups>`, each comma-separated (`group` left out for machine, `fold` as `m:<box>`, `f:<type>` or `o:`), so a link or a reload keeps it; it stays while you look at the other containers views. under 720 px the graph is 66% of the screen high, and the filters, the graph and the panel scroll as one column. the boxes come in two sizes, picked again on every resize. compact, as before: two health squares (docker, http), the name, cpu and memory in a line. wide, when the pane is 1000 px or wider and the wide graph fits at 95% or more (from an 1860 px wide window with five tiers; a short window keeps compact): the name on the left (over two lines when long, cut at a dash), and on the right a stack of five rows: CPU, MEM, NET, each a meter of 10 small segments lit for its share (cpu of all the box's cores, memory of its limit or the box's memory, network in plus out against the busiest container on the box, 1 Mbit/s at least), green then yellow then red along the meter for cpu and memory and green in then red out for network, with the value to its right (`6.6%`, `24 MiB 0.6%`, `60.6k/606k`, in and out bit/s); then DOCK and API, the health's coloured square, its word and the last check's age (`healthy 15s`). hover a row for its full value. both sizes scale like the rest; the edges coloured by direction (blue client → backend, violet backend → client, grey between services, red dashed with no shared network, long dashes across machines). hover a container for a one-line preview and to light its connections; a click pins it in the side panel: its health and uptime, what it does (`description`), cpu as a share of a core and of the box's cores and memory against its limit or the box's memory as bars (green under 60%, yellow to 85%, red past), the last hour of cpu, memory and network in and out as sparklines (from the monitor's history, `range=1h`, every minute), its project, service, image, networks and ports, and its connections out and in, each a button: hover lights that edge, a click keeps it lit. with nothing pinned the panel lists every connection by direction. hover a network to light its members. a connection's port shows while it is lit (hovered, pinned, or its container's); there is no mode that shows every label.
- **Endpoints** and **Calls**: below.
- **Deploys**: the deploy log, the frontend builds still on each machine's disk, and the stale-chunk reloads per hour. see "the deploy log" below.
- the box, the tab, the range, the containers view, the search, the picked cards, the sort and the open row are in the url (`#box=test-machine&tab=calls&pick=inter%7Cdb&sort=-p99&range=24h`), so a link opens the same view. an old `#q=` or `#kind=` link opens endpoints or calls.
- the status polls every 5 s, the graphs and the tables every 15 s, 60 s and 5 min. a tab only fetches what it shows.
- every string through `textContent`: container names, images and error reports are not trusted.
- scrollbars: 6 px, no arrows, a clear track and a faint thumb that brightens while the pointer is over its pane and more while it scrolls (a `scrolling` class for 0.7 s after a scroll). `::-webkit-scrollbar` in Safari and Chrome, `scrollbar-width: thin` and `scrollbar-color` in Firefox (only where `::-webkit-scrollbar` is unknown, since a Chrome that sees the standard pair ignores the webkit rules).
- a tab left open across a deploy reloads itself when the monitor's build changes, so an old page never reads a new answer. every answer is checked as it comes in (a missing list is empty, a missing number is `—`), and a part of the page that still cannot draw says so in its own box while the rest keeps refreshing (`test/monitor-page.js`).

## endpoint and call timings

every api process (`api`, `chat`, `events`, `home`) times what it does and keeps a histogram per line, `api/src/timings.rs`, and so do `video` and `voice` (`video/src/timings.rs`, the same buckets and answer; a test in each crate pins the bucket of the same values) and the restream `relay` (`relay/src/timings.rs`, the same again, for its rtmp pushes and its calls to the api):

| kind | one line per | timed |
|---|---|---|
| `http` | method and the matched route template, `GET /api/streamers/{name}`, never the raw path. no match: `(no route)`. a method outside the usual seven: `OTHER` | to the response headers, through every layer of that router. 4xx and 5xx counted from the status |
| `ws` | the same, for an answer of 101 (`/chat/{name}`, `/chat/{server}/{channel}`, `/events`) | the upgrade, not the life of the socket |
| `db` | sql statement, values taken out: literals and numbers become `?`, `$1, $2, $3` becomes `$`, whitespace folded, cut at 200 characters | the statement, from sqlx's own statement log (`log_statements(Info)` on the main pool), which the api's logger reads and keeps out of the log. slow-statement warnings still print. a failed statement is not counted as an error: sqlx logs no outcome |
| `redis` | command (`GET`, `ZCOUNT`, `XREAD BLOCK`), a pipeline as `PIPELINE` or `MULTI` and its first four commands | the round trip, through a wrapper round the connection manager (`timings::Redis`). an error answer counts as an error. a blocking `XREAD` is as long as it blocked |
| `s3` | method and `object`, `object range` or `bucket` | the request to seaweedfs (`s3::send_with`). 404 counts as 4xx |
| `video`, `voice` | method and path of the internal call: `/live`, `/viewers`, `/health`, `/thumb/{name}.jpg`, `/internal/voice` | the request. no answer counts as an error |
| `api` | from video and voice: the call to the api, `POST /api/streams/{name}/heartbeat`, `/attached`, `/stop`, `/viewers`, `/api/voice/redeem`, `/api/voice/beat`, `/api/voice/attached`. from the relay: `GET /internal/relay/targets`, `POST /internal/relay/status`, `POST /internal/relay/auth` | the request. no answer or a 5xx counts as an error |
| `dest` | the api's calls to the restream destinations (`api/src/destinations.rs`): the platform and the path of the url, `twitch /oauth2/token`, `twitch /helix/streams/key`, `kick /oauth/revoke`, `youtube /youtube/v3/liveBroadcasts/transition`. never the host, the query, a token or a key | the request: the token exchanges and refreshes, the account, key and category reads, the title and category changes, the youtube broadcasts, the revokes. no answer or a 5xx counts as an error, a 4xx (a refused token) as a 4xx. the calls tab, as `destinations` |
| `emote` | `upload` or `delete` and the outcome: `accepted`, a refusal's reason (`emotes::refusal`, `chat.md`'s emotes), `deleted`, `group deleted` | the upload from the request to its answer, a delete its own. a refusal counts as a 4xx, a storage failure or server error as a 5xx. the calls tab, as `emotes` |
| `session` | a live connection: `method` is `ws` or `webrtc`, `name` the route (`/chat/{name}`, `/chat/{server}/{channel}`, `/rt`, `/events`) or the role (`publish`, `watch`, `preview`, `call`, `screen`). two lines, one each way (below) | how long it stayed open, from the upgrade or the first offer to the close. `n` is sessions ended, `err` the ones that ended badly: a socket error, a peer that failed or vanished |
| `setup` | a webrtc connection being set up, by role | from the offer to connected. `err` is one that never connected |
| `session`, `rtmp` | the relay's push to one destination, one ffmpeg: `name` is the platform (`twitch`, `kick`, `youtube`; anything else `other`). two lines: `inter` (between services) for the push itself, with `open`, and `out` for the bytes ffmpeg says it sent | from ffmpeg's start to its end. `err` is a push that ended by itself (ffmpeg stopped, the destination refused or hung up), its note ffmpeg's last line with the key, the destination's url and any ip taken out; a push the relay stopped (the streamer left, the destination was turned off) is a clean end. the endpoints tab, as `rtmp push` |

every line also carries:

- **`dir`**, its direction, one of three: `in`, client → backend (what browsers send: requests, websocket messages in, a streamer's packets, a voice mic); `out`, backend → client (websocket pushes, the packets video and voice copy out to every viewer); `inter`, one service to another (the db, redis, s3, video and voice calls, video and voice to the api, the agent's reads). an `http` line is `in` when caddy forwarded it (it has `X-Forwarded-For`) and `inter` when another container called the process straight (the agent, `home` to video's `/live`, video to the api). `http`, `ws`, `session` and `setup` are `in` unless set; everything else `inter`. a line's key only gains `|<dir>` when it is not its kind's own, so the keys from before stay the same lines.
- **`msgs`** and **`bytes`**, counts since the process started, for sessions: the `in` line counts what came in, the `out` line what went out. a websocket counts its frames and their bytes; video and voice count rtp packets and their bytes (payload plus the 12-byte header), out once per viewer, from what webrtc-rs says it wrote to every viewer of a track.
- **`open`**, sessions open now, on the `in` line, a gauge rather than a count.

all of it is a few atomics per line and a fixed set of names, so a busy box cannot make more lines: the names are route templates and roles, never a stream, a user or an address.

the histogram: 240 counters per line, 8 per doubling, so a percentile is within about 6% of the real one, from 1 µs to 71 minutes. recording is a read lock on the map, then atomic adds; the write lock only for a line's first call. 500 lines per process at most, more go to one `(other)` line per kind. about 2 KB a line.

each process serves its lines on `:9300` (`TIMINGS_PORT`), `GET /timings`, inside docker only: no port published, not in the Caddyfile. counts since the process started, plus the slowest call since the last read.

the agent asks each of `TIMINGS_FROM` (set in compose: `api=http://api:9300,chat=http://chat:9300,events=http://events:9300,home=http://home:9300,video=http://video:9300,voice=http://voice:9300,relay=http://relay:9300`) every sample, keeps the last answer, and puts the difference in the sample as `timings`: only the lines with calls, messages or open sessions since the last sample, buckets sparse, `msgs` and `bytes` as the difference, `open` as it is. a source whose container is not running (voice and relay are compose profiles) is skipped, not reported as a problem. the first answer is a baseline; a process that restarted (its start time changed) gives its whole count. one that does not answer is a `problems` line, `timings from chat: ...`. so `/api/metrics` carries the timings with the host numbers, behind the same `OPS_TOKEN`, and a box needs nothing new.

```json
"timings": [ { "kind": "http", "method": "GET", "name": "/api/streamers/{name}", "src": "api",
               "n": 12, "e4": 0, "e5": 0, "err": 0, "sum_us": 64100, "max_us": 11100, "b": [[170, 3], [171, 6], [172, 3]] },
             { "kind": "session", "method": "webrtc", "name": "watch", "src": "video", "dir": "out",
               "n": 0, "e4": 0, "e5": 0, "err": 0, "sum_us": 0, "max_us": 0, "b": [], "msgs": 138000, "bytes": 151800000 } ]
```

the monitor adds each sample's timings into three rings per line and box, coarser than the host numbers so a week of a few hundred lines stays small:

| range | one point per | points |
|---|---|---|
| 1h | 1 min | 60 |
| 24h | 15 min | 96 |
| 7d | 1 h | 168 |

400 lines a box; a new line past that is dropped and counted (the page says so). a line with no calls for a week goes. kept in `/data/metrics.json` with the rest.

- `GET /api/monitor/timings?range=1h|24h|7d[&target=<name>]`: `rows`, one per line and box over the range: `target, key, kind, dir, method, name, src, n, rate` (per second), `e4, e5, err, mean, p50, p95, p99, max, sum_ms` (ms; `sum_ms` is the time spent in that line), `msgs, bytes, msgs_rate, bytes_rate`, `open` (the newest point's, 0 once it is older than two points) and `open_peak` (the most at once over the range), and `b`, its histogram as `[ms, count]` per bucket (the bucket's middle), so the page can add up the rows a search leaves and get their p99 the way the totals do. and `totals`, one per direction, kind and box (`target` null: every box), the lines' histograms added up, so its p95 is the p95 of every call of that kind, not an average of p95s. a blocking redis read (`XREAD BLOCK`) is left out of the totals: it is as long as it waited, and would be most of redis's time.
- `GET /api/monitor/timings/series?target=<name>&key=<key>&range=...`: one line's points, `t, n, e4, e5, err, sum, p50, p95, p99, max, msgs, bytes, open`, and `hist`, the range's calls as `[from_ms, to_ms, count]` per bucket.

the tabs: **Endpoints** has what the processes serve, `http`, `ws` (the upgrade), `session` (the live connections, websocket and webrtc) and `setup`; **Calls** has what they ask of others, `db`, `redis`, `s3`, `video`, `voice`, `api` and `dest` (destinations).

- the cards on top are the filter. one per direction and kind, under its direction (client → backend, backend → client, between services); websocket and webrtc sessions are a card each way. a click shows only that card's rows, a click again or "all" shows every row; shift, cmd or ctrl adds and removes cards; a direction's heading picks all its cards. every card is the same size and the same four lines, so the strip lines up across the groups: the kind and a count, a big number, then two small lines (a line with nothing to say stays blank). a request card: how many; time spent; p99 and max; a second and 4xx and 5xx (http) or errors. the 4xx and 5xx are buttons too, they keep only the rows with that kind of answer. a client → backend session card: sessions ended; open now; messages and bytes a second in; dropped and the longest. a backend → client session card: messages sent; messages a second; bytes a second out; bytes sent. the numbers on a card are rounded to fit (8.7 ms, 54 min); the table and the panel have them in full.
- under "all", a small ▴ folds the cards away (▾ brings them back). folded, the strip is one short line: "all" and the fold button, then what the table is showing, `showing all 9 kinds`, or the picked cards by kind and direction (`showing http client → backend · only 4xx`). "all" still clears the pick. the "all" button is 20 px shorter so it and the fold button stand as high as a card, and the open strip is no taller than before. kept in the browser (`localStorage`, `stats.kinds.collapsed`, `1` while folded), one setting for both tabs.
- under the cards, one bar. on the left a search box (its placeholder says how many lines over the range): every word must match the route or name, the service, the kind or the direction, any case, live as you type, kept in the url (`q=`). beside it, small, how many of how many lines are left, when that is not all, and the notes (only 4xx or 5xx, the first 250 shown, lines a box dropped, a failed refresh). on the far right a funnel button opens a small menu (drawn by the page) with one toggle, **Hide health checks**: it drops every line whose last path part is `health`, `healthz`, `healthcheck`, `livez`, `readyz`, `liveness`, `readiness` or `ping` (so `/health`, `/api/health`, `/healthz`, a call to video's `/health`, redis `PING`). the funnel turns blue while it is on. it is one setting for both tabs, kept in the browser (`localStorage`, `stats.hideHealth`). esc or a click outside closes the menu. while the search or the toggle narrows the rows, the cards and the share column are the sums of the rows left (counts, a second, time spent, errors, max, and p99 from their histograms added up), not the box's totals.
- the table: box (on "all"), method, name (with its kind and direction when more than one card shows), where, count, a second, open, msg/s and bytes/s (when sessions show), total time, share (of its kind's time), p99, max, 4xx and 5xx and errors. p99 and max are coloured against the kind's limits: http and ws 100 and 500 ms, webrtc setup 500 ms and 2 s, destinations 500 ms and 2 s, db 10 and 100 ms, redis 2 and 20 ms, s3, video, voice and api 100 ms and 1 s; green under the first, yellow to the second, red past it. a blocking read and a session have none; a session's p99 and max are how long it lasted. a header click sorts by that column, again the other way; total time first, with the sessions on top by how many are open. 250 rows at most; the search and the cards narrow it.
- a row click opens its panel, which slides in from the right over half the table; the table stays on the left with that row lit, and a click on another row moves the panel to it. the head: the name, its kind, direction, box and process, which row of how many, ↑ and ↓ (or the arrow keys, j and k) for the row above or below, ✕ (or esc) to close. under it the numbers over the range: count, a second, total time, share, avg, p50, p95, p99, max, errors (and 4xx and 5xx for http). then the graphs, each with a crosshair and a box with the time (America/Chicago) and the values on hover: avg, p50, p95, p99 and max over time, ms on a log scale, with how many calls each point holds (avg is the point's time spent over its count); requests a second; errors; time spent. for a session: open now, the most open, ended, dropped, how long they lasted, messages and bytes a second each way, and as graphs the session length, the open connections, ended and dropped, and messages and bytes a second in and out (the line the other way is fetched with it).
- every number's name in the panel's strip is the way in to what it means: a faint dotted underline and a help cursor, a little brighter on hover. hover it or focus it (tab) for what that number means in plain words, for the row's kind and the range shown (count, a second, total time and how it is timed, share, avg and the percentiles, errors, 4xx, 5xx; for a session open now, most open, ended, dropped, its length and messages and bytes each way). the box is drawn by the page, fixed to the window, so the panel cannot cut it; it flips above the name near the bottom and stays inside the window at the edges. esc hides it first, a second esc closes the panel. a refresh that redraws the panel keeps it open on the same number.
- the panel's last box is **errors**: the newest kept errors of that line (below). its head has the range's counts beside how many are kept. under it a switch drawn like the range buttons, **Grouped** (at first) and **All**, kept in the browser (`localStorage`, `stats.errors.view`, `grouped` or `all`), then a short line saying what is shown.
  - **All**: every kept error, newest first, each with its time (Chicago), its code (a status, `dropped`, `timeout`, `connect`, `failed`, a redis error code), its message and how long it took; 4xx in yellow, the rest red.
  - **Grouped**: one row per code and message, the message with its uuids, hex ids (`0x…`, or 8 or more hex digits with a letter and a digit), durations (`64 ms`, `8s`, `3 min`) and then every other number set aside (`<uuid>`, `<hex>`, `<dur>`, `#`), so `query 43 took 3003 ms` and `query 49 took 3009 ms` are one row, `query # took <dur>`. a row whose messages were all the same shows that message, else the newest one with those set aside (its hover says how many messages). each row: the message, the code, how many (`×30`, hover for what of how many), last and first seen (today's as the time alone, older with the day; hover for the full time), and the latency, the fastest to the slowest (hover for p50, min and max). by count at first; a header click sorts by that column, again the other way, kept like the other tables (`stats.sort.errors`). a click (or enter) on a row opens its occurrences under it, newest first, each its time and latency, and its own message when the group merged different ones; a click again closes it; several can be open. the line says `2 kinds · 14 errors · 2 kinds · 26 4xx`. 4xx groups go in a section of their own under the errors, `4XX · 2 KINDS · 26`, sorted the same way, the same yellow.
  - the list scrolls in its own box, the grouped table with its header stuck on top. fetched with the panel's graphs, so on open and every refresh; a refresh keeps the view, the sort, the open groups and the scroll. a process built before the history says so in the box.
- the panel's left edge is a handle: drag it (or focus it and press ← →) for a wider or narrower panel, from 360 px to 85% of the window; a double-click puts it back to half. the width is kept in the browser (`localStorage`, `stats.drawerWidth`, in px) and fitted to the window when the page loads and when the window changes size; the graphs in it redraw to the new width. the soft edge on its left is a gradient beside it, not a box shadow (the site has none).
- the open row is in the url too (`&rowbox=vm2&row=<its key>`), so a link or a reload opens the same panel.

`err` is every failure: a 5xx, an error from redis, no answer from s3, video or voice. `4xx` is apart, since a 404 on `/api/streamers/{name}` is a normal answer.

### the error history

every line in every process (`api/src/timings.rs`, `video/src/timings.rs`) keeps its last 100 errors and, apart, its last 100 4xx answers, so a flood of 404s cannot push the 5xx out. each is `at` (ms), `code`, `msg` and `ms` (how long it took). nothing happens on a success: the note is made only when the outcome is not ok, so the success path is the atomics it always was. the two rings are empty `VecDeque`s until a line's first error, so a line that never fails holds no memory for it; at most 500 lines × 200 notes × about 400 bytes.

| where | code | msg |
|---|---|---|
| http, ws | the status | the api's own error message when the handler answered with one (`ApiError`, the text the client got: `database error`, `bad name`, never the cause behind it), else the status's reason (`Not Found`) |
| s3, video, voice, api (calls) | the status, or `timeout`, `connect`, `body`, `failed` | the status's reason, or the error's causes without the url (a presigned url never shows) |
| redis | the redis error code (`WRONGTYPE`) or kind (`IoError`) | the error |
| a websocket session | `dropped` | the read error |
| a webrtc session, setup | `dropped`, `failed` | `peer gone`, the voice reason, `peer failed before it connected`, `ended before it connected` |
| db | — | none: sqlx logs no outcome, so a failed statement is not an error here |

every message is cut to 300 characters and scrubbed before it is kept: an email becomes `<email>`, an ip (with or without a port) `<ip>`, a long run of letters and digits that looks like a token `<secret>`, a url's query `?…`.

the path:

- the process: `GET :9300/timings/errors?kind=&method=&name=&dir=` (inside docker only, like `/timings`): `{ started, kept, rows }`, newest first. the two rings above, in memory, empty again after a restart.
- the agent: `GET /api/metrics?errors=<line key>` with the box's `OPS_TOKEN`. the same path caddy already sends to the agent, so no caddy change. the key's first part names the process, which must be one of `TIMINGS_FROM`; the agent asks that process and answers what it says.
- the monitor keeps them (`api/src/fault_log.rs`). after every 15 s pull, for each box, the lines whose samples since the last pull have an `err` or a `4xx` (the 24 with the most, `PULL_PER_ROUND`) are asked for their rings, all at once, and the new rows are added to that line's log: a row newer than the newest kept, or as new and not kept yet, so asking again adds nothing twice. a line keeps its newest 500 (`KEEP_PER_LINE`), a box 20,000 in all (`KEEP_PER_BOX`, the oldest of the box go first past that, about 8 MB), nothing older than 7 days (`KEEP_MS`). kept in `/data/errors.json` beside `metrics.json`, written with it every 5 minutes and when the monitor stops; a file it cannot read is moved to `errors.json.bad`, never written over. a box no longer in `TARGETS` is let go. a box's `since` is when the monitor began keeping it.
- the page: `GET /api/monitor/timings/errors?target=<box>&key=<line key>&range=1h|24h|7d` asks the box's ring once more (so the panel is current to the second), adds it to the log, and answers the log's rows inside the range: `{ rows, kept, cap, since, from, box_kept, box_cap, started, target, key, range }`, newest first. when the box does not answer, the kept rows still come, with `live_error`; a 502 with what went wrong (`that box's agent keeps no error history yet`, `api keeps no error history yet`: a build from before it) only when nothing is kept. behind the sign-in with the rest of `/api/monitor*`; the messages are still only the ones above, scrubbed.

the panel's line says how much of the range it holds: `all 849 kept` when it has every error the counts saw, `newest 500 kept, 500 a line at most` at the cap, `… kept, keeping since <time>` when the monitor began keeping after the range starts. a process restart loses nothing kept; more than 100 errors (or 4xx) on one line inside one 15 s pull are more than the process ring holds, and only its newest 100 are kept.

## the deploy log

the **Deploys** tab. three compact tables in one scrolling pane, all times in America/Chicago with a `CT` label.

- **Deploys**, newest first, the newest 100 of up to 1000 with a `show all 1000` toggle (the page keeps its choice until a reload): release (`v680`), commit (7 hex, linked to `github.com/ZeroNerodaHero/slop-stream-architecture/commit/<sha>`), pr (linked to `/pull/<n>` when the commit subject ends in `(#123)` or starts `Merge pull request #123`; no github api), when, who, the frontend build, served, then a column per machine that reports its pages, the auto-reloads and stuck chunks of that build over the last 7 days, and the subject (hidden under 900 px, with the build column).
  - served: `current` on the newest deploy. `same build` on an older deploy with the current frontend build (an api-only deploy). `served` when some machine still has that build's assets, so an open tab on it keeps working. `pruned` when the machines report their pages and none has it. `—` when the deploy has no build recorded (before this log, or an older api).
  - a machine column: `on disk · 848 KiB`, `28/30 · 900 KiB` when files of a kept build are missing (orange), `pruned`, `—` when that machine reports no pages.
- **Builds on disk · <machine>**, one table per machine (the hub first): every release `publish-pages.sh` keeps in `.releases/` (number, build, the releases deployed with it, looked up across all 1000 deploys whether shown or not, when it was published from the list file's mtime, files present / listed, size, the files it added over the releases before it, reloads, stuck, `current` or `kept`). The heading has the count, the files and bytes under `assets/`, the files no release lists (`loose`), and when the agent scanned. `0-previous` reads `before retention`. a machine that reports no pages says why: an agent older than this, or no pages volume.
- **Stale chunks per hour**: hour, build, its release, auto-reloads, stuck.

where it comes from:

- the `deploys` table (migration `0049-deploy-log`, additive). `api release <version> <commit>` also writes `subject` (`DEPLOY_SUBJECT`, one line, 200 chars), `deployed_by` (`DEPLOYED_BY`, one line, 64 chars) and `build` (`build` from `$PAGES_DIR/version.json`, default `/srv`: the pages the release went out with). `deploy.sh`'s `record_release` passes `DEPLOY_SUBJECT` from `git log -1 --format=%s` and `DEPLOYED_BY` from `SLOP_DEPLOYER`, else `git config user.name`, else `SUDO_USER`, `USER`, `id -un`. an older binary ignores both. no secrets: a name and a commit subject.
- `GET /api/deploys?limit=&after=` (default 40, at most 1000; `after` an id, only newer rows) on the site api, the same gate as `GET /api/errors` (an admin session or the ops token as a bearer, 404 with neither configured): `{deploys: [{id, release, commit, subject, pr, deployed_by, build, deployed_at}], events: [{hour, build, kind, n}], event_days}`. it drops counter rows older than 30 days as it reads. the `deploys` table itself is never trimmed.
- `POST /api/client-events`, open: `{"build": "<tag>", "kind": "chunk_reload" | "chunk_stuck"}`, 256 bytes at most (413 over), a build of `[A-Za-z0-9._-]`, 1 to 40 (400 otherwise). 20 per ip and 3000 in all per 10 minutes, past that a silent 204. one `client_build_events` row per hour, build and kind, `n` counted up. no ip, no user, no url stored. the `REPORT` rate tier, as `/api/errors`.
- the page sends it from `reloadOnChunkError` (`frontend/src/infra/chunk-reload.ts`), the one path every reload-once goes through (`vite:preloadError`, the crash page, the dock and mini-player error boundaries): `chunk_reload` when the sessionStorage guard lets it reload, `chunk_stuck` (once per page) when a chunk still fails inside the 30 s after one. `navigator.sendBeacon`, text/plain, the build is `__BUILD__`.
- the agent reads the pages volume read only: `pages-data:/pages:ro` and `PAGES_DIR=/pages` in `docker-compose.yml` (the hub's agent) and the same mount in `fleet/node.yml` (a node's agent, eve's). at most once a minute, off the request path, it walks `assets/` (4 deep, 50000 files) and every `.releases/<n>-<build>` list (200 lists, 2 MiB each, only `assets/` paths, no `..`), and adds `pages` to the `agent` object of `/api/metrics` and of a push: `{current, files, bytes, releases: [{seq, build, published_at, listed, present, bytes, new_files, new_bytes, current}], loose_files, loose_bytes, truncated, scanned_at}`. no `PAGES_DIR`, no `version.json` and no `assets/`: no `pages`.
- the monitor keeps the newest 1000 deploys in memory. on a call to `GET /api/monitor/deploys`, at most every 30 s, it asks each box with a token for `/api/deploys?limit=1000&after=<newest id it has>` (the hub first, the first 200 wins, `tried` says why each one failed) and merges the new rows in by id; every 10 minutes it pulls all 1000 again, so a row changed by hand shows up. the answer carries `version`, bumped when the list changes, and `count`; the page sends `?have=<version>` and gets `same: true` without the rows while nothing changed. every machine's `pages` comes from its newest agent answer.
- not counted: requests for old builds' hashed assets. the edge's caddy logs go to docker's stdout and the agent reads no logs, so it would need a log tap; the reload beacon covers the case that breaks a page.

## stats.nodentity.xyz

dns: a proxied cloudflare cname to `nodentity.xyz`, ssl mode full. the request reaches test-machine's caddy like every other, and caddy's `https://stats.nodentity.xyz` block (`frontend/Caddyfile`) takes it:

- **behind the monitor's own sign-in.** caddy passes everything to the monitor (`reverse_proxy stats:3002`, no `basic_auth`, so one prompt only), and the monitor decides (`api/src/monitor_gate.rs`). below.
- **`Cache-Control: private, no-store` on every answer**, the 401s and 503s included; the monitor's own header is dropped so there is one. cloudflare's cache rules respect the origin's header (`docs/cloudflare-cache-rules.md`), so nothing behind the password is kept at the edge. also `X-Robots-Tag: noindex`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`.
- **the cert** is the one every other route uses, `/certs/cert.pem` from the `certs` container: self-signed, `CN=stream <PUBLIC_IP>`. the `*.nodentity.xyz` let's encrypt cert a browser sees is cloudflare's edge cert, not the origin's; there is no acme on the box (`auto_https off`), and none is needed: "full" accepts a self-signed origin. to make it strict later, put a cloudflare origin ca cert for `nodentity.xyz, *.nodentity.xyz` in the certs volume and switch the zone to full (strict); that covers the stats host with no change here.

### who can reach what

| | how | without the password or token |
|---|---|---|
| the page and `/api/monitor*` | `https://stats.nodentity.xyz`, and `https://stats.nodentity.xyz:8443` with `STATS_HTTPS_PORT=8443`. the `monitor` container publishes `:3002` on the box's loopback only (`MONITOR_PORT`), and shares one network with the app, `stream_stats`, on which only caddy is: not the api, not the database | the sign-in form at `/`; 401 from every `/api/monitor*` data route |
| the agent's numbers | `https://<any host>/api/metrics` on the main site. the agent publishes no port | 404 with no `OPS_TOKEN` on the box, 401 with a wrong one |
| the agent and the monitor's `/health`, each api process's `:9300/timings` | inside docker only | — |

on another box the `https://stats.nodentity.xyz` block exists too but dns does not point there, and no monitor runs there to answer it (a 502).

### sign in

the monitor answers `/` with a sign-in form until the browser has a session, and with the dashboard after. the form is a page of its own (`api/src/monitor-login.html`): no dashboard script, no box names, no numbers in it, and it asks for nothing but `POST /api/monitor/login`. so no polling and no data until signed in.

- **every data route wants the session.** `GET /api/monitor`, `/api/monitor/metrics`, `/api/monitor/timings`, `/api/monitor/timings/series`, `/api/monitor/timings/errors`, `/api/monitor/architecture` and `/api/monitor/machines` answer `401 {"error":"sign in first"}` without a valid `stats_session` cookie. open without one: `/` (the form), `POST /api/monitor/login`, `POST /api/monitor/logout`, the icons, and `GET /health` (`{ ok, up_secs, targets, probes, build }`, for the healthcheck).
- **the login**: `STATS_USER` and `STATS_PASSWORD` in `.env`, handed to the monitor by `monitor/docker-compose.yml`. unset or empty, both are `test`: a demo login, which the monitor's log, `deploy.sh stats` and its summary all call out. never put the real one in the repo. a password with a `$` goes in single quotes (`STATS_PASSWORD='a$b'`), or compose reads the `$` as a variable; `deploy.sh` refuses one without.
- **the check**: `POST /api/monitor/login` with json `{ "user": "...", "password": "..." }`. the user and the password are both compared as sha-256 digests, byte for byte without stopping early, so the time taken says nothing about how close a guess was. `204` and the cookie when right, `401 {"error":"wrong user or password"}` when not, `400` for anything but that json.
- **the session**: 32 random bytes from the os, as 64 hex characters, in `stats_session=<token>; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Strict`: 7 days, out of reach of the page's script, sent only over https (and to `localhost`, which browsers treat as secure, for `ssh -L`), and never on a request from another site. the monitor keeps only the token's sha-256 and its expiry, in memory, 1000 at most (the oldest go first): a restart of the monitor signs everyone out.
- **sign out**: the button at the right of the header, `POST /api/monitor/logout`: the session is forgotten on the server and the cookie cleared.
- **an expired session**: the next poll's 401 reloads the page, which is the form again; signing in puts the browser back on the same tab, since the url's `#` part is kept.
- **wrong passwords**: 10 from one address in 10 minutes and that address gets `429` with `Retry-After` for the rest of the 10 minutes, the right password too. a right one clears its count. the address is the one caddy resolved from cloudflare's `CF-Connecting-IP`. on top, the monitor's per-ip limit (120 requests a minute) covers every route.
- **`STATS_PUBLIC` and `STATS_BASIC_AUTH_*` are gone.** an old `.env` with them still deploys: `deploy.sh stats` notes the lines are not read any more, and the monitor logs that `PUBLIC=true` is ignored. error reports now always show on the page, since nobody sees it signed out.

### set the login

in `.env` on test-machine (or `monitor/.env` on a monitor box of its own):

```
STATS_USER=billy
STATS_PASSWORD='<a long random one, openssl rand -base64 24>'
```

then `./scripts/deploy.sh --pull stats` (or `./scripts/deploy.sh stats` with the code already there). the monitor is recreated with the new login, which signs everyone out, then caddy and the agent are brought up to date. the page answers again within a few seconds.

### add a vm

a config change on two boxes, no code:

1. on the new box: the stack as usual (`git clone`, `./scripts/deploy.sh`), with an `OPS_TOKEN` in its `.env` (`openssl rand -hex 32`, 16 characters at least). its `agent` comes up with everything else and answers at `https://<its ip>/api/metrics` with that token. it needs no `STATS_USER` or `STATS_PASSWORD`: only the box that runs the monitor reads them.
2. on test-machine, in `.env`, list every box, this one included, and the new box's token:

   ```
   STATS_TARGETS=test-machine=https://frontend,vm2=https://10.128.0.7
   STATS_TOKENS=vm2=<vm2's OPS_TOKEN>
   ```

   `https://frontend` is this box's own caddy over the docker network. the other box's internal ip is better than its public one when both are in the same vpc: the monitor does not check the self-signed cert (an ip has no name to check), so the private network is what keeps the token off the internet. a box without its own entry in `STATS_TOKENS` is asked with test-machine's `OPS_TOKEN`.
3. `./scripts/deploy.sh stats`. a card for `vm2` shows up in the host tab's row of machines and on the containers tab.

removing a box is the same edit the other way; its history is forgotten.

when the relay moves from its own vm onto a fleet node (`docs/relay.md`), drop `relay=http://10.128.0.3:4300` from `STATS_TARGETS` (and its `STATS_TOKENS` entry): the node's agent comes from fleet's `/stats-targets` under the node's name and draws `relay-<node>` there. the default probe `relay=https://relay.nodentity.xyz` keeps working, since that name now ends at the hub's caddy and its answer comes from whichever relay fleet routes to. a 502 there means no relay is up. set `STATS_PROBES=` (empty) to stop it.

### a box seen only from outside: probes

a box with no agent the monitor can reach (the relay vm, `relay.nodentity.xyz`, today) is watched by a probe instead:

```
STATS_PROBES=relay=https://relay.nodentity.xyz
```

`name=url`, comma separated. that one is the compose default (`monitor/docker-compose.yml`): unset is the relay, `STATS_PROBES=` (empty) turns probes off. it is not in `.env.example`, since an empty line there would turn the default off.

- every `CHECK_EVERY_SECS` (15) the monitor sends one `GET <url>`, 5 s to answer, redirects not followed, the cert checked. **an http answer under 500 is up**, and its code is shown (the relay's mediamtx answers 404 on `/`, a redirect is an answer too). a 5xx (`503: the server answers with an error`), a connect, tls or dns error, or no answer in 5 s, is a miss; `DOWN_AFTER` (3) misses in a row are down, with the error as the reason. no token is sent.
- it keeps what a box keeps: up or down and since when, the last ten answers, `last_ok` (shown as "last seen"), the hourly tally for 24h and 7d, events (`relay probe DOWN: <why>`, `relay probe UP after 2m`), the webhook. in `GET /api/monitor` as `probes`, beside `targets`.
- each check is a timing row: kind `probe`, `GET`, the url, `src: "monitor"`, one call, `err` when it missed, its latency in the buckets, under the box of that name on the calls tab. a miss also goes to that row's error history (code `down`, the reason), so `/api/monitor/timings/errors?target=relay&key=…` lists them.
- the page: a probes card in the host sidebar for a probe no box shares a name with, the probe's line in the status card of a box that does, and its node in the architecture (above): red and dashed, "seen 21s" and the last error while down.

when that box gets an agent of its own, add it to `STATS_TARGETS` under the same name:

```
STATS_TARGETS=test-machine=https://frontend,relay=http://10.128.0.3:4300
STATS_TOKENS=relay=<the relay's OPS_TOKEN>
```

an agent on its own serves `/health` and `/api/metrics` and no `/api/health`, so a target whose `/api/health` answers 404 is asked `/health`, and up when that is a 200 with the agent's `{ ok: true, samples, ... }`; the path that worked is kept (`health_path`) and asked first from then on. its numbers, containers and timings come from `/api/metrics` as for any box. the probe keeps going beside it, and both are one node: the box's own tab draws its relay container with the probe on it, and every other box's graph draws one `relay` node in `box relay`, down when either the box or the probe is.

a box in `STATS_TARGETS` that does not answer at all is down with the connect error as its one reason and "last seen never" (or when), one `DOWN` event, no `agent DOWN` beside it, and its tabs say there are no numbers from it yet.

the monitor lives on test-machine, so it cannot tell you test-machine itself is dead: the page does not load, and the webhook (`STATS_ALERT_WEBHOOK`) cannot fire. it does tell you when the app on it is down, caddy, api or database: that is what moving it to a box of its own (below) fixes for the box too.

## the monitor and app deploys

**the rule: app deploys never stop, restart or recreate the monitor.** not a full `./scripts/deploy.sh`, not `--pull`, not `api`, `frontend`, `video`, `dummy`, `voice`, not `--prune-deploy`, not `docker compose down` or `up` of the app. only `./scripts/deploy.sh stats` touches it. a monitor that restarts with what it watches misses the outage it is there to see.

how that holds:

- **its own compose project.** `monitor/docker-compose.yml` is project `monitor`; the app's `docker-compose.yml` is project `stream` and has no monitor in it. `docker compose up`, `down` and `restart` in the repo root only see project `stream`.
- **one shared network, owned by the app.** on test-machine `monitor/beside-app.yml` joins the monitor to `stream_stats` (the app's `stats` network) with the alias `stats`, so the app caddy's `reverse_proxy stats:3002` reaches it and it reaches the app at `https://frontend`. `docker compose down` of the app removes everything else and leaves that network, since the monitor is on it ("Resource is still in use", exit 0); the next `up` uses it as it is.
- **`restart: unless-stopped`**, and its image is never pruned while it runs (the prune only drops images no container has).
- **it reports instead of crashing.** every check has a 5 s timeout and is a result, not a panic: caddy gone is `dns error` or `connection refused`, the api gone is `502: caddy answers, the api behind it does not`, postgres gone is `503: postgres down`, the agent gone is an `agent-down` event. each is a down event and a webhook post, and the up comes after.
- **`deploy.sh` says so.** its first lines carry the rule (`MONITOR_RULE`, printed in `--help`), the summary prints a `Monitor:` line with how long it has run, and `--pull` says when the api or `monitor/` changed and the monitor kept its image: `./scripts/deploy.sh stats` moves it, when you choose.

tested on a copy of the stack: the monitor's start time, restart count and container id were the same after a full deploy with a new api image, `--pull`, `--prune-deploy api`, `api`, `frontend`, `voice`, and `docker compose down` then a full deploy; the page showed the box down, then up after 1m 15s.

### the page while the app's caddy restarts

`https://stats.nodentity.xyz` comes in through the app's caddy, so a caddy recreate (a deploy of `frontend` or `stats`, a full deploy that changed the Caddyfile) or `docker compose down` takes the page away for that long; the monitor keeps watching and keeps its history, the page is just not reachable. to close that gap the monitor has a caddy of its own, `monitor-caddy`, off until you give it a port:

1. in `.env` on test-machine: `STATS_HTTPS_PORT=8443`, then `./scripts/deploy.sh stats`. `https://stats.nodentity.xyz:8443` now answers from the monitor's project, with the same sign-in (it is the monitor's), the same headers and `Cache-Control: private, no-store` (`monitor/Caddyfile`), and a cert of its own (`tls internal`, which cloudflare's "full" accepts).
2. gcp: a firewall rule for tcp 8443 to test-machine, from cloudflare's ranges only (https://www.cloudflare.com/ips/) or from anywhere.
3. cloudflare, nodentity.xyz, rules, origin rules: when hostname equals `stats.nodentity.xyz`, destination port 8443. the dns record stays as it is.

after that the app's caddy is out of the path of the page, and a deploy of the app does not blink it. until those three are done, the gap is there: a few seconds per caddy recreate.

## the monitor on a box of its own

it runs on test-machine for now. to move it to a small box that rarely changes (an e2-micro is plenty), the same `monitor/docker-compose.yml`, without `beside-app.yml`, with its own caddy on 443:

1. on the new box: docker, `git clone` this repo, `cd monitor`, `cp .env.example .env`, and in it:

   ```
   STATS_TARGETS=test-machine=https://<test-machine's internal ip>,vm2=https://<vm2's internal ip>
   STATS_TOKENS=test-machine=<its OPS_TOKEN>,vm2=<its OPS_TOKEN>
   STATS_ALERT_WEBHOOK=<the webhook, if any>
   STATS_USER=<the user>
   STATS_PASSWORD='<the password>'
   MONITOR_IMAGE=ghcr.io/<owner>/stream-api:<tag>
   ```

   `STATS_HTTPS_PORT` defaults to 443, `STATS_TLS` to `internal` (an email there gets a let's encrypt cert, for a host not behind cloudflare).
2. `docker compose --profile tls pull && docker compose --profile tls up -d --no-build` (or `up -d --build` to compile the image there instead, `CARGO_BUILD_JOBS=1`, slow on a small box). it checks `/api/health` on every target, pulls each agent's `/api/metrics`, `/api/errors` and timings with its token, and keeps the up/down history in its own volume.
3. firewall: tcp 443 in on the new box; each vm's 443 from the new box (internal ips keep the tokens off the internet).
4. history, if wanted: on test-machine `docker compose -p monitor stop`, copy the volume `monitor_monitor-data` across (`docker run --rm -v monitor_monitor-data:/d alpine tar -C /d -c . > history.tar`, the other way on the new box), before step 2.
5. cloudflare: point the `stats` cname at the new box (proxied, ssl full), and drop the origin rule if one was made.
6. on test-machine: `docker compose -p monitor down` (keeps its volume) so its `stats.nodentity.xyz` block has nothing behind it (a 502) until dns points at the new box.

the box then watches test-machine from outside: a dead test-machine is a down event and a webhook post. to update it: `git pull`, set the new tag in `MONITOR_IMAGE`, the two commands of step 2.

### env

in the root `.env` (`.env.example` has them all, empty):

| variable | what it is |
|---|---|
| `STATS_USER` | the stats page's user. empty: `test` |
| `STATS_PASSWORD` | its password, in single quotes when it has a `$`. empty: `test`, the demo login, which deploy and the monitor's log warn about |
| `STATS_TARGETS` | the boxes to watch, `name=url` comma separated. empty: this box alone, `<ENV_NAME>=https://frontend`. a url may be an agent alone (`http://10.128.0.3:4300`): its `/health` is the check |
| `STATS_TARGETS_URL` | not in `.env.example`. a fleet hub's `http://10.66.0.1:4400/stats-targets`: its paired machines are added to `STATS_TARGETS`, re-read every 30 s, at most 20, a static name wins over a fleet one, only `http://<ip in STATS_FLEET_NET>:4300` urls, the last list is kept while fleet is down, a machine leaves after 3 lists without it, and an `offline-expected` or never-online machine is grey, not down (docs/fleet.md, 6) |
| `STATS_TARGETS_TOKEN` | the bearer token for `STATS_TARGETS_URL`, seen as `TARGETS_TOKEN` inside the containers. required with `STATS_TARGETS_URL`, and refused when it is the same as `OPS_TOKEN`. the hub's fleet needs the same value |
| `STATS_FLEET_NET` | not in `.env.example`. where fleet urls may point. empty: `10.66.0.0/16` |
| `STATS_HUB_WG_IP` | not in `.env.example`. the hub's wireguard address for the machines view. empty: the host of `STATS_TARGETS_URL` when it is in `STATS_FLEET_NET`, else none shown |
| `STATS_PROBES` | not in `.env.example`. boxes seen only from outside, `name=url` comma separated, an http answer under 500 is up (above). unset: `relay=https://relay.nodentity.xyz`; empty: none |
| `STATS_TOKENS` | `name=token` for boxes whose `OPS_TOKEN` is not this box's |
| `STATS_ALERT_WEBHOOK` | where the monitor posts down and up (discord or slack style). empty: the page and the log only |
| `STATS_HTTPS_PORT` | empty: the page only through the app's caddy. a port (8443): the monitor's own caddy on it too, for an origin rule (above) |
| `OPS_TOKEN` | already there for `/api/errors`; now also the key to this box's `/api/metrics`. empty: the agent's numbers are off, and the page says so |

`HEALTH_FROM` and `COUNTS_FROM` are not in `.env.example`: empty, the agent asks the services compose names (above). a box that runs other services, or the same ones on other ports, sets its own.

compose sets the rest on the services: `SAMPLE_EVERY_SECS` 15, `KEEP_SAMPLES` 240, `TIMINGS_FROM`, `HEALTH_FROM` and `COUNTS_FROM` on the agent, `CHECK_EVERY_SECS` 15, `METRICS_EVERY_SECS` 15 and `DOWN_AFTER` 3 on the monitor. `TIMINGS_PORT` (9300; 0 turns it off) is not set anywhere: the default is the one `TIMINGS_FROM` names.

on a box of its own, `monitor/.env` (`monitor/.env.example`) takes the same `STATS_*` names, plus `MONITOR_IMAGE` (the api image to run), `STATS_HOST` (the site's name, `stats.nodentity.xyz`), `STATS_TLS` (`internal` or an acme email), `MONITOR_PORT` (the loopback port, 3002) and the `*_EVERY_SECS` and `DOWN_AFTER` above. the old names (`TARGETS`, `OPS_TOKENS`, `ALERT_WEBHOOK`) still work there.

## deploy

- a full `./scripts/deploy.sh`, `--pull` and `api` bring up and swap `agent` with the stack and the api image. none of them touch the monitor (the rule above).
- `./scripts/deploy.sh stats` checks the `STATS_*` values, recreates caddy and the agent, then brings the monitor (project `monitor`) to the api image and the `.env`, with `monitor-caddy` when `STATS_HTTPS_PORT` is set, and waits for it to be healthy. stats off: the monitor is left as it is.
- the first `./scripts/deploy.sh stats` after this change moves the monitor out of the app's project, once: the old `stats` container stops (writing its history), the history is copied from `stream_stats-data` to `monitor_monitor-data`, the old container goes, the new one starts. `stream_stats-data` is left as it was; `docker volume rm stream_stats-data` once the page looks right. until then the old `stats` container keeps running beside the app, untouched by app deploys too (compose calls it an orphan and leaves it).
- the summary prints a `Stats:` line (public, the user, or off and why) and a `Monitor:` line (running since when, or not here).

## cost

the agent: a few megabytes of memory, one docker round per container every 15 s, milliseconds of cpu. the timings: a hashmap read and a few atomic adds per request, query or command; at most a megabyte per process. the totals, total time and distribution are added up from the histograms the monitor already keeps when the page asks, so nothing more is recorded or kept for them. the architecture is worked out from the newest sample per request. the monitor: a few hundred kilobytes of host history a box, and up to a few megabytes of timings once a week of busy lines is in, on disk and in memory. the page: static, in the binary.

## not yet

- **alerts on the numbers**, through the monitor's webhook and its "n in a row" rule: disk under 15% or 1 GB, memory over 90% for 5 min, cpu over 90% for 10 min, swap growing, more than 3 restarts in an hour, network out over a line you set (the bill: on gcp at $0.12/GiB, 10 mbit/s sustained is about $390 a month).
- **`/admin` "this box now"** from the box's own agent, for a box with no monitor.
- **video's per-room numbers**: bytes out per room, pli and nack, ffmpegs. the sessions above give packets and bytes in and out per role for the whole process; per stream would need the stream name in a line, which the bounded names leave out on purpose.
- **without the socket**: the cgroup files (`/sys/fs/cgroup/.../docker-<id>.scope/`) give the same numbers with no docker api, for more code and more mounts. the socket is root on the host whatever the `:ro` says (it is a file mode, not an api filter); the agent only ever sends `GET`, but a bug in it is a root bug. this is the trade if that ever stops being acceptable.
- **prometheus, cadvisor, node-exporter, grafana**: the usual answer when there are many boxes or someone knows grafana. four pieces of other people's code and 400–500 MB on the box. the agent's json would be easy to also serve in prometheus text format then.
