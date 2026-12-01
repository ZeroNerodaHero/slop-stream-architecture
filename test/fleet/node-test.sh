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
  *" config --services "*) printf '%s\n' api chat events home relay dummy agent agent-docker node-ctl ctl-docker database-replica redis-replica database redis s3 ;;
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
is_eq "the registration node-ctl keeps sending is written beside it" "$(cat "$T/node/wanted/registration.json")" '{"services":["agent"]}'
check "readable only by root" sh -c "[ \"\$(stat -c %a '$T/node/wanted/registration.json' 2>/dev/null || stat -f %Lp '$T/node/wanted/registration.json')\" = 600 ]"
check "node-ctl mounts that directory read-only" grep -q 'NODE_DIR:-/etc/slop-node}/wanted:/run/wanted:ro$' "$ROOT/fleet/node.yml"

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
check "--stop-all forgets the registration, so node-ctl doesn't bring a stopped node back" sh -c "python3 -B '$ROOT/scripts/fleet/node.py' --stop-all >/dev/null 2>&1; [ ! -e '$T/node/wanted/registration.json' ]"
check "and --start writes it again" sh -c "python3 -B '$ROOT/scripts/fleet/node.py' --start >/dev/null 2>&1; [ -s '$T/node/wanted/registration.json' ]"

echo "== relay on a node"
refuse "an untrusted node can't start relay" python3 -B "$ROOT/scripts/fleet/node.py" --services api,relay
cp "$T/node/pair.env" "$T/pair.untrusted"
sed -i.bak 's/^NODE_TRUSTED=no$/NODE_TRUSTED=yes/' "$T/node/pair.env"
printf 'POSTGRES_PASSWORD=p\n' > "$T/node/secrets/api.env"
printf 'RELAY_SECRET=0123456789abcdef0123\nPUBLIC_URL=https://nodentity.xyz\n' > "$T/node/secrets/relay.env"
out="$(node --services api,relay 2>&1 || true)"
check "relay via the hub (the default) waits for the hub's public ip when HUB_ENDPOINT isn't one" sh -c "printf '%s' \"\$1\" | grep -q -- '--relay-via-hub <ip>'" _ "$out"
refuse "--relay-direct needs the router addresses first" node --relay-direct
refuse "a bind address of 0.0.0.0 (F18)" node --relay-bind-ip 0.0.0.0
refuse "or the node's tunnel address (F18)" node --relay-bind-ip 10.66.0.9
refuse "or a public ip that isn't an ip" node --relay-public-ip 'x;rm'
check "--relay-public-ip is saved" node --relay-public-ip 35.146.62.110
check "--relay-bind-ip is saved" node --relay-bind-ip 192.168.1.50
is_eq "in node.env" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/node/node.env")" 192.168.1.50
out="$(node --services relay 2>&1 || true)"
check "relay needs api on the same machine" sh -c "printf '%s' \"\$1\" | grep -q 'pick api too'" _ "$out"
: > "$T/docker.log"
check "a trusted node starts api and relay" node --services api,relay
check "relay comes up with the rest" grep -q 'up -d --no-deps --no-build agent agent-docker api ctl-docker node-ctl relay$' "$T/docker.log"
is_eq "compose binds relay's media port to the lan address" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/env")" 192.168.1.50
is_eq "and advertises the public ip" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/env")" 35.146.62.110
is_eq "with the relay secret from the hub" "$(awk -F= '$1 == "RELAY_SECRET" { print $2 }' "$T/env")" 0123456789abcdef0123
printf '35.146.62.110\n' > "$T/ip"
export SLOP_IP_CHECK_URL="file://$T/ip"
check "--check-ip passes while the public ip matches" node --check-ip
printf '35.146.99.1\n' > "$T/ip"
refuse "--check-ip fails once it changed" node --check-ip
out="$(node --status)"
check "and slop-node says so with the fix" sh -c "printf '%s' \"\$1\" | grep -q 'public ip is 35.146.99.1 but RELAY_PUBLIC_IP is 35.146.62.110.*--relay-public-ip 35.146.99.1'" _ "$out"
check "--relay-public-ip auto takes the new one" node --relay-public-ip auto
is_eq "saved" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/node/node.env")" 35.146.99.1
check "and the alert is gone" sh -c "! python3 -B '$ROOT/scripts/fleet/node.py' --status | grep -q 'public ip is'"
: > "$T/docker.log"
check "stopping relay keeps api" node --services api
check "relay was stopped" grep -q 'stop -t 30 relay$' "$T/docker.log"
is_eq "and compose falls back to the tunnel address for relay's ports when it isn't picked" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/env")" 10.66.0.9
check "--check-ip has nothing to check without relay" node --check-ip

