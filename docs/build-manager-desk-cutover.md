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

### 2. `desk_home/safe_restart.sh` (Desk owner) — DONE in the Desk, commit `c7b480e4` (10.11)

The Desk owner's own note is the authority: `.state/BUILD_MANAGER_DESK_COMMANDS.md` in the Desk folder.

- `--test-only <full sha>`: the whole Desk suite and the local CI on the staging copy at exactly that version.
  Restarts nothing. Exit 0 green, 2 red, **75 the Desk's own lock was held for 40 minutes (try later, not a
  failure)**, 64 not a full known hash, 1 no release copy on this machine. A tree that already passed answers at
  once from memory (`FD_RELEASE_FORCE=1` forces a real run; used for the proof run only).
- `--release-only <full sha>`: refuses (exit 4) unless that exact code was tested green; exit 0 live;
  **exit 1 = busy, held, off the released line or older than live (try later, not broken)**; exit 3 the health
  check after the restart failed and the Desk stepped back by itself.
- The script sets no machine limits itself: both steps must run under the Desk's limits (the `systemd-run` line in
  the entry below; Noam 07.11: "make sure the test won't freeze or crash my PC").
- Time: suite up to 1800 s, plus the retry step, up to 600 s of CI wait and up to 2400 s of lock wait. The full
  step gets 3300 s, the release step 2400 s.
- Without a version (the old way) it still releases `HEAD` until the switch; the refusal is switched on at stage 3.

### 3. The manager's project entry (Watchpost side)

The entry is kept ready to paste in `docs/build-manager-desk-entry.json`. In short:

- Quick lane: Desk parity and Hook inventory (under a second each) and the core suite at lowest priority (about a
  minute alone; 16 minutes measured on 10.11 beside a Desk release run, hence its 1800 s limit).
- Full lane: `safe_restart.sh --test-only` under the Desk's machine limits, on the real machine (`host: true`),
  retried once alone before a red counts (`retryAlone`), and `"laterExit": [75]`.
- Release step: `safe_restart.sh --release-only` under the same limits, `"laterExit": [1]`.
- `laterExit` (new in the manager, 10.11): an exit code listed there means "the project was busy, try later". The
  manager ends that attempt as interrupted, blames nobody, and queues the same change again by itself, at most
  three attempts in a row and only while no newer change is waiting. After the third it tells the terminal that
  the change is waiting and nothing is wrong with it. Without `laterExit` exit 75 looked like the manager's own
  lock and left the change stuck, and exit 1 from the release step marked a good change as failed.
- `restartWhen: ["desk_home/"]`, `restartUnless: ["desk_home/tests/"]`: the two rules the Desk hook had.
- Not `watch: true`: a watched release entry would release by itself before the switch moment.
- Page settings live in `view.json` beside the manager's `projects.json` (`title: "Freelance Desk"`,
  `releaseLog`), never in the entry: any field in an entry changes its fingerprint and re-runs its checks.
- A submission may also carry `agent` (the agent's own name, up to 80 characters) and `title` (3-5 everyday
  words for the card, up to 60). The same two can instead be lines in the saved message (`Agent: …`,
  `Title: …`). Needed because Codex shells and desktop-app sessions have no terminal id.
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
2. **Test-only proof. DONE 2026-11-10.** Desk owner added `--test-only` / `--release-only` (Desk commit
   `c7b480e4`). Two runs through the manager (entry `freelance-desk-proof`, release step `/usr/bin/true`), each
   compared with the Desk's own run of the same commit in `releases.jsonl`:
   - check run 13, commit `99024a59`: red twice (1116 s, then 1736 s alone), `test_nothing_dropped…one owner of
     the filing call` and `test_noted_as_task…`; the Desk's own run: "not-live: tests failed", the same two tests.
   - check run 16, commit `6b1becee` (the Desk's fix): green in 503 s, "GREEN: the full Desk tests and the local
     CI passed … (nothing was restarted)"; the Desk's own run: live at 14:40.
   Red matched red and green matched green. The real entry `freelance-desk` was registered at 15:12, not watched.
3. **Switch. APPLIED 2026-11-10 16:40** on Noam's earlier answer "Move it today (as soon as one full test run
   through it passes)". Desk commit `0080c950`: the save hook hands every main-folder commit to the manager
   (`scripts/build_manager_submit.sh`), `scripts/release_queue.sh` is deleted, `safe_restart.sh` without a version
   hands `HEAD` to the manager and exits 69, the prompt hook prints the terminal's inbox. `--test-only` now exits 64
   when no memory ceiling is set around it (keep `-p MemoryMax` on the full step). Watchpost side at 16:42: the
   watch and proof entries removed, `freelance-desk` is the only Desk entry and is shown on the board. Backups of
   the manager's files from before: `projects.json.before-switch`, `view.json.before-switch`.
   **First releases (manager jobs against `releases.jsonl`, all "live"):** `0080c950` 17:03 (22 min from save),
   `0a992240` 17:15 (32 min, waited behind the first), `7097e388` 17:31 (32 min). At 17:34 the core suite was taken
   out of the manager's quick checks, because the Desk's `--test-only` already runs it through its local CI; it had
   cost 518-898 s before each full test. The next release, `aff432aa`, was live 9 min 16 s after it was saved
   (17:36 → 17:45). Cards show the agent and short title from the `Agent:` / `Title:` lines of the saved message.
   **Two weak spots found the same evening and closed:** (1) the worker was a child of the Watchpost service, so
   three restarts of the dashboard (17:59-18:02, for page changes) interrupted Desk runs 26-28; they were queued
   again by themselves, run 29 then got "busy" from the Desk's lock and was covered by the next change, which went
   live at 18:16. The worker now runs in its own unit; a dashboard restart at 18:18 left it untouched (same
   process). (2) One hand-off from the Desk hook failed during a restart (17:36); the change still arrived. The
   entry is now also watched, so a missed hand-off is picked up within seconds.
   The original plan for this stage was: wait until no `desk-release-*` unit is running (`systemctl --user list-units 'desk-release-*'`),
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
