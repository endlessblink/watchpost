#!/bin/bash
# Release Watchpost itself (it runs from this folder; a release = checks on the saved head, then a restart of
# watchpost.service and a health check), and the factory's release step (release SHA | rollback | health). The 5 repo guards (Noam 09.12.2026):
#   1. one release at a time: a second one stops at once ("another release is running");
#   2. at most 2 failed releases of the same version: the third stops and says why; a new commit starts again;
#   3. heavy checks one at a time on the machine (the factory's heavy lock), at low priority;
#   4/5. confirming a bug's symptom and registering the task are agent rules (CLAUDE.md), not this script's.
# The factory switch is read first: with the project on enforce, the factory releases it, not an agent.
# Paths and commands can be pointed elsewhere for tests: WATCHPOST_RELEASE_STATE, WATCHPOST_RELEASE_CHECK,
# WATCHPOST_RELEASE_RESTART, WATCHPOST_RELEASE_HEALTH, FACTORY_MODE_READER, FACTORY_HOME.
set -euo pipefail
STATE="${WATCHPOST_RELEASE_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/watchpost-release}"
mkdir -p "$STATE"
guard_lock() { exec 9>"$STATE/release.lock"; flock -n 9 || { echo "STOP: another Watchpost release is running; wait for it" >&2; exit 75; }; }
guard_failures() {
  local n; n="$(cat "$STATE/failed-$1" 2>/dev/null || echo 0)"
  if (( n >= 2 )); then echo "STOP: version ${1:0:10} already failed to release $n times. Do not try a third time: tell Noam in one line what failed and why, and wait." >&2; exit 1; fi
}
# Once the PC's Watchpost runs from a release folder (deploy/line/watchpost-pc.sh), a restart no longer ships this folder:
# a release by hand would say "released" and change nothing. Test runs bring their own restart command.
RELEASE_FOLDER="${WATCHPOST_PC_DROPIN:-$HOME/.config/systemd/user/watchpost.service.d/zz-release-folder.conf}"
if [ -z "${WATCHPOST_RELEASE_RESTART:-}${WATCHPOST_LIVE_RESTART:-}" ] && [ "${1:-}" != health ] && [ -e "$RELEASE_FOLDER" ]; then
  echo "STOP: Watchpost no longer runs from this folder. Open a pull request; Assembly Line releases it" >&2; exit 1
fi
# Reliability stage 1 (Noam 09.12.2026): a release made for a request checks, right before its irreversible step, that
# the request's lease is still valid on the hub (FACTORY_REQUEST + FACTORY_LEASE); a hand release (no request) is
# allowed outside enforce and goes in the release ledger as "hand". Every release is recorded in the ledger. No retry
# here: a release fails fast with its reason; only the factory retries.
WF="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The factory store the ledger lives in: FACTORY_HOME (as for the heavy lock) when set.
[ -z "${FACTORY_HOME:-}" ] || export WATCHPOST_FACTORY_HOME="$FACTORY_HOME"
FACTORY_CLI="${FACTORY_CLI:-node $WF/bin/watchpost-factory}"
lease_guard() {
  [ -n "${FACTORY_REQUEST:-}" ] || return 0
  $FACTORY_CLI lease-ok "$FACTORY_REQUEST" "${FACTORY_LEASE:-}" || { echo "STOP: ${FACTORY_REQUEST}'s lease ${FACTORY_LEASE:-(none)} is no longer valid; nothing released" >&2; exit 1; }
}
release_how() { if [ -n "${FACTORY_REQUEST:-}" ]; then echo "$1 ($FACTORY_REQUEST)"; else echo "$1 (hand)"; fi; }
release_who() { echo "${FACTORY_WHO:-${CLAUDECODE:+claude code agent}}"; }
ledger_record() { # sha how
  $FACTORY_CLI ledger record watchpost "$1" --how "$2" --who "$(release_who)" ${FACTORY_REQUEST:+--req "$FACTORY_REQUEST"} ${FACTORY_LEASE:+--lease "$FACTORY_LEASE"} >/dev/null 2>&1 \
    || echo "note: the release ledger could not be written; the release itself stands" >&2
}
count_failure() { local n; n="$(cat "$STATE/failed-$1" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$STATE/failed-$1"; echo "$2" >> "$STATE/last-failure-$1"; }

