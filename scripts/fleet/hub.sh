#!/usr/bin/env bash
set -euo pipefail

FLEET_DIR="${SLOP_FLEET_DIR:-/etc/slop-fleet}"
WG_DIR="${SLOP_WG_DIR:-/etc/wireguard}"
IFACE="${SLOP_WG_IFACE:-wg0}"
PORT="${SLOP_WG_PORT:-51820}"
NET="${SLOP_WG_NET:-10.66.0}"
HUB_IP="$NET.1"
FLEET_PORT="${SLOP_FLEET_PORT:-4400}"
CHAIN_IN="SLOP-FLEET-IN"
CHAIN_HOST="SLOP-FLEET-HOST"
REGISTRY="$FLEET_DIR/registry.tsv"
REVOKED="$FLEET_DIR/revoked.tsv"
GRANTS="$FLEET_DIR/grants.tsv"
LOCK="$FLEET_DIR/registry.lock"
NODES="$FLEET_DIR/nodes"
HUB_KEY="$FLEET_DIR/hub.key"
CONF="$WG_DIR/$IFACE.conf"
NAME_RE='^[a-z0-9][a-z0-9-]{0,30}$'
KEY_RE='^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$'
IP_RE="^${NET//./\\.}\\.([0-9]{1,3})$"
GRANT_PORTS="5432 6379"

die() { printf 'slop-fleet-hub: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<USAGE
slop-fleet-hub: the WireGuard hub side of scripts/pair.sh (docs/fleet.md)

  init                         make this machine the hub (idempotent)
  add <name> <pubkey> [--trusted] [--replace]
                               add a node, print its address and secrets
  remove <name>                unpair a node right now
  revoke <name>                same as remove, for a dead or stolen node
  reclaim <ip>                 let a revoked address be handed out again
  rotate <name>                new node secret and ops token
  grant <name> <port>          let a node reach 5432 or 6379 on the hub
  ungrant <name> <port>
  list [--tsv]                 nodes, addresses, last handshake, transfer
  check-monitor                can the monitor container reach each node's agent
  info                         hub public key, port, address
  firewall                     re-apply the hub firewall (wg-quick runs this)
USAGE
}

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root"; }

valid_name() { [[ $1 =~ $NAME_RE ]] || die "bad name '$1': a-z 0-9 and -, up to 31, starting with a letter or digit"; }
valid_key() { [[ $1 =~ $KEY_RE ]] || die "bad public key"; }
valid_ip() {
  [[ $1 =~ $IP_RE ]] || die "bad address '$1'"
  local o="${BASH_REMATCH[1]}"
  if [ "$o" -lt 2 ] || [ "$o" -gt 254 ]; then die "bad address '$1'"; fi
}
valid_port() {
  case " $GRANT_PORTS " in *" $1 "*) ;; *) die "port must be one of: $GRANT_PORTS" ;; esac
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
  touch "$REGISTRY" "$REVOKED" "$GRANTS"
  chmod 600 "$REGISTRY" "$REVOKED" "$GRANTS"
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
  local name port ip
  ensure_chain filter "$CHAIN_IN"
  ensure_chain filter "$CHAIN_HOST"
  ensure_chain filter DOCKER-USER
  ipt -F "$CHAIN_IN"
  ipt -A "$CHAIN_IN" -o "$IFACE" -j DROP
  ipt -A "$CHAIN_IN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  ipt -A "$CHAIN_IN" -p tcp --dport "$FLEET_PORT" -j RETURN
  while IFS=$'\t' read -r name port; do
    [ -n "$name" ] || continue
    ip="$(field "$name" 2)"
    [ -n "$ip" ] || continue
    ipt -A "$CHAIN_IN" -s "$ip/32" -p tcp --dport "$port" -j RETURN
  done < "$GRANTS"
  ipt -A "$CHAIN_IN" -j DROP
  ipt -F "$CHAIN_HOST"
  ipt -A "$CHAIN_HOST" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ipt -A "$CHAIN_HOST" -p icmp --icmp-type echo-request -j ACCEPT
  ipt -A "$CHAIN_HOST" -j DROP
  ensure_jump FORWARD -i "$IFACE" -o "$IFACE" -j DROP
  ensure_jump DOCKER-USER -i "$IFACE" -j "$CHAIN_IN"
  ensure_jump INPUT -i "$IFACE" -j "$CHAIN_HOST"
  ipt -t nat -C POSTROUTING -o "$IFACE" -j MASQUERADE 2>/dev/null || ipt -t nat -A POSTROUTING -o "$IFACE" -j MASQUERADE
}

