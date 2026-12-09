#!/bin/bash
# Kept for the factory settings and old proofs: Watchpost has one release script, with the guards.
exec bash "$(dirname "${BASH_SOURCE[0]}")/../release-watchpost.sh" "$@"
