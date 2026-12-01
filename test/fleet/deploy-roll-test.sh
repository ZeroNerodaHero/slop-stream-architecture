#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS=0
FAIL=0
D="$(mktemp -d)"
FLEET_PID=""
cleanup() { [ -z "$FLEET_PID" ] || kill "$FLEET_PID" 2>/dev/null || true; rm -rf "${D:?}"; }
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (no '$3')"; fi; }
lacks() { if printf '%s' "$2" | grep -qF -- "$3"; then bad "$1 (found '$3')"; else ok "$1"; fi; }

S="$D/state"
mkdir -p "$D/bin" "$D/repo" "$S"
ln -s "$ROOT/scripts" "$D/repo/scripts"
ln -s "$ROOT/frontend" "$D/repo/frontend"
sed '$d' "$ROOT/scripts/deploy.sh" > "$D/fns.sh"
grep -q '^main() {' "$D/fns.sh" || { echo "deploy.sh has no main()"; exit 1; }

cat > "$D/config.json" <<'JSON'
{"name":"stream","services":{
"api":{"container_name":"api","image":"${IMAGES:-}stream-api:${TAG:-latest}","environment":["PORT=4000","DATABASE_URL=postgres://stream:${POSTGRES_PASSWORD:-}@database:5432/stream"],"networks":{"default":null},"depends_on":{"database":{"condition":"service_healthy"}}},
"chat":{"container_name":"chat","image":"${IMAGES:-}stream-api:${TAG:-latest}","command":["chat"],"environment":["PORT=4100"],"networks":{"default":null}},
"events":{"container_name":"events","image":"${IMAGES:-}stream-api:${TAG:-latest}","command":["events"],"environment":["PORT=4100"],"networks":{"default":null}},
"home":{"container_name":"home","image":"${IMAGES:-}stream-api:${TAG:-latest}","command":["home"],"environment":["PORT=4100"],"networks":{"default":null}},
"agent":{"container_name":"agent","image":"${IMAGES:-}stream-api:${TAG:-latest}","environment":["TIMINGS_FROM=api=http://api:9300","HEALTH_FROM=${HEALTH_FROM:-chat=http://chat:4100/health}","COUNTS_FROM=events=http://events:4100/online"]}
}}
JSON

cat > "$D/bin/docker" <<'SH'
#!/usr/bin/env bash
S="${FAKE_STATE:?}"
last="${*: -1}"
case " $* " in
  *" compose"*" config --no-interpolate "*) cat "$FAKE_CONFIG"; exit 0 ;;
esac
printf '%s\n' "$*" >> "$FAKE_LOG"
case " $* " in
  *" compose"*" up "*)
    printf 'env TAG=%s COMPOSE_FILE=%s\n' "${TAG:-}" "${COMPOSE_FILE:-}" >> "$FAKE_LOG"
    seen=0
    for a in "$@"; do
      if [ "$seen" = 1 ] && [ "${a#-}" = "$a" ]; then
        touch "$S/$a.exists"
        [ "$a" != fleet ] || touch "$S/fleet-restarted"
        if [[ ${TAG:-} == rollback-* ]]; then echo sha256:old > "$S/$a.image"; rm -f "$S/unhealthy-$a"
        else echo sha256:new > "$S/$a.image"; [ ! -e "$S/fail-$a" ] || touch "$S/unhealthy-$a"; fi
      fi
      [ "$a" != up ] || seen=1
    done
    exit 0 ;;
  *" compose"*" exec -T frontend cat "*) cat "$FAKE_CADDYFILE"; exit 0 ;;
  *" compose"*" logs "*) echo "fake log line of $last"; exit 0 ;;
  *" compose "*) exit 0 ;;
  " image inspect "*) echo sha256:new; exit 0 ;;
  " inspect "*)
    [ -e "$S/$last.exists" ] || exit 1
    case "$*" in
      *State.Status*)
        if [ "$last" = pages ]; then echo "exited none 0 0"
        elif [ -e "$S/unhealthy-$last" ]; then echo "running unhealthy 0 0"
        else echo "running healthy 0 0"; fi ;;
      *Config.Image*) echo "ghcr.io/o/stream-api:oldtag1" ;;
      *.Image*) cat "$S/$last.image" 2>/dev/null || echo sha256:old ;;
    esac
    exit 0 ;;
  " rm "*) rm -f "$S/$last.exists"; exit 0 ;;
