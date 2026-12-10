#!/usr/bin/env bash
set -euo pipefail

FLEET_DIR="${SLOP_FLEET_DIR:-/etc/slop-fleet}"
if [ -r "$FLEET_DIR/hub.env" ]; then
  while IFS='=' read -r _k _v; do
    case "$_k" in
      SLOP_WG_NET|SLOP_WG_IFACE|SLOP_WG_PORT|SLOP_PUSH_PORT)
        [ -n "${!_k:-}" ] || export "$_k=$_v" ;;
    esac
  done < "$FLEET_DIR/hub.env"
  unset _k _v
fi
WG_DIR="${SLOP_WG_DIR:-/etc/wireguard}"
IFACE="${SLOP_WG_IFACE:-wg0}"
PORT="${SLOP_WG_PORT:-51820}"
NET="${SLOP_WG_NET:-10.66.0}"
HUB_IP="$NET.1"
FLEET_PORT="${SLOP_FLEET_PORT:-4400}"
PUSH_PORT="${SLOP_PUSH_PORT:-3003}"
CHAIN_IN="SLOP-FLEET-IN"
CHAIN_HOST="SLOP-FLEET-HOST"
CHAIN_RELAY="SLOP-FLEET-RELAY"
CHAIN_RELAY_POST="SLOP-FLEET-RELAY-POST"
RELAY_UDP_PORT="${SLOP_RELAY_UDP_PORT:-8189}"
REGISTRY="$FLEET_DIR/registry.tsv"
REVOKED="$FLEET_DIR/revoked.tsv"
GRANTS="$FLEET_DIR/grants.tsv"
INVITES="$FLEET_DIR/invites.tsv"
BANNED="$FLEET_DIR/banned-keys"
ENDPOINT_FILE="$FLEET_DIR/endpoint"
LOCK="$FLEET_DIR/registry.lock"
NODE_PRIORITY=200
AHEAD_PRIORITY=10
HUB_PRIORITY=100
PROBE_PORTS="4300 4301"
NODES="$FLEET_DIR/nodes"
HUB_KEY="$FLEET_DIR/hub.key"
RELAY_FORWARD="$FLEET_DIR/relay-forward"
CONF="$WG_DIR/$IFACE.conf"
NAME_RE='^[a-z0-9][a-z0-9-]{0,30}$'
KEY_RE='^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$'
IP_RE="^${NET//./\\.}\\.([0-9]{1,3})$"
TRUSTED_PORTS="5432 6379 7880 7881 8333"
PRIMARIES="$FLEET_DIR/primaries.tsv"
PRIMARY_KINDS="database redis s3"
DOCKER="${SLOP_DOCKER:-docker}"
DB_CONTAINER="${SLOP_DB_CONTAINER:-database}"
REDIS_CONTAINER="${SLOP_REDIS_CONTAINER:-redis}"
PGDATA_DIR=/var/lib/postgresql/data
JOIN_USER="${SLOP_JOIN_USER:-slop-fleet}"
JOIN_HOME="${SLOP_JOIN_HOME:-/var/lib/slop-fleet}"
AUTH_KEYS="$JOIN_HOME/.ssh/authorized_keys"
HOST_KEY="${SLOP_SSH_HOST_KEY:-/etc/ssh/ssh_host_ed25519_key.pub}"
HUB_BIN=/usr/local/sbin/slop-fleet-hub
RESERVED_NAMES="hub all none root admin fleet localhost primary self"
HUB_HOLDER="@hub"
INVITE_ID_RE='^[0-9a-f]{32}$'
SSH_KEY_RE='^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$'
HOST_RE='^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$'
SLOT_GC_HOURS=6

die() { printf 'slop-fleet-hub: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<USAGE
slop-fleet-hub: the WireGuard hub side of scripts/pair.sh (docs/fleet.md)

  init [--endpoint host] [--ssh-port n]
                               make this machine the hub (idempotent)
  invite <name> [--trusted] [--replica] [--ttl minutes]
                               print a one-time join token for a new machine
  uninvite <name>              throw away an unused join token
  add <name> <pubkey> [--trusted] [--replica] [--replace]
                               add a node by hand, print its address and secrets
  remove <name>                unpair a node right now
  revoke <name>                same as remove, for a dead or stolen node
  reclaim <ip>                 let a revoked address be handed out again
  rotate <name>                new node secret and ops token
  ungrant <name> <port>        drop an old per-port grant
  list [--tsv]                 nodes, addresses, last handshake, transfer
  check-monitor                can the monitor container reach each node's agent
  primary claim|release|show <database|redis|s3> <name|hub>
                               the one-primary lock (the hub holds all three at first)
  secrets <name> <service>     print only the variables that service needs
  replica add|remove|allow|deny|gc|list [name]
                               postgres replicas, only on trusted nodes allowed one
  priority <name> [n|first|ahead|default|backup]
                               who gets traffic first: lower first. the hub is 100.
                               a new node is 200 (behind the hub) until it is promoted:
                               ahead is 10, first is 1, backup and default are 200
  probe <name>                 can the hub open tcp to the node's agent (4300) and node-ctl (4301)
  relay-forward [<name>|off]   send public udp $RELAY_UDP_PORT to that trusted node's relay over the
                               tunnel, so the node needs no router port forward. no name: show
  info                         hub public key, port, address
  firewall                     re-apply the hub firewall (wg-quick runs this)

  join <invite> and as-node <name> are what the $JOIN_USER ssh keys are forced to run
USAGE
}

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root"; }

valid_known() { [[ $1 =~ $NAME_RE ]] || die "bad name '$1': a-z 0-9 and -, up to 31, starting with a letter or digit"; }
valid_name() {
  valid_known "$1"
  case " $RESERVED_NAMES " in *" $1 "*) die "'$1' is reserved, pick another name" ;; esac
}
valid_key() { [[ $1 =~ $KEY_RE ]] || die "bad public key"; }
valid_ip() {
  [[ $1 =~ $IP_RE ]] || die "bad address '$1'"
  local o="${BASH_REMATCH[1]}"
  if [ "$o" -lt 2 ] || [ "$o" -gt 254 ]; then die "bad address '$1'"; fi
}
refuse_grant() {
  case "$1" in
    5432) die "postgres is never granted by hand. 'replica add <name>' opens it together with the pg_hba lines, and only for a trusted node allowed a replica" ;;
    *) die "nothing is granted port by port. trusted nodes get $TRUSTED_PORTS; redis has no per-user limits, so only trusted nodes may reach it" ;;
  esac
}

lock() {
  mkdir -p "$FLEET_DIR"
  exec 9>"$LOCK"
  flock -w 30 9 || die "registry is locked by another pair, try again"
}

ensure_dirs() {
  umask 077
  mkdir -p "$FLEET_DIR" "$NODES" "$WG_DIR"
  chmod 700 "$FLEET_DIR" "$NODES"
  touch "$REGISTRY" "$REVOKED" "$GRANTS" "$INVITES" "$BANNED"
  chmod 600 "$REGISTRY" "$REVOKED" "$GRANTS" "$INVITES" "$BANNED"
  if [ ! -f "$PRIMARIES" ]; then
    printf 'database\t%s\nredis\t%s\ns3\t%s\n' "$HUB_HOLDER" "$HUB_HOLDER" "$HUB_HOLDER" > "$PRIMARIES"
    chmod 600 "$PRIMARIES"
  fi
}

