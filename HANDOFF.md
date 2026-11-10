# Handoff — Watchpost build track (2026-11-10 13:50 Tuesday, Israel time)

You are continuing work in **watchpost** (`/media/endlessblink/data/my-projects/ai-development/devops/watchpost`) on branch **main**.
You own the "Watchpost build track": one build manager inside Watchpost that every release of every project goes
through. First customer: Freelance Desk. Read this whole file, then `CLAUDE.md`, then `docs/build-manager.md`
(two-minute summary on top) and `docs/build-manager-desk-cutover.md`. The previous handoff (10.11 13:15) is in git:
`git show cc1c9d3:HANDOFF.md` — its sections "What exists and is verified", "Decisions and why" and "Gotchas" still
hold and are not repeated in full here.

## GOAL (Noam, 10.11 13:48: "hand to a fresh insatnce + move everything else we have to do asa goal")

**Every release of Freelance Desk goes through the Watchpost build manager end to end, Noam can follow it on the
Releases board without technical words, and after that every project's agents use the same path.**

Everything still to do, in order. Done = proven with evidence from the same turn, not claimed.

1. **Finish the gate run.** Check run 13 (project `freelance-desk-proof`, Desk commit
   `99024a5908c2138315c93e7e71efda6bd2978c8c`) is the Desk's full test (`safe_restart.sh --test-only`) through the
   manager. At 13:48 it was `queued` (quick checks passed; waiting, probably on the Desk's own lock because
   `desk-release-queue` was running). Read the result (`~/.local/bin/node bin/watchpost-build status`, job 13: status,
   phases, `detail`, error), compare with the Desk's own verdict for the same commit
   (`~/.local/state/freelance-desk/releases.jsonl`, `$DESK/.state/release-tests/99024a59.log`), and **send the result
   to the Desk owner session** `local_95f657a0-9972-41a4-9ed1-ae4596fc7ea2` ("Desk prompt build manager") with
   SendMessage. It was told "result follows; switch nothing yet". Exit 75 from the script = the Desk lock was busy
   40 min, not a test failure: run it again.
2. **On green: the real entry.** Add `freelance-desk` (mode `release`) to the manager's
   `~/.local/share/termfleet/watchpost-build-manager/projects.json`: quick = Desk parity, Hook inventory, Core suite
   (template in the cut-over doc §3); full = the same systemd-run-wrapped `--test-only` line the proof entry uses
   (WITHOUT `FD_RELEASE_FORCE=1`), timeout 3300; deploy = the same wrapper with `--release-only`, timeout 2400;
   `restartWhen: ["desk_home/"]`, `restartUnless: ["desk_home/tests/"]`. Do NOT set `watch: true` on it before the
   switch moment (a watched release entry would release by itself). Give it `title: "Freelance Desk"` and the
   `releaseLog` in `view.json`, and at the switch remove `freelance-desk-watch` and `freelance-desk-proof`.
   Update `docs/build-manager-desk-cutover.md` §2/§3 to the real commands, exit codes and limits (see "Desk side").
3. **The switch** (Noam approved "Move it today" once one full test run through the manager passes — see
   Authorizations). The Desk owner does its steps 4-6 (hook submits to the manager, other doors closed, inbox line);
   you switch the entry on at the same moment, when no `desk-release-*` unit runs. Watch the first three releases on
   the board, report to Noam with evidence. Undo: revert the Desk hook commit, remove the entry, restart Watchpost.
