#!/usr/bin/env bash
# shellcheck disable=SC2016
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
NET=slop-pair-docker
NETPFX="${PAIR_DOCKER_TEST_SUBNET:-172.31.67}"
SUBNET="$NETPFX.0/24"
HUB="$NETPFX.10"
NODE="$NETPFX.21"
OTHER="$NETPFX.30"
HUB_IMAGE=slop-fleet-test:latest
NODE_IMAGE=slop-pair-debian:test
DISTRO="${DISTRO:-debian:trixie-slim}"
W="$(mktemp -d)"
PASS=0
FAIL=0

e() { "${ENGINE[@]}" "$@"; }
x() { local c="$1"; shift; e exec "$c" "$@"; }
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
check() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
is_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
refuse() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi; }
has() { printf '%s' "$2" | grep -qF -- "$3" && ok "$1" || bad "$1 (no '$3' in: $(printf '%s' "$2" | tail -n 12 | tr '\n' '|'))"; }

cleanup() {
  e rm -f -t 1 pd-deps pd-hub pd-node pd-other >/dev/null 2>&1 || true
  e network rm "$NET" >/dev/null 2>&1 || true
  sudo rm -rf "$W" 2>/dev/null || rm -rf "$W"
}
[ -n "${KEEP:-}" ] || trap cleanup EXIT
cleanup
mkdir -p "$W"

echo "== a fresh $DISTRO gets everything pair.sh needs from apt"
if [ -n "${REUSE_NODE_IMAGE:-}" ] && e image exists "$NODE_IMAGE" 2>/dev/null; then
  echo "  skip (REUSE_NODE_IMAGE: $NODE_IMAGE)"
else
  e run -d --name pd-deps --network host -v "$ROOT:/repo:ro" "$DISTRO" sleep infinity >/dev/null
  fake="$(printf 'v=1\nname=deps\nendpoint=127.0.0.1\nssh_port=1\nssh_user=slop-fleet\nhost_key=ssh-ed25519 AAAA\nkey=QUFBQQ==\n' | base64 | tr -d '\n')"
  missing_before="$(x pd-deps sh -c 'for c in wg ssh curl iptables ss ping sysctl python3 docker tcpdump; do command -v $c >/dev/null || printf "%s " $c; done')"
  check "the bare image really lacks the tools (${missing_before% })" test -n "$missing_before"
  out="$(x pd-deps /repo/scripts/pair.sh --join "$fake" --no-menu 2>&1 || true)"
  has "pair.sh installs the missing packages with apt" "$out" "==> installing"
  has "and only then tries the hub (a bad token fails after the install, not before)" "$out" "the hub refused the token"
  for c in wg wg-quick ssh ssh-keygen curl iptables ip ss ping sysctl python3 timeout docker tcpdump; do
    check "$c is there" x pd-deps sh -c "command -v $c"
  done
  check "docker compose v2 is there" x pd-deps docker compose version
  check "iptables is the nft one, like debian 12 and 13" sh -c "${ENGINE[*]} exec pd-deps iptables -V | grep -q nf_tables"
  check "a failed join leaves the machine unpaired" x pd-deps sh -c '! test -e /etc/slop-node/pair.env'
  x pd-deps sh -c 'DEBIAN_FRONTEND=noninteractive apt-get install -y -q ufw >/dev/null 2>&1; rm -rf /etc/slop-node; mkdir -p /etc/systemd/system'
  e commit -q pd-deps "$NODE_IMAGE" >/dev/null
  e rm -f -t 1 pd-deps >/dev/null
fi

echo "== build the hub and a stand-in stream-api image"
e build -q --network host -t "$HUB_IMAGE" "$ROOT/test/fleet" >/dev/null
e build -q --network host -t docker.io/test/stream-api:t1 "$ROOT/test/fleet/fake-api" >/dev/null
e image exists docker.io/library/haproxy:2.9-alpine 2>/dev/null || e pull -q docker.io/library/haproxy:2.9-alpine >/dev/null
e save -q -o "$W/api.tar" docker.io/test/stream-api:t1 >/dev/null
e save -q -o "$W/haproxy.tar" docker.io/library/haproxy:2.9-alpine >/dev/null

