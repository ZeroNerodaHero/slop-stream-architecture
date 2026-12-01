#!/usr/bin/env bash
# shellcheck disable=SC2016
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS=0
FAIL=0
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
check() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
is_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
refuse() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi; }

REAL_DOCKER="$(command -v docker || true)"
mkdir -p "$T/bin" "$T/node"
cat > "$T/bin/docker" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_LOG"
prev=""
for a in "$@"; do
  if [ "$prev" = --env-file ]; then cp "$a" "$FAKE_ENV"; fi
  prev="$a"
done
case " $* " in
  *" compose version "*) [ -z "${FAKE_NO_COMPOSE:-}" ] || exit 1; echo "Docker Compose version v2" ;;
  *" info "*) [ -z "${FAKE_NO_DAEMON:-}" ] || exit 1; echo 27 ;;
  *" config --services "*) printf '%s\n' api chat events home agent agent-docker node-ctl ctl-docker database-replica redis-replica database redis s3 ;;
  *" ps --all "*) for s in ${FAKE_PS:-}; do printf '{"Service":"%s","Name":"%s-node9","State":"running","Health":"healthy"}\n' "$s" "$s"; done ;;
  *" logs "*) echo "log line from the fake" ;;
esac
exit 0
SH
cat > "$T/bin/wg" <<'SH'
#!/usr/bin/env bash
printf 'peerkey\t%s\n' "$(( $(date +%s) - 7 ))"
SH
chmod +x "$T/bin/docker" "$T/bin/wg"
printf 'NODE_NAME=node9\nNODE_IP=10.66.0.9\nHUB_IP=10.66.0.1\nNODE_TRUSTED=no\nNODE_REPLICA=no\n' > "$T/node/pair.env"
printf 'secret\n' > "$T/node/node_secret"
printf 'opstoken\n' > "$T/node/ops_token"
mkdir -p "$T/node/secrets"
printf 'RATE_LIMITS=\n' > "$T/node/secrets/agent.env"

export SLOP_NODE_DIR="$T/node" SLOP_NODE_NO_SUDO=1 FAKE_LOG="$T/docker.log" FAKE_ENV="$T/env" SLOP_FLEET_PORT=1
export PATH="$T/bin:$PATH"
unset IMAGES TAG
node() { python3 -B "$ROOT/scripts/fleet/node.py" "$@"; }

paths=()
while IFS= read -r p; do paths+=("$p"); done < <(tr -d '\r' < "$ROOT/image-paths" | sed -E 's/[[:space:]]+$//' | grep -Ev '^[[:space:]]*(#|$)')
want_tag="$(git -C "$ROOT" log -1 --format=%h --abbrev=7 -- "${paths[@]}")"
owner="$(git -C "$ROOT" remote get-url origin | sed -E 's#^(https://github\.com/|git@github\.com:)([^/]+)/.*$#\2#' | tr '[:upper:]' '[:lower:]')"

echo "== images come from the registry, not docker hub"
out="$(node --status)"
check "status names the ghcr images and this checkout's image tag" sh -c "printf '%s' \"\$1\" | grep -qxF 'images ghcr.io/$owner/stream-<x>:$want_tag'" _ "$out"
check "status shows the tunnel handshake" sh -c "printf '%s' \"\$1\" | grep -q 'last handshake [0-9]*s ago'" _ "$out"
check "--start on a fresh node works" node --start
check "it starts agent, agent-docker, ctl-docker and node-ctl" grep -q 'up -d --no-deps --no-build agent agent-docker ctl-docker node-ctl$' "$T/docker.log"
check "without building anything" sh -c "! grep ' up ' '$T/docker.log' | grep -qv -- --no-build"
is_eq "compose gets the image registry" "$(awk -F= '$1 == "IMAGES" { print $2 }' "$T/env")" "ghcr.io/$owner/"
is_eq "and the image tag" "$(awk -F= '$1 == "TAG" { print $2 }' "$T/env")" "$want_tag"
is_eq "and what it runs is saved" "$(awk -F= '$1 == "NODE_SERVICES" { print $2 }' "$T/node/node.env")" "agent,agent-docker,ctl-docker,node-ctl"

echo "== pinning the hub's tag"
check "--tag pins a tag" node --tag 54d0ff7
is_eq "the pin is saved" "$(awk -F= '$1 == "TAG" { print $2 }' "$T/node/node.env")" 54d0ff7
: > "$T/docker.log"
node --start >/dev/null 2>&1 || true
is_eq "and used" "$(awk -F= '$1 == "TAG" { print $2 }' "$T/env")" 54d0ff7
is_eq "TAG from the environment wins" "$(TAG=abc1234 node --status | awk '$1 == "images" { print $2 }')" "ghcr.io/$owner/stream-<x>:abc1234"
refuse "a tag that isn't a tag" node --tag 'x;rm -rf /'
check "--tag auto drops the pin" node --tag auto
refuse "so node.env has no TAG" grep -q '^TAG=' "$T/node/node.env"
check "--images pins a registry" node --images registry.example/me
is_eq "with the slash added" "$(node --status | awk '$1 == "images" { print $2 }')" "registry.example/me/stream-<x>:$want_tag"
node --images auto >/dev/null

