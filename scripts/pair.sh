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
HOST_RE='^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$'
HOST_ALIAS=slop-fleet-hub

MODE=""
SSH_TARGET=""
REMOTE_CMD=""
PROJECT=""
VM=""
ZONE=""
ENDPOINT=""
NAME=""
TRUSTED=no
REPLICA=no
TTL=""
TOKEN=""
ACTION=""
YES=no
DRY=no
MENU=yes
TUNNEL_ONLY=no
SECRETS_FOR=""
PRIMARY_ACTION=""
PRIMARY_KIND=""
HUB_SSH_PORT=22
HUB_SSH_USER=""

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
pair machines with the hub (the GCP VM) over WireGuard. docs/fleet.md

on your own computer, the one that can already log in to the hub:
  ./scripts/pair.sh --invite NAME        set up the hub if needed and print a one-time join token for NAME
  ./scripts/pair.sh --list               paired machines, addresses, last handshake
  ./scripts/pair.sh --revoke NAME        cut NAME off right now (a dead or stolen machine)

on the new machine, with the token:
  ./scripts/pair.sh --join TOKEN         join the fleet. this machine never gets a login on the hub
  ./scripts/pair.sh --unpair             unpair this machine right now
  ./scripts/pair.sh --rotate             new node secret and ops token from the hub
  ./scripts/pair.sh --fetch-secrets SVC  fetch only what SVC needs from the hub (scripts/node.sh does this)
  ./scripts/pair.sh --primary claim|release|show database|redis|s3
  ./scripts/pair.sh --whoami             what the hub knows about this machine: address, trusted, priority
  ./scripts/pair.sh --firewall           rewrite and re-apply this machine's tunnel firewall (after a git pull)

options for --invite, --list and --revoke (how your computer reaches the hub as an admin):
  (none)                                 pick a gcloud project and VM from a menu
  --ssh user@host                        any linux box you can ssh to (linode, a spare pc)
  --project P --vm NAME --zone Z         skip the gcloud menus
  --endpoint HOST                        the hub's public address (gcloud finds it)
  --trusted                              NAME may run api (it gets write access to the database)
  --replica                              NAME may hold a database replica (needs --trusted: a replica has every password hash)
  --ttl MINUTES                          how long the token works (default 60)
  --yes                                  don't ask before creating the firewall rule
  --dry-run                              print the hub and gcloud commands instead of running them

options for --join:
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
    --invite) ACTION=invite; NAME="${2:?--invite needs a name}"; shift ;;
    --revoke) ACTION=revoke; NAME="${2:?--revoke needs a name}"; shift ;;
    --join) ACTION="join"; TOKEN="${2:?--join needs the token from --invite}"; shift ;;
    --trusted) TRUSTED=yes ;;
    --replica) REPLICA=yes ;;
    --ttl) TTL="${2:?}"; shift ;;
    --list) ACTION=list ;;
    --unpair) ACTION=unpair ;;
    --rotate) ACTION=rotate ;;
    --fetch-secrets) ACTION=secrets; SECRETS_FOR="${2:?--fetch-secrets needs a service}"; shift ;;
    --whoami) ACTION=whoami ;;
    --firewall) ACTION=firewall ;;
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
[ -n "$ACTION" ] || { usage; exit 2; }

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
    fi
  fi
  [ ${#missing[@]} -eq 0 ] && { install_compose; return 0; }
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
  install_compose
}

install_compose() {
  [ "$OS" = linux ] && [ "$TUNNEL_ONLY" = no ] && have docker || return 0
  if [ "$DRY" = no ] && [ -d /run/systemd/system ] && have systemctl; then
    as_root systemctl enable --now docker >/dev/null 2>&1 || warn "could not start docker: sudo systemctl status docker"
  fi
  docker compose version >/dev/null 2>&1 && return 0
  have apt-get || { warn "docker compose is missing. install the compose plugin, then: ./scripts/slop-node"; return 0; }
  if [ "$DRY" = yes ]; then note "[dry-run] would install the docker compose plugin"; return 0; fi
  local p
  for p in docker-compose-v2 docker-compose-plugin docker-compose; do
    apt-cache show "$p" >/dev/null 2>&1 || continue
    say "installing $p"
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$p" || continue
    docker compose version >/dev/null 2>&1 && return 0
  done
  warn "docker compose is still missing. install the compose plugin, then: ./scripts/slop-node"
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
    ssh) [ -n "$ENDPOINT" ] || ENDPOINT="$(printf '%s' "${SSH_TARGET#*@}" | sed 's/:.*//')" ;;
    remote) [ -n "$ENDPOINT" ] || die "--remote needs --endpoint" ;;
  esac
}