field() { awk -F'\t' -v n="$1" -v f="$2" '$1 == n { print $f; exit }' "$REGISTRY"; }
exists() { [ -n "$(field "$1" 1)" ]; }

random_hex() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

hub_pub() { wg pubkey < "$HUB_KEY"; }

render_conf() {
  local tmp name ip pub _rest
  tmp="$(mktemp "$WG_DIR/.$IFACE.XXXXXX")"
  {
    printf '[Interface]\n'
    printf 'Address = %s/24\n' "$HUB_IP"
    printf 'ListenPort = %s\n' "$PORT"
    printf 'PrivateKey = %s\n' "$(cat "$HUB_KEY")"
    printf 'PostUp = %s firewall\n' "$(self_path)"
    printf 'PostDown = %s firewall-down\n' "$(self_path)"
    while IFS=$'\t' read -r name ip pub _rest; do
      [ -n "$name" ] || continue
      printf '\n[Peer]\nPublicKey = %s\nAllowedIPs = %s/32\n' "$pub" "$ip"
    done < "$REGISTRY"
  } > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$CONF"
}

self_path() {
  if [ -x /usr/local/sbin/slop-fleet-hub ]; then echo /usr/local/sbin/slop-fleet-hub
  else readlink -f "$0"
  fi
}

iface_up() { ip link show "$IFACE" >/dev/null 2>&1; }

sync_live() {
  iface_up || return 0
  local stripped
  stripped="$(mktemp)"
  wg-quick strip "$IFACE" > "$stripped"
  wg syncconf "$IFACE" "$stripped"
  rm -f "$stripped"
}

ipt() { iptables -w "$@"; }

ensure_chain() {
  local table="$1" chain="$2"
  ipt -t "$table" -N "$chain" 2>/dev/null || true
}

ensure_jump() {
  local chain="$1"; shift
  ipt -C "$chain" "$@" 2>/dev/null || ipt -I "$chain" 1 "$@"
}

firewall() {
  have iptables || die "iptables missing"
  local name port ip _pub trusted _rest
  ensure_chain filter "$CHAIN_IN"
  ensure_chain filter "$CHAIN_HOST"
  ensure_chain filter DOCKER-USER
  ipt -F "$CHAIN_IN"
  ipt -A "$CHAIN_IN" -o "$IFACE" -j DROP
  ipt -A "$CHAIN_IN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  ipt -A "$CHAIN_IN" -p tcp --dport "$FLEET_PORT" -j RETURN
  ipt -A "$CHAIN_IN" -p tcp --dport "$PUSH_PORT" -j RETURN
  while IFS=$'\t' read -r name port; do
    [ -n "$name" ] || continue
    ip="$(field "$name" 2)"
    [ -n "$ip" ] || continue
    ipt -A "$CHAIN_IN" -s "$ip/32" -p tcp --dport "$port" -j RETURN
  done < "$GRANTS"
  while IFS=$'\t' read -r name ip _pub trusted _rest; do
    [ "$trusted" = yes ] || continue
    for port in $TRUSTED_PORTS; do
      ipt -A "$CHAIN_IN" -s "$ip/32" -p tcp --dport "$port" -j RETURN
    done
  done < "$REGISTRY"
  ipt -A "$CHAIN_IN" -j DROP
  ipt -F "$CHAIN_HOST"
  ipt -A "$CHAIN_HOST" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ipt -A "$CHAIN_HOST" -p icmp --icmp-type echo-request -j ACCEPT
  ipt -A "$CHAIN_HOST" -j DROP
  ensure_jump FORWARD -i "$IFACE" -o "$IFACE" -j DROP
  ensure_jump DOCKER-USER -i "$IFACE" -j "$CHAIN_IN"
  ensure_jump INPUT -i "$IFACE" -j "$CHAIN_HOST"
  ipt -t nat -C POSTROUTING -o "$IFACE" -j MASQUERADE 2>/dev/null || ipt -t nat -A POSTROUTING -o "$IFACE" -j MASQUERADE
  relay_forward_apply
}

relay_holder() {
  local name=""
  if [ -f "$RELAY_FORWARD" ]; then read -r name _ < "$RELAY_FORWARD" || true; fi
  if [[ $name =~ $NAME_RE ]]; then printf '%s' "$name"; fi
}

relay_target() {
  local name
  name="$(relay_holder)"
  [ -n "$name" ] && [ "$(field "$name" 4)" = yes ] || return 1
  field "$name" 2
}

relay_jumps() {
  local op="$1"
  case "$op" in
    on)
      ipt -t nat -C PREROUTING -j "$CHAIN_RELAY" 2>/dev/null || ipt -t nat -I PREROUTING 1 -j "$CHAIN_RELAY"
      ipt -t nat -C POSTROUTING -j "$CHAIN_RELAY_POST" 2>/dev/null || ipt -t nat -I POSTROUTING 1 -j "$CHAIN_RELAY_POST"
      ensure_jump FORWARD -j "$CHAIN_RELAY"
      ;;
    off)
      while ipt -t nat -D PREROUTING -j "$CHAIN_RELAY" 2>/dev/null; do :; done
      while ipt -t nat -D POSTROUTING -j "$CHAIN_RELAY_POST" 2>/dev/null; do :; done
      while ipt -D FORWARD -j "$CHAIN_RELAY" 2>/dev/null; do :; done
      ;;
  esac
}

relay_chains_drop() {
  relay_jumps off
  ipt -t nat -F "$CHAIN_RELAY" 2>/dev/null && ipt -t nat -X "$CHAIN_RELAY" 2>/dev/null || true
  ipt -t nat -F "$CHAIN_RELAY_POST" 2>/dev/null && ipt -t nat -X "$CHAIN_RELAY_POST" 2>/dev/null || true
  ipt -F "$CHAIN_RELAY" 2>/dev/null && ipt -X "$CHAIN_RELAY" 2>/dev/null || true
}

relay_forward_apply() {
  local ip p="$RELAY_UDP_PORT"
  if ! ip="$(relay_target)" || [ -z "$ip" ]; then
    relay_chains_drop
    return 0
  fi
  ensure_chain nat "$CHAIN_RELAY"
  ensure_chain nat "$CHAIN_RELAY_POST"
  ensure_chain filter "$CHAIN_RELAY"
  ipt -t nat -F "$CHAIN_RELAY"
  ipt -t nat -F "$CHAIN_RELAY_POST"
  ipt -F "$CHAIN_RELAY"
  ipt -t nat -A "$CHAIN_RELAY" ! -i "$IFACE" -p udp --dport "$p" -m addrtype --dst-type LOCAL -j DNAT --to-destination "$ip:$p"
  ipt -t nat -A "$CHAIN_RELAY_POST" -o "$IFACE" -d "$ip/32" -p udp --dport "$p" -m conntrack --ctstate DNAT -j SNAT --to-source "$HUB_IP"
  ipt -A "$CHAIN_RELAY" -o "$IFACE" -d "$ip/32" -p udp --dport "$p" -m conntrack --ctstate DNAT -j ACCEPT
  ipt -A "$CHAIN_RELAY" -i "$IFACE" -s "$ip/32" -p udp --sport "$p" -m conntrack --ctstate ESTABLISHED -m conntrack --ctstate DNAT --ctdir REPLY -j ACCEPT
  relay_jumps on
}

