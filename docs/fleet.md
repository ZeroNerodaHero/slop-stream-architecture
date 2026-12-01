# fleet: pairing home machines to the hub

built. this is v2 of the fleet spec (2026-11-30), with the stats, security and red team reviews folded in, plus red team's sandbox findings F13 to F18 and stats keeper's review on the built code. where reviews overlapped or disagreed, the safer option won.

## what is built

| part | state |
| --- | --- |
| 1. `scripts/pair.sh` and `slop-fleet-hub` (`scripts/fleet/hub.sh`) | built, PR (a) |
| 2. node manager (`scripts/node.sh`, `fleet/node.yml`, `fleet/hub.yml`) | built, PR (b) |
| 3. routing and health (`api fleet`, `api/src/fleet.rs`) | built, PR (c) |
| 4. read replicas (`database-replica`, `redis-replica`, `api/src/replica.rs`) | built, PR (d) |
| 5, 6. fleet UI and admin login, node-ctl, socket proxies, audit log, stats targets | built, PR (e) |
| 7. replicas and rolling deploys: more than one api, chat, events and home per machine, one instance restarted at a time (docs/rolling-deploys.md) | built, `feat/rolling-deploys` |

every part has a container test under `test/fleet/` that never touches a real VM. run them with `ENGINE="sudo podman"` or `ENGINE=docker`; the api ones need `cargo build -p api` first. `roll-test.sh` is linux only and takes about 4 minutes.

| test | checks |
| --- | --- |
| `pair-test.sh` | invite and join, trust shown at invite and join, isolation, the hub probe and `--check`, bad input, reserved names, parallel joins, the one-primary lock, unpair, revoke and bans, that a node has no login on the hub, node priority (new nodes behind the hub), node ports and services, node container names |
| `pair-docker-test.sh` | a fresh Debian 13 joins for real: `pair.sh` installs every package from apt, then a real `dockerd` (iptables-nft) runs agent and node-ctl from `fleet/node.yml`, ufw is on, the hub opens TCP to both through the tunnel and `--check` says PASS, a LAN host can't, the hub's image tag is used, no secret is printed, the rules survive docker restarts and both boot orders, the old SYN-ACK bug is caught and fixed by `--firewall`, relay's 8189/udp stays open, unpair cleans up |
| `fleet-test.sh` | routing: signing, health, Caddy upstreams, nodes before the hub and failover to it, three instances on one node, rolls (one drain per service, never the last healthy, `done` after two passes, a drain kept across a fleet restart), the Caddyfile fallback to the hub |
| `roll-test.sh` | a real roll: 3 api and 2 chat processes of the real binary behind a real Caddy and fleet, `node.py --roll api,chat` under 20 clients of load and a `/rt` socket: no failed request, nothing on the hub, one drain at a time, every chat line once and in order, then a bad image rolled back (docs/rolling-deploys.md, test plan) |
| `deploy-roll-test.sh` | `deploy.sh`'s roll on the hub with a fake docker and a fake fleet: the order, the surge, `API_REPLICAS`, a bad image going back, `ROLL=off`, no fleet (runs on the host, no engine) |
| `replica-test.sh` | replicas: role, slot, TLS, read-your-writes, trusted-only, no superuser login |
| `node-test.sh` | the node manager with a fake docker: images from ghcr and never built, `--start`, `--tag`, docker problems, rows, the hub view, restart, `replicas.py`, `--replicas`, `--roll` against a fake fleet (the order, a 409 asked again, a rollback, fleet down, `--force`, a lower count) (runs on the host, no engine) |
| `stats-test.sh` | `slop-stats`, the local view, with fake docker, wg and endpoints: the hub, the internet, the tunnel and docker down, secrets masked, docker only read (runs on the host, no engine) |
| `ctl-test.sh` | node-ctl and both socket proxies, no shell in a socket holder (`DOCKER_SOCK=` a podman or docker socket) |
| `admin-test.sh` | the fleet login, CSRF, origin checks, shell tickets, `/stats-targets` and the monitor reading it, the audit log, no shell into a socket proxy |
| `dbpass-test.sh` | `deploy.sh` making and migrating the database password |

## try it

on your own computer, the one that can already reach the VM with gcloud or ssh:

```
./scripts/pair.sh --invite pc1              # sets the hub up if needed, asks before the one firewall rule, prints a token
./scripts/pair.sh --invite pc2 --trusted    # pc2 may run api (it gets the database write password)
./scripts/pair.sh --list                    # who is paired
./scripts/pair.sh --revoke pc1              # a dead or stolen machine
```

on the new machine, after cloning:

```
./scripts/pair.sh --join <token>            # joins, then opens the node manager
./scripts/pair.sh --unpair                  # leave
```

the token works once, for 60 minutes (`--ttl`). on the hub, `sudo slop-fleet-hub --help` lists the rest. a new machine sits behind the hub and gets traffic only when the hub can't answer, until it's promoted: `sudo slop-fleet-hub priority pc1 ahead` (see 3).

## pair a new device (Debian 13 or Ubuntu 24.04)

1. On your own computer (the one with gcloud or ssh to the hub), pick the trust level on purpose:
   ```
   ./scripts/pair.sh --invite thinkpad --trusted     # it will run api, chat, events, home or relay
   ./scripts/pair.sh --invite thinkpad --untrusted   # stats and control only
   ```
   Without either flag it asks. The output says `trust: TRUSTED` or `trust: NOT TRUSTED` and prints the one-time token (60 minutes).
2. On the new machine, as a user with sudo:
   ```
   git clone https://github.com/ZeroNerodaHero/slop-stream-architecture.git && cd slop-stream-architecture
   sudo ./scripts/pair.sh --join -        # paste the token, so it stays out of shell history
   ```
   It installs what is missing from apt (`wireguard-tools iptables iproute2 iputils-ping procps curl openssh-client python3 docker.io`, the compose v2 plugin, `tcpdump`), brings the tunnel up, installs the node firewall, starts agent and node-ctl on the hub's image tag, and ends with a self-check: the hub opens 4300 and 4301 over the tunnel and join prints `PASS` or `FAIL` with a hint. Debian 12 has no compose v2 package: install Docker's own `docker-ce` and `docker-compose-plugin` first.
3. If it says `FAIL`: `sudo ./scripts/pair.sh --check` again after fixing what the hint says (usually `sudo ./scripts/pair.sh --firewall`). The node manager (`sudo ./scripts/slop-node`) shows `hub reachability` on every refresh (`h`).
4. On a trusted node, pick services in the manager (`p`). When it is healthy and you want it to take traffic before the hub: on the hub, `sudo slop-fleet-hub priority thinkpad ahead`.
5. If it runs `relay`: via the hub is the default, nothing to forward on the router: on the hub, `sudo slop-fleet-hub relay-forward thinkpad`. Only for direct (`--relay-direct --relay-bind-ip <lan ip> --relay-public-ip auto`, udp 8189 forwarded by the router) does picking relay add `/etc/cron.d/slop-node-check-ip`, which warns when the public ip changes.

Nothing else is manual: the tunnel (`wg-quick@wg-slop`), docker, the containers (`restart: unless-stopped`) and the node firewall (`slop-node-firewall.service`, run after docker starts and again on every docker restart) all come back after a reboot.

## the idea in one paragraph

