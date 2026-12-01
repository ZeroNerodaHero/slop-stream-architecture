#!/usr/bin/env bash
# shellcheck disable=SC2016
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
NET=slop-fleet-test
SUBNET=172.31.66.0/24
HUB=172.31.66.10
IMAGE=slop-fleet-test:latest
PASS=0
FAIL=0

e() { "${ENGINE[@]}" "$@"; }
x() { local c="$1"; shift; e exec "$c" "$@"; }
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
check() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
is_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
refuse() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi; }

cleanup() {
  e rm -f -t 1 hub node1 node2 node3 svc cli >/dev/null 2>&1 || true
  e network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== build"
e build -q --network host -t "$IMAGE" "$ROOT/test/fleet" >/dev/null
cleanup
e network create --subnet "$SUBNET" "$NET" >/dev/null

start() {
  local name="$1" ip="$2"
  e run -d --name "$name" --hostname "$name" --network "$NET" --ip "$ip" \
    --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
    -v "$ROOT:/repo:ro" "$IMAGE" sleep infinity >/dev/null
}
start hub "$HUB"
start node1 172.31.66.21
start node2 172.31.66.22
start node3 172.31.66.23
x hub sh -c 'mkdir -p /root/.ssh && chmod 700 /root/.ssh && /usr/sbin/sshd'

invite() { x hub /repo/scripts/pair.sh --remote "bash -s" --endpoint "$HUB" --invite "$@" | awk '$1 == "./scripts/pair.sh" && $2 == "--join" { print $3 }'; }
join() { x "$1" /repo/scripts/pair.sh --join "$2" --yes --tunnel-only; }
hub_ssh() { local n="$1"; shift; x "$n" timeout 15 ssh -T -F /dev/null -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "$@"; }

echo "== pair with one-time join tokens"
tok1="$(invite node1)"
tok2="$(invite node2 --trusted)"
check "the admin side prints a join token" test -n "$tok1" -a -n "$tok2"
if j1="$(join node1 "$tok1" 2>&1)"; then ok "node1 joins with its token"; else bad "node1 joins with its token"; fi
if j2="$(join node2 "$tok2" 2>&1)"; then ok "node2 joins as trusted"; else bad "node2 joins as trusted"; fi
check "join says plainly that node1 is not trusted" sh -c "printf '%s' \"\$1\" | grep -q 'trust: NOT TRUSTED'" _ "$j1"
check "and that node2 is" sh -c "printf '%s' \"\$1\" | grep -q 'trust: TRUSTED: may run api'" _ "$j2"
check "join output carries no node secret or ops token" sh -c "! printf '%s' \"\$1\" | grep -qE 'node_secret=|ops_token=|[0-9a-f]{64}'" _ "$j1$j2"
inv() { x hub /repo/scripts/pair.sh --remote "bash -s" --endpoint "$HUB" --invite "$@" 2>&1; }
out="$(inv trustme --trusted)"
check "a trusted invite says TRUSTED and what it may run" sh -c "printf '%s' \"\$1\" | grep -q 'trust: TRUSTED: may run api, chat, events, home and relay'" _ "$out"
out="$(inv plain --untrusted)"
check "an --untrusted invite says NOT TRUSTED" sh -c "printf '%s' \"\$1\" | grep -q 'trust: NOT TRUSTED'" _ "$out"
out="$(inv unsure)"
check "an invite with neither flag and no terminal warns it joins untrusted and how to trust it" sh -c "printf '%s' \"\$1\" | grep -q 'will join NOT TRUSTED' && printf '%s' \"\$1\" | grep -q -- '--invite unsure --trusted'" _ "$out"
for n in trustme plain unsure; do x hub slop-fleet-hub uninvite "$n" >/dev/null; done
refuse "a used token does not work again (F14)" join node3 "$tok1"
refuse "joining again while paired is refused" join node1 "$tok1"
refuse "a name that is reserved can't be invited (F16)" invite hub
refuse "or added by hand (F16)" x hub slop-fleet-hub add hub "$(x hub wg genkey | x -i hub wg pubkey)"
tok3="$(invite node3)"
x hub sh -c "awk -F'\t' -v OFS='\t' '\$2 == \"node3\" { \$5 = 1 } { print }' /etc/slop-fleet/invites.tsv > /tmp/i && cat /tmp/i > /etc/slop-fleet/invites.tsv"
refuse "an expired token does not work (F14)" join node3 "$tok3"
check "the expired token's key is gone from the hub" sh -c "! ${ENGINE[*]} exec hub grep -q slop-invite- /var/lib/slop-fleet/.ssh/authorized_keys"
refuse "a made-up token does not work" join node3 "$(printf 'v=1\nname=node3\nendpoint=%s\nssh_port=22\nssh_user=slop-fleet\nhost_key=ssh-ed25519 AAAA\nkey=QUFBQQ==\n' "$HUB" | base64 | tr -d '\n')"

echo "== nodes get no login on the hub (F14)"
refuse "node1 can't ssh to the hub as root" hub_ssh node1 -i /etc/slop-node/hub_ssh "root@$HUB" id
out="$(hub_ssh node1 -i /etc/slop-node/hub_ssh "slop-fleet@$HUB" 'id; cat /etc/shadow' </dev/null 2>&1 || true)"
check "node1's key runs only the forced command, not a shell" sh -c "! printf '%s' '$out' | grep -qE 'uid=|root:'"
refuse "node1's key can't forward ports" hub_ssh node1 -i /etc/slop-node/hub_ssh -W 127.0.0.1:22 "slop-fleet@$HUB"
check "every hub key for nodes is restricted" sh -c "! ${ENGINE[*]} exec hub grep -v '^restrict,command=\"sudo -n /usr/local/sbin/slop-fleet-hub ' /var/lib/slop-fleet/.ssh/authorized_keys | grep -q ."
check "node1 asks the hub who it is" sh -c "printf 'whoami\n' | ${ENGINE[*]} exec -i node1 ssh -T -F /dev/null -i /etc/slop-node/hub_ssh -o BatchMode=yes -o UserKnownHostsFile=/etc/slop-node/known_hosts -o HostKeyAlias=slop-fleet-hub slop-fleet@$HUB | grep -qx name=node1"
check "whoami tells the node its priority, behind the hub" sh -c "printf 'whoami\n' | ${ENGINE[*]} exec -i node1 ssh -T -F /dev/null -i /etc/slop-node/hub_ssh -o BatchMode=yes -o UserKnownHostsFile=/etc/slop-node/known_hosts -o HostKeyAlias=slop-fleet-hub slop-fleet@$HUB | grep -qx priority=200"
check "pair.sh --whoami asks the same" sh -c "${ENGINE[*]} exec node1 /repo/scripts/pair.sh --whoami | grep -qx name=node1"
check "the node pinned the hub's host key from the token" x node1 grep -q '^slop-fleet-hub ssh-ed25519 ' /etc/slop-node/known_hosts
ip1="$(x hub awk -F'\t' '$1=="node1"{print $2}' /etc/slop-fleet/registry.tsv)"
ip2="$(x hub awk -F'\t' '$1=="node2"{print $2}' /etc/slop-fleet/registry.tsv)"
key1="$(x node1 sh -c 'wg pubkey < /etc/slop-node/wg.key')"
check "the two nodes got different addresses ($ip1, $ip2)" test -n "$ip1" -a -n "$ip2" -a "$ip1" != "$ip2"
check "hub has both peers live" sh -c "[ \"\$(${ENGINE[*]} exec hub wg show wg0 peers | wc -l)\" -eq 2 ]"
check "each peer is a /32 on the hub" sh -c "${ENGINE[*]} exec hub wg show wg0 allowed-ips | awk '{print \$2}' | grep -vq '/32\$' && exit 1 || exit 0"
check "the private key never left node1" sh -c "! ${ENGINE[*]} exec hub grep -rqF \"\$(${ENGINE[*]} exec node1 cat /etc/slop-node/wg.key)\" /etc/slop-fleet /etc/wireguard"
check "node files are 0600" sh -c "[ \"\$(${ENGINE[*]} exec node1 stat -c %a /etc/slop-node/node_secret /etc/wireguard/wg-slop.conf | sort -u)\" = 600 ]"
check "hub registry is 0600" sh -c "[ \"\$(${ENGINE[*]} exec hub stat -c %a /etc/slop-fleet/registry.tsv)\" = 600 ]"
check "node1 reaches the hub over the tunnel" x node1 ping -c1 -W2 10.66.0.1

echo "== isolation"
for n in node1 node2; do
  for port in 4300 4301; do
    x -d "$n" sh -c "ip=\$(awk -F= '\$1==\"NODE_IP\"{print \$2}' /etc/slop-node/pair.env); exec python3 -m http.server $port --bind \$ip" >/dev/null
  done
done
sleep 1
check "the hub reaches node1's agent port" x hub curl -s -m 3 -o /dev/null "http://$ip1:4300/"
check "the hub reaches node1's node-ctl port" x hub curl -s -m 3 -o /dev/null "http://$ip1:4301/"
out="$(x node1 /repo/scripts/pair.sh --check 2>&1 || true)"
check "pair.sh --check passes: the hub probed agent over the tunnel" sh -c "printf '%s' \"\$1\" | grep -q 'PASS  hub -> $ip1:4300 agent'" _ "$out"
check "and node-ctl" sh -c "printf '%s' \"\$1\" | grep -q 'PASS  hub -> $ip1:4301 node-ctl'" _ "$out"
check "the hub's probe is something a node may ask for" sh -c "printf 'probe\n' | ${ENGINE[*]} exec -i node1 ssh -T -F /dev/null -i /etc/slop-node/hub_ssh -o BatchMode=yes -o UserKnownHostsFile=/etc/slop-node/known_hosts -o HostKeyAlias=slop-fleet-hub slop-fleet@$HUB | grep -qx probe_4300=ok"
check "slop-fleet-hub probe on the hub says the same" sh -c "${ENGINE[*]} exec hub slop-fleet-hub probe node1 | grep -qx probe_4301=ok"
x node2 sh -c 'pkill -f "http[.]server 4301" || true'
out="$(x node2 env SLOP_CHECK_WAIT=0 /repo/scripts/pair.sh --check 2>&1)" && bad "--check fails when node-ctl isn't listening" || ok "--check fails when node-ctl isn't listening"
check "it says FAIL for 4301 and PASS for 4300" sh -c "printf '%s' \"\$1\" | grep -q 'FAIL  hub -> $ip2:4301 node-ctl' && printf '%s' \"\$1\" | grep -q 'PASS  hub -> $ip2:4300 agent'" _ "$out"
check "and the hint says nothing listens there" sh -c "printf '%s' \"\$1\" | grep -q 'nothing listens on $ip2:4301'" _ "$out"
x node2 sh -c "wg set wg-slop peer \$(wg show wg-slop peers) allowed-ips 10.66.0.0/24 && ip route add 10.66.0.0/24 dev wg-slop" || true
refuse "node2 can't reach node1's agent port even after widening its own AllowedIPs" x node2 curl -s -m 3 -o /dev/null "http://$ip1:4300/"
refuse "node2 can't reach node1's node-ctl port either" x node2 curl -s -m 3 -o /dev/null "http://$ip1:4301/"
refuse "node2 can't ping node1" x node2 ping -c1 -W2 "$ip1"
refuse "node1 can't reach a hub host port over the tunnel (ssh)" x node1 sh -c "exec 3<>/dev/tcp/10.66.0.1/22"
x hub sh -c 'iptables -N DOCKER-USER 2>/dev/null; true'
check "hub drops wg0->wg0 forwarding" x hub sh -c 'iptables -S FORWARD | grep -q -- "-i wg0 -o wg0 -j DROP"'

echo "== published ports on a node answer the hub through docker-style DNAT"
SVC=172.31.66.30
du_new="-A DOCKER-USER ! -s 10.66.0.1/32 -m conntrack --ctorigdst $ip1 --ctdir ORIGINAL -j DROP"
du_old="-A DOCKER-USER ! -s 10.66.0.1/32 -m conntrack --ctorigdst $ip1 -j DROP"
du_count() { x node1 iptables -S DOCKER-USER | grep -cxF -- "$1" || true; }
in_count() { x node1 iptables -S INPUT | grep -cxF -- "-A INPUT ! -s 10.66.0.1/32 -i wg-slop -j DROP" || true; }
is_eq "join installs the node drop for new connections only, once" "$(du_count "$du_new")" 1
is_eq "and not the old drop that ate the containers' replies" "$(du_count "$du_old")" 0
is_eq "the tunnel input drop is there once" "$(in_count)" 1
e run -d --name svc --hostname svc --network "$NET" --ip "$SVC" --cap-add NET_ADMIN "$IMAGE" sleep infinity >/dev/null
x svc ip route add 10.66.0.0/24 via 172.31.66.21
x -d svc python3 -m http.server 4302 --bind "$SVC" >/dev/null
x node1 sh -c "iptables -C FORWARD -j DOCKER-USER 2>/dev/null || iptables -I FORWARD -j DOCKER-USER"
x node1 iptables -t nat -A PREROUTING -d "$ip1" -p tcp --dport 4302 -j DNAT --to-destination "$SVC:4302"
sleep 1
check "the hub reaches a port node1 forwards to a container, so the container's replies get out" x hub curl -s -m 3 -o /dev/null "http://$ip1:4302/"
refuse "a host that isn't the hub can't open a connection to that port" x svc curl -s -m 3 -o /dev/null "http://$ip1:4302/"
x node1 iptables -D DOCKER-USER ! -s 10.66.0.1 -m conntrack --ctorigdst "$ip1" --ctdir ORIGINAL -j DROP
x node1 iptables -I DOCKER-USER ! -s 10.66.0.1 -m conntrack --ctorigdst "$ip1" -j DROP
x node1 iptables -I DOCKER-USER ! -s 10.66.0.1 -m conntrack --ctorigdst "$ip1" -j DROP
x node1 sh -c "sed -i 's/ --ctdir ORIGINAL//g' /etc/wireguard/wg-slop.conf"
refuse "with the old node rule the hub's connections die (the bug)" x hub curl -s -m 3 -o /dev/null "http://$ip1:4302/"
check "pair.sh --firewall fixes a node paired before the fix" x node1 /repo/scripts/pair.sh --firewall
check "the hub reaches the forwarded port again" x hub curl -s -m 3 -o /dev/null "http://$ip1:4302/"
is_eq "every copy of the old drop is gone" "$(du_count "$du_old")" 0
is_eq "the new drop is there once" "$(du_count "$du_new")" 1
check "wg-slop.conf now carries the new hooks" x node1 grep -q -- '--ctdir ORIGINAL' /etc/wireguard/wg-slop.conf
check "pair.sh --firewall runs again" x node1 /repo/scripts/pair.sh --firewall
is_eq "and adds nothing twice" "$(du_count "$du_new"):$(in_count)" 1:1
is_eq "the conf keeps one set of hooks" "$(x node1 grep -c '^PostUp = ' /etc/wireguard/wg-slop.conf)" 5
x node1 sh -c 'wg-quick down wg-slop && wg-quick up wg-slop' >/dev/null 2>&1
is_eq "a tunnel restart leaves one copy of each rule" "$(du_count "$du_new"):$(in_count)" 1:1
check "and the hub still reaches the forwarded port" x hub curl -s -m 3 -o /dev/null "http://$ip1:4302/"
check "wg-quick down takes the node rules away" sh -c "${ENGINE[*]} exec node1 wg-quick down wg-slop >/dev/null 2>&1 && [ \"\$(${ENGINE[*]} exec node1 iptables -S DOCKER-USER | grep -c ctorigdst)\" -eq 0 ]"
x node1 wg-quick up wg-slop >/dev/null 2>&1
x node1 iptables -t nat -D PREROUTING -d "$ip1" -p tcp --dport 4302 -j DNAT --to-destination "$SVC:4302"
e rm -f -t 1 svc >/dev/null

echo "== relay media through the hub, no router port forward"
CLI=172.31.66.40
e run -d --name cli --hostname cli --network "$NET" --ip "$CLI" "$IMAGE" sleep infinity >/dev/null
x -d node2 python3 -c '
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind((sys.argv[1], 8189))
while True:
    d, a = s.recvfrom(4096)
    s.sendto(("saw %s %d " % (a[0], len(d))).encode() + d, a)
' "$ip2" >/dev/null
udp_ask() { x cli python3 -c '
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(2)
s.sendto(b"x" * int(sys.argv[2]), (sys.argv[1], 8189))
d, a = s.recvfrom(4096)
print("%s:%d %s" % (a[0], a[1], " ".join(d.decode().split()[:3])))
' "$HUB" "${1:-32}"; }
fwd_count() { x hub sh -c "iptables -t nat -S SLOP-FLEET-RELAY 2>/dev/null | grep -c -- '-j DNAT' || true"; }
jump_count() { x hub sh -c "{ iptables -t nat -S PREROUTING; iptables -t nat -S POSTROUTING; iptables -S FORWARD; } | grep -c -- '-j SLOP-FLEET-RELAY' || true"; }
x hub iptables -P FORWARD DROP
refuse "before relay-forward, udp 8189 on the hub reaches nothing" udp_ask
is_eq "and the hub has no relay rules" "$(fwd_count):$(jump_count)" 0:0
is_eq "relay-forward with no name says off" "$(x hub slop-fleet-hub relay-forward | head -1)" relay_forward=off
refuse "relay-forward refuses an untrusted node" x hub slop-fleet-hub relay-forward node1
refuse "relay-forward refuses a node that isn't paired" x hub slop-fleet-hub relay-forward ghost
refuse "relay-forward refuses a bad name" x hub slop-fleet-hub relay-forward 'a;rm'
is_eq "and nothing got forwarded" "$(fwd_count):$(jump_count)" 0:0
check "relay-forward node2" x hub slop-fleet-hub relay-forward node2
check "relay-forward node2 again" x hub slop-fleet-hub relay-forward node2
is_eq "one DNAT and one jump in each of PREROUTING, POSTROUTING and FORWARD" "$(fwd_count):$(jump_count)" 1:3
is_eq "a client on the internet side gets an answer from the hub's address and port" "$(udp_ask | cut -d' ' -f1)" "$HUB:8189"
is_eq "the node sees the hub's tunnel address, so the reply goes back through the tunnel" "$(udp_ask | cut -d' ' -f3)" 10.66.0.1
is_eq "a 1300 byte datagram (bigger than webrtc's 1200) gets through whole" "$(udp_ask 1300 | cut -d' ' -f4)" 1300
check "the hub firewall re-applies" x hub slop-fleet-hub firewall
is_eq "and adds nothing twice" "$(fwd_count):$(jump_count)" 1:3
check "wg0.conf runs the hub firewall on up and down" sh -c "${ENGINE[*]} exec hub grep -qx 'PostUp = /usr/local/sbin/slop-fleet-hub firewall' /etc/wireguard/wg0.conf && ${ENGINE[*]} exec hub grep -qx 'PostDown = /usr/local/sbin/slop-fleet-hub firewall-down' /etc/wireguard/wg0.conf"
x hub slop-fleet-hub firewall-down
is_eq "firewall-down (wg-quick down) takes the forward away" "$(fwd_count):$(jump_count)" 0:0
check "but keeps which node holds it" x hub grep -qx node2 /etc/slop-fleet/relay-forward
x hub slop-fleet-hub firewall
is_eq "firewall (wg-quick up, so every boot) brings it back once" "$(fwd_count):$(jump_count)" 1:3
is_eq "and it still answers" "$(udp_ask | cut -d' ' -f1)" "$HUB:8189"
check "show names the node and says live" sh -c "${ENGINE[*]} exec hub slop-fleet-hub relay-forward | grep -qx relay_forward=node2 && ${ENGINE[*]} exec hub slop-fleet-hub relay-forward | grep -qx live=yes"
check "node2's whoami says the hub forwards to it" sh -c "${ENGINE[*]} exec node2 /repo/scripts/pair.sh --whoami | grep -qx relay_forward=yes"
check "node1's says it doesn't" sh -c "${ENGINE[*]} exec node1 /repo/scripts/pair.sh --whoami | grep -qx relay_forward=no"
check "fleet can read which node holds it" x hub grep -qx node2 /etc/slop-fleet/relay-forward
check "relay-forward off" x hub slop-fleet-hub relay-forward off
check "relay-forward off again" x hub slop-fleet-hub relay-forward off
is_eq "off takes every rule and jump away" "$(fwd_count):$(jump_count)" 0:0
refuse "and the chains are gone" x hub sh -c 'iptables -S SLOP-FLEET-RELAY || iptables -t nat -S SLOP-FLEET-RELAY || iptables -t nat -S SLOP-FLEET-RELAY-POST'
refuse "and udp 8189 reaches nothing again" udp_ask
refuse "and the holder file is gone" x hub test -e /etc/slop-fleet/relay-forward
x hub slop-fleet-hub firewall
is_eq "off stays off when the firewall is applied again" "$(fwd_count):$(jump_count)" 0:0
x hub iptables -P FORWARD ACCEPT
leak_count() { x node2 sh -c "iptables -S DOCKER-USER | grep -c -- '--sport 8189' || true"; }
x node2 sh -c 'printf "RELAY_MODE=hub\n" > /etc/slop-node/node.env'
check "pair.sh --firewall on a node relaying via the hub" x node2 /repo/scripts/pair.sh --firewall
is_eq "adds the drop for udp from port 8189 that isn't going into the tunnel, once" "$(leak_count)" 1
x node2 /repo/scripts/pair.sh --firewall >/dev/null
is_eq "and once after running again" "$(leak_count)" 1
x node2 sh -c 'wg-quick down wg-slop && wg-quick up wg-slop' >/dev/null 2>&1
is_eq "and once after a tunnel restart" "$(leak_count)" 1
check "it is the rule node.py checks for" x node2 iptables -w -C DOCKER-USER -p udp -m udp --sport 8189 ! -o wg-slop -j DROP
x node2 sh -c 'printf "RELAY_MODE=direct\n" > /etc/slop-node/node.env'
x node2 /repo/scripts/pair.sh --firewall >/dev/null
is_eq "direct mode takes it away again" "$(leak_count)" 0
x node2 rm -f /etc/slop-node/node.env
x hub slop-fleet-hub relay-forward node2 >/dev/null
e rm -f -t 1 cli >/dev/null

echo "== node priority"
reg7() { x hub awk -F'\t' '$1 == "node1" { print $7 }' /etc/slop-fleet/registry.tsv; }
is_eq "a new node waits behind the hub until it is promoted" "$(x hub slop-fleet-hub priority node1 | grep '^priority=')" priority=200
is_eq "and the registry says so" "$(reg7)" 200
check "priority ahead promotes it before the hub" x hub slop-fleet-hub priority node1 ahead
is_eq "as 10" "$(reg7)" 10
check "priority first is saved" x hub slop-fleet-hub priority node1 first
is_eq "and lands in the registry" "$(reg7)" 1
check "priority backup is saved" x hub slop-fleet-hub priority node1 backup
is_eq "as 200, behind the hub" "$(reg7)" 200
refuse "the hub's own priority" x hub slop-fleet-hub priority node1 100
refuse "a priority that isn't a number" x hub slop-fleet-hub priority node1 '1;rm'
refuse "a priority of zero" x hub slop-fleet-hub priority node1 0
refuse "a priority for a node that isn't paired" x hub slop-fleet-hub priority ghost first
check "priority default puts it back" x hub slop-fleet-hub priority node1 default
is_eq "behind the hub, 200" "$(reg7)" 200

echo "== published ports stay on the tunnel"
check "every hub port in fleet/hub.yml binds the tunnel address only" python3 - "$ROOT/fleet/hub.yml" "\${HUB_WG_IP:-10.66.0.1}:" <<'PY'
import sys, yaml
for tag in ("!override", "!reset"):
    yaml.SafeLoader.add_constructor(tag, lambda loader, node: loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode) else None)
svcs = yaml.safe_load(open(sys.argv[1]))["services"]
bad = [p for s in svcs.values() for p in (s or {}).get("ports") or [] if not str(p).startswith(sys.argv[2])]
sys.exit(1 if bad else 0)
PY
check "every node port in fleet/node.yml binds the node's tunnel address, but relay's media port binds RELAY_BIND_IP only (F18)" python3 - "$ROOT/fleet/node.yml" "\${NODE_IP:?}:" "\${RELAY_BIND_IP:?}:8189:8189/udp" <<'PY'
import sys, yaml
for tag in ("!override", "!reset"):
    yaml.SafeLoader.add_constructor(tag, lambda loader, node: loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode) else None)
