#!/bin/bash
# Prove a bug is gone (trial, Noam 12.12.2026): the test that shows what Noam saw must FAIL on the version that is
# live now and PASS on the new one. A test that passes on both proves nothing; one that fails on the new one means the
# bug is still there. The old version is checked out in a throw-away folder; the repo's own folder is not touched.
#   symptom-check.sh REPO OLD_SHA TEST_FILE      (TEST_FILE relative to REPO)
# SYMPTOM_RUNNER runs one test file (default: npx vitest run).
set -uo pipefail
REPO="${1:?REPO}"; OLD="${2:?OLD_SHA}"; TEST="${3:?TEST_FILE}"
RUNNER="${SYMPTOM_RUNNER:-npx vitest run}"
cd "$REPO" || exit 2
[ -f "$TEST" ] || { echo "symptom test not found: $TEST"; exit 1; }
git cat-file -e "${OLD}^{commit}" 2>/dev/null || { echo "the live version $OLD is not in this repo"; exit 1; }

$RUNNER "$TEST" >/tmp/symptom-new.$$ 2>&1 || { echo "the symptom test fails on the new version: the bug is not gone"; tail -15 /tmp/symptom-new.$$; rm -f /tmp/symptom-new.$$; exit 1; }
rm -f /tmp/symptom-new.$$

TMP="$(mktemp -d)"; OLDDIR="$TMP/old"
cleanup() { git -C "$REPO" worktree remove --force "$OLDDIR" >/dev/null 2>&1; rm -rf "$TMP"; git -C "$REPO" worktree prune >/dev/null 2>&1; }
trap cleanup EXIT
git -C "$REPO" worktree add -q --detach "$OLDDIR" "$OLD" >/dev/null 2>&1 || { echo "could not check out the live version $OLD"; exit 1; }
[ -e "$REPO/node_modules" ] && [ ! -e "$OLDDIR/node_modules" ] && ln -s "$REPO/node_modules" "$OLDDIR/node_modules"
mkdir -p "$OLDDIR/$(dirname "$TEST")"; cp "$TEST" "$OLDDIR/$TEST"
if (cd "$OLDDIR" && $RUNNER "$TEST" >/dev/null 2>&1); then
  echo "the symptom test also passes on the live version ${OLD:0:10}: it does not show the bug, so it proves nothing"
  exit 1
fi
echo "proved: the symptom test fails on the live version ${OLD:0:10} and passes on the new one"
