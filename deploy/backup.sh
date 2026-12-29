#!/bin/sh
set -eu
# Backup folder is outside the public site. Keep a rolling week of local snapshots.
umask 077
cd -P "${BASE:-/opt/speak30}/current"
stamp=$(date -u '+%Y%m%dT%H%M%SZ')
docker compose -p speak30 exec -T app python manage.py backup "/data/study-$stamp.sqlite3"
mkdir -p ../../shared/backups
mv "../../shared/data/study-$stamp.sqlite3" "../../shared/backups/"
find ../../shared/backups -type f -name 'study-*.sqlite3' -mtime +7 -delete