svcs = yaml.safe_load(open(sys.argv[1]))["services"]
ports = [(n, str(p)) for n, s in svcs.items() for p in (s or {}).get("ports") or []]
media = [(n, p) for n, p in ports if not p.startswith(sys.argv[2])]
sys.exit(1 if not ports or media != [("relay", sys.argv[3])] else 0)
PY

check "every base port a node could start is replaced with one on the node's tunnel address (F18)" python3 - "$ROOT/docker-compose.yml" "$ROOT/fleet/node.yml" "\${NODE_IP:?}:" <<'PY'
import sys, yaml
class Over(list):
    pass
class Loader(yaml.SafeLoader):
    pass
Loader.add_constructor("!override", lambda loader, node: Over(loader.construct_sequence(node)))
Loader.add_constructor("!reset", lambda loader, node: None)
base = yaml.load(open(sys.argv[1]), Loader)["services"]
node = yaml.load(open(sys.argv[2]), Loader)["services"]
published = [n for n, s in base.items() if (s or {}).get("ports")]
allowed = lambda n, p: str(p).startswith(sys.argv[3]) or (n, str(p)) == ("relay", "${RELAY_BIND_IP:?}:8189:8189/udp")
bad = [n for n in published if not isinstance((node.get(n) or {}).get("ports"), Over) or any(not allowed(n, p) for p in node[n]["ports"])]
print(published, bad)
sys.exit(1 if bad or not published else 0)
PY
check "node.py refuses services that aren't node services (F18)" python3 - "$ROOT/scripts/fleet" <<'PY'
import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import node
n = node.Node.__new__(node.Node)
n.trusted = n.replica = True
n.pair = {"NODE_IP": "10.66.0.3"}
n.state = {}
everything = {"frontend", "video", "voice", "relay", "dummy", "api", "chat"}
refused = [s for s in ["frontend", "video", "voice"] if not n.blocked(s, True, everything)]
sys.exit(1 if refused or n.blocked("api", True, everything) or n.blocked("chat", True, everything) else 0)
PY
check "node.py runs the fake streams only on a trusted node that set a count, and they publish no ports" python3 - "$ROOT/scripts/fleet" "$ROOT/fleet/node.yml" <<'PY'
import sys, yaml
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import node
for tag in ("!override", "!reset"):
    yaml.SafeLoader.add_constructor(tag, lambda loader, n: loader.construct_sequence(n) if isinstance(n, yaml.SequenceNode) else None)