relay_forward_live() {
  ipt -t nat -S "$CHAIN_RELAY" 2>/dev/null | grep -q -- "--to-destination $1:$RELAY_UDP_PORT"
}

cmd_relay_forward() {
  need_root
  require_hub
  local arg="${1:-}" name ip
  ensure_dirs
  case "$arg" in
    ""|show)
      name="$(relay_holder)"
      if [ -z "$name" ]; then
        printf 'relay_forward=off\nport=%s\n' "$RELAY_UDP_PORT"
        return 0
      fi
      ip="$(relay_target || true)"
      printf 'relay_forward=%s\nip=%s\nport=%s\nlive=%s\n' "$name" "${ip:-}" "$RELAY_UDP_PORT" "$( [ -n "$ip" ] && relay_forward_live "$ip" && echo yes || echo no)"
      [ -n "$ip" ] || printf 'slop-fleet-hub: %s is no longer a trusted node, so nothing is forwarded. relay-forward off clears it\n' "$name" >&2
      return 0
      ;;
    off)
      lock
      rm -f "$RELAY_FORWARD"
      relay_chains_drop
      printf 'relay_forward=off\n'
      return 0
      ;;
  esac
  name="$arg"
  valid_known "$name"
  lock
  exists "$name" || die "$name is not paired"
  [ "$(field "$name" 4)" = yes ] || die "relay holds RELAY_SECRET, so it only runs on trusted nodes, and only they get its port. re-pair $name with --trusted"
  have iptables || die "iptables missing"
  [ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null || echo 1)" = 1 ] || sysctl -q -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || die "net.ipv4.ip_forward is off and can't be turned on"
  umask 077
  printf '%s\n' "$name" > "$RELAY_FORWARD.tmp"
  mv "$RELAY_FORWARD.tmp" "$RELAY_FORWARD"
  chmod 600 "$RELAY_FORWARD"
  relay_forward_apply
  ip="$(field "$name" 2)"
  relay_forward_live "$ip" || die "the rules for $ip didn't apply"
  printf 'relay_forward=%s\nip=%s\nport=%s\nlive=yes\n' "$name" "$ip" "$RELAY_UDP_PORT"
}

firewall_down() {
  relay_chains_drop
  ipt -D FORWARD -i "$IFACE" -o "$IFACE" -j DROP 2>/dev/null || true
  ipt -D INPUT -i "$IFACE" -j "$CHAIN_HOST" 2>/dev/null || true
  ipt -t nat -D POSTROUTING -o "$IFACE" -j MASQUERADE 2>/dev/null || true
  ipt -D DOCKER-USER -i "$IFACE" -j "$CHAIN_IN" 2>/dev/null || true
}

bring_up() {
  if [ -d /run/systemd/system ] && have systemctl; then
    systemctl enable --now "wg-quick@$IFACE" >/dev/null 2>&1 || true
  fi
  iface_up || wg-quick up "$IFACE" >/dev/null
}

install_wg() {
  have wg && have wg-quick && have flock && have iptables && return 0
  if have apt-get; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q wireguard-tools iptables util-linux >/dev/null
  elif have apk; then
    apk add -q wireguard-tools iptables util-linux
  elif have dnf; then
    dnf install -y -q wireguard-tools iptables util-linux
  else
    die "install wireguard-tools, iptables and flock, then run init again"
  fi
}

docker_after_wg() {
  [ -d /run/systemd/system ] || return 0
  local d=/etc/systemd/system/docker.service.d
  [ -f "$d/slop-fleet.conf" ] && return 0
  mkdir -p "$d"
  printf '[Unit]\nWants=wg-quick@%s.service\nAfter=wg-quick@%s.service\n' "$IFACE" "$IFACE" > "$d/slop-fleet.conf"
  systemctl daemon-reload || true
}

setup_join() {
  if ! have sshd && [ ! -x /usr/sbin/sshd ]; then
    printf 'slop-fleet-hub: no sshd here, so machines cannot join with a token\n' >&2
    return 0
  fi
  have sudo || die "install sudo, then run init again: a joining machine runs 'sudo -n $HUB_BIN join' and nothing else"
  if ! id "$JOIN_USER" >/dev/null 2>&1; then
    if have useradd; then useradd --system --home-dir "$JOIN_HOME" --shell /bin/sh "$JOIN_USER"
    else adduser -S -D -H -h "$JOIN_HOME" -s /bin/sh "$JOIN_USER" >/dev/null
    fi
  fi
  if have usermod; then usermod -p '*' "$JOIN_USER"
  elif [ -w /etc/shadow ]; then sed -i "s/^$JOIN_USER:![^:]*:/$JOIN_USER:*:/" /etc/shadow
  fi
  install -d -o root -g root -m 0755 "$JOIN_HOME" "$JOIN_HOME/.ssh"
  [ -f "$AUTH_KEYS" ] || install -o root -g root -m 0644 /dev/null "$AUTH_KEYS"
  local tmp
  tmp="$(mktemp)"
  printf '%s ALL=(root) NOPASSWD: %s join *, %s as-node *\n' "$JOIN_USER" "$HUB_BIN" "$HUB_BIN" > "$tmp"
  if have visudo && ! visudo -cqf "$tmp"; then rm -f "$tmp"; die "the sudoers line for $JOIN_USER does not check out"; fi
  install -d -m 0750 /etc/sudoers.d
  install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/slop-fleet
  rm -f "$tmp"
}

auth_del() {
  [ -f "$AUTH_KEYS" ] || return 0
  awk -v t="$1" '$NF != t' "$AUTH_KEYS" > "$AUTH_KEYS.tmp"
  cat "$AUTH_KEYS.tmp" > "$AUTH_KEYS"
  rm -f "$AUTH_KEYS.tmp"
}

auth_add() {
  local tag="$1" cmd="$2" key="$3"
  auth_del "$tag"
  printf 'restrict,command="%s" %s %s\n' "$cmd" "$key" "$tag" >> "$AUTH_KEYS"
}

ban() {
  local k
  for k in "$@"; do
    [ -n "$k" ] && printf '%s\n' "$k" >> "$BANNED"
  done
  chmod 600 "$BANNED"
}

banned() { [ -n "$1" ] && grep -qxF -- "$1" "$BANNED"; }

cmd_init() {
  need_root
  local endpoint="" sshport=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --endpoint) endpoint="${2:?}"; shift ;;
      --ssh-port) sshport="${2:?}"; shift ;;
      *) die "unknown flag $1" ;;
    esac
    shift
  done
  if [ -n "$endpoint" ]; then [[ $endpoint =~ $HOST_RE ]] || die "bad --endpoint"; fi
  if [ -n "$sshport" ]; then [[ $sshport =~ ^[0-9]{1,5}$ ]] || die "bad --ssh-port"; fi
  install_wg
  ensure_dirs
  lock
  if [ -n "$endpoint" ]; then printf '%s\t%s\n' "$endpoint" "${sshport:-22}" > "$ENDPOINT_FILE"; fi
  setup_join
  docker_after_wg
  sysctl -q -w net.ipv4.ip_nonlocal_bind=1 >/dev/null 2>&1 || true
  if [ -d /etc/sysctl.d ]; then printf 'net.ipv4.ip_nonlocal_bind = 1\n' > /etc/sysctl.d/60-slop-fleet.conf; fi
  if [ -d /etc/cron.d ]; then printf '*/15 * * * * root %s replica gc >/dev/null 2>&1\n' "$(self_path)" > /etc/cron.d/slop-fleet; fi
  [ -s "$HUB_KEY" ] || (umask 077; wg genkey > "$HUB_KEY")
  chmod 600 "$HUB_KEY"
  render_conf
  if iface_up; then sync_live; firewall; else bring_up; fi
  sysctl -q -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  printf 'hub_ip=%s\nport=%s\nhub_pubkey=%s\n' "$HUB_IP" "$PORT" "$(hub_pub)"
}

