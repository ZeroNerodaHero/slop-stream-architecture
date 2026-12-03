#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS=0
FAIL=0
T="$(mktemp -d)"
PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; rm -rf "$T"; }
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (no '$3')"; fi; }
lacks() { if printf '%s' "$2" | grep -qF -- "$3"; then bad "$1 (found '$3')"; else ok "$1"; fi; }

mkdir -p "$T/bin" "$T/node"
cat > "$T/bin/docker" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$1" >> "$FAKE_LOG"
[ -z "${FAKE_NO_DAEMON:-}" ] || { echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1; }
case "$1" in
  ps)
    printf '{"Names":"api-node9","State":"running","Status":"Up 2 hours (healthy)","Labels":"com.docker.compose.project=stream,com.docker.compose.service=api"}\n'
    printf '{"Names":"agent-node9","State":"running","Status":"Up 2 hours (healthy)","Labels":"com.docker.compose.project=stream,com.docker.compose.service=agent"}\n'
    printf '{"Names":"dummy-node9","State":"running","Status":"Up 40 minutes","Labels":"com.docker.compose.project=stream,com.docker.compose.service=dummy"}\n'
    printf '{"Names":"relay-node9","State":"exited","Status":"Exited (1) 3 minutes ago","Labels":"com.docker.compose.project=stream,com.docker.compose.service=relay"}\n'
    ;;
  stats)
    printf '{"Name":"api-node9","CPUPerc":"2.10%%","MemUsage":"120MiB / 15.4GiB"}\n'
    printf '{"Name":"agent-node9","CPUPerc":"0.40%%","MemUsage":"9MiB / 15.4GiB"}\n'
    printf '{"Name":"dummy-node9","CPUPerc":"312.55%%","MemUsage":"900MiB / 15.4GiB"}\n'
    ;;
  inspect) echo "127.0.0.1 " ;;
  logs)
    echo "2026-12-01T07:40:00Z INFO all good"
    echo "2026-12-01T07:40:01Z ERROR push to rtmps://live.twitch.tv/app/live_123456789_SECRETSTREAMKEY failed"
    echo "2026-12-01T07:40:02Z WARN token=abcdefSECRETTOKEN123 refused, password: hunter2SECRET"
    ;;
esac
exit 0
SH
cat > "$T/bin/wg" <<'SH'
#!/usr/bin/env bash
[ -z "${FAKE_WG_DOWN:-}" ] || exit 1
printf 'peerkey\t%s\n' "$(( $(date +%s) - 12 ))"
SH
chmod +x "$T/bin/docker" "$T/bin/wg"
cat > "$T/serve.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
host, port, kind = sys.argv[1], int(sys.argv[2]), sys.argv[3]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def send(self, code, body):
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        if kind == "agent" and self.path == "/health":
            return self.send(200, {"ok": True, "up_secs": 2160, "build": "524b0e1", "samples": 144})
        if kind == "agent" and self.path.startswith("/api/metrics"):
            if self.headers.get("authorization") != "Bearer opstoken-SECRET-0123456789":
                return self.send(401, {"error": "token refused"})
            return self.send(200, {"agent": {"build": "524b0e1"}, "samples": [{"problems": ["relay-node9 exited"], "site": {"live": 6}}]})
        if kind == "api" and self.path == "/api/health":
            return self.send(200, {"ok": True, "build": "524b0e1", "live": 6})
        if kind == "hub" and self.path == "/health":
            return self.send(200, {"ok": True})
        self.send(404, {})
ThreadingHTTPServer((host, port), H).serve_forever()
PY
printf 'NODE_NAME=node9\nNODE_IP=10.66.0.9\nHUB_IP=127.0.0.2\nNODE_TRUSTED=yes\nNODE_REPLICA=no\n' > "$T/node/pair.env"
printf 'opstoken-SECRET-0123456789\n' > "$T/node/ops_token"

python3 "$T/serve.py" 127.0.0.1 4300 agent & PIDS+=("$!")
python3 "$T/serve.py" 127.0.0.1 4000 api & PIDS+=("$!")
python3 "$T/serve.py" 127.0.0.2 4400 hub & HUB=$!; PIDS+=("$HUB")
python3 "$T/serve.py" 127.0.0.1 4401 hub & PIDS+=("$!")
printf '#!/bin/sh\nwhile :; do :; done\n' > "$T/bin/ffmpeg"
chmod +x "$T/bin/ffmpeg"
"$T/bin/ffmpeg" >/dev/null & PIDS+=("$!")
"$T/bin/ffmpeg" >/dev/null & PIDS+=("$!")
sleep 1

export SLOP_NODE_DIR="$T/node" SLOP_STATS_NO_SUDO=1 FAKE_LOG="$T/docker.log" SLOP_FLEET_PORT=4400 SLOP_ROLL_FILE="$T/roll.json"
export SLOP_STATS_PUBLIC_URL="http://127.0.0.1:4401/health" SLOP_STATS_TIMEOUT=2
export PATH="$T/bin:$PATH"
stats() { "$ROOT/scripts/slop-stats" --once; }

