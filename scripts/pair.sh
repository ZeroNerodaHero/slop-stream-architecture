#!/usr/bin/env bash
set -euo pipefail

PATH="$PATH:/usr/sbin:/sbin"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB_SCRIPT="$ROOT/scripts/fleet/hub.sh"
NODE_DIR="${SLOP_NODE_DIR:-/etc/slop-node}"
WG_IFACE="${SLOP_NODE_IFACE:-wg-slop}"
WG_PORT=51820
FW_RULE="slop-fleet-wg"
FW_TAG="slop-fleet-wg"
NAME_RE='^[a-z0-9][a-z0-9-]{0,30}$'

MODE=""
SSH_TARGET=""
REMOTE_CMD=""
PROJECT=""
VM=""
ZONE=""
ENDPOINT=""
NAME=""
TRUSTED=no
ACTION=pair
YES=no
DRY=no
MENU=yes
TUNNEL_ONLY=no
SECRETS_FOR=""
PRIMARY_ACTION=""
PRIMARY_KIND=""

say()  { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '\nWARN: %s\n' "$*" >&2; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "$(uname -s)" in
  Linux)  OS=linux ;;
  Darwin) OS=mac ;;
  *)      die "unsupported OS: $(uname -s)" ;;
esac

is_root() { [ "$(id -u)" -eq 0 ]; }
as_root() {
  if is_root; then "$@"
  elif have sudo; then sudo "$@"
  else die "need root or sudo for: $*"
  fi
}

usage() {
  cat <<USAGE
pair this machine with the hub (the GCP VM) over WireGuard. docs/fleet.md

  ./scripts/pair.sh                      pick a gcloud project and VM from a menu
  ./scripts/pair.sh --ssh user@host      any linux box you can ssh to (linode, a spare pc)
  ./scripts/pair.sh --list               paired machines, addresses, last handshake
  ./scripts/pair.sh --unpair             unpair this machine right now
  ./scripts/pair.sh --rotate             new node secret and ops token from the hub
  ./scripts/pair.sh --fetch-secrets SVC  fetch only what SVC needs from the hub (scripts/node.sh does this)
  ./scripts/pair.sh --primary claim|release database|redis|s3

options:
  --project P --vm NAME --zone Z         skip the gcloud menus
  --endpoint HOST                        the hub's public address (gcloud finds it)
  --name NAME                            this machine's name (default: its hostname)
  --trusted                              this machine may run api (it gets write access to the database)
  --yes                                  don't ask before creating the firewall rule
  --dry-run                              print the hub and gcloud commands instead of running them
  --no-menu                              don't open the node manager afterwards
  --tunnel-only                          only the tunnel: don't install docker or open the node manager
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --ssh) MODE=ssh; SSH_TARGET="${2:?--ssh needs user@host}"; shift ;;
    --remote) MODE=remote; REMOTE_CMD="${2:?--remote needs a command}"; shift ;;
    --project) PROJECT="${2:?}"; shift ;;
    --vm) VM="${2:?}"; shift ;;
    --zone) ZONE="${2:?}"; shift ;;
    --endpoint) ENDPOINT="${2:?}"; shift ;;
    --name) NAME="${2:?}"; shift ;;
    --trusted) TRUSTED=yes ;;
    --list) ACTION=list ;;
    --unpair) ACTION=unpair ;;
    --rotate) ACTION=rotate ;;
    --fetch-secrets) ACTION=secrets; SECRETS_FOR="${2:?--fetch-secrets needs a service}"; shift ;;
    --primary) ACTION=primary; PRIMARY_ACTION="${2:?}"; PRIMARY_KIND="${3:?}"; shift 2 ;;
    --yes|-y) YES=yes ;;
    --dry-run) DRY=yes ;;
    --no-menu) MENU=no ;;
    --tunnel-only) TUNNEL_ONLY=yes; MENU=no ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown option $1" ;;
  esac
  shift
done
MODE="${MODE:-gcp}"

confirm() {
  [ "$YES" = yes ] && return 0
  local reply
  read -r -p "$1 [y/N] " reply </dev/tty || return 1
  case "$reply" in y|Y|yes) return 0 ;; *) return 1 ;; esac
}