next_ip() {
  local o
  for o in $(seq 2 254); do
    if ! awk -F'\t' -v ip="$NET.$o" '$2 == ip { found = 1 } END { exit !found }' "$REGISTRY" "$REVOKED"; then
      echo "$NET.$o"
      return 0
    fi
  done
  die "no free addresses left in $NET.0/24"
}

write_secrets() {
  local name="$1"
  umask 077
  mkdir -p "$NODES/$name"
  random_hex > "$NODES/$name/secret"
  random_hex > "$NODES/$name/ops_token"
  chmod 600 "$NODES/$name/secret" "$NODES/$name/ops_token"
}

print_node() {
  local name="$1"
  printf 'name=%s\nip=%s\nhub_ip=%s\nport=%s\nhub_pubkey=%s\ntrusted=%s\nreplica=%s\nnode_secret=%s\nops_token=%s\n' \
    "$name" "$(field "$name" 2)" "$HUB_IP" "$PORT" "$(hub_pub)" "$(field "$name" 4)" "$(replica_flag "$name")" \
    "$(cat "$NODES/$name/secret")" "$(cat "$NODES/$name/ops_token")"
}

replica_flag() { [ "$(field "$1" 6)" = yes ] && echo yes || echo no; }

require_hub() { if [ ! -s "$HUB_KEY" ] || [ ! -f "$CONF" ]; then die "not a hub yet: run init"; fi; }

cmd_add() {
  need_root
  local name="${1:-}" pub="${2:-}" trusted=no replica=no replace=no
  if [ -z "$name" ] || [ -z "$pub" ]; then die "usage: add <name> <pubkey> [--trusted] [--replica] [--replace]"; fi
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --trusted) trusted=yes ;;
      --replica) replica=yes ;;
      --replace) replace=yes ;;
      *) die "unknown flag $1" ;;
    esac
    shift
  done
  valid_name "$name"
  valid_key "$pub"
  ensure_dirs
  lock
  require_hub
  add_node "$name" "$pub" "$trusted" "$replica" "$replace"
  print_node "$name"
}

add_node() {
  local name="$1" pub="$2" trusted="$3" replica="$4" replace="$5"
  if [ "$replica" = yes ] && [ "$trusted" != yes ]; then die "--replica needs --trusted: a replica holds every password hash in the database"; fi
  banned "$pub" && die "that public key was revoked. make a new one"
  if exists "$name"; then
    if [ "$(field "$name" 3)" = "$pub" ] && [ "$(field "$name" 4)" = "$trusted" ] && [ "$(replica_flag "$name")" = "$replica" ]; then
      return 0
    fi
    [ "$replace" = yes ] || die "$name is already paired with another key: unpair it first, or pass --replace"
    local old
    old="$(field "$name" 3)"
    awk -F'\t' -v OFS='\t' -v n="$name" -v p="$pub" -v t="$trusted" -v r="$replica" '$1 == n { $3 = p; $4 = t; $6 = r } { print }' "$REGISTRY" > "$REGISTRY.tmp"
    mv "$REGISTRY.tmp" "$REGISTRY"
    if iface_up; then wg set "$IFACE" peer "$old" remove; fi
    write_secrets "$name"
  else
    if awk -F'\t' -v p="$pub" '$3 == p { found = 1 } END { exit !found }' "$REGISTRY"; then
      die "that public key is already paired under another name"
    fi
    local ip
    ip="$(next_ip)"
    { cat "$REGISTRY"; printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$ip" "$pub" "$trusted" "$(date +%s)" "$replica" "$NODE_PRIORITY"; } > "$REGISTRY.tmp"
    chmod 600 "$REGISTRY.tmp"
    mv "$REGISTRY.tmp" "$REGISTRY"
    write_secrets "$name"
  fi
  chmod 600 "$REGISTRY"
  render_conf
  sync_live
  if iface_up; then firewall; fi
}

prune_invites() {
  local now id _rest expires
  now="$(date +%s)"
  while IFS=$'\t' read -r id _ _ _ expires _rest; do
    [ -n "$id" ] || continue
    if [ "$expires" -lt "$now" ]; then auth_del "slop-invite-$id"; fi
  done < "$INVITES"
  awk -F'\t' -v now="$now" '$5 >= now' "$INVITES" > "$INVITES.tmp"
  mv "$INVITES.tmp" "$INVITES"
  chmod 600 "$INVITES"
}

drop_invites_for() {
  local name="$1" id n _rest
  while IFS=$'\t' read -r id n _rest; do
    [ "$n" = "$name" ] && auth_del "slop-invite-$id"
  done < "$INVITES"
  awk -F'\t' -v n="$name" '$2 != n' "$INVITES" > "$INVITES.tmp"
  mv "$INVITES.tmp" "$INVITES"
  chmod 600 "$INVITES"
}

cmd_invite() {
  need_root
  local name="${1:-}" trusted=no replica=no ttl=60 endpoint="" sshport=""
  [ -n "$name" ] || die "usage: invite <name> [--trusted] [--replica] [--ttl minutes] [--endpoint host] [--ssh-port n]"
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --trusted) trusted=yes ;;
      --replica) replica=yes ;;
      --ttl) ttl="${2:?}"; shift ;;
      --endpoint) endpoint="${2:?}"; shift ;;
      --ssh-port) sshport="${2:?}"; shift ;;
      *) die "unknown flag $1" ;;
    esac
    shift
  done
  valid_name "$name"
  if ! [[ $ttl =~ ^[0-9]{1,4}$ ]] || [ "$ttl" -lt 1 ]; then die "bad --ttl: minutes, 1 to 9999"; fi
  if [ "$replica" = yes ] && [ "$trusted" != yes ]; then die "--replica needs --trusted: a replica holds every password hash in the database"; fi
  ensure_dirs
  lock
  require_hub
  [ -f "$AUTH_KEYS" ] || die "joining is not set up here: run init again"
  [ -s "$HOST_KEY" ] || die "no ed25519 ssh host key at $HOST_KEY"
  if [ -s "$ENDPOINT_FILE" ]; then
    [ -n "$endpoint" ] || endpoint="$(cut -f1 "$ENDPOINT_FILE")"
    [ -n "$sshport" ] || sshport="$(cut -f2 "$ENDPOINT_FILE")"
  fi
  sshport="${sshport:-22}"
  [ -n "$endpoint" ] || die "the hub does not know its public address: pass --endpoint, or run init --endpoint once"
  [[ $endpoint =~ $HOST_RE ]] || die "bad --endpoint"
  [[ $sshport =~ ^[0-9]{1,5}$ ]] || die "bad --ssh-port"
  exists "$name" && die "$name is already paired. revoke it first"
  prune_invites
  drop_invites_for "$name"
  local id tmp token
  id="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  tmp="$(mktemp -d)"
  ssh-keygen -q -t ed25519 -N "" -C "slop-invite-$id" -f "$tmp/k"
  auth_add "slop-invite-$id" "sudo -n $HUB_BIN join $id" "$(awk '{ print $1 " " $2 }' "$tmp/k.pub")"
  printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$name" "$trusted" "$replica" "$(( $(date +%s) + ttl * 60 ))" >> "$INVITES"
  token="$(printf 'v=1\nname=%s\nendpoint=%s\nssh_port=%s\nssh_user=%s\nhost_key=%s\nkey=%s\n' \
    "$name" "$endpoint" "$sshport" "$JOIN_USER" "$(awk '{ print $1 " " $2 }' "$HOST_KEY")" "$(base64 < "$tmp/k" | tr -d '\n')" | base64 | tr -d '\n')"
  rm -rf "$tmp"
  printf 'invite=%s\ntrusted=%s\nreplica=%s\nexpires_in=%sm\ntoken=%s\n' "$name" "$trusted" "$replica" "$ttl" "$token"
}

