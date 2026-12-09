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

ensure_secret() {
  local key="$1"
  if [ -z "$(env_value "$key")" ]; then
    local old
    old="$(umask)"
    umask 077
    printf '\n%s=%s\n' "$key" "$(openssl rand -hex 24)" >> "$ENV_FILE"
    umask "$old"
    say "made $key in $ENV_FILE (not shown)"
  fi
}

ensure_db_password() {
  ensure_secret ADMIN_DB_PASSWORD
  ensure_secret ADMIN_RW_DB_PASSWORD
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

db_password() {
  local key="$1" pw
  pw="$(env_value "$key")"
  [[ "$pw" =~ ^[A-Za-z0-9]{16,128}$ ]] || die "$key in $ENV_FILE must be 16 to 128 letters or digits"
  printf '%s' "$pw"
}

ensure_role() {
  local pw rw
  pw="$(db_password ADMIN_DB_PASSWORD)"
  rw="$(db_password ADMIN_RW_DB_PASSWORD)"
  say "roles admin_ro (reads) and admin_rw (the group cap and admin accounts) on $DB_CONTAINER"
  "${DOCKER[@]}" exec -i "$DB_CONTAINER" psql -q -X -v ON_ERROR_STOP=1 -U stream -d stream <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_ro') THEN
    CREATE ROLE admin_ro LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_rw') THEN
    CREATE ROLE admin_rw LOGIN;
  END IF;
END
\$\$;
ALTER ROLE admin_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 8 PASSWORD '$pw';
ALTER ROLE admin_ro SET default_transaction_read_only = on;
ALTER ROLE admin_ro SET statement_timeout = '5s';
ALTER ROLE admin_rw WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 4 PASSWORD '$rw';
ALTER ROLE admin_rw SET statement_timeout = '5s';
GRANT CONNECT ON DATABASE stream TO admin_ro, admin_rw;
GRANT USAGE ON SCHEMA public TO admin_ro, admin_rw;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM admin_ro, admin_rw;
GRANT SELECT (id, name, created_at, is_test, bio, about, status, offline_note, renamed_at, offline_at, chat_mode, external_chat, avatar_at, groups_cap) ON streamers TO admin_ro;
GRANT SELECT (name, title, tag, badge, color, created_at, public, adult_content, icon_at, tab_title) ON groups TO admin_ro;
GRANT SELECT (user_id, group_name, owner, joined_at, is_primary) ON memberships TO admin_ro;
GRANT SELECT (user_id, provider, email, display_name, created_at) ON oauth_identities TO admin_ro;
GRANT SELECT (user_id, added_at) ON site_jannies TO admin_ro;
GRANT SELECT (user_id, last_seen) ON logins TO admin_ro;
GRANT SELECT (group_name, user_id, by_id, reason, banned_at) ON bans TO admin_ro;
GRANT SELECT (group_name, user_id, until, reason) ON timeouts TO admin_ro;
GRANT SELECT (stream_id, user_id, reason, banned_at) ON stream_bans TO admin_ro;
GRANT SELECT (stream_id, user_id, until, reason) ON stream_timeouts TO admin_ro;
GRANT SELECT (stream_id, user_id) ON stream_jannies TO admin_ro;
GRANT SELECT (streamer, started_at, ended_at, peak_viewers) ON stream_sessions TO admin_ro;
GRANT SELECT (user_id, platform, external_name, enabled, created_at) ON stream_destinations TO admin_ro;
GRANT SELECT (user_id) ON chat_lines TO admin_ro;
GRANT SELECT (server, name, kind, created_at, position) ON channels TO admin_ro;
GRANT SELECT (id, group_name, name, created_by, created_at) ON group_emotes TO admin_ro;
GRANT SELECT (from_id, to_id) ON dms TO admin_ro;
GRANT SELECT (follower_id, followed_id, followed_at) ON follows TO admin_ro;
GRANT SELECT (id, group_name, name, color) ON roles TO admin_ro;
GRANT SELECT (user_id, role_id) ON role_members TO admin_ro;
GRANT SELECT (id) ON streamers TO admin_rw;
GRANT UPDATE (groups_cap) ON streamers TO admin_rw;
SQL
  if [ "$("${DOCKER[@]}" exec -i "$DB_CONTAINER" psql -q -X -At -U stream -d stream -c "SELECT to_regclass('public.admin_accounts') IS NOT NULL")" = t ]; then
    "${DOCKER[@]}" exec -i "$DB_CONTAINER" psql -q -X -v ON_ERROR_STOP=1 -U stream -d stream <<SQL
GRANT SELECT (id, username, password_hash, generation, streamer_id, created_at, created_by, password_set_at, revoked_at, revoked_by, last_login_at) ON admin_accounts TO admin_ro;
GRANT SELECT (id, revoked_at) ON admin_accounts TO admin_rw;
GRANT INSERT (id, username, password_hash, created_by) ON admin_accounts TO admin_rw;
GRANT UPDATE (password_hash, password_set_at, generation, revoked_at, revoked_by, last_login_at) ON admin_accounts TO admin_rw;
SQL
  else
    note "no admin_accounts table yet (migration 0045): only the env login works until the api applies it"
  fi
  note "admin_ro reads only what the admin site shows; admin_rw sets streamers.groups_cap and admin accounts"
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

media_addr() {
  local key="$1" name="$2" port="$3" ip="$4" v
  v="${!key:-$(env_value "$key")}"
  if [ -z "$v" ]; then
    if "${DOCKER[@]}" ps --format '{{.Names}}' | grep -qx "$name"; then
      v="$name:$port"
    else
      v="$(env_value ADMIN_HUB_IP)"
      v="${v:-${ip%.*}.1}:$port"
    fi
  fi
  printf '%s' "$v"
}

deploy() {
  local ip video voice
  ip="$(bind_ip)"
  video="$(media_addr ADMIN_VIDEO_ADDR video 7880 "$ip")"
  voice="$(media_addr ADMIN_VOICE_ADDR voice 7881 "$ip")"
  note "site stats from video $video and voice $voice"
  ensure_db_password
  ensure_login
  ensure_role
  say "building and starting admin (compose project $PROJECT) on $ip:$PORT"
  ADMIN_BIND="$ip" ADMIN_VIDEO_ADDR="$video" ADMIN_VOICE_ADDR="$voice" ADMIN_TAG="$(git rev-parse --short HEAD)" compose up -d --build --remove-orphans
  wait_healthy "$ip"
  ADMIN_BIND="$ip" compose ps
}

case "${1:-deploy}" in
  deploy) deploy ;;
  status) ADMIN_BIND="$(bind_ip)" compose ps ;;
  logs) ADMIN_BIND="$(bind_ip)" compose logs --tail "${2:-100}" ;;
  role) ensure_db_password; ensure_role ;;
  add) [ -n "${2:-}" ] || die "usage: ./scripts/deploy.sh admin add <name>"; ADMIN_BIND="$(bind_ip)" compose exec -T admin-api admin-api add "$2" ;;
  *) die "usage: ./scripts/deploy.sh admin [deploy|status|logs [n]|role|add <name>]" ;;
esac