pick() {
  local prompt="$1"; shift
  local items=("$@") i choice
  [ ${#items[@]} -gt 0 ] || die "nothing to pick for: $prompt"
  if [ ${#items[@]} -eq 1 ]; then printf '%s\n' "${items[0]}"; return; fi
  for i in "${!items[@]}"; do printf '  %2d) %s\n' "$((i + 1))" "${items[$i]}" >/dev/tty; done
  while true; do
    read -r -p "$prompt: " choice </dev/tty
    if [[ $choice =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le ${#items[@]} ]; then
      printf '%s\n' "${items[$((choice - 1))]}"
      return
    fi
  done
}

WRAP="S=; [ \"\$(id -u)\" -eq 0 ] || S='sudo -n'; exec \$S bash -s"

remote() {
  if [ "$DRY" = yes ]; then
    printf '    [dry-run] on the hub:\n' >&2
    sed 's/^/      /' >&2
    return 0
  fi
  case "$MODE" in
    gcp) gcloud compute ssh "$VM" --project "$PROJECT" --zone "$ZONE" --quiet --command "$WRAP" ;;
    ssh) ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" "$WRAP" ;;
    remote) bash -c "$REMOTE_CMD" ;;
  esac
}

gc() {
  if [ "$DRY" = yes ]; then printf '    [dry-run] gcloud %s\n' "$*" >&2; return 0; fi
  gcloud "$@"
}

install_hub_script() {
  {
    printf "install -d -m 0755 /usr/local/sbin\n"
    printf "cat > /usr/local/sbin/slop-fleet-hub.new <<'SLOP_FLEET_HUB_EOF'\n"
    cat "$HUB_SCRIPT"
    printf "SLOP_FLEET_HUB_EOF\n"
    printf "chmod 0755 /usr/local/sbin/slop-fleet-hub.new\n"
    printf "mv /usr/local/sbin/slop-fleet-hub.new /usr/local/sbin/slop-fleet-hub\n"
  } | remote >/dev/null
}

hub() {
  local q="" a
  for a in "$@"; do q+=" $(printf '%q' "$a")"; done
  printf 'slop-fleet-hub%s\n' "$q" | remote
}

kv() { printf '%s\n' "$2" | awk -F= -v k="$1" '$1 == k { sub(/^[^=]*=/, ""); print; exit }'; }

install_deps() {
  local missing=()
  have wg || missing+=(wireguard-tools)
  if [ "$OS" = linux ]; then
    have wg-quick || missing+=(wireguard-tools)
    have iptables || missing+=(iptables)
    if [ "$TUNNEL_ONLY" = no ]; then
      have docker || missing+=(docker.io)
      have docker && ! docker compose version >/dev/null 2>&1 && missing+=(docker-compose-v2)
    fi
  fi
  [ ${#missing[@]} -eq 0 ] && return 0
  if [ "$DRY" = yes ]; then note "[dry-run] would install ${missing[*]}"; return 0; fi
  say "installing ${missing[*]}"
  if [ "$OS" = mac ]; then
    have brew || die "install homebrew, then run this again"
    brew install wireguard-tools
    have docker || warn "install Docker Desktop yourself (https://docs.docker.com/desktop/), then run the node manager"
  elif have apt-get; then
    as_root apt-get update -q
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "${missing[@]}"
  else
    die "install ${missing[*]} with your package manager, then run this again"
  fi
}

pick_gcp() {
  have gcloud || die "gcloud is not installed here. install the Google Cloud CLI, or use --ssh user@host"
  if [ -z "$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null)" ]; then
    say "gcloud is not logged in on this machine"
    gcloud auth login
  fi
  if [ -z "$PROJECT" ]; then
    say "pick a project"
    local projects=()
    mapfile -t projects < <(gcloud projects list --format='value(projectId)' --sort-by=projectId)
    PROJECT="$(pick project "${projects[@]}")"
  fi
  if [ -z "$VM" ] || [ -z "$ZONE" ]; then
    say "pick the hub VM in $PROJECT"
    local vms=() line
    mapfile -t vms < <(gcloud compute instances list --project "$PROJECT" --format='value(name,zone.basename(),status)')
    line="$(pick vm "${vms[@]}")"
    VM="$(awk '{print $1}' <<<"$line")"
    ZONE="$(awk '{print $2}' <<<"$line")"
  fi
  if [ -z "$ENDPOINT" ]; then
    ENDPOINT="$(gcloud compute instances describe "$VM" --project "$PROJECT" --zone "$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')"
  fi
  [ -n "$ENDPOINT" ] || die "$VM has no public address; pass --endpoint"
}

gcp_firewall() {
  [ "$MODE" = gcp ] || return 0
  if gcloud compute firewall-rules describe "$FW_RULE" --project "$PROJECT" >/dev/null 2>&1; then
    note "firewall rule $FW_RULE is already there"
  else
    local network
    network="$(gcloud compute instances describe "$VM" --project "$PROJECT" --zone "$ZONE" --format='value(networkInterfaces[0].network.basename())')"
    say "the hub needs one GCP firewall rule: $FW_RULE, udp $WG_PORT in, only to VMs tagged $FW_TAG, on network $network"
    note "it is free. it is the only thing this script creates in GCP."
    confirm "create it?" || die "stopped before creating the firewall rule"
    gc compute firewall-rules create "$FW_RULE" --project "$PROJECT" --network "$network" \
      --direction INGRESS --allow "udp:$WG_PORT" --target-tags "$FW_TAG" --source-ranges 0.0.0.0/0 \
      --description "WireGuard for scripts/pair.sh (docs/fleet.md)"
  fi
  if ! gcloud compute instances describe "$VM" --project "$PROJECT" --zone "$ZONE" --format='value(tags.items)' | tr ';,' '\n' | grep -qx "$FW_TAG"; then
    gc compute instances add-tags "$VM" --project "$PROJECT" --zone "$ZONE" --tags "$FW_TAG"
  fi
}

pick_target() {
  case "$MODE" in
    gcp) pick_gcp ;;
    ssh) [ -n "$ENDPOINT" ] || ENDPOINT="${SSH_TARGET#*@}" ;;
    remote) [ -n "$ENDPOINT" ] || die "--remote needs --endpoint" ;;
  esac
}

default_name() {
  local n
  n="$(hostname -s 2>/dev/null || hostname)"
  n="$(printf '%s' "$n" | tr '[:upper:]_. ' '[:lower:]---' | tr -cd 'a-z0-9-' | sed 's/^-*//' | cut -c1-31)"
  printf '%s\n' "${n:-node}"
}

node_key() {
  as_root install -d -m 0700 "$NODE_DIR"
  if ! as_root test -s "$NODE_DIR/wg.key"; then
    as_root sh -c "umask 077 && wg genkey > '$NODE_DIR/wg.key'"
  fi
  as_root chmod 600 "$NODE_DIR/wg.key"
  as_root sh -c "wg pubkey < '$NODE_DIR/wg.key'"
}

wg_conf_path() {
  if [ "$OS" = mac ]; then
    local d
    for d in /opt/homebrew/etc/wireguard /usr/local/etc/wireguard; do
      [ -d "$(dirname "$d")" ] && { printf '%s/%s.conf\n' "$d" "$WG_IFACE"; return; }
    done
    printf '/etc/wireguard/%s.conf\n' "$WG_IFACE"
  else
    printf '/etc/wireguard/%s.conf\n' "$WG_IFACE"
  fi
}

write_node_conf() {
  local ip="$1" hub_ip="$2" hub_pub="$3" port="$4" conf
  conf="$(wg_conf_path)"
  as_root install -d -m 0700 "$(dirname "$conf")"
  local tmp
  tmp="$(mktemp)"
  {
    printf '[Interface]\n'
    printf 'Address = %s/32\n' "$ip"
    printf 'PrivateKey = %s\n' "$(as_root cat "$NODE_DIR/wg.key")"
    if [ "$OS" = linux ]; then
      printf 'PostUp = iptables -w -I INPUT -i %%i ! -s %s -j DROP\n' "$hub_ip"
      printf 'PostUp = iptables -w -N DOCKER-USER 2>/dev/null || true\n'
      printf 'PostUp = iptables -w -I DOCKER-USER -m conntrack --ctorigdst %s ! -s %s -j DROP\n' "$ip" "$hub_ip"
      printf 'PostDown = iptables -w -D INPUT -i %%i ! -s %s -j DROP || true\n' "$hub_ip"
      printf 'PostDown = iptables -w -D DOCKER-USER -m conntrack --ctorigdst %s ! -s %s -j DROP || true\n' "$ip" "$hub_ip"
    fi
    printf '\n[Peer]\n'
    printf 'PublicKey = %s\n' "$hub_pub"
    printf 'Endpoint = %s:%s\n' "$ENDPOINT" "$port"
    printf 'AllowedIPs = %s/32\n' "$hub_ip"
    printf 'PersistentKeepalive = 25\n'
  } > "$tmp"
  as_root install -m 0600 "$tmp" "$conf"
  rm -f "$tmp"
}

save_node() {
  local out="$1" tmp
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  kv node_secret "$out" > "$tmp"
  as_root install -m 0600 "$tmp" "$NODE_DIR/node_secret"
  kv ops_token "$out" > "$tmp"
  as_root install -m 0600 "$tmp" "$NODE_DIR/ops_token"
  {
    printf 'NODE_NAME=%s\n' "$(kv name "$out")"
    printf 'NODE_IP=%s\n' "$(kv ip "$out")"
    printf 'HUB_IP=%s\n' "$(kv hub_ip "$out")"
    printf 'NODE_TRUSTED=%s\n' "$(kv trusted "$out")"
    printf 'HUB_ENDPOINT=%s\n' "$ENDPOINT"
    printf 'HUB_MODE=%s\n' "$MODE"
    [ "$MODE" = gcp ] && printf 'HUB_PROJECT=%s\nHUB_VM=%s\nHUB_ZONE=%s\n' "$PROJECT" "$VM" "$ZONE"
    [ "$MODE" = ssh ] && printf 'HUB_SSH=%s\n' "$SSH_TARGET"
  } > "$tmp"
  as_root install -m 0600 "$tmp" "$NODE_DIR/pair.env"
  rm -f "$tmp"
}

tunnel_up() {
  if [ "$OS" = linux ] && [ -d /run/systemd/system ] && have systemctl; then
    as_root systemctl enable "wg-quick@$WG_IFACE" >/dev/null 2>&1 || true
    as_root systemctl restart "wg-quick@$WG_IFACE"
  else
    as_root wg-quick down "$(wg_conf_path)" >/dev/null 2>&1 || true
    as_root wg-quick up "$(wg_conf_path)"
  fi
}

tunnel_down() {
  if [ "$OS" = linux ] && [ -d /run/systemd/system ] && have systemctl; then
    as_root systemctl disable --now "wg-quick@$WG_IFACE" >/dev/null 2>&1 || true
  fi
  as_root wg-quick down "$(wg_conf_path)" >/dev/null 2>&1 || true
}

wait_handshake() {
  local hub_ip="$1" i
  for i in $(seq 1 20); do
    if ping -c1 -W1 "$hub_ip" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

load_pair_env() {
  as_root test -f "$NODE_DIR/pair.env" || die "this machine is not paired ($NODE_DIR/pair.env is missing)"
  local line k v
  while IFS= read -r line; do
    k="${line%%=*}"; v="${line#*=}"
    case "$k" in
      NODE_NAME) NAME="${NAME:-$v}" ;;
      HUB_ENDPOINT) ENDPOINT="${ENDPOINT:-$v}" ;;
      HUB_MODE) [ -n "$REMOTE_CMD" ] || [ -n "$SSH_TARGET" ] || MODE="$v" ;;
      HUB_PROJECT) PROJECT="${PROJECT:-$v}" ;;
      HUB_VM) VM="${VM:-$v}" ;;
      HUB_ZONE) ZONE="${ZONE:-$v}" ;;
      HUB_SSH) SSH_TARGET="${SSH_TARGET:-$v}" ;;
    esac
  done < <(as_root cat "$NODE_DIR/pair.env")
}