cmd_uninvite() {
  need_root
  local name="${1:-}"
  valid_known "$name"
  ensure_dirs
  lock
  drop_invites_for "$name"
  printf 'uninvited=%s\n' "$name"
}

cmd_join() {
  need_root
  local id="${1:-}" line name trusted replica expires input wg ssh
  [[ $id =~ $INVITE_ID_RE ]] || die "bad invite"
  input="$(head -c 4096)"
  ensure_dirs
  lock
  require_hub
  line="$(awk -F'\t' -v i="$id" '$1 == i { print; exit }' "$INVITES")"
  auth_del "slop-invite-$id"
  awk -F'\t' -v i="$id" '$1 != i' "$INVITES" > "$INVITES.tmp"
  mv "$INVITES.tmp" "$INVITES"
  chmod 600 "$INVITES"
  [ -n "$line" ] || die "this join token was already used or thrown away. ask for a new one"
  IFS=$'\t' read -r _ name trusted replica expires <<<"$line"
  [ "$(date +%s)" -le "$expires" ] || die "this join token expired. ask for a new one"
  wg="$(printf '%s\n' "$input" | awk -F= '$1 == "wg" { sub(/^wg=/, ""); print; exit }')"
  ssh="$(printf '%s\n' "$input" | awk -F= '$1 == "ssh" { sub(/^ssh=/, ""); print; exit }')"
  valid_key "$wg"
  [[ $ssh =~ $SSH_KEY_RE ]] || die "bad ssh key: ed25519 only"
  if banned "$wg" || banned "$ssh"; then die "that key was revoked. make new keys"; fi
  exists "$name" && die "$name is already paired"
  add_node "$name" "$wg" "$trusted" "$replica" no
  (umask 077; printf '%s\n' "$ssh" > "$NODES/$name/ssh_key")
  auth_add "slop-node-$name" "sudo -n $HUB_BIN as-node $name" "$ssh"
  print_node "$name"
}

cmd_as_node() {
  need_root
  local name="${1:-}" req op a b
  valid_known "$name"
  ensure_dirs
  exists "$name" || die "$name is not paired"
  req="$(head -c 512 | head -n 1)"
  read -r op a b _ <<<"$req"
  case "$op" in
    secrets) cmd_secrets "$name" "${a:-}" ;;
    rotate) cmd_rotate "$name" ;;
    primary) primary_op "${a:-}" "${b:-}" "$(field "$name" 3)" ;;
    unpair) cmd_remove "$name" ;;
    whoami)
      printf 'name=%s\nip=%s\ntrusted=%s\nreplica=%s\npriority=%s\nhub_priority=%s\nrelay_forward=%s\n' "$name" "$(field "$name" 2)" "$(field "$name" 4)" "$(replica_flag "$name")" "$(node_priority "$name")" "$HUB_PRIORITY" "$( [ "$(relay_holder)" = "$name" ] && echo yes || echo no)"
      printf 'hub_tag=%s\nhub_build=%s\n' "$(hub_tag)" "$(hub_build)"
      ;;
    probe) probe_node "$name" ;;
    *) die "a node may only ask for: secrets <service>, rotate, primary claim|release|show <kind>, unpair, whoami, probe" ;;
  esac
}