node_key() {
  as_root install -d -m 0700 "$NODE_DIR"
  if ! as_root test -s "$NODE_DIR/wg.key"; then
    as_root sh -c "umask 077 && wg genkey > '$NODE_DIR/wg.key'"
  fi
  as_root chmod 600 "$NODE_DIR/wg.key"
  as_root sh -c "wg pubkey < '$NODE_DIR/wg.key'"
}

node_ssh_key() {
  if ! as_root test -s "$NODE_DIR/hub_ssh"; then
    as_root ssh-keygen -q -t ed25519 -N "" -C "slop-node" -f "$NODE_DIR/hub_ssh"
  fi
  as_root chmod 600 "$NODE_DIR/hub_ssh"
  as_root cut -d " " -f 1,2 "$NODE_DIR/hub_ssh.pub"
}

hub_ssh() {
  local key="$1"
  as_root ssh -T -F /dev/null -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 \
    -o UserKnownHostsFile="$NODE_DIR/known_hosts" -o StrictHostKeyChecking=yes -o HostKeyAlias="$HOST_ALIAS" \
    -p "$HUB_SSH_PORT" "$HUB_SSH_USER@$ENDPOINT"
}

ask_hub() {
  load_pair_env
  if [ "$DRY" = yes ]; then printf '    [dry-run] ask the hub: %s\n' "$*" >&2; return 0; fi
  printf '%s\n' "$*" | hub_ssh "$NODE_DIR/hub_ssh"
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

in_fleet_net() {
  local a b c d rest
  case "$1" in *[!0-9.]*|'') return 1 ;; esac
  IFS=. read -r a b c d rest <<<"$1"
  [ -z "$rest" ] && [ -n "$d" ] || return 1
  [ "$a" = 10 ] && [ "$b" = 66 ] || return 1
  case "$c" in ''|0?*) [ "$c" = 0 ] || return 1 ;; esac
  case "$d" in ''|0?*) return 1 ;; esac
  [ "$c" -le 255 ] && [ "$d" -ge 1 ] && [ "$d" -le 254 ]
}

node_relay_mode() {
  local env
  env="$(as_root cat "$NODE_DIR/node.env" 2>/dev/null || true)"
  kv RELAY_MODE "$env"
}

