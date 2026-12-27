#!/bin/bash
# The Watchpost on the owner's PC through the Assembly Line. Runs on that PC, in a checkout of the exact green commit
# (PC_CI_SHA), after the line's never-back.sh found the live commit inside it.
#   watchpost-pc.sh [--only <sha>] [--first] [--check]
#   watchpost-pc.sh --rollback       back to what ran before the last release
#   watchpost-pc.sh --health         is it up, and which commit runs
# A release: a folder of its own for the commit (packages installed, started once on a private home and a free port), a copy
# of the data, then the service starts from that folder. Not healthy: it goes back by itself.
# Data and settings stay where they are, in the working folder; the release folder only links to them.
# --first: the service still runs from the working folder, and this release may move it out. Without it: refused.
# --check stops before anything is written. Exit: 0 live, 75 busy (try later), 1 refused or failed, 2 wrong use,
# 3 failed and could not go back (a person is needed).
set -euo pipefail
export LC_ALL=C
ONLY="" FIRST=0 MODE=release
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY=${2:?--only needs a full commit sha}; shift 2 ;;
    --first) FIRST=1; shift ;;
    --check) MODE=check; shift ;;
    --rollback) MODE=rollback; shift ;;
    --health) MODE=health; shift ;;
    *) echo "release: unknown argument $1" >&2; exit 2 ;;
  esac
done
HERE=$(cd "$(dirname "$0")" && pwd)
PROBE=$HERE/watchpost-pc-live.sh; [ -f "$PROBE" ] || PROBE=$HERE/../live/watchpost-pc-live.sh   # on the line: deploy/live/
BASE=${WATCHPOST_PC_DIR:-$HOME/.local/share/watchpost-pc}
SHARED=$(readlink -f "${WATCHPOST_PC_SHARED:-$HOME/.watchpost}")   # the working folder, which holds data and settings
DROPIN=${WATCHPOST_PC_DROPIN:-$HOME/.config/systemd/user/watchpost.service.d/zz-release-folder.conf}
UNITS=${WATCHPOST_PC_UNITS:-$HOME/.config/systemd/user}
PAPERBOT_ENV=${WATCHPOST_PAPERBOT_ENV:-$HOME/.config/watchpost/paperbot.env}
STATE=${WATCHPOST_RELEASE_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/watchpost-release}
URL=http://127.0.0.1:${WATCHPOST_PC_PORT:-6010}
NAP=${WATCHPOST_PC_NAP:-1}
LINKS=(.env local data projects.json .bot-registry)
say() { echo "release: $*"; }
refuse() { echo "release: REFUSED: $*; nothing was changed" >&2; exit 1; }

projects() { curl -fsS -m 10 "$URL/api/projects" 2>/dev/null | jq '.projects | length' 2>/dev/null || echo 0; }
# Up, serving pages and at least $2 projects, on commit $1, and still the same process a few seconds later.
healthy() {
  local want=$1 least=$2 pid i ok=0
  for i in $(seq 1 60); do
    [ "$(bash "$PROBE" 2>/dev/null || true)" = "$want" ] && { ok=1; break; }
    sleep "$NAP"
  done
  [ $ok = 1 ] || { echo "release: it did not come up on ${want:0:8}" >&2; return 1; }
  pid=$(systemctl --user show -p MainPID --value watchpost.service)
  for i in 1 2 3; do
    curl -fsS -m 10 "$URL/" >/dev/null 2>&1 || { echo "release: the page does not open" >&2; return 1; }
    [ "$(projects)" -ge "$least" ] || { echo "release: fewer than $least projects load" >&2; return 1; }
    sleep $((NAP * 3))
  done
  [ "$(systemctl --user show -p MainPID --value watchpost.service)" = "$pid" ] || { echo "release: it keeps restarting" >&2; return 1; }
}
# How many bots the private registry holds, read from its own place; and how many the running Watchpost shows.
bots_kept() { python3 -B "$SHARED/.bot-registry/tools/list_registry.py" 2>/dev/null | jq -e '.entries | length' 2>/dev/null || echo 0; }
bots_shown() { curl -fsS -m 10 "$URL/api/bots/registry" 2>/dev/null | jq -e '.entries | length' 2>/dev/null || echo 0; }
# Start the service from folder $1 ("shared": the working folder, as before the first release).
run_from() {
  if [ "$1" = shared ]; then
    rm -f "$DROPIN"
  else
    ln -sfn "$1" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current" || return 1
    mkdir -p "$(dirname "$DROPIN")" || return 1
    # WATCHPOST_DIR: where data and neighbouring projects are. The start check compares the working folder: not what runs now.
    printf '%s\n' "# Written by deploy/line/watchpost-pc.sh; removing it and restarting goes back to the working folder." \
      '[Service]' "WorkingDirectory=$BASE/current" "Environment=WATCHPOST_DIR=$SHARED" 'ExecStartPre=' > "$DROPIN.new" || return 1
    mv "$DROPIN.new" "$DROPIN" || return 1
  fi
  systemctl --user daemon-reload && systemctl --user restart watchpost.service
}
# Go back to $1 ("shared" or a folder) and check it. Its commit: the one its folder is on now.
go_back() {
  local to=$1 dir=$1 sha
  [ "$to" != shared ] || dir=$SHARED
  sha=$(git -C "$dir" rev-parse HEAD) || return 1
  run_from "$to" && healthy "$sha" 1 && say "back on ${sha:0:8} ($to)"
}

