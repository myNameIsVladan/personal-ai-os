#!/usr/bin/env bash
# Nightly Postgres backup (Supabase free plan has no automatic backups).
# Install on the VPS:  crontab -e  →  30 3 * * * /opt/personal-ai-os/deploy/backup.sh >> /var/log/pai-backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."
BACKUP_DIR="${BACKUP_DIR:-/opt/personal-ai-os/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p "$BACKUP_DIR"
DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)"
FILE="$BACKUP_DIR/pai-$(date +%F-%H%M).sql.gz"
docker run --rm postgres:17-alpine pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip > "$FILE"
find "$BACKUP_DIR" -name 'pai-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