node_fw_hooks() {
  local ip="$1" hub_ip="$2" relay_mode="${3:-}" input drop legacy leak
  input="INPUT -i %i ! -s $hub_ip -j DROP"
  leak="DOCKER-USER -p udp -m udp --sport 8189 ! -o %i -j DROP"
  drop="DOCKER-USER -m conntrack --ctorigdst $ip --ctdir ORIGINAL ! -s $hub_ip -j DROP"
  legacy="DOCKER-USER -m conntrack --ctorigdst $ip ! -s $hub_ip -j DROP"
  printf 'PostUp = iptables -w -C %s 2>/dev/null || iptables -w -I %s\n' "$input" "$input"
  printf 'PostUp = iptables -w -N DOCKER-USER 2>/dev/null || true\n'
  printf 'PostUp = while iptables -w -D %s 2>/dev/null; do :; done\n' "$legacy"
  printf 'PostUp = iptables -w -C %s 2>/dev/null || iptables -w -I %s\n' "$drop" "$drop"
  printf 'PostUp = while iptables -w -D %s 2>/dev/null; do :; done\n' "$leak"
  if [ "$relay_mode" = hub ]; then printf 'PostUp = iptables -w -I %s\n' "$leak"; fi
  printf 'PostDown = while iptables -w -D %s 2>/dev/null; do :; done\n' "$input"
  printf 'PostDown = while iptables -w -D %s 2>/dev/null; do :; done\n' "$drop"
  printf 'PostDown = while iptables -w -D %s 2>/dev/null; do :; done\n' "$legacy"
  printf 'PostDown = while iptables -w -D %s 2>/dev/null; do :; done\n' "$leak"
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
    [ "$OS" = linux ] && node_fw_hooks "$ip" "$hub_ip"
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
    printf 'NODE_REPLICA=%s\n' "$(kv replica "$out")"
    printf 'HUB_ENDPOINT=%s\n' "$ENDPOINT"
    printf 'HUB_SSH_PORT=%s\n' "$HUB_SSH_PORT"
    printf 'HUB_SSH_USER=%s\n' "$HUB_SSH_USER"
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
      NODE_NAME) NAME="$v" ;;
      HUB_ENDPOINT) ENDPOINT="$v" ;;
      HUB_SSH_PORT) HUB_SSH_PORT="$v" ;;
      HUB_SSH_USER) HUB_SSH_USER="$v" ;;
    esac
  done < <(as_root cat "$NODE_DIR/pair.env")
  if [ -z "$HUB_SSH_USER" ] || ! as_root test -s "$NODE_DIR/hub_ssh"; then
    die "this machine was paired before join tokens. on the hub: sudo slop-fleet-hub revoke $NAME, then pair it again with --invite and --join"
  fi
}

admin_hub() {
  [ -f "$HUB_SCRIPT" ] || die "missing $HUB_SCRIPT: run this from a clone of the repo"
  pick_target
  [[ $ENDPOINT =~ $HOST_RE ]] || die "bad hub address '$ENDPOINT'"
  gcp_firewall
  say "setting up the hub"
  install_hub_script
  hub init --endpoint "$ENDPOINT" >/dev/null
}

do_invite() {
  [[ $NAME =~ $NAME_RE ]] || die "bad name '$NAME': a-z 0-9 and -, up to 31"
  [ "$REPLICA" = no ] || [ "$TRUSTED" = yes ] || die "--replica needs --trusted: a replica holds every password hash in the database"
  admin_hub
  [ "$TRUSTED" = yes ] && warn "$NAME will be trusted: it may run api, which holds the database write password"
  [ "$REPLICA" = yes ] && warn "$NAME may hold a database replica: a full copy of the database, every password hash included"
  local args=(invite "$NAME") out token
  [ "$TRUSTED" = yes ] && args+=(--trusted)
  [ "$REPLICA" = yes ] && args+=(--replica)
  [ -n "$TTL" ] && args+=(--ttl "$TTL")
  out="$(hub "${args[@]}")"
  if [ "$DRY" = yes ]; then say "dry run: nothing changed"; return 0; fi
  token="$(kv token "$out")"
  [ -n "$token" ] || die "the hub did not hand out a token"
  say "invite for $NAME: works once, for $(kv expires_in "$out")"
  note "on the new machine, from a clone of the repo:"
  printf '\n    ./scripts/pair.sh --join %s\n\n' "$token"
  note "it holds a one-time key, so send it the way you would send a password"
}