# The factory's release step (release SHA | rollback | health; .watchpost/factory.json), with the same guards.
# Merged from scripts/factory/watchpost-release.sh (11.11.2026 proof), which now only hands over to this script.
if [[ "${1:-}" =~ ^(release|rollback|health)$ ]]; then
  LIVE="${WATCHPOST_LIVE_DIR:-$HOME/.watchpost}"
  PORT="${WATCHPOST_LIVE_PORT:-6010}"
  RESTART="${WATCHPOST_LIVE_RESTART:-systemctl --user restart watchpost.service}"
  cd "$LIVE"
  LOG="$(git rev-parse --absolute-git-dir)/factory-releases"

  health() {
    local body
    body="$(curl -fsS -m 5 "http://127.0.0.1:${PORT}/api/status" 2>/dev/null)" || return 1
    [[ "$body" == *'"running":true'* ]] || return 1
    curl -fsS -m 5 "http://127.0.0.1:${PORT}/api/next-id" >/dev/null 2>&1
  }
  restart_and_wait() {
    bash -c "$RESTART"
    for _ in $(seq 1 60); do sleep 0.5; health && return 0; done
    echo "Watchpost did not answer on port ${PORT} after restart" >&2
    return 1
  }

  case "${1:-}" in
    release)
      guard_lock
      SHA="${2:-${FACTORY_SHA:-${WATCHPOST_BUILD_SHA:-}}}"
      [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "release needs a full commit id" >&2; exit 2; }
      guard_failures "$SHA"
      git cat-file -e "${SHA}^{commit}" 2>/dev/null || { [ -n "${WATCHPOST_SOURCE_REPO:-}" ] && git fetch -q "$WATCHPOST_SOURCE_REPO" "$SHA"; }
      # What is running is what was last released (the folder may already hold newer saved code).
      LIVE_SHA="$( (grep -E ' (released|undo)$' "$LOG" 2>/dev/null || true) | tail -1 | cut -d' ' -f2)"
      [ -n "$LIVE_SHA" ] || LIVE_SHA="$(git rev-parse "${SHA}^" 2>/dev/null || true)"
      if [ "$LIVE_SHA" = "$SHA" ]; then echo "already live: $SHA"; exit 0; fi
      if [ -n "$LIVE_SHA" ] && ! git merge-base --is-ancestor "$LIVE_SHA" "$SHA"; then echo "refusing: $SHA does not build on the live $LIVE_SHA" >&2; exit 3; fi
      lease_guard
      HEAD_SHA="$(git rev-parse HEAD)"
      if [ "$HEAD_SHA" != "$SHA" ]; then
        if git merge-base --is-ancestor "$HEAD_SHA" "$SHA"; then git merge --ff-only -q "$SHA"
        else echo "busy: the live folder already holds newer saved changes than $SHA; they go live with their own release" >&2; exit 75; fi
      fi
      echo "$LIVE_SHA $SHA $(date -Iseconds) released" >> "$LOG"
      restart_and_wait || { count_failure "$SHA" "did not answer after the restart"; exit 1; }
      rm -f "$STATE/failed-$SHA"
      ledger_record "$SHA" "$(release_how 'factory release step')"
      echo "live: $SHA"
      ;;
    rollback)
      guard_lock
      [ -s "$LOG" ] || { echo "nothing to undo" >&2; exit 4; }
      read -r PREV SHA _ _st < <(grep ' released$' "$LOG" | tail -1)
      [ -n "${SHA:-}" ] || { echo "nothing to undo" >&2; exit 4; }
      git merge-base --is-ancestor "$SHA" HEAD || { echo "refusing: the released $SHA is no longer in the live folder; a person must decide" >&2; exit 5; }
      # Other work saved on top of the release (common: several agents save to the same main line) stays; only the
      # released change is undone. If undoing it clashes with that newer work, nothing changes and a person decides.
      [ "$(git rev-parse HEAD)" = "$SHA" ] || echo "newer changes are saved on top of $SHA; undoing only the released change"
      RANGE="${PREV:+${PREV}..}${SHA}"; [ -n "$PREV" ] || RANGE="${SHA}^..${SHA}"
      if ! git -c user.name="${GIT_AUTHOR_NAME:-Watchpost factory}" -c user.email="${GIT_AUTHOR_EMAIL:-factory@localhost}" \
        revert --no-edit "$RANGE" >/dev/null 2>&1; then
        git revert --abort >/dev/null 2>&1 || true
        echo "refusing: undoing $SHA clashes with newer changes saved on top of it; a person must decide" >&2; exit 5
      fi
      sed -i "s/^${PREV} ${SHA} \(.*\) released$/${PREV} ${SHA} \1 undone/" "$LOG"
      echo "$SHA $(git rev-parse HEAD) $(date -Iseconds) undo" >> "$LOG"
      restart_and_wait
      echo "undone: $SHA (now live: $(git rev-parse HEAD))"
      ;;
    health)
      health && echo "healthy" || { echo "unhealthy: Watchpost on port ${PORT} does not answer"; exit 1; }
      ;;
    *) echo "usage: $0 release SHA | rollback | health" >&2; exit 2 ;;
  esac
  exit 0
