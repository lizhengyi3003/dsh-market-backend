#!/usr/bin/env bash
set -euo pipefail
cd /opt/dsh-market
install -m 700 -d backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
temporary="backups/${stamp}.dump.part"
docker compose exec -T postgres pg_dump -U dsh_market -d dsh_market --format=custom > "$temporary"
test -s "$temporary"
mv "$temporary" "backups/${stamp}.dump"
chmod 600 "backups/${stamp}.dump"
# Retention applies only to this application's successfully completed backups.
find /opt/dsh-market/backups -maxdepth 1 -type f -name '*.dump' -mtime +14 -delete
echo 'Database backup completed.'