echo "== relay via the hub, no router port forward"
refuse "--relay-via-hub with HUB_ENDPOINT not an ip and no ip given" node --relay-via-hub
refuse "a tunnel address as the hub's public ip" node --relay-via-hub 10.66.0.1
refuse "or something that isn't an ip" node --relay-via-hub 'x;rm'
refuse "or both modes at once" node --relay-via-hub 35.255.232.228 --relay-direct
printf 'HUB_ENDPOINT=35.255.232.228\n' >> "$T/node/pair.env"
check "--relay-via-hub takes the hub's ip from HUB_ENDPOINT" node --relay-via-hub
is_eq "saved as the mode" "$(awk -F= '$1 == "RELAY_MODE" { print $2 }' "$T/node/node.env")" hub
is_eq "and the router addresses are kept for later" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/node/node.env")" 192.168.1.50
: > "$T/docker.log"
check "a trusted node starts api and relay via the hub" node --services api,relay
check "relay comes up" grep -q 'up -d --no-deps --no-build agent agent-docker api ctl-docker node-ctl relay$' "$T/docker.log"
is_eq "ice advertises the hub's public ip" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/env")" 35.255.232.228
is_eq "the media port binds the node's tunnel address, where the hub forwards it" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/env")" 10.66.0.9
is_eq "and only the hub's address is offered, not the container's" "$(awk -F= '$1 == "RELAY_INTERFACE_IPS" { print $2 }' "$T/env")" false
out="$(node --status)"
check "status says the relay goes through the hub and what to run there" sh -c "printf '%s' \"\$1\" | grep -q 'relay: via the hub. streamers send to 35.255.232.228:8189/udp.*slop-fleet-hub relay-forward node9'" _ "$out"
check "and has no public ip alert: the home ip doesn't matter" sh -c "! printf '%s' \"\$1\" | grep -q 'public ip is'" _ "$out"
check "--check-ip passes via the hub even though the home ip moved" node --check-ip
check "--relay-via-hub <ip> overrides HUB_ENDPOINT" node --relay-via-hub 35.255.232.229
node --services api,relay >/dev/null
is_eq "and goes into ice" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/env")" 35.255.232.229
check "--relay-direct goes back to the router port forward" node --relay-direct
node --services api,relay >/dev/null
is_eq "with the lan bind address" "$(awk -F= '$1 == "RELAY_BIND_IP" { print $2 }' "$T/env")" 192.168.1.50
is_eq "the home's public ip" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/env")" 35.146.99.1
is_eq "and the interfaces on, as before" "$(awk -F= '$1 == "RELAY_INTERFACE_IPS" { print $2 }' "$T/env")" true
check "--relay-via-hub again" node --relay-via-hub
python3 -B - "$ROOT/scripts/fleet" "$T/node" <<'PY' && ok "a node.env from before this change, with the router addresses and no mode, stays direct" || bad "a node.env from before this change, with the router addresses and no mode, stays direct"
import os, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import node
n = node.Node()
n.state = {"RELAY_PUBLIC_IP": "35.146.62.110", "RELAY_BIND_IP": "192.168.1.50"}
direct = n.relay_mode() == "direct" and n.relay_env()["RELAY_BIND_IP"] == "192.168.1.50"
n.state = {}
hub = n.relay_mode() == "hub" and n.relay_env()["RELAY_PUBLIC_IP"] == "35.255.232.228"
sys.exit(0 if direct and hub else 1)
PY
: > "$T/docker.log"
node --services api >/dev/null
is_eq "relay off: compose falls back to the tunnel address again" "$(awk -F= '$1 == "RELAY_PUBLIC_IP" { print $2 }' "$T/env"):$(awk -F= '$1 == "RELAY_INTERFACE_IPS" { print $2 }' "$T/env")" 10.66.0.9:true
grep -v '^HUB_ENDPOINT=' "$T/node/pair.env" > "$T/pair.tmp" && cat "$T/pair.tmp" > "$T/node/pair.env"
unset SLOP_IP_CHECK_URL

