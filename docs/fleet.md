# fleet: pairing home machines to the hub

partly built. this is v2 of the fleet spec (2026-11-30), with the stats, security and red team reviews folded in. where reviews overlapped or disagreed, the safer option won.

## what is built

| part | state |
| --- | --- |
| 1. `scripts/pair.sh` and `slop-fleet-hub` (`scripts/fleet/hub.sh`) | built, PR (a) |
| 2. node manager (`scripts/node.sh`, `fleet/node.yml`, `fleet/hub.yml`) | built, PR (b) |
| 3. routing and health | a plan, PR (c) |
| 4. read replicas | a plan, PR (d) |
| 5, 6. fleet, node-ctl, stats | a plan, PR (e) |

`test/fleet/pair-test.sh` runs a hub and two nodes in containers (WireGuard needs `NET_ADMIN`) and checks pairing, isolation, bad input, parallel pairing, unpair and revoke: `ENGINE="sudo podman" ./test/fleet/pair-test.sh` or `ENGINE=docker ./test/fleet/pair-test.sh`. it never touches a real VM.

## try it

```
git clone https://github.com/ZeroNerodaHero/slop-stream-architecture.git
cd slop-stream-architecture
./scripts/pair.sh                 # pick the project and VM; it asks before the one firewall rule
./scripts/pair.sh --list          # who is paired
./scripts/pair.sh --unpair        # leave
```

on the hub, for a dead or stolen machine: `sudo slop-fleet-hub revoke <name>`. `sudo slop-fleet-hub --help` lists the rest.

## the idea in one paragraph

The GCP VM stays the public front door and the only primary for data. Physical machines (home PCs, old mini PCs) join it over WireGuard and run the services Billy picks. Machines come and go. The VM is called the **hub**, every other machine a **node**. Nothing about the hub is GCP specific except the one firewall rule `pair.sh` creates, so moving to Linode later means "open one UDP port there instead".

## words

| word | meaning |
| --- | --- |
| hub | the VM. WireGuard address `10.66.0.1`. |
| node | a paired machine. Gets one address `10.66.0.N/32`. |
| registry | `/etc/slop-fleet/registry.tsv` on the hub: one line per node. |
| node secret | a random 32 byte key made on the hub at pair time, one per node. Signs every request between fleet and that node. |
| node ops token | a random token made at pair time, one per node. The monitor uses it to read that node's stats. |
| trusted node | a node Billy marked trusted at pair time. Only trusted nodes may run `api` or anything holding write credentials. |

## security rules (apply to every PR)

1. **Nodes can't reach each other.** The hub drops forwarded traffic between WireGuard peers (`iptables -I FORWARD -i wg0 -o wg0 -j DROP`). Each peer's `AllowedIPs` on the hub is exactly its own `/32`. A hacked home PC can reach the hub only, and on the hub only the ports listed below.
2. **Nothing new is public.** The only new internet-facing thing is the WireGuard UDP port (51820). fleet, stats agents, node-ctl, replication and Caddy admin listen on the WireGuard address or localhost, never `0.0.0.0`, never behind the public Caddy.
3. **Hub ports open to WireGuard peers** (DOCKER-USER chain on the hub, everything else from `wg0` is dropped):
   - `4400/tcp` fleet, every node.
   - `5432/tcp` postgres, only nodes with a replica grant or trusted nodes.
   - `6379/tcp` redis, `7880/tcp` video, `8333/tcp` s3: trusted nodes only (redis has no per-user source limits, so reaching it means full access).
4. **Keys are made on the node.** `pair.sh` runs `wg genkey` on the node. Only the public key travels to the hub. WireGuard configs are `0600 root`.
5. **The hub checks what it writes.** Public keys must match `^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$`; names must match `^[a-z0-9][a-z0-9-]{0,30}$`. Anything else is refused before it touches `wg0.conf` or the registry.
6. **One writer at a time.** All registry and `wg0` edits happen in `slop-fleet-hub` under `flock /etc/slop-fleet/registry.lock`, so two machines pairing at once can't get the same address.
7. **The gcloud login stays on the machine you run `pair.sh` from.** Nodes never get a gcloud token. Nothing on the hub calls gcloud.
8. **Never copy `.env`.** A node gets only the secrets for the services it runs (see "secrets").
9. **Installs come from distro packages** (`apt-get install wireguard-tools docker.io docker-compose-v2`, or Homebrew on macOS). No `curl | sh`.
10. **Unpair is immediate.** `pair.sh --unpair` (from the node) and `slop-fleet-hub revoke <name>` (from the hub, for a dead or stolen machine) both: remove the peer live (`wg set wg0 peer <pub> remove`) and from `wg0.conf`, delete the registry line, delete the node secret and ops token, drop its firewall grants, drop its replication slot and pg_hba lines, and drop its fleet registrations. The freed address goes to a `revoked` list and is never handed out again until `slop-fleet-hub reclaim <ip>` is run on purpose.
11. **Rotation.** `pair.sh --rotate` on the node (or `slop-fleet-hub rotate <name>` on the hub) makes a new node secret and ops token; `node.sh --refresh-secrets` then restarts the node's services with them. Nodes should re-pair (new WireGuard key) every 180 days; `pair.sh --list` flags nodes older than that.