do_join() {
  local raw
  raw="$(printf '%s' "$TOKEN" | base64 --decode 2>/dev/null)" || die "that is not a join token"
  [ "$(kv v "$raw")" = 1 ] || die "that is not a join token"
  local host_key key
  NAME="$(kv name "$raw")"
  ENDPOINT="$(kv endpoint "$raw")"
  HUB_SSH_PORT="$(kv ssh_port "$raw")"
  HUB_SSH_USER="$(kv ssh_user "$raw")"
  host_key="$(kv host_key "$raw")"
  key="$(kv key "$raw")"
  [[ $NAME =~ $NAME_RE ]] || die "the token has a bad name"
  [[ $ENDPOINT =~ $HOST_RE ]] || die "the token has a bad hub address"
  [[ $HUB_SSH_PORT =~ ^[0-9]{1,5}$ ]] || die "the token has a bad ssh port"
  [[ $HUB_SSH_USER =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "the token has a bad user"
  [[ $host_key =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+$ ]] || die "the token has a bad host key"
  [ -n "$key" ] || die "the token has no key"
  if as_root test -f "$NODE_DIR/pair.env"; then die "this machine is already paired. run --unpair first"; fi
  install_deps
  say "joining the fleet as $NAME through $ENDPOINT"
  if [ "$DRY" = yes ]; then say "dry run: nothing changed"; return 0; fi
  local pub sshpub out tmp
  pub="$(node_key)"
  sshpub="$(node_ssh_key)"
  tmp="$(mktemp)"
  printf '%s %s\n' "$HOST_ALIAS" "$host_key" > "$tmp"
  as_root install -m 0600 "$tmp" "$NODE_DIR/known_hosts"
  printf '%s' "$key" | base64 --decode > "$tmp"
  as_root install -m 0600 "$tmp" "$NODE_DIR/invite.key"
  rm -f "$tmp"
  out="$(printf 'wg=%s\nssh=%s\n' "$pub" "$sshpub" | hub_ssh "$NODE_DIR/invite.key")" || { as_root rm -f "$NODE_DIR/invite.key"; die "the hub refused the token"; }
  as_root rm -f "$NODE_DIR/invite.key"
  local ip hub_ip hub_pub port
  ip="$(kv ip "$out")"; hub_ip="$(kv hub_ip "$out")"; hub_pub="$(kv hub_pubkey "$out")"; port="$(kv port "$out")"
  if [ -z "$ip" ] || [ -z "$hub_pub" ]; then die "the hub did not hand out an address"; fi
  in_fleet_net "$ip" || die "the hub handed out $ip, which is not a single address in 10.66.0.0/16. not bringing the tunnel up"
  in_fleet_net "$hub_ip" || die "the hub says it is at $hub_ip, which is not in 10.66.0.0/16. not bringing the tunnel up"
  [ "$ip" != "$hub_ip" ] || die "the hub handed out its own address. not bringing the tunnel up"
  case "$port" in ''|*[!0-9]*) die "the hub's wireguard port '$port' is not a number" ;; esac
  say "this machine is $ip on the tunnel"
  write_node_conf "$ip" "$hub_ip" "$hub_pub" "$port"
  save_node "$out"
  tunnel_up
  if wait_handshake "$hub_ip"; then
    note "tunnel is up: $hub_ip answers"
  else
    warn "no answer from $hub_ip yet. check that udp $port reaches $ENDPOINT, then: sudo wg show $WG_IFACE"
  fi
  [ "$TUNNEL_ONLY" = no ] && [ -x "$ROOT/scripts/node.sh" ] || return 0
  say "starting agent and node-ctl, so the hub sees this machine"
  if "$ROOT/scripts/node.sh" --start; then
    note "running. pick more with ./scripts/slop-node"
  else
    warn "the node's services did not start. ./scripts/slop-node shows why"
  fi
  if [ "$MENU" = yes ] && [ -t 0 ] && [ -t 1 ]; then
    exec "$ROOT/scripts/slop-node"
  fi
  note "see and manage this machine: sudo ./scripts/slop-node"
}

do_list() {
  pick_target
  hub list
  printf '\nfrom the hub monitor:\n'
  hub check-monitor
}

do_revoke() {
  [[ $NAME =~ $NAME_RE ]] || die "bad name '$NAME'"
  pick_target
  hub revoke "$NAME"
}

do_unpair() {
  load_pair_env
  say "unpairing $NAME"
  if [ -x "$ROOT/scripts/node.sh" ] && [ "$DRY" = no ]; then "$ROOT/scripts/node.sh" --stop-all || true; fi
  ask_hub unpair || warn "the hub did not confirm. on your own computer: ./scripts/pair.sh --revoke $NAME"
  [ "$DRY" = yes ] && return 0
  tunnel_down
  as_root rm -f "$(wg_conf_path)" "$NODE_DIR/node_secret" "$NODE_DIR/ops_token" "$NODE_DIR/pair.env" "$NODE_DIR/wg.key" \
    "$NODE_DIR/hub_ssh" "$NODE_DIR/hub_ssh.pub" "$NODE_DIR/known_hosts"
  as_root rm -rf "$NODE_DIR/secrets"
  say "unpaired. the hub forgot this machine and its keys"
}

do_secrets() {
  [[ $SECRETS_FOR =~ ^[a-z0-9-]+$ ]] || die "bad service name"
  local out tmp
  out="$(ask_hub secrets "$SECRETS_FOR")" || die "the hub refused secrets for $SECRETS_FOR"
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
  local out
  out="$(ask_hub rotate)" || die "the hub refused to rotate"
  [ "$DRY" = yes ] && return 0
  save_node "$out"
  note "new node secret and ops token saved. run ./scripts/node.sh --refresh-secrets to restart services with them"
}

do_firewall() {
  [ "$OS" = linux ] || die "only linux nodes have the tunnel firewall"
  as_root test -f "$NODE_DIR/pair.env" || die "this machine is not paired ($NODE_DIR/pair.env is missing)"
  local env ip hub_ip conf tmp hooks hook
  env="$(as_root cat "$NODE_DIR/pair.env")"
  ip="$(kv NODE_IP "$env")"
  hub_ip="$(kv HUB_IP "$env")"
  in_fleet_net "$ip" && in_fleet_net "$hub_ip" || die "bad NODE_IP or HUB_IP in $NODE_DIR/pair.env"
  conf="$(wg_conf_path)"
  as_root test -f "$conf" || die "$conf is missing"
  hooks="$(node_fw_hooks "$ip" "$hub_ip" "$(node_relay_mode)")"
  tmp="$(mktemp)"
  chmod 600 "$tmp"
  as_root cat "$conf" | HOOKS="$hooks" awk '
    /^[[:space:]]*(PostUp|PostDown)[[:space:]]*=/ { next }
    { print }
    /^[[:space:]]*PrivateKey[[:space:]]*=/ && !done { print ENVIRON["HOOKS"]; done = 1 }
  ' > "$tmp"
  grep -q '^PostUp = ' "$tmp" || { rm -f "$tmp"; die "no PrivateKey line in $conf"; }
  if [ "$DRY" = yes ]; then printf '%s\n' "$hooks"; rm -f "$tmp"; return 0; fi
  as_root install -m 0600 "$tmp" "$conf"
  rm -f "$tmp"
  note "rewrote the firewall hooks in $conf"
  while IFS= read -r hook; do
    hook="${hook#PostUp = }"
    as_root bash -c "${hook//%i/$WG_IFACE}"
  done < <(printf '%s\n' "$hooks" | grep '^PostUp = ')
  note "node firewall applied: only $hub_ip may open connections to $ip, replies go out"
  if [ "$(node_relay_mode)" = hub ]; then note "relay via the hub: udp from port 8189 leaves only through $WG_IFACE, so streamers never see this network's address"; fi
}

do_whoami() {
  ask_hub whoami
}

do_primary() {
  [[ $PRIMARY_ACTION =~ ^(claim|release|show)$ ]] || die "--primary claim|release|show <kind>"
  [[ $PRIMARY_KIND =~ ^(database|redis|s3)$ ]] || die "--primary claim|release|show database|redis|s3"
  ask_hub primary "$PRIMARY_ACTION" "$PRIMARY_KIND"
}

case "$ACTION" in
  invite) do_invite ;;
  join) do_join ;;
  list) do_list ;;
  revoke) do_revoke ;;
  secrets) do_secrets ;;
  rotate) do_rotate ;;
  primary) do_primary ;;
  whoami) do_whoami ;;
  firewall) do_firewall ;;
  unpair) do_unpair ;;
esac
