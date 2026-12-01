# Relay (restream to Twitch, Kick, YouTube, custom RTMP)

The relay takes one extra WebRTC (WHIP) publish from the go live page and pushes it to every destination the streamer has switched on. It runs next to the video service but shares nothing with it: if the relay dies, the stream on nodentity keeps going and only the copies stop.

## How a stream flows

1. The go live page goes live on the video service as before.
2. If at least one destination is on and the api has `RELAY_URL` and `RELAY_SECRET`, the page asks `POST /api/relay/start` for a publish grant. The api checks the session is the streamer's own verified one, stores a 10 minute token in redis, sets the Twitch/Kick titles and binds a YouTube broadcast, and answers with the WHIP url `${RELAY_URL}/<session>/whip`.
3. The page draws the scene (camera, screens, images, avatar) into a 1920x1080 canvas at 30 fps (1280x720 on phones and machines with fewer than 8 cores), mixes the sound, and publishes it over a second `RTCPeerConnection`: H.264 only, about 4.5 Mbps, keyframe every 2 s.
4. MediaMTX inside the relay asks the relay's auth hook, which asks the api (`POST /internal/relay/auth`, `x-relay-secret`). Nothing else may publish, and reads are allowed only from localhost over RTSP.
5. For each target from `GET /internal/relay/targets` the relay runs `ffmpeg -c:v copy -c:a aac -b:a 160k -f flv <rtmps url>`, restarting a failed one after 1, 2, 4, 8, 16, then 30 s, and fetching a fresh key every third failure. Keys are scrubbed from every log line and status message.
6. Each egress reports `connecting`, `live` (repeated every 15 s) or `error: ...` to `POST /internal/relay/status`. The destinations rail polls `/api/destinations` every 3 s while restreaming and shows it per row. A status not repeated within 40 s disappears.
7. Stop on the page drops the grant (`POST /api/relay/stop`) and completes the YouTube broadcast.

`/internal/relay/*` is outside `/api`, so Caddy never serves it; only containers on the compose network reach it.

## Straight from the desktop app

In the desktop app, going live sends the stream to each destination from the streamer's own machine instead of through the relay. This is the setting **send to destinations from this app** under settings, this app, advanced, which is on by default there and is not shown on the web.

1. The page asks `POST /api/relay/direct` (the same checks as `/api/relay/start`). It sets titles and binds YouTube as usual and answers with the streamer's own targets (url and key, `Cache-Control: no-store`).
2. The same scene canvas is encoded in the page with WebCodecs: H.264 Constrained Baseline at 4.5 Mbps with a keyframe every 2 s, and AAC-LC 160 kbps at 48 kHz stereo from the mixed sound.
3. Each encoded frame goes to the native shell (`restream_direct_packet`, raw bytes). The shell's `rtmp.rs` publishes one RTMP or RTMPS connection per destination, checking certificates against the webpki roots. Each connection restarts on its own with the same 1 to 30 s backoff, and keys never appear in a status.
4. The rail reads `restream_direct_status` every second, so rows show `live`, `connecting` or `error: ...` exactly as with the relay.

The page falls back to the relay (when the relay is set up) if the app is too old to have the `restream_direct_*` commands, if the webview cannot encode H.264 and AAC (WebKit added AAC encoding in Safari 26, which macOS Sonoma and newer can install), or if the native side fails.

It costs the streamer's machine one H.264 encode plus one upload per destination, about 4.7 Mbps each.

## Off by default

Nothing changes until both are set on the api:

| env | where | what |
| --- | --- | --- |
| `RELAY_URL` | api | public base of the relay's WHIP, e.g. `https://relay.nodentity.xyz` |
| `RELAY_SECRET` | api and relay | at least 16 characters, the same on both, e.g. `openssl rand -hex 32` |
| `RESTREAM_DIRECT` | api | `1` lets the desktop app fetch its targets and send straight to them; it needs no relay |
| `RELAY_PUBLIC_IP` | relay | public ipv4 that ICE should advertise (falls back to `PUBLIC_IP`) |
| `RELAY_API_URL` | relay | only when the relay runs on another machine: a private address of the prod api, since the public site does not serve `/internal/relay/*`. A fleet node ignores it and uses its own api |
| `RELAY_UPSTREAM` | frontend | where the hub's caddy sends `relay.nodentity.xyz`. Unset: `relay:8889`, routed by fleet to a node's relay first |
| `RELAY_PUBLIC_IP`, `RELAY_BIND_IP` | node | on a fleet node: via the hub, the hub's public ip and the node's tunnel address (`slop-node --relay-via-hub`); direct, set with `--relay-public-ip` and `--relay-bind-ip`. Kept in `/etc/slop-node/node.env` |
| `WEBRTC_IPS_FROM_INTERFACES` | relay | `false` offers only `PUBLIC_IP` in ICE, not the container's own addresses. A node via the hub sets it; unset is `true`, as before |

