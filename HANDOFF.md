# Handoff — Watchpost build track (2026-11-10 13:15 Tuesday, Israel time)

You are continuing work in **watchpost** (`/media/endlessblink/data/my-projects/ai-development/devops/watchpost`) on branch **main**.
You own the "Watchpost build track": one build manager inside Watchpost that every release of every project
goes through. First customer: Freelance Desk. Read this whole file, then `CLAUDE.md`, then
`docs/build-manager.md` (two-minute summary on top) and `docs/build-manager-desk-cutover.md`.

## Noam's own words (do not paraphrase them away)

From the brief (`…/bots+automation/freelance-desk/.state/BUILD_MANAGER_BRIEF.md`, read it in full):
- "this takes forever... we need to find a proper solution to get everytthing working in productuion realiably"
- "it seems like there should be a manager instance that all the builds go thorugh it and it just manages the builds no?"
- "can we add this to watchpost that already works all the time?"
- "Can we build this in a seperate inwtance and when it works every build will have to go throught it? … build a strucutrally sound tool. Research online for anything you are unsure of"

In this session (10.11), in order:
- Question card "start in watch-only mode now … or wait?" → **"Start watch-only now (Recommended)"**. Applied.
- "Why isnt this on for all builds?"
- Question card "Should the real Freelance Desk releases move to the build manager today (as soon as one full test run through it passes), or after a day of watch-only?" → **"Move it today (Recommended)"**. NOT applied yet (Desk side missing).
- "That is what this came to solve" (about the machine being crowded by overlapping runs) / "Does it have a ui on watchpost?"
- "this needs a proper redesiugn to be less technical, show actual progress lane etc. use impcable design and remember that I am not a developer. this should be more towards product designers then developers or devops" → done (Releases page).
- "and it needs to be accsssible from isndie watchpost sidebar" → done (sidebar entry "Releases").
- "in short can we make freelance desk run its builds thorugh this system and it will manage them rpoerply e2e?"
- **"lets get it done. give me a dropoff to give a new instance + a prompt to give the desk. the final plan is having all future agents in all projects using this reliably"** ← your mandate.

## Goal and definition of done

1. Freelance Desk releases go ONLY through the build manager, end to end: a saved change is quick-checked, the
   Desk's full tests run on that exact version, the Desk's own restart step puts that exact version live, the
   breaking change and its terminal are named, and Noam sees it on the Releases page.