e network create --subnet "$SUBNET" "$NET" >/dev/null
e run -d --name pd-hub --hostname pd-hub --network "$NET" --ip "$HUB" --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
  -v "$ROOT:/repo:ro" "$HUB_IMAGE" sleep infinity >/dev/null
e run -d --name pd-node --hostname pd-node --network "$NET" --ip "$NODE" --privileged --init --cgroupns=private \
  -v "$ROOT:/repo:ro" -v "$W:/images:ro" "$NODE_IMAGE" sleep infinity >/dev/null
e run -d --name pd-other --hostname pd-other --network "$NET" --ip "$OTHER" --cap-add NET_ADMIN "$HUB_IMAGE" sleep infinity >/dev/null
x pd-hub sh -c 'mkdir -p /root/.ssh && chmod 700 /root/.ssh && /usr/sbin/sshd'
x pd-hub sh -c 'mkdir -p /root/slop-stream-architecture && printf "RATE_LIMITS=\nTAG=t1\nPOSTGRES_PASSWORD=hub-only-secret\n" > /root/slop-stream-architecture/.env'

dockerd_up() {
  x pd-node sh -c '(dockerd >>/var/log/dockerd.log 2>&1 &) ; for i in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 0.5; done; exit 1'
}
dockerd_down() {
  x pd-node sh -c 'p=$(cat /var/run/docker.pid 2>/dev/null) || exit 0; kill "$p"; for i in $(seq 1 60); do kill -0 "$p" 2>/dev/null || exit 0; sleep 0.5; done; exit 1'
}
flush_all() {
  x pd-node sh -c 'for t in filter nat mangle raw; do iptables -t $t -F; iptables -t $t -X; done; for c in INPUT FORWARD OUTPUT; do iptables -P $c ACCEPT; done; ufw --force enable >/dev/null'
}
running() { x pd-node sh -c "docker ps --format '{{.Names}}' | grep -c -- '-deb1\$'"; }
wait_running() {
  local n=""
  for _ in $(seq 1 60); do n="$(running || true)"; [ "$n" = 4 ] && return 0; sleep 1; done
  return 1
}
check_node() { x pd-node env SLOP_CHECK_WAIT="${1:-30}" /repo/scripts/pair.sh --check 2>&1; }
du_drop() { x pd-node sh -c "iptables -S DOCKER-USER | grep -c -- '--ctorigdst $ip/32 --ctdir ORIGINAL -j DROP\\|--ctorigdst $ip --ctdir ORIGINAL -j DROP'" || true; }

echo "== real dockerd (iptables-nft) on the node"
check "dockerd starts" dockerd_up
check "it loads the images" x pd-node sh -c 'docker load -q -i /images/api.tar && docker load -q -i /images/haproxy.tar'
check "ufw is on with deny incoming, like a hardened laptop" x pd-node sh -c 'sed -i s/^IPV6=yes/IPV6=no/ /etc/default/ufw && ufw logging off >/dev/null && ufw default deny incoming >/dev/null && ufw --force enable >/dev/null && ufw status | grep -q "Status: active"'

echo "== invite says what trust means"
inv="$(x pd-hub /repo/scripts/pair.sh --remote "bash -s" --endpoint "$HUB" --invite deb1 --untrusted 2>&1)"
has "the invite says NOT TRUSTED and what that allows" "$inv" "trust: NOT TRUSTED: runs only stats and control"
tok="$(printf '%s\n' "$inv" | awk '$1 == "./scripts/pair.sh" && $2 == "--join" { print $3 }')"
check "and prints a join token" test -n "$tok"