The relay service is in the `relay` compose profile, so `scripts/deploy.sh` never builds or starts it.

## Measured cost

On the box (8 vCPU Xeon), one 1920x1080 30 fps stream at about 4.5 Mbps:

- MediaMTX ingest: about 2.3% of one core per streamer.
- ffmpeg per destination (video copied, Opus to AAC): about 6% of one core.
- Bandwidth: about 4.7 Mbps in per streamer, and about 4.7 Mbps out per destination.

So one streamer going to Twitch, Kick and YouTube costs about 0.2 of a core and about 19 Mbps of traffic. Ten such streamers is about 2 cores and 190 Mbps sustained.

## Where to run it

**Recommended: a separate small box** (a Hetzner CPX21 or CPX31, or a GCP e2-standard-2) running only the relay. Its egress bill and CPU never compete with the video service, a restream spike cannot slow anyone's viewers, and it can be restarted or resized on its own.

Steps (each needs Billy's OK):

1. Create the box, open TCP 443 and UDP 8189 to the world, and nothing else but SSH.
2. DNS: an `A` record `relay.nodentity.xyz` pointing at it (DNS only, not proxied by Cloudflare, since WHIP needs the UDP port on the same address).
3. On the box, clone the repo, write `.env` with `RELAY_SECRET`, `RELAY_PUBLIC_IP=<its ip>`, `PUBLIC_URL=https://nodentity.xyz` and `RELAY_API_URL=<the prod api reached privately>`, then `docker compose --profile relay up -d --build relay`.
4. Put Caddy in front for TLS on 443:

   ```
   relay.nodentity.xyz {
   	reverse_proxy 127.0.0.1:8889
   }
   ```

   and publish `8889` to localhost only in that box's compose override.
5. On prod: the internal relay routes must be reachable from the relay box only, e.g. a WireGuard or VPC link, or a Caddy site on prod that serves `/internal/relay/*` only to the relay box's ip.
6. On prod `.env`: `RELAY_URL=https://relay.nodentity.xyz` and the same `RELAY_SECRET`, then restart the api.

**Alternative: a trusted fleet node (the home machine).** No VM of its own: the relay runs on a paired machine at home and every ffmpeg push leaves from the home upload. The whip requests go through the hub's caddy, so the home needs no tls, no port 443 and no dns of its own. The media comes in one of two ways.

**Via the hub (the default, no router port forward).** The streamer's media goes to the hub's public ip and the hub passes it to the node over WireGuard:

```
browser --whip https--> cloudflare --> hub caddy relay.nodentity.xyz --wg--> node 10.66.0.x:8889
browser --ice udp----> 35.255.232.228:8189 --dnat, snat 10.66.0.1, wg0--> node 10.66.0.x:8189 --> mediamtx
node ffmpeg --rtmps, home upload--> twitch, kick, youtube
```

- `slop-fleet-hub relay-forward <node>` (trusted nodes only) writes the node's name to `/etc/slop-fleet/relay-forward` and adds three rules: `nat SLOP-FLEET-RELAY` (from `PREROUTING`) DNATs udp 8189 arriving on any interface but `wg0` for a local address to `<node ip>:8189`; `nat SLOP-FLEET-RELAY-POST` (from `POSTROUTING`) SNATs it to `10.66.0.1`, so the node answers into the tunnel (its WireGuard peer only accepts the hub's address anyway) and the hub's conntrack turns the answers back into `35.255.232.228:8189`; `filter SLOP-FLEET-RELAY` (first in `FORWARD`, ahead of Docker's chains) accepts the forwarded packets and their replies. `slop-fleet-hub firewall` re-applies them from that file, and wg-quick runs it on every up (`PostUp`), so they survive a reboot like the `SLOP-FLEET-*` rules; `firewall-down` takes them away without forgetting the node. `relay-forward` alone shows the holder and `live=yes|no`; `relay-forward off` drops the file, the rules and the chains; removing or revoking the node does too. Running it again never adds a rule twice.
- Kernel DNAT rather than a udp proxy container: WebRTC keeps one 5-tuple per streamer and ICE consent checks run on it, which conntrack keeps for free; a userspace proxy would need a socket per client to keep the streams apart, adds a copy per packet and goes away on every restart.
- fleet reads `relay-forward` too: while a node holds it, `relay.nodentity.xyz` goes to that node's relay only (first, whatever its priority), then the hub's `relay:8889`, so the whip request and the media land on the same machine. Other routes don't change, and with no file nothing changes at all.
- On the node, `--relay-via-hub` binds 8189/udp on the tunnel address and gives MediaMTX `PUBLIC_IP=<hub ip>` with `WEBRTC_IPS_FROM_INTERFACES=false`, so the answer's only candidate is `35.255.232.228 8189 typ host`. MediaMTX also sends its own checks to the browser's candidates; `pair.sh --firewall` adds `DOCKER-USER -p udp --sport 8189 ! -o wg-slop -j DROP` in this mode so those never leave from the home address. The browser's checks through the hub succeed and the session runs on the peer-reflexive `10.66.0.1` pair. Streamers never see the home ip, and it may change.
- MTU: browsers keep WebRTC packets near 1200 bytes. With WireGuard's 60 to 80 bytes on top that is well under GCP's 1460 and a home 1492 or 1500, and `pair-test.sh` sends 1300 byte datagrams through the forward.
- Costs: the media now crosses the hub, about 4.7 Mbps in and the same back out over the tunnel per streamer (GCP egress), but nothing per destination: the ffmpeg pushes still leave from home.
- The GCP firewall must allow udp 8189 in to the hub, which the main VM doesn't by default.

