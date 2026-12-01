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
upstreams() { sudo curl -s --unix-socket "$D/caddy/admin.sock" http://localhost/config/apps/http/servers | python3 -c 'import sys,re; print(" ".join(sorted(set(re.findall(r"\"dial\":\"([^\"]+)\"", sys.stdin.read())))))'; }
order() { sudo curl -s --unix-socket "$D/caddy/admin.sock" http://localhost/config/apps/http/servers | python3 -c '
import sys, json
def walk(v):
    if isinstance(v, dict):
        if v.get("handler") == "reverse_proxy":
            yield v
        for x in v.values():
            yield from walk(x)
    elif isinstance(v, list):
        for x in v:
            yield from walk(x)
for h in walk(json.load(sys.stdin)):
    print(" ".join(u["dial"] for u in h.get("upstreams", [])), (h.get("load_balancing") or {}).get("selection_policy", {}).get("policy", "-"))
'; }
lands() {
  local got=""
  for _ in $(seq 1 30); do got="$(curl -s "http://127.0.0.1:$CADDY_PORT/api/health" || true)"; [ "$got" = "$2" ] && break; sleep 0.5; done
  is "$1" "$got" "$2"
}
wait_order() {
  local what="$1" want="$2"
  for _ in $(seq 1 30); do
    if [ "$(order)" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$(order)', want '$want')"
}
wait_for() {
  local what="$1" want="$2"
  for _ in $(seq 1 30); do
    if [ "$(upstreams)" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$(upstreams)', want '$want')"
}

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
printf '{\n\tauto_https off\n}\n:%s {\n\thandle /api/* {\n\t\treverse_proxy api:4000\n\t}\n}\n' "$CADDY_PORT" > "$D/Caddyfile"

python3 "$ROOT/test/fleet/fake_node.py" "$D/down" tok1 &
NODE_PID=$!
PIDS+=("$NODE_PID")
python3 "$ROOT/test/fleet/fake_node.py" "$D/hub-down" - 127.0.0.5 hub-api &
PIDS+=($!)
"${ENGINE[@]}" run -d --name slop-fleet-caddy --network host --add-host api:127.0.0.5 -e CADDY_ADMIN=unix//run/caddy-admin/admin.sock \
  -v "$D/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$D/caddy:/run/caddy-admin" caddy:2-alpine >/dev/null
for _ in $(seq 1 20); do sudo test -S "$D/caddy/admin.sock" && break; sleep 0.5; done
sudo env RUST_LOG=warn BUILD=newbuild FLEET_DIR="$D/fleet" DATA_DIR="$D/data" PORT="$PORT" CADDY_ADMIN_SOCKET="$D/caddy/admin.sock" OPS_TOKEN=hubtok "$BIN" fleet &
PIDS+=($!)
for _ in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$PORT/health" && break; sleep 0.5; done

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

echo "== routing"
wait_for "after 2 passing checks caddy sends api traffic to pc1" "127.0.0.1:4000 api:4000"
got=""
for _ in $(seq 1 20); do got="$(curl -s "http://127.0.0.1:$CADDY_PORT/api/health" || true)"; [ "$got" = hub-api ] && break; sleep 0.5; done
is "a request through caddy still lands on the hub, which a new pc1 sits behind" "$got" hub-api
touch "$D/down"
wait_for "3 failed checks take pc1 out" "api:4000"
rm -f "$D/down"
wait_for "2 passing checks bring it back" "127.0.0.1:4000 api:4000"
is "deregister is accepted" "$(sign /node/deregister pc1 "$S1" '{"services":["api"]}')" 200
is "and caddy drops pc1 right away" "$(upstreams)" "api:4000"
sign /node/register pc1 "$S1" '{"services":["api"]}' >/dev/null
wait_for "registered again" "127.0.0.1:4000 api:4000"
is "off is accepted" "$(sign /node/off pc1 "$S1" '{}')" 200
is "off drops it too" "$(upstreams)" "api:4000"
is "and the state says offline-expected" "$(curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c 'import sys,json; print(json.load(sys.stdin)["nodes"][0]["state"])')" offline-expected

echo "== a new node waits behind the hub until it is promoted"
sign /node/register pc1 "$S1" '{"services":["api"]}' >/dev/null
wait_order "pc1 joined without a priority, so it sits behind the hub" "api:4000 127.0.0.1:4000 first"
lands "and the hub keeps the traffic" hub-api
is "/routes says pc1 is behind the hub" "$(curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c 'import sys,json; n=json.load(sys.stdin)["nodes"][0]; print(n["priority"], n["behind_hub"])')" "200 True"

echo "== the node goes first once promoted, the hub is the fallback"
awk -F'\t' -v OFS='\t' '$1 == "pc1" { while (NF < 7) $(NF + 1) = "no"; $7 = 10 } { print }' "$D/fleet/registry.tsv" > "$D/reg.tmp" && sudo mv "$D/reg.tmp" "$D/fleet/registry.tsv"
wait_order "pc1 promoted ahead of the hub, picked first" "127.0.0.1:4000 api:4000 first"
lands "a healthy node takes the traffic, not the hub" node-api
touch "$D/down"
lands "while pc1 fails its checks the hub answers" hub-api
wait_order "and fleet takes pc1 out, leaving the hub" "api:4000 first"
rm -f "$D/down"
wait_order "pc1 healthy again goes back in front" "127.0.0.1:4000 api:4000 first"
lands "and takes the traffic back" node-api
awk -F'\t' -v OFS='\t' '$1 == "pc1" { while (NF < 7) $(NF + 1) = ""; $7 = 200 } { print }' "$D/fleet/registry.tsv" > "$D/reg.tmp" && sudo mv "$D/reg.tmp" "$D/fleet/registry.tsv"
wait_order "a backup priority puts pc1 behind the hub" "api:4000 127.0.0.1:4000 first"
lands "so the hub takes the traffic" hub-api
awk -F'\t' -v OFS='\t' '$1 == "pc1" { $7 = 1 } { print }' "$D/fleet/registry.tsv" > "$D/reg.tmp" && sudo mv "$D/reg.tmp" "$D/fleet/registry.tsv"
wait_order "priority 1 puts it back in front" "127.0.0.1:4000 api:4000 first"
lands "and the node answers" node-api
echo "== only a node whose api has its pages gets traffic"
touch "$D/down-nopages"
wait_order "an api that says pages false is taken out" "api:4000 first"
lands "so /watch and the rest stay on the hub" hub-api
rm -f "$D/down-nopages"
wait_order "pages published again puts it back" "127.0.0.1:4000 api:4000 first"

echo "== builds"
is "fleet's health says its build" "$(curl -s "http://127.0.0.1:$PORT/health" | python3 -c 'import sys,json; print(json.load(sys.stdin)["build"])')" newbuild
is "/routes flags a node on an older image than the hub" "$(curl -s -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c 'import sys,json; n=json.load(sys.stdin)["nodes"][0]; print(n["stale"], n["agent_build"], n["stale_builds"])')" "True oldbuild {'agent': 'oldbuild'}"

sudo kill "$NODE_PID"
is "a node that dies between checks fails over to the hub on the next request" "$(curl -s -m 5 "http://127.0.0.1:$CADDY_PORT/api/health" || true)" hub-api
wait_order "and fleet takes the dead node out" "api:4000 first"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