echo "== fake streams on a node"
out="$(node --services api,chat,dummy 2>&1 || true)"
check "dummy waits for a stream count" sh -c "printf '%s' \"\$1\" | grep -q -- 'set --dummy-streams first'" _ "$out"
refuse "a stream count that isn't a number" node --dummy-streams many
refuse "or too many" node --dummy-streams 99
refuse "text that would break ffmpeg or the env file" node --dummy-text "it's \$HOME: 100%"
refuse "a resolution it doesn't know" node --dummy-resolution 4k
refuse "a group with a dash" node --dummy-group think-pad
refuse "a frame rate out of range" node --dummy-fps 60
check "--dummy-streams, --dummy-text, --dummy-resolution and --dummy-group are saved" node --dummy-streams 5 --dummy-text "hello this is thinkpad" --dummy-resolution 1080P --dummy-group ThinkPad
is_eq "count in node.env" "$(awk -F= '$1 == "DUMMY_STREAMS" { print $2 }' "$T/node/node.env")" 5
is_eq "text in node.env" "$(awk -F= '$1 == "DUMMY_TEXT" { print $2 }' "$T/node/node.env")" "hello this is thinkpad"
is_eq "resolution in node.env" "$(awk -F= '$1 == "DUMMY_RESOLUTION" { print $2 }' "$T/node/node.env")" 1080p
is_eq "group in node.env" "$(awk -F= '$1 == "DUMMY_GROUP" { print $2 }' "$T/node/node.env")" thinkpad
printf 'POSTGRES_PASSWORD=p\n' > "$T/node/secrets/chat.env"
out="$(node --services api,dummy 2>&1 || true)"
check "dummy needs api and chat on the same machine" sh -c "printf '%s' \"\$1\" | grep -q 'pick api and chat too'" _ "$out"
out="$(node --services api,chat,dummy 2>&1 || true)"
check "and the hub's DUMMY_PASSWORD" sh -c "printf '%s' \"\$1\" | grep -q 'no DUMMY_PASSWORD'" _ "$out"
printf 'POSTGRES_PASSWORD=p\nDUMMY_PASSWORD=dpw\n' > "$T/node/secrets/api.env"
: > "$T/docker.log"
check "a trusted node starts api, chat and dummy" node --services api,chat,dummy
check "dummy comes up with the rest" grep -q 'up -d --no-deps --no-build agent agent-docker api chat ctl-docker dummy node-ctl$' "$T/docker.log"
is_eq "compose gets the count" "$(awk -F= '$1 == "NODE_DUMMY_STREAMS" { print $2 }' "$T/env")" 5
is_eq "the text" "$(awk -F= '$1 == "NODE_DUMMY_TEXT" { print $2 }' "$T/env")" "hello this is thinkpad"
is_eq "the resolution" "$(awk -F= '$1 == "NODE_DUMMY_RESOLUTION" { print $2 }' "$T/env")" 1080p
is_eq "the group" "$(awk -F= '$1 == "NODE_DUMMY_GROUP" { print $2 }' "$T/env")" thinkpad
is_eq "and the dummy password from api's secrets" "$(awk -F= '$1 == "DUMMY_PASSWORD" { print $2 }' "$T/env")" dpw
out="$(node --status)"
check "status says what the dummies run" sh -c "printf '%s' \"\$1\" | grep -q 'dummy: 5 stream(s) dummy-thinkpad-\\*  1080p  hello this is thinkpad'" _ "$out"
check "--dummy-fps is saved" node --dummy-fps 12
is_eq "fps in node.env" "$(awk -F= '$1 == "DUMMY_FPS" { print $2 }' "$T/node/node.env")" 12
check "and shown" sh -c "python3 -B '$ROOT/scripts/fleet/node.py' --status | grep -q '1080p  hello this is thinkpad  12 fps'"
check "--dummy-fps '' goes back to the default" node --dummy-fps ''
is_eq "fps gone from node.env" "$(awk -F= '$1 == "DUMMY_FPS" { print $2 }' "$T/node/node.env")" ""
check "--dummy-group '' goes back to node<octet>" node --dummy-group ''
check "which names them after the tunnel address" sh -c "python3 -B '$ROOT/scripts/fleet/node.py' --status | grep -q 'dummy-node9-'"
: > "$T/docker.log"
check "dropping dummy keeps api and chat" node --services api,chat
check "dummy was stopped" grep -q 'stop -t 30 dummy$' "$T/docker.log"
node --services agent >/dev/null 2>&1 || true
cp "$T/pair.untrusted" "$T/node/pair.env"

