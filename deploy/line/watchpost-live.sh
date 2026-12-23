#!/bin/bash
# Which commit does the Watchpost hub on the server run? Prints the full sha, or nothing and exit 1. Reads only.
#   watchpost-live.sh --host <ssh target>
# It asks the running process, not the `current` link: a link that moved without a restart is not live.
set -euo pipefail
[ "${1:-}" = --host ] && [ -n "${2:-}" ] || { echo "live: --host is required" >&2; exit 2; }
sha=$(ssh -o BatchMode=yes -o ConnectTimeout=20 "$2" bash -s < <(cat <<'EOF'
pid=$(systemctl show -p MainPID --value watchpost-hub); [ "${pid:-0}" -gt 0 ] || exit 1
cwd=$(readlink "/proc/$pid/cwd") || exit 1
curl -fsS -m 10 http://127.0.0.1:6011/api/factory/inbox/how >/dev/null || exit 1
git -c safe.directory='*' -C "$cwd" rev-parse HEAD
EOF
)) || { echo "live: the hub could not be read" >&2; exit 1; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "live: no commit came back" >&2; exit 1; }
echo "$sha"
