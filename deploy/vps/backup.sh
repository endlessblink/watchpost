#!/bin/sh
# Consistent copies (sqlite online backup) of the factory database and the cloud agents' board, with their keys; keeps 14 days.
# WATCHPOST_BACKUP_DIR and WATCHPOST_ROOT_DIR are for tests/unit/hub-backup.test.js only.
set -eu
SRC=${WATCHPOST_FACTORY_HOME:-/var/lib/watchpost/factory}
ALL=${WATCHPOST_BACKUP_DIR:-/var/backups/watchpost}; DST=$ALL/$(date +%F); ROOT=${WATCHPOST_ROOT_DIR:-/opt/watchpost}
mkdir -p "$DST"
chmod 700 "$ALL"
copy_db() { "$ROOT/node/bin/node" -e "const D=require(process.argv[3]);const db=new D(process.argv[1],{readonly:true,fileMustExist:true});db.backup(process.argv[2]).then(()=>db.close())" "$1" "$2" "$ROOT/current/node_modules/better-sqlite3"; }
copy_db "$SRC/factory.sqlite" "$DST/factory.sqlite"
if [ -f "$SRC/inbox-keys.json" ]; then cp -p "$SRC/inbox-keys.json" "$DST/"; fi
# The cloud agents' tasks (docs/board-door.md); none before the first board key is made.
if [ -f "$SRC/board/board.sqlite" ]; then
  mkdir -p "$DST/board"; chmod 700 "$DST/board"; copy_db "$SRC/board/board.sqlite" "$DST/board/board.sqlite"
  if [ -f "$SRC/board/board-keys.json" ]; then cp -p "$SRC/board/board-keys.json" "$DST/board/"; fi
fi
find "$ALL" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
echo "backed up to $DST"