cmd_remove() {
  need_root
  local name="${1:-}"
  [ -n "$name" ] || die "usage: remove <name>"
  valid_known "$name"
  ensure_dirs
  lock
  exists "$name" || die "$name is not paired"
  local ip pub
  ip="$(field "$name" 2)"
  pub="$(field "$name" 3)"
  auth_del "slop-node-$name"
  drop_invites_for "$name"
  ban "$pub" "$(cat "$NODES/$name/ssh_key" 2>/dev/null || true)"
  if iface_up; then wg set "$IFACE" peer "$pub" remove; fi
  awk -F'\t' -v n="$name" '$1 != n' "$REGISTRY" > "$REGISTRY.tmp"
  mv "$REGISTRY.tmp" "$REGISTRY"
  awk -F'\t' -v n="$name" '$1 != n' "$GRANTS" > "$GRANTS.tmp"
  mv "$GRANTS.tmp" "$GRANTS"
  chmod 600 "$REGISTRY" "$GRANTS"
  printf '%s\t%s\t%s\n' "$name" "$ip" "$(date +%s)" >> "$REVOKED"
  replica_remove "$name" || true
  rm -rf "${NODES:?}/$name"
  if [ "$(relay_holder)" = "$name" ]; then rm -f "$RELAY_FORWARD"; fi
  render_conf
  sync_live
  if iface_up; then firewall; fi
  local hook
  for hook in "$FLEET_DIR"/on-remove.d/*; do
    [ -x "$hook" ] || continue
    "$hook" "$name" "$ip" || printf 'slop-fleet-hub: %s failed for %s\n' "$hook" "$name" >&2
  done
  if iface_up && wg show "$IFACE" peers | grep -qxF "$pub"; then
    die "$pub is still on $IFACE"
  fi
  if grep -q " slop-node-$name\$" "$AUTH_KEYS" 2>/dev/null; then die "$name's ssh key is still allowed on the hub"; fi
  printf 'removed=%s\nip=%s\n' "$name" "$ip"
}

cmd_reclaim() {
  need_root
  local ip="${1:-}"
  valid_ip "$ip"
  ensure_dirs
  lock
  if iface_up && wg show "$IFACE" allowed-ips | grep -q "[[:space:]]$ip/32"; then
    die "$ip is still on $IFACE"
  fi
  awk -F'\t' -v ip="$ip" '$2 != ip' "$REVOKED" > "$REVOKED.tmp"
  mv "$REVOKED.tmp" "$REVOKED"
  chmod 600 "$REVOKED"
  printf 'reclaimed=%s\n' "$ip"
}

cmd_rotate() {
  need_root
  local name="${1:-}"
  valid_known "$name"
  ensure_dirs
  lock
  exists "$name" || die "$name is not paired"
  write_secrets "$name"
  print_node "$name"
}

cmd_ungrant() {
  need_root
  local name="${1:-}" port="${2:-}"
  valid_known "$name"
  [[ $port =~ ^[0-9]{1,5}$ ]] || die "usage: ungrant <name> <port>"
  ensure_dirs
  lock
  awk -F'\t' -v n="$name" -v p="$port" '!($1 == n && $2 == p)' "$GRANTS" > "$GRANTS.tmp"
  mv "$GRANTS.tmp" "$GRANTS"
  chmod 600 "$GRANTS"
  if iface_up; then firewall; fi
  printf 'grants=%s\n' "$(awk -F'\t' -v n="$name" '$1 == n { printf "%s ", $2 }' "$GRANTS")"
}

cmd_list() {
  need_root
  ensure_dirs
  local tsv="${1:-}" now name ip pub trusted created _rest hs ago days t r x
  now="$(date +%s)"
  declare -A shake=() rx=() tx=()
  if iface_up; then
    while read -r pub t; do shake[$pub]="$t"; done < <(wg show "$IFACE" latest-handshakes)
    while read -r pub r x; do rx[$pub]="$r"; tx[$pub]="$x"; done < <(wg show "$IFACE" transfer)
  fi
  [ "$tsv" = --tsv ] || printf '%-16s %-12s %-8s %-12s %-10s %-10s %s\n' name ip trusted handshake to-node from-node age-days
  while IFS=$'\t' read -r name ip pub trusted created _rest; do
    [ -n "$name" ] || continue
    hs="${shake[$pub]:-0}"
    if [ "$hs" -gt 0 ]; then ago="$((now - hs))s"; else ago=never; fi
    days=$(( (now - ${created:-$now}) / 86400 ))
    if [ "$tsv" = --tsv ]; then
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$ip" "$trusted" "$hs" "${tx[$pub]:-0}" "${rx[$pub]:-0}" "$days"
    else
      printf '%-16s %-12s %-8s %-12s %-10s %-10s %s%s\n' "$name" "$ip" "$trusted" "$ago" "${tx[$pub]:-0}" "${rx[$pub]:-0}" "$days" "$([ "$days" -ge 180 ] && echo ' re-pair due')"
    fi
  done < "$REGISTRY"
}

cmd_check_monitor() {
  need_root
  ensure_dirs
  if ! have docker || ! docker inspect monitor >/dev/null 2>&1; then
    echo "no monitor container on this hub"
    return 0
  fi
  local name ip _rest
  while IFS=$'\t' read -r name ip _rest; do
    [ -n "$name" ] || continue
    if timeout 4 docker exec monitor timeout 3 bash -c "exec 3<>/dev/tcp/$ip/4300" 2>/dev/null; then
      printf '  %-16s %s:4300 reachable\n' "$name" "$ip"
    else
      printf '  %-16s %s:4300 not reachable (is the agent running there, and is NAT on %s in place?)\n' "$name" "$ip" "$IFACE"
    fi
  done < "$REGISTRY"
}

norm_holder() {
  case "$1" in
    ""|none) ;;
    hub|"$HUB_HOLDER") printf '%s' "$HUB_HOLDER" ;;
    *) if [[ $1 =~ $KEY_RE ]]; then printf '%s' "$1"; else field "$1" 3; fi ;;
  esac
}

holder_name() {
  case "$1" in
    "") echo none ;;
    "$HUB_HOLDER") echo hub ;;
    *) awk -F'\t' -v k="$1" '$3 == k { print $1; found = 1; exit } END { if (!found) print "a removed node" }' "$REGISTRY" ;;
  esac
}

primary_op() {
  local action="$1" kind="$2" key="$3" holder
  case " $PRIMARY_KINDS " in *" $kind "*) ;; *) die "kind must be one of: $PRIMARY_KINDS" ;; esac
  [ -n "$key" ] || die "no such holder"
  ensure_dirs
  lock
  holder="$(norm_holder "$(awk -F'\t' -v k="$kind" '$1 == k { print $2; exit }' "$PRIMARIES")")"
  case "$action" in
    claim)
      if [ -n "$holder" ] && [ "$holder" != "$key" ]; then die "$(holder_name "$holder") already runs the $kind primary. only one is allowed: release it there first"; fi
      ;;
    release)
      [ -z "$holder" ] || [ "$holder" = "$key" ] || die "$(holder_name "$holder") holds the $kind primary, not $(holder_name "$key")"
      ;;
    show) printf '%s=%s\n' "$kind" "$(holder_name "$holder")"; return 0 ;;
    *) die "usage: primary claim|release|show <kind> <name>" ;;
  esac
  awk -F'\t' -v k="$kind" '$1 != k' "$PRIMARIES" > "$PRIMARIES.tmp"
  if [ "$action" = claim ]; then printf '%s\t%s\n' "$kind" "$key" >> "$PRIMARIES.tmp"; fi
  mv "$PRIMARIES.tmp" "$PRIMARIES"
  chmod 600 "$PRIMARIES"
  printf '%s=%s\n' "$kind" "$([ "$action" = claim ] && holder_name "$key" || echo none)"
}

cmd_primary() {
  need_root
  local action="${1:-}" kind="${2:-}" name="${3:-}" key
  ensure_dirs
  if [ "$name" = hub ]; then
    key="$HUB_HOLDER"
  else
    valid_known "$name"
    key="$(field "$name" 3)"
    [ -n "$key" ] || [ "$action" = show ] || die "$name is not paired"
    key="${key:-$HUB_HOLDER}"
  fi
  primary_op "$action" "$kind" "$key"
}

hub_env() {
  local f
  if [ -s "$FLEET_DIR/env-path" ]; then f="$(cat "$FLEET_DIR/env-path")"; [ -f "$f" ] && { echo "$f"; return; }; fi
  local found=()
  for f in /root/slop-stream-architecture/.env /home/*/slop-stream-architecture/.env; do
    [ -f "$f" ] && found+=("$f")
  done
  [ ${#found[@]} -eq 1 ] || die "can't tell which .env is the site's (${#found[@]} found). put its path in $FLEET_DIR/env-path"
  echo "${found[0]}"
}

service_keys() {
  case "$1" in
    api) echo "POSTGRES_PASSWORD RATE_LIMITS DUMMY_PASSWORD HIDE_TEST_STREAMERS ADMIN_NAMES PUBLIC_URL GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET DISCORD_CLIENT_ID DISCORD_CLIENT_SECRET TWITCH_CLIENT_ID TWITCH_CLIENT_SECRET KICK_CLIENT_ID KICK_CLIENT_SECRET STREAM_KEY_ENC YOUTUBE_ENABLED RELAY_URL RELAY_SECRET RESTREAM_DIRECT TURNSTILE_ENABLED TURNSTILE_SITE_KEY TURNSTILE_SECRET CF_PURGE_TOKEN CF_ZONE_ID GROUPS_PER_OWNER VOICE_SECRET S3_ENDPOINT S3_BUCKET S3_REGION S3_ACCESS_KEY S3_SECRET_KEY S3_PATH_STYLE MODERATION_ENABLED OPENAI_API_KEY SHIELD_KEYS SHIELD_DMS SHIELD_MEDIA SHIELD_GROUPS SHIELD_UNFURL SHIELD_ALLOW_NAMES SHIELD_GROUP_MAX_MEMBERS SHIELD_TOKEN_KEY SHIELD_PASSKEYS SHIELD_LINK SHIELD_RP_ID SHIELD_OPTIN" ;;
    chat) echo "POSTGRES_PASSWORD RATE_LIMITS CHAT_PERSIST ADMIN_NAMES HIDE_TEST_STREAMERS" ;;
    events) echo "POSTGRES_PASSWORD RATE_LIMITS ADMIN_NAMES" ;;
    home) echo "POSTGRES_PASSWORD RATE_LIMITS HIDE_TEST_STREAMERS" ;;
    agent) echo "RATE_LIMITS" ;;
    relay) echo "RELAY_SECRET PUBLIC_URL" ;;
    *) return 1 ;;
  esac
}