echo "== docker problems are said plainly"
out="$(SLOP_DOCKER="$T/nope" node --start 2>&1 || true)"
check "no docker" sh -c "printf '%s' \"\$1\" | grep -q 'docker is not installed'" _ "$out"
out="$(FAKE_NO_COMPOSE=1 node --start 2>&1 || true)"
check "no compose plugin, with the debian package name" sh -c "printf '%s' \"\$1\" | grep -q 'debian: sudo apt-get install docker-compose'" _ "$out"
out="$(FAKE_NO_DAEMON=1 node --start 2>&1 || true)"
check "no daemon" sh -c "printf '%s' \"\$1\" | grep -q 'systemctl enable --now docker'" _ "$out"
refuse "and --start fails then" env FAKE_NO_DAEMON=1 python3 -B "$ROOT/scripts/fleet/node.py" --start

echo "== the manager's view"
check "an untrusted node can't start api" sh -c "! python3 -B '$ROOT/scripts/fleet/node.py' --services api"
check "rows: containers, health, and why api is off" env FAKE_PS="agent node-ctl" python3 -B - "$ROOT/scripts/fleet" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import node
n = node.Node()
rows = {r["svc"]: r for r in node.manager_rows(n, False, n.defined(), n.container_rows())}
assert rows["agent"]["container"] == "agent-node9" and rows["agent"]["state"] == "running healthy", rows["agent"]
assert rows["api"]["container"] == "api-node9" and rows["api"]["state"] == "off", rows["api"]
assert rows["api"]["why"] == "trusted nodes only", rows["api"]
assert rows["agent-docker"]["state"] == "not running", rows["agent-docker"]
assert "database" not in rows
assert n.logs("agent") == ["log line from the fake"]
PY
check "the hub view says what trusted means" python3 -B - "$ROOT/scripts/fleet" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import node
n = node.Node()
lines = node.hub_lines(n, node.kv_lines("name=node9\nip=10.66.0.9\ntrusted=no\nreplica=no\npriority=10\nhub_priority=100\n"))
assert "priority 10" in lines[0] and "trusted no" in lines[0], lines
assert any("--trusted" in l for l in lines[1:]), lines
old = node.hub_lines(n, node.kv_lines("name=node9\nip=10.66.0.9\ntrusted=yes\nreplica=no\n"))
assert len(old) == 1 and "slop-fleet-hub priority node9" in old[0], old
PY
check "restart recreates only that service" sh -c ": > '$T/docker.log' && python3 -B '$ROOT/scripts/fleet/node.py' --start >/dev/null && python3 -B - '$ROOT/scripts/fleet' <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import node
node.Node().restart('node-ctl')
PY
grep -q 'up -d --no-deps --no-build --force-recreate node-ctl$' '$T/docker.log'"
refuse "restart refuses a service that isn't on" python3 -B -c "import sys; sys.path.insert(0, '$ROOT/scripts/fleet'); import node; node.Node().restart('api')"

echo "== node compose file"
if [ -n "$REAL_DOCKER" ] && "$REAL_DOCKER" compose version >/dev/null 2>&1; then
  printf 'NODE_NAME=node9\nNODE_IP=10.66.0.9\nHUB_IP=10.66.0.1\nNODE_OPS_TOKEN=t\n' > "$T/compose.env"
  "$REAL_DOCKER" compose -p stream --project-directory "$ROOT" -f "$ROOT/docker-compose.yml" -f "$ROOT/fleet/node.yml" --env-file "$T/compose.env" config --format json > "$T/config.json"
  check "api finds s3 on the hub: the api waits for the bucket before it listens, and s3 is the hub's container" python3 -B - "$T/config.json" <<'PY2'
import json, sys
svc = json.load(open(sys.argv[1]))["services"]
hosts = svc["api"].get("extra_hosts") or []
if isinstance(hosts, dict):
    hosts = [f"{k}={v[0] if isinstance(v, list) else v}" for k, v in hosts.items()]
sys.exit(0 if any(h.replace(":", "=", 1) == "s3=10.66.0.1" for h in hosts) else 1)
PY2
  check "node-ctl's healthcheck asks node-ctl on 4301, not the image's api check on 4000" python3 -B - "$T/config.json" <<'PY2'
import json, sys
svc = json.load(open(sys.argv[1]))["services"]
test = " ".join(svc["node-ctl"]["healthcheck"]["test"])
sys.exit(0 if "127.0.0.1/4301" in test and "/health" in test and "4000" not in test else 1)
PY2
  check "agent-docker has a healthcheck its acl allows" python3 -B - "$T/config.json" <<'PY2'
import json, sys
svc = json.load(open(sys.argv[1]))["services"]
test = " ".join(svc["agent-docker"]["healthcheck"]["test"])
sys.exit(0 if "127.0.0.1:2375/_ping" in test else 1)
PY2
  check "the _ping path is one the agent-docker acl lets through" grep -q '_ping' "$ROOT/fleet/agent-docker.cfg"
else
  echo "  skip (no docker compose here)"
fi

echo "== scripts"
check "scripts/slop-node is executable" test -x "$ROOT/scripts/slop-node"
check "and opens node.py" sh -c "'$ROOT/scripts/slop-node' --help | grep -q -- '--tag'"
check "pair.sh has --whoami" sh -c "'$ROOT/scripts/pair.sh' --help | grep -q -- '--whoami'"
check "hub whoami says the node's priority" grep -q 'whoami) printf .*priority=' "$ROOT/scripts/fleet/hub.sh"
check "pair.sh no longer asks apt for docker-compose-v2 alone" sh -c "! grep -q 'missing+=(docker-compose-v2)' '$ROOT/scripts/pair.sh'"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