esac
exit 0
SH
chmod +x "$D/bin/docker"

cat > "$D/fleet.py" <<'PY'
import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
state, log, envfile = sys.argv[1], sys.argv[2], sys.argv[3]
counts = {}
def note(line):
    with open(log, "a") as f:
        f.write(line + "\n")
def env_count(s):
    for line in open(envfile):
        if line.startswith(f"{s.upper()}_REPLICAS="):
            v = line.split("=", 1)[1].strip()
            return int(v) if v.isdigit() else 1
    return 1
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
        self.send(200, {"ok": True})
    def do_POST(self):
        if self.headers.get("authorization") != "Bearer opstoken-test":
            return self.send(401, {"error": "needs the hub's OPS_TOKEN"})
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        restarted = os.path.join(state, "fleet-restarted")
        if os.path.exists(restarted):
            os.unlink(restarted)
            counts.clear()
        if self.path == "/hub/kick":
            note("fleet kick")
            return self.send(200, {"ok": True})
        if self.path == "/hub/replicas":
            counts[body["service"]] = body["n"]
            note(f"fleet replicas {body['service']} {body['n']}")
            return self.send(200, {"ok": True})
        if self.path == "/hub/roll":
            s, i = body["service"], body["i"]
            name = s if i == 1 else f"{s}-{i}"
            n = counts.get(s, env_count(s))
            note(f"fleet roll {body['phase']} {name} {body['k']}/{body['n']}")
            if body["phase"] in ("restarting", "removing"):
                if i > n:
                    return self.send(409, {"ok": False, "error": f"{name} isn't registered on hub"})
                if n == 1 and not os.path.exists(os.path.join(state, "node-carries")):
                    return self.send(409, {"ok": False, "error": f"draining {name} on hub would leave no healthy {s}"})
                return self.send(200, {"ok": True, "draining": True})
            if os.path.exists(os.path.join(state, f"unhealthy-{name}")):
                return self.send(409, {"ok": False, "error": "not healthy within 15s"})
            return self.send(200, {"ok": True, "healthy": True})
        self.send(404, {"error": "no"})
srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
open(os.path.join(state, "port"), "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY
printf 'PUBLIC_IP=1.2.3.4\nOPS_TOKEN=opstoken-test\nCOMPOSE_FILE=docker-compose.yml:fleet/hub.yml\n' > "$D/repo/.env"
python3 -B "$D/fleet.py" "$S" "$D/log" "$D/repo/.env" &
FLEET_PID=$!
for _ in $(seq 1 50); do [ -s "$S/port" ] && break; sleep 0.1; done
FPORT="$(cat "$S/port")"

reset() {
  find "${S:?}" -type f ! -name port -delete
  rm -f "${D:?}/repo/.replicas.json" "${D:?}/repo/.roll.json"
  for c in api chat events home agent fleet frontend pages; do touch "$S/$c.exists"; echo sha256:old > "$S/$c.image"; done
  : > "$D/log"
}

deploy() {
  (
    cd "$D/repo"
    export PATH="$D/bin:$PATH" FAKE_STATE="$S" FAKE_LOG="$D/log" FAKE_CONFIG="$D/config.json" FAKE_CADDYFILE="$ROOT/frontend/Caddyfile"
    export FLEET_URL="http://127.0.0.1:$FPORT" ROLL_DRAIN_API=0 ROLL_DRAIN=0 ROLL_SOAK=0 ROLL_RETRY=0.2 ROLL_READY=3 ROLL_SETTLE=0 ROLL_WAIT=3 FLEET_WAIT=1
    export ROLL_FREE_MB="${ROLL_FREE_MB:-4000}" IMAGES=ghcr.io/o/ TAG=newtag1
    unset COMPOSE_FILE API_REPLICAS CHAT_REPLICAS EVENTS_REPLICAS HOME_REPLICAS
    set +eu
    . "$D/fns.sh"
    set -euo pipefail
    ENV_FILE=.env IMAGES_MODE=1 UP_FLAGS=(--no-build) DOCKER=(docker) TARGETS=(api) ORIGINAL_ARGS=(api)
    use_replicas
    "$@"
  )
}

steps() {
  grep -E '^(fleet (roll|replicas|kick)|compose (.* )?(up |exec -T frontend caddy reload)|tag |stop |rm |env TAG=rollback)' "$D/log" \
    | sed -E 's/^compose (.* )?(up -d .*)$/\2/; s/^compose .*exec -T frontend caddy reload.*/caddy reload/; s/^env (TAG=rollback)-[^ ]* .*/\1/; s/^tag sha256:old .*:(rollback-old).*/tag \1/'
}

echo "== one instance of each: every service surges"
reset
out="$(deploy redeploy_service api 2>&1)" || bad "the roll ended well ($out)"
want="up -d --no-deps --no-recreate s3
up -d --no-deps --no-build pages
up -d --no-deps --no-build fleet
caddy reload
fleet kick"
for s in api chat events home; do
  want="$want
fleet roll restarting $s 1/1
fleet replicas $s 2
up -d --no-deps --no-build $s-2
fleet roll restarting $s 1/1
up -d --no-deps --no-build --force-recreate $s
fleet roll done $s 1/1
fleet roll removing $s-2 1/1
stop -t 30 $s-2
rm -f $s-2
fleet replicas $s 1"
done
want="$want
up -d --no-deps --no-build agent"
is_eq "pages, fleet, caddy and the kick, api, chat, events, home, then the agent" "$(steps)" "$want"
has "the roll says what it does" "$out" "fleet won't drain the only api (draining api on hub would leave no healthy api): a second one carries it for the roll"
is_eq "every app container is on the new image" "$(cat "$S/api.image" "$S/chat.image" "$S/events.image" "$S/home.image" | sort -u)" sha256:new
is_eq "and no surge container is left" "$(find "$S" -name '*-2.exists' | wc -l | tr -d ' ')" 0
is_eq ".roll.json is the last step" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["machine"], d["service"], d["phase"], d["instance"])' "$D/repo/.roll.json")" "hub home removing 2"
has "compose gets the generated file after the hub's own" "$(cat "$D/log")" "COMPOSE_FILE=docker-compose.yml:fleet/hub.yml:.replicas.json"
lacks "the token never reaches the log" "$(cat "$D/log")" opstoken-test

echo "== a node carries the traffic: no surge"
reset
touch "$S/node-carries"
deploy redeploy_service api >/dev/null 2>&1 || bad "the roll ended well"
lacks "no second instance" "$(steps)" "fleet replicas"
is_eq "api restarts once, drained" "$(steps | grep -c 'force-recreate api$')" 1

echo "== API_REPLICAS=3: the new ones start, then 1/3 .. 3/3"
reset
touch "$S/node-carries"
printf 'API_REPLICAS=3\n' >> "$D/repo/.env"
deploy redeploy_service api >/dev/null 2>&1 || bad "the roll ended well"
want="up -d --no-deps --no-build api-2 api-3
fleet roll restarting api 1/1
up -d --no-deps --no-build --force-recreate api
fleet roll done api 1/1"
is_eq "api-2 and api-3 are new, so they just start; the running api is rolled" "$(steps | grep -E ' api|api-| api$' | grep -v 'recreate s3')" "$want"
has "the generated file has them" "$(cat "$D/repo/.replicas.json")" '"api-3"'
is_eq "swapped_containers names every instance" "$(deploy swapped_containers 2>/dev/null)" "api api-2 api-3 chat events home agent "
: > "$D/log"
deploy redeploy_service api >/dev/null 2>&1 || bad "the second roll ended well"
is_eq "three running instances: 1/3, 2/3, 3/3" "$(steps | grep '^fleet roll done api')" "fleet roll done api 1/3
fleet roll done api-2 2/3
fleet roll done api-3 3/3"
sed -i.bak '/^API_REPLICAS=/d' "$D/repo/.env"
: > "$D/log"
deploy redeploy_service api >/dev/null 2>&1 || bad "going back to one ended well"
is_eq "back to one: 3, then 2 are drained and removed" "$(steps | grep -E 'removing|^rm ')" "fleet roll removing api-3 1/1
rm -f api-3
fleet roll removing api-2 2/2
rm -f api-2"

