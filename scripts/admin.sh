#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ENV_FILE="${ENV_FILE:-.env}"
PROJECT=admin
DB_CONTAINER="${ADMIN_DB_CONTAINER:-database}"
PORT="${ADMIN_PORT:-4600}"

say()  { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -f "$ENV_FILE" ] || die "no $ENV_FILE in $ROOT"
[ -f admin/docker-compose.yml ] || die "no admin/docker-compose.yml in $ROOT"

DOCKER=(docker)
docker info >/dev/null 2>&1 || DOCKER=(sudo -n docker)

env_value() { { grep -E "^$1=" "$ENV_FILE" || true; } | tail -n1 | cut -d= -f2-; }
compose() { "${DOCKER[@]}" compose -p "$PROJECT" --env-file "$ENV_FILE" -f admin/docker-compose.yml "$@"; }

bind_ip() {
  local ip
  ip="${ADMIN_BIND:-$(env_value ADMIN_BIND)}"
  if [ -z "$ip" ]; then
    ip="$(ip -4 -o addr show wg-slop 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)"
  fi
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "no tunnel address: set ADMIN_BIND in $ENV_FILE, or bring wg-slop up"
  [ "$ip" != 0.0.0.0 ] || die "ADMIN_BIND=0.0.0.0 would put admin on every address. use the tunnel address"
  printf '%s' "$ip"
}

ensure_db_password() {
  if [ -z "$(env_value ADMIN_DB_PASSWORD)" ]; then
    local old
    old="$(umask)"
    umask 077
    printf '\nADMIN_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE"
    umask "$old"
    say "made ADMIN_DB_PASSWORD in $ENV_FILE (not shown)"
  fi
}

ensure_login() {
  local key
  for key in ADMIN_LOGIN_USER ADMIN_LOGIN_PASSWORD; do
    if ! grep -qE "^$key=" "$ENV_FILE"; then
      printf '%s=test\n' "$key" >> "$ENV_FILE"
      say "set $key in $ENV_FILE to the under-construction default (docs/admin.md)"
    fi
  done
}

ensure_role() {
  local pw
  pw="$(env_value ADMIN_DB_PASSWORD)"
  [[ "$pw" =~ ^[A-Za-z0-9]{16,128}$ ]] || die "ADMIN_DB_PASSWORD in $ENV_FILE must be 16 to 128 letters or digits"
  say "read-only role admin_ro on $DB_CONTAINER"
  "${DOCKER[@]}" exec -i "$DB_CONTAINER" psql -q -X -v ON_ERROR_STOP=1 -U stream -d stream <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_ro') THEN
    CREATE ROLE admin_ro LOGIN;
  END IF;
END
\$\$;
ALTER ROLE admin_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 8 PASSWORD '$pw';
ALTER ROLE admin_ro SET default_transaction_read_only = on;
ALTER ROLE admin_ro SET statement_timeout = '5s';
GRANT CONNECT ON DATABASE stream TO admin_ro;
GRANT USAGE ON SCHEMA public TO admin_ro;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM admin_ro;
GRANT SELECT (id, name, created_at, is_test) ON streamers TO admin_ro;
GRANT SELECT (name, title, tag, badge, color, created_at, public, adult_content) ON groups TO admin_ro;
GRANT SELECT (user_id, group_name, owner, joined_at) ON memberships TO admin_ro;
GRANT SELECT (user_id, provider, email) ON oauth_identities TO admin_ro;
GRANT SELECT (user_id) ON site_jannies TO admin_ro;
SQL
  note "admin_ro reads only the columns admin search shows"
}

wait_healthy() {
  local ip="$1" n
  for n in $(seq 1 60); do
    if curl -fsS -m 3 "http://$ip:$PORT/api/health" >/dev/null 2>&1; then
      note "http://$ip:$PORT answers"
      return 0
    fi
    sleep 2
  done
  compose logs --tail 40 admin-api admin-web >&2 || true
  die "admin did not come up on http://$ip:$PORT"
}

deploy() {
  local ip
  ip="$(bind_ip)"
  ensure_db_password
  ensure_login
  ensure_role
  say "building and starting admin (compose project $PROJECT) on $ip:$PORT"
  ADMIN_BIND="$ip" ADMIN_TAG="$(git rev-parse --short HEAD)" compose up -d --build --remove-orphans
  wait_healthy "$ip"
  ADMIN_BIND="$ip" compose ps
}

case "${1:-deploy}" in
  deploy) deploy ;;
  status) ADMIN_BIND="$(bind_ip)" compose ps ;;
  logs) ADMIN_BIND="$(bind_ip)" compose logs --tail "${2:-100}" ;;
  role) ensure_db_password; ensure_role ;;
  *) die "usage: ./scripts/deploy.sh admin [deploy|status|logs [n]|role]" ;;
esac
