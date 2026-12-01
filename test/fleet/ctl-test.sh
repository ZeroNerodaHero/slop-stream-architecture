#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
BIN="${FLEET_BIN:-$ROOT/target/debug/api}"
SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"
CTL_PORT=14391
PROXY_PORT=12385
AGENT_PROXY_PORT=12386
D="$(mktemp -d)"
PASS=0
FAIL=0
PIDS=()
TAG="fleet-ctl-test-$$"

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
code() { curl -s -m 5 -o /dev/null -w '%{http_code}' "$@"; }

cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  "${ENGINE[@]}" rm -f -t 1 "$TAG-ctl" "$TAG-agent" "$TAG-stream" "$TAG-other" "$TAG-agentsvc" "$TAG-disguised" "$TAG-api2" "$TAG-unlabelled2" "$TAG-holder2" >/dev/null 2>&1 || true
  rm -rf "$D"
}
trap cleanup EXIT

[ -x "$BIN" ] || { echo "build the api first: cargo build -p api" >&2; exit 1; }
proxy() {
  sed "s/bind :2375/bind 127.0.0.1:$2/" "$ROOT/fleet/$1.cfg" > "$D/$1.cfg"
  "${ENGINE[@]}" run -d --name "$3" --network host --user root --label com.docker.compose.project=stream --label "com.docker.compose.service=$1" \
    -v "$D/$1.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$SOCK:/var/run/docker.sock" haproxy:2.9-alpine >/dev/null
}
proxy ctl-docker "$PROXY_PORT" "$TAG-ctl"
proxy agent-docker "$AGENT_PROXY_PORT" "$TAG-agent"
"${ENGINE[@]}" run -d --name "$TAG-stream" --label com.docker.compose.project=stream --label com.docker.compose.service=api --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-other" --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-agentsvc" --label com.docker.compose.project=stream --label com.docker.compose.service=agent --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-disguised" --label com.docker.compose.project=stream --label com.docker.compose.service=api -v "$SOCK:/var/run/docker.sock" --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-api2" --label com.docker.compose.project=stream --label com.docker.compose.service=api-2 --label slop.role=api --label slop.instance=2 --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-unlabelled2" --label com.docker.compose.project=stream --label com.docker.compose.service=api-2 --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
"${ENGINE[@]}" run -d --name "$TAG-holder2" --label com.docker.compose.project=stream --label com.docker.compose.service=api-2 --label slop.role=api -v "$SOCK:/var/run/docker.sock" --stop-timeout 1 alpine:3.20 sleep 100000 >/dev/null
for _ in $(seq 1 20); do [ "$(code "127.0.0.1:$PROXY_PORT/_ping")" = 403 ] && break; sleep 0.5; done

echo "the docker proxies"
is "ctl proxy lists containers" "$(code "127.0.0.1:$PROXY_PORT/containers/json")" 200
is "ctl proxy inspects a container" "$(code "127.0.0.1:$PROXY_PORT/v1.43/containers/$TAG-stream/json")" 200
is "ctl proxy refuses create" "$(code -XPOST -H 'content-type: application/json' -d '{"Image":"alpine:3.20"}' "127.0.0.1:$PROXY_PORT/containers/create")" 403
is "ctl proxy refuses delete" "$(code -XDELETE "127.0.0.1:$PROXY_PORT/containers/$TAG-other")" 403
is "ctl proxy refuses update" "$(code -XPOST "127.0.0.1:$PROXY_PORT/containers/$TAG-other/update")" 403
is "ctl proxy refuses file copy" "$(code "127.0.0.1:$PROXY_PORT/containers/$TAG-stream/archive?path=/")" 403
is "ctl proxy refuses images" "$(code "127.0.0.1:$PROXY_PORT/images/json")" 403
is "ctl proxy refuses build" "$(code -XPOST "127.0.0.1:$PROXY_PORT/build")" 403
is "agent proxy reads stats" "$(code "127.0.0.1:$AGENT_PROXY_PORT/containers/$TAG-stream/stats?stream=false")" 200
is "agent proxy reads info" "$(code "127.0.0.1:$AGENT_PROXY_PORT/info")" 200
is "agent proxy refuses stop" "$(code -XPOST "127.0.0.1:$AGENT_PROXY_PORT/containers/$TAG-other/stop")" 403
is "agent proxy refuses exec" "$(code -XPOST "127.0.0.1:$AGENT_PROXY_PORT/containers/$TAG-stream/exec")" 403
is "agent proxy refuses create" "$(code -XPOST "127.0.0.1:$AGENT_PROXY_PORT/containers/create")" 403
is "nothing was created" "$("${ENGINE[@]}" ps -a -q --filter "name=$TAG" | wc -l | tr -d ' ')" 9

echo "node-ctl"
SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
printf '%s' "$SECRET" > "$D/node_secret"
PORT="$CTL_PORT" DOCKER_HOST="tcp://127.0.0.1:$PROXY_PORT" NODE_SECRET_FILE="$D/node_secret" HUB_IP=127.0.0.1 COMPOSE_PROJECT=stream \
  "$BIN" node-ctl > "$D/node-ctl.log" 2>&1 &
PIDS+=("$!")
for _ in $(seq 1 20); do [ "$(code "127.0.0.1:$CTL_PORT/health")" = 200 ] && break; sleep 0.5; done
CTL_PORT="$CTL_PORT" CTL_SECRET="$SECRET" CTL_STREAM="$TAG-stream" CTL_OTHER="$TAG-other" CTL_INSTANCE="$TAG-api2" \
  CTL_NO_SHELL="$TAG-ctl,$TAG-agent,$TAG-agentsvc,$TAG-disguised,$TAG-unlabelled2,$TAG-holder2" CTL_SOCKET="$TAG-ctl,$TAG-agent,$TAG-disguised,$TAG-holder2" python3 "$ROOT/test/fleet/ctl_check.py" | tee "$D/check.out" || true
read -r P F < <(awk '/passed, .* failed/ {print $1, $3}' "$D/check.out")
PASS=$((PASS + ${P:-0}))
FAIL=$((FAIL + ${F:-1}))

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
