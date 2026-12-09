#!/bin/bash
# Release one factory task's finished change to the live Desk through the Desk's own release path.
#   FACTORY_TASK=TASK-3 bash scripts/release-desk.sh <id of Noam's message approving this release>
# Stops at the first failure; nothing is released unless all of these hold:
#   1. the task's last run is "joined" in the factory (hidden check, Desk checks, walk, judge: all passed);
#   2. every commit between the live release (or where the run's line left it) and that run's head is either the task's own (from its runs' base..head)
#      or a factory settings commit (only .watchpost/ or .gitignore); anything else is an unknown change: STOP;
#   3. the task's whole checked change (settings left out) applies as one commit on top of the release that is live now;
#   4. the task's hidden checks pass again on that exact candidate;
#   5. the Desk's scripts/release.sh: every Desk check, then the pointer moves in one rename (the old release stays if
#      anything fails; rollback line at the top of release.sh). It restarts desk.service and pushes to the Desk's main.
# Paths can be pointed elsewhere for tests: DESK_REPO, DESK_PILOT, DESK_HOME, FACTORY_HOME.
set -euo pipefail
APPROVAL="${1:?give the id of the message in which Noam approves this release}"
TASK="${FACTORY_TASK:?set FACTORY_TASK, e.g. FACTORY_TASK=TASK-3}"
[[ "$TASK" =~ ^[A-Z]+-[0-9]+$ ]] || { echo "STOP: FACTORY_TASK '$TASK' is not a task id"; exit 1; }
W="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESK="${DESK_REPO:-/media/endlessblink/data/my-projects/ai-development/bots+automation/desk}"
P="${DESK_PILOT:-$DESK/.worktrees/factory-pilot}"
DESK_HOME="${DESK_HOME:-$HOME/.local/share/desk}"
HOME_F="${FACTORY_HOME:-$HOME/.local/share/watchpost-factory}"
[ -z "${FACTORY_HOME:-}" ] || export WATCHPOST_FACTORY_HOME="$FACTORY_HOME"
C="$HOME_F/desk/contracts/$TASK"
echo "release of $TASK approved by Noam's message $APPROVAL"
# The factory switch (Noam 09.12): only a Desk on enforce is released by the factory; in shadow or off it never is.
MODE="$(${FACTORY_MODE_READER:-node "$W/bin/watchpost-factory" mode desk} 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).mode||"shadow")}catch{console.log("shadow")}})')"
[[ "$MODE" == enforce ]] || { echo "STOP: the Desk is in $MODE mode: the factory does not release it"; exit 1; }

