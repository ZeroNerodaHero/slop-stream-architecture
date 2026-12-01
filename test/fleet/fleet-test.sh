#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
BIN="${FLEET_BIN:-$ROOT/target/debug/api}"
PORT=14400
CADDY_PORT=18080
D="$(mktemp -d)"
PASS=0
FAIL=0
PIDS=()

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
sign() { python3 "$ROOT/test/fleet/sign.py" "$PORT" "$@"; }
caddy_config() { sudo curl -s --unix-socket "$D/caddy/admin.sock" http://localhost/config/apps/http/servers; }
upstreams() { caddy_config | python3 "$ROOT/test/fleet/caddy_routes.py" set "${1:-4000}"; }
order() { caddy_config | python3 "$ROOT/test/fleet/caddy_routes.py" order "${1:-4000}"; }
lands() {
  local got=""
  for _ in $(seq 1 30); do got="$(curl -s "http://127.0.0.1:$CADDY_PORT/api/health" || true)"; [ "$got" = "$2" ] && break; sleep 0.5; done
  is "$1" "$got" "$2"
}
wait_order() {
  local what="$1" want="$2"
  for _ in $(seq 1 "${3:-30}"); do
    if [ "$(order)" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$(order)', want '$want')"
}
wait_for() {
  local what="$1" want="$2" port="${3:-4000}"
  for _ in $(seq 1 30); do
    if [ "$(upstreams "$port")" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$(upstreams "$port")', want '$want')"
}
FLEET_PID=""
start_fleet() {
  sudo env RUST_LOG=warn BUILD=newbuild FLEET_DIR="$D/fleet" DATA_DIR="$D/data" PORT="$PORT" CADDY_ADMIN_SOCKET="$D/caddy/admin.sock" OPS_TOKEN=hubtok FLEET_HUB_PROBE_HOSTS=api=127.0.0.5,relay=127.0.0.5 "$BIN" fleet &
  FLEET_PID=$!
  PIDS+=("$FLEET_PID")
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$PORT/health" && break; sleep 0.5; done
}
stop_fleet() {
  sudo kill "$FLEET_PID" 2>/dev/null || true
  wait "$FLEET_PID" 2>/dev/null || true
  for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$PORT/health" || break; sleep 0.25; done
}
sample_routes() {
  local out="$1" n="$2"
  : > "$out"
  for _ in $(seq 1 "$n"); do printf '%s | %s\n' "$(upstreams 4000)" "$(upstreams 8889)" >> "$out"; sleep 0.25; done
}
routes_field() { curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
wait_field() {
  local what="$1" expr="$2" want="$3" got=""
  for _ in $(seq 1 30); do got="$(routes_field "$expr" 2>/dev/null || true)"; [ "$got" = "$want" ] && break; sleep 0.5; done
  is "$what" "$got" "$want"
}
spread() { for _ in $(seq 1 60); do curl -s -m 5 "http://127.0.0.1:$CADDY_PORT/api/health"; echo; done | sort -u | tr '\n' ' ' | sed 's/ $//'; }
rolls_field() { curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/rolls" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
roll() { sign /node/roll pc1 "$S1" "{\"roll\":\"t1\",\"service\":\"api\",\"i\":$1,\"k\":$1,\"n\":3,\"phase\":\"$2\",\"from\":\"old\",\"to\":\"new\"}" ${3:-}; }
hub_roll() { curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer ${2:-hubtok}" -H 'content-type: application/json' -d "{\"roll\":\"h1\",\"service\":\"api\",\"i\":1,\"k\":1,\"n\":1,\"phase\":\"$1\"}" "http://127.0.0.1:$PORT/hub/roll"; }
set_priority() { awk -F'\t' -v OFS='\t' -v p="$1" '$1 == "pc1" { while (NF < 7) $(NF + 1) = "no"; $7 = p } { print }' "$D/fleet/registry.tsv" > "$D/reg.tmp" && sudo mv "$D/reg.tmp" "$D/fleet/registry.tsv"; }

cleanup() {
  for p in "${PIDS[@]}"; do sudo kill "$p" 2>/dev/null || true; done
  "${ENGINE[@]}" rm -f -t 1 slop-fleet-caddy >/dev/null 2>&1 || true
  sudo rm -rf "$D"
}
trap cleanup EXIT

[ -x "$BIN" ] || { echo "build the api first: cargo build -p api" >&2; exit 1; }
mkdir -p "$D/fleet/nodes/pc1" "$D/fleet/nodes/pc2" "$D/data" "$D/caddy"
printf 'pc1\t127.0.0.1\tK1=\tyes\t0\npc2\t127.0.0.2\tK2=\tno\t0\n' > "$D/fleet/registry.tsv"
S1="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
S2="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$S1" > "$D/fleet/nodes/pc1/secret"
printf '%s' "$S2" > "$D/fleet/nodes/pc2/secret"
printf 'tok1' > "$D/fleet/nodes/pc1/ops_token"
cat > "$D/Caddyfile" <<CADDY
{
	auto_https off
}
:$CADDY_PORT {
	handle /api/* {
		reverse_proxy api:4000 {
			stream_close_delay 1h
		}
	}
	handle /whip/* {
		reverse_proxy relay:8889 {
			stream_close_delay 1h
		}
	}
	handle /ws {
		reverse_proxy video:17880 {
			stream_close_delay 1h
		}
	}
	handle /ws-nodelay {
		reverse_proxy video:17880
	}
	handle_errors {
		@api_down {
			path /api/*
			expression \`{err.status_code} in [502, 503]\`
		}
		handle @api_down {
			reverse_proxy api:4000 {
				stream_close_delay 1h
			}
		}
	}
}
CADDY

python3 "$ROOT/test/fleet/fake_node.py" "$D/down" tok1 127.0.0.1 node-api 4000,4300,8889,9300,4012,4013 &
NODE_PID=$!
PIDS+=("$NODE_PID")
python3 "$ROOT/test/fleet/fake_node.py" "$D/hub-down" - 127.0.0.5 hub-api &
PIDS+=($!)
python3 "$ROOT/test/fleet/ws_echo.py" 17880 &
PIDS+=($!)
"${ENGINE[@]}" run -d --name slop-fleet-caddy --network host --add-host api:127.0.0.5 --add-host relay:127.0.0.5 --add-host video:127.0.0.1 -e CADDY_ADMIN=unix//run/caddy-admin/admin.sock \
  -v "$D/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$D/caddy:/run/caddy-admin" caddy:2-alpine >/dev/null
for _ in $(seq 1 20); do sudo test -S "$D/caddy/admin.sock" && break; sleep 0.5; done
start_fleet

echo "== signed requests"
is "unsigned is refused" "$(sign /node/register pc1 "$S1" '{"services":["api"]}' unsigned)" 401
is "a bad signature is refused" "$(sign /node/register pc1 "$S1" '{"services":["api"]}' badsig)" 401
is "a stale timestamp is refused" "$(sign /node/register pc1 "$S1" '{"services":["api"]}' stale)" 401
is "another node's secret is refused" "$(sign /node/register pc1 "$S2" '{"services":["api"]}')" 401
is "pc1's signature from pc2's address is refused" "$(sign /node/register pc1 "$S1" '{"services":["api"]}' from2)" 403
is "untrusted pc2 can't register api" "$(python3 -c "
import sys; sys.path.insert(0, '$ROOT/test/fleet'); import sign
print(sign.call($PORT, '/node/register', 'pc2', '$S2', {'services': ['api']}, source='127.0.0.2')[0])")" 403
is "a good registration passes, and replaying it is refused" "$(sign /node/register pc1 "$S1" '{"services":["api"]}' replay)" "200 401"
is "/routes needs the hub token" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/routes")" 401
is "/routes works with it" "$(curl -s -o /dev/null -w '%{http_code}' -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes")" 200
relay_holder() { curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c 'import sys,json; print(json.load(sys.stdin)["relay_forward"])'; }
is "/routes says no node holds the relay forward" "$(relay_holder)" None
printf 'pc1\n' | sudo tee "$D/fleet/relay-forward" >/dev/null
is "and names the node once slop-fleet-hub relay-forward wrote it" "$(relay_holder)" pc1
sudo rm -f "$D/fleet/relay-forward"

echo "== routing: a new node waits behind the hub"
wait_field "after 2 passing checks fleet calls pc1's api healthy" 'd["nodes"][0]["checks"]["api"]["healthy"]' True
wait_field "and sees the hub's own api healthy" 'd["hub"]["checks"]["api"]["healthy"]' True
sleep 2
is "but pc1 sits behind a healthy hub, so nothing is pushed: only the best tier goes to caddy" "$(upstreams)" "api:4000"
lands "and the hub keeps the traffic" hub-api
is "/routes says pc1 is behind the hub" "$(routes_field 'd["nodes"][0]["priority"], d["nodes"][0]["behind_hub"]')" "200 True"
touch "$D/hub-down"
wait_for "with the hub's api failing fleet's checks, the backup pc1 is the tier" "127.0.0.1:4000"
lands "and pc1 answers" node-api
rm -f "$D/hub-down"
wait_for "the hub healthy again takes the traffic back" "api:4000"
lands "and answers" hub-api

echo "== the node goes first once promoted, the hub is the fallback"
set_priority 10
wait_order "pc1 promoted ahead of the hub is the tier, spread by least_conn" "127.0.0.1:4000 least_conn"
lands "a healthy node takes the traffic, not the hub" node-api
touch "$D/down"
wait_order "3 failed checks take pc1 out, leaving the hub" "api:4000 least_conn"
lands "and the hub answers" hub-api
rm -f "$D/down"
wait_order "2 passing checks bring it back" "127.0.0.1:4000 least_conn"
lands "and it takes the traffic back" node-api
is "deregister is accepted" "$(sign /node/deregister pc1 "$S1" '{"services":["api"]}')" 200
is "and caddy drops pc1 right away" "$(upstreams)" "api:4000"
sign /node/register pc1 "$S1" '{"services":["api"]}' >/dev/null
wait_for "registered again" "127.0.0.1:4000"
is "off is accepted" "$(sign /node/off pc1 "$S1" '{}')" 200
is "off drops it too" "$(upstreams)" "api:4000"
is "and the state says offline-expected" "$(routes_field 'd["nodes"][0]["state"]')" offline-expected
sign /node/register pc1 "$S1" '{"services":["api"]}' >/dev/null
wait_for "registered after off" "127.0.0.1:4000"
set_priority 200
wait_order "a backup priority puts pc1 behind the hub" "api:4000 least_conn"
lands "so the hub takes the traffic" hub-api
set_priority 1
wait_order "priority 1 puts it back in front" "127.0.0.1:4000 least_conn"
lands "and the node answers" node-api
echo "== websockets stay open across fleet pushes (A1)"
"${ENGINE[@]}" exec slop-fleet-caddy caddy list-modules 2>/dev/null | grep selection_policies | sed 's/^/  caddy has /' || true
rm -f "$D/ws-go"
python3 "$ROOT/test/fleet/ws_hold.py" "$CADDY_PORT" "$D/ws-go" /ws /ws-nodelay > "$D/ws-out" 2>&1 &
WS=$!
for _ in $(seq 1 20); do [ -s "$D/ws-out" ] && break; sleep 0.25; done
is "a socket with stream_close_delay and one without are open through caddy" "$(head -n1 "$D/ws-out")" "alive alive"
for p in 150 1 150 1; do
  set_priority "$p"
  if [ "$p" = 1 ]; then wait_order "push: priority $p" "127.0.0.1:4000 least_conn"; else wait_order "push: priority $p" "api:4000 least_conn"; fi
done
touch "$D/ws-go"
wait "$WS" || true
is "after 4 pushes the socket with the delay is still open, and the one without was closed (so the test sees the bug)" "$(tail -n1 "$D/ws-out")" "alive closed"

echo "== only a node whose api has its pages gets traffic"
touch "$D/down-nopages"
wait_order "an api that says pages false is taken out" "api:4000 least_conn"
lands "so /watch and the rest stay on the hub" hub-api
rm -f "$D/down-nopages"
wait_order "pages published again puts it back" "127.0.0.1:4000 least_conn"

echo "== registrations survive a fleet restart (A0)"
printf '%s' "$S1" > "$D/pc1-secret"
printf '{"services":["agent","api","relay"]}\n' > "$D/wanted.json"
sudo env RUST_LOG=warn NODE_SECRET_FILE="$D/pc1-secret" MACHINE_NAME=pc1 HUB_IP=127.0.0.1 CTL_CHECK_SOURCE=0 PORT=14301 FLEET_URL="http://127.0.0.1:$PORT" WANTED_FILE="$D/wanted.json" DOCKER_HOST=tcp://127.0.0.1:1 "$BIN" node-ctl &
PIDS+=($!)
printf 'pc1\n' | sudo tee "$D/fleet/relay-forward" >/dev/null
is "pc1 registers api and relay" "$(sign /node/register pc1 "$S1" '{"services":["agent","api","relay"]}')" 200
wait_order "pc1's api is routed" "127.0.0.1:4000 least_conn"
wait_for "the relay route goes to the node holding the forward, and only there" "127.0.0.1:8889" 8889
is "fleet wrote its state to disk" "$(sudo test -s "$D/data/fleet.json" && echo yes)" yes
stop_fleet
sample_routes "$D/samples" 40 &
SAMPLER=$!
start_fleet
wait "$SAMPLER"
is "every sample across the restart kept pc1's api and relay" "$(sort -u "$D/samples")" "127.0.0.1:4000 | 127.0.0.1:8889"
is "/routes still has pc1's services" "$(routes_field '" ".join(d["nodes"][0]["services"])')" "agent api relay"
is "and says fleet saves its state and has finished a check round" "$(routes_field 'd["saving"], d["ready"]')" "True True"

echo "== a fleet that lost its state is healed by the node (A0)"
stop_fleet
sudo rm -f "$D/data/fleet.json"
sample_routes "$D/samples-lost" 24 &
SAMPLER=$!
start_fleet
wait "$SAMPLER"
is "the relay route never fell back to the hub's relay:8889, which doesn't exist" "$(cut -d'|' -f2 "$D/samples-lost" | sort -u | tr -d ' ')" "127.0.0.1:8889"
wait_order "node-ctl sends pc1's registration again and its api is routed" "127.0.0.1:4000 least_conn" 60
is "/routes has pc1's services again" "$(routes_field '" ".join(d["nodes"][0]["services"])')" "agent api relay"
sudo rm -f "$D/fleet/relay-forward"
wait_field "with no forward, fleet sees the hub has no relay of its own" 'd["hub"]["checks"]["relay"]["healthy"]' False
wait_for "so the relay goes to the best healthy tier, pc1" "127.0.0.1:8889" 8889

echo "== replicas: three api instances on pc1 share the traffic"
printf '{"services":["agent","api","relay"],"replicas":{"api":3}}\n' > "$D/wanted.json"
is "pc1 registers 3 api instances" "$(sign /node/register pc1 "$S1" '{"services":["agent","api","relay"],"replicas":{"api":3}}')" 200
is "a count of 9 is refused" "$(sign /node/register pc1 "$S1" '{"services":["agent","api","relay"],"replicas":{"api":9}}')" 400
is "and a count for a service it doesn't register" "$(sign /node/register pc1 "$S1" '{"services":["agent","relay"],"replicas":{"api":2}}')" 400
wait_order "caddy gets all three instances, least_conn" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
is "60 requests land on all three" "$(spread)" "node-api node-api:4012 node-api:4013"
is "/routes has a check per instance" "$(routes_field '" ".join(sorted(d["nodes"][0]["checks"]))')" "api api-2 api-3 relay"
is "and the count" "$(routes_field 'd["nodes"][0]["replicas"]["api"]')" 3
touch "$D/down-4013"
wait_order "one down leaves two" "127.0.0.1:4000 127.0.0.1:4012 least_conn"
is "which share the traffic" "$(spread)" "node-api node-api:4012"
rm -f "$D/down-4013"
wait_order "back to three" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
touch "$D/down"
wait_order "all three down: the hub's tier" "api:4000 least_conn"
lands "and the hub answers" hub-api
rm -f "$D/down"
wait_order "all three back" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
printf '{"services":["agent","api","relay"]}\n' > "$D/wanted.json"
is "an older registration with no replicas means one" "$(sign /node/register pc1 "$S1" '{"services":["agent","api","relay"]}')" 200
wait_order "so only the first instance stays" "127.0.0.1:4000 least_conn"
is "and its other checks are gone" "$(routes_field '" ".join(sorted(d["nodes"][0]["checks"]))')" "api relay"
printf '{"services":["agent","api","relay"],"replicas":{"api":3}}\n' > "$D/wanted.json"
sign /node/register pc1 "$S1" '{"services":["agent","api","relay"],"replicas":{"api":3}}' >/dev/null
wait_order "three again" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"

echo "== rolls: one drain at a time, never the last healthy instance"
is "an unsigned roll is refused" "$(roll 2 restarting unsigned)" 401
is "pc1's roll from pc2's address is refused" "$(roll 2 restarting from2)" 403
is "untrusted pc2 can't roll anything" "$(python3 -c "
import sys; sys.path.insert(0, '$ROOT/test/fleet'); import sign
print(sign.call($PORT, '/node/roll', 'pc2', '$S2', {'service': 'api', 'i': 1, 'phase': 'restarting'}, source='127.0.0.2')[0])")" 403
is "a roll of an instance pc1 didn't register is refused" "$(roll 4 restarting)" 409
is "pc1 drains api-2" "$(roll 2 restarting)" 200
is "and api-2 left caddy before the answer came back" "$(order)" "127.0.0.1:4000 127.0.0.1:4013 least_conn"
is "a second drain of api is refused while one is draining" "$(roll 3 restarting)" 409
is "/rolls shows it active" "$(rolls_field '[(r["service"], r["k"], r["n"], r["phase"], r["instance"]) for r in d["active"]]')" "[('api', 2, 3, 'restarting', 2)]"
is "and the drain with its lease" "$(rolls_field '[(x["machine"], x["i"], x["until"] - x["since"]) for x in d["draining"]]')" "[('pc1', 2, 180)]"
is "/rolls needs a token" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/rolls")" 401
stop_fleet
start_fleet
wait_field "fleet came back and finished a check round" 'd["ready"]' True
sleep 1
is "a fleet restart keeps api-2 drained" "$(order)" "127.0.0.1:4000 127.0.0.1:4013 least_conn"
is "done brings api-2 back once fleet sees it pass twice" "$(roll 2 done)" 200
is "in the same push" "$(order)" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
is "pc1 drains api-3" "$(roll 3 restarting)" 200
touch "$D/down-4013"
is "done while api-3 fails its health is refused, after 15s" "$(roll 3 done)" 409
is "and api-3 stays out" "$(order)" "127.0.0.1:4000 127.0.0.1:4012 least_conn"
rm -f "$D/down-4013"
is "done once it is healthy again" "$(roll 3 done)" 200
is "and all three are back" "$(order)" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
is "/rolls has nothing active once 3/3 is done" "$(rolls_field 'len(d["active"]), d["recent"][0]["phase"], d["recent"][0]["k"]')" "0 done 3"
touch "$D/hub-down" "$D/down-4012" "$D/down-4013"
wait_order "with api-2, api-3 and the hub's api failing, pc1's first instance is all that is left" "127.0.0.1:4000 least_conn"
wait_field "and fleet sees the hub's api down" 'd["hub"]["checks"]["api"]["healthy"]' False
is "so draining it is refused" "$(roll 1 restarting)" 409
rm -f "$D/hub-down" "$D/down-4012" "$D/down-4013"
wait_order "everything back" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
wait_field "the hub's api too" 'd["hub"]["checks"]["api"]["healthy"]' True
is "/hub/roll needs the hub's token" "$(hub_roll restarting wrong)" 401
is "the hub drains its own api while pc1's three are healthy" "$(hub_roll restarting)" 200
is "and finishes it" "$(hub_roll done)" 200
is "/hub/kick pushes now" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/hub/kick")" 200
is "/rolls keeps every step" "$(rolls_field '" ".join(e["phase"] for e in reversed(d["recent"]))')" "restarting done restarting done restarting done"

echo "== builds"
is "fleet's health says its build" "$(curl -s "http://127.0.0.1:$PORT/health" | python3 -c 'import sys,json; print(json.load(sys.stdin)["build"])')" newbuild
is "/routes flags a node on an older image than the hub" "$(curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c 'import sys,json; n=json.load(sys.stdin)["nodes"][0]; print(n["stale"], n["agent_build"], n["stale_builds"])')" "True oldbuild {'agent': 'oldbuild'}"

echo "== the Caddyfile's hub fallback (handle_errors)"
is "fleet never rewrites the fallback" "$(caddy_config | python3 "$ROOT/test/fleet/caddy_routes.py" errors 4000)" "api:4000"
is "pc1's three instances are the tier" "$(order)" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn"
sudo kill -9 "$NODE_PID"
got=""
for _ in $(seq 1 10); do got="$got $(curl -s -m 5 "http://127.0.0.1:$CADDY_PORT/api/health" || echo failed)"; done
is "pc1 killed between checks: every request still answers, from the hub" "$got" " hub-api hub-api hub-api hub-api hub-api hub-api hub-api hub-api hub-api hub-api"
wait_order "and fleet takes the dead node out" "api:4000 least_conn"
is "the fallback is still the hub's" "$(caddy_config | python3 "$ROOT/test/fleet/caddy_routes.py" errors 4000)" "api:4000"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