d = yaml.safe_load(open(sys.argv[2]))["services"]["dummy"]
n = node.Node.__new__(node.Node)
n.trusted = n.replica = True
n.pair = {"NODE_IP": "10.66.0.3"}
everything = {"dummy", "api", "chat"}
n.state = {}
unset = n.blocked("dummy", False, everything)
n.state = {"DUMMY_STREAMS": "0"}
zero = n.blocked("dummy", False, everything)
n.state = {"DUMMY_STREAMS": "5"}
good = n.blocked("dummy", False, everything)
n.trusted = False
untrusted = n.blocked("dummy", False, everything)
sys.exit(0 if unset and zero and good is None and untrusted and not d.get("ports") and d["environment"]["VIDEO_WS_URL"] == "ws://${HUB_IP:?}:7880/ws" else 1)
PY
check "node.py runs relay only on a trusted node with a public ip and a lan bind address that aren't the tunnel's (F18)" python3 - "$ROOT/scripts/fleet" <<'PY'
import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import node
n = node.Node.__new__(node.Node)
n.pair = {"NODE_IP": "10.66.0.3", "NODE_NAME": "pc1", "HUB_IP": "10.66.0.1"}
n.name = "pc1"
n.trusted = n.replica = True
n.images, n.tag = "ghcr.io/x/", "t"
everything = {"relay", "api"}
n.state = {}
unset = n.blocked("relay", False, everything)
fails = []
for pub, bind in [("35.146.62.110", "0.0.0.0"), ("35.146.62.110", "10.66.0.3"), ("35.146.62.110", "10.66.0.9"), ("35.146.62.110", "127.0.0.1"), ("10.66.0.3", "192.168.1.50"), ("nope", "192.168.1.50"), ("35.146.62.110", "192.168.1.050")]:
    n.state = {"RELAY_PUBLIC_IP": pub, "RELAY_BIND_IP": bind}
    if not n.blocked("relay", False, everything):
        fails.append((pub, bind))