fi

# An agent's release of what is in the working folder (Watchpost runs straight from it).
#   release-watchpost.sh [--symptom TEST_FILE] [--not-a-bug-fix "why"]
# Trial (Noam 12.12.2026), two problems only:
#   regressions: the checks run on exactly the code that will start, and that code must not change before the restart;
#     a bug fix ships only with a symptom test that fails on the live version and passes on the new one (--symptom);
#   lost work: every working folder's unsaved changes are snapshotted before anything runs (scripts/trial/snapshot.sh).
# Each step writes to the trial log (scripts/trial/report.js gives the week's answer).
W="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$W"
. "$W/scripts/trial/lib.sh"
SYMPTOM="${WATCHPOST_SYMPTOM_TEST:-}"; NOT_A_FIX="${WATCHPOST_NOT_A_FIX:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --symptom) SYMPTOM="${2:?--symptom needs a test file}"; shift 2 ;;
    --not-a-bug-fix) NOT_A_FIX="${2:?--not-a-bug-fix needs a reason}"; shift 2 ;;
    *) echo "usage: $0 [--symptom TEST_FILE] [--not-a-bug-fix \"why\"]" >&2; exit 2 ;;
  esac
done
SNAPSHOT="${WATCHPOST_TRIAL_SNAPSHOT:-bash $W/scripts/trial/snapshot.sh snap $W release}"
# Test runs never snapshot the real folder unless they ask to.
[ -z "${VITEST:-}" ] || [ -n "${WATCHPOST_TRIAL_SNAPSHOT:-}" ] || SNAPSHOT=true
CODE_TREE="${WATCHPOST_TRIAL_TREE:-bash $W/scripts/trial/snapshot.sh tree $W}"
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