4. **Agent names on the board** (Noam: "I also want the agent name that sent the build not a number or commit. for
   example Watchpost handoff documenation agent or desk prompt build manager agent under the project ofcourse").
   Built and tested, but every card shows "Agent not recorded" until changes arrive with a terminal id. The Desk's
   variable is `TERMFLEET_PANE_ID`; it is EMPTY in Codex shells and Claude desktop-app sessions, so those need
   another source of the name: let the submission carry an `agent` name (extend `submit` + the `jobs` table + the
   Desk hook line), or resolve the committing session another way. Verify with a real card after the switch.
5. **Short everyday card names.** Cards now show the clipped opening of the commit sentence; the mockup Noam picked
   shows 3-5 word names ("Day plan at any hour"). Needs a short title supplied by the agent with each change (a
   `title` in the submission or a `Title:` line in the commit message that `parseMessage` reads). No cloud model
   calls for this. Show Noam before/after.
6. **Board polish he has not confirmed yet.** He picked mockup D (`docs/mockups/releases-mockup-d.png`); the built
   board is `docs/evidence/releases-board.png` / `-sample-stuck.png` / `-phone.png`. He has NOT said it is right
   yet (items R-26310/R-26311 are "ready"). Any further look change: MOCKUP FIRST, at most two options with links.
7. **Commit the board.** Uncommitted (see Files). Noam was offered a commit and has not answered: ask or wait for
   his word; do not commit on your own. Never stage `projects.json` in the repo root (not this lane's).
8. **Proof step 5 (bisect a hidden break) has no result.** The old run (pid 2721976) ended with steps 1-4 "ok" and
   nothing for step 5 (its `proof.json` is empty). Rerun `scripts/build-manager-desk-proof.js --keep` on a quiet
   machine (about 10 min alone) and write the result under "Evidence" in `docs/build-manager.md`, replacing the
   "still running" sentence (line ~190). Trash the old `.worktrees/desk-proof-jazLZa` with `gio trash` first.
9. **All projects.** A documented, tested "add a project" path; a short skill/rule every agent reads (how to submit,
   read the inbox, what "blocked, not by you" means); a list of Noam's projects with their current release paths
   (read `…/Job Search Command Center/21 Noam Projects Source of Truth.md` before showing projects) — then ask him
   which goes second. Each project's old release path closed.
10. Open items from earlier on the same topic: R-26224 (independent review of commit `6853274`), R-26227 (cut-over
    plan written, not applied). Mark requests with `termfleet-asks` as they finish.

## Noam's own words in this session (10.11, in order) — do not paraphrase them away

- (pasted the previous HANDOFF.md path) → picked up.
- Question card "send the Desk prompt to the running Desk terminal myself?" → **"Send it for me (Recommended)"**.
  `termfleet-team send` failed ("original agent connection is unavailable"; that terminal sat on a Codex "Hooks need
  review" screen). The prompt reached the Desk another way: session `local_95f657a0…` did steps 1-3.
- "right now the ui includes two projects under the same project - desk and freelance desk so its not really clear
  why they are seperated + it is still wayyyyyyyyyyy too technical. I need to understand where things stand, what was
  the build around. what should be reran etc. Last version that passed: Change 4c4af5d4 · 2 h ago - this is super not
  useful too me. /grill-me and redesign with structural tasks and investigation"
- Grilling answers: a row = "A piece of work (Recommended)"; top of page = "What needs attention (Recommended)";
  rerun button → "isnt it better to have the id copied to clibpiard and give it to an agent?"
- "I also want the agent name that sent the build not a number or commit. for example Watchpost handoff
  documenation agent or desk prompt build manager agent under the project ofcourse"
- "Commit the working tree changes with a sensible message." → done, commit `85ed752` (local, not pushed).
- **"has the same issues... I wanted a mockup before you build anything"** (about the first rebuilt page).
- Mockups A/B → **"nither. its super wordy, doesnt use icons or visual indicator at all"**.
- Mockups C/D → **"Board with columns (Recommended)"** (D). Built.
- "hand to a fresh insatnce + move everything else we have to do asa goal" ← this file.

Lessons he taught (also saved in memory): mockup before any UI build; icons, status marks, progress and badges
before words; names of 3-5 words; no explanatory sentences on the surface; he is a product manager, not a developer.

## Authorizations (source, scope, state)

- "Start watch-only now" (earlier session, question card): applied, still on.
- "Move it today (as soon as one full test run through it passes)" (earlier session, question card, quoted in the
  previous handoff; I did not see the card itself): covers the Desk switch after a green gate run. The gate run is in
  progress. If the run is red or anything about the switch differs from what he approved, ask him again.
- "Send it for me": covered sending the Desk prompt only.
- Commit: he asked once (done). No standing permission to commit. Nothing may be pushed (remote is GitHub; ask).
- No cloud model calls with his accounts, no spending, nothing public, never take over his screen.

## State of the machine and the manager (13:50)

- `watchpost.service` serves port 6010 from this folder; restarted three times this session (last 13:47) to load
  the view route, the board and the proof entry. Worker `scripts/build-manager-worker.js` relaunches by itself;
  after changing the manager's `projects.json`: `kill -TERM` the worker pid (find with
  `pgrep -f "scripts/build-manager-worke[r].js /home"`), then `systemctl --user restart watchpost`.
- Manager state: `~/.local/share/termfleet/watchpost-build-manager/`
  - `projects.json`: `desk-sandbox` (practice), `freelance-desk-watch` (sandbox, watch), **`freelance-desk-proof`**
    (release mode; full = `--test-only` under `systemd-run --user --wait --collect --pipe -p MemoryHigh=10G
    -p MemoryMax=14G -p CPUWeight=50 -p Nice=5 -p IOWeight=20 -p TasksMax=4000 -p RuntimeMaxSec=3250
    --setenv=FD_RELEASE_FORCE=1`; **deploy = `/usr/bin/true`, so it cannot release**; not watched). Backup of the
    file before the proof entry: `projects.json.before-proof`.
  - `view.json` (NEW, page settings; kept apart because any field in a project entry changes its policy fingerprint
    and re-runs its checks): `desk-sandbox` and `freelance-desk-proof` are `practice: true` (hidden),
    `freelance-desk-watch` has `title: "Freelance Desk"` and
    `releaseLog: /home/endlessblink/.local/state/freelance-desk/releases.jsonl`.
  - `agent-names.json` appears once a terminal id is resolved.
- A background waiter of the old session (`waitjob.js 13`) dies with that session; just read job 13 yourself.
- Machine load was 9-27 during the session; Desk releases run beside everything.

## Desk side (verified by reading, commit `c7b480e4` in the Desk repo)

`DESK=/media/endlessblink/data/my-projects/ai-development/bots+automation/freelance-desk`. Full note from the Desk
owner: `$DESK/.state/BUILD_MANAGER_DESK_COMMANDS.md` (read it).
- Test: `/bin/bash "$DESK/desk_home/safe_restart.sh" --test-only <full sha>` — exit 0 green, 2 red, 75 Desk lock
  busy (not a failure), 64 bad hash, 1 no release copy. Restarts nothing. Green is remembered per tree
  (`FD_RELEASE_FORCE=1` forces a real run; used for the proof only).
- Release: `… --release-only <full sha>` — exit 0 live; 4 no green run for that exact code; 1 busy / held / off the
  line / older than live (= try later, not broken); 3 canary failed and stepped back.
- Must run under the Desk's machine limits (the systemd-run line above); full-step timeout at least 3000 s; both
  take the Desk's own lock, so until the switch the manager and the Desk queue wait for each other.
- Terminal id variable: `TERMFLEET_PANE_ID`.
- The Desk still releases by itself (hook → `desk-release-queue` → `scripts/release_queue.sh`); nothing is switched.
- The manager treats exit 1/75 like any failure today: decide (and test) whether "try later" codes should retry
  instead of marking the change broken, before the switch.

## What was built this session

- Commit `85ed752` (local): `modules/build-manager-view.js` (jobs → pieces of work: plain sentence, his quoted
  request, plan item, cause; what is really live from the project's release record; practice copies hidden; agent
  names looked up beside the server and kept after a terminal closes), `/api/builds/view`, first page rebuild,
  tests, Desk cut-over doc and Desk prompt updated to the Desk's single queue.
- Uncommitted (the board he picked): `build-manager.html` (three columns Stuck / Moving / Live today, tally pills,
  agent badge, Copy for agent, Try again), `modules/build-manager-view.js` (`shortName`, short reason `why`,
  `retryJob` only for the newest saved change, `liveNow.name`), `modules/build-manager-api.js`
  (`POST /api/builds/:id/retry`), both test files, `docs/evidence/releases-board*.png`,
  `docs/mockups/releases-mockup-{a,b,c,d}.png`, `docs/mockups/releases-mockup-board.html`.
- Checks: `~/.local/bin/node node_modules/vitest/vitest.mjs run tests/unit/build-manager-view.test.js
  tests/unit/build-manager-api.test.js` → 32 pass. `tests/unit/build-manager.test.js` (31): one timing test
  ("answers a newly saved change quickly…") failed once under load and passed alone; module untouched.
- Headless check of the board: real data, a sample stuck card (both buttons worked against a mocked route), phone
  width, no console errors, no sideways scroll. "Try again" was never pressed against a real failed change.

## Rejected / do not repeat

- Building UI before a mockup. Wordy rows with sentences and a four-stop lane (first rebuild). Mockups A (by
  status, sentences) and B (by agent) and C (one list with dots) were not chosen.
- Looking TermFleet names up synchronously inside a request (it made every page wait); it is async now.
- Recursive grep over the whole Desk folder (minutes; use targeted paths).

## Gotchas (in addition to the previous handoff's)

- A "sure gate" blocks code edits until `termfleet-sure "1. Root cause … 2. Confidence: HIGH …"`; it re-locks every
  time Noam writes. Scratch files and notes are not gated. `rm -rf` denied (use `gio trash`). Inline HTTP in Bash is
  redirected: pipe `bin/watchpost-build status` into node, or use a script file.
- `termfleet-asks ready` needs a working link in `--evidence`; `http://localhost:6010/builds` fails its 5 s check
  (the page polls), a screenshot path works.
- Never edit Desk code or hooks, never `git stash`, never touch port 8790, `freelance-desk-home`, or
  `~/.local/share/freelance-desk/desk-release`. Reading the Desk repo is fine.
- Talk to Noam in 1-4 plain sentences, no paths or jargon; a decision = one question card, at most two options,
  each with a link he can open. Write `Goal:` and `Task:` lines when starting and when they change.
- Use `~/.local/bin/node` (Node 22). Headless Playwright: `NODE_PATH=$(npm root -g):node_modules ~/.local/bin/node <script>`.

## Start by

`cd /media/endlessblink/data/my-projects/ai-development/devops/watchpost && ~/.local/bin/node bin/watchpost-build status | ~/.local/bin/node -e "let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{for(const j of JSON.parse(b).jobs.filter(x=>x.project==='freelance-desk-proof'))console.log(j.id,j.status,j.phase,j.error,JSON.stringify(j.phases.map(p=>[p.name,p.attempt,p.result,Math.round(p.seconds),p.detail])))})"`
then goal step 1.