echo "== a bad image goes back and stops the roll"
reset
touch "$S/fail-chat"
if out="$(deploy redeploy_service api 2>&1)"; then bad "it fails"; else ok "it fails"; fi
has "with what happened" "$out" "roll stopped: chat didn't come up on newtag1, so it went back to the image it ran before (sha256:old)"
has "and chat's last log lines" "$out" "fake log line of chat"
want="fleet roll restarting chat 1/1
fleet replicas chat 2
up -d --no-deps --no-build chat-2
fleet roll restarting chat 1/1
up -d --no-deps --no-build --force-recreate chat
tag rollback-old
up -d --no-deps --no-build --force-recreate chat
TAG=rollback
fleet roll rolled-back chat 1/1
fleet roll removing chat-2 1/1
stop -t 30 chat-2
rm -f chat-2
fleet replicas chat 1"
is_eq "chat goes back to the old image id, the surge goes, events and home are never touched" "$(steps | sed -n '/restarting chat 1\/1/,$p')" "$want"
is_eq "chat runs the old image" "$(cat "$S/chat.image")" sha256:old
is_eq "api had finished on the new one" "$(cat "$S/api.image")" sha256:new
is_eq "events was never touched" "$(cat "$S/events.image")" sha256:old
is_eq ".roll.json: the last step was taking the surge away" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["service"], d["phase"], d["instance"])' "$D/repo/.roll.json")" "chat removing 2"

echo "== too little memory for a surge"
reset
ROLL_FREE_MB=900 deploy redeploy_service api >/dev/null 2>&1 || bad "the roll ended well"
lacks "no second instance" "$(steps)" "fleet replicas"
is_eq "each restarts in place" "$(steps | grep -c -- '--force-recreate')" 4

echo "== ROLL=off swaps all at once"
reset
ROLL=off deploy redeploy_service api >/dev/null 2>&1 || bad "the swap ended well"
is_eq "one up, no fleet" "$(steps)" "up -d --no-deps --no-recreate s3
up -d --no-deps --no-build api chat events home agent"

echo "== without fleet"
reset
sed -i.bak '/^COMPOSE_FILE=/d' "$D/repo/.env"
deploy redeploy_service api > "$D/out" 2>&1 || bad "one of each swaps as before"
has "it says why it swaps" "$(cat "$D/out")" "no fleet here (COMPOSE_FILE has no fleet/hub.yml)"
is_eq "and swaps as today" "$(steps | tail -1)" "up -d --no-deps --no-build api chat events home agent"
printf 'API_REPLICAS=2\n' >> "$D/repo/.env"
if out="$(deploy true 2>&1)"; then bad "replicas above 1 are refused"; else ok "replicas above 1 are refused"; fi
has "naming what's missing" "$out" "need fleet to route and drain them"
if [ -e "$D/repo/.replicas.json" ]; then bad "and nothing is generated"; else ok "and nothing is generated"; fi

echo "== fleet down"
printf 'PUBLIC_IP=1.2.3.4\nOPS_TOKEN=opstoken-test\nCOMPOSE_FILE=docker-compose.yml:fleet/hub.yml\n' > "$D/repo/.env"
reset
kill "$FLEET_PID" 2>/dev/null || true
wait "$FLEET_PID" 2>/dev/null || true
FLEET_PID=""
if out="$(deploy bash -c 'true' 2>&1 && deploy redeploy_service api 2>&1)"; then bad "it stops"; else ok "it stops"; fi
has "saying fleet isn't answering" "$out" "fleet didn't answer on http://127.0.0.1:$FPORT/health"
lacks "before anything restarted" "$(steps)" "force-recreate"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