needs_trust() { case "$1" in api|chat|events|home|relay) return 0 ;; *) return 1 ;; esac; }

cmd_secrets() {
  need_root
  local name="${1:-}" svc="${2:-}" keys env k
  valid_known "$name"
  ensure_dirs
  exists "$name" || die "$name is not paired"
  if [ "$svc" = database-replica ]; then
    lock
    replica_add "$name"
    return 0
  fi
  if [ "$svc" = redis-replica ]; then
    [ "$(field "$name" 4)" = yes ] || die "redis has no per-user limits, so redis-replica only runs on trusted nodes"
    if have "${DOCKER%% *}" && $DOCKER inspect "$REDIS_CONTAINER" >/dev/null 2>&1; then
      $DOCKER exec "$REDIS_CONTAINER" redis-cli CONFIG SET repl-backlog-size 67108864 >/dev/null || true
    fi
    printf 'NODE_OPS_TOKEN=%s\n' "$(cat "$NODES/$name/ops_token")"
    return 0
  fi
  keys="$(service_keys "$svc")" || die "no secrets are handed out for '$svc'"
  if needs_trust "$svc" && [ "$(field "$name" 4)" != yes ]; then
    if [ "$svc" = relay ]; then die "relay holds RELAY_SECRET, which reads every streamer's stream keys, so it only runs on trusted nodes. re-pair $name with --trusted"; fi
    die "$svc holds the database write password, so it only runs on trusted nodes. re-pair $name with --trusted"
  fi
  env="$(hub_env)"
  for k in $keys; do
    awk -v k="$k" 'index($0, k "=") == 1 { print; exit }' "$env"
  done
  printf 'NODE_OPS_TOKEN=%s\n' "$(cat "$NODES/$name/ops_token")"
}

dbx() { $DOCKER exec -i "$DB_CONTAINER" "$@"; }
psql_hub() { dbx psql -v ON_ERROR_STOP=1 -U stream -d stream -qtA; }
has_db() { have "${DOCKER%% *}" && $DOCKER inspect "$DB_CONTAINER" >/dev/null 2>&1; }
pg_role() { printf 'replicator_%s' "${1//-/_}"; }
pg_slot() { printf 'fleet_%s' "${1//-/_}"; }

replica_setup() {
  if ! dbx test -s "$PGDATA_DIR/fleet-server.crt"; then
    have openssl || die "openssl missing"
    local tmp
    tmp="$(mktemp -d)"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj "/CN=slop-fleet-db" \
      -keyout "$tmp/key" -out "$tmp/crt" >/dev/null 2>&1
    dbx sh -c "cat > $PGDATA_DIR/fleet-server.crt" < "$tmp/crt"
    dbx sh -c "umask 077 && cat > $PGDATA_DIR/fleet-server.key" < "$tmp/key"
    rm -rf "$tmp"
  fi
  dbx sh -c "chown postgres:postgres $PGDATA_DIR/fleet-server.crt $PGDATA_DIR/fleet-server.key && chmod 600 $PGDATA_DIR/fleet-server.key \
    && mkdir -p $PGDATA_DIR/fleet_hba.d && chown postgres:postgres $PGDATA_DIR/fleet_hba.d \
    && (grep -qx 'include_dir fleet_hba.d' $PGDATA_DIR/pg_hba.conf || sed -i '1i include_dir fleet_hba.d' $PGDATA_DIR/pg_hba.conf)"
  printf '%s\n' \
    "ALTER SYSTEM SET ssl = on;" \
    "ALTER SYSTEM SET ssl_cert_file = 'fleet-server.crt';" \
    "ALTER SYSTEM SET ssl_key_file = 'fleet-server.key';" \
    "ALTER SYSTEM SET max_slot_wal_keep_size = '1GB';" \
    "SELECT pg_reload_conf();" | psql_hub >/dev/null
}

replica_allowed() { [ "$(field "$1" 4)" = yes ] && [ "$(replica_flag "$1")" = yes ]; }

replica_add() {
  local name="$1" ip role slot pw
  replica_allowed "$name" || die "$name may not hold a database replica. a physical replica copies the whole cluster, every password hash included, so only a trusted node allowed one gets it: slop-fleet-hub replica allow $name"
  ip="$(field "$name" 2)"
  role="$(pg_role "$name")"
  slot="$(pg_slot "$name")"
  has_db || die "no $DB_CONTAINER container on this hub"
  replica_setup
  if [ ! -s "$NODES/$name/replica_password" ]; then
    (umask 077; random_hex > "$NODES/$name/replica_password")
  fi
  pw="$(cat "$NODES/$name/replica_password")"
  printf '%s\n' \
    "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$role') THEN CREATE ROLE $role WITH REPLICATION LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$pw'; ELSE ALTER ROLE $role WITH REPLICATION LOGIN NOSUPERUSER PASSWORD '$pw'; END IF; END \$\$;" \
    "SELECT pg_create_physical_replication_slot('$slot') WHERE NOT EXISTS (SELECT FROM pg_replication_slots WHERE slot_name = '$slot');" | psql_hub >/dev/null
  {
    printf 'hostssl replication %s %s/32 scram-sha-256\n' "$role" "$ip"
    printf 'host replication all %s/32 reject\n' "$ip"
  } | dbx sh -c "cat > $PGDATA_DIR/fleet_hba.d/$name.conf && chown postgres:postgres $PGDATA_DIR/fleet_hba.d/$name.conf"
  printf 'SELECT pg_reload_conf();\n' | psql_hub >/dev/null
  awk -F'\t' -v n="$name" '!($1 == n && $2 == 5432)' "$GRANTS" > "$GRANTS.tmp"
  mv "$GRANTS.tmp" "$GRANTS"
  printf '%s\t5432\n' "$name" >> "$GRANTS"
  chmod 600 "$GRANTS"
  if iface_up; then firewall; fi
  printf 'REPLICA_USER=%s\nREPLICA_PASSWORD=%s\nREPLICA_SLOT=%s\n' "$role" "$pw" "$slot"
}

replica_remove() {
  local name="$1" role slot
  role="$(pg_role "$name")"
  slot="$(pg_slot "$name")"
  has_db || return 0
  dbx rm -f "$PGDATA_DIR/fleet_hba.d/$name.conf" || true
  printf '%s\n' \
    "SELECT pg_reload_conf();" \
    "SELECT pg_sleep(0.5);" \
    "SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '$slot' AND active;" \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '$role';" \
    "SELECT pg_sleep(1);" \
    "SELECT pg_drop_replication_slot('$slot') FROM pg_replication_slots WHERE slot_name = '$slot';" \
    "DROP ROLE IF EXISTS $role;" | psql_hub >/dev/null || printf 'slop-fleet-hub: could not drop %s or %s\n' "$slot" "$role" >&2
  rm -f "$NODES/$name/replica_password"
}