if [ "$MODE" = health ]; then
  now=$(bash "$PROBE" --where) || exit 1
  healthy "${now%% *}" 1 || exit 1
  say "healthy: $now"; exit 0
fi

if [ "$MODE" != check ]; then
  mkdir -p "$STATE"
  exec 9>"$STATE/release.lock"   # the same lock as scripts/release-watchpost.sh: one release at a time
  flock -n 9 || { echo "release: another Watchpost release is running" >&2; exit 75; }
fi

if [ "$MODE" = rollback ]; then
  to=$(cat "$BASE/previous" 2>/dev/null) || { echo "release: there is no earlier release to go back to" >&2; exit 1; }
  [ "$to" = shared ] || [ -d "$to" ] || { echo "release: $to is gone" >&2; exit 1; }
  go_back "$to" 9>&- || { echo "release: could not go back; a person is needed" >&2; exit 3; }
  rm -f "$BASE/previous"
  exit 0
fi

SHA=${PC_CI_SHA:-}
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "release: PC_CI_SHA is not a full commit sha" >&2; exit 2; }
[ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "release: the checkout is not $SHA" >&2; exit 2; }
[ -z "$ONLY" ] || [ "$ONLY" = "$SHA" ] || { echo "release: not now: only ${ONLY:0:12} is approved to go out, this is ${SHA:0:12}; nothing was changed" >&2; exit 75; }   # not a failure: asked again (AL-84)
FAILED=$STATE/failed-pc-$SHA
[ "$(cat "$FAILED" 2>/dev/null || echo 0)" -lt 2 ] || refuse "${SHA:0:8} already failed twice; the owner decides"