## 1. `scripts/pair.sh` (PR a)

Run on the new machine right after cloning.

1. Checks for `wg`, `docker`, `docker compose`. Missing ones are installed from distro packages (Debian/Ubuntu `apt-get`; macOS `brew install wireguard-tools` plus Docker Desktop, which it asks you to install yourself).
2. Uses the gcloud already logged in on this machine (`gcloud auth login` only if there is no account). Lists projects and VMs in a numbered menu.
3. Makes the WireGuard key pair locally.
4. Over `gcloud compute ssh`, copies `scripts/fleet/hub.sh` to `/usr/local/sbin/slop-fleet-hub` and runs:
   - `slop-fleet-hub init` once: installs `wireguard-tools`, makes the hub key, writes `wg0.conf` (address `10.66.0.1/24`, port 51820), enables `wg-quick@wg0`, adds the forward-drop rule, the DOCKER-USER rules and NAT for the monitor (below). Idempotent.
   - `slop-fleet-hub add <name> <pubkey> [--trusted]` under the lock: validates, picks the next free address, adds the peer live and to `wg0.conf`, writes the registry line, makes the node secret and ops token, prints `ip`, hub public key, endpoint, node secret, ops token on stdout (the ssh channel is encrypted).
5. The firewall rule is the one GCP change: `gcloud compute firewall-rules create slop-fleet-wg --allow udp:51820 --target-tags slop-fleet-wg` and the tag on the VM. `pair.sh` asks before creating it and skips it if it exists.
6. Writes `/etc/wireguard/wg-slop.conf` on the node (`PersistentKeepalive = 25`, `AllowedIPs = 10.66.0.1/32` only, so the node never sends anything else into the tunnel), brings it up, and stores the node secret and ops token in `/etc/slop-node/` (`0700` dir, `0600` files).
7. Adds node-side firewall: published ports on the node's WireGuard address accept only `10.66.0.1` (DOCKER-USER `-m conntrack --ctorigdst <node ip> ! -s 10.66.0.1 -j DROP`).
8. Opens the node manager.

