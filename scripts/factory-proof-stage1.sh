#!/usr/bin/env bash
# Factory stage 1 proof: the factory check passes on Watchpost and correctly fails on a project with no test command.
# Touches nothing outside a temporary folder: the second project is a fresh clone.
#   bash scripts/factory-proof-stage1.sh [OTHER_PROJECT]   > docs/factory-proof/stage1-check.txt
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OTHER="${1:-/media/endlessblink/data/my-projects/ai-development/cc-linux-enhancments}"
FAILED=0
echo "Factory stage 1 proof, $(date -Iseconds), checkout $(git -C "$HERE" rev-parse --short HEAD)"

echo; echo "== 1. Watchpost: factory check, running its quick check"
node "$HERE/bin/watchpost-factory" check "$HERE" --run; c=$?
[ $c -eq 0 ] && echo "-> PASS (exit 0)" || { echo "-> FAIL (exit $c)"; FAILED=1; }

echo; echo "== 2. Watchpost: its full check and smoke check, run for real"
cd "$HERE"
t0=$SECONDS; bash -c "$(sed -n 's/^ *"full": "\(.*\)"$/\1/p' .watchpost/factory.json)" > /tmp/factory-stage1-full.log 2>&1; c=$?
grep -E "Test Files|Tests " /tmp/factory-stage1-full.log | sed 's/^ */   /'
[ $c -eq 0 ] && echo "-> full check green in $((SECONDS-t0))s" || { echo "-> full check RED (exit $c)"; FAILED=1; }
node scripts/factory/watchpost-smoke.js . ; c=$?
[ $c -eq 0 ] && echo "-> smoke green" || { echo "-> smoke RED"; FAILED=1; }

echo; echo "== 3. A project with no test command: fresh clone of $(basename "$OTHER")"
TMP="$(mktemp -d)"; git clone -q "$OTHER" "$TMP/p"
echo "   test-like scripts in its package files: $(cd "$TMP/p" && (grep -l '"test"' package.json */package.json 2>/dev/null | wc -l)) package.json with a test script"
mkdir -p "$TMP/p/.watchpost"
cat > "$TMP/p/.watchpost/factory.json" <<'EOF'
{ "version": 1, "name": "cc-linux-enhancments", "setup": "true", "smoke": "true",
  "protected": [".watchpost/factory.json"] }
EOF
OUT="$(node "$HERE/bin/watchpost-factory" check "$TMP/p")"; c=$?
echo "$OUT"
if [ $c -ne 0 ] && grep -q 'No "check.full"' <<<"$OUT"; then
  echo "-> PASS: not ready, and the missing test command is named (exit $c)"
else echo "-> FAIL: expected NOT READY naming check.full"; FAILED=1; fi
rm -rf "$TMP"

echo; [ $FAILED -eq 0 ] && echo "STAGE 1 PASSED" || echo "STAGE 1 FAILED"
exit $FAILED
