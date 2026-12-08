#!/bin/bash
# AI Work Factory: run a project's own release check list inside a built copy, so a change cannot pass the factory and
# then fail the project's release (8.12.2026 Desk: attempt 4 passed the factory, then release.sh stopped it on the ring
# check). Run from the copy's root:
#   bash factory-release-checks.sh [--script scripts/release.sh] [--repeat NAME=N]... [--jobs N]
# Reads every line of the release script that starts with `check NAME COMMAND...` and runs those commands with the
# project's own parallel runner (scripts/parallel_checks.py) when it has one, else one after another. Logs go to a
# throwaway folder. A check whose command names the live install (HOME_DIR) is about the moment of release and is
# skipped here: the release itself runs it. --repeat runs a check N times (a check that fails one time in three fails).
# Exit 0 only when every check passed.
set -euo pipefail
SCRIPT=scripts/release.sh; JOBS=4
declare -A REPEAT=()
while [ $# -gt 0 ]; do
  case "$1" in
    --script) SCRIPT="$2"; shift 2 ;;
    --repeat) REPEAT["${2%%=*}"]="${2#*=}"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -f "$SCRIPT" ] || { echo "no release script at $SCRIPT" >&2; exit 2; }
ROOT="$(pwd)"
PY="${FACTORY_PY:-$ROOT/.venv/bin/python}"
[ -x "$PY" ] || PY="$(command -v python3)"
LOGS="$(mktemp -d)"; SHA=factory
QUEUE="$LOGS/queue.jsonl"; : > "$QUEUE"
HOME_DIR="/nonexistent-factory-live-install"  # any check that names it is skipped
SKIPPED=()
check() {
  local name="$1"; shift
  local a; for a in "$@"; do if [[ "$a" == *"$HOME_DIR"* ]]; then SKIPPED+=("$name"); return 0; fi; done
  local n="${REPEAT[$name]:-1}" i label
  for ((i = 1; i <= n; i++)); do
    label="$name"; (( n > 1 )) && label="$name-$i"
    "$PY" -c 'import json, sys; print(json.dumps({"name": sys.argv[1], "cmd": sys.argv[2:]}))' "$label" "$@" >> "$QUEUE"
  done
}
# shellcheck disable=SC1090
source <(grep -E '^check [A-Za-z0-9_.-]+ ' "$SCRIPT")
COUNT=$(wc -l < "$QUEUE")
(( COUNT > 0 )) || { echo "the release script names no check" >&2; exit 2; }
echo "release checks: $COUNT run(s) from $SCRIPT${SKIPPED:+; skipped as release-moment only: ${SKIPPED[*]}}"
export DESK_TESTS=1
GUARD=""
if [ -f scripts/his_folder.py ]; then GUARD="$(mktemp)"; "$PY" scripts/his_folder.py take "$GUARD"; fi
STATUS=0
if [ -f scripts/parallel_checks.py ]; then
  "$PY" scripts/parallel_checks.py "$QUEUE" "$LOGS" "$SHA" "$JOBS" || STATUS=$?
else
  while IFS= read -r line; do
    name=$("$PY" -c 'import json,sys; print(json.loads(sys.argv[1])["name"])' "$line")
    mapfile -t cmd < <("$PY" -c 'import json,sys; print("\n".join(json.loads(sys.argv[1])["cmd"]))' "$line")
    if ! "${cmd[@]}" > "$LOGS/$SHA-$name.log" 2>&1; then tail -5 "$LOGS/$SHA-$name.log"; echo "check '$name' failed"; STATUS=1; break; fi
  done < "$QUEUE"
fi
if [ -n "$GUARD" ]; then "$PY" scripts/his_folder.py same "$GUARD" || STATUS=1; fi
if [ "$STATUS" = 0 ]; then echo "all $COUNT release check run(s) passed"; rm -rf "$LOGS"; else echo "release checks failed; logs kept in $LOGS"; fi
exit "$STATUS"
