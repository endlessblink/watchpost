#!/bin/bash
# AI Work Factory: run a project's own release check list inside a built copy, so a change cannot pass the factory and
# then fail the project's release (8.12.2026 Desk: attempt 4 passed the factory, then release.sh stopped it on the ring
# check). Run from the copy's root:
#   bash factory-release-checks.sh [--script scripts/release.sh] [--repeat NAME=N]... [--jobs N]
# Reads every line of the release script that starts with `check NAME COMMAND...` and runs those commands N at a time
# (factory-release-checks-run.py): no stop at the first failure, and a failed check runs once more alone before it counts
# (a check repeated with --repeat gets no second chance: all its runs must pass). Logs go to a throwaway folder. A check whose command names the live install (HOME_DIR) is about the moment of release and is
# skipped here: the release itself runs it. --repeat runs a check N times (a check that fails one time in three fails).
# --swap NAME:FROM=TO runs check NAME with the word FROM replaced by TO (12.12.2026, the shadow learner: the Desk's gate
# --gate wants live model runs; replays run it as --playback, the saved answers with no model, and judge touched cases apart).
# --narrow REGEX --when 'GLOB GLOB' (12.12.2026, a Desk replay took 69 minutes on 119 checks): when FACTORY_CHANGED names a
# file listing the change's files, a check whose command matches REGEX (the slow browser checks) runs only when a changed
# file matches a glob, its own test file (same name, any ending) or the release script. Without FACTORY_CHANGED (the
# release itself) every check runs. FACTORY_ONLY=a,b runs only the named checks (the version before, for the failed ones).
# Exit 0 only when every check passed.
set -euo pipefail
SCRIPT=scripts/release.sh; JOBS=4; NARROW=""; WHEN=()
declare -A REPEAT=() SWAP=()
while [ $# -gt 0 ]; do
  case "$1" in
    --script) SCRIPT="$2"; shift 2 ;;
    --repeat) REPEAT["${2%%=*}"]="${2#*=}"; shift 2 ;;
    --swap) SWAP["${2%%:*}"]="${2#*:}"; shift 2 ;;
    --narrow) NARROW="$2"; shift 2 ;;
    --when) read -r -a _w <<< "$2"; WHEN+=("${_w[@]}"); shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -f "$SCRIPT" ] || { echo "no release script at $SCRIPT" >&2; exit 2; }
# A busy machine runs at most 2 checks at once (9.12.2026: factory checks and a release at once starved the machine).
LOAD="${FACTORY_LOAD:-$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)}"
if awk -v l="$LOAD" -v n="$(nproc 2>/dev/null || echo 1)" 'BEGIN { exit !(l > n / 2) }' && (( JOBS > 2 )); then
  echo "the machine is busy (load $LOAD): 2 checks at a time instead of $JOBS"; JOBS=2
fi
ROOT="$(pwd)"
PY="${FACTORY_PY:-$ROOT/.venv/bin/python}"
[ -x "$PY" ] || PY="$(command -v python3)"
LOGS="$(mktemp -d)"; SHA=factory
QUEUE="$LOGS/queue.jsonl"; : > "$QUEUE"
HOME_DIR="/nonexistent-factory-live-install"  # any check that names it is skipped
SKIPPED=(); SWAPPED=(); LEFT=()
CHANGED=()
if [ -n "$NARROW" ] && [ -n "${FACTORY_CHANGED:-}" ] && [ -f "$FACTORY_CHANGED" ]; then mapfile -t CHANGED < <(grep -v '^$' "$FACTORY_CHANGED"); fi
touches() {  # does the change touch this check? (its globs, its own test file, the release script)
  local f g a
  for f in "${CHANGED[@]}"; do
    [ "$f" = "$SCRIPT" ] && return 0
    for g in "${WHEN[@]}"; do [[ "$f" == $g ]] && return 0; done
    for a in "$@"; do [[ "$a" == */* && "$a" != -* ]] && [[ "$f" == "${a%.*}".* ]] && return 0; done
  done
  return 1
}
check() {
  local name="$1"; shift
  local a; for a in "$@"; do if [[ "$a" == *"$HOME_DIR"* ]]; then SKIPPED+=("$name"); return 0; fi; done
  if [ -n "${FACTORY_ONLY:-}" ] && [[ ",$FACTORY_ONLY," != *",$name,"* ]]; then LEFT+=("$name"); return 0; fi
  if [ -z "${FACTORY_ONLY:-}" ] && (( ${#CHANGED[@]} > 0 )) && [[ "$*" =~ $NARROW ]] && ! touches "$@"; then LEFT+=("$name"); return 0; fi
  if [ -n "${SWAP[$name]:-}" ]; then
    local from="${SWAP[$name]%%=*}" to="${SWAP[$name]#*=}" args=()
    for a in "$@"; do if [ "$a" = "$from" ]; then args+=("$to"); else args+=("$a"); fi; done
    set -- "${args[@]}"; SWAPPED+=("$name: $from -> $to")
  fi
  local n="${REPEAT[$name]:-1}" i label
  for ((i = 1; i <= n; i++)); do
    label="$name"; (( n > 1 )) && label="$name-$i"
    "$PY" -c 'import json, sys; print(json.dumps({"name": sys.argv[1], "strict": sys.argv[2] == "1", "cmd": sys.argv[3:]}))' "$label" "$(( n > 1 ? 1 : 0 ))" "$@" >> "$QUEUE"
  done
}
# shellcheck disable=SC1090
source <(grep -E '^check [A-Za-z0-9_.-]+ ' "$SCRIPT")
COUNT=$(wc -l < "$QUEUE")
(( COUNT > 0 )) || { echo "the release script names no check" >&2; exit 2; }
echo "release checks: $COUNT run(s) from $SCRIPT${SKIPPED:+; skipped as release-moment only: ${SKIPPED[*]}}${SWAPPED:+; swapped: ${SWAPPED[*]}}"
(( ${#LEFT[@]} > 0 )) && echo "left out, the change does not touch them: ${LEFT[*]}"
export DESK_TESTS=1
GUARD=""
if [ -f scripts/his_folder.py ]; then GUARD="$(mktemp)"; "$PY" scripts/his_folder.py take "$GUARD"; fi
STATUS=0
"$PY" "$(dirname "$0")/factory-release-checks-run.py" "$QUEUE" "$LOGS" "$JOBS" || STATUS=$?
if [ -n "$GUARD" ]; then "$PY" scripts/his_folder.py same "$GUARD" || STATUS=1; fi
if [ "$STATUS" = 0 ]; then echo "all $COUNT release check run(s) passed"; rm -rf "$LOGS"; else echo "release checks failed; logs kept in $LOGS"; fi
exit "$STATUS"