**Direct (a router port forward).**

How the pieces line up:

- `relay.nodentity.xyz` points at the hub (35.255.232.228), **proxied** by Cloudflare: the hub's cert is self-signed, so a DNS-only record would fail tls in the browser. Only the whip http rides on this name; the media never does, in either mode: the ICE candidate is an ip, not a name.
- `frontend/Caddyfile` has a `relay.nodentity.xyz` site whose upstream is `{$RELAY_UPSTREAM:relay:8889}`. Unset, the dial is `relay:8889`, which fleet manages like `api:4000`: every healthy trusted node that registered `relay` goes first (by priority), the hub's own `relay:8889` last. `RELAY_UPSTREAM=<ip>:8889` pins one upstream by hand, and then fleet leaves that route alone. Setting it means recreating `frontend` (it is an environment variable of the container); a Caddyfile reload alone keeps the default.
- Caddy's active check for relay asks `/health` on port 9300 (the relay's health port), not the whip port. fleet checks the same port every 2 s.
- On the node, `fleet/node.yml` publishes whip `8889` and health `9300` on the node's WireGuard address (only the hub reaches them), and the media port `8189/udp` on `RELAY_BIND_IP`, the machine's lan address the router forwards to. Nothing is published on `0.0.0.0` (Red Team F18). `PUBLIC_IP` is `RELAY_PUBLIC_IP`, the home's public ipv4, which MediaMTX puts in its ICE answer.
- The relay calls `http://api:4000`, the node's own api on the node's compose network, so relay needs api picked on the same machine (`node.py` refuses it alone). That is the safer of the two ways to reach `/internal/relay/*`: the hub publishes no new port on WireGuard, its DOCKER-USER rules don't change, and the relay's calls never cross the tunnel. The node's api already holds the database write password, so it adds no trust. The other way, publishing the hub's api on `10.66.0.1:4000` to trusted nodes, would put the hub's whole internal api on the tunnel.
- `relay` is trusted-only: `RELAY_SECRET` reads every streamer's stream keys from `/internal/relay/targets`. `slop-fleet-hub secrets relay` hands out `RELAY_SECRET` and `PUBLIC_URL` (the cors origin), and only to a trusted node.

What it costs and what to know:

- Every web streamer who restreams sees the home's public ip in the ICE answer. Viewers never do: they watch through video on the hub.
- The home upload is the ceiling: about 4.7 Mbps in per streamer and 4.7 Mbps out per destination (above).
- The home ip can change. `./scripts/slop-node` shows a warning line when the public ipv4 (asked from `https://api.ipify.org` at most every 5 minutes, `SLOP_IP_CHECK_URL` overrides) isn't `RELAY_PUBLIC_IP`, with the command that fixes it, and `./scripts/slop-node --check-ip` exits 1 and logs a warning to syslog (`logger -t slop-node`) for a cron line. The hub's GCP rule `slop-fleet-wg` may allow only the old ip, which cuts the tunnel too.
- When the node is off, fleet drops it from the route within about 6 s and the whip requests fall back to the hub's `relay:8889`. If the hub doesn't run the relay profile, they get a 502 and web restreaming is off until the node is back. The stream on nodentity keeps going either way, and the desktop app's direct restream doesn't use the relay.