The GCP VM stays the public front door and the only primary for data. Physical machines (home PCs, old mini PCs) join it over WireGuard with a one-time token Billy makes, and run the services he picks. Machines come and go, and a machine never gets a login on the VM. The VM is called the **hub**, every other machine a **node**. Nothing about the hub is GCP specific except the one firewall rule `pair.sh` creates, so moving to Linode later means "open one UDP port there instead".

## words

| word | meaning |
| --- | --- |
| hub | the VM. WireGuard address `10.66.0.1`. |
| node | a paired machine. Gets one address `10.66.0.N/32`. |
| registry | `/etc/slop-fleet/registry.tsv` on the hub: one line per node. |
| node secret | a random 32 byte key made on the hub at pair time, one per node. Signs every request between fleet and that node. |
| node ops token | a random token made at pair time, one per node. The monitor uses it to read that node's stats. |
| trusted node | a node Billy marked trusted at invite time. Only trusted nodes may run `api` or anything holding write credentials. |
| join token | a one-time token from `pair.sh --invite`: the hub's address, its pinned ssh host key and a throwaway ssh key that can only run `slop-fleet-hub join`. |

## security rules (apply to every PR)

1. **Nodes can't reach each other.** The hub drops forwarded traffic between WireGuard peers (`iptables -I FORWARD -i wg0 -o wg0 -j DROP`). Each peer's `AllowedIPs` on the hub is exactly its own `/32`. A hacked home PC can reach the hub only, and on the hub only the ports listed below.
2. **Nothing new is public.** The only new internet-facing thing is the WireGuard UDP port (51820). fleet, stats agents, node-ctl, replication and Caddy admin listen on the WireGuard address or localhost, never `0.0.0.0`, never behind the public Caddy. The one exception is the restream relay's media port, 8189/udp: via the hub (the default) the hub forwards its public 8189/udp to one trusted node's relay over the tunnel (`slop-fleet-hub relay-forward <node>`); direct, a node publishes it on `RELAY_BIND_IP`, which a home router forwards (docs/relay.md).
3. **Hub ports open to WireGuard peers** (DOCKER-USER chain on the hub, everything else from `wg0` is dropped):
   - `4400/tcp` fleet, every node.
   - `5432/tcp` postgres, trusted nodes only. `slop-fleet-hub grant` is gone, so there is no way to open it to an untrusted node by hand.
   - `6379/tcp` redis, `7880/tcp` video, `8333/tcp` s3: trusted nodes only (redis has no per-user source limits, so reaching it means full access).
4. **Keys are made on the node.** `pair.sh` runs `wg genkey` on the node. Only the public key travels to the hub. WireGuard configs are `0600 root`.
5. **The hub checks what it writes.** Public keys must match `^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$`; names must match `^[a-z0-9][a-z0-9-]{0,30}$` and not be one of `hub all none root admin fleet localhost primary self`. Anything else is refused before it touches `wg0.conf` or the registry.
6. **One writer at a time.** All registry and `wg0` edits happen in `slop-fleet-hub` under `flock /etc/slop-fleet/registry.lock`, so two machines pairing at once can't get the same address.
7. **Nodes get no login on the hub.** gcloud and admin ssh stay on Billy's own computer (`pair.sh --invite`). A node only ever has an ssh key for the `slop-fleet` user on the hub, and that key is forced to one command (see 1). Nothing on the hub calls gcloud.
8. **Never copy `.env`.** A node gets only the secrets for the services it runs (see "secrets").
9. **Installs come from distro packages** (`apt-get install wireguard-tools docker.io docker-compose-v2`, or Homebrew on macOS). No `curl | sh`.
10. **Unpair is immediate.** `pair.sh --unpair` (from the node) and `slop-fleet-hub revoke <name>` (from the hub, for a dead or stolen machine) both: remove the peer live (`wg set wg0 peer <pub> remove`) and from `wg0.conf`, delete the registry line, delete the node secret and ops token, delete its ssh key and any unused invite for that name, drop its firewall grants, drop its replication slot and pg_hba lines, and drop its fleet registrations. Both also ban the node's WireGuard and ssh keys, so those keys can't come back even with a fresh invite; a re-join makes new ones. The freed address goes to a `revoked` list and is never handed out again until `slop-fleet-hub reclaim <ip>` is run on purpose. Neither can take back trust given outside the fleet: if the machine's ssh key was ever added to the hub's GCP project or instance metadata, or given OS Login, remove it there by hand.
11. **Rotation.** `pair.sh --rotate` on the node (or `slop-fleet-hub rotate <name>` on the hub) makes a new node secret and ops token; `node.sh --refresh-secrets` then restarts the node's services with them. Nodes should re-pair (new WireGuard key) every 180 days; `pair.sh --list` flags nodes older than that.

## 1. `scripts/pair.sh` (PR a)

Two halves: Billy invites from his own computer, the new machine joins with the token.

**Invite** (`pair.sh --invite <name> [--trusted] [--replica] [--ttl minutes]`, on a computer with gcloud or ssh to the VM):
1. Uses the gcloud already logged in there (a numbered menu of projects and VMs), or `--ssh user@host` for any other Linux box.
2. Copies `scripts/fleet/hub.sh` to `/usr/local/sbin/slop-fleet-hub` and runs `slop-fleet-hub init --endpoint <public address>` once: installs `wireguard-tools`, makes the hub key, writes `wg0.conf` (address `10.66.0.1/24`, port 51820), enables `wg-quick@wg0`, adds the forward-drop rule, the DOCKER-USER rules and NAT for the monitor (below), and sets up the `slop-fleet` user (no password, no shell login, `authorized_keys` owned by root) with one sudoers line that lets it run `slop-fleet-hub join` and `slop-fleet-hub as-node` and nothing else. Idempotent.
3. The firewall rule is the one GCP change: `gcloud compute firewall-rules create slop-fleet-wg --project <project> --network <the VM's network> --direction INGRESS --allow udp:51820 --target-tags slop-fleet-wg --source-ranges 0.0.0.0/0`, plus `gcloud compute instances add-tags <vm> --zone <zone> --tags slop-fleet-wg` on the VM. `pair.sh` asks before creating it and skips it if it exists.
4. Runs `slop-fleet-hub invite <name>`: makes a throwaway ssh key, adds it to `slop-fleet` as `restrict,command="sudo -n slop-fleet-hub join <id>"` (no shell, no port forwarding, no agent), and prints the token: the hub endpoint, the hub's ssh host key, and that key. `--replica` needs `--trusted`.