do_pair() {
  [ -f "$HUB_SCRIPT" ] || die "missing $HUB_SCRIPT: run this from a clone of the repo"
  install_deps
  pick_target
  NAME="${NAME:-$(default_name)}"
  [[ $NAME =~ $NAME_RE ]] || die "bad name '$NAME': a-z 0-9 and -, up to 31"
  say "pairing $NAME with $ENDPOINT ($MODE)"
  [ "$TRUSTED" = yes ] && warn "$NAME is trusted: it may run api, which holds the database write password"
  local pub
  if [ "$DRY" = yes ]; then pub="DRYRUNDRYRUNDRYRUNDRYRUNDRYRUNDRYRUNDRYRUN0="; else pub="$(node_key)"; fi
  gcp_firewall
  say "setting up the hub"
  install_hub_script
  hub init >/dev/null
  local args=(add "$NAME" "$pub") out
  [ "$TRUSTED" = yes ] && args+=(--trusted)
  out="$(hub "${args[@]}")"
  if [ "$DRY" = yes ]; then say "dry run: nothing changed"; return 0; fi
  local ip hub_ip hub_pub port
  ip="$(kv ip "$out")"; hub_ip="$(kv hub_ip "$out")"; hub_pub="$(kv hub_pubkey "$out")"; port="$(kv port "$out")"
  if [ -z "$ip" ] || [ -z "$hub_pub" ]; then die "the hub did not hand out an address"; fi
  say "this machine is $ip on the tunnel"
  write_node_conf "$ip" "$hub_ip" "$hub_pub" "$port"
  save_node "$out"
  tunnel_up
  if wait_handshake "$hub_ip"; then
    note "tunnel is up: $hub_ip answers"
  else
    warn "no answer from $hub_ip yet. check that udp $port reaches $ENDPOINT, then: sudo wg show $WG_IFACE"
  fi
  if [ "$MENU" = yes ] && [ -x "$ROOT/scripts/node.sh" ]; then
    exec "$ROOT/scripts/node.sh"
  fi
}

