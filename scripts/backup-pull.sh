#!/usr/bin/env bash
set -euo pipefail

HOST="${SLOP_BACKUP_HOST:-thinkpad}"
DIR="${SLOP_BACKUP_DIR:-/srv/backups}"
KEEP_DAYS="${SLOP_BACKUP_KEEP_DAYS:-14}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST")

die() { printf 'backup-pull: %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  -h|--help)
    cat <<USAGE
pull a backup of the data node (database, debug database, s3 bucket) onto this machine. docs/edge.md

  ./scripts/backup-pull.sh          one backup into $DIR/<date>, keeps $KEEP_DAYS days
  SLOP_BACKUP_HOST=thinkpad         ssh host of the data node (its user runs sudo docker without a password)
  SLOP_BACKUP_DIR=/srv/backups      where backups go
USAGE
    exit 0 ;;
  "") ;;
  *) die "unknown option $1" ;;
esac

mkdir -p "$DIR"
stamp="$(date +%Y%m%d-%H%M%S)"
part="$DIR/.$stamp.part"
rm -rf "$part"
mkdir -m 0700 "$part"
trap 'rm -rf "$part"' EXIT

"${SSH[@]}" 'sudo docker exec database pg_dump -U stream -Fc stream' > "$part/stream.dump" || die "pg_dump stream failed"
[ "$(head -c 5 "$part/stream.dump")" = PGDMP ] || die "stream.dump is not a postgres dump"
if "${SSH[@]}" 'sudo docker exec database psql -U stream -d stream -tAc "SELECT 1 FROM pg_database WHERE datname = '"'"'debug'"'"'"' | grep -q 1; then
  "${SSH[@]}" 'sudo docker exec database pg_dump -U stream -Fc debug' > "$part/debug.dump" || die "pg_dump debug failed"
fi
"${SSH[@]}" 'sudo docker exec s3 tar -C /data -cf - .' | gzip -1 > "$part/s3.tar.gz" || die "copying the s3 data failed"
gzip -t "$part/s3.tar.gz" || die "s3.tar.gz is broken"

trap - EXIT
mv "$part" "$DIR/$stamp"
ln -sfn "$DIR/$stamp" "$DIR/latest"
find "$DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' -mtime +"$KEEP_DAYS" -exec rm -rf {} +
printf '%s %s\n' "$DIR/$stamp" "$(du -sh "$DIR/$stamp" | cut -f1)"