2. After the Desk works: every project's agents use it. That needs (a) a short, tested way to add a project
   (entry with its checks and release command), (b) a rule/skill all agents read ("releases go through the build
   manager; here is how to submit and read your inbox"), (c) each project's old release path closed.
3. Done for Noam = he can save a change in any connected project and watch it move along the lane to Live, and
   when something breaks the page says which change and who fixes it. Proven with evidence, not claimed.

## What exists and is verified (by this session, 10.11)

Commits on main, local only, **not pushed** (the brief says nothing public; the remote is GitHub — ask Noam before pushing):
- `6853274` first version (Codex helper) — re-checked: its 33 tests passed, its saved proof read back.
- `c953f63` structural rework: a tested version always goes live (no starvation); quick lane and full lane side by
  side; blame by walking back to the last passing change, carried forward, or bisected; failing test names of every
  red check; per-terminal inbox; interrupted checks restart themselves; amended history accepted from the released
  line; private branches refused; `release` projects with `deploy` steps and `restartWhen`/`restartUnless`;
  per-check `env`; pruning of old copies.
- `65fbc69` evidence. `ce22333` watch-only mode (`watch: true`). `bce4968` each private copy is its own small git
  repository of exactly the saved files. `e94e63b`, `4e47538` Releases page redesign + sidebar entry.

Checks: `~/.local/bin/node node_modules/vitest/vitest.mjs run tests/unit/build-manager.test.js tests/unit/build-manager-api.test.js`
→ 31 + 19 = 50 pass. Use `~/.local/bin/node` (Node 22); `/usr/bin/node` is Node 20 and cannot load the SQLite module.
Whole suite: 3 old failures in untouched pages (`agent-tracks-regression`, `project-archive-filter` ×2) — not this lane.

Proof on a private Desk copy (`scripts/build-manager-desk-proof.js`): steps 1–4 passed (copy passes; planted
unlisted hook named in the quick check with both terminals told; repair outside `desk_home/` goes through; a
finished run goes through although a newer change arrived). **Step 5 (bisect a hidden break) was still running at
13:15** (pid 2721976; output in this session's scratchpad `proof.json` / `proof.err`, workspace kept under
`.worktrees/desk-proof-*`). If it is gone, rerun the script on a quiet machine (about 10 minutes alone, over an
hour beside Desk releases) and write the result under "Evidence" in `docs/build-manager.md`, replacing the
"still running" sentence there.

Watch-only on the real Desk (project `freelance-desk-watch`, trial mode, reads the Desk main folder's newest
commit every ~10 s, checks a private copy: Desk parity, Hook inventory, then Core suite at nice 19):
- job 4 `4fcb3714` failed = FALSE ALARM of the manager (copy was not a git repo; Desk layout tests run `git ls-files`). Fixed in `bce4968`.
- job 5 `4fcb3714` passed (full 1294 s), job 7 `d753b768` passed (full 816 s). Slow because Desk releases ran beside it; alone the core suite is 59 s.

## Running state

- `watchpost.service` (systemd user unit) serves port 6010 from this folder. Restarted twice today to load the manager.
  `/builds` (page, titled Releases), `/api/builds`, `/api/builds/inbox?terminal=…&ack=1`.
- Worker: `scripts/build-manager-worker.js` under `flock … worker.lock`, relaunched by the server every 10 s if absent.
  After changing `modules/build-manager.js`: find it with `pgrep -f "scripts/build-manager-worke[r].js /home"` and
  `kill -TERM <pid>` (do NOT use `pkill -f` with that text in your own command line: it kills your own shell).
  After changing `projects.json` or API routes also `systemctl --user restart watchpost`.
- State: `~/.local/share/termfleet/watchpost-build-manager/` (`queue.sqlite`, `projects.json`, per-project `runs/`).
  Projects registered: `desk-sandbox` (the first helper's practice copy) and `freelance-desk-watch`.
- `projects.json` in the repo root shows as modified: it was modified before this lane started; not mine, never staged.

## Files of this lane

`modules/build-manager.js` (the manager), `modules/build-manager-api.js`, `scripts/build-manager-worker.js`,
`scripts/build-manager-desk-proof.js`, `scripts/build-manager-desk-sandbox.js` (first helper's, read-back only),
`bin/watchpost-build` (status | submit | retry | retry-notice | inbox), `build-manager.html` (Releases page),
`index.html` (sidebar entry), `tests/unit/build-manager*.test.js`, `docs/build-manager.md`,
`docs/build-manager-desk-cutover.md`, `docs/DESK-PROMPT-build-manager.md`, `docs/evidence/*.png`,
`MASTER_PLAN.md` lane FEATURE-1. All committed except this handoff commit.

## Decisions and why

- A passing full run always goes live even if newer changes wait (bors model); otherwise steady saving starves releases.
- Two lanes overlap on purpose (quick answer within minutes); `retryAlone` checks get one retry with nothing else of the manager running.
- No automatic reverts: the line is shared by many terminals; the manager names the change and keeps the last good version.
- Messages: TermFleet refuses `termfleet-team send` from a background program ("Exact supported agent input identity
  is unavailable"), so the inbox is the reliable path and a terminal hook must read it. Push stays best effort.
- The manager passes nothing project-specific; each check has its own `env` (`$PRIVATE` = the job's private folder).
- The Desk main folder is on a `rebuild/…` branch, not `main`; the entry names no branch and follows the checked-out line.

## Gotchas

- Hooks in this environment: a "sure gate" blocks code edits until you run `termfleet-sure "1. Root cause … 2. Confidence: HIGH …"`,
  and it re-locks whenever Noam writes. A "claim gate" rejects final messages that say fixed/live/works without proof from the same turn.
  `rm -rf` is denied (use `gio trash`). `python3 -c` is denied (write a script file). curl in Bash is redirected (use node, or the context-mode tools).
- Never `git stash`, never edit Freelance Desk code or hooks, never touch port 8790, the `freelance-desk-home` service or
  `~/.local/share/freelance-desk/desk-release`. Reading the Desk repo with git is fine.
- No cloud LLM calls with his accounts, no spending, nothing public, never take over his screen (headless Playwright works:
  `NODE_PATH=$(npm root -g):node_modules ~/.local/bin/node <script>`).
- Talk to Noam in 1–4 plain sentences, no paths or jargon; decisions as a question card with at most two options that carry links.
- Desk core tests need `PYTHONPATH=src`. Desk commit subjects are long sentences; the page clamps them.

## Changed on the Desk side today (told by the Desk "day plan" session at 13:10 — verify, do not assume)

The Desk now releases through its own single queue: `scripts/release_queue.sh`, started by `scripts/hooks/post-commit`
as the unit `desk-release-queue` (one run at a time; commits during a run get exactly one more run); six releases in a
row passed; a freeze switch `.state/release-freeze` exists (off). So `docs/build-manager-desk-cutover.md` (written
against the older per-commit `systemd-run` hook) must be updated to the new queue before it is used.

## Exact next steps

1. Confirm proof step 5 and record it (see above).
2. Give the Desk owner terminal `docs/DESK-PROMPT-build-manager.md` (Noam will paste it; it is the Desk's part).
3. When the Desk reports its two exact-commit entry points exist: read them, update the cut-over doc, add the
   `freelance-desk` release entry to the manager's `projects.json` (template in the cut-over doc; `host: true` full
   check calling the Desk's test entry point, `deploy` calling its release entry point, `restartWhen: ["desk_home/"]`,
   `restartUnless: ["desk_home/tests/"]`), keep `freelance-desk-watch` until the switch.
4. Gate Noam set: one full Desk test run through the manager must pass before the switch. Run it on a quiet hour,
   compare with the Desk queue's own verdict for the same commit.
5. Switch (Desk owner flips its hook to "submit to the manager"; you switch the entry on), watch the first three
   releases on the Releases page, report to Noam with evidence. Undo path is in the cut-over doc.
6. Then the all-projects part: a documented "add a project" path with a test, a short skill/rule for every agent
   (how to submit, read the inbox, what "blocked, not by you" means), and a list of Noam's projects with their
   current release paths — ask him which goes second.

Start by: `cd /media/endlessblink/data/my-projects/ai-development/devops/watchpost && ~/.local/bin/node bin/watchpost-build status | head -40` and open `http://localhost:6010/builds` headless to see the current state.