do_list() {
  if [ -z "$SSH_TARGET" ] && [ -z "$REMOTE_CMD" ] && as_root test -f "$NODE_DIR/pair.env" 2>/dev/null; then load_pair_env; fi
  [ "$MODE" = gcp ] && { [ -n "$VM" ] || pick_gcp; }
  hub list
  printf '\nfrom the hub monitor:\n'
  hub check-monitor
}

do_unpair() {
  load_pair_env
  [ "$MODE" = gcp ] && [ -z "$VM" ] && die "$NODE_DIR/pair.env has no VM"
  say "unpairing $NAME"
  if [ -x "$ROOT/scripts/node.sh" ] && [ "$DRY" = no ]; then "$ROOT/scripts/node.sh" --stop-all || true; fi
  hub remove "$NAME" || warn "the hub did not confirm. run this on the hub: sudo slop-fleet-hub revoke $NAME"
  [ "$DRY" = yes ] && return 0
  tunnel_down
  as_root rm -f "$(wg_conf_path)" "$NODE_DIR/node_secret" "$NODE_DIR/ops_token" "$NODE_DIR/pair.env" "$NODE_DIR/wg.key"
  as_root rm -rf "$NODE_DIR/secrets"
  say "unpaired. the hub forgot this machine and its keys"
}