n.state = {"RELAY_PUBLIC_IP": "35.146.62.110", "RELAY_BIND_IP": "192.168.1.50"}
good = n.blocked("relay", False, everything)
n.trusted = False
untrusted = n.blocked("relay", False, everything)
n.trusted = True
env = dict(l.split("=", 1) for l in n.env_text(["agent", "api", "relay"]).splitlines())
idle = dict(l.split("=", 1) for l in n.env_text(["agent"]).splitlines())
print(unset, fails, good, untrusted, env.get("RELAY_BIND_IP"), idle.get("RELAY_BIND_IP"))
sys.exit(0 if unset and not fails and good is None and untrusted and env["RELAY_BIND_IP"] == "192.168.1.50" and env["RELAY_PUBLIC_IP"] == "35.146.62.110" and idle["RELAY_BIND_IP"] == "10.66.0.3" and idle["RELAY_PUBLIC_IP"] == "10.66.0.3" else 1)
PY
check "node containers are named <service>-<node name> and know their machine" python3 - "$ROOT/fleet/node.yml" <<'PY'
import sys, yaml
for tag in ("!override", "!reset"):
    yaml.SafeLoader.add_constructor(tag, lambda loader, node: loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode) else None)
svcs = yaml.safe_load(open(sys.argv[1]))["services"]
names = {n: (s or {}).get("container_name") for n, s in svcs.items() if (s or {}).get("container_name")}
named = all(v == f"{n}-${{NODE_NAME:?}}" for n, v in names.items()) and {"api", "chat", "events", "home", "agent", "node-ctl"} <= set(names)
tagged = all((svcs[n].get("environment") or {}).get("MACHINE_NAME") == "${NODE_NAME:?}" for n in ["api", "chat", "events", "home", "agent", "node-ctl"])
sys.exit(0 if named and tagged else 1)
PY

