# scripts

run these from the repo root.

| script | what it does |
|---|---|
| `deploy.sh` | bring the lab up, or redeploy part of it. the main entry. `./scripts/deploy.sh --help` |
| `ship.sh` | build images here and send them to a box (`--to gcloud:test-machine` or `--to user@host`) or to a registry |
| `test.sh` | playwright tests. optional url, `--all`, `HEADED=1` |
| `seed.sh` | fake accounts. names and passwords appended to `.seeded-users` (gitignored) |
| `dummy-groups.sh` | fake groups; credentials in `.seeded-groups` |
| `models.sh` | demo vrms in `random-media/vrms` into the bucket. `.models` remembers the folder |
| `pair.sh` | join this machine to the VM over wireguard (`--ssh user@host`, `--list`, `--unpair`). `fleet/hub.sh` is the VM side, installed there as `slop-fleet-hub`. `docs/fleet.md` |
| `node.sh`, `slop-node` | on a paired machine: the node manager (tunnel, containers, health, logs, start/stop/restart, the hub's view), or flags (`--services`, `--start`, `--status`, `--tag`, `--stop-all`). runs `fleet/node.py` with `fleet/node.yml` |
| `slop-stats` | read-only local view of this machine (containers, cpu, ffmpeg, tunnel, hub, local api and agent, log errors) that works with the hub down. `--once` prints one snapshot. `v` in `slop-node` opens it too. runs `fleet/stats.py`. `docs/local-stats.md` |
| `manage.sh` | read-only terminal ui for postgres and redis (`--db`, `--redis`, `--to`). runs `manage.py` |

`manage.py` is not invoked on its own. it writes nothing: every sql query is in a transaction that is rolled back.

there is no reset script. to wipe dev data: `docker compose down -v`, delete `.seeded-users` `.seeded-groups` `.models` `.deployed`, then `./scripts/deploy.sh`.
