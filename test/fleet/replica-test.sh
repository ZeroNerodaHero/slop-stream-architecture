#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
read -r -a ENGINE <<<"${ENGINE:-docker}"
NET=slop-replica-test
SUBNET="${REPLICA_TEST_SUBNET:-172.31.66}"
HUB="$SUBNET.10"
NODE="$SUBNET.21"
D="$(mktemp -d)"
DB_PASSWORD="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
hub() { sudo env SLOP_FLEET_DIR="$D/fleet" SLOP_DOCKER="${ENGINE[*]#sudo }" SLOP_DB_CONTAINER=rpt-database bash "$ROOT/scripts/fleet/hub.sh" "$@"; }
on_hub() { "${ENGINE[@]}" exec rpt-database psql -U stream -d stream -qtA -c "$1"; }
on_node() { "${ENGINE[@]}" exec rpt-replica psql -U stream -d stream -qtA -c "$1"; }
until_true() {
  local what="$1"
  shift
  for _ in $(seq 1 60); do
    if "$@" >/dev/null 2>&1; then ok "$what"; return; fi
    sleep 1
  done
  bad "$what"
}

cleanup() {
  "${ENGINE[@]}" rm -f -t 1 rpt-database rpt-replica >/dev/null 2>&1 || true
  "${ENGINE[@]}" network rm "$NET" >/dev/null 2>&1 || true
  sudo rm -rf "$D"
}
trap cleanup EXIT

script="$(python3 - "$ROOT/fleet/node.yml" <<'PY'
import sys, yaml
for tag in ("!override", "!reset"):
    yaml.SafeLoader.add_constructor(tag, lambda loader, node: None)
svc = yaml.safe_load(open(sys.argv[1]))["services"]["database-replica"]
print(svc["command"][0].replace("$$", "$"))
PY
)"

"${ENGINE[@]}" network create --subnet "$SUBNET.0/24" "$NET" >/dev/null
"${ENGINE[@]}" run -d --name rpt-database --network "$NET" --ip "$HUB" \
  -e POSTGRES_USER=stream -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB=stream postgres:17-alpine >/dev/null
until_true "hub database starts" on_hub "SELECT 1"
on_hub "CREATE TABLE fleet_probe (id int primary key, note text)" >/dev/null

mkdir -p "$D/fleet/nodes/pc2"
printf 'pc2\t%s\tK2=\tno\t0\n' "$NODE" > "$D/fleet/registry.tsv"
printf 'x' > "$D/fleet/nodes/pc2/ops_token"
: > "$D/fleet/grants.tsv"
"${ENGINE[@]}" run -d --name rpt-replica --network "$NET" --ip "$NODE" --entrypoint sleep postgres:17-alpine infinity >/dev/null
if hub grant pc2 5432 >/dev/null 2>&1; then bad "grant 5432 by hand is refused (F13)"; else ok "grant 5432 by hand is refused (F13)"; fi
is "so nothing is granted and no pg_hba line is written" "$(sudo cat "$D/fleet/grants.tsv")|$("${ENGINE[@]}" exec rpt-database sh -c 'ls /var/lib/postgresql/data/fleet_hba.d 2>/dev/null | wc -l' | tr -d ' ')" "|0"
if "${ENGINE[@]}" exec -e PGPASSWORD=stream rpt-replica psql -h "$HUB" -U stream -d stream -qtA -c "COPY (SELECT 1) TO PROGRAM 'id > /tmp/rce'" >/dev/null 2>&1; then
  bad "the old stream/stream login is gone (F13 repro)"
else
  ok "the old stream/stream login is gone (F13 repro)"
fi
is "nothing ran on the hub database" "$("${ENGINE[@]}" exec rpt-database sh -c 'test -e /tmp/rce && echo ran || echo clean')" "clean"
if hub secrets pc2 database-replica >/dev/null 2>&1; then bad "an untrusted node gets no replica (F15)"; else ok "an untrusted node gets no replica (F15)"; fi
if hub replica allow pc2 >/dev/null 2>&1; then bad "replica allow refuses an untrusted node (F15)"; else ok "replica allow refuses an untrusted node (F15)"; fi
printf 'pc2\t%s\tK2=\tyes\t0\n' "$NODE" > "$D/fleet/registry.tsv"
if hub replica add pc2 >/dev/null 2>&1; then bad "a trusted node is not given a replica until allowed (F15)"; else ok "a trusted node is not given a replica until allowed (F15)"; fi
is "replicas are off until replica allow" "$(on_hub "SELECT count(*) FROM pg_roles WHERE rolname = 'replicator_pc2'")" "0"
hub replica allow pc2 >/dev/null
"${ENGINE[@]}" rm -f -t 1 rpt-replica >/dev/null
hub secrets pc2 database-replica > "$D/replica.env"
if grep -q '^REPLICA_USER=replicator_pc2$' "$D/replica.env"; then ok "secrets hand out a per-node replication login"; else bad "secrets hand out a per-node replication login"; fi
is "the hub opens 5432 to that node only" "$(sudo cat "$D/fleet/grants.tsv")" "$(printf 'pc2\t5432')"
is "the node role can't do anything but replicate" "$(on_hub "SELECT rolsuper OR rolcreaterole OR rolcreatedb, rolreplication FROM pg_roles WHERE rolname = 'replicator_pc2'")" "f|t"
is "a replication slot keeps WAL for the node" "$(on_hub "SELECT count(*) FROM pg_replication_slots WHERE slot_name = 'fleet_pc2'")" "1"
is "the slot can't fill the disk" "$(on_hub "SHOW max_slot_wal_keep_size")" "1GB"

