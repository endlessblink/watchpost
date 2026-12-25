#!/bin/sh
# A backup of its own for every run (daily, and before every release): the factory database and the cloud agents' board
# (sqlite online backup), their keys, and the GitHub watcher's settings and place. "version" says which release ran then.
# A folder with its final name is a whole backup: each copy was opened. Anything missing or damaged: exit 1, nothing deleted.
# Backups older than 14 days go, but never the newest one, nor the newest one of the version a release would go back to.
# WATCHPOST_BACKUP_DIR, WATCHPOST_ROOT_DIR and WATCHPOST_ROOM_MB are for tests/unit/hub-backup.test.js only.
set -eu
umask 077
SRC=${WATCHPOST_FACTORY_HOME:-/var/lib/watchpost/factory}
ALL=${WATCHPOST_BACKUP_DIR:-/var/backups/watchpost}; ROOT=${WATCHPOST_ROOT_DIR:-/opt/watchpost}; ROOM=${WATCHPOST_ROOM_MB:-1000}
no() { echo "backup: $*" >&2; exit 1; }
mkdir -p "$ALL"
chmod 700 "$ALL"

size=$(du -sm "$SRC" | cut -f1); free=$(df -Pm "$ALL" | awk 'NR == 2 {print $4}')
case "$size/$free" in /*|*/|*[!0-9/]*) no "the free disk space could not be read";; esac
[ "$free" -ge $((ROOM + size)) ] || no "the disk is too full: $free MB free, $((ROOM + size)) MB needed"

NEW=$(mktemp -d "$ALL/.new-XXXXXX"); trap 'rm -rf "$NEW"' EXIT; trap 'exit 1' HUP INT TERM
copy_db() {
  "$ROOT/node/bin/node" -e '
    const [from, to, sqlite] = process.argv.slice(1), D = require(sqlite), db = new D(from, { readonly: true, fileMustExist: true });
    db.backup(to).then(() => { db.close();
      const copy = new D(to); copy.pragma("journal_mode = DELETE");   // one file, whole by itself
      const said = copy.pragma("quick_check", { simple: true }); copy.close();
      if (said !== "ok") throw new Error(said);
    }).catch((e) => { console.error(e.message); process.exit(1); });' "$1" "$2" "$ROOT/current/node_modules/better-sqlite3" \
    || no "no good copy of ${1##*/}"
}
copy_json() {   # may be written at this moment: a copy that does not open is made again
  [ -f "$1" ] || return 0
  for _ in 1 2 3; do
    if cp -p "$1" "$2" && "$ROOT/node/bin/node" -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$2" 2>/dev/null; then return 0; fi
    sleep 1
  done
  no "no good copy of ${1##*/}"
}
copy_db "$SRC/factory.sqlite" "$NEW/factory.sqlite"
copy_json "$SRC/inbox-keys.json" "$NEW/inbox-keys.json"
copy_json "$SRC/github-watch-state.json" "$NEW/github-watch-state.json"
copy_json "${SRC%/*}/github-watch.json" "$NEW/github-watch.json"
# The cloud agents' tasks (docs/board-door.md); none before the first board key is made.
if [ -f "$SRC/board/board.sqlite" ]; then
  mkdir "$NEW/board"; copy_db "$SRC/board/board.sqlite" "$NEW/board/board.sqlite"
  copy_json "$SRC/board/board-keys.json" "$NEW/board/board-keys.json"
fi
version() { basename "$(readlink -f "$1")"; }
version "$ROOT/current" > "$NEW/version"

DST=$ALL/$(date +%F-%H%M%S)
while [ -e "$DST" ]; do sleep 1; DST=$ALL/$(date +%F-%H%M%S); done
mv -T "$NEW" "$DST"

back=""   # the newest backup of the version before; names sort by time
if [ -s "$ROOT/previous" ]; then
  was=$(version "$(cat "$ROOT/previous")")
  for d in "$ALL"/*/; do if [ "$(cat "$d/version" 2>/dev/null)" = "$was" ]; then back=${d%/}; fi; done
fi
find "$ALL" -mindepth 1 -maxdepth 1 -type d -mtime +14 ! -path "$DST" ! -path "${back:-$DST}" -exec rm -rf {} +
echo "backed up to $DST"