echo "== hub refuses bad input"
refuse "a key with a newline (config injection)" x hub slop-fleet-hub add evil "$(printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nAllowedIPs = 0.0.0.0/0')"
refuse "a key with the wrong length" x hub slop-fleet-hub add evil abc=
refuse "a bad name" x hub slop-fleet-hub add 'Bad Name;rm' "$(x hub wg genkey | x -i hub wg pubkey)"
refuse "node1's name with another key" x hub slop-fleet-hub add node1 "$(x hub wg genkey | x -i hub wg pubkey)"
refuse "node1's key under another name" x hub slop-fleet-hub add other "$key1"
refuse "a redis grant for an untrusted node" x hub slop-fleet-hub grant node1 6379
refuse "a postgres grant by hand (F13: it skipped the pg_hba reject)" x hub slop-fleet-hub grant node1 5432

refuse "so postgres is not open to node1" x hub sh -c "iptables -S SLOP-FLEET-IN | grep -q -- '-s $ip1/32 -p tcp -m tcp --dport 5432'"
refuse "an untrusted node can't get a database replica (F15)" x node1 /repo/scripts/pair.sh --fetch-secrets database-replica
refuse "nor can a trusted node that was not allowed one (F15)" x hub slop-fleet-hub replica add node2
refuse "replica allow is refused for an untrusted node (F15)" x hub slop-fleet-hub replica allow node1
refuse "no stray AllowedIPs in wg0.conf" x hub grep -q '0.0.0.0/0' /etc/wireguard/wg0.conf

