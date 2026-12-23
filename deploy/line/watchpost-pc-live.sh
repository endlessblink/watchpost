#!/bin/bash
# Which commit does the Watchpost on this PC run? Prints the full sha, or nothing and exit 1. Reads only.
#   watchpost-pc-live.sh [--where]     --where: "<sha> <folder>"
# It asks the running process: the commit its folder was on when the process started. A merge into the folder afterwards,
# or a `current` link that moved without a restart, is not what runs.
set -euo pipefail
export LC_ALL=C
fail() { echo "live: $*" >&2; exit 1; }
PROC=${WATCHPOST_PC_PROC:-/proc}
pid=$(systemctl --user show -p MainPID --value watchpost.service) || fail "the service could not be read"
[ "${pid:-0}" -gt 0 ] || fail "Watchpost is not running"
cwd=$(readlink "$PROC/$pid/cwd") || fail "its folder could not be read"
started=$(date -d "$(ps -o lstart= -p "$pid")" +%s) || fail "its start time could not be read"
curl -fsS -m 10 "http://127.0.0.1:${WATCHPOST_PC_PORT:-6010}/api/status" 2>/dev/null | grep -q '"running":true' || fail "it does not answer"
# the whole log is read (no early exit), so that git is never cut off
sha=$(git -C "$cwd" log -g --date=unix --format='%gd %H' HEAD | sed -n 's/^HEAD@{\([0-9]*\)} /\1 /p' |
  awk -v t="$started" '!f && $1 <= t { f = $2 } END { print f }') || fail "no git history in $cwd"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail "$cwd does not say which commit it was on when Watchpost started"
if [ "${1:-}" = --where ]; then echo "$sha $cwd"; else echo "$sha"; fi
