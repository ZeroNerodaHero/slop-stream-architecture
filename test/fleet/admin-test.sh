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
  "${ENGINE[@]}" rm -f -t 1 "$TAG-ctl" "$TAG-stream" "$TAG-db" >/dev/null 2>&1 || true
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
PORT="$FLEET_PORT" FLEET_DIR="$D/fleet" DATA_DIR="$D/data" PAGES_DIR="$D/pages" ADMIN_NAMES=billy OPS_TOKEN="$OPS_TOKEN" \
  CTL_PORT="$CTL_PORT" FLEET_CHECK_SOURCE=0 FLEET_HOSTS="127.0.0.1:$FLEET_PORT" FLEET_ORIGINS="http://127.0.0.1:$FLEET_PORT" \
  "$BIN" fleet > "$D/fleet.log" 2>&1 &
PIDS+=("$!")
for _ in $(seq 1 30); do [ "$(code -H "host: 127.0.0.1:$FLEET_PORT" "127.0.0.1:$FLEET_PORT/fleet/api/me")" = 200 ] && break; sleep 0.5; done

rc=0
FLEET_PORT="$FLEET_PORT" ADMIN_PASSWORD="$ADMIN_PASSWORD" TOTP_SECRET="$TOTP_SECRET" OPS_TOKEN="$OPS_TOKEN" CTL_STREAM="$TAG-stream" \
  PSQL="${ENGINE[*]} exec $TAG-db psql -v ON_ERROR_STOP=1 -U stream -d stream -qtA" python3 "$ROOT/test/fleet/admin_check.py" || rc=$?
if [ "$rc" -ne 0 ]; then tail -20 "$D/fleet.log"; fi
exit "$rc"
