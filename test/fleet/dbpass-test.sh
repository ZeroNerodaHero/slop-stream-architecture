#!/usr/bin/env bash
# shellcheck disable=SC2016
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
D="$(mktemp -d)"
PASS=0
FAIL=0
DB=slop-dbpass-test

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }

cleanup() {
  "${ENGINE[@]}" rm -f -t 1 "$DB" >/dev/null 2>&1 || true
  rm -rf "$D"
}
trap cleanup EXIT

for f in say note die env_file_value set_env_key ensure_db_password; do
  awk -v f="$f" '$0 ~ "^" f "\\(\\) *\\{" { on = 1; print; if ($0 ~ /}$/) exit; next } on { print } on && /^}/ { exit }' "$ROOT/scripts/deploy.sh"
done > "$D/fns.sh"
cat > "$D/docker" <<SH
#!/usr/bin/env bash
if [ "\$1" = compose ]; then cat "$D/cid" 2>/dev/null; exit 0; fi
exec ${ENGINE[*]} "\$@"
SH
chmod +x "$D/docker"

# shellcheck disable=SC2034,SC1091
run() { (cd "$D" && ENV_FILE=.env DOCKER=("$D/docker") && . "$D/fns.sh" && ensure_db_password) >/dev/null 2>&1; }
pw() { sed -n 's/^POSTGRES_PASSWORD=//p' "$D/.env"; }

echo "a fresh machine"
printf 'PUBLIC_IP=1.2.3.4\nPOSTGRES_PASSWORD=\n' > "$D/.env"
run
is "a database password is made on first boot" "$([[ $(pw) =~ ^[0-9a-f]{48}$ ]] && echo yes)" yes
before="$(pw)"
run
is "an existing password is kept" "$(pw)" "$before"

echo "an old install still on stream/stream"
"${ENGINE[@]}" run -d --name "$DB" -e POSTGRES_USER=stream -e POSTGRES_PASSWORD=stream -e POSTGRES_DB=stream postgres:17-alpine >/dev/null
for _ in $(seq 1 60); do "${ENGINE[@]}" exec "$DB" pg_isready -U stream -d stream >/dev/null 2>&1 && break; sleep 1; done
sleep 2
"${ENGINE[@]}" exec "$DB" psql -U stream -d stream -qtA -c "CREATE TABLE kept (id int PRIMARY KEY, name text NOT NULL); INSERT INTO kept SELECT g, 'row-' || g FROM generate_series(1, 5000) g" >/dev/null
"${ENGINE[@]}" inspect -f '{{.Id}}' "$DB" > "$D/cid"
printf 'PUBLIC_IP=1.2.3.4\n' > "$D/.env"
run
new="$(pw)"
is "it gets a new password in .env" "$([ -n "$new" ] && [ "$new" != stream ] && echo yes)" yes
is "the database takes the new password" "$("${ENGINE[@]}" exec -e PGPASSWORD="$new" "$DB" sh -c 'psql -h "$(hostname -i)" -U stream -d stream -qtA -c "SELECT 1"' 2>&1)" "1"
if "${ENGINE[@]}" exec -e PGPASSWORD=stream "$DB" sh -c 'psql -h "$(hostname -i)" -U stream -d stream -qtA -c "SELECT 1"' >/dev/null 2>&1; then bad "stream/stream no longer logs in"; else ok "stream/stream no longer logs in"; fi
is "the data that was there is all still there" "$("${ENGINE[@]}" exec -e PGPASSWORD="$new" "$DB" sh -c 'psql -h "$(hostname -i)" -U stream -d stream -qtA -c "SELECT count(*), max(name) FROM kept"' 2>&1)" "5000|row-999"
run
is "a second deploy keeps the new password" "$(pw)" "$new"
is "and it still logs in" "$("${ENGINE[@]}" exec -e PGPASSWORD="$new" "$DB" sh -c 'psql -h "$(hostname -i)" -U stream -d stream -qtA -c "SELECT count(*) FROM kept"' 2>&1)" "5000"

echo "when the database can't be changed"
"${ENGINE[@]}" rm -f -t 1 "$DB" >/dev/null
"${ENGINE[@]}" run -d --name "$DB" alpine:3.20 sleep 600 >/dev/null
"${ENGINE[@]}" inspect -f '{{.Id}}' "$DB" > "$D/cid"
printf 'PUBLIC_IP=1.2.3.4\n' > "$D/.env"
if run; then bad "it stops"; else ok "it stops"; fi
is "and leaves .env alone" "$(pw)" ""

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