# Already live (what runs now is this commit): nothing to do, nothing runs again.
if [ "$($FACTORY_CLI ledger live watchpost 2>/dev/null)" = "$SHA" ]; then echo "already live: ${SHA:0:10}"; exit 0; fi
echo "release of ${SHA:0:10} (attempt $((N + 1)) of 2)"
# Lost work: keep a copy of every unsaved change before anything runs.
bash -c "$SNAPSHOT" >/dev/null 2>&1 || echo "note: the snapshot of unsaved work failed; the release goes on"
# The version live now (the ledger), else the commit before this one: a bug fix is proved against it.
LIVE_NOW="$($FACTORY_CLI ledger live watchpost 2>/dev/null || true)"
[[ "$LIVE_NOW" =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "${LIVE_NOW}^{commit}" 2>/dev/null || LIVE_NOW="$(git rev-parse -q --verify "${SHA}^" || true)"
# Test runs do not depend on the words of the repo's own latest commit unless they name the words.
[ -z "${VITEST:-}" ] || [ -n "${WATCHPOST_RELEASE_SUBJECTS+x}" ] || WATCHPOST_RELEASE_SUBJECTS=""
SUBJECTS="$(if [ -n "${WATCHPOST_RELEASE_SUBJECTS+x}" ]; then printf '%s' "$WATCHPOST_RELEASE_SUBJECTS"; elif [ -n "$LIVE_NOW" ]; then git log --format=%s "$LIVE_NOW..$SHA"; else git log -1 --format=%s; fi)"
if [ -z "$SYMPTOM" ] && [ -z "$NOT_A_FIX" ] && printf '%s' "$SUBJECTS" | grep -qiE '(^|[^a-z])(fix|fixes|fixed|hotfix|bug|bugs|regression|broken)([^a-z]|$)|תיקון|באג|תקלה'; then
  trial_log stopped-no-symptom sha "${SHA:0:10}" subjects "$(printf '%s' "$SUBJECTS" | head -3 | tr '\n' '|')"
  echo "STOP (not counted as a failure): this release fixes a bug. Add a test that shows what Noam saw, in his words, and release with"
  echo "  scripts/release-watchpost.sh --symptom tests/unit/<that test>.test.js"
  echo "The test must fail on the live version and pass on yours. If this is not a bug fix: --not-a-bug-fix \"why\"."
  exit 1
fi
[ -z "$NOT_A_FIX" ] || trial_log not-a-fix sha "${SHA:0:10}" why "$NOT_A_FIX"
# Heavy: one at a time on the whole machine (the factory's lock), low CPU and disk priority.
LOW=(nice -n 10); command -v ionice >/dev/null && LOW+=(ionice -c3)
TREE_BEFORE="$(bash -c "$CODE_TREE" 2>/dev/null || true)"
# The checks' output is kept, so a failure names the test (and a test that fails only sometimes can be told apart).
CHECK_LOG="$STATE/checks-${SHA:0:10}-$((N + 1)).log"
if ! flock -w 1800 "$HOME_F/heavy.lock" "${LOW[@]}" bash -c "$CHECK" >"$CHECK_LOG" 2>&1; then
  tail -n 40 "$CHECK_LOG"
  FAILED_TESTS="$( (grep -E '(FAIL|×|✗) ' "$CHECK_LOG" 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' | sort -u | head -5 | tr '\n' '|') || true)"
  echo "check output kept in $CHECK_LOG"
  trial_log stopped-tests sha "${SHA:0:10}" why "${FAILED_TESTS:-checks failed or the machine stayed busy}" log "$CHECK_LOG"
  fail "checks failed (or the machine stayed busy for 30 minutes)"
fi
tail -n 4 "$CHECK_LOG"
if [ -n "$SYMPTOM" ]; then
  SYMPTOM_CHECK="${WATCHPOST_SYMPTOM_CHECK:-bash $W/scripts/trial/symptom-check.sh $W $LIVE_NOW}"
  if OUT="$(flock -w 1800 "$HOME_F/heavy.lock" "${LOW[@]}" bash -c "$SYMPTOM_CHECK \"\$1\"" _ "$SYMPTOM" 2>&1)"; then
    echo "$OUT" | tail -1; trial_log symptom-proved sha "${SHA:0:10}" test "$SYMPTOM"
  else
    echo "$OUT" | tail -15; trial_log stopped-symptom sha "${SHA:0:10}" test "$SYMPTOM" why "$(echo "$OUT" | head -1)"
    fail "symptom check: $(echo "$OUT" | head -1)"
  fi
fi
TREE_AFTER="$(bash -c "$CODE_TREE" 2>/dev/null || true)"
if [ "$TREE_BEFORE" != "$TREE_AFTER" ]; then
  trial_log stopped-changed sha "${SHA:0:10}"
  echo "STOP (not counted as a failure): code in the working folder changed while the checks ran, so what would start is not what was tested. Run the release again."
  exit 1
fi
lease_guard
[ -z "$TREE_AFTER" ] || echo "$TREE_AFTER" > "$STATE/tested-tree"
bash -c "$RESTART" || fail "restart failed"
for i in 1 2 3 4 5 6; do bash -c "$HEALTH" && { echo "released ${SHA:0:10}: Watchpost is up"; rm -f "$FAILS"; trial_log released sha "${SHA:0:10}" symptom "${SYMPTOM:-none}"; echo "$SHA $(date -Iseconds) $(release_how release-watchpost.sh | tr ' ' '_') $(release_who)" >> "$STATE/released"; ledger_record "$SHA" "$(release_how release-watchpost.sh)"; exit 0; }; sleep "${WATCHPOST_RELEASE_HEALTH_WAIT:-5}"; done
fail "Watchpost did not answer after the restart"