echo "== join from stdin, start agent and node-ctl from fleet/node.yml, self-check"
out="$(printf '%s\n' "$tok" | x -i pd-node env IMAGES=test/ /repo/scripts/pair.sh --join - --no-menu 2>&1 || true)"
ip="$(x pd-node awk -F= '$1 == "NODE_IP" { print $2 }' /etc/slop-node/pair.env 2>/dev/null || true)"
if [ -z "$ip" ]; then bad "the join failed:"; printf '%s\n' "$out" | tail -n 30; exit 1; fi
ok "the node got a tunnel address ($ip)"
has "join reads the token from stdin" "$out" "joining the fleet as deb1"
has "join says the node is not trusted" "$out" "trust: NOT TRUSTED"
has "join says the self-check passed for agent" "$out" "PASS  hub -> $ip:4300 agent"
has "and for node-ctl" "$out" "PASS  hub -> $ip:4301 node-ctl"
ops="$(x pd-node cat /etc/slop-node/ops_token)"
sec="$(x pd-node cat /etc/slop-node/node_secret)"
check "join output carries no ops token, node secret or hub .env value" sh -c "! printf '%s' \"\$1\" | grep -qF -e '$ops' -e '$sec' -e hub-only-secret" _ "$out"
check "secrets on the node are 0600 files" sh -c "[ \"\$(${ENGINE[*]} exec pd-node stat -c %a /etc/slop-node/ops_token /etc/slop-node/node_secret /etc/slop-node/pair.env /etc/slop-node/secrets/agent.env /etc/wireguard/wg-slop.conf | sort -u)\" = 600 ]"
check "agent, agent-docker, node-ctl and ctl-docker run" wait_running
is_eq "they run the hub's image tag, not this checkout's" "$(x pd-node sh -c "docker inspect -f '{{.Config.Image}}' agent-deb1 node-ctl-deb1 | sort -u")" test/stream-api:t1
check "the published ports are on the tunnel address only" sh -c "${ENGINE[*]} exec pd-node docker ps --format '{{.Ports}}' | grep -o '[0-9.]*:430[01]' | sort -u | grep -qxv '$ip:430[01]' && exit 1 || exit 0"
check "the hub reaches agent itself" x pd-hub curl -sf -m 3 "http://$ip:4300/health"
check "and node-ctl" x pd-hub curl -sf -m 3 "http://$ip:4301/health"
check "ufw got the hub rule" sh -c "${ENGINE[*]} exec pd-node ufw status | grep -q 'on wg-slop.*10.66.0.1'"
x pd-other ip route add 10.66.0.0/24 via "$NODE" 2>/dev/null || true
refuse "a lan host that routes to the tunnel address can't open agent" x pd-other curl -s -m 3 -o /dev/null "http://$ip:4300/health"
refuse "or node-ctl" x pd-other curl -s -m 3 -o /dev/null "http://$ip:4301/health"
st="$(x pd-node env SLOP_NODE_NO_SUDO=1 /repo/scripts/slop-node --status 2>&1 || true)"
has "slop-node --status shows hub reachability" "$st" "hub reachability: agent 4300 ok, node-ctl 4301 ok"
has "and that a new node is behind the hub until promoted" "$st" "behind the hub"

echo "== boot and restart persistence"
check "the firewall script is installed" x pd-node test -x /usr/local/sbin/slop-node-firewall
check "a systemd unit re-applies it after docker starts and on every docker restart" x pd-node sh -c 'grep -qx "PartOf=docker.service" /etc/systemd/system/slop-node-firewall.service && grep -q "^After=.*docker.service" /etc/systemd/system/slop-node-firewall.service && grep -q "WantedBy=.*docker.service" /etc/systemd/system/slop-node-firewall.service'
check "docker waits for the tunnel at boot" x pd-node grep -qx 'After=wg-quick@wg-slop.service' /etc/systemd/system/docker.service.d/slop-node.conf
check "ports on the tunnel address bind even before it is up" x pd-node sh -c 'grep -q "ip_nonlocal_bind = 1" /etc/sysctl.d/60-slop-node.conf && [ "$(cat /proc/sys/net/ipv4/ip_nonlocal_bind)" = 1 ]'
check "the containers restart on their own" sh -c "${ENGINE[*]} exec pd-node docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' agent-deb1 node-ctl-deb1 agent-docker-deb1 ctl-docker-deb1 | sort -u | grep -qx unless-stopped"
dockerd_down && dockerd_up
check "after a docker restart the containers are back" wait_running
is_eq "docker kept one copy of the node drop" "$(du_drop)" 1
check "and FORWARD still sends to DOCKER-USER first" sh -c "${ENGINE[*]} exec pd-node iptables -S FORWARD | sed -n 2p | grep -qx -- '-A FORWARD -j DOCKER-USER'"
has "the hub still gets in after a docker restart" "$(check_node)" "PASS  hub -> $ip:4300 agent"

