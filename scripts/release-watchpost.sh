#!/bin/bash
# Release Watchpost itself (it runs from this folder; a release = checks on the saved head, then a restart of
# watchpost.service and a health check). The 5 repo guards (Noam 09.12.2026):
#   1. one release at a time: a second one stops at once ("another release is running");
#   2. at most 2 failed releases of the same version: the third stops and says why; a new commit starts again;
#   3. heavy checks one at a time on the machine (the factory's heavy lock), at low priority;
#   4/5. confirming a bug's symptom and registering the task are agent rules (CLAUDE.md), not this script's.
# The factory switch is read first: with the project on enforce, the factory releases it, not an agent.
# Paths and commands can be pointed elsewhere for tests: WATCHPOST_RELEASE_STATE, WATCHPOST_RELEASE_CHECK,
# WATCHPOST_RELEASE_RESTART, WATCHPOST_RELEASE_HEALTH, FACTORY_MODE_READER, FACTORY_HOME.
set -euo pipefail
W="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$W"
STATE="${WATCHPOST_RELEASE_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/watchpost-release}"
HOME_F="${FACTORY_HOME:-$HOME/.local/share/watchpost-factory}"
mkdir -p "$STATE" "$HOME_F"
CHECK="${WATCHPOST_RELEASE_CHECK:-npx vitest run tests/unit}"
RESTART="${WATCHPOST_RELEASE_RESTART:-systemctl --user restart watchpost.service}"
HEALTH="${WATCHPOST_RELEASE_HEALTH:-curl -sf -m 10 http://127.0.0.1:6010/api/status >/dev/null}"

MODE="$(${FACTORY_MODE_READER:-node "$W/bin/watchpost-factory" mode watchpost} 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).mode||"shadow")}catch{console.log("shadow")}})')"
if [[ "$MODE" == enforce ]]; then echo "STOP: watchpost is on enforce: hand this to the factory (POST /api/factory/inbox), do not release it yourself"; exit 1; fi

exec 9>"$STATE/release.lock"
flock -n 9 || { echo "STOP: another Watchpost release is running; wait for it"; exit 1; }

[[ -z "$(git status --porcelain --untracked-files=no)" ]] || echo "note: uncommitted changes are not part of this release's checks"
SHA="$(git rev-parse HEAD)"
FAILS="$STATE/failed-$SHA"
N="$(cat "$FAILS" 2>/dev/null || echo 0)"
if (( N >= 2 )); then
  echo "STOP: version ${SHA:0:10} already failed to release $N times (last: $(tail -n1 "$STATE/last-failure-$SHA" 2>/dev/null || echo unknown)). Do not try a third time: tell Noam in one line what failed and why, and wait."
  exit 1
fi
fail() { echo $((N + 1)) > "$FAILS"; echo "$1" >> "$STATE/last-failure-$SHA"; echo "FAILED ($((N + 1))/2) for ${SHA:0:10}: $1"; exit 1; }

echo "release of ${SHA:0:10} (attempt $((N + 1)) of 2)"
# Heavy: one at a time on the whole machine (the factory's lock), low CPU and disk priority.
LOW=(nice -n 10); command -v ionice >/dev/null && LOW+=(ionice -c3)
flock -w 1800 "$HOME_F/heavy.lock" "${LOW[@]}" bash -c "$CHECK" || fail "checks failed (or the machine stayed busy for 30 minutes)"
bash -c "$RESTART" || fail "restart failed"
for i in 1 2 3 4 5 6; do bash -c "$HEALTH" && { echo "released ${SHA:0:10}: Watchpost is up"; rm -f "$FAILS"; exit 0; }; sleep "${WATCHPOST_RELEASE_HEALTH_WAIT:-5}"; done
fail "Watchpost did not answer after the restart"
