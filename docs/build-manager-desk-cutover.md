# Freelance Desk: moving releases to the Watchpost build manager (plan, NOT applied)

Status: proposal. Nothing in Freelance Desk has been changed. Applying it changes how the live Desk is released
and needs Noam's go. The Desk changes below are for the Freelance Desk owner terminal to make; the Watchpost side
is ready.

## In plain words

Until 10.11 every saved change that touches the Desk folder started its own release run and runs overlapped.
Since 10.11 (read in the Desk main folder at 13:20, commit `dcc52ce1`) the Desk has one queue of its own:
`scripts/hooks/post-commit` leaves the mark `.state/release-pending` and starts the single unit
`desk-release-queue` (`scripts/release_queue.sh` around `desk_home/safe_restart.sh --after-fix`); a change that
lands during a run gets exactly one more run on the newest state, and `.state/release-freeze` stops all of it.
That ended the overlap, but a run still tests whatever is newest when it starts, nobody names the change that
broke it, and a change outside the Desk folder starts nothing. After the cut-over a saved change
only *tells the build manager*. The manager runs the Desk's own complete tests on one exact version at a time and
then calls the Desk's own restart step for that same version. The Desk keeps everything that protects Noam during
a restart (never under a reply, the health check after the restart, the automatic step back).

## What replaces what

| Today | After the cut-over |
|---|---|
| `scripts/hooks/post-commit` marks `.state/release-pending` and starts the one unit `desk-release-queue` (`scripts/release_queue.sh` → `desk_home/safe_restart.sh --after-fix`) for a commit that touches `desk_home/` | The hook's last block becomes one line: submit the exact commit and the terminal to the manager (below). Every commit on the main folder is submitted, whatever it touches. |
| `safe_restart.sh` picks whatever `HEAD` is when it gets its lock | The manager passes the exact commit; the script tests and releases that commit or refuses. |
| `safe_restart.sh` runs the suite itself, then restarts | Two entry points of the same script: `--test-only <sha>` (the manager's complete check) and `--release-only <sha>` (the manager's release step). |
| Order and waiting: the Desk's single queue unit and the script's own lock | The manager's queue. `scripts/release_queue.sh` is no longer started; the script's lock stays as a second belt. |
| "Which commit broke it": nobody | The manager names it and fills the terminal's inbox. |
| A commit outside `desk_home/` releases nothing | It is checked like any other; the Desk restarts only if app files changed since the last release (`restartWhen: desk_home/`, `restartUnless: desk_home/tests/`, the two rules the hook has today). |

### 1. The hook (Desk owner)

Replace the block from `git diff-tree … grep '^desk_home/'` to the `systemd-run … desk-release-queue` call
(including the `.state/release-pending` mark and the "a release run is in progress" check) in
`scripts/hooks/post-commit` with the line below. The freeze check above it stays: while `.state/release-freeze`
exists nothing is submitted, and the manager sees the commits by itself once the freeze is lifted.

```bash
curl -fsS -m 3 -H 'Content-Type: application/json' \
  -d "{\"project\":\"freelance-desk\",\"sha\":\"$(git rev-parse HEAD)\",\"terminal\":\"${TERMFLEET_TERMINAL_ID:-}\"}" \
  http://127.0.0.1:6010/api/builds >/dev/null 2>&1 || echo "$(date -Iseconds) $(git rev-parse HEAD)" >> "$top/.state/build-manager-missed.txt"
```