do_secrets() {
  load_pair_env
  [[ $SECRETS_FOR =~ ^[a-z0-9-]+$ ]] || die "bad service name"
  local out tmp
  out="$(hub secrets "$NAME" "$SECRETS_FOR")" || die "the hub refused secrets for $SECRETS_FOR"
  [ "$DRY" = yes ] && return 0
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  printf '%s\n' "$out" > "$tmp"
  as_root install -d -m 0700 "$NODE_DIR/secrets"
  as_root install -m 0600 "$tmp" "$NODE_DIR/secrets/$SECRETS_FOR.env"
  rm -f "$tmp"
  note "saved $NODE_DIR/secrets/$SECRETS_FOR.env"
}

do_rotate() {
  load_pair_env
  local out
  out="$(hub rotate "$NAME")" || die "the hub refused to rotate $NAME"
  [ "$DRY" = yes ] && return 0
  save_node "$out"
  note "new node secret and ops token saved. run ./scripts/node.sh --refresh-secrets to restart services with them"
}

do_primary() {
  load_pair_env
  hub primary "$PRIMARY_ACTION" "$PRIMARY_KIND" "$NAME"
}

case "$ACTION" in
  secrets) do_secrets ;;
  rotate) do_rotate ;;
  primary) do_primary ;;
  pair) do_pair ;;
  list) do_list ;;
  unpair) do_unpair ;;
esac