REPLICA_USER="$(sed -n 's/^REPLICA_USER=//p' "$D/replica.env")"
REPLICA_SLOT="$(sed -n 's/^REPLICA_SLOT=//p' "$D/replica.env")"
REPLICA_PASSWORD="$(sed -n 's/^REPLICA_PASSWORD=//p' "$D/replica.env")"
"${ENGINE[@]}" run -d --name rpt-replica --network "$NET" --ip "$NODE" \
  -e PGDATA=/var/lib/postgresql/data/pgdata -e HUB_IP="$HUB" -e REPLICA_USER="$REPLICA_USER" -e REPLICA_SLOT="$REPLICA_SLOT" \
  -e PGPASSWORD="$REPLICA_PASSWORD" -e PGSSLMODE=require \
  --entrypoint /bin/sh postgres:17-alpine -c "$script" >/dev/null
for _ in $(seq 1 60); do [ "$("${ENGINE[@]}" inspect -f "{{.State.Running}}" rpt-replica)" = true ] || break; on_node "SELECT 1" >/dev/null 2>&1 && break; sleep 1; done
until_true "the node copies the database and starts as a hot standby" on_node "SELECT 1"
if [ "$("${ENGINE[@]}" inspect -f '{{.State.Running}}' rpt-replica)" != true ]; then
  "${ENGINE[@]}" logs rpt-replica 2>&1 | tail -20
  printf '\n%s passed, %s failed\n' "$PASS" "$((FAIL + 1))"
  exit 1
fi
is "the node is read-only" "$(on_node "SELECT pg_is_in_recovery()")" "t"
is "the node streams over ssl" "$(on_hub "SELECT r.usename || ':' || s.ssl FROM pg_stat_replication r JOIN pg_stat_ssl s USING (pid)")" "replicator_pc2:true"

on_hub "INSERT INTO fleet_probe VALUES (1, 'hello')" >/dev/null
until_true "a write on the hub shows up on the node" bash -c "[ \"\$(${ENGINE[*]} exec rpt-replica psql -U stream -d stream -qtA -c 'SELECT note FROM fleet_probe WHERE id = 1')\" = hello ]"
if on_node "INSERT INTO fleet_probe VALUES (2, 'nope')" >/dev/null 2>&1; then bad "writes on the node fail"; else ok "writes on the node fail"; fi
is "the api's health probe says streaming with no lag" "$(on_node "SELECT EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming'), CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0::float8 ELSE EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp())::float8 END")" "t|0"
lsn="$(on_hub "SELECT pg_current_wal_lsn()::text")"
until_true "the api's read-your-writes check passes once the node catches up" bash -c "[ \"\$(${ENGINE[*]} exec rpt-replica psql -U stream -d stream -qtA -c \"SELECT pg_last_wal_replay_lsn() >= '$lsn'::pg_lsn\")\" = t ]"

if "${ENGINE[@]}" exec -e PGPASSWORD=stream rpt-replica psql -h "$HUB" -U stream -d stream -qtA -c "SELECT 1" >/dev/null 2>&1; then
  bad "the old shared stream password does not log in"
else
  ok "the old shared stream password does not log in"
fi
if "${ENGINE[@]}" exec -e PGPASSWORD="$DB_PASSWORD" rpt-replica pg_basebackup -h "$HUB" -U stream -D /tmp/steal -X none >/dev/null 2>&1; then
  bad "the app user can't replicate from a node"
else
  ok "the app user can't replicate from a node"
fi
if "${ENGINE[@]}" exec -e PGPASSWORD="$REPLICA_PASSWORD" -e PGSSLMODE=disable rpt-replica psql -h "$HUB" -U replicator_pc2 -d "replication=1" -c "IDENTIFY_SYSTEM" >/dev/null 2>&1; then
  bad "replication without ssl is refused"
else
  ok "replication without ssl is refused"
fi

if hub replica list | grep -q '^fleet_pc2|t|'; then ok "replica list shows the live slot"; else bad "replica list shows the live slot"; fi
hub replica gc >/dev/null
is "gc leaves a live slot alone" "$(on_hub "SELECT count(*) FROM pg_replication_slots WHERE slot_name = 'fleet_pc2'")" "1"

hub replica remove pc2 >/dev/null
is "remove drops the slot" "$(on_hub "SELECT count(*) FROM pg_replication_slots WHERE slot_name = 'fleet_pc2'")" "0"
is "remove drops the role" "$(on_hub "SELECT count(*) FROM pg_roles WHERE rolname = 'replicator_pc2'")" "0"
is "remove closes 5432" "$(sudo cat "$D/fleet/grants.tsv")" ""
is "remove deletes the pg_hba lines" "$("${ENGINE[@]}" exec rpt-database sh -c 'ls /var/lib/postgresql/data/fleet_hba.d | wc -l' | tr -d ' ')" "0"
hub replica add pc2 >/dev/null
hub replica deny pc2 >/dev/null
is "deny takes the replica away and turns the flag off" "$(on_hub "SELECT count(*) FROM pg_roles WHERE rolname = 'replicator_pc2'")|$(sudo awk -F'\t' '$1 == "pc2" { print $6 }' "$D/fleet/registry.tsv")" "0|no"
if hub replica add pc2 >/dev/null 2>&1; then bad "after deny, replica add is refused again"; else ok "after deny, replica add is refused again"; fi

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