echo "== secrets and the primary lock"
x hub sh -c 'mkdir -p /root/slop-stream-architecture && printf "ADMIN_NAMES=billy\nCHAT_PERSIST=1\nOPENAI_API_KEY=sk-not-for-chat\nOPS_TOKEN=hub-only\n" > /root/slop-stream-architecture/.env'
check "trusted node2 fetches chat's variables" x node2 /repo/scripts/pair.sh --fetch-secrets chat
check "chat gets what it needs" x node2 sh -c 'grep -q "^CHAT_PERSIST=1$" /etc/slop-node/secrets/chat.env && grep -q "^ADMIN_NAMES=billy$" /etc/slop-node/secrets/chat.env'
refuse "chat doesn't get the openai key" x node2 grep -q OPENAI /etc/slop-node/secrets/chat.env
refuse "chat doesn't get the hub's ops token" x node2 grep -q hub-only /etc/slop-node/secrets/chat.env
check "the secrets file is 0600" sh -c "[ \"\$(${ENGINE[*]} exec node2 stat -c %a /etc/slop-node/secrets/chat.env)\" = 600 ]"
refuse "untrusted node1 can't fetch api's variables" x node1 /repo/scripts/pair.sh --fetch-secrets api
check "trusted node2 may reach redis on the hub" x hub sh -c "iptables -S SLOP-FLEET-IN | grep -q -- '-s $ip2/32 -p tcp -m tcp --dport 6379 -j RETURN'"
refuse "untrusted node1 may not" x hub sh -c "iptables -S SLOP-FLEET-IN | grep -q -- '-s $ip1/32 -p tcp -m tcp --dport 6379'"
refuse "node1 can't claim the database primary while the hub has it" x node1 /repo/scripts/pair.sh --primary claim database
x hub slop-fleet-hub primary release database hub >/dev/null
check "after the hub releases it, node1 can" x node1 /repo/scripts/pair.sh --primary claim database
check "the lock holds node1's key, not its name (F16)" x hub grep -qxF "$(printf 'database\t%s' "$key1")" /etc/slop-fleet/primaries.tsv
check "show names the holder" sh -c "${ENGINE[*]} exec node2 /repo/scripts/pair.sh --primary show database | grep -qx database=node1"
refuse "and node2 then can't" x node2 /repo/scripts/pair.sh --primary claim database
refuse "node2 can't release node1's lock" x node2 /repo/scripts/pair.sh --primary release database
x node1 /repo/scripts/pair.sh --primary release database >/dev/null
x hub slop-fleet-hub primary claim database hub >/dev/null
fake="$(x hub wg genkey | x -i hub wg pubkey)"
x hub sh -c "printf 'hub\t10.66.0.250\t%s\tno\t0\tno\n' '$fake' >> /etc/slop-fleet/registry.tsv"
refuse "an old node literally named hub can't release the hub's lock (F16)" x hub sh -c "printf 'primary release database\n' | slop-fleet-hub as-node hub"
check "the hub still holds it" sh -c "${ENGINE[*]} exec hub slop-fleet-hub primary show database hub | grep -qx database=hub"
x hub slop-fleet-hub revoke hub >/dev/null
old_secret="$(x node2 cat /etc/slop-node/node_secret)"
check "node2 rotates its secret" x node2 /repo/scripts/pair.sh --rotate
check "and gets a new one" sh -c "[ \"\$(${ENGINE[*]} exec node2 cat /etc/slop-node/node_secret)\" != '$old_secret' ]"
check "that matches the hub's" sh -c "[ \"\$(${ENGINE[*]} exec node2 cat /etc/slop-node/node_secret)\" = \"\$(${ENGINE[*]} exec hub cat /etc/slop-fleet/nodes/node2/secret)\" ]"

