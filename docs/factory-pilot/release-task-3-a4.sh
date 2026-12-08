#!/bin/bash
# PREPARED, NOT RUN. Release the new duplicate-message fix (Desk TASK-3, attempt 4, commits a411091 + 61773c7), which passed
# every factory check and joined the private copy on 8.12.2026, to the live Desk through the Desk's own release path.
# This is a different change from the one Noam approved for release on 8.12 (attempt 3), so it needs his own new OK:
#   bash docs/factory-pilot/release-task-3-a4.sh <id of Noam's message approving this release>
# Stops at the first failure; nothing is released unless all of these pass:
#   1. run 4 is "joined" in the factory (hidden check, Desk checks, walk failing on base and passing 3x, judge: all passed);
#   2. the two commits applied on top of the release that is live now (the live release is not on Desk main);
#   3. the hidden check again on that exact candidate;
#   4. scripts/release.sh: every Desk check, then the pointer moves in one rename (the old release stays if anything
#      fails; rollback line at the top of release.sh). It restarts desk.service and pushes the candidate to the Desk's
#      GitHub main.
set -euo pipefail
APPROVAL="${1:?give the id of the message in which Noam approves this release}"
echo "release approved by Noam's message $APPROVAL"
W=/media/endlessblink/data/my-projects/ai-development/devops/watchpost
DESK=/media/endlessblink/data/my-projects/ai-development/bots+automation/desk
FIX=(a4110917f213c6493b48884ae34aa244d2937716 61773c742783a061b62abe57a3772e061db4ec82)
HOME_F="$HOME/.local/share/watchpost-factory"

STATUS=$(node -e 'const D=require(process.argv[1]+"/node_modules/better-sqlite3");const d=new D(process.argv[2],{readonly:true});console.log(d.prepare("select status from runs where project=? and id=4").get("desk").status)' \
  "$W" "$HOME_F/factory.sqlite")
[[ "$STATUS" == joined ]] || { echo "STOP: run 4 is $STATUS, not joined; nothing released"; exit 1; }

LIVE=$(readlink "$HOME/.local/share/desk/current"); LIVE=${LIVE#releases/}
R="$DESK/.worktrees/factory-task-3-a4-release"
git -C "$DESK" worktree add -q -b factory/task-3-a4-release "$R" "$LIVE"
cd "$R"
git cherry-pick "${FIX[@]}"
cp "$HOME_F/desk/contracts/TASK-3/hidden/tests/chat_once_check.sh" "$HOME_F/desk/contracts/TASK-3/hidden/tests/chat_once_check.mjs" tests/
ln -sfn "$HOME/.local/share/desk/venv" .venv
if ! bash tests/chat_once_check.sh; then
  rm -f tests/chat_once_check.sh tests/chat_once_check.mjs .venv
  echo "STOP: the hidden check fails on the live-based candidate; nothing released"; exit 1
fi
rm -f tests/chat_once_check.sh tests/chat_once_check.mjs .venv
[[ -z "$(git status --porcelain)" ]] || { echo "STOP: the release copy is not clean"; exit 1; }
bash scripts/release.sh