echo "== node compose file"
if [ -n "$REAL_DOCKER" ] && "$REAL_DOCKER" compose version >/dev/null 2>&1; then
  printf 'NODE_NAME=node9\nNODE_IP=10.66.0.9\nHUB_IP=10.66.0.1\nNODE_OPS_TOKEN=t\nRELAY_PUBLIC_IP=35.146.62.110\nRELAY_BIND_IP=192.168.1.50\nNODE_DUMMY_STREAMS=5\nNODE_DUMMY_TEXT=hello this is thinkpad\nNODE_DUMMY_RESOLUTION=1080p\nNODE_DUMMY_GROUP=thinkpad\n' > "$T/compose.env"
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
  check "relay: whip and health on the tunnel, media on the lan address only, the node's own api, the public ip in ice" python3 -B - "$T/config.json" <<'PY2'
import json, sys
svc = json.load(open(sys.argv[1]))["services"]
r = svc["relay"]
ports = sorted((p.get("host_ip"), int(p["published"]), p.get("protocol")) for p in r["ports"])
want = [("10.66.0.9", 8889, "tcp"), ("10.66.0.9", 9300, "tcp"), ("192.168.1.50", 8189, "udp")]
ok = ports == want and r["environment"]["API_URL"] == "http://api:4000" and r["environment"]["PUBLIC_IP"] == "35.146.62.110" and r["container_name"] == "relay-node9" and not r.get("profiles")
print(ports, r["environment"])
sys.exit(0 if ok else 1)
PY2
  printf 'NODE_NAME=node9\nNODE_IP=10.66.0.9\nHUB_IP=10.66.0.1\nNODE_OPS_TOKEN=t\nRELAY_PUBLIC_IP=35.255.232.228\nRELAY_BIND_IP=10.66.0.9\nRELAY_INTERFACE_IPS=false\n' > "$T/compose-hub.env"
  check "the node compose file is valid with relay via the hub" sh -c "'$REAL_DOCKER' compose -p stream --project-directory '$ROOT' -f '$ROOT/docker-compose.yml' -f '$ROOT/fleet/node.yml' --env-file '$T/compose-hub.env' config --format json > '$T/config-hub.json'"
  check "relay via the hub: every port on the tunnel address, the hub's ip in ice, only that ip offered" python3 -B - "$T/config-hub.json" "$T/config.json" <<'PY2'
