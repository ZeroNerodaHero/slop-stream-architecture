#!/bin/sh
set -u
check='
tolower($0) ~ /permissions-policy/ && !(index($0, "camera=(self)") && index($0, "publickey-credentials-get=(self)") && index($0, "publickey-credentials-create=(self)")) {
  print FILENAME ":" FNR ": " $0
  bad = 1
}
END { exit bad }
'

if [ "${1-}" = "-" ]; then
  awk "$check"
  exit $?
fi

cd "$(dirname "$0")/../.." || exit 2
files=$(ls frontend/Caddyfile frontend/Caddyfile.edge admin/web/Caddyfile monitor/Caddyfile 2>/dev/null)
if ! awk "$check" $files; then
  echo "a Permissions-Policy must keep camera=(self), publickey-credentials-get=(self) and publickey-credentials-create=(self) (docs/shield.md)" >&2
  exit 1
fi