now=$(bash "$PROBE" --where) || refuse "the running Watchpost does not say which commit it is"
LIVE=${now%% *} FROM=${now#* }
[ "$LIVE" != "$SHA" ] || [ "$FROM" = "$SHARED" ] || { say "already live: $SHA"; exit 0; }
within() { git cat-file -e "$1^{commit}" 2>/dev/null && git merge-base --is-ancestor "$1" "$SHA"; }
within "$LIVE" || refuse "the live commit ${LIVE:0:8} is not part of ${SHA:0:8}; put it on main first"

# Code in the folder it runs from ($FROM) that is not in this release: named, never left behind or replaced.
unsaved() {
  local f have
  if [ "$FROM" != "$SHARED" ]; then git -C "$FROM" status --porcelain; return; fi
  while IFS= read -r -d '' f; do
    case "$f" in
      projects.json|MASTER_PLAN.md|.bot-registry/*|backups/*|docs/*|tests/*|skills/*|applications/*|BlenderMCP/*|*.md) continue ;;   # data, or not run by the service
    esac
    # A timer or service that systemd runs straight from the working folder: it stays there and goes on as it is.
    case "$f" in health/systemd/*) [ "$(readlink -f "$UNITS/${f##*/}")" != "$SHARED/$f" ] || continue ;; esac
    if [ -e "$SHARED/$f" ]; then have=$(git hash-object --no-filters "$SHARED/$f"); else have=deleted; fi
    [ "$have" = "$(git rev-parse -q --verify "$SHA:$f" || echo deleted)" ] || printf '  %s\n' "$f"
  done < <(git -C "$SHARED" diff -z --name-only HEAD; git -C "$SHARED" ls-files -z --others --exclude-standard)
}
if [ "$FROM" = "$SHARED" ]; then
  # Moving out of the working folder: whatever only that folder has would stop running. Name it instead.
  PREVIOUS=shared
  head=$(git -C "$SHARED" rev-parse HEAD)
  within "$head" || refuse "the working folder is on ${head:0:8}, which is not part of ${SHA:0:8}; put it on main first"
  odd=$(unsaved)
  if [ -n "$odd" ]; then printf '%s\n' "$odd" >&2; refuse "the working folder has unsaved code that is not in ${SHA:0:8} (above)"; fi
  [ $FIRST = 1 ] || [ "$MODE" = check ] || refuse "Watchpost still runs from the working folder; the first release needs --first"
