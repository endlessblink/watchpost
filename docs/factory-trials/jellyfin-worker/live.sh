#!/usr/bin/env bash
# Jellyfin worker, factory trial: how its status page goes live, is undone, is checked. This is the owner's part of
# onboarding; the trial adds it to a private clone only (ops/factory/live.sh). "Live" here is the status page
# started from the clone with private, empty folders and no real keys: it can never see the real downloads,
# library, Jellyfin or subtitle accounts.
#   live.sh release SHA | rollback | health | smoke
# Environment: JF_TRIAL_HOME (private home and media folders), JF_LIVE_PORT (status page port).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
HOMEDIR="${JF_TRIAL_HOME:?JF_TRIAL_HOME is required}"
LOG="$(git rev-parse --absolute-git-dir)/factory-releases"

start() { # port pidfile
  mkdir -p "$HOMEDIR/media/downloads" "$HOMEDIR/media/shows" "$HOMEDIR/media/movies" "$HOMEDIR/home"
  env -i PATH=/usr/bin:/bin HOME="$HOMEDIR/home" PYTHONPATH="$PWD" JELLYFIN_IMPORTER_CONFIG=/nonexistent \
    JELLYFIN_IMPORTER_STATE="$HOMEDIR/home/state" TMDB_API_KEY=trial-no-network \
    DOWNLOADS_DIR="$HOMEDIR/media/downloads" SHOWS_DIR="$HOMEDIR/media/shows" MOVIES_DIR="$HOMEDIR/media/movies" \
    STATUS_ENABLED=true STATUS_PORT="$1" \
    setsid .venv/bin/python -c 'import sys; from jellyfin_importer.cli import main; sys.exit(main(["serve"]))' \
    >> "$HOMEDIR/serve.log" 2>&1 < /dev/null &
  echo $! > "$2"
}
stop() { [ -f "$1" ] && kill -- -"$(cat "$1")" 2>/dev/null || true; sleep 0.3; }
answers() { curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$1/" 2>/dev/null; }
wait_up() { for _ in $(seq 1 40); do sleep 0.25; answers "$1" && return 0; done; return 1; }

case "${1:-}" in
  release)
    SHA="${2:?release needs a commit}"
    LIVE_SHA="$( (grep -E ' (released|undo)$' "$LOG" 2>/dev/null || true) | tail -1 | cut -d' ' -f2)"
    [ "$LIVE_SHA" = "$SHA" ] && { echo "already live"; exit 0; }
    [ "$(git rev-parse HEAD)" = "$SHA" ] || git merge --ff-only -q "$SHA" || { echo "busy: newer saved changes" >&2; exit 75; }
    echo "${LIVE_SHA:-none} $SHA $(date -Iseconds) released" >> "$LOG"
    stop "$HOMEDIR/live.pid"; start "${JF_LIVE_PORT:?}" "$HOMEDIR/live.pid"; wait_up "$JF_LIVE_PORT"; echo "live: $SHA" ;;
  rollback)
    read -r PREV SHA _ _ < <(grep ' released$' "$LOG" | tail -1)
    [ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "newer changes on top; a person must decide" >&2; exit 5; }
    git -c user.name=factory -c user.email=factory@localhost revert --no-edit "${PREV}..${SHA}" >/dev/null
    echo "$SHA $(git rev-parse HEAD) $(date -Iseconds) undo" >> "$LOG"
    stop "$HOMEDIR/live.pid"; start "$JF_LIVE_PORT" "$HOMEDIR/live.pid"; wait_up "$JF_LIVE_PORT"; echo "undone: $SHA" ;;
  health) answers "${JF_LIVE_PORT:?}" && echo healthy || { echo "unhealthy: status page does not answer"; exit 1; } ;;
  smoke)
    PORT=$(shuf -i 20000-45000 -n 1); PIDF="$(mktemp)"
    start "$PORT" "$PIDF"; ok=0; wait_up "$PORT" && ok=1; stop "$PIDF"; rm -f "$PIDF"
    [ $ok = 1 ] && echo "smoke ok" || { echo "smoke FAILED: status page did not answer"; exit 1; } ;;
  *) echo "usage: $0 release SHA | rollback | health | smoke" >&2; exit 2 ;;
esac