Extras: `pair.sh --list` (machines, address, last handshake, age, services, health, and whether the hub's monitor can reach each node), `pair.sh --unpair`, `pair.sh --dry-run` (prints every remote command instead of running it).

Monitor reachability: the monitor container's traffic to `10.66.0.N` leaves the hub through `wg0` with a docker source address the node would drop, so `init` adds `iptables -t nat -A POSTROUTING -o wg0 -j MASQUERADE`. `--list` checks it with a request from inside the monitor container.

## 2. node manager (PR b)

`scripts/node.sh` (runs `scripts/fleet/node.py`, Python curses; plain flags when there is no terminal). Re-runnable anytime. `pair.sh` opens it after pairing.

- Groups: stateless (`api`, `chat`, `events`, `home`), stats (`agent`, always on), replicas (`database-replica`, `redis-replica`, added in PR d), primary data (`database`, `redis`, `s3`) hidden unless `--allow-primary`.
- `frontend` stays on the hub: the hub's Caddy is the only front door. Video (`video`, `voice`, `dummy`, the restream `relay`) stays on the hub too for now (see 3, video).
- The stateless services hold the database write password, so they are greyed out on untrusted nodes, and so is `redis-replica`.
- `--allow-primary` asks the hub to hand over the lock (`slop-fleet-hub primary claim <kind> <node>`). The hub holds all three at first, so a node only gets one after `sudo slop-fleet-hub primary release <kind> hub` on the hub. Two holders are impossible: the lock lives on the hub under the registry lock, not in the menu.
- Choices are saved in `/etc/slop-node/node.env` (`NODE_SERVICES`). Secrets live next to it in `/etc/slop-node/secrets/<service>.env`, never in it.
- Applies with `docker compose -p stream -f docker-compose.yml -f fleet/node.yml up -d --no-deps <services>` and stops the ones you unticked. `fleet/node.yml` points services at the hub (`database`, `redis`, `video` at `10.66.0.1`) and binds every published port to the node's WireGuard address (`!override`, so nothing is published on `0.0.0.0`): api 4000, chat 4100, events 4101, home 4102, agent 4300. The normal `docker-compose.yml` is unchanged, so `deploy.sh` on the VM behaves exactly as before.
- `fleet/hub.yml` is the hub's side: it publishes postgres 5432, redis 6379, video 7880 and s3 8333 on `10.66.0.1` only. Use it on the hub with `docker compose -f docker-compose.yml -f fleet/hub.yml up -d database redis video s3`. `slop-fleet-hub init` sets `net.ipv4.ip_nonlocal_bind=1` and orders docker after `wg-quick@wg0`, so those ports can't stop the database from starting after a reboot.
- Status (`s` in the menu, or `--status`): tunnel and last handshake, each picked service's state and health, CPU and RAM.
- Stopping: `docker compose stop -t 30`, so requests in flight get 30 s. PR (c) adds "deregister from routing first".
- Flags: `--services api,chat`, `--status`, `--stop-all`, `--allow-primary`, `--refresh-secrets`, `--dry-run`.

## 3. routing and health (PR c)

- Nodes register their running services with fleet (`POST /node/register`, signed with the node secret). fleet refuses services the node may not run (e.g. `api` on an untrusted node, a second primary).
- fleet health checks hit the app's own `/health` (which checks its database and redis), not a TCP port, every 2 s. Down after 3 failures in a row, up after 2 passes.
- fleet pushes upstreams to Caddy through Caddy's admin API on `localhost:2019` on the hub. The upstream blocks carry Caddy's own active (`health_uri /health`) and passive (`fail_duration 30s`) checks, so routing keeps working while fleet is down. Caddy keeps the last config fleet pushed (`--resume`).
- Graceful drain: on deregister fleet removes the upstream first, then the node waits ~30 s before stopping.
- chat and events: more than one instance only once fanout is confirmed to go through redis pub/sub with no in-process state. Until then fleet allows one chat and one events instance; clients already reconnect with backoff and jitter.
- Video room pinning: `room:<id>:relay` in redis with a 30 s TTL that the relay's heartbeat refreshes. New rooms go to the relay with the most spare upload (`measured upload - forwarded bitrate`), not the lowest CPU. When a relay drops, its rooms end, viewers see "reconnecting" and the publisher re-publishes to a new relay.
- The video SFU stays on the hub by default. Home relays would either hand out the home IP in ICE (viewers learn where Billy lives) or hairpin media through the hub (an extra hop plus GCP egress). Home relays are opt-in, per node, with that warning in the menu.

## 4. read replicas (PR d)

Postgres:
- A `replicator` role with `REPLICATION` only (not superuser), its own password per node.
- `pg_hba` lines only for the node's `/32`, `hostssl ... scram-sha-256`. Replication runs over TLS inside WireGuard anyway.
- Physical replication slot per node, with `max_slot_wal_keep_size = 1GB` (the VM's disk is at 76%). The slot is dropped on unpair and by fleet after 6 h of a node being unreachable. `pg_basebackup` is rate-limited (`--max-rate=20M`) so a rebuild can't saturate the VM link.
- Reads move to replicas route by route, opt-in only. There is no automatic split by SQL verb. The first routes: the live list, feeds, public profile views. These always use the primary: login, sessions, bans, permissions, `ADMIN_NAMES`, moderation, DMs, group access, payments, destinations, stream keys, and anything in a transaction. A stale replica must never honour a revoked session or a ban.
- Two sqlx pools (`DATABASE_URL`, `DATABASE_REPLICA_URL`); the replica pool is small (4).
- Read-your-writes: after a write, the api stores the primary's `pg_current_wal_lsn()` in redis per user for 10 s. A replica read for that user goes to the replica only if `pg_last_wal_replay_lsn()` is at or past it.
- Lag cutoff: a replica more than 2 s behind (`now() - pg_last_xact_replay_timestamp()`, checked every 2 s) leaves the pool.
- Any replica error or timeout falls back to the primary and opens a circuit breaker for 30 s. A replica outage never breaks reads.
- A replica only helps an `api` running on the same machine (each query over home internet is 20–60 ms). The hub's api keeps reading its local primary. Measure p50/p95 before and after; don't assume a win.

Redis:
- Opt-in, trusted nodes only, cache-only. Nothing routes to it by default. `repl-backlog-size 64mb` on the primary so a flaky home link doesn't force full resyncs. Rate limits, presence, `relay:*` and pub/sub never read from a replica.

## 5. fleet, node-agent and node-ctl (PR e)

**fleet** runs on the hub (`api fleet`, same image as the api), bound to `10.66.0.1:4400` only.
- Owns: services each node runs, health state, Caddy pushes, room pins, the primary lock, the stats target list, the shell audit log. Reads the registry file read-only; only `slop-fleet-hub` writes it.
- Node states: `online`, `offline-expected` (Billy switched it off with `pair.sh --off` or the UI), `unreachable`.

**node-agent** is two containers on every node:
- `agent`: the existing stats agent (same image, `command: ["agent"]`, port 4300, `/health` and `/api/metrics`, bearer token = that node's ops token). Read only, `GET` only. Published on the node's WireGuard address only. It talks to Docker through a read-only `docker-socket-proxy` (`CONTAINERS=1`, everything else `0`), not the raw socket: a `:ro` mount does not make the socket read-only.
- `node-ctl`: web shell and start/stop/restart. Port 4301 on the node's WireGuard address only, plus the node firewall rule so it accepts only `10.66.0.1`. Every request must carry `x-fleet-ts`, `x-fleet-nonce` and `x-fleet-sig = hex(HMAC-SHA256(node secret, method \n path \n ts \n nonce \n sha256(body)))`. Requests older than 30 s, or with a nonce seen in the last 60 s, are refused. The source IP is a second check, never the only one.
- node-ctl talks to Docker through its own `docker-socket-proxy` that allows only `CONTAINERS`, `EXEC` and `POST`. node-ctl itself further allows only: list, start, stop, restart, exec create/start/resize, and only on containers whose `com.docker.compose.project` label is `stream`. No create, run, image pull, privileged, or bind mounts. Exec runs `/bin/sh` as the container's own user.
- Both containers: `read_only`, `cap_drop: ALL`, `no-new-privileges`, non-root where the image allows.

**Admin login** (fleet UI):
- Reuses the api's account code: the name must be in `ADMIN_NAMES`, the password is checked against the same argon2id hash as the site login.
- TOTP 2FA is required for the shell and for start/stop/restart (`api fleet-totp <name>` on the hub prints the setup link once).
- Session cookie `HttpOnly; Secure; SameSite=Strict`, 30 min idle timeout, 12 h max. CSRF token on every state-changing request. Login is rate-limited: 5 tries per 15 minutes per name and per address, then a 15 minute lockout.
- The web shell websocket checks `Origin` against fleet's own address, needs the session on the upgrade, and takes a one-time exec ticket (60 s) from a CSRF-protected POST. 10 min idle timeout. When the socket drops, fleet tells node-ctl to kill the exec.
- Container names and ids are escaped in the UI (React does this; nothing goes through `innerHTML`).

**Audit log:** fleet records every exec session (who, when, machine, container, start, end) and the full raw input stream, asciinema style, in a Postgres table `fleet_audit` on the hub that the fleet role can only `INSERT` and `SELECT`. Not split into lines on the client. Nothing from it goes to the stats stack.

**UI**: a `/fleet` page in the normal frontend build, served only by fleet itself (fleet mounts the built pages read-only). On the public site the page shows "fleet is only reachable over wireguard". Machine list (online state, CPU, RAM, last seen), per machine containers (CPU, memory, network, status, restarts), start/stop/restart, and a web shell (xterm.js, loaded only on that page). Follows the site UI rules.

## 6. stats integration (PR e)

- Pull, not push: the monitor polls each node's `agent` every 15 s, same as today.
- `machine` label = the node's registry name (stable, picked at pair time). Never the WireGuard address. `service` = the container's `com.docker.compose.service` label.
- Target discovery: new `STATS_TARGETS_URL=http://10.66.0.1:4400/stats-targets`, re-read every 30 s. It returns `[{name, url, token, state}]`. Static `STATS_TARGETS` stays as the fallback and keeps working (`test-machine`, `relay`). `/stats-targets` needs the hub's `OPS_TOKEN` and is only on the WireGuard address.
- A node that is `offline-expected` is drawn grey instead of red. Unpair removes the target. A removed target's history is dropped after 7 days. At most 20 machines.
- Back up the monitor data volume (`monitor-data`) before any monitor change is deployed.
- Fix: on the relay VM, host disk and network come back null. The agent now falls back to `/` for disk and to the container's own `/proc/net/dev` view when the host's isn't readable, and says why in `problems`.
- macOS nodes have no `/proc`: they report container stats only.
- The stats page stays behind the existing stats login. Its password never grants the shell. A plain link from stats to fleet is fine.

## secrets

| who | gets | how |
| --- | --- | --- |
| every node | node secret, ops token | printed by `slop-fleet-hub add` over the ssh channel `pair.sh` uses, stored `0600` in `/etc/slop-node/` |
| trusted node running `api`, `chat`, `events` or `home` | only that service's variables from the hub's `.env` (an allowlist per service in `slop-fleet-hub secrets`), plus its own ops token in place of the hub's | `node.sh` runs `pair.sh --fetch-secrets <service>` |
| replica node | its own `replicator` password | PR (d) |

Secrets are fetched over the operator's ssh channel (the same one used for pairing), not from fleet: nothing reachable over WireGuard hands out database credentials. Files land in `/etc/slop-node/secrets/<service>.env`, `0600`, outside the repo and outside `node.env`. `node.sh --refresh-secrets` fetches again after a rotation. A node running `api` is as trusted as the VM: it holds the primary's write credentials.

Trusted nodes reach postgres, redis, video and s3 on the hub (`5432 6379 7880 8333`); untrusted nodes reach only fleet (`4400`), plus postgres if they have a replica grant. The database password is still the compose default (`stream`); the firewall is what keeps untrusted nodes off it, and changing it is worth doing before adding trusted nodes.

## cost

Billy's credit: auto-shutdown at $250, about $55 spent. The only GCP resource added is one firewall rule (free). The cost is egress: anything leaving the VM for a home node is billed as internet egress (about $0.12/GB in North America for the first TB).

| node runs | VM → node per month | about |
| --- | --- | --- |
| stats only (agent + node-ctl, polled every 15 s) | ~1 GB | $0.12 |
| postgres replica (current write rate, plus one rebuild) | 5–15 GB | $0.60–$1.80 |
| api / chat / events behind the hub's Caddy | the replies to every request it serves, roughly its share of site traffic | depends on traffic |
| video relay through the hub | every viewer's stream, twice | expensive: keep the SFU on the VM |

fleet keeps a per-node byte counter from `wg show wg0 transfer` and shows it in the UI with the month's estimate; `pair.sh --list` prints it. Above $20/month estimated for all nodes together it warns in the fleet UI.

## failure modes

| what happens | what you see |
| --- | --- |
| tunnel up, service hung | its `/health` fails, fleet and Caddy drop it after 3 checks |
| home node loses power mid-write | nothing lost: writes only go to the primary on the hub |
| VM reboots | `wg-quick@wg0` comes back, nodes reconnect (keepalive 25 s), Caddy resumes its last config, fleet reloads its state |
| fleet crashes | routing keeps working on Caddy's own health checks; no new registrations until it's back |
| replica far behind or rebuilding | leaves the read pool past 2 s lag; api reads the primary |
| replica node gone for 6 h | fleet drops its slot so WAL can't fill the VM disk |
| node's secrets rotated | node gets a 401, re-fetches, carries on |
| home IP changes | WireGuard follows it, keepalive keeps NAT open |
| two machines pair at once | the registry lock hands out different addresses |
| someone tries a second primary | fleet refuses it |
| stolen node | `slop-fleet-hub revoke <name>` on the hub cuts it off without the node |

## PRs

| PR | what | base |
| --- | --- | --- |
| (a) | `pair.sh`, `slop-fleet-hub`, WireGuard, `docs/fleet.md`, README quick start, local hub+node test | main |
| (b) | `node.sh` menu, `fleet/node.yml` and `fleet/hub.yml`, secrets allowlist, primary lock | (a) |
| (c) | fleet core: signed registration, health with hysteresis, Caddy admin push, room pins | (b) |
| (d) | read replicas: replicator role, slots, replica pool, read-your-writes, breaker | (c) |
| (e) | fleet UI and admin login, node-ctl, socket proxies, audit log, stats targets, monitor changes, agent fix | (d) |

Acceptance tests for (a) and (e), from Red Team: a peer can't reach another peer's agent or node-ctl port; a forged or replayed node-ctl request from a WireGuard address is refused; a non-allowlisted container or a create call is refused; an unpaired machine is gone from `wg show` and the registry right away; fleet is unreachable on the public interface.
