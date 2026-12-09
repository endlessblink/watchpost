#!/bin/bash
# The shadow timer's pass. Its key comes from the private key file (mode 600) the unit loads, never from agent.env:
# the PC runner's key is mapped to the name the factory reads, so it sees the real switch on the hub.
set -euo pipefail
export WATCHPOST_FACTORY_KEY="${WATCHPOST_FACTORY_KEY_PC_RUNNER:-${WATCHPOST_FACTORY_KEY:-}}"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# $1: shadow-tick (default) or watch (the 10-minute watch pass, its own timer).
CMD="${1:-shadow-tick}"
if [[ "$CMD" == watch ]]; then exec flock -n "${FACTORY_HOME:-$HOME/.local/share/watchpost-factory}/watch.lock" "${NODE:-node}" bin/watchpost-factory watch; fi
exec "${NODE:-node}" bin/watchpost-factory shadow-tick