dockerd_down
x pd-node wg-quick down wg-slop >/dev/null 2>&1
flush_all
x pd-node wg-quick up wg-slop >/dev/null 2>&1
check "boot, tunnel first: DOCKER-USER and the drop exist before docker does" sh -c "${ENGINE[*]} exec pd-node iptables -S DOCKER-USER | grep -q -- '--ctdir ORIGINAL'"
dockerd_up
check "docker starts after it and the containers come back" wait_running
is_eq "with one copy of the drop" "$(du_drop)" 1
has "and the hub gets in" "$(check_node)" "PASS  hub -> $ip:4301 node-ctl"

dockerd_down
x pd-node wg-quick down wg-slop >/dev/null 2>&1
flush_all
dockerd_up
check "boot, docker first: the containers bind the tunnel address before it exists" wait_running
x pd-node wg-quick up wg-slop >/dev/null 2>&1
is_eq "the tunnel coming up adds the drop once" "$(du_drop)" 1
has "and the hub gets in" "$(check_node)" "PASS  hub -> $ip:4300 agent"

x pd-node iptables -F DOCKER-USER
x pd-node /usr/local/sbin/slop-node-firewall up >/dev/null
is_eq "the unit's script puts a wiped DOCKER-USER back" "$(du_drop)" 1
x pd-node /usr/local/sbin/slop-node-firewall up >/dev/null
is_eq "and running it again adds nothing" "$(du_drop)" 1

echo "== the old rule that ate the SYN-ACKs is caught and fixed"
x pd-node sh -c "iptables -D DOCKER-USER -m conntrack --ctorigdst $ip --ctdir ORIGINAL ! -s 10.66.0.1 -j DROP; iptables -I DOCKER-USER -m conntrack --ctorigdst $ip ! -s 10.66.0.1 -j DROP"
bugged="$(check_node 0 || true)"
has "--check fails with the old rule" "$bugged" "FAIL  hub -> $ip:4300 agent"
has "and points at the fix" "$bugged" "pair.sh --firewall"
check "pair.sh --firewall" x pd-node /repo/scripts/pair.sh --firewall
has "fixes it" "$(check_node)" "PASS  hub -> $ip:4300 agent"

echo "== relay media port on the lan address stays open to the internet side"
x pd-node docker run -d --name udp -p "$NODE:8189:8189/udp" test/stream-api:t1 udp >/dev/null
sleep 1
x pd-other sh -c 'printf hello | nc -u -w1 '"$NODE"' 8189' >/dev/null 2>&1 || true
sleep 1
is_eq "a packet from a non-hub host reaches the relay's 8189/udp" "$(x pd-node docker exec udp cat /tmp/got 2>/dev/null || true)" hello
x pd-node docker rm -f udp >/dev/null

echo "== unpair takes it all away"
check "pair.sh --unpair" x pd-node /repo/scripts/pair.sh --unpair
check "the firewall script, unit, docker drop-in and sysctl are gone" x pd-node sh -c '! test -e /usr/local/sbin/slop-node-firewall && ! test -e /etc/systemd/system/slop-node-firewall.service && ! test -e /etc/systemd/system/docker.service.d/slop-node.conf && ! test -e /etc/sysctl.d/60-slop-node.conf'
is_eq "and the node drop" "$(du_drop)" 0
refuse "the hub forgot deb1" sh -c "${ENGINE[*]} exec pd-hub slop-fleet-hub list | grep -q deb1"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