**Join** (`pair.sh --join <token>`, on the new machine right after cloning):
1. Checks for `wg`, `docker`, `docker compose`. Missing ones are installed from distro packages (Debian/Ubuntu `apt-get`; macOS `brew install wireguard-tools` plus Docker Desktop, which it asks you to install yourself).
2. Makes the WireGuard key pair and a new ssh key locally. Only the public keys leave the machine.
3. Connects to `slop-fleet@hub` with the throwaway key, checking the pinned host key. The forced command (`join <id>`) uses up the invite first, checks it hasn't expired, that the name and keys aren't banned, then under the lock validates, picks the next free address, adds the peer live and to `wg0.conf`, writes the registry line, makes the node secret and ops token, and swaps the throwaway key for the node's own ssh key, forced to `sudo -n slop-fleet-hub as-node <name>`. It prints `ip`, hub public key, node secret and ops token.
4. Writes `/etc/wireguard/wg-slop.conf` on the node (`PersistentKeepalive = 25`, `AllowedIPs = 10.66.0.1/32` only, so the node never sends anything else into the tunnel), brings it up, and stores the node secret, ops token, its ssh key and the hub's host key in `/etc/slop-node/` (`0700` dir, `0600` files).
5. Checks for and installs `wireguard-tools`, `iptables`, `iproute2`, `iputils-ping`, `procps`, `curl`, `openssh-client`, `python3`, `docker.io` and the compose v2 plugin (and `tcpdump` for debugging) before it uses the token, and stops with the package name when one is still missing. Adds node-side firewall as `wg-quick` PostUp hooks, so it comes back on every boot: only `10.66.0.1` may open connections to published ports on the node's WireGuard address (DOCKER-USER `-m conntrack --ctorigdst <node ip> --ctdir ORIGINAL ! -s 10.66.0.1 -j DROP`). `--ctdir ORIGINAL` matters: the containers' replies carry their docker address as the source, so without it every SYN-ACK to the hub is dropped. The hooks check before inserting, so they never stack. A node paired before this fix runs `sudo ./scripts/pair.sh --firewall` once to rewrite its `wg-slop.conf` hooks and apply them live. The same rules go into `/usr/local/sbin/slop-node-firewall`, run by `slop-node-firewall.service` after docker starts (`PartOf=docker.service`, so again on every docker restart, and on a firewalld reload). Docker keeps `DOCKER-USER` across restarts and the hooks make it themselves when docker isn't up yet, so either boot order works; docker is ordered after `wg-quick@wg-slop` and `net.ipv4.ip_nonlocal_bind=1` lets the published ports bind the tunnel address even before it exists. With ufw on it adds `ufw allow in on wg-slop from 10.66.0.1` (and `route allow`); with firewalld on it puts `wg-slop` in the trusted zone. The slop rules still let only the hub open connections. `--unpair` removes all of it.
6. Starts agent and node-ctl, then the self-check (`pair.sh --check`): the hub runs `as-node probe`, which opens `10.66.0.N:4300` and `:4301` from the hub over the tunnel, and join prints `PASS` or `FAIL` for each with a hint (tunnel down, nothing listening, or the firewall eating the hub's connections). Then it opens the node manager.
7. The trust choice is printed at invite and at join. `--invite` without `--trusted` or `--untrusted` asks; with no terminal (or `--yes`) it warns that the machine joins untrusted and how to trust it. The manager and `node.py` say how to re-pair when a picked service needs trust.

**Afterwards** the node talks to the hub only through `as-node <name>`, which reads one line and does one of: `secrets <service>`, `rotate`, `primary claim|release|show <kind>`, `unpair`, `whoami` (also the hub's image `TAG` and fleet build), `probe` (can the hub open 4300 and 4301 on this node). The name comes from the key, not from the node, so a node can't act as another. That is what `pair.sh --fetch-secrets`, `--rotate`, `--primary` and `--unpair` use.

On GCP with OS Login on, the VM may ignore `authorized_keys` for local users. If `--join` can't log in, turn OS Login off for that VM or set `slop-fleet`'s keys another way; the forced commands are the same either way.

Extras: `pair.sh --list` (installs the current `slop-fleet-hub` on the hub, then machines, address, last handshake, age, services, health, and whether the hub's monitor can reach each node, each with a 3 s timeout), `slop-fleet-hub probe <name>`, `pair.sh --dry-run` (prints every remote command instead of running it), `slop-fleet-hub uninvite <name>` (throw away an unused token).

Monitor reachability: the monitor container's traffic to `10.66.0.N` leaves the hub through `wg0` with a docker source address the node would drop, so `init` adds `iptables -t nat -A POSTROUTING -o wg0 -j MASQUERADE`. `--list` checks it with a request from inside the monitor container.

## 2. node manager (PR b)

`scripts/slop-node` (same as `scripts/node.sh`; runs `scripts/fleet/node.py`, Python curses; plain flags when there is no terminal). Re-runnable anytime. After the tunnel is up, `pair.sh --join` starts the always-on services (`node.sh --start`: `agent`, `agent-docker`, `node-ctl`, `ctl-docker`) and then opens the manager.

- The manager: the tunnel's last handshake, CPU and RAM, the images it runs, what the hub knows about this node (`pair.sh --whoami`: address, trusted, replica, priority and whether that is behind the hub), hub reachability (`pair.sh --check`: agent 4300 and node-ctl 4301 ok or FAIL), containers on an older image tag than the hub's (`h` asks again), and one row per service with its container (`<service>-<node>`), state and health. Keys: `enter` logs, `s` start, `x` stop (drained, like the picker), `r` restart (recreated with fresh variables; on api, chat, events and home a roll, one instance at a time), `i` how many instances, `p` the picker below, `q` quit. `--pick` opens only the picker. Extra instances show as their own rows under the first (`api #2`, container `api-<node>-2`).
- An untrusted node runs only the stats and control services, so it takes no site traffic. To serve `api`, `chat`, `events` and `home` it has to be invited with `--trusted` (there is no way to trust a paired node later, on purpose): `pair.sh --unpair` on it, `pair.sh --invite <name> --trusted` on your computer, `pair.sh --join` again.
- `fleet/node.yml` also points the api's `s3` at the hub (`extra_hosts: s3:${HUB_IP}`, port 8333 is published on `10.66.0.1` for trusted nodes). With `S3_ENDPOINT=off` the api uses `http://s3:8333` and waits for the bucket before it listens, so without it a node's api never opened 4000 and stayed unhealthy while chat, events and home were fine.
- Healthchecks: node-ctl checks its own `/health` on 4301 (it runs the api image, whose built-in check asks 4000 and always failed), and `agent-docker` asks `/_ping` through its own acl. `ctl-docker` has none: its acl doesn't allow `_ping`.
- Images: the node pulls the same images as the VM, `${IMAGES}stream-<x>:${TAG}`, and never builds. `IMAGES` comes from the git remote (`ghcr.io/<owner>/`), `TAG` is the hub's (`TAG=` in the hub's `.env`, from `whoami`, saved as `HUB_TAG` in `node.env`), or this checkout's image commit when the hub doesn't say. Following the hub is what keeps a node from running an older image than the hub because its checkout is behind. `--tag <tag>` pins one in `node.env`, `--tag auto` drops the pin; `--images` works the same.
- Pages: when `api` is picked, the node also runs the one-shot `pages` container (`stream-pages:${TAG}`, `pages-<node>`), which publishes the built site into the node's `pages-data` volume, the one its api reads `/watch/*` from. Without it the node's api answered every `/watch/*` with `503 pages not published yet`. Before this the node had no `IMAGES`, so compose looked for `stream-api:latest` on Docker Hub and nothing started.
- `pair.sh --join` installs the compose plugin under whichever name the distro has (`docker-compose-v2` on Ubuntu, `docker-compose` on Debian) and starts docker. The manager says plainly when docker, compose or the daemon is missing.

- Groups: stateless (`api`, `chat`, `events`, `home`), restream (`relay`), fake streams (`dummy`), stats (`agent`, always on), replicas (`database-replica`, `redis-replica`, added in PR d), primary data (`database`, `redis`, `s3`) hidden unless `--allow-primary`.
- `frontend` stays on the hub: the hub's Caddy is the only front door. Video (`video`, `voice`, `dummy`) stays on the hub too (see 3, video). `node.py` refuses any service outside the groups (`--services frontend` fails with "not a node service"), and `fleet/node.yml` also rebinds the ports of `frontend` (80, 443), `video` (7882/udp) and `voice` (7883/udp) to the node's WireGuard address with `!override`, so even a hand-run `docker compose up frontend` can't publish on `0.0.0.0` (Red Team F18).
- `relay` (the restream relay, `docs/relay.md`) may run on a trusted node, next to `api` on the same machine, since it calls that api. Its whip (8889) and health (9300) ports bind the node's WireGuard address; its media port (8189/udp) binds `RELAY_BIND_IP`. Two modes, kept as `RELAY_MODE` in `node.env`, `m` in the manager flips them:
  - **via the hub** (`--relay-via-hub [ip]`, the default when the router addresses aren't set): `RELAY_BIND_IP` is the node's WireGuard address, so every relay port stays on the tunnel, and ICE advertises the hub's public ipv4 (`HUB_ENDPOINT` from `pair.env` when it is an ip, else the one given) and only that (`WEBRTC_IPS_FROM_INTERFACES=false`). The hub forwards its public 8189/udp to the node (`slop-fleet-hub relay-forward <node>`). `pair.sh --firewall` then also drops udp from port 8189 that isn't leaving through `wg-slop`, so MediaMTX's own checks never reach a streamer from the home address. No router change, and the home ip may change freely.
  - **direct** (`--relay-direct`, or `--relay-public-ip` with `--relay-bind-ip`): `RELAY_BIND_IP` is the lan address the home router forwards to, the only node port off the tunnel, and `pair-test.sh` checks it is exactly that. Both are refused when they are `0.0.0.0`, loopback or a WireGuard address. The manager warns when the machine's public ipv4 isn't `RELAY_PUBLIC_IP` any more, and `--check-ip` does the same for cron (exit 1, a syslog warning).
  When relay isn't picked, both fall back to the node's WireGuard address so compose always has them.
- The stateless services hold the database write password, so they are greyed out on untrusted nodes, and so is `redis-replica`.
- `--allow-primary` asks the hub to hand over the lock (`slop-fleet-hub primary claim <kind> <node>`). The hub holds all three at first, so a node only gets one after `sudo slop-fleet-hub primary release <kind> hub` on the hub. Two holders are impossible: the lock lives on the hub under the registry lock, not in the menu. It is keyed on the holder's WireGuard public key (`@hub` for the hub), not its name, so a node can't take or release the hub's lock by being called `hub`, and a re-paired machine with an old name doesn't inherit a lock.
- Choices are saved in `/etc/slop-node/node.env` (`NODE_SERVICES`). Secrets live next to it in `/etc/slop-node/secrets/<service>.env`, never in it.
- Applies with `docker compose -p stream -f docker-compose.yml -f fleet/node.yml up -d --no-deps <services>` and stops the ones you unticked. `fleet/node.yml` points services at the hub (`database`, `redis`, `video` at `10.66.0.1`) and binds every published port to the node's WireGuard address (`!override`, so nothing is published on `0.0.0.0`): api 4000, chat 4100, events 4101, home 4102, agent 4300. The normal `docker-compose.yml` is unchanged, so `deploy.sh` on the VM behaves exactly as before.
- `fleet/hub.yml` is the hub's side: it publishes postgres 5432, redis 6379, video 7880 and s3 8333 on `10.66.0.1` only. Use it on the hub with `docker compose -f docker-compose.yml -f fleet/hub.yml up -d database redis video s3`. `slop-fleet-hub init` sets `net.ipv4.ip_nonlocal_bind=1` and orders docker after `wg-quick@wg0`, so those ports can't stop the database from starting after a reboot.
- Status (`s` in the menu, or `--status`): tunnel and last handshake, each picked service's state and health, CPU and RAM.
- Stopping: `docker compose stop -t 30`, so requests in flight get 30 s. PR (c) adds "deregister from routing first".
- Instances: `--replicas api=3,chat=2` (1 to 8 each, saved as `REPLICAS` in `node.env`, a service not named keeps its count, relay and dummy stay at 1) runs more than one of api, chat, events and home. Instance 1 keeps its port and name; instance i listens on the tunnel address at 4010+i (api), 4020+i (chat), 4030+i (events), 4040+i (home), as compose service `<svc>-<i>` and container `<svc>-<node>-<i>`. `scripts/fleet/replicas.py` writes those services to `/etc/slop-node/replicas.json`, which every compose call adds as one more `-f`. `--start` applies a new count; a lower one drains and removes the extra instances, highest first.
- Rolls: `--start` rolls an app instance whose image or config changed instead of recreating them all at once, and `--roll [api,chat]` rolls on purpose (the same image is fine). Each instance is drained through fleet (`POST /node/roll`), recreated, waited for, confirmed with fleet (`done`), soaked 5 s, then the next. One that doesn't come back goes back to the image it ran before, `TAG` is pinned to the old tag, and the roll stops. `--no-roll` (with `--start` or `--services`) recreates what changed all at once, as before; `--force` rolls without fleet, on the process's own drain (`DRAIN_GRACE` 7 s). The steps are written to `.roll.json`, which `slop-stats` shows (docs/rolling-deploys.md, the daisy chain).
- `dummy` (the fake streams, `video/src/dummy.rs`) may run on a trusted node, next to `api` and `chat` on the same machine: it goes live through that api (with the `DUMMY_PASSWORD` the api's secrets already carry), talks through that chat, and publishes to the hub's video over the tunnel (`ws://HUB_IP:7880/ws`, a trusted port). The media then goes to the hub's public `PUBLIC_IP:7882/udp` like any browser's. It publishes no ports. `--dummy-streams N` (0 to 20, needed before it starts), `--dummy-text`, `--dummy-resolution` (`240p` .. `1080p` or `WxH`), `--dummy-group` and `--dummy-fps` (5 to 30, default 10 at 720p and up, 15 below) are kept in `node.env`; `d` in the manager asks for them and restarts dummy. Names are `dummy-<group>-mango`, .. so they never clash with the hub's `dummy-mango`; the group defaults to `node<last octet of the tunnel ip>`.
- Flags: `--services api,chat`, `--start`, `--status`, `--pick`, `--stop-all`, `--allow-primary`, `--refresh-secrets`, `--tag`, `--images`, `--replicas`, `--roll`, `--no-roll`, `--force`, `--relay-via-hub`, `--relay-direct`, `--relay-public-ip`, `--relay-bind-ip`, `--dummy-streams`, `--dummy-text`, `--dummy-resolution`, `--dummy-group`, `--dummy-fps`, `--check-ip`, `--dry-run`.

## 3. routing and health (PR c)

`fleet` is a new subcommand of the api image (`api fleet`, `api/src/fleet.rs`), started on the hub from `fleet/hub.yml`. It listens on `10.66.0.1:4400` only and reads `/etc/slop-fleet` read-only (the registry and each node's secret). Only `slop-fleet-hub` writes there.

- **Signed requests.** Nodes call `POST /node/register {"services": [...]}`, `POST /node/deregister`, `POST /node/off`, `POST /node/relay` and `POST /node/hello` (what fleet knows about the node: `{"services": [...], "off": bool}`). Every call carries `x-fleet-node`, `x-fleet-ts`, `x-fleet-nonce` and `x-fleet-sig = hex(HMAC-SHA256(node secret, method \n path \n ts \n nonce \n sha256(body)))` (`api/src/fleet_sign.rs`; `scripts/fleet/node.py` signs the same way). Older than 30 s, a nonce seen in the last 60 s, a wrong signature, or a source address that isn't that node's WireGuard address: refused.
- **What a node may claim.** `api`, `chat`, `events`, `home`, `relay` need a trusted node; `agent` any node. Anything else is refused.
- **Health.** Every 2 s fleet asks each registered service's own health route (`/api/health` for api, `/health` for the rest) on the node's WireGuard address, and the node's agent (`:4300/health` with that node's ops token). A check passes on a 2xx whose JSON doesn't say `"ok": false` or `"pages": false`: api's health reports `pages` (its `index.html` is there), so a node api without the site never gets traffic. Every health answer carries `build`; fleet keeps it per check, and `/routes` shows `agent_build`, `stale` and `stale_builds` for any service whose build isn't fleet's own (the hub's). Down after 3 failures in a row, up after 2 passes. relay is asked on its health port 9300, not its whip port 8889, and Caddy's active check for it gets `port: 9300` too.
- **Routing.** fleet talks to the hub's Caddy over its admin API on a unix socket (`CADDY_ADMIN=unix//run/caddy-admin/admin.sock`, a volume only `frontend` and `fleet` mount; nothing on the network can reach it). Every 5 s, and right after any change (once it has finished its first check round after a start), it reads Caddy's servers, finds each `reverse_proxy` holding a dial fleet could have pushed (a hub service `api:4000`, `chat:4100`, `events:4100`, `home:4100`, `relay:8889` or one of its extra instances `api-2:4000`, or a paired node's address on one of its service ports), sets its upstreams to the best tier (below), and sends the whole servers object back in one `PATCH` with `If-Match`, so one change is one reload. It also sets Caddy's own active (`health_uri`, every 5 s) and passive (`fail_duration 30s`, 3 fails) checks there, `least_conn` and a 1 s dial timeout, so Caddy keeps routing around a dead instance while fleet is down. `handle_errors` is never touched.
- **Tiers: the hub first until a node is promoted, then nodes first.** A new node is `200`, behind the hub, so a node that just joined (maybe on an older image, maybe not fully set up) never takes traffic ahead of the hub by itself. Once it's promoted (`priority <name> ahead`, 10, or `first`, 1) its healthy instances get the traffic. Every healthy instance with one priority is a tier (the hub's instances are `100`, two machines at `ahead` share one), and only the best tier with a healthy instance is pushed, spread with `least_conn` (each instance's open requests and websockets). fleet checks the hub's own instances too, so a node behind the hub takes traffic when the hub's api fails fleet's checks. When nothing is healthy the route goes back to the hub's dial alone. A node may run more than one instance of api, chat, events and home (docs/rolling-deploys.md, replicas): it registers `{"services": [...], "replicas": {"api": 3}}` and each instance is checked on its own port.
- **Priority** is column 7 of the registry and only `slop-fleet-hub` writes it: `sudo slop-fleet-hub priority <name>` shows it, `sudo slop-fleet-hub priority <name> <1-999|first|ahead|default|backup>` sets it (`first` = 1, `ahead` = 10, `default` and `backup` = 200). A registry line without column 7 counts as 200. `100` is the hub's and is refused. Equal priorities keep registry order. Anything above 100 sits behind the hub and only gets traffic when the hub is down too. fleet picks a change up on its next check (2 s).
- **No `--resume`.** Caddy keeps what fleet pushed while it runs. When Caddy restarts or `deploy.sh` reloads the Caddyfile, Caddy goes back to hub-only upstreams, and fleet puts the nodes back within 5 s. Resuming a saved config instead would let an old config override a deploy.
- **Staying registered.** `node.sh` writes what it registers to `/etc/slop-node/wanted/registration.json` (0600; `--stop-all` deletes it). node-ctl mounts that directory read-only, and with the node secret it already holds asks fleet every 10 s what it knows (`/node/hello`), registering again at once when that differs from the file and every 60 s anyway. fleet keeps its state in the `fleet-state` volume and logs loudly when it can't write it (`/routes` says `"saving"`).
- **Graceful drain.** `node.sh` deregisters first (fleet drops the node from Caddy right away), waits 30 s for requests in flight, then stops the containers. `node.sh --stop-all` sends `/node/off`, which makes the node `offline-expected` instead of `unreachable`. A roll or a lower count drains one instance at a time instead, and the process drains itself on SIGTERM too: its health says `draining` (503), it keeps serving for `DRAIN_GRACE` (5 s), then closes its websockets with 1001.
- **chat and events.** fleet only routes them to nodes with `FLEET_SCALE_REALTIME=1`, and it stays off by default. The fan-out goes through redis (a room's lines are a redis stream, events one more), and what was per process is shared now: a room's viewer count and the chat send bucket live in redis (docs/rolling-deploys.md, A8 and A9). `roll-test.sh` runs two chat instances through a roll. To turn it on, once `roll-test.sh` has passed on linux and the hub runs this build: `FLEET_SCALE_REALTIME=1` in the hub's `.env`, `docker compose up -d fleet`, then on the node `sudo ./scripts/slop-node --services api,chat,events --start` (and `--replicas chat=2,events=2` for more than one). To turn it off: remove the line and `docker compose up -d fleet`; within 5 s the hub's chat and events take it all back. The flag is about nodes only: the hub's own `CHAT_REPLICAS` and `EVENTS_REPLICAS` are routed either way.
- **Video room pins.** `POST /pin {"room": ...}` (needs the hub's `OPS_TOKEN`) keeps `fleet:room:<id>:relay` in redis for 30 s and picks the relay node with the most spare upload (`upload_bps - forwarded_bps` from its signed `/node/relay` reports), not the lowest CPU. Nothing calls it yet: the video SFU stays on the hub by default. Home relays would either hand out the home IP in ICE (viewers learn where Billy lives) or hairpin media through the hub (an extra hop plus GCP egress). Turning them on is a separate, opt-in change.
- `GET /routes` (hub `OPS_TOKEN`) shows every node, its state, its checks and the upstreams fleet wants, and the hub's own checks.
- **Rolls.** `POST /node/roll` (signed) and `POST /hub/roll` (`OPS_TOKEN`) drain one instance at a time for a rolling restart: `{"roll","service","i","k","n","phase"}`, phase `restarting` or `removing` (a drain, with a 180 s lease) and `done` or `rolled-back` (fleet probes the instance twice, at most 15 s, and puts it back). A malformed body is a 400; an instance the machine didn't register, a second drain of one service, or a drain that would leave no healthy instance is a 409. `GET /rolls` (`TARGETS_TOKEN` or `OPS_TOKEN`) shows the active rolls, the last 200 events and the leases; `POST /hub/kick` pushes caddy now; `POST /hub/replicas` sets the hub's count of one service until fleet restarts, for `deploy.sh`'s surge (docs/rolling-deploys.md, the daisy chain).

On the hub, add `COMPOSE_FILE=docker-compose.yml:fleet/hub.yml` to `.env` so `deploy.sh` and every `docker compose` keep `fleet` and the Caddy socket. `deploy.sh` keeps lines it doesn't own.

`test/fleet/fleet-test.sh` runs `api fleet` against a real Caddy (a container on the host network) and a fake node, and checks the signing rules, the 3-down/2-up checks, that traffic really lands on the node, that deregister and off drop it at once, and the routing order: a new node sits behind the hub, a promoted one takes the traffic ahead of a fake hub, an api reporting `pages: false` is taken out, `/routes` flags a node on another build, the hub answers while the node fails its checks or after it is killed, a `backup` priority puts the node behind the hub and priority 1 puts it back, three instances share the traffic, and the roll endpoints refuse and accept what they should: `cargo build -p api && ENGINE="sudo podman" ./test/fleet/fleet-test.sh`. `test/fleet/roll-test.sh` runs a whole roll with real processes: `cargo build -p api && ENGINE="sudo podman" ./test/fleet/roll-test.sh`.

### which machine

- Every node container is named `<service>-<node name>` (`api-pc1`, `agent-pc1`, `node-ctl-pc1`, ...), so two machines never show the same name in stats or the fleet page.
- The hub keeps its current names (`api`, `chat`, `frontend`, ...). `deploy.sh` checks containers by those names (`container_state frontend`), the monitor's `HEALTH_FROM`/`TIMINGS_FROM` and the Restarter point at them, so renaming the hub's containers would break deploys and the monitor. The machine column says `hub` for them instead.
- `MACHINE_NAME` is the node name on a node (from `fleet/node.yml`) and `hub` on the hub (the default). api, chat, events and home answer every request with `X-Served-By: <machine>`, and their log lines carry it (`[<time> INFO  pc1 api::...]`). The header is public on purpose, so anyone can see which machine served a request: node names show up in it, so pick names you don't mind being public.
- Client errors the api stores carry the machine that took them (`client_errors.machine`), fault rows carry it too, and the monitor tags each event, fault and error with the machine it was read from. The stats page shows a machine column in the fault groups, the all-faults list, the errors table and the events list.

## 4. read replicas (PR d)

Replicas are for trusted nodes only, and only ones Billy allowed one: `pair.sh --invite <name> --trusted --replica`, or `sudo slop-fleet-hub replica allow <name>` on the hub for a trusted node already paired (`replica deny` takes it back and drops the replica). A physical replica is a full copy of the database, including `pg_authid` and every account's argon2 hash, so anyone with the node's disk can try to crack them offline. `replica add` refuses any other node. A future option for untrusted nodes is logical replication of just the public tables (a publication without accounts or sessions); it is not built.

Turn it on: on an allowed node, `./scripts/node.sh` and tick `database-replica` or `redis-replica` (trusted only). `node.sh` fetches the replica login over ssh, the hub opens 5432 to that node, and the container copies the database once and then streams. If the same node also runs `api`, that api starts reading public profiles from it. `sudo slop-fleet-hub replica list` on the hub shows each replica's slot, whether it is connected, how much WAL it holds back and its lag.

Postgres, on the hub (`slop-fleet-hub replica add|remove|gc|list`, also run by `secrets <node> database-replica` and by `remove`/`revoke`):
- A `replicator_<node>` role per node with `REPLICATION` only (not superuser), its own random password stored `0600` in `/etc/slop-fleet/nodes/<node>/replica_password`.
- `pg_hba`: `include_dir fleet_hba.d` at the top of the hub's `pg_hba.conf`, one file per node with `hostssl replication replicator_<node> <ip>/32 scram-sha-256` and a reject line for any other replication login from that address.
- TLS: `slop-fleet-hub` makes a self-signed cert inside the database volume the first time and turns `ssl` on. The node connects with `sslmode=require` (encrypted, not pinned; WireGuard already authenticates both ends). Plain-text replication is refused.
- One physical slot `fleet_<node>` per node, `max_slot_wal_keep_size = 1GB` (the VM's disk is at 76%). The slot is dropped on unpair/revoke, and by `slop-fleet-hub replica gc` (cron, every 15 min) once it has been unused for 6 h. `pg_basebackup` is rate-limited (`--max-rate=20M`) so a copy can't saturate the VM link.
- After a slot was dropped, the node's copy is too old to catch up: untick `database-replica`, run `docker volume rm stream_replica-data` on the node, tick it again.

The api (`api/src/replica.rs`):
- `DATABASE_REPLICA_URL` turns it on; `node.sh` sets it only when the same node runs `database-replica`. Pool of 4, 1 s acquire timeout.
- Reads move to the replica route by route, opt-in only, never by SQL verb. The only route so far: the public streamer profile (`GET /api/streamers/:name`). These always stay on the primary: login, sessions, bans, permissions, `ADMIN_NAMES`, moderation, DMs, group access, payments, destinations, stream keys, anything in a transaction. A stale replica must never honour a revoked session or a ban.
- Health: every 2 s the api checks the replica is `streaming` and at most 2 s behind (0 when everything received is replayed). Otherwise it leaves the pool until it is healthy again.
- Read-your-writes: after a successful write request, the api stores the primary's `pg_current_wal_lsn()` in redis for 10 s, keyed by a hash of the login cookie (or the address when logged out). A replica read for that person only happens if `pg_last_wal_replay_lsn()` is at or past it.
- Any replica error or timeout falls back to the primary and keeps reads off the replica for 30 s. A replica outage never breaks a page.
- A replica only helps an `api` on the same machine (each query over home internet is 20-60 ms). The hub's api keeps reading its local primary. Measure p50/p95 before and after; don't assume a win.

Redis:
- `redis-replica` is opt-in, trusted nodes only (redis has no per-user limits), no persistence, read-only. Fetching its secrets sets `repl-backlog-size 64mb` on the hub so a flaky link doesn't force full resyncs (lost on a hub redis restart; fetch again). Nothing reads from it yet: it is a warm copy. Rate limits, presence, `relay:*` and pub/sub must never read from a replica.

`test/fleet/replica-test.sh` runs a hub postgres and a node replica in containers, using the real `slop-fleet-hub` and the real `database-replica` command from `fleet/node.yml`, and checks: role rights, slot, TLS, streaming, read-only, the api's own health and read-your-writes queries, that an untrusted or not-allowed node gets no replica, that the old `stream`/`stream` login is gone, that plain-text replication is refused, and that remove drops the slot, role, grant and pg_hba file. `ENGINE="sudo podman" ./test/fleet/replica-test.sh`.

## 5. fleet, node-agent and node-ctl (PR e)

**fleet** runs on the hub (`api fleet`, same image as the api), bound to `10.66.0.1:4400` only.
- Owns: services each node runs, health state, Caddy pushes, room pins, the primary lock, the stats target list, the shell audit log. Reads the registry file read-only; only `slop-fleet-hub` writes it.
- Node states: `online`, `offline-expected` (Billy switched it off with `node.sh --stop-all`), `unreachable`.

**node-agent** is two containers on every node:
- `agent`: the existing stats agent (same image, `command: ["agent"]`, port 4300, `/health` and `/api/metrics`, bearer token = that node's ops token). Read only, `GET` only. Published on the node's WireGuard address only. It talks to Docker through `agent-docker`, a small haproxy (`fleet/agent-docker.cfg`) that passes only `GET` on `/_ping`, `/version`, `/containers/json` and `/containers/<id>/json|stats`, not the raw socket: a `:ro` mount does not make the socket read-only. If the host's disk or network numbers can't be read, the agent falls back to `/` and its own network view and says why in `problems`.
- `node-ctl`: web shell and start/stop/restart. Port 4301 on the node's WireGuard address only, plus the node firewall rule so it accepts only `10.66.0.1`. Every request must carry `x-fleet-ts`, `x-fleet-nonce` and `x-fleet-sig = hex(HMAC-SHA256(node secret, method \n path \n ts \n nonce \n sha256(body)))`. Requests older than 30 s, or with a nonce seen in the last 60 s, are refused. The source IP is a second check, never the only one.
- node-ctl talks to Docker through its own haproxy, `ctl-docker` (`fleet/ctl-docker.cfg`), that allows only container list and inspect, start/stop/restart, and exec create/start/resize/inspect. node-ctl itself further allows only: list, start, stop, restart, exec create/start/resize, and only on containers whose `com.docker.compose.project` label is `stream`. No create, run, image pull, privileged, or bind mounts. Exec runs `/bin/sh` as the container's own user.
- A shell only opens in the app services (`api`, `chat`, `events`, `home`, by their compose service label), and never in a container that mounts the docker socket. `agent-docker` and `ctl-docker` mount it, so a shell there would be root on the node; node-ctl refuses any action on a socket holder, whatever its labels say, and the fleet page only shows the shell button where node-ctl says one is allowed (Red Team F17).
- Both containers and both proxies: `read_only`, `cap_drop: ALL`, `no-new-privileges`, non-root where the image allows (the proxies run as root to open the socket).
- What is left: exec runs a shell in a `stream` container, so whoever gets node-ctl's secret and the WireGuard address can run commands in that node's app containers. The proxies stop it from reaching the host (no create, no new mounts; node-ctl builds the exec request itself, never privileged). On macOS (Docker Desktop) the source address check doesn't work, so set `CTL_CHECK_SOURCE=0` there and rely on the signature.

**Admin login** (fleet UI):
- Reuses the api's account code: the name must be in `ADMIN_NAMES`, the password is checked against the same argon2id hash as the site login.
- TOTP 2FA is required to log in at all (`docker compose exec fleet api fleet-totp <name>` on the hub prints the setup link; each code works once).
- Session cookie `HttpOnly; SameSite=Strict`, 30 min idle timeout, 12 h max. It isn't `Secure` because fleet is plain http on the WireGuard address; the tunnel is the encryption. Sessions live in fleet's memory, so restarting fleet logs everyone out. CSRF token (`x-fleet-csrf`) on every state-changing request, and the `Host` and `Origin` must be fleet's own (`FLEET_HOSTS`, `FLEET_ORIGINS`), so a DNS-rebinding page can't talk to it. Login is rate-limited: 5 tries per 15 minutes per name and per address, then a 15 minute lockout.
- The web shell websocket checks `Origin` against fleet's own address, needs the session on the upgrade, and takes a one-time exec ticket (60 s) from a CSRF-protected POST. 10 min idle timeout. When the socket drops, fleet tells node-ctl to kill the exec.
- Container names and ids are escaped in the UI (React does this; nothing goes through `innerHTML`).

**Audit log:** fleet records every exec session (who, when, machine, container, start, end) and the full raw input stream, asciinema style, in a Postgres table `fleet_audit` on the hub (migration `0030`). Triggers refuse every `UPDATE`, `DELETE` and `TRUNCATE`, so rows can only be added. Logins, failed logins and actions go there too. If a row can't be written, the action or keystroke is refused (fails closed). Not split into lines on the client. Nothing from it goes to the stats stack.

**UI**: a `/fleet` page in the normal frontend build, served only by fleet itself (fleet mounts the built pages read-only). On the public site the page shows "fleet is only reachable over wireguard". Machine list (online state, CPU, RAM, last seen), per machine containers (CPU, memory, network, status, restarts), start/stop/restart, and a web shell (xterm.js, loaded only on that page). Follows the site UI rules.

## 6. stats integration (PR e)

- Pull, not push: the monitor polls each node's `agent` every 15 s, same as today.
- A node's status card: up and down come from its agent. The overview (release, build, env, api up) comes from that node's own `GET /api/health` on `http://<node ip>:4000`, the same address fleet routes to, no token. Video, live, postgres, redis and debug db are the hub's (the node's api uses them over the tunnel), so the card marks them `· hub`. A node's error reports land in the hub's debug db, so its card shows the hub's rows with its machine name instead of asking the node. A box with only an agent shows `n/a`.
- `machine` label = the node's registry name (stable, picked at pair time). Never the WireGuard address. `service` = the container's `com.docker.compose.service` label.
- Target discovery: new `STATS_TARGETS_URL=http://10.66.0.1:4400/stats-targets`, re-read every 30 s. It returns `[{name, url, token, state, ip, priority, trusted}]`; the last three are for the stats page's machines view, and a monitor reading an older fleet without them shows them as unknown. Static `STATS_TARGETS` stays and keeps working (`test-machine`, `relay`).
- The token: `STATS_TARGETS_TOKEN` in `.env` (the containers see it as `TARGETS_TOKEN`, next to `TARGETS_URL`). fleet's `/stats-targets` and the monitor both need it, and both refuse it when it is empty or the same as `OPS_TOKEN`, because the list hands out every node's ops token. Make one with `openssl rand -hex 24`. `/stats-targets` is only on the WireGuard address.
- What the monitor accepts from the list: names `[a-z0-9-]`, and urls that are exactly `http://<ipv4 in STATS_FLEET_NET>:4300` (default `10.66.0.0/16`; no https, login, path or query). It polls them without following redirects, so a bad list can't point it at the metadata server or another internal service. Each dropped row (bad url, a name already in `STATS_TARGETS`, past the cap of 20) is logged once per name.
- A list that can't be read is an error, not an empty fleet: fleet answers 503 when the registry can't be read, and the monitor keeps its last list. A machine only leaves after it is missing from 3 lists in a row (about 90 s), so one empty or short answer drops nobody. When it does leave, its uptime, events, metrics and fault history go with it.
- The last list, tokens included, is kept in `fleet-targets.json` in the monitor's data volume, `0600`, replaced whole on each change.
- A node that is `offline-expected` is drawn grey instead of red. So is a newly paired one fleet still calls `unknown`, until fleet has seen it online once, so pairing doesn't page anyone.
- Back up the monitor data volume (`monitor-data`) before any monitor change is deployed.
- Fix: on the relay VM, host disk and network come back null. The agent now falls back to `/` for disk and to the container's own `/proc/net/dev` view when the host's isn't readable, and says why in `problems`.
- macOS nodes: Docker Desktop runs containers in a Linux VM, so the agent's `/proc` is that VM's. Its host numbers (CPU, RAM, disk, network) are the docker vm's, not the Mac's; read them as "docker vm".
- The stats page stays behind the existing stats login. Its password never grants the shell. A plain link from stats to fleet is fine.

## secrets

| who | gets | how |
| --- | --- | --- |
| every node | node secret, ops token | printed by `slop-fleet-hub join` over the join ssh channel, stored `0600` in `/etc/slop-node/` |
| trusted node running `api`, `chat`, `events` or `home` | only that service's variables from the hub's `.env` (an allowlist per service in `slop-fleet-hub secrets`), plus its own ops token in place of the hub's | `node.sh` runs `pair.sh --fetch-secrets <service>` |
| trusted node running `relay` | `RELAY_SECRET` and `PUBLIC_URL` only | the same, `--fetch-secrets relay` |
| trusted node allowed a replica | its own `replicator_<node>` login and slot name | `node.sh` runs `pair.sh --fetch-secrets database-replica`, which creates them on the hub |

Secrets are fetched over the node's own forced-command ssh key (`as-node <name> secrets <service>`), not from fleet: nothing reachable over WireGuard hands out database credentials. Files land in `/etc/slop-node/secrets/<service>.env`, `0600`, outside the repo and outside `node.env`. `node.sh --refresh-secrets` fetches again after a rotation. A node running `api` is as trusted as the VM: it holds the primary's write credentials.

Trusted nodes reach postgres, redis, video and s3 on the hub (`5432 6379 7880 8333`); untrusted nodes reach only fleet (`4400`).

### database password (fresh start checklist)

The compose files no longer default the postgres password to `stream`. `POSTGRES_PASSWORD` lives in `.env`:
- New install: `deploy.sh` makes a random 48 character password the first time and writes it to `.env` before the database starts.
- Old install still on `stream`: the same `deploy.sh` run changes the role's password in the running database (`ALTER ROLE stream`) first, then writes `.env`. If that fails, `.env` is left alone and deploy stops.
- Kept database volume but no database container (it was removed): `deploy.sh` can't change it for you. Start the old one, or run `ALTER ROLE stream PASSWORD '<the value in .env>'` by hand.
- By hand without `deploy.sh`: set `POSTGRES_PASSWORD` in `.env` before the first `docker compose up`. The api refuses to start without `DATABASE_URL`.
- Nodes get it only with `pair.sh --fetch-secrets` for `api`, `chat`, `events` or `home`, and only when trusted.

## cost

Billy's credit: auto-shutdown at $250, about $55 spent. The only GCP resource added is one firewall rule (free). The cost is egress: anything leaving the VM for a home node is billed as internet egress (about $0.12/GB in North America for the first TB).

| node runs | VM → node per month | about |
| --- | --- | --- |
| stats only (agent + node-ctl, polled every 15 s) | ~1 GB | $0.12 |
| postgres replica (current write rate, plus one rebuild) | 5–15 GB | $0.60–$1.80 |
| api / chat / events behind the hub's Caddy | the replies to every request it serves, roughly its share of site traffic | depends on traffic |
| video relay through the hub | every viewer's stream, twice | expensive: keep the SFU on the VM |

There is no cap or alarm in the code. `pair.sh --list` shows each node's WireGuard transfer, and the GCP billing page is the real number. Keep big things (video, replica rebuilds) off home nodes unless you mean it.

## failure modes

| what happens | what you see |
| --- | --- |
| tunnel up, service hung | its `/health` fails, fleet and Caddy drop it after 3 checks |
| home node loses power mid-write | nothing lost: writes only go to the primary on the hub |
| VM reboots | `wg-quick@wg0` comes back before docker, nodes reconnect (keepalive 25 s), Caddy starts hub-only, fleet reloads its state from `fleet-state` (`/state/fleet.json`) and puts healthy nodes back after its first check round |
| fleet restarts or loses its state | it doesn't touch Caddy until one check round is done, and Caddy keeps what it had. a lost or unreadable `fleet.json` is logged (an unreadable one is kept as `fleet.json.bad`), and each node's node-ctl sends its registration again within about 10 s (it asks `POST /node/hello` every 10 s and re-sends every 60 s). the relay route stays on the `relay-forward` node the whole time (docs/rolling-deploys.md, A0) |
| fleet crashes | routing keeps working on Caddy's own health checks; no new registrations until it's back |
| fleet is down when a roll starts | `slop-node --roll` and `deploy.sh api` stop before anything restarts. `--force` (node) or `ROLL=off` (hub) restart without it |
| an instance doesn't come back during a roll | it goes back to the image it ran before and the roll stops; the other instances never left the old image |
| a node dies mid-roll | its drain lease runs out after 180 s and health decides from then on; `slop-node --start` finishes the roll later |
| replica far behind or rebuilding | leaves the read pool past 2 s lag; api reads the primary |
| replica node gone for 6 h | `slop-fleet-hub replica gc` drops its slot so WAL can't fill the VM disk; the 1 GB cap protects it before that |
| node's secrets rotated | node gets a 401, re-fetches, carries on |
| home IP changes | WireGuard follows it, keepalive keeps NAT open |
| two machines pair at once | the registry lock hands out different addresses |
| someone tries a second primary | fleet refuses it |
| stolen node | `pair.sh --revoke <name>` (or `slop-fleet-hub revoke <name>` on the hub) cuts it off without the node and bans its keys. It can't undo trust added outside the fleet: if that machine's ssh key was ever put in the hub's GCP project or instance metadata or given OS Login, remove it there by hand (Red Team F14) |
| join token leaked | it works once and for 60 minutes; `slop-fleet-hub uninvite <name>` kills it sooner |

## PRs

Built as five stacked branches (`fleet-a-pair`, `fleet-b-node`, `fleet-c-routing`, `fleet-d-replicas`, `fleet-e-fleet`) and shipped as one PR from the `fleet` branch, which merges them in that order.

| part | what |
| --- | --- |
| (a) | `pair.sh`, `slop-fleet-hub`, WireGuard, invite and join, local hub+node test |
| (b) | `node.sh` menu, `fleet/node.yml` and `fleet/hub.yml`, secrets allowlist, primary lock |
| (c) | `api fleet`: signed registration, health with hysteresis, Caddy admin push, room pins |
| (d) | read replicas: replicator role, slots, replica pool, read-your-writes, breaker |
| (e) | fleet UI and admin login, node-ctl, socket proxies, audit log, stats targets, monitor changes, agent fix |

Red Team's acceptance tests and where they run:

| check | test |
| --- | --- |
| a peer can't reach another peer's agent or node-ctl port | `pair-test.sh` isolation |
| a forged or replayed node-ctl request is refused | `ctl-test.sh` |
| a non-allowlisted container or a create call is refused | `ctl-test.sh` |
| an unpaired or revoked machine is gone from `wg show` and the registry right away | `pair-test.sh` |
| fleet and the nodes' ports only bind the WireGuard addresses | `pair-test.sh` published ports |
| F13: no postgres for untrusted nodes, no `stream`/`stream` login | `pair-test.sh`, `replica-test.sh`, `dbpass-test.sh` |
| F14: nodes get no login on the hub, tokens work once, revoked nodes stay out | `pair-test.sh` |
| F15: replicas only on trusted, allowed nodes | `pair-test.sh`, `replica-test.sh` |
| F16: reserved names, the lock follows the key | `pair-test.sh` |
| F17: no shell in the docker socket proxies or any container holding the socket | `ctl-test.sh`, `admin-test.sh` |
| F18: no `frontend`/`video`/`voice` on a node, `dummy` only on a trusted one with a count and no ports, `relay` only on a trusted one with its media port on `RELAY_BIND_IP` alone (the tunnel address via the hub), no node port on `0.0.0.0`, the hub forwards 8189/udp only to a trusted node | `pair-test.sh` published ports and relay media through the hub, `node-test.sh` relay |
| a new node waits behind the hub until promoted, promoted nodes take traffic before the hub, the hub takes over when they fail, an api without pages gets none, older builds are flagged | `fleet-test.sh` |
| a roll restarts one instance at a time with no failed request, and a bad image goes back | `roll-test.sh`, `node-test.sh`, `deploy-roll-test.sh` |
