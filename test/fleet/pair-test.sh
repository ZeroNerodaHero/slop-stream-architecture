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
refuse() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi; }

cleanup() {
  e rm -f -t 1 hub node1 node2 >/dev/null 2>&1 || true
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
x hub sh -c 'mkdir -p /root/.ssh && chmod 700 /root/.ssh && /usr/sbin/sshd'
for n in node1 node2; do
  x "$n" sh -c 'mkdir -p /root/.ssh && ssh-keygen -q -t ed25519 -N "" -f /root/.ssh/id_ed25519'
  x "$n" cat /root/.ssh/id_ed25519.pub | x -i hub sh -c 'cat >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys'
done

pair() { x "$1" /repo/scripts/pair.sh --ssh "root@$HUB" --name "$1" --yes --tunnel-only "${@:2}"; }

echo "== pair"
check "node1 pairs" pair node1
check "node2 pairs as trusted" pair node2 --trusted
check "pairing again is a no-op" pair node1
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
  x -d "$n" sh -c "ip=\$(awk -F= '\$1==\"NODE_IP\"{print \$2}' /etc/slop-node/pair.env); exec python3 -m http.server 4300 --bind \$ip" >/dev/null
done
sleep 1
check "the hub reaches node1's agent port" x hub curl -s -m 3 -o /dev/null "http://$ip1:4300/"
x node2 sh -c "wg set wg-slop peer \$(wg show wg-slop peers) allowed-ips 10.66.0.0/24 && ip route add 10.66.0.0/24 dev wg-slop" || true
refuse "node2 can't reach node1's agent port even after widening its own AllowedIPs" x node2 curl -s -m 3 -o /dev/null "http://$ip1:4300/"
refuse "node2 can't ping node1" x node2 ping -c1 -W2 "$ip1"
refuse "node1 can't reach a hub host port over the tunnel (ssh)" x node1 sh -c "exec 3<>/dev/tcp/10.66.0.1/22"
x hub sh -c 'iptables -N DOCKER-USER 2>/dev/null; true'
check "hub drops wg0->wg0 forwarding" x hub sh -c 'iptables -S FORWARD | grep -q -- "-i wg0 -o wg0 -j DROP"'

echo "== hub refuses bad input"
refuse "a key with a newline (config injection)" x hub slop-fleet-hub add evil "$(printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nAllowedIPs = 0.0.0.0/0')"
refuse "a key with the wrong length" x hub slop-fleet-hub add evil abc=
refuse "a bad name" x hub slop-fleet-hub add 'Bad Name;rm' "$(x hub wg genkey | x -i hub wg pubkey)"
refuse "node1's name with another key" x hub slop-fleet-hub add node1 "$(x hub wg genkey | x -i hub wg pubkey)"
refuse "node1's key under another name" x hub slop-fleet-hub add other "$key1"
refuse "a redis grant for an untrusted node" x hub slop-fleet-hub grant node1 6379
check "a postgres grant for an untrusted node" x hub slop-fleet-hub grant node1 5432
check "the grant is in the firewall" x hub sh -c "iptables -S SLOP-FLEET-IN | grep -q -- '-s $ip1/32 -p tcp -m tcp --dport 5432 -j RETURN'"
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
refuse "and node2 then can't" x node2 /repo/scripts/pair.sh --primary claim database
x node1 /repo/scripts/pair.sh --primary release database >/dev/null
x hub slop-fleet-hub primary claim database hub >/dev/null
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
check "a new machine doesn't get node1's old address" sh -c "[ \"\$(${ENGINE[*]} exec hub slop-fleet-hub add fresh \"\$(${ENGINE[*]} exec hub sh -c 'wg genkey | wg pubkey')\" | awk -F= '\$1==\"ip\"{print \$2}')\" != '$ip1' ]"
check "reclaim frees it on purpose" x hub slop-fleet-hub reclaim "$ip1"
x hub slop-fleet-hub remove fresh >/dev/null

echo "== hub-side revoke (stolen node)"
key2="$(x node2 sh -c 'wg pubkey < /etc/slop-node/wg.key')"
check "revoke node2 from the hub alone" x hub slop-fleet-hub revoke node2
refuse "node2 is gone from wg show" sh -c "${ENGINE[*]} exec hub wg show wg0 peers | grep -qxF '$key2'"
refuse "node2 can't reach the hub with its old key" x node2 ping -c1 -W2 10.66.0.1

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
