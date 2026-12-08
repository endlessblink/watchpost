#!/bin/bash
# PREPARED, NOT RUN. Recheck the saved duplicate-message fix (Desk TASK-3, run 3, commit 48cf769) without rebuilding, and only
# if every check passes, release it to the live Desk through the Desk's own release path.
#   bash docs/factory-pilot/release-task-3.sh <id of Noam's message approving the recheck and the release>
# Stops at the first failure; nothing is released unless all of these pass:
#   1. the factory's recheck: hidden check, the Desk's quick and full checks, the browser walk on the real app (it must fail on
#      the code before the change and pass on the change, three times), then the judge; the change joins the private copy;
#   2. the change applied on top of the release that is live now (the live release is not on Desk main);
#   3. the hidden check again on that exact candidate;
#   4. scripts/release.sh: every Desk check, then the pointer moves in one rename (the old release stays if anything
#      fails; rollback line is at the top of release.sh). It restarts desk.service and pushes the candidate to the Desk's
#      GitHub main.
set -euo pipefail
APPROVAL="${1:?give the id of the message in which Noam approves this}"
W=/media/endlessblink/data/my-projects/ai-development/devops/watchpost
DESK=/media/endlessblink/data/my-projects/ai-development/bots+automation/desk
P="$DESK/.worktrees/factory-pilot"
FIX=48cf769f3d94074d6072502885ede2c2e483f50b
HOME_F="$HOME/.local/share/watchpost-factory"

cd "$W"
node bin/watchpost-factory recheck "$P" 3 --owner-approved "$APPROVAL" \
  --why "walk again with the fixed tester: real app only, fail-first baseline, voice part on"
# No builder can start (TASK-3 has used its attempts); a $0.01 builder is passed anyway as a guard.
B=$(mktemp)
node -e 'const s=require(process.argv[1]);const a=s.builder.argv;a[a.indexOf("--max-budget-usd")+1]="0.01";console.log(JSON.stringify(s.builder))' \
  "$P/.watchpost/factory.json" > "$B"
node bin/watchpost-factory run "$P" --release none --builder "$B"
rm -f "$B"
STATUS=$(node -e 'const D=require(process.argv[1]+"/node_modules/better-sqlite3");const d=new D(process.argv[2],{readonly:true});console.log(d.prepare("select status from runs where project=? and id=3").get("desk").status)' \
  "$W" "$HOME_F/factory.sqlite")
[[ "$STATUS" == joined ]] || { echo "STOP: the recheck did not pass (run 3 is $STATUS); nothing released"; exit 1; }

LIVE=$(readlink "$HOME/.local/share/desk/current"); LIVE=${LIVE#releases/}
R="$DESK/.worktrees/factory-task-3-release"
git -C "$DESK" worktree add -q -b factory/task-3-release "$R" "$LIVE"
cd "$R"
git cherry-pick "$FIX"
cp "$HOME_F/desk/contracts/TASK-3/hidden/tests/chat_once_check.sh" "$HOME_F/desk/contracts/TASK-3/hidden/tests/chat_once_check.mjs" tests/
ln -sfn "$HOME/.local/share/desk/venv" .venv
if ! bash tests/chat_once_check.sh; then
  rm -f tests/chat_once_check.sh tests/chat_once_check.mjs .venv
  echo "STOP: the hidden check fails on the live-based candidate; nothing released"; exit 1
fi
rm -f tests/chat_once_check.sh tests/chat_once_check.mjs .venv
[[ -z "$(git status --porcelain)" ]] || { echo "STOP: the release copy is not clean"; exit 1; }
bash scripts/release.sh
