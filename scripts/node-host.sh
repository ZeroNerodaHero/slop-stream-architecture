#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${1:-/home/docker}"

die() { echo "ERROR: $*" >&2; exit 1; }
say() { printf '\n==> %s\n' "$*"; }

[ "$(uname -s)" = Linux ] || die "this is for a linux data node"
[ "$(id -u)" = 0 ] || exec sudo "$0" "$@"
case "$ROOT_DIR" in /*) ;; *) die "give an absolute path, like /home/docker" ;; esac

say "lid and sleep"
install -d -m 0755 /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\nIdleAction=ignore\n' > /etc/systemd/logind.conf.d/slop-node.conf
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null
systemctl kill -s HUP systemd-logind 2>/dev/null || echo "logind picks up the lid setting on next boot"

say "docker data root"
current="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
if [ "$current" = "$ROOT_DIR" ]; then
  echo "already $ROOT_DIR"
else
  install -d -m 0710 "$ROOT_DIR"
  python3 - "$ROOT_DIR" <<'PY'
import json, os, sys
path = "/etc/docker/daemon.json"
conf = {}
if os.path.exists(path) and os.path.getsize(path):
    with open(path) as f:
        conf = json.load(f)
conf["data-root"] = sys.argv[1]
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path + ".tmp", "w") as f:
    json.dump(conf, f, indent=2)
    f.write("\n")
os.replace(path + ".tmp", path)
PY
  systemctl stop docker.socket docker
  systemctl start docker
  now="$(docker info -f '{{.DockerRootDir}}')"
  [ "$now" = "$ROOT_DIR" ] || die "docker still uses $now"
  echo "docker now uses $ROOT_DIR. the old data stays in $current until you remove it"
fi