firewall_down() {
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

cmd_init() {
  need_root
  install_wg
  ensure_dirs
  lock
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
  printf 'name=%s\nip=%s\nhub_ip=%s\nport=%s\nhub_pubkey=%s\ntrusted=%s\nnode_secret=%s\nops_token=%s\n' \
    "$name" "$(field "$name" 2)" "$HUB_IP" "$PORT" "$(hub_pub)" "$(field "$name" 4)" \
    "$(cat "$NODES/$name/secret")" "$(cat "$NODES/$name/ops_token")"
}

require_hub() { if [ ! -s "$HUB_KEY" ] || [ ! -f "$CONF" ]; then die "not a hub yet: run init"; fi; }

cmd_add() {
  need_root
  local name="${1:-}" pub="${2:-}" trusted=no replace=no
  if [ -z "$name" ] || [ -z "$pub" ]; then die "usage: add <name> <pubkey> [--trusted] [--replace]"; fi
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --trusted) trusted=yes ;;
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
  if exists "$name"; then
    if [ "$(field "$name" 3)" = "$pub" ] && [ "$(field "$name" 4)" = "$trusted" ]; then
      print_node "$name"
      return 0
    fi
    [ "$replace" = yes ] || die "$name is already paired with another key: unpair it first, or pass --replace"
    local ip old
    ip="$(field "$name" 2)"
    old="$(field "$name" 3)"
    awk -F'\t' -v OFS='\t' -v n="$name" -v p="$pub" -v t="$trusted" '$1 == n { $3 = p; $4 = t } { print }' "$REGISTRY" > "$REGISTRY.tmp"
    mv "$REGISTRY.tmp" "$REGISTRY"
    if iface_up; then wg set "$IFACE" peer "$old" remove; fi
    write_secrets "$name"
  else
    if awk -F'\t' -v p="$pub" '$3 == p { found = 1 } END { exit !found }' "$REGISTRY"; then
      die "that public key is already paired under another name"
    fi
    local ip
    ip="$(next_ip)"
    printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$ip" "$pub" "$trusted" "$(date +%s)" >> "$REGISTRY"
    write_secrets "$name"
  fi
  chmod 600 "$REGISTRY"
  render_conf
  sync_live
  if iface_up; then firewall; fi
  print_node "$name"
}

cmd_remove() {
  need_root
  local name="${1:-}"
  [ -n "$name" ] || die "usage: remove <name>"
  valid_name "$name"
  ensure_dirs
  lock
  exists "$name" || die "$name is not paired"
  local ip pub
  ip="$(field "$name" 2)"
  pub="$(field "$name" 3)"
  if iface_up; then wg set "$IFACE" peer "$pub" remove; fi
  awk -F'\t' -v n="$name" '$1 != n' "$REGISTRY" > "$REGISTRY.tmp"
  mv "$REGISTRY.tmp" "$REGISTRY"
  awk -F'\t' -v n="$name" '$1 != n' "$GRANTS" > "$GRANTS.tmp"
  mv "$GRANTS.tmp" "$GRANTS"
  chmod 600 "$REGISTRY" "$GRANTS"
  printf '%s\t%s\t%s\n' "$name" "$ip" "$(date +%s)" >> "$REVOKED"
  rm -rf "${NODES:?}/$name"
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
  valid_name "$name"
  ensure_dirs
  lock
  exists "$name" || die "$name is not paired"
  write_secrets "$name"
  print_node "$name"
}

cmd_grant() {
  need_root
  local name="${1:-}" port="${2:-}" add="${3:-yes}"
  valid_name "$name"
  valid_port "$port"
  ensure_dirs
  lock
  exists "$name" || die "$name is not paired"
  if [ "$port" = 6379 ] && [ "$add" = yes ] && [ "$(field "$name" 4)" != yes ]; then
    die "redis has no per-user limits, so only trusted nodes may reach it"
  fi
  awk -F'\t' -v n="$name" -v p="$port" '!($1 == n && $2 == p)' "$GRANTS" > "$GRANTS.tmp"
  mv "$GRANTS.tmp" "$GRANTS"
  if [ "$add" = yes ]; then printf '%s\t%s\n' "$name" "$port" >> "$GRANTS"; fi
  chmod 600 "$GRANTS"
  if iface_up; then firewall; fi
  printf 'grants=%s\n' "$(awk -F'\t' -v n="$name" '$1 == n { printf "%s ", $2 }' "$GRANTS")"
}

cmd_list() {
  need_root
  ensure_dirs
  local tsv="${1:-}" now name ip pub trusted created hs ago days t r x
  now="$(date +%s)"
  declare -A shake=() rx=() tx=()
  if iface_up; then
    while read -r pub t; do shake[$pub]="$t"; done < <(wg show "$IFACE" latest-handshakes)
    while read -r pub r x; do rx[$pub]="$r"; tx[$pub]="$x"; done < <(wg show "$IFACE" transfer)
  fi
  [ "$tsv" = --tsv ] || printf '%-16s %-12s %-8s %-12s %-10s %-10s %s\n' name ip trusted handshake to-node from-node age-days
  while IFS=$'\t' read -r name ip pub trusted created; do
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
    if docker exec monitor bash -c "exec 3<>/dev/tcp/$ip/4300" 2>/dev/null; then
      printf '  %-16s %s:4300 reachable\n' "$name" "$ip"
    else
      printf '  %-16s %s:4300 not reachable (is the agent running there, and is NAT on %s in place?)\n' "$name" "$ip" "$IFACE"
    fi
  done < "$REGISTRY"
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
    add) cmd_add "$@" ;;
    remove|revoke) cmd_remove "$@" ;;
    reclaim) cmd_reclaim "$@" ;;
    rotate) cmd_rotate "$@" ;;
    grant) cmd_grant "${1:-}" "${2:-}" yes ;;
    ungrant) cmd_grant "${1:-}" "${2:-}" no ;;
    list) cmd_list "$@" ;;
    info) need_root; cmd_info ;;
    check-monitor) cmd_check_monitor ;;
    firewall) need_root; ensure_dirs; firewall ;;
    firewall-down) need_root; firewall_down ;;
    -h|--help|help|"") usage ;;
    *) usage; exit 2 ;;
  esac
}

main "$@"
