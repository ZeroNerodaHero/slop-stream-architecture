#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
BIN="${FLEET_BIN:-$ROOT/target/debug/api}"
PORT=14410
CADDY_PORT=18090
PG_PORT=15439
REDIS_PORT=16389
ROOM=rolltest
RECONNECT_MAX="${RECONNECT_MAX:-2}"
D="$(mktemp -d)"
P="$D/procs"
PASS=0
FAIL=0
PIDS=()
FLEET_PID=""
NAMES="api api-2 api-3 chat chat-2"
F="$ROOT/test/fleet"

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
at_most() { if [ -n "$2" ] && awk -v a="$2" -v b="$3" 'BEGIN { exit !(a + 0 <= b + 0) }'; then ok "$1"; else bad "$1 (got '$2', want at most $3)"; fi; }
at_least() { if [ -n "$2" ] && awk -v a="$2" -v b="$3" 'BEGIN { exit !(a + 0 >= b + 0) }'; then ok "$1"; else bad "$1 (got '$2', want at least $3)"; fi; }
sign() { python3 "$F/sign.py" "$PORT" "$@"; }
caddy_config() { sudo curl -s --unix-socket "$D/caddy/admin.sock" http://localhost/config/apps/http/servers; }
order() { caddy_config | python3 "$F/caddy_routes.py" order "${1:-4000}"; }
dials() { caddy_config | python3 "$F/caddy_routes.py" set "${1:-4000}"; }
routes_field() { curl -s -m 5 -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/routes" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
rolls_json() { curl -s -m 5 -H 'authorization: Bearer hubtok' "http://127.0.0.1:$PORT/rolls"; }
procs() { FAKE_PROCS="$P" FAKE_BIN="$BIN" "$F/fake-docker-procs" "$@"; }
build_of() { curl -s -m 3 "$1" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("build"))' 2>/dev/null || echo none; }
health_url() {
  case "$1" in
    api) echo "http://127.0.0.1:4000/api/health" ;;
    api-*) echo "http://127.0.0.1:$((4010 + ${1#api-}))/api/health" ;;
    chat) echo "http://127.0.0.1:4100/health" ;;
    chat-*) echo "http://127.0.0.1:$((4020 + ${1#chat-}))/health" ;;
    hub-api) echo "http://127.0.0.5:4000/api/health" ;;
    hub-chat) echo "http://127.0.0.5:4100/health" ;;
  esac
}
wait_healthy() {
  local name="$1" n="${2:-240}"
  for _ in $(seq 1 "$n"); do
    curl -sf -m 3 -o /dev/null "$(health_url "$name")" && return 0
    procs proc-alive "$name" || { echo "  $name exited while starting:" >&2; tail -n 20 "$P/$name.log" >&2; return 1; }
    sleep 0.5
  done
  echo "  $name never answered $(health_url "$name"):" >&2
  tail -n 20 "$P/$name.log" >&2
  return 1
}
wait_order() {
  local what="$1" want="$2" port="${3:-4000}" got=""
  for _ in $(seq 1 "${4:-60}"); do
    got="$(order "$port")"
    if [ "$got" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$got', want '$want')"
}
wait_dials() {
  local what="$1" want="$2" port="$3" got=""
  for _ in $(seq 1 60); do
    got="$(dials "$port")"
    if [ "$got" = "$want" ]; then ok "$what"; return; fi
    sleep 0.5
  done
  bad "$what (got '$got', want '$want')"
}
wait_file() { for _ in $(seq 1 "${2:-120}"); do [ -s "$1" ] && return 0; sleep 0.25; done; return 1; }
field() { awk -v k="$1" '$1 == k { $1 = ""; sub(/^ /, ""); print; exit }' "$2"; }
node_py() {
  env PATH="$D/bin:$PATH" SLOP_NODE_DIR="$D/node" SLOP_NODE_NO_SUDO=1 SLOP_FLEET_PORT="$PORT" SLOP_ROLL_FILE="$D/roll.json" \
    SLOP_DOCKER="$D/bin/docker" SLOP_ROLL_TIMES="${ROLL_TIMES:-}" FAKE_PROCS="$P" FAKE_BIN="$BIN" \
    TAG="${TAG:-}" API_FAIL_START="${API_FAIL_START:-}" python3 -B "$ROOT/scripts/fleet/node.py" "$@"
}
start_fleet() {
  sudo env RUST_LOG=info BUILD=hubbuild FLEET_DIR="$D/fleet" DATA_DIR="$D/data" PORT="$PORT" CADDY_ADMIN_SOCKET="$D/caddy/admin.sock" OPS_TOKEN=hubtok \
    FLEET_SCALE_REALTIME=1 FLEET_HUB_PROBE_HOSTS=api=127.0.0.5,chat=127.0.0.5,events=127.0.0.5,home=127.0.0.5,relay=127.0.0.5 "$BIN" fleet >>"$D/fleet.log" 2>&1 &
  FLEET_PID=$!
  PIDS+=("$FLEET_PID")
  for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$PORT/health" && return 0; sleep 0.5; done
  echo "fleet didn't start:" >&2
  tail -n 30 "$D/fleet.log" >&2
  return 1
}
start_sampler() {
  rm -f "$D/sampler.stop"
  (
    while [ ! -e "$D/sampler.stop" ]; do
      rolls_json >>"$1" 2>/dev/null || true
      echo >>"$1"
      sleep 0.5
    done
  ) &
  SAMPLER=$!
  PIDS+=("$SAMPLER")
}
stop_sampler() { touch "$D/sampler.stop"; wait "$SAMPLER" 2>/dev/null || true; }

dump_logs() {
  echo
  echo "== logs (the test failed; these are the tails that usually say why)"
  for f in "$D/roll1.out" "$D/roll2.out"; do
    [ -s "$f" ] && { echo "-- $(basename "$f") (node.py)"; cat "$f"; }
  done
  [ -s "$D/fleet.log" ] && { echo "-- fleet"; grep -v ' DEBUG ' "$D/fleet.log" | tail -n 80; }
  [ -s "$P/events.log" ] && { echo "-- fake docker: instance stops and starts"; cat "$P/events.log"; }
  for n in hub-api hub-chat $NAMES; do
    [ -s "$P/$n.log" ] && { echo "-- $n"; grep -Ev ' (DEBUG|TRACE) ' "$P/$n.log" | tail -n 25; }
  done
  for f in "$D"/load*.report "$D"/ws*.report; do
    [ -s "$f" ] && { echo "-- $(basename "$f")"; cat "$f"; }
  done
  [ -s "$D/caddy.log" ] && { echo "-- caddy"; tail -n 40 "$D/caddy.log"; }
  return 0
}

cleanup() {
  local rc=$?
  if [ "$FAIL" -gt 0 ] || [ "$rc" -ne 0 ]; then
    "${ENGINE[@]}" logs slop-roll-caddy >"$D/caddy.log" 2>&1 || true
    dump_logs
  fi
  touch "$D/load1.stop" "$D/load2.stop" "$D/ws.stop" "$D/sampler.stop" 2>/dev/null || true
  for f in "$P"/*.pid; do [ -e "$f" ] && kill -KILL "$(cat "$f")" 2>/dev/null; done
  for p in "${PIDS[@]}"; do sudo kill "$p" 2>/dev/null || true; done
  "${ENGINE[@]}" rm -f slop-roll-caddy slop-roll-pg slop-roll-redis >/dev/null 2>&1 || true
  sudo rm -rf "$D"
}
trap cleanup EXIT

[ -x "$BIN" ] || { echo "build the api first: cargo build -p api" >&2; exit 1; }
for p in 4000 4012 4013 4100 4022 "$PORT" "$CADDY_PORT" "$PG_PORT" "$REDIS_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "127.0.0.1:$p is already taken: roll-test.sh needs it free" >&2; exit 1; fi
done
"${ENGINE[@]}" rm -f slop-roll-caddy slop-roll-pg slop-roll-redis >/dev/null 2>&1 || true
mkdir -p "$P" "$D/fleet/nodes/pc1" "$D/data" "$D/caddy" "$D/pages" "$D/node/secrets" "$D/bin"

echo "== set up: postgres, redis, caddy, fleet, a hub and a node with 3 api and 2 chat"
"${ENGINE[@]}" run -d --name slop-roll-pg --network host -e POSTGRES_USER=stream -e POSTGRES_PASSWORD=rolltestpw -e POSTGRES_DB=stream \
  postgres:17-alpine -c port="$PG_PORT" -c listen_addresses=127.0.0.1 >/dev/null
"${ENGINE[@]}" run -d --name slop-roll-redis --network host redis:7-alpine redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --save '' --appendonly no >/dev/null
for _ in $(seq 1 120); do "${ENGINE[@]}" exec slop-roll-pg pg_isready -h 127.0.0.1 -p "$PG_PORT" -U stream >/dev/null 2>&1 && break; sleep 0.5; done
"${ENGINE[@]}" exec slop-roll-pg pg_isready -h 127.0.0.1 -p "$PG_PORT" -U stream >/dev/null || { echo "postgres didn't come up" >&2; exit 1; }
for _ in $(seq 1 60); do "${ENGINE[@]}" exec slop-roll-redis redis-cli -p "$REDIS_PORT" ping 2>/dev/null | grep -q PONG && break; sleep 0.5; done

printf '<!doctype html><title>roll-test</title>\n' > "$D/pages/index.html"
cat > "$P/app.env" <<ENV
DATABASE_URL=postgres://stream:rolltestpw@127.0.0.1:$PG_PORT/stream
REDIS_URL=redis://127.0.0.1:$REDIS_PORT/0
VIDEO_URL=http://127.0.0.1:9
S3_ENDPOINT=http://127.0.0.1:9
S3_ACCESS_KEY=rolltest
S3_SECRET_KEY=rolltest
PAGES_DIR=$D/pages
RATE_LIMITS=off
DRAIN_GRACE=2
TIMINGS_PORT=0
ENV_NAME=roll-test
RUST_LOG=info
ENV
cat > "$P/config.json" <<'JSON'
{"name":"stream","services":{
"api":{"container_name":"api-${NODE_NAME:?}","image":"${IMAGES:-}stream-api:${TAG:-latest}","restart":"unless-stopped","stop_grace_period":"40s","environment":{"MACHINE_NAME":"${NODE_NAME:?}","PORT":"4000"},"ports":["${NODE_IP:?}:4000:4000"],"networks":{"default":null}},
"chat":{"container_name":"chat-${NODE_NAME:?}","image":"${IMAGES:-}stream-api:${TAG:-latest}","command":["chat"],"environment":{"PORT":"4100"},"ports":["${NODE_IP:?}:4100:4100"],"networks":{"default":null}},
"agent":{"container_name":"agent-${NODE_NAME:?}","image":"${IMAGES:-}stream-api:${TAG:-latest}","environment":{"TIMINGS_FROM":"api=http://api:9300,chat=http://chat:9300","HEALTH_FROM":"chat=http://chat:4100/health","COUNTS_FROM":"events=http://events:4100/online"},"networks":{"default":null}},
"relay":{"container_name":"relay-${NODE_NAME:?}","image":"${IMAGES:-}stream-relay:${TAG:-latest}","environment":{"API_URL":"http://api:4000"}}
}}
JSON

procs proc-start hub-api old
wait_healthy hub-api || exit 1
ok "the hub's api is up on 127.0.0.5:4000 and has migrated the database"
for n in hub-chat $NAMES; do procs proc-start "$n" old; done
for n in hub-chat $NAMES; do wait_healthy "$n" || exit 1; done
ok "the node's api, api-2, api-3, chat and chat-2 answer on 4000, 4012, 4013, 4100 and 4022, and the hub's chat on 127.0.0.5:4100"

code="$(curl -s -o /dev/null -D "$D/signup.h" -w '%{http_code}' -H 'content-type: application/json' -d "{\"name\":\"$ROOM\",\"password\":\"roll-test-pw-1!\"}" http://127.0.0.5:4000/api/signup)"
is "a test account signs up" "$code" 201
sed -n 's/^[Ss]et-[Cc]ookie: login=\([^;]*\);.*/\1/p' "$D/signup.h" | tr -d '\r' | head -n1 > "$D/cookie"
[ -s "$D/cookie" ] || { echo "signup gave no login cookie" >&2; exit 1; }

cat > "$D/Caddyfile" <<CADDY
{
	auto_https off
}

(real_ip) {
	header_up X-Forwarded-For {client_ip}
}

:$CADDY_PORT {
	handle /api/* {
		reverse_proxy api:4000 {
			stream_close_delay 1h
			import real_ip
		}
	}

	@rt path /rt /rt/*
	handle @rt {
		reverse_proxy chat:4100 {
			stream_close_delay 1h
			import real_ip
		}
	}

	handle_errors {
		@api_down {
			path /api/*
			not path /api/streams /api/metrics
			expression \`{err.status_code} in [502, 503]\`
		}
		handle @api_down {
			reverse_proxy api:4000 {
				stream_close_delay 1h
				import real_ip
			}
		}
		@chat_down {
			path /chat/* /rt /rt/*
			expression \`{err.status_code} in [502, 503]\`
		}
		handle @chat_down {
			reverse_proxy chat:4100 {
				stream_close_delay 1h
				import real_ip
			}
		}
	}
}
CADDY
"${ENGINE[@]}" run -d --name slop-roll-caddy --network host --add-host api:127.0.0.5 --add-host chat:127.0.0.5 -e CADDY_ADMIN=unix//run/caddy-admin/admin.sock \
  -v "$D/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$D/caddy:/run/caddy-admin" caddy:2-alpine >/dev/null
for _ in $(seq 1 40); do sudo test -S "$D/caddy/admin.sock" && break; sleep 0.5; done
sudo test -S "$D/caddy/admin.sock" || { echo "caddy didn't start" >&2; exit 1; }

printf 'pc1\t127.0.0.1\tK1=\tyes\t0\tno\t10\n' > "$D/fleet/registry.tsv"
S1="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$S1" > "$D/fleet/nodes/pc1/secret"
start_fleet || exit 1
for _ in $(seq 1 30); do [ "$(routes_field 'd["ready"]' 2>/dev/null)" = True ] && break; sleep 0.5; done
is "pc1 registers 3 api and 2 chat" "$(sign /node/register pc1 "$S1" '{"services":["api","chat"],"replicas":{"api":3,"chat":2}}')" 200
wait_order "fleet pushes pc1's three api instances as the tier, least_conn" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn" 4000
wait_dials "and its two chat instances for /rt" "127.0.0.1:4022 127.0.0.1:4100" 4100

printf 'NODE_NAME=pc1\nNODE_IP=127.0.0.1\nHUB_IP=127.0.0.1\nNODE_TRUSTED=yes\nNODE_REPLICA=no\n' > "$D/node/pair.env"
printf '%s\n' "$S1" > "$D/node/node_secret"
printf 'NODE_SERVICES=agent,api,chat\nREPLICAS=api=3,chat=2\nIMAGES=test/\n' > "$D/node/node.env"
ln -s "$F/fake-docker-procs" "$D/bin/docker"
printf '#!/bin/sh\necho "roll-test: no ssh here" >&2\nexit 255\n' > "$D/bin/ssh"
chmod +x "$D/bin/ssh"

echo "== a roll of api and chat under load"
python3 -B "$F/load.py" run --port "$CADDY_PORT" --clients 20 --cookie "$D/cookie" --name "$ROOM" --out "$D/load1.jsonl" --ready "$D/load1.ready" --stop "$D/load1.stop" &
LOAD=$!
PIDS+=("$LOAD")
python3 -B "$F/ws_client.py" run --port "$CADDY_PORT" --room "$ROOM" --cookie "$D/cookie" --post-ports 4100,4022 --out "$D/ws.json" --ready "$D/ws.ready" --stop "$D/ws.stop" &
WS=$!
PIDS+=("$WS")
wait_file "$D/load1.ready" || { echo "load.py didn't start" >&2; exit 1; }
wait_file "$D/ws.ready" || { echo "ws_client.py never subscribed through caddy" >&2; exit 1; }
sleep 4
start_sampler "$D/rolls1.jsonl"
if TAG=new node_py --roll api,chat >"$D/roll1.out" 2>&1; then rc=0; else rc=$?; fi
is "node.py --roll api,chat finishes" "$rc" 0
sleep 4
stop_sampler
touch "$D/load1.stop" "$D/ws.stop"
wait "$LOAD" || true
wait "$WS" || true

python3 -B "$F/load.py" report --records "$D/load1.jsonl" --events "$P/events.log" --instances "${NAMES// /,}" > "$D/load1.report"
at_least "the load ran" "$(field requests "$D/load1.report")" 1000
is "zero failed requests: no 502, no 503, no connection errors" "$(field failed "$D/load1.report")" 0
grep '^failure ' "$D/load1.report" | sed 's/^/       /' || true
at_least "writes went through during the roll" "$(field writes "$D/load1.report")" 20
is "the hub got none of it: the node always had two or more healthy instances" "$(field hub "$D/load1.report")" 0
for n in $NAMES; do
  is "$n served before its restart and after it" "$(awk -v n="$n" '$1 == "served" && $2 == n { print $3, $4 }' "$D/load1.report")" "before after"
done
for n in $NAMES; do
  is "$n's health ends on build new" "$(build_of "$(health_url "$n")")" new
done

events_of() {
  python3 - "$1" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
ev = [e for e in reversed(d["recent"]) if e["machine"] == "pc1" and e["service"] == sys.argv[2]]
print(" ".join(f'{e["k"]}/{e["n"]}:{e["phase"]}' for e in ev))
PY
}
rolls_json > "$D/rolls1.json"
is "fleet's events: api 1/3 to 3/3, each restarting then done" "$(events_of "$D/rolls1.json" api)" "1/3:restarting 1/3:done 2/3:restarting 2/3:done 3/3:restarting 3/3:done"
is "fleet's events: chat 1/2 to 2/2, each restarting then done" "$(events_of "$D/rolls1.json" chat)" "1/2:restarting 1/2:done 2/2:restarting 2/2:done"
is "nothing is draining or active once it is over" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(len(d["draining"]), len(d["active"]))' "$D/rolls1.json")" "0 0"
python3 - "$D/rolls1.jsonl" > "$D/rolls1.seen" <<'PY'
import json, sys
most = {}
seen = set()
for line in open(sys.argv[1]):
    line = line.strip()
    if not line:
        continue
    try:
        d = json.loads(line)
    except ValueError:
        continue
    per = {}
    for l in d.get("draining", []):
        per[l["service"]] = per.get(l["service"], 0) + 1
    for s, n in per.items():
        most[s] = max(most.get(s, 0), n)
    for r in d.get("active", []):
        if r["machine"] == "pc1":
            seen.add(f'{r["service"]}:{r["k"]}/{r["n"]}:{r["phase"]}')
print("most", max(most.values(), default=0))
print("seen", " ".join(sorted(s for s in seen if s.endswith(":restarting"))))
PY
at_most "/rolls never showed two instances of one service draining at once" "$(field most "$D/rolls1.seen")" 1
is "/rolls showed each step while it ran" "$(field seen "$D/rolls1.seen")" "api:1/3:restarting api:2/3:restarting api:3/3:restarting chat:1/2:restarting chat:2/2:restarting"
is ".roll.json ends on chat 2/2 done" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["service"], d["k"], d["n"], d["phase"])' "$D/roll.json")" "chat 2 2 done"
is "the fake docker never had two instances of one service down at once" "$(awk '
  $2 == "stopping" { split($3, a, "-"); r = a[1]; if (r == "hub") next; down[r]++; if (down[r] > most) most = down[r] }
  $2 == "started" { split($3, a, "-"); r = a[1]; if (r in down && down[r] > 0) down[r]-- }
  END { print most + 0 }' "$P/events.log")" 1

python3 -B "$F/ws_client.py" report --out "$D/ws.json" > "$D/ws.report"
at_least "lines were posted through chat's /rt while it rolled" "$(field posted "$D/ws.report")" 10
is "the /rt socket through caddy got every line posted" "$(field missing "$D/ws.report")" 0
is "none twice" "$(field doubled "$D/ws.report")" 0
is "in order" "$(field out_of_order "$D/ws.report")" 0
at_least "it was closed with 1001 when its chat instance drained" "$(field closes_1001 "$D/ws.report")" 1
at_most "at most once per chat instance" "$(field most_1001_on_one_instance "$D/ws.report")" 1
is "and never any other way" "$(field other_closes "$D/ws.report")" 0
at_most "it came back within ${RECONNECT_MAX}s each time (seconds, close to subscribed)" "$(field slowest_reconnect "$D/ws.report")" "$RECONNECT_MAX"
is "and no reconnect failed" "$(field listener_errors "$D/ws.report")" 0
printf '       socket on: %s; closes: %s\n' "$(field connections "$D/ws.report")" "$(field closes "$D/ws.report")"

echo "== a bad image: api-2 exits at once, goes back, the roll stops"
wait_order "every api instance is routed before the second roll" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn" 4000
python3 -B "$F/load.py" run --port "$CADDY_PORT" --clients 20 --cookie "$D/cookie" --name "$ROOM" --out "$D/load2.jsonl" --ready "$D/load2.ready" --stop "$D/load2.stop" &
LOAD=$!
PIDS+=("$LOAD")
wait_file "$D/load2.ready" || { echo "load.py didn't start" >&2; exit 1; }
sleep 2
if API_FAIL_START=1 TAG=newer node_py --roll api >"$D/roll2.out" 2>&1; then rc=0; else rc=$?; fi
is "node.py exits non-zero" "$([ "$rc" -ne 0 ] && echo nonzero || echo zero)" nonzero
is "and says why" "$(grep -c "roll stopped: api-2 didn't come up on newer" "$D/roll2.out" || true)" 1
is "with the failed instance's last log lines" "$(grep -c 'this build exits at once' "$D/roll2.out" || true)" 1
wait_order "api-2 is routed again" "127.0.0.1:4000 127.0.0.1:4012 127.0.0.1:4013 least_conn" 4000
sleep 2
touch "$D/load2.stop"
wait "$LOAD" || true
is "api-2 runs the build it ran before" "$(build_of "$(health_url api-2)")" new
is "api went ahead to newer before it" "$(build_of "$(health_url api)")" newer
is "api-3 was never touched" "$(build_of "$(health_url api-3)")" new
rolls_json > "$D/rolls2.json"
is "fleet's last api event is api-2 rolled-back" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); e=[e for e in d["recent"] if e["service"] == "api"][0]; print(e["i"], e["k"], e["n"], e["phase"])' "$D/rolls2.json")" "2 2 3 rolled-back"
is "and nothing stays drained" "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["draining"]))' "$D/rolls2.json")" 0
is ".roll.json says rolled-back on instance 2" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["phase"], d["instance"])' "$D/roll.json")" "rolled-back 2"
is "TAG is pinned to new, the tag it ran before, in node.env" "$(awk -F= '$1 == "TAG" { print $2 }' "$D/node/node.env")" new
python3 -B "$F/load.py" report --records "$D/load2.jsonl" --events "$P/events.log" --instances api > "$D/load2.report"
is "the load saw zero failures through the bad image too" "$(field failed "$D/load2.report")" 0
grep '^failure ' "$D/load2.report" | sed 's/^/       /' || true
is "and the hub still got nothing" "$(field hub "$D/load2.report")" 0

echo
echo "roll-test: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