elif [[ "$FROM" == "$BASE"/releases/* ]]; then
  PREVIOUS=$FROM
  head=$LIVE; odd=$(unsaved)
  if [ -n "$odd" ]; then printf '%s\n' "$odd" >&2; refuse "the live release folder was edited by hand (above)"; fi
else
  refuse "Watchpost runs from a folder this script does not know: $FROM"
fi
for f in .env local data projects.json; do [ -e "$SHARED/$f" ] || refuse "$f is missing in the working folder"; done
# Private, in no repository: it stays in the working folder, and no release goes out without it.
[ -s "$SHARED/.bot-registry/bot-registry.yaml" ] || refuse "the bot registry is missing in the working folder"
[ "$(bots_kept)" -gt 0 ] || refuse "the bot registry in the working folder cannot be read"
# The PaperBot collection timer, where it is installed: this version's service reads its private values from a file. Without them
# PaperBot's collection view would stop without a word as soon as that service is used.
if [ -e "$UNITS/watchpost-paperbot-collection.service" ]; then
  for f in PAPERBOT_HOST BRAINIAC_DIR; do
    grep -qE "^$f=[^[:space:]]" "$PAPERBOT_ENV" 2>/dev/null ||
      refuse "$f is missing in $PAPERBOT_ENV, which the PaperBot collection timer needs; how to make it: deploy/line/README.md"
  done
fi
say "live is ${LIVE:0:8} from $FROM; ${SHA:0:8} may go out"
[ "$MODE" = release ] || exit 0

failed() { echo $(( $(cat "$FAILED" 2>/dev/null || echo 0) + 1 )) > "$FAILED"; echo "release: FAILED: $*" >&2; }
umask 077
stamp=$(date +%Y%m%d-%H%M%S)
R=$BASE/releases/$stamp-${SHA:0:8}
mkdir -p "$BASE/releases" "$BASE/agent-logs"

# 1. The folder. Tried with an empty project list and a private home, so the trial start touches no real task or data.
prepare() {
  local origin
  git clone -q --no-hardlinks --no-checkout . "$R" && git -C "$R" checkout -q --detach "$SHA" || return 1
  origin=$(git remote get-url origin 2>/dev/null || true)
  [ -z "$origin" ] || git -C "$R" remote set-url origin "$origin" || return 1
  (cd "$R" && nice -n 10 npm ci --omit=dev --prefer-offline --no-audit --no-fund --silent) || return 1
  echo '{"projects":[]}' > "$R/projects.json"
  (cd "$R" && env -u WATCHPOST_DIR -u WATCHPOST_FACTORY_HOME WATCHPOST_FACTORY_INBOX_WATCH=0 \
    node scripts/factory/watchpost-smoke.js "$R") || return 1
  for f in "${LINKS[@]}"; do
    [ -e "$SHARED/$f" ] || continue
    git -C "$R" ls-files -z -- "$f" | xargs -0r git -C "$R" update-index --skip-worktree || return 1
    rm -rf "${R:?}/$f" && ln -s "$SHARED/$f" "$R/$f" || return 1
  done
  rm -rf "${R:?}/agent-logs" && ln -s "$BASE/agent-logs" "$R/agent-logs" || return 1
  printf '/%s\n' "${LINKS[@]}" agent-logs node_modules .health-cache >> "$R/.git/info/exclude"
}
if ! prepare 9>&-; then
  rm -rf "$R"; failed "the new folder could not be made ready; Watchpost was not touched"; exit 1
fi

# 2. The data as it is now: settings, and every database the service writes (a consistent copy of each).
copy_data() {
  local B=$BASE/backups/$stamp
  mkdir -p "$B/dbs" || return 1
  cp -aL "$SHARED/.env" "$SHARED/projects.json" "$SHARED/local" "$SHARED/.bot-registry" "$B/" || return 1
  { find "$SHARED/data" -maxdepth 1 -name '*.db'
    jq -r '.projects[].root + "/.watchpost/db.sqlite"' "$SHARED/projects.json"
  } | sort -u | python3 -c '
import pathlib, sqlite3, sys, urllib.parse
out = pathlib.Path(sys.argv[1]); n = 0
for line in sys.stdin.read().splitlines():
    src = pathlib.Path(line)
    if not src.is_file(): continue
    a = sqlite3.connect("file:" + urllib.parse.quote(str(src)) + "?mode=ro", uri=True, timeout=30)
    b = sqlite3.connect(out / urllib.parse.quote(str(src), safe=""))
    a.backup(b)
    if b.execute("pragma quick_check").fetchone()[0] != "ok": sys.exit(f"bad copy of {src}")
    a.close(); b.close(); n += 1
print(f"release: {n} databases copied")' "$B/dbs"
}
if ! copy_data; then rm -rf "$R"; failed "the data could not be copied; Watchpost was not touched"; exit 1; fi

# Installing and copying took minutes: look again at what runs, its commit and its unsaved code, right before the switch.
if [ "$(bash "$PROBE" --where || true)" != "$now" ] || [ "$(git -C "$FROM" rev-parse HEAD)" != "$head" ] || [ -n "$(unsaved)" ]; then
  unsaved >&2; rm -rf "$R"; refuse "what runs now changed since the checks"
fi

# 3. Switch. From here on any way out that is not success goes back.
before=$(projects); [ "$before" -gt 0 ] || before=1
undo() {
  trap '' TERM INT HUP
  failed "$1"
  go_back "$PREVIOUS" 9>&- || { echo "release: could not go back; a person is needed" >&2; exit 3; }
  exit 1
}
trap 'undo "stopped halfway"' TERM INT HUP
echo "$PREVIOUS" > "$BASE/previous"
sleep 2   # the probe compares the process's start with the folder's history, and start times can be a second early
run_from "$R" 9>&- || undo "the service did not restart"
healthy "$SHA" "$before" || undo "${SHA:0:8} is not healthy"
[ "$(bots_shown)" -ge "$(bots_kept)" ] || undo "${SHA:0:8} does not show the bot registry"
trap - TERM INT HUP
rm -f "$FAILED"

# 4. Keep the last 5 folders and 10 copies; never one that is linked, can be gone back to, or that a process still runs in.
used=$(readlink /proc/[0-9]*/cwd 2>/dev/null | sort -u || true)
{ ls -1d "$BASE"/releases/*/ | sort -r | tail -n +6; ls -1d "$BASE"/backups/*/ | sort -r | tail -n +11; } | while read -r old; do
  old=${old%/}
  [ "$old" = "$R" ] || [ "$old" = "$PREVIOUS" ] || grep -qxF "$old" <<< "$used" || rm -rf "$old"
done
say "live is $SHA from $R"
