#!/bin/bash
# Watchpost hub release for the Assembly Line. Runs on the PC, in a checkout of the exact green commit (PC_CI_SHA),
# after the line's never-back.sh found the live commit inside it.
#   watchpost.sh --host <ssh target> [--only <sha>] [--check]
# 1. Reads the server (changes nothing) and refuses when the live folder or the installed units differ from the live commit.
# 2. Sends this commit's deploy/vps/deploy.sh and runs it there for the full sha. That script tests the commit on the
#    server, backs up the database, switches, checks the hub, and goes back by itself when it is not healthy.
#    It runs detached, so a lost connection cannot stop it halfway; this script waits for its answer.
# --only: this commit and no other may go out (one approved release). --check stops after 1. The PC's own Watchpost is not touched.
set -euo pipefail
export LC_ALL=C
HOST="" CHECK=0 ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST=$2; shift 2 ;;
    --only) ONLY=$2; shift 2 ;;
    --check) CHECK=1; shift ;;
    *) echo "release: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$HOST" ] || { echo "release: --host is required" >&2; exit 2; }
SHA=${PC_CI_SHA:-}
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "release: PC_CI_SHA is not a full commit sha" >&2; exit 2; }
[ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "release: the checkout is not $SHA" >&2; exit 2; }
if [ -n "$ONLY" ] && [ "$ONLY" != "$SHA" ]; then
  echo "release: not now: only ${ONLY:0:12} is approved to go out, this is ${SHA:0:12}; nothing was changed" >&2; exit 75   # not a failure: asked again (AL-84)
fi
HERE=$(cd "$(dirname "$0")" && pwd)
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 "$HOST")
refuse() { echo "release: REFUSED: $*" >&2; exit 1; }

PROBE=$HERE/watchpost-live.sh; [ -f "$PROBE" ] || PROBE=$HERE/../live/watchpost-live.sh   # beside it here, in deploy/live/ on the line
LIVE=$(bash "$PROBE" --host "$HOST") || refuse "the server does not say which commit is live"
git cat-file -e "$LIVE^{commit}" 2>/dev/null || refuse "live $LIVE is not in this repository"
git merge-base --is-ancestor "$LIVE" "$SHA" || refuse "live ${LIVE:0:8} is not part of ${SHA:0:8}; put it on main first"

# One read: code edited by hand in the live folder, and units that are not the live commit's.
state=$("${SSH[@]}" bash -s < <(cat <<'EOF'
cwd=$(readlink "/proc/$(systemctl show -p MainPID --value watchpost-hub)/cwd") || exit 1
echo "== edited"; git -c safe.directory='*' -c core.fileMode=false -C "$cwd" status --porcelain --ignored | { grep -vx "!! node_modules/" || true; }
echo "== units"; for u in "$cwd"/deploy/vps/watchpost-*.service "$cwd"/deploy/vps/watchpost-*.timer; do
  cmp -s "$u" "/etc/systemd/system/${u##*/}" || echo "${u##*/}"; done
echo "== end"
EOF
)) || refuse "the server could not be read"
grep -qx '== end' <<< "$state" || refuse "the server could not be read"
odd=$(grep -v '^== ' <<< "$state" || true)
if [ -n "$odd" ]; then
  printf '%s\n' "$odd" >&2
  refuse "the server has changes that are not in live commit ${LIVE:0:8} (above); put them on main first"
fi
echo "release: live is ${LIVE:0:8}, exactly as in git; ${SHA:0:8} may go out"
[ "$CHECK" = 0 ] || exit 0

RUN=${WATCHPOST_RUN_BASE:-/root}/watchpost-release-$(date +%Y%m%d-%H%M%S)-$$-${SHA:0:8}
"${SSH[@]}" "umask 077 && mkdir $RUN && cat > $RUN/deploy.sh" < deploy/vps/deploy.sh
"${SSH[@]}" "cd $RUN && setsid nohup sh -c 'WATCHPOST_EXPECT_LIVE=$LIVE bash deploy.sh $SHA > log 2>&1; echo \$? > code.new; mv code.new code' > /dev/null 2>&1 < /dev/null &" < /dev/null
code=""
for _ in $(seq 1 "${WATCHPOST_WAIT_TRIES:-150}"); do   # 25 minutes; its own steps are bounded, a lost ssh is just asked again
  code=$("${SSH[@]}" "cat $RUN/code 2>/dev/null" < /dev/null || true)
  [ -z "$code" ] || break
  sleep "${WATCHPOST_WAIT_SECONDS:-10}"
done
"${SSH[@]}" "tail -n 40 $RUN/log" < /dev/null || true
[ -n "$code" ] || { echo "release: no answer from the server in time; it may still be running, see $RUN/log there" >&2; exit 1; }
[ "$code" = 0 ] || { echo "release: the server's deploy failed (exit $code); it says above what is live now" >&2; exit 1; }
now=$(bash "$PROBE" --host "$HOST") || now=unknown
[ "$now" = "$SHA" ] || { echo "release: the deploy said yes but live is $now, not $SHA" >&2; exit 1; }
echo "release: live is $SHA"
