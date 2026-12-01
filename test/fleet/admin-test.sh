#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
BIN="${FLEET_BIN:-$ROOT/target/debug/api}"
SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"
CTL_PORT=14391
PROXY_PORT=12385
DB_PORT=15433
FLEET_PORT=14410
D="$(mktemp -d)"
PIDS=()
TAG="fleet-admin-test-$$"

code() { curl -s -m 5 -o /dev/null -w '%{http_code}' "$@"; }

cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  "${ENGINE[@]}" rm -f -t 1 "$TAG-ctl" "$TAG-stream" "$TAG-proxy" "$TAG-db" >/dev/null 2>&1 || true
  rm -rf "$D"
}
trap cleanup EXIT

[ -x "$BIN" ] || { echo "build the api first: cargo build -p api" >&2; exit 1; }
DB_PASSWORD="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
"${ENGINE[@]}" run -d --name "$TAG-db" -p "127.0.0.1:$DB_PORT:5432" -e POSTGRES_USER=stream -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB=stream postgres:17-alpine >/dev/null
sed "s/bind :2375/bind 127.0.0.1:$PROXY_PORT/" "$ROOT/fleet/ctl-docker.cfg" > "$D/ctl-docker.cfg"
"${ENGINE[@]}" run -d --name "$TAG-ctl" --network host --user root \
  -v "$D/ctl-docker.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$SOCK:/var/run/docker.sock" haproxy:2.9-alpine >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-stream" --label com.docker.compose.project=stream --label com.docker.compose.service=api --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-proxy" --label com.docker.compose.project=stream --label com.docker.compose.service=ctl-docker -v "$SOCK:/var/run/docker.sock" --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
for _ in $(seq 1 60); do "${ENGINE[@]}" exec "$TAG-db" pg_isready -U stream -d stream >/dev/null 2>&1 && break; sleep 1; done
sleep 2

export DATABASE_URL="postgres://stream:$DB_PASSWORD@127.0.0.1:$DB_PORT/stream"
ADMIN_PASSWORD="$("$BIN" passwd billy 2>/dev/null | sed -n 's/^billy: the new password is  //p')"
[ -n "$ADMIN_PASSWORD" ] || { echo "api passwd billy did not give a password" >&2; exit 1; }
"${ENGINE[@]}" exec "$TAG-db" psql -U stream -d stream -qtA -c "INSERT INTO admin_pins (name, user_id) SELECT name, id FROM streamers WHERE name = 'billy'" >/dev/null
mkdir -p "$D/data" "$D/fleet/nodes/pc1" "$D/pages/assets"
TOTP_SECRET="$(DATA_DIR="$D/data" "$BIN" fleet-totp billy | sed -n 's/.*secret=\([A-Z2-7]*\).*/\1/p')"
[ -n "$TOTP_SECRET" ] || { echo "fleet-totp gave no secret" >&2; exit 1; }
SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$SECRET" > "$D/node_secret"
printf '%s' "$SECRET" > "$D/fleet/nodes/pc1/secret"
printf 'pc1-ops' > "$D/fleet/nodes/pc1/ops_token"
printf 'pc1\t127.0.0.1\tK1=\tyes\t0\tno\n' > "$D/fleet/registry.tsv"
printf '<!doctype html><title>fleet</title>' > "$D/pages/index.html"

PORT="$CTL_PORT" DOCKER_HOST="tcp://127.0.0.1:$PROXY_PORT" NODE_SECRET_FILE="$D/node_secret" HUB_IP=127.0.0.1 COMPOSE_PROJECT=stream \
  "$BIN" node-ctl > "$D/node-ctl.log" 2>&1 &
PIDS+=("$!")
OPS_TOKEN="hub-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
TARGETS_TOKEN="targets-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
PORT="$FLEET_PORT" FLEET_DIR="$D/fleet" DATA_DIR="$D/data" PAGES_DIR="$D/pages" ADMIN_NAMES=billy OPS_TOKEN="$OPS_TOKEN" TARGETS_TOKEN="$TARGETS_TOKEN" \
  CTL_PORT="$CTL_PORT" FLEET_CHECK_SOURCE=0 FLEET_HOSTS="127.0.0.1:$FLEET_PORT" FLEET_ORIGINS="http://127.0.0.1:$FLEET_PORT" \
  "$BIN" fleet > "$D/fleet.log" 2>&1 &
PIDS+=("$!")
for _ in $(seq 1 30); do [ "$(code -H "host: 127.0.0.1:$FLEET_PORT" "127.0.0.1:$FLEET_PORT/fleet/api/me")" = 200 ] && break; sleep 0.5; done

rc=0
FLEET_PORT="$FLEET_PORT" ADMIN_PASSWORD="$ADMIN_PASSWORD" TOTP_SECRET="$TOTP_SECRET" OPS_TOKEN="$OPS_TOKEN" CTL_STREAM="$TAG-stream" \
  CTL_PROXY="$TAG-proxy" TARGETS_TOKEN="$TARGETS_TOKEN" REGISTRY="$D/fleet/registry.tsv" \
  PSQL="${ENGINE[*]} exec $TAG-db psql -v ON_ERROR_STOP=1 -U stream -d stream -qtA" python3 "$ROOT/test/fleet/admin_check.py" || rc=$?
if [ "$rc" -ne 0 ]; then tail -20 "$D/fleet.log"; fi