echo "== parallel pairing"
x hub sh -c 'for i in 1 2 3 4 5 6; do (slop-fleet-hub add par$i "$(wg genkey | wg pubkey)" >/dev/null) & done; wait'
check "six parallel adds got six different addresses" sh -c "[ \"\$(${ENGINE[*]} exec hub sh -c \"awk -F'\t' '/^par/{print \\\$2}' /etc/slop-fleet/registry.tsv | sort -u | wc -l\")\" -eq 6 ]"
check "and all six are live" sh -c "[ \"\$(${ENGINE[*]} exec hub wg show wg0 peers | wc -l)\" -eq 8 ]"
for i in 1 2 3 4 5 6; do x hub slop-fleet-hub remove "par$i" >/dev/null; done

echo "== init again keeps peers"
x hub slop-fleet-hub init >/dev/null
check "peers survive a second init" sh -c "[ \"\$(${ENGINE[*]} exec hub wg show wg0 peers | wc -l)\" -eq 2 ]"
check "the firewall jump is there once" sh -c "[ \"\$(${ENGINE[*]} exec hub iptables -S FORWARD | grep -c -- '-i wg0 -o wg0 -j DROP')\" -eq 1 ]"

echo "== unpair"
check "node1 unpairs" x node1 /repo/scripts/pair.sh --unpair
refuse "node1's key is gone from wg show right away" sh -c "${ENGINE[*]} exec hub wg show wg0 peers | grep -qxF '$key1'"
refuse "node1 is gone from the registry" x hub grep -q '^node1' /etc/slop-fleet/registry.tsv
refuse "node1's secrets are gone on the hub" x hub test -e /etc/slop-fleet/nodes/node1
refuse "node1's grants are gone" x hub sh -c "iptables -S SLOP-FLEET-IN | grep -q '$ip1'"
refuse "node1's secrets are gone on node1" x node1 test -e /etc/slop-node/node_secret
refuse "node1 can't reach the hub any more" x node1 ping -c1 -W2 10.66.0.1
refuse "node1's ssh key is gone from the hub" x hub grep -q slop-node-node1 /var/lib/slop-fleet/.ssh/authorized_keys
check "a new machine doesn't get node1's old address" sh -c "[ \"\$(${ENGINE[*]} exec hub slop-fleet-hub add fresh \"\$(${ENGINE[*]} exec hub sh -c 'wg genkey | wg pubkey')\" | awk -F= '\$1==\"ip\"{print \$2}')\" != '$ip1' ]"
check "reclaim frees it on purpose" x hub slop-fleet-hub reclaim "$ip1"
x hub slop-fleet-hub remove fresh >/dev/null

