#!/bin/bash
# Put a Watchpost version live on the VPS hub, check it, and go back by itself if it is not healthy.
#   deploy.sh REF        e.g. deploy.sh main  or  deploy.sh factory/vps-intake
#   deploy.sh --rollback go back to the release that was live before
# Releases: /opt/watchpost/releases/<sha>, live = /opt/watchpost/current. Factory state is in /var/lib/watchpost/factory.
set -euo pipefail
# WATCHPOST_*_DIR and WATCHPOST_REPO are for tests/unit/line-release.test.js only.
ROOT=${WATCHPOST_ROOT_DIR:-/opt/watchpost}; REPO=${WATCHPOST_REPO:-https://github.com/endlessblink/watchpost.git}
STATE=${WATCHPOST_STATE_DIR:-/var/lib/watchpost}; ETC=${WATCHPOST_ETC_DIR:-/etc/watchpost}; UNITS=${WATCHPOST_UNITS_DIR:-/etc/systemd/system}
mkdir -p "$ROOT/releases" "$STATE/factory" "$ETC"
# One deploy at a time (agent rule 2); a second one waits up to 10 minutes, then gives up.
exec 9>"$ROOT/.deploy.lock"; flock -w 600 9 || { echo "another deploy is running; not starting a second one"; exit 1; }
# What a switch would put aside: another live commit than the caller checked, code edited in the live folder, or edited units.
changed_by_hand() {
  local u; [ -n "$prev" ] || return 0
  [ -z "${WATCHPOST_EXPECT_LIVE:-}" ] || [ "$(git -c safe.directory='*' -C "$prev" rev-parse HEAD)" = "$WATCHPOST_EXPECT_LIVE" ] || echo "another commit is live: $prev"
  git -c safe.directory='*' -c core.fileMode=false -C "$prev" status --porcelain --ignored | { grep -vx '!! node_modules/' || true; }
  for u in "$prev"/deploy/vps/watchpost-*.service "$prev"/deploy/vps/watchpost-*.timer; do
    [ ! -e "$UNITS/${u##*/}" ] || cmp -s "$u" "$UNITS/${u##*/}" || echo "${u##*/}"; done
}

# By hand, a new version may only add to what is live. The Assembly Line has checked this itself and says which commit it saw.
if [ "${1:---rollback}" != --rollback ] && [ -z "${WATCHPOST_EXPECT_LIVE:-}" ] && [ -L "$ROOT/current" ]; then
  refuse() { echo "Refused, nothing was changed: $*. Open a pull request; the Assembly Line releases it."; exit 1; }
  prev=$(readlink -f "$ROOT/current"); look=$(mktemp -d); trap 'rm -rf "$look"' EXIT
  [ -e "$prev/.git" ] && was=$(git -c safe.directory='*' -C "$prev" rev-parse HEAD) || refuse "the server does not say which commit is live"
  git init -q --bare "$look" && git -C "$look" fetch -q --filter=tree:0 "$REPO" "$1" || refuse "$1 could not be fetched"
  set -- "$(git -C "$look" rev-parse FETCH_HEAD)"   # from here on exactly this commit, also when the branch moves
  git -C "$look" merge-base --is-ancestor "$was" "$1" 2>/dev/null || refuse "live ${was:0:8} is not part of ${1:0:8}"
  odd=$(changed_by_hand) || refuse "the live folder could not be compared"
  [ -z "$odd" ] || refuse "changed by hand on the server: $(echo $odd)"
  rm -rf "$look"; trap - EXIT
fi
chown -R endlessblink:endlessblink "$STATE"; chmod 700 "$STATE" "$STATE/factory" "$ETC"

# The hub runs on its own Node 24 (LTS) in /opt/watchpost/node; the system Node (20, past support) is left alone.
NODE_VERSION=${NODE_VERSION:-24}
if ! "$ROOT/node/bin/node" -v 2>/dev/null | grep -q "^v$NODE_VERSION\."; then
  arch=$(uname -m); case $arch in x86_64) arch=x64;; aarch64) arch=arm64;; esac
  base=https://nodejs.org/dist/latest-v$NODE_VERSION.x
  file=$(curl -fsS "$base/SHASUMS256.txt" | awk -v a="linux-$arch.tar.xz" '$2 ~ a"$" {print $2}')
  curl -fsSo "/tmp/$file" "$base/$file"
  (cd /tmp && curl -fsS "$base/SHASUMS256.txt" | grep " $file\$" | sha256sum -c -)
  rm -rf "$ROOT/node.new" && mkdir -p "$ROOT/node.new" && tar -xJf "/tmp/$file" -C "$ROOT/node.new" --strip-components=1
  rm -rf "$ROOT/node" && mv "$ROOT/node.new" "$ROOT/node" && rm -f "/tmp/$file"