import json, sys
r = json.load(open(sys.argv[1]))["services"]["relay"]
direct = json.load(open(sys.argv[2]))["services"]["relay"]
ports = sorted((p.get("host_ip"), int(p["published"]), p.get("protocol")) for p in r["ports"])
want = [("10.66.0.9", 8189, "udp"), ("10.66.0.9", 8889, "tcp"), ("10.66.0.9", 9300, "tcp")]
e = r["environment"]
ok = ports == want and e["PUBLIC_IP"] == "35.255.232.228" and e["WEBRTC_IPS_FROM_INTERFACES"] == "false" and direct["environment"]["WEBRTC_IPS_FROM_INTERFACES"] == "true"
print(ports, e.get("PUBLIC_IP"), e.get("WEBRTC_IPS_FROM_INTERFACES"), direct["environment"].get("WEBRTC_IPS_FROM_INTERFACES"))
sys.exit(0 if ok else 1)
PY2
  check "the hub's own compose file is unchanged for relay: no new variable, the interfaces default on" python3 -B - "$ROOT/docker-compose.yml" <<'PY2'
import sys, yaml
r = yaml.safe_load(open(sys.argv[1]))["services"]["relay"]
sys.exit(0 if "WEBRTC_IPS_FROM_INTERFACES" not in r["environment"] and r["ports"] == ["8189:8189/udp"] else 1)
PY2
  check "dummy: named for the node, publishes to the hub's video over the tunnel, the node's own api and chat, no hub dependencies" python3 -B - "$T/config.json" <<'PY2'
import json, sys
svc = json.load(open(sys.argv[1]))["services"]
d = svc["dummy"]
e = d["environment"]
ok = d["container_name"] == "dummy-node9" and e["MACHINE_NAME"] == "node9" and e["VIDEO_WS_URL"] == "ws://10.66.0.1:7880/ws" and e["API_URL"] == "http://api:4000" and e["CHAT_WS_URL"] == "ws://chat:4100" and e["DUMMY_STREAMS"] == "5" and e["DUMMY_TEXT"] == "hello this is thinkpad" and e["DUMMY_RESOLUTION"] == "1080p" and e["DUMMY_GROUP"] == "thinkpad" and not d.get("depends_on") and not d.get("ports")
print(e)
sys.exit(0 if ok else 1)
PY2
  check "the _ping path is one the agent-docker acl lets through" grep -q '_ping' "$ROOT/fleet/agent-docker.cfg"
else
  echo "  skip (no docker compose here)"
fi

echo "== scripts"
check "scripts/slop-node is executable" test -x "$ROOT/scripts/slop-node"
check "and opens node.py" sh -c "'$ROOT/scripts/slop-node' --help | grep -q -- '--tag'"
check "pair.sh has --whoami" sh -c "'$ROOT/scripts/pair.sh' --help | grep -q -- '--whoami'"
check "hub whoami says the node's priority" grep -q "printf 'name=%s.*priority=%s" "$ROOT/scripts/fleet/hub.sh"
check "and whether the hub forwards the relay's udp to it" grep -q "printf 'name=%s.*relay_forward=%s" "$ROOT/scripts/fleet/hub.sh"
check "and the hub's image tag and build" grep -q "printf 'hub_tag=%s.nhub_build=%s" "$ROOT/scripts/fleet/hub.sh"
check "pair.sh has --check" sh -c "'$ROOT/scripts/pair.sh' --help | grep -q -- '--check'"
check "slop-node --help offers --relay-via-hub" sh -c "'$ROOT/scripts/slop-node' --help | grep -q -- '--relay-via-hub'"
check "pair.sh no longer asks apt for docker-compose-v2 alone" sh -c "! grep -q 'missing+=(docker-compose-v2)' '$ROOT/scripts/pair.sh'"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