echo "== hub-side revoke (stolen node)"
key2="$(x node2 sh -c 'wg pubkey < /etc/slop-node/wg.key')"
check "revoke node2 from the hub alone" x hub slop-fleet-hub revoke node2
refuse "revoking the relay-forward node drops the holder" x hub test -e /etc/slop-fleet/relay-forward
is_eq "and its forward rules" "$(fwd_count):$(jump_count)" 0:0
refuse "node2 is gone from wg show" sh -c "${ENGINE[*]} exec hub wg show wg0 peers | grep -qxF '$key2'"
refuse "node2 can't reach the hub with its old key" x node2 ping -c1 -W2 10.66.0.1
refuse "node2 can't ask the hub for anything any more (F14)" x node2 /repo/scripts/pair.sh --rotate
refuse "node2 can't log in to the hub as root (F14)" hub_ssh node2 -i /etc/slop-node/hub_ssh "root@$HUB" id
refuse "node2 can't re-pair with its old token" x node2 sh -c "rm -f /etc/slop-node/pair.env && /repo/scripts/pair.sh --join '$tok2' --yes --tunnel-only"
tok4="$(invite node2b)"
refuse "node2 can't re-pair with its revoked keys even with a new invite (F14)" x node2 sh -c "rm -f /etc/slop-node/pair.env && /repo/scripts/pair.sh --join '$tok4' --yes --tunnel-only"
check "a fresh machine can use a new invite" join node3 "$(invite node3)"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