fi
export PATH=$ROOT/node/bin:$PATH

# Healthy = the inbox answers AND the hub still looks right (Noam 21.12.2026): the main page is the old look with the
# icon rail, and the Projects list answers with at least one project. Either one missing rolls the release back.
looks_right() {
  curl -fsS -m 10 http://127.0.0.1:6011/ | grep -q 'class="rail"' || { echo "smoke: main page has no icon rail"; return 1; }
  curl -fsS -m 30 http://127.0.0.1:6011/api/projects/enriched \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const n=JSON.parse(s).length;console.log("smoke: "+n+" projects");process.exit(n>0?0:1)})' \
    || { echo "smoke: projects list is empty or fails"; return 1; }
}
# Every board and screen that answered on the version before the switch must still answer after it (24.12.2026: TermFleet's
# board would have stopped loading and the checks above would not have seen it). $WORKED is written just before the switch;
# what already failed then does not count. One address per line; a board counts only while it also has tasks.
SCREENS="/ /builds /factory /factory/floor /kanban/index.html /flow/index.html /controlroom/index.html /health/index.html /vps/index.html /bots/index.html /docs/index.html /skills/index.html /stats/index.html
/api/projects /api/builds /api/factory/board /api/factory/floor /api/bots /api/factory/inbox/monitor/how /api/board/how"
WORKED=""
works() {   # one address, asked twice before it counts as gone
  local body try; for try in 1 2; do
    if body=$(curl -fsS -m 30 "http://127.0.0.1:6011$1" 2>/dev/null | tr -d '\0'); then
      case $1 in /api/tasks/list*) grep -q '"tasks":\[{' <<< "$body" && return 0;; *) [ -n "$body" ] && return 0;; esac
    fi; sleep 2; done; return 1
}
export -f works
probe() { xargs -r -d '\n' -P 4 -I{} bash -o pipefail -c 'if works "$1"; then printf "%s\n" "$1"; fi' _ {}; }   # of the addresses on stdin, those that work
note_what_works() {   # a live version that is down has nothing to compare with, and must not stop its own repair
  local boards; boards=$(curl -fsS -m 60 http://127.0.0.1:6011/api/projects/enriched \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const p of JSON.parse(s))console.log("/api/tasks/list?project="+encodeURIComponent(p.name))})') \
    || { boards=""; echo "before the switch: the live version does not list its projects"; }
  WORKED=$(printf '%s\n' $SCREENS $boards | probe)
  echo "before the switch: $(grep -c . <<< "$WORKED") boards and screens work"
}
still_works() {
  [ -n "$WORKED" ] || return 0   # first install, --rollback by hand, or a live version that was down
  local now gone; now=$(probe <<< "$WORKED") || { echo "smoke: the boards could not be checked"; return 1; }
  gone=$(grep -vxFf <(printf '%s\n' "$now") <<< "$WORKED" || true)
  [ -z "$gone" ] || { echo "smoke: worked before the switch and not now:"; printf '%s\n' "$gone"; return 1; }
  echo "smoke: all $(grep -c . <<< "$WORKED") boards and screens that worked still work"
}
healthy() { for _ in $(seq 1 20); do curl -fsS -m 5 http://127.0.0.1:6011/api/factory/inbox/how >/dev/null 2>&1 && { looks_right && still_works; return; }; sleep 3; done; return 1; }
switch_to() { ln -sfn "$1" "$ROOT/current.new" && mv -Tf "$ROOT/current.new" "$ROOT/current"; systemctl restart watchpost-hub; }
# The systemd units belong to a release too: going back to an older release brings its own units back with it.
install_units() {
  install -m 644 "$1"/deploy/vps/watchpost-hub*.service "$1"/deploy/vps/watchpost-hub*.timer "$UNITS/"
  for u in "$1"/deploy/vps/watchpost-github-watch.service "$1"/deploy/vps/watchpost-github-watch.timer; do
    if [ -f "$u" ]; then install -m 644 "$u" "$UNITS/"; fi; done
  systemctl daemon-reload
}

if [ "${1:-}" = "--rollback" ]; then
  prev=$(cat "$ROOT/previous" 2>/dev/null) || { echo "no previous release"; exit 1; }
  cur=$(readlink -f "$ROOT/current"); install_units "$prev"; switch_to "$prev"; echo "$cur" > "$ROOT/previous"
  healthy && { echo "rolled back to $prev"; exit 0; } || { echo "rolled back to $prev but it is not healthy"; exit 1; }
fi

REF=${1:?usage: deploy.sh REF | --rollback}
tmp=$(mktemp -d "$ROOT/releases/.new-XXXX")
# REF may be a branch or a commit: fetch it by name, then check it out.
git -C "$tmp" init -q && git -C "$tmp" remote add origin "$REPO" && git -C "$tmp" fetch -q --depth 1 origin "$REF" && git -C "$tmp" checkout -q FETCH_HEAD
sha=$(git -C "$tmp" rev-parse --short=12 HEAD); dir="$ROOT/releases/$sha"
# Stop after 2 failed deploys of the same version (agent rule 3): a third needs Noam.
fails="$ROOT/.failed-$sha"; if [ "$(cat "$fails" 2>/dev/null || echo 0)" -ge 2 ]; then rm -rf "$tmp"; echo "$sha failed twice already; not trying a third time (tell Noam; rm $fails to allow it)"; exit 1; fi
failed() { echo $(( $(cat "$fails" 2>/dev/null || echo 0) + 1 )) > "$fails"; }
if [ -d "$dir" ]; then rm -rf "$tmp"; else mv "$tmp" "$dir"; fi
chmod 755 "$dir"   # mktemp made it 700; the hub runs as endlessblink and must read it
cd "$dir"
npm ci --no-audit --no-fund --silent
chmod -R a+rX "$dir"
# The inbox's own tests must pass on this machine before it goes live.
node node_modules/vitest/vitest.mjs run tests/unit/factory-inbox.test.js tests/unit/board-door.test.js tests/unit/factory-approvals.test.js tests/unit/factory-modes.test.js tests/unit/factory-floor.test.js tests/unit/factory-github-watch.test.js >/tmp/watchpost-deploy-tests.log 2>&1 \
  || { failed; echo "inbox or board-door tests failed, nothing changed (log: /tmp/watchpost-deploy-tests.log)"; exit 1; }
chmod +x deploy/vps/*.sh
prev=""; [ -L "$ROOT/current" ] && prev=$(readlink -f "$ROOT/current")   # empty on a first install
# A copy of the hub's databases just before the switch: going back brings the old code back, not old data.
if [ -n "$prev" ]; then
  # The new version's own backup.sh, so what it adds is already copied before its first release.
  sh deploy/vps/backup.sh || { failed; echo "the backup before the switch failed, nothing changed"; exit 1; }
  note_what_works
  # Last look, after the minutes of installing and testing.
  odd=$(changed_by_hand); [ -z "$odd" ] || { printf '%s\n' "$odd"; echo "the live version changed since the checks (above), nothing switched; put it on main first"; exit 1; }
fi
install_units "$dir"
go_live() {   # any step that fails here means going back, never stopping halfway
  switch_to "$dir" \
    && systemctl enable -q watchpost-hub watchpost-hub-check.timer watchpost-hub-backup.timer watchpost-hub-health.timer watchpost-hub-weekly-scan.timer \
    && systemctl start watchpost-hub-check.timer watchpost-hub-backup.timer watchpost-hub-health.timer watchpost-hub-weekly-scan.timer || return 1
  # The GitHub watcher runs only once its config exists (Noam turns it on; the unit checks the file again each run).
  if [ -f "$STATE/github-watch.json" ]; then systemctl enable -q --now watchpost-github-watch.timer || return 1; fi
  healthy
}
if go_live; then
  [ -n "$prev" ] && [ "$prev" != "$dir" ] && echo "$prev" > "$ROOT/previous"
  for old in $(ls -1dt "$ROOT"/releases/*/ | tail -n +6); do   # keep the 5 newest releases, never live or previous
    old=${old%/}; [ "$old" = "$dir" ] || [ "$old" = "$(cat "$ROOT/previous" 2>/dev/null)" ] || rm -rf "$old"; done
  rm -f "$fails"; echo "live: $sha"
else
  failed; echo "new release $sha is not healthy"; journalctl -u watchpost-hub -n 30 --no-pager || true
  if [ -n "$prev" ]; then
    install_units "$prev"; switch_to "$prev" || true
    if healthy; then echo "went back to $prev, healthy"; else echo "WENT BACK to $prev BUT IT IS NOT HEALTHY EITHER"; fi
  fi
  exit 1
fi