Steps via the hub (each needs Billy's OK where marked):

1. GCP (Billy): allow udp 8189 in to the hub, e.g. `gcloud compute firewall-rules create slop-relay-udp --project <project> --network <the VM's network> --direction INGRESS --allow udp:8189 --target-tags slop-relay --source-ranges 0.0.0.0/0` and `gcloud compute instances add-tags <vm> --zone <zone> --tags slop-relay`.
2. Hub: `install -m 0755 scripts/fleet/hub.sh /usr/local/sbin/slop-fleet-hub`, then `slop-fleet-hub relay-forward <node>`, and `fleet` on an `api` image with this change (`docker compose up -d --no-deps fleet`). Leave `RELAY_UPSTREAM` unset.
3. Node, as root: `./scripts/slop-node --relay-via-hub` (or `--relay-via-hub <hub ip>` when `HUB_ENDPOINT` is a name), `./scripts/pair.sh --firewall`, then `./scripts/slop-node --services <what it runs>,api,relay`.
4. Cloudflare (Billy): `relay.nodentity.xyz` to the hub's ip, proxied.
5. Undo: `slop-fleet-hub relay-forward off` on the hub, `--services` without relay on the node, and the DNS record back.

Steps direct (each needs Billy's OK where marked):

1. Node, as root in a checkout with this change: `./scripts/slop-node --relay-public-ip auto` (or the ip), `./scripts/slop-node --relay-bind-ip <the machine's lan ipv4>`, then tick relay next to api in the picker (`p`) or `./scripts/slop-node --services agent,agent-docker,node-ctl,ctl-docker,api,relay`. It fetches the relay's secrets from the hub, starts `relay-<node>` and registers it with fleet.
2. The hub's `slop-fleet-hub` must be the version that hands out relay secrets: copy `scripts/fleet/hub.sh` to `/usr/local/sbin/slop-fleet-hub` (`pair.sh --invite` does this too).
3. Router (Billy): forward udp 8189 to the node's lan address. Give it a fixed dhcp lease.
4. Hub: a deploy that carries the new `frontend/Caddyfile` (a reload is enough while `RELAY_UPSTREAM` stays unset), and an `api` image with this change for `fleet` (`docker compose up -d fleet`), so fleet accepts and routes relay.
5. Cloudflare (Billy): `relay.nodentity.xyz` to the hub's ip, proxied.
6. Cron on the node: `*/5 * * * * /path/to/repo/scripts/slop-node --check-ip`.

**Alternative: the existing prod VM.** Simplest to wire, since the api is on the same compose network and `RELAY_API_URL` stays `http://api:4000`:

1. Firewall: open UDP 8189.
2. DNS: `relay.nodentity.xyz` to the prod ip, DNS only.
3. Add the Caddy site above (pointing at `relay:8889`) to `frontend/Caddyfile`.
4. `.env`: `RELAY_URL=https://relay.nodentity.xyz`, `RELAY_SECRET=<new>`, then `docker compose --profile relay up -d --build relay` and restart the api.

The cost is about 0.2 of a core and 19 Mbps per streamer with three destinations on the same machine and uplink as the video service.

## Monitoring

The relay serves `GET /health` and `GET /timings` (and `/timings/errors`) on `0.0.0.0:9300` inside the compose network, like the other services' timings port (`TIMINGS_PORT`, `0` turns it off). Nothing publishes it.

- `/health`: `{ ok, up_secs, build, mediamtx, pushes }`, 200 while MediaMTX runs, 503 once it stopped. `pushes` is how many ffmpeg pushes are open. The compose healthcheck and the image's `HEALTHCHECK` ask it.
- `/timings`: each ffmpeg push is a `session` line with `method` `rtmp` and the platform as its name (`twitch`, `kick`, `youtube`, else `other`): `inter` for how long it ran, `open` and `err` (a push that ended by itself, with ffmpeg's last line, key and ip taken out, as its note), `out` for the bytes ffmpeg reported sent. The relay's calls to the api are `api` lines (`GET /internal/relay/targets`, `POST /internal/relay/status`, `POST /internal/relay/auth`).

The agent has `relay` in `TIMINGS_FROM` and `HEALTH_FROM` in compose, and a node's agent has it too in `fleet/node.yml`. While no relay container runs (the default: the `relay` profile is off and `RELAY_URL` and `RELAY_SECRET` are unset), the agent skips both entries, so the monitor shows nothing for it and no error. The architecture view draws the relay, its edge to the api and its pushes out to the internet only when the container runs (`api/src/architecture.json`).

CI builds and pushes `ghcr.io/<owner>/stream-relay` with the other images (`.github/workflows/images.yml`); `scripts/deploy.sh` still never starts it.

## Notes

- ffmpeg receives the RTMP url with the key on its command line, which is visible only inside the relay container.
- MediaMTX's own API listens on 127.0.0.1 inside the container and is not published.
