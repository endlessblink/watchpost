# The 5 repo guards, for the Desk project to apply in its own repo (Noam 09.12.2026)

Written in Watchpost on purpose: the factory and Watchpost never touch the Desk repo. The Desk project applies this
itself, tests it there, and releases it through its own release path. Nothing here has been run against the Desk.
Watchpost's own version, with tests, is scripts/release-watchpost.sh (tests/unit/release-watchpost.test.js).

## 1. One release at a time: already there

scripts/release.sh holds `$LOGS/activation.lock` with `flock -n` ("Another Desk release is already running"). Keep it.

## 2. Stop after 2 failed releases of the same version

In scripts/release.sh, right after `SHA=...` and the lock:

```bash
FAILS="$LOGS/failed-$CANDIDATE"
N="$(cat "$FAILS" 2>/dev/null || echo 0)"
if (( N >= 2 )); then
  echo "STOP: version $SHA already failed to release $N times. Do not try a third time: tell Noam in one line what failed and why, and wait."
  exit 1
fi
trap 'rc=$?; if (( rc != 0 )); then echo $((N + 1)) > "$FAILS"; fi' EXIT
```

and `rm -f "$FAILS"` where the release finishes live. A new commit starts again at 0.

## 3. Heavy checks one at a time on the machine, at low priority

Wrap the release's check list (and any full test or browser suite) in the machine's heavy lock, the same file the
factory and Watchpost use, so a Desk release never runs beside a factory or Watchpost heavy check:

```bash
HEAVY="$HOME/.local/share/watchpost-factory/heavy.lock"
exec 7>"$HEAVY"; flock -w 1800 7 || { echo "STOP: the machine stayed busy for 30 minutes"; exit 1; }
renice -n 10 $$ >/dev/null; command -v ionice >/dev/null && ionice -c3 -p $$
```

## 4 and 5. In the Desk's AGENTS.md / CLAUDE.md

```
- Bugs: before fixing, write back to Noam in one line what you understand he sees, in his words, and wait for his
  yes. Prove the fix with a check that fails before it and passes after.
- Register each task in Watchpost (warn-only): POST $WATCHPOST_FACTORY_URL/api/factory/inbox with
  {"project":"desk","words":"<his words>","doing":"self"}; if it fails, carry on and say so once.
- Read the factory switch for "desk" before building or releasing (see the shared agent rule).
```

The factory also needs nothing from the Desk for shadow mode: it replays Desk changes on its own private copy under
the factory home, with a throwaway port and store (DESK_DATA), never the live service or Noam's data.