cmd_replica() {
  need_root
  local action="${1:-}" name="${2:-}"
  ensure_dirs
  case "$action" in
    add)
      valid_known "$name"
      lock
      exists "$name" || die "$name is not paired"
      replica_add "$name" >/dev/null
      printf 'replica=%s\nslot=%s\n' "$name" "$(pg_slot "$name")"
      ;;
    allow|deny)
      valid_known "$name"
      lock
      exists "$name" || die "$name is not paired"
      local flag=no
      if [ "$action" = allow ]; then
        [ "$(field "$name" 4)" = yes ] || die "$name is not trusted. a replica holds every password hash, so only trusted nodes may have one"
        flag=yes
      fi
      awk -F'\t' -v OFS='\t' -v n="$name" -v r="$flag" '$1 == n { $6 = r } { print }' "$REGISTRY" > "$REGISTRY.tmp"
      mv "$REGISTRY.tmp" "$REGISTRY"
      chmod 600 "$REGISTRY"
      if [ "$flag" = no ]; then
        replica_remove "$name"
        awk -F'\t' -v n="$name" '!($1 == n && $2 == 5432)' "$GRANTS" > "$GRANTS.tmp"
        mv "$GRANTS.tmp" "$GRANTS"
        chmod 600 "$GRANTS"
        if iface_up; then firewall; fi
      fi
      printf 'replica-allowed=%s\n' "$flag"
      ;;
    remove)
      valid_known "$name"
      lock
      replica_remove "$name"
      awk -F'\t' -v n="$name" '!($1 == n && $2 == 5432)' "$GRANTS" > "$GRANTS.tmp"
      mv "$GRANTS.tmp" "$GRANTS"
      chmod 600 "$GRANTS"
      if iface_up; then firewall; fi
      printf 'removed-replica=%s\n' "$name"
      ;;
    gc)
      has_db || return 0
      printf "SELECT slot_name FROM pg_replication_slots WHERE slot_name LIKE 'fleet\\_%%' AND NOT active AND inactive_since < now() - interval '%s hours';\n" "$SLOT_GC_HOURS" | psql_hub | while read -r slot; do
        [ -n "$slot" ] || continue
        printf "SELECT pg_drop_replication_slot('%s');\n" "$slot" | psql_hub >/dev/null
        printf 'dropped slot %s: its replica was gone for over %s hours\n' "$slot" "$SLOT_GC_HOURS"
      done
      ;;
    list)
      has_db || return 0
      printf "SELECT s.slot_name, s.active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), s.restart_lsn)), coalesce(r.state, '-'), coalesce(round(extract(epoch from r.replay_lag)::numeric, 1)::text, '-') FROM pg_replication_slots s LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid WHERE s.slot_name LIKE 'fleet\\_%%';\n" | psql_hub
      ;;
    *) die "usage: replica add|remove|allow|deny|gc|list [name]" ;;
  esac
}

hub_tag() {
  local env
  env="$( (hub_env) 2>/dev/null)" || return 0
  awk -F= '$1 == "TAG" { sub(/^TAG=/, ""); v = $0 } END { if (v ~ /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/) print v }' "$env"
}

hub_build() {
  have curl || return 0
  curl -s -m 2 "http://$HUB_IP:$FLEET_PORT/health" 2>/dev/null | sed -n 's/.*"build":"\([A-Za-z0-9._-]\{1,64\}\)".*/\1/p' | head -n 1
}

port_open() {
  local ip="$1" port="$2"
  if have curl; then
    local code
    code="$(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://$ip:$port/health" 2>/dev/null || true)"
    [ -n "$code" ] && [ "$code" != 000 ]
  else
    timeout 3 bash -c "exec 3<>/dev/tcp/$ip/$port" 2>/dev/null
  fi
}

probe_node() {
  local name="$1" ip port
  ip="$(field "$name" 2)"
  [ -n "$ip" ] || die "$name is not paired"
  for port in $PROBE_PORTS; do
    if port_open "$ip" "$port"; then printf 'probe_%s=ok\n' "$port"; else printf 'probe_%s=fail\n' "$port"; fi
  done
}

cmd_probe() {
  need_root
  local name="${1:-}"
  valid_known "$name"
  ensure_dirs
  exists "$name" || die "$name is not paired"
  probe_node "$name"
}

node_priority() {
  local p
  p="$(field "$1" 7)"
  case "$p" in ''|*[!0-9]*) echo "$NODE_PRIORITY" ;; *) echo "$((10#$p))" ;; esac
}

cmd_priority() {
  need_root
  local name="${1:-}" value="${2:-}"
  [ -n "$name" ] || die "usage: priority <name> [1-999|first|ahead|default|backup]"
  valid_known "$name"
  ensure_dirs
  exists "$name" || die "$name is not paired"
  if [ -z "$value" ]; then
    printf 'name=%s\npriority=%s\nhub=%s\n' "$name" "$(node_priority "$name")" "$HUB_PRIORITY"
    return 0
  fi
  case "$value" in
    first) value=1 ;;
    ahead) value="$AHEAD_PRIORITY" ;;
    default) value="$NODE_PRIORITY" ;;
    backup) value=200 ;;
  esac
  case "$value" in ''|*[!0-9]*|0*) die "priority is a number from 1 to 999, or first, ahead, default or backup" ;; esac
  if [ "${#value}" -gt 3 ] || [ "$value" -eq "$HUB_PRIORITY" ]; then
    die "priority is 1 to 999 and not $HUB_PRIORITY, which is the hub's: lower gets traffic first, a new node is $NODE_PRIORITY (behind the hub), ahead is $AHEAD_PRIORITY"
  fi
  lock
  awk -F'\t' -v OFS='\t' -v n="$name" -v v="$value" '$1 == n { if (NF < 6) $6 = "no"; $7 = v } { print }' "$REGISTRY" > "$REGISTRY.tmp"
  mv "$REGISTRY.tmp" "$REGISTRY"
  chmod 600 "$REGISTRY"
  printf 'name=%s\npriority=%s\nhub=%s\n' "$name" "$value" "$HUB_PRIORITY"
}

cmd_info() {
  require_hub
  printf 'hub_ip=%s\nport=%s\nhub_pubkey=%s\n' "$HUB_IP" "$PORT" "$(hub_pub)"
}

main() {
  local cmd="${1:-}"
  [ $# -gt 0 ] && shift
  case "$cmd" in
    init) cmd_init "$@" ;;
    invite) cmd_invite "$@" ;;
    uninvite) cmd_uninvite "$@" ;;
    join) cmd_join "$@" ;;
    as-node) cmd_as_node "$@" ;;
    add) cmd_add "$@" ;;
    remove|revoke) cmd_remove "$@" ;;
    reclaim) cmd_reclaim "$@" ;;
    rotate) cmd_rotate "$@" ;;
    grant) need_root; refuse_grant "${2:-}" ;;
    ungrant) cmd_ungrant "$@" ;;
    list) cmd_list "$@" ;;
    info) need_root; cmd_info ;;
    check-monitor) cmd_check_monitor ;;
    probe) cmd_probe "$@" ;;
    primary) cmd_primary "$@" ;;
    secrets) cmd_secrets "$@" ;;
    replica) cmd_replica "$@" ;;
    priority) cmd_priority "$@" ;;
    relay-forward) cmd_relay_forward "$@" ;;
    firewall) need_root; ensure_dirs; firewall ;;
    firewall-down) need_root; firewall_down ;;
    -h|--help|help|"") usage ;;
    *) usage; exit 2 ;;
  esac
}

main "$@"
