#!/bin/bash
# Runs before every start of watchpost.service (trial, Noam 12.12.2026; systemd ExecStartPre with "-", so it can never
# stop Watchpost from starting). Watchpost runs straight from its working folder, so any restart ships whatever code is
# there. This compares that code with the code the release script last tested: a start of code no check has seen is
# written to the trial log ("untested-start"), and unsaved work is snapshotted first.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/lib.sh"
W="$(cd "$HERE/../.." && pwd)"
STATE="${WATCHPOST_RELEASE_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/watchpost-release}"
timeout 60 bash "$HERE/snapshot.sh" snap "$W" service-start >/dev/null 2>&1 || true
NOW="$(timeout 60 bash "$HERE/snapshot.sh" tree "$W" 2>/dev/null)" || exit 0
TESTED="$(cat "$STATE/tested-tree" 2>/dev/null)"
if [ -n "$NOW" ] && [ "$NOW" != "$TESTED" ]; then
  trial_log untested-start head "$(git -C "$W" rev-parse --short HEAD 2>/dev/null)" code "${NOW:0:12}" tested "${TESTED:0:12}"
fi
exit 0
