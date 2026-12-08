#!/bin/sh
# Consistent copy of the factory database (sqlite online backup) + inbox keys; keeps 14 days.
set -eu
SRC=${WATCHPOST_FACTORY_HOME:-/var/lib/watchpost/factory}
DST=/var/backups/watchpost/$(date +%F)
mkdir -p "$DST"
chmod 700 /var/backups/watchpost
/opt/watchpost/node/bin/node -e "const D=require('/opt/watchpost/current/node_modules/better-sqlite3');const db=new D(process.argv[1],{readonly:true});db.backup(process.argv[2]).then(()=>db.close())" "$SRC/factory.sqlite" "$DST/factory.sqlite"
[ -f "$SRC/inbox-keys.json" ] && cp -p "$SRC/inbox-keys.json" "$DST/"
find /var/backups/watchpost -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
echo "backed up to $DST"
