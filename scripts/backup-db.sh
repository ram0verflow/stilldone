#!/usr/bin/env bash
# Daily backup of the Still Done SQLite database, kept for 60 days (past the
# end of judging). Uses SQLite's online backup, so the service keeps running.
#   stilldone-backup-db <data dir>
set -euo pipefail
DATA="${1:?usage: stilldone-backup-db <data dir>}"
DEST=/var/backups/stilldone
mkdir -p "$DEST" && chmod 700 "$DEST"
OUT="$DEST/stilldone-$(date -u +%Y%m%dT%H%M%SZ).db"
sqlite3 "$DATA/stilldone.db" ".backup '$OUT'"
[ "$(sqlite3 "$OUT" 'PRAGMA integrity_check')" = ok ] || { echo "backup failed its integrity check" >&2; exit 1; }
gzip -9 "$OUT"
find "$DEST" -name 'stilldone-*.db.gz' -mtime +60 -delete
echo "backup: $OUT.gz ($(du -h "$OUT.gz" | cut -f1))"