echo "== the monitor reads /stats-targets"
mpass=0
mfail=0
mcheck() {
  if "${@:2}"; then echo "  ok   $1"; mpass=$((mpass + 1)); else echo "  FAIL $1"; mfail=$((mfail + 1)); fi
}
monitor() {
  local dir="$1" port="$2"
  shift 2
  mkdir -p "$dir"
  env -i PATH="$PATH" PORT="$port" DATA_DIR="$dir" TARGETS="hub=http://127.0.0.1:9" PROBES="" OPS_TOKEN="$OPS_TOKEN" \
    STATS_USER=t STATS_PASSWORD=t-t-t-t-t-t TARGETS_URL="http://127.0.0.1:$FLEET_PORT/stats-targets" RUST_LOG=info "$@" \
    "$BIN" monitor > "$dir/log" 2>&1 &
  PIDS+=("$!")
  for _ in $(seq 1 40); do grep -q "monitor on" "$dir/log" 2>/dev/null && break; sleep 0.25; done
}
fleet_file() {
  python3 - "$1" "$2" <<'PY'
import json, os, stat, sys
p, want = sys.argv[1], sys.argv[2]
if not os.path.exists(p):
    sys.exit(0 if want == "none" else 1)
mode = stat.S_IMODE(os.stat(p).st_mode)
names = [t["name"] for t in json.load(open(p))]
sys.exit(0 if mode == 0o600 and names == ([] if want == "empty" else want.split(",")) else 1)
PY
}

monitor "$D/mon-same" 14421 TARGETS_TOKEN="$OPS_TOKEN"
mcheck "the monitor refuses a TARGETS_TOKEN that is OPS_TOKEN" grep -q "same as OPS_TOKEN" "$D/mon-same/log"
mcheck "so it never asks fleet" fleet_file "$D/mon-same/fleet-targets.json" none

monitor "$D/mon-net" 14422 TARGETS_TOKEN="$TARGETS_TOKEN"
mcheck "a target outside STATS_FLEET_NET (127.0.0.1 vs 10.66.0.0/16) is skipped" grep -q "skipping pc1: its url outside STATS_FLEET_NET" "$D/mon-net/log"
mcheck "and not saved" fleet_file "$D/mon-net/fleet-targets.json" empty

monitor "$D/mon" 14420 TARGETS_TOKEN="$TARGETS_TOKEN" STATS_FLEET_NET=127.0.0.0/8
mcheck "inside STATS_FLEET_NET the monitor picks up pc1, saved 0600" fleet_file "$D/mon/fleet-targets.json" pc1
mcheck "the monitor's log never shows pc1's token" bash -c "! grep -q pc1-ops '$D/mon/log' '$D/mon-net/log' '$D/mon-same/log'"
mv "$D/fleet/registry.tsv" "$D/fleet/registry.tsv.hidden"
for _ in $(seq 1 80); do grep -q "answered 503" "$D/mon/log" && break; sleep 0.5; done
mcheck "with the registry unreadable fleet answers 503 and the monitor keeps its list" grep -q "answered 503. keeping the last list" "$D/mon/log"
mcheck "pc1 is still in the saved list" fleet_file "$D/mon/fleet-targets.json" pc1
mv "$D/fleet/registry.tsv.hidden" "$D/fleet/registry.tsv"

echo "== the monitor reads /rolls and shows the roll on the hub's card"
cat > "$D/rolls.py" <<'PY'
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
port, token, log = int(sys.argv[1]), sys.argv[2], sys.argv[3]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_GET(self):
        ok = self.headers.get("authorization") == f"Bearer {token}"
        with open(log, "a") as f:
            f.write(f"{self.path} {'token' if ok else 'no-token'}\n")
        now = int(time.time())
        body = [] if self.path == "/stats-targets" else {
            "active": [{"id": "r1", "machine": "hub", "service": "api", "k": 2, "n": 3, "phase": "restarting", "instance": 2, "started": now - 60, "updated": now - 14}],
            "recent": [{"at": now - 14, "machine": "hub", "service": "api", "i": 2, "k": 2, "n": 3, "phase": "restarting", "build": "a3f8c53"}],
            "draining": [],
        }
        b = json.dumps(body).encode()
        self.send_response(200 if ok else 401)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
PY
python3 "$D/rolls.py" 14430 "$TARGETS_TOKEN" "$D/rolls.log" &
PIDS+=("$!")
sleep 0.5
monitor "$D/mon-rolls" 14423 TARGETS_TOKEN="$TARGETS_TOKEN" TARGETS_URL="http://127.0.0.1:14430/stats-targets"
for _ in $(seq 1 40); do grep -q '^/rolls token$' "$D/rolls.log" 2>/dev/null && break; sleep 0.25; done
mcheck "the monitor asks fleet's /rolls beside /stats-targets, with its targets token" grep -q '^/rolls token$' "$D/rolls.log"
mcheck "and never without it" bash -c "! grep -q 'no-token' '$D/rolls.log'"
curl -s -m 5 -c "$D/jar" -H 'content-type: application/json' -d '{"user":"t","password":"t-t-t-t-t-t"}' "127.0.0.1:14423/api/monitor/login" >/dev/null
curl -s -m 5 -b "$D/jar" "127.0.0.1:14423/api/monitor/machines" > "$D/machines.json"
mcheck "the hub's card carries the roll: api 2/3 restarting, with when it moved" python3 - "$D/machines.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))["machines"]
hub = next(x for x in m if x["name"] == "hub")
r = hub.get("roll") or {}
print(r)
sys.exit(0 if (r.get("service"), r.get("k"), r.get("n"), r.get("phase"), r.get("instance")) == ("api", 2, 3, "restarting", 2) and r.get("since") else 1)
PY
mcheck "the page writes it as text in the card's existing msub line" grep -qF "card.append(el('div', 'msub', \`\${roll.service} \${roll.k}/\${roll.n} \${roll.phase}" "$ROOT/api/src/monitor.html"
echo "$mpass passed, $mfail failed"
[ "$mfail" -eq 0 ] || { tail -20 "$D/mon/log"; rc=1; }
exit "$rc"
