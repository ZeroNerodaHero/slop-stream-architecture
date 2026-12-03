# local stats: a terminal view that works with the hub down

built. `scripts/slop-stats` (or `v` in `scripts/slop-node`) opens a read-only curses screen of the machine it runs on. everything comes from that machine, so it keeps working when the tunnel, the hub or the whole internet is gone. the web monitor (`metrics.md`) is still the view of every machine at once; this one is for when the machine can't reach it.

## run it

on a paired node (the thinkpad) or the hub vm, from the checkout:

```
git pull
./scripts/slop-stats            # the live screen, every 3s
./scripts/slop-stats --once     # one plain snapshot, for ssh or a log
./scripts/slop-node             # the node manager, then v for the same screen, q back
```

it asks for sudo like `slop-node`, because `wg show`, docker and `/etc/slop-node/ops_token` need root. `SLOP_STATS_NO_SUDO=1` skips that when you already have them. without root, an unreadable `/etc/slop-node/pair.env` shows as `ip unavailable (needs root)` and `hub address unavailable (needs root)` instead of crashing, and the rest of the screen still fills in. python3 stdlib only, nothing to install.

## the screen

a btop-style dashboard (drawing helpers in `scripts/fleet/tuidraw.py`):

| panel | what |
| --- | --- |
| title bar | machine, tunnel ip, role, clock, the api and agent builds, uptime |
| `cpu` | a braille chart of total cpu over the last 240 points, with total, iowait, ffmpeg count and cpu (plus a sparkline) and the busiest processes beside it |
| `mem · disk` | ram used with a bar and a small chart, swap, and a bar per disk (`/`, `/var/lib/docker`) |
| `net <iface>` | tx and rx charts, from `/proc/net/dev` deltas on the default-route interface (`SLOP_STATS_IFACE` picks another) |
| `site` | a viewers chart and the agent's site counts (viewers, live, browsers, named, calls, voice) |
| `net checks` | tunnel handshake with a bar to the 180 s stale mark, hub, internet and local api with latency sparklines, the agent and its problems, and any warning (hub unreachable, pair.env unreadable, a crashed reader) |
| `containers` | every container with state, cpu, a cpu sparkline, memory and a memory/limit bar, stopped and unhealthy first with a `!`, then a roll in progress |
| `log errors` | the newest error lines beside the table |

history keeps 240 points per metric and per container. on start it is seeded from the agent's `/api/metrics?since=` samples (the agent keeps 240, one every 15 s), so the charts are full straight away; without the agent or the ops token they start empty and fill every 3 s. it reflows on resize: below about 32 rows the net and site charts give way to a two-line status, and at 80x24 the cpu chart, mem and disk, the checks, the containers and the log errors all still fit. colours are used when the terminal has them; with `TERM=dumb` or `NO_COLOR` it draws in plain bold and reverse, and without a utf-8 locale it falls back to ascii boxes and `#` charts.

## what it shows

| line | from |
| --- | --- |
| `host` | cpu (from `/proc/stat`), load, ram, disk of `/` and `/var/lib/docker`, uptime |
| `ffmpeg` | how many ffmpeg processes and their cpu (one core is 100%), plus the busiest processes, from `/proc/<pid>/stat`. only the process name is read, never its command line or environment, so stream keys in ffmpeg's arguments never show |
| `net` | the wireguard handshake (`wg-slop` on a node, every peer of `wg0` on the hub), the hub's fleet `/health` on `HUB_IP:4400` (nodes only) and `https://nodentity.xyz/api/health`, each with a 2 s timeout in its own thread. a dead one says `unreachable (why)` and the rest keeps going |
| `local` | the local api `:4000/api/health` and agent `:4300/health`, tried on `127.0.0.1`, the node's tunnel ip, then the container's own docker ip, so they answer even when the tunnel address is gone |
| `agent` | the agent's last sample: its problems and site counts, when the ops token is readable (`/etc/slop-node/ops_token` on a node, `OPS_TOKEN` in `.env` on the hub). the token is only sent to the agent, never drawn |
| containers | every container from `docker ps -a` with its health and `docker stats` cpu and memory. stopped and unhealthy ones first with a `!` |
| recent log errors | lines with error, panic, fatal, failed, refused, timed out or warn in the last 120 lines of each running container, every 15 s |

keys: `j`/`k` pick a container, `enter` its last 300 log lines, `e` all the error lines, `q` quit. nothing on the screen changes the machine: docker is only asked `ps`, `stats`, `inspect` and `logs`.

every log line is masked before it is drawn: `token=`, `key=`, `password:` and the like, bearer headers, `rtmp(s)://`, `srt://`, `whip://` urls, logins in urls, and long hex or base64 runs become `***`.

## settings

| env | default |
| --- | --- |
| `SLOP_STATS_EVERY` | `3` seconds |
| `SLOP_STATS_TIMEOUT` | `2` seconds per network check |
| `SLOP_STATS_PUBLIC_URL` | `https://nodentity.xyz/api/health`, `''` turns the internet check off |
| `SLOP_STATS_HUB_URL` | `http://<HUB_IP>:4400/health` |
| `SLOP_STATS_HUB_IFACE` | `wg0`, the hub's tunnel |
| `SLOP_DOCKER` | `docker` |

## test

`test/fleet/stats_check.py` (plain `python3`, no ports) covers the sparkline, bar and braille drawing, the ascii and no-colour fallbacks, history and seeding from a fake agent, rx/tx deltas from a fake `/proc`, drawing the screen at 80x24 up to 250x60 without writing outside it, `--once`, and an unreadable `pair.env`. `test/fleet/stats-test.sh` runs it at the end, and runs the script with a fake docker, a fake `wg` and fake agent, api and hub servers: everything up, the hub down, the hub and internet black-holed (it still answers in a few seconds), the tunnel down, docker down, the hub vm, no secret from the logs or the ops token in the output, and docker only read. no engine needed, but it binds `127.0.0.1:4000`, `:4300`, `:4401` and `127.0.0.2:4400`, so run it in a container on a box that uses those.