# 1 + the task's own commits (base..head of each of its runs that reached a head)
read -r STATUS HEAD < <(node -e '
const D=require(process.argv[1]+"/node_modules/better-sqlite3"); const d=new D(process.argv[2],{readonly:true});
const r=d.prepare("select status,head from runs where project=? and task=? order by id desc limit 1").get("desk",process.argv[3]);
console.log(r?r.status:"missing", r&&r.head?r.head:"-")' "$W" "$HOME_F/factory.sqlite" "$TASK")
[[ "$STATUS" == joined ]] || { echo "STOP: the last run of $TASK is $STATUS, not joined; nothing released"; exit 1; }
OWN=$(node -e '
const D=require(process.argv[1]+"/node_modules/better-sqlite3"); const d=new D(process.argv[2],{readonly:true});
const {execFileSync}=require("child_process");
for (const r of d.prepare("select base,head from runs where project=? and task=? and head is not null and base is not null").all("desk",process.argv[3]))
  try { console.log(execFileSync("git",["rev-list","--no-merges",r.base+".."+r.head],{cwd:process.argv[4],encoding:"utf8"}).trim()); } catch {}' \
  "$W" "$HOME_F/factory.sqlite" "$TASK" "$P" | sort -u)

LIVE=$(readlink "$DESK_HOME/current"); LIVE=${LIVE#releases/}
# The live release may have moved on since the task was built (another change released meanwhile): the task's change is
# then taken from where its line left live's, and applied on top of what is live now; release.sh runs every check on it.
FORK=$(git -C "$P" merge-base "$LIVE" "$HEAD") || { echo "STOP: the live release $LIVE shares no history with $HEAD; nothing released"; exit 1; }
PICK=()
while read -r c; do
  [[ -z "$c" ]] && continue
  if grep -qx "$c" <<<"$OWN"; then PICK+=("$c"); continue; fi
  other=$(git -C "$P" diff-tree --no-commit-id --name-only -r "$c" | grep -v -e '^\.watchpost/' -e '^\.gitignore$' || true)
  [[ -z "$other" ]] || { echo "STOP: $c is neither $TASK's own change nor factory settings ($other); nothing released"; exit 1; }
done < <(git -C "$P" rev-list --reverse --no-merges "$FORK..$HEAD")
(( ${#PICK[@]} )) || { echo "STOP: no change of $TASK between live and $HEAD; nothing released"; exit 1; }
echo "live $LIVE + ${#PICK[@]} commit(s) of $TASK: ${PICK[*]}"

# 3
TAG="$(echo "$TASK" | tr 'A-Z' 'a-z')-${HEAD:0:7}"
R="$DESK/.worktrees/factory-$TAG-release"
git -C "$DESK" worktree add -q -b "factory/$TAG-release" "$R" "$LIVE"
cd "$R"
# One commit with exactly the code the factory checked: the task's whole change from where its line left live, factory
# settings left out. (8.12.2026: picking the task's commits one by one conflicted where the factory had joined them.)
git -C "$P" diff --binary "$FORK" "$HEAD" -- . ':(exclude).watchpost' ':(exclude).gitignore' | git apply --3way --index
git -c user.name="$(git -C "$P" log -1 --format=%an "$HEAD")" -c user.email="$(git -C "$P" log -1 --format=%ae "$HEAD")" \
  commit -qm "$TASK: $(git -C "$P" log -1 --format=%s "$HEAD")" -m "Released from the factory's checked change ${HEAD:0:10}; its commits: ${PICK[*]}" -m "Approved by Noam's message $APPROVAL"

# 4
mapfile -t HIDDEN < <(node -e 'for (const f of require(process.argv[1]).hidden||[]) console.log(f)' "$C/contract.json")
mapfile -t DONE < <(node -e 'for (const d of require(process.argv[1]).done||[]) console.log(d.run)' "$C/contract.json")
for f in "${HIDDEN[@]}"; do mkdir -p "$(dirname "$f")"; cp "$C/hidden/$f" "$f"; done
[[ -e .venv || ! -d "$DESK_HOME/venv" ]] || ln -sfn "$DESK_HOME/venv" .venv
ok=1; for cmd in "${DONE[@]}"; do bash -c "$cmd" || { ok=0; break; }; done
for f in "${HIDDEN[@]}"; do rm -f "$f"; done; [[ -L .venv ]] && rm -f .venv
(( ok )) || { echo "STOP: a hidden check of $TASK fails on the live-based candidate; nothing released"; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { echo "STOP: the release copy is not clean"; exit 1; }

# 5 (reliability stage 1: the request's lease must still be valid right before the release; the release goes in the
# factory's release ledger)
if [ -n "${FACTORY_REQUEST:-}" ]; then
  ${FACTORY_CLI:-node "$W/bin/watchpost-factory"} lease-ok "$FACTORY_REQUEST" "${FACTORY_LEASE:-}" || { echo "STOP: ${FACTORY_REQUEST}'s lease is no longer valid; nothing released"; exit 1; }
fi
CAND="$(git rev-parse HEAD)"
bash scripts/release.sh
if [ "$(readlink "$DESK_HOME/current")" = "releases/${CAND:0:7}" ]; then
  ${FACTORY_CLI:-node "$W/bin/watchpost-factory"} ledger record desk "$CAND" --how "release-desk.sh (${FACTORY_REQUEST:-$TASK})" --who factory \
    ${FACTORY_REQUEST:+--req "$FACTORY_REQUEST"} ${FACTORY_LEASE:+--lease "$FACTORY_LEASE"} >/dev/null 2>&1 || echo "note: the release ledger could not be written"
fi
