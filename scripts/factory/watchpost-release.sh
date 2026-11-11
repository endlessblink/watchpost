#!/usr/bin/env bash
# Watchpost release / rollback / health for the AI Work Factory.
#   watchpost-release.sh release SHA   put exactly SHA live (fast-forward only), restart, prove it answers
#   watchpost-release.sh rollback      undo the last release (new "undo" commits, history kept), restart, prove it answers
#   watchpost-release.sh health        exit 0 when the live Watchpost answers
# Where "live" is comes from the environment, so a proof can use a private copy:
#   WATCHPOST_LIVE_DIR      folder Watchpost runs from          (default ~/.watchpost)
#   WATCHPOST_LIVE_PORT     its port                            (default 6010)
#   WATCHPOST_LIVE_RESTART  command that restarts it            (default: systemctl --user restart watchpost.service)
#   WATCHPOST_SOURCE_REPO   where to fetch SHA from if missing  (optional)
set -euo pipefail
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
    SHA="${2:-${FACTORY_SHA:-${WATCHPOST_BUILD_SHA:-}}}"
    [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "release needs a full commit id" >&2; exit 2; }
    git cat-file -e "${SHA}^{commit}" 2>/dev/null || { [ -n "${WATCHPOST_SOURCE_REPO:-}" ] && git fetch -q "$WATCHPOST_SOURCE_REPO" "$SHA"; }
    PREV="$(git rev-parse HEAD)"
    if [ "$PREV" = "$SHA" ]; then echo "already live: $SHA"; exit 0; fi
    git merge-base --is-ancestor "$PREV" "$SHA" || { echo "refusing: $SHA does not build on the live $PREV" >&2; exit 3; }
    git merge --ff-only -q "$SHA"
    echo "$PREV $SHA $(date -Iseconds) released" >> "$LOG"
    restart_and_wait
    echo "live: $SHA"
    ;;
  rollback)
    [ -s "$LOG" ] || { echo "nothing to undo" >&2; exit 4; }
    read -r PREV SHA _ STATE < <(grep ' released$' "$LOG" | tail -1)
    [ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "refusing: newer changes are live on top of $SHA; a person must decide" >&2; exit 5; }
    git -c user.name="${GIT_AUTHOR_NAME:-Watchpost factory}" -c user.email="${GIT_AUTHOR_EMAIL:-factory@localhost}" \
      revert --no-edit "${PREV}..${SHA}" >/dev/null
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