Keep the lines above it (backup, plan trace, done marker, `FD_NO_AUTO_RELEASE`, "only the main folder
releases"). The Desk's main folder is not on a branch called main (on 10.11 it was on a `rebuild/…` branch), so the entry
names no branch: the released line is whatever the main folder has checked out, as today. The manager refuses a
commit that is not on that line by itself, so the main-folder guard is a
second belt, not the only one. The variable that holds the terminal's id must be confirmed by the Desk owner
(the manager accepts ids of the form `terminal-…`; an empty one is allowed and only means nobody is messaged).
If Watchpost is down the commit is noted in a file and the next successful submission covers it, because the
manager always tests the newest state and bisects what lies in between.

### 2. `desk_home/safe_restart.sh` (Desk owner)

Add two modes; keep the script's body.

- `--test-only <sha>`: everything up to and including the suite on the staging copy for exactly `<sha>`
  (`git worktree` checkout of `<sha>`, `run_tests.sh`, `retry_failed.py`, the verdict line, the per-commit log),
  and the local CI for `<sha>` (`scripts/local_ci.py run <sha>`). Exit 0 green, 2 red. Prints the
  `FAILED again:` / `FAIL:` lines it already writes, which the manager turns into test names. No restart.
- `--release-only <sha>`: refuses unless the verdict file says green for the tree of `<sha>`; then the existing
  second half unchanged: wait for a reply or running job, `release_wait_for_ci`, `release_restart_with_canary`,
  the `releases.jsonl` line. Exit 0 live, non-zero not live (the manager then keeps its "live" record on the old
  version and tells the terminal).
- Without arguments or with `--after-fix`: print "releases go through the Watchpost build manager" and exit 1,
  once stage 3 below is reached. Until then it keeps working as today.

`rel_commit` and `want` come from `<sha>`, never from `HEAD` (this removes failure class 4 of the brief by
construction).

### 3. The manager's project entry (Watchpost side, ready to add)

```json
{ "id": "freelance-desk", "mode": "release",
  "repo": "/media/endlessblink/data/my-projects/ai-development/bots+automation/freelance-desk",
  "quick": [
    { "name": "Desk parity",    "argv": ["/usr/bin/python3", "-m", "unittest", "tests.test_desk_parity"], "timeoutSeconds": 120, "env": { "PYTHONPATH": "src" } },
    { "name": "Hook inventory", "argv": ["/usr/bin/python3", "-m", "unittest", "tests.core.test_hook_inventory"], "timeoutSeconds": 120, "env": { "PYTHONPATH": "src" } },
    { "name": "Core suite",     "argv": ["/usr/bin/nice", "-n", "19", "/usr/bin/python3", "-m", "unittest", "discover", "-s", "tests/core", "-t", "."], "timeoutSeconds": 900,
      "env": { "PYTHONPATH": "src", "FD_DATA_DIR": "$PRIVATE", "FD_WORK_FOLDER": "$PRIVATE", "FD_DISABLE_NOTIFICATIONS": "1" } }
  ],
  "full": [
    { "name": "Desk suite", "host": true, "retryAlone": true, "timeoutSeconds": 2400,
      "argv": ["/bin/bash", "-c", "exec /bin/bash \"$WATCHPOST_BUILD_REPO/desk_home/safe_restart.sh\" --test-only \"$WATCHPOST_BUILD_SHA\""] }
  ],
  "deploy": [
    { "name": "Desk restart", "timeoutSeconds": 2400,
      "argv": ["/bin/bash", "-c", "exec /bin/bash \"$WATCHPOST_BUILD_REPO/desk_home/safe_restart.sh\" --release-only \"$WATCHPOST_BUILD_SHA\""] }
  ],
  "restartWhen": ["desk_home/"], "restartUnless": ["desk_home/tests/"] }
```

- Quick lane: the two list checks that blocked every release on 10.11 (under a second each), and the core suite
  (1012 tests; measured 59 s on a copy on a quiet machine, close to 10 minutes while a Desk release was testing
  beside it). These run on the manager's private copy with the settings the Desk's own test workflow uses
  (`PYTHONPATH=src`). If the core suite proves too slow for a quick answer it should run through the Desk's
  parallel runner, or move to the full lane; decide in the shadow stage from measured times.
- Full lane: the Desk's own runner with its real tools (`host: true`), one at a time, retried once alone before a
  failure counts (`retryAlone`), which is the answer to browser tests that time out only on a crowded machine.
- The Desk repository tracks no links, submodules or credential file names today (checked on 10.11), so the
  manager's private copy works for the quick lane. A later tracked link would be refused loudly, not silently.

### 4. Other ways a release can start today (Desk owner to route or close)

Found by reading the main folder on 10.11; each must either submit to the manager or stop releasing:
`scripts/release_queue.sh` (the Desk's single queue; nothing may start it after the switch), `desk_home/server.py` (the Desk's own fix queue releases saved code when a background job ends),
`desk_home/own_release_check.sh` (records green trees), `desk_home/release_switch.sh` (called by the script
only), and any terminal that runs `safe_restart.sh` by hand (closed by the refusal in section 2).

### 5. The terminal hears about it (Desk owner)

TermFleet does not accept a push from a background program. Reliable path: a line in the Desk's existing
prompt hook that prints `curl -fsS "http://127.0.0.1:6010/api/builds/inbox?terminal=$ID&ack=1"` output when it
is not empty. Then "your change broke the release" or "not your change, it broke at X" reaches the agent at its
next step.

## Stages (each one can be stopped and undone)

1. **Watch-only (no risk). APPLIED 2026-11-10 on Noam's go ("Start watch-only now").** The Desk is registered as
   the trial project `freelance-desk-watch` (`mode: sandbox`, `watch: true`). The manager reads the newest saved
   change of the Desk's main folder by itself every few seconds, checks a private copy (parity, hook inventory,
   then the core suite at lowest priority) and names breaking changes on `/builds`. Nothing in the Desk was
   changed: no hook line, no release, no restart. It knows no terminals yet, so it names the change, not the
   terminal. Run for a day and compare its verdicts with `releases.jsonl`. Undo: remove the entry from the
   manager's `projects.json` and restart Watchpost.
2. **Test-only proof.** Desk owner adds `--test-only` / `--release-only`. Run `--test-only` through the manager
   on a quiet hour; compare with a normal run of the same commit.
3. **Switch.** Wait until no `desk-release-*` unit is running (`systemctl --user list-units 'desk-release-*'`),
   replace the `desk-release-queue` block in the hook with the submit line, switch the entry to `mode: release`, turn on the refusal in
   `safe_restart.sh`, route the Desk's own fix queue. From here the manager is the only way to release.
4. **Watch.** Target from Noam's open goal: live within 10 minutes of saving. `/builds` and `releases.jsonl` show
   it. Undo of stage 3: put the `desk-release-queue` block back (revert the hook commit) and set the entry back to `sandbox`; both are one commit
   and one config line.

## Risks and how each is held

- **Watchpost down** → nothing releases. Watchpost is a systemd service that restarts; missed commits are noted
  by the hook and covered by the next submission. The undo of stage 3 is one commit.
- **Two restarts instead of one** when a change arrives during a run. Accepted: the alternative is starvation.
  The Desk's rule "never restart under a reply" still applies inside its own script.
- **The full lane and the quick lane overlap** (about a minute of core tests beside the Desk suite at lowest
  priority). If that produces timeouts, the retry-alone rule absorbs them and records them as flaky; if it shows
  up often, the core suite moves out of the quick lane.
- **The Desk suite itself is slow or red** is not solved by the manager. It makes each failure cost one run
  instead of four and names the change; test speed stays the Desk's Lane A.