echo "== everything up"
out="$(stats)"
has "names the node, its tunnel ip and role" "$out" "slop stats: node9  10.66.0.9  node"
has "host cpu, load and ram" "$out" "host   cpu "
has "the tunnel handshake" "$out" "tunnel wg-slop handshake 12s ago"
has "the hub answers" "$out" "hub 127.0.0.2:4400 ok"
has "the internet answers" "$out" "internet ok"
has "the local api and its build" "$out" "api ok"
has "the local agent" "$out" "agent ok build 524b0e1 up 36m00s 144 samples"
has "the agent's problems, with the ops token" "$out" "1 problem: relay-node9 exited"
has "ffmpeg processes and their cpu" "$out" "ffmpeg 2 running"
has "every container" "$out" "dummy-node9"
has "docker stats cpu" "$out" "312.55%"
has "a stopped container is flagged first" "$(printf '%s\n' "$out" | grep -m1 -E '^[! ] [a-z]+-node9')" "! relay-node9"
has "recent log errors" "$out" "recent log errors"
has "error lines from logs" "$out" "ERROR push to rtmps://***"
lacks "no stream key in the output" "$out" "SECRETSTREAMKEY"
lacks "no token from logs" "$out" "SECRETTOKEN"
lacks "no password from logs" "$out" "hunter2SECRET"
lacks "the ops token is never shown" "$out" "opstoken-SECRET"
lacks "info lines are not errors" "$out" "all good"
if grep -qvxE 'ps|stats|inspect|logs' "$T/docker.log"; then bad "docker is only read (ran: $(sort -u "$T/docker.log" | tr '\n' ' '))"; else ok "docker is only read: ps, stats, inspect, logs"; fi

lacks "no roll file, no roll line" "$out" "roll:"

echo "== a roll in progress, from .roll.json"
printf '{"machine":"node9","service":"api","k":2,"n":3,"phase":"restarting","instance":2,"since":%s}\n' "$(( $(date +%s) - 14 ))" > "$T/roll.json"
out="$(stats)"
has "the roll shows under the containers" "$out" "  roll: api 2/3 restarting (instance 2) · 1"
has "after the container rows" "$(printf '%s\n' "$out" | sed -n '/^  container /,/^recent log errors/p')" "roll: api 2/3"
printf '{"machine":"node9","service":"chat","k":1,"n":2,"phase":"rolled-back","instance":1,"since":%s,"error":"no healthy answer, token=abcdefSECRETTOKEN123"}\n' "$(date +%s)" > "$T/roll.json"
out="$(stats)"
has "a rollback shows" "$out" "roll: chat 1/2 rolled-back (instance 1) · "
has "with why" "$(printf '%s\n' "$out" | grep 'roll: chat')" "s · no healthy answer, token=***"
lacks "with secrets masked" "$out" "abcdefSECRETTOKEN123"
printf '{"machine":"node9","service":"api","k":3,"n":3,"phase":"done","instance":3,"since":%s}\n' "$(( $(date +%s) - 3600 ))" > "$T/roll.json"
lacks "a roll that finished an hour ago is gone" "$(stats)" "roll:"
printf '{"machine":"node9","service":"api","k":3,"n":3,"phase":"done","instance":3,"since":%s}\n' "$(( $(date +%s) - 30 ))" > "$T/roll.json"
has "one that just finished stays a while" "$(stats)" "roll: api 3/3 done (instance 3)"
printf 'not json' > "$T/roll.json"
lacks "a broken file is no line, not a crash" "$(stats)" "roll:"
rm -f "$T/roll.json"

echo "== the hub is down"
kill "$HUB"; wait "$HUB" 2>/dev/null || true
out="$(stats)"
has "the hub shows unreachable" "$out" "hub 127.0.0.2:4400 unreachable"
has "and says the rest is local" "$out" "the hub can't be reached from here"
has "local api still shows" "$out" "api ok"
has "local agent still shows" "$out" "agent ok build"
has "containers still show" "$out" "dummy-node9"

echo "== the hub and the internet black-holed"
start=$(date +%s)
out="$(SLOP_STATS_HUB_URL=http://10.255.255.1:4400/health SLOP_STATS_PUBLIC_URL=http://10.255.255.1/health stats)"
took=$(( $(date +%s) - start ))
has "the hub times out to unreachable" "$out" "unreachable"
has "the internet too" "$out" "internet unreachable"
has "local data still there" "$out" "agent ok build"
if [ "$took" -le 12 ]; then ok "a dead network doesn't hang it (${took}s)"; else bad "took ${took}s with the network gone"; fi

echo "== the tunnel is down"
out="$(FAKE_WG_DOWN=1 stats)"
has "says the tunnel is down" "$out" "tunnel wg-slop down"
has "and keeps the rest" "$out" "api ok"

echo "== docker is down"
out="$(FAKE_NO_DAEMON=1 stats)"
has "says docker isn't answering" "$out" "containers: Cannot connect to the Docker daemon"
has "keeps host numbers" "$out" "host   cpu "

echo "== on the hub vm (not paired)"
out="$(SLOP_NODE_DIR="$T/none" SLOP_STATS_HUB_IFACE=wg0 stats)"
has "says hub" "$out" " hub "
has "checks wg0 peers" "$out" "tunnel wg0 1/1 peers fresh"
lacks "doesn't ask itself for a hub" "$out" ":4400 "

echo "== scripts"
if [ -x "$ROOT/scripts/slop-stats" ]; then ok "scripts/slop-stats is executable"; else bad "scripts/slop-stats is not executable"; fi
if grep -q 'fleet/stats.py' "$ROOT/scripts/slop-stats"; then ok "and opens stats.py"; else bad "slop-stats doesn't open stats.py"; fi
if grep -q 'v: local stats' "$ROOT/scripts/fleet/node.py"; then ok "slop-node opens it with v"; else bad "slop-node has no v"; fi

echo "== drawing, history and no root (stats_check.py)"
if python3 -B "$ROOT/test/fleet/stats_check.py" >"$T/check.log" 2>&1; then ok "stats_check.py: $(tail -n 3 "$T/check.log" | grep -E '^Ran ')"; else bad "stats_check.py failed"; cat "$T/check.log"; fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
