# AI Work Factory — how it works and how to use it

Plan and decisions: [ai-work-factory-plan.md](ai-work-factory-plan.md). Build record: Watchpost `MASTER_PLAN.md`,
section "AI Work Factory (R-26913)". Proof of every stage: [factory-proof/](factory-proof/).

## The line

    idea (his words) -> plan (tasks with "done" checks, written first) -> builders (max 3, private copies)
      -> independent checker (hidden checks on a fresh copy) -> join (one at a time) -> release -> watch -> report

| Piece | File | What it guarantees |
|---|---|---|
| Settings file + check | `modules/factory/settings.js` | One file per project; `check` says exactly what is missing and warns plainly on weak checks |
| One truth | `modules/factory/plan.js` | Tasks are read and written only through the project's plan file |
| Work contract | `modules/factory/contract.js` | "Done" is written before work; hidden checks live outside the builder's copy; any edit to protected paths is named and rejected |
| Dispatcher | `modules/factory/dispatcher.js` | Ready tasks with a contract only; never two that touch the same files; cap from the settings (max 3); watchdogs for time, spend, stalls, retries, daily ceiling |
| Checker + join | `modules/factory/checker.js` | Never the builder; exact saved change on a fresh copy; task checks, then the project's own quick, full and smoke checks; AI judge only where marked; safety paths wait for Noam; joins one at a time and checks again on top |
| Release + watch | `modules/factory/release.js` | Exact change live, health watched, undone by itself when unhealthy; its tasks reopened; a "learn" task added |
| Runner | `modules/factory/runner.js` | One loop joining all of the above; closes an idea when its tasks are done |
| Numbers | `modules/factory/metrics.js` | No-touch share, false "done" rate, releases undone, cost and time per task, questions per day |
| Install kit | `modules/factory/init.js` | One command drafts the settings file, ignores private copies, makes a plan file, says what is left |
| State | `modules/factory/store.js` | Everything on disk (`~/.local/share/watchpost-factory/`), never in an agent's memory |

## The settings file (`.watchpost/factory.json`)

`setup`, `check.quick`, `check.full`, `smoke`, `release`, `rollback`, `watch` (`command`, `minutes` ≤ 40,
`everySeconds`), `plan`, `protected`, `limits` (`builders` ≤ 3, `minutesPerTask`, `stallMinutes`,
`spendPerTaskUsd`, `spendPerDayUsd` — usage limits measured by the agent CLIs' own dollar estimate; on sign-in
nothing is charged per use — `attempts`), `ask_owner_when` (`[{ paths, why }]`), `knownBroken`
(`[{ test, why }]`, shown as warnings), optional `branch`, `builder`, `checker`. Commands are a shell line or a
list of words. A project without `release` stops at "checked and joined".

## Commands (`bin/watchpost-factory`)

    init DIR                     add the factory to a project
    check DIR [--run]            what is missing (with --run: runs the quick check too)
    idea DIR "words" --ledger R-…  record an idea in Noam's words
    plan DIR plan.json --idea ID   tasks with touches, done checks and hidden checks -> plan file + contracts
    run DIR [--release direct|build-manager|none]   builders, checker, join, release
    status [DIR]                 the numbers and the open questions
    entry DIR                    the build-manager entry made from the settings file
    release DIR SHA              release, watch, undo by itself (used as the build manager's release step)

Builders: by default the current default agent (`claude -p`); `scripts/factory/ollama-builder.js` uses a local
model for small tasks and trials. Checker: a different agent by name (default Codex for the AI judge); the
automatic checks decide everything they can.

## Safety stops (always wait for Noam)

**Rough Cut pilot: review only.** Use `bin/watchpost-factory review DIR refs/heads/BRANCH EXPECTED_BASE CANDIDATE`
with full saved commit IDs. This checks the destination still matches the expected base, the candidate is not
already included, and the diff has no structural whitespace errors. It does not run application code, approve a
change, amend a plan, merge, push, or deploy. Collect application test results separately in an isolated copy.
If the destination moved, refresh and review the new comparison; the original report is not an approval.
For this pilot the owner merges outside Watchpost. Factory runs, joins, direct release and Build Manager promotion
do not advance a Rough Cut destination, including another local worktree or a registration of the same repository
under a different name. This does not change standalone release scripts or GitHub branch protection.

Over a task's time or spend limit, three failed attempts, the daily spend ceiling, a change under an
`ask_owner_when` path, an undo that failed. They are stored as questions (`status` lists them) and never
continue by themselves.

## What is proven, and what is not

See the proof files. Honest limits:
- Proof builders are scripts and a local model; no cloud model was called (house rule). The default builder
  (`claude -p`) is wired but has not run inside the factory here.
- Spend per task is what the builder reports in its progress file; a builder that does not report counts $0.
- Watchpost and the second project were released to private live copies, not to the live install, until Noam
  says yes to switching a live release path.

## Roles (stage 9, approved by Noam 11.11)

Rules decide, AI does the creative and judgment work. `modules/factory/roles.js`:

- **Router (rules):** a task's kind comes from the files it touches: `riskyPaths` (and `ask_owner_when`) → risky,
  `screenPaths` (default: html, css, components, pages…) → screen, else code. A planner's label can only make it
  stricter; the rule runs again on the files actually changed.
- **Designer** (`designer` in settings): screen tasks get mockups and wait for Noam's pick on the board.
- **QA** (`qa`) and **reviewer** (`review`): run only after every automatic check passed, side by side; each
  writes a yes/no verdict file; no file = no. A "no" counts only for findings that name a broken scenario ("scenario N:", QA)
  or carry a real-risk tag ("bug:", "security:", "money:", "data:", "irreversible:", reviewer); anything else is logged and
  ignored, so a style-only "no" never blocks. They may not be the builder.
  A "no" goes back to the builder with the finding; risky changes still wait for Noam's yes.
- **Real cost:** every agent's own report (`total_cost_usd`) is kept per role and shown on the board.
- **Intake:** an idea's risk label is its strictest task; an idea the planner calls unclear pauses and asks Noam.

## Accounts: signed-in CLIs only, never paid credits (Noam, 11.11.2026)

"It should never use paid ctedits. Only cli auth." Enforced in code:

- No model-provider key, token or provider switch ever reaches an agent (`ANTHROPIC_*`, `OPENAI_*`, `*_API_KEY`,
  `*_AUTH_TOKEN`, Bedrock/Vertex/AWS/Google credentials, …), even if a project lists it (`modules/factory/agent-env.js`).
- Before a Claude or Codex agent starts (builder, AI judge, QA, reviewer, designer), the factory asks that CLI for its
  own sign-in status with the agent's environment: Claude must say `claude.ai` / `firstParty`; Codex must say
  "Logged in using ChatGPT". Otherwise, or if it cannot tell, the agent is not started and Noam is asked
  (`modules/factory/signin.js`). Local models and scripts use no account.
- Each run records its sign-in source; the board shows which accounts the agents ran on. Dollar figures are the
  CLIs' estimate of usage, not money charged.

## Continuing, faults, heavy checks and the live base (9.12.2026)

- **Continuing a stopped task** (`retry`, `recheck`, `reopen`, `limit … spendOverDayUsd`) always takes
  `--approval TOKEN`: the one-time token the hub mints from Noam's own tap on the card, bound to that task, action
  and attempt, used up on use (`modules/factory/approval-client.js`; fails closed). A message id or free text is
  never accepted; `--owner-approved` is refused. Only a short fingerprint of the token is recorded.
- **A fault of the factory itself is not an attempt** (`modules/factory/faults.js`): a builder lost when the factory
  restarted, a setup that failed before the builder started, a check copy that could not be made or whose setup
  failed, the factory's tester writing no test or not starting the app, checks that never got the project's lock.
  Such a run is `factory-fault`. Up to 2 a day per project the factory tries again by itself (a lost build is
  planned again, a check fault is checked again as it is); past that it stops building in the project and asks
  Noam once. His retry grants no extra attempt and checks a built change again instead of rebuilding it.
- **Heavy checks** (setup, quick, full, smoke, the check after a join) run one at a time per project under the
  factory's lock, inside the project's own lock when `check.lock` names one (words put before the command; it
  exits 75 while busy), under `nice -n 10` and `ionice -c3`. A lock still held after `check.lockWaitMinutes`
  (default 30) is a factory fault, never the change's. A check that fails while the machine is overloaded runs
  once more before it counts. A join that changed nothing (the main line had not moved) is not checked twice.
  The release check list runs at most 2 at a time when the machine is busy.
- **Build only from the live base**: with `liveSha` (a command that prints the live commit), a build whose start
  line does not contain the live version, or when it cannot tell what is live, starts nothing and asks once for
  the project. Building starts again by itself once the line contains what is live.
- **Every stop leaves a question** for the hub to send: attempts, time, spend, daily cap, sign-in, faults past the
  budget, live base, owner stops, a failed release, a joined change not released (busy or blocked) or not taken by
  the build manager.

## The switch, shadow mode and the way back (Noam 09.12.2026)

- **Switch per project** on the hub: off, shadow or enforce (`GET /api/factory/inbox/mode?project=`). The factory reads
  it before every step (`mode.js`); no hub, no key or a bad answer = shadow. Only enforce plans, builds, checks, joins or
  releases (`runner.js`, `scripts/release-desk.sh`). Agents read the same switch (docs/factory-agent-rule.md).
- **Shadow** (`shadow.js`, timer `scripts/systemd/watchpost-factory-shadow.timer`, every 15 minutes): each new commit
  on a project's line (shadow.json in the factory home) is replayed on a private `git clone --shared` under the factory
  home, never in the real repo (no branch, worktree, ref, push or release), with a throwaway port and store. The project's
  checks run under the machine's heavy lock at low priority, one replay at a time, only when the machine is quiet, no
  release of the project is running and no enforce project has work; at most $5 of estimated usage a day. A check that
  fails before the change too is a broken check: a factory fault. Today a replay runs the checks only; it does not run
  the planner or a builder.
- **Ledger**: each replay against what happened later (a revert, a commit naming it, or a fix of the same files within
  3 days = shipped a bug; 7 quiet days = fine): caught, false_blocks, missed, extra_minutes, extra_usd per month.
- **Streak and the 7 numbers**: clean replays in a row per project (any factory fault or factory wait timeout resets it
  to 0) and continues_without_token, stop_delivery_ack_5min, unreleased_live_versions (recorded, not counted in shadow),
  attempts_burned_by_faults, end_to_end_unsteered, failure_drills (6 drills, run again after each factory change),
  code_drift; a snapshot a day. `watchpost-factory shadow-report` gives it all as JSON for the board.
- **Lines and the way back**: one line a day (faults, agreement) and one a week (progress) through the hub's notify
  command (`WATCHPOST_FACTORY_NOTIFY`; without it they wait in shadow_lines for the hub). At 20 clean in a row and 14
  days all met: ONE safety question with the value numbers, saying plainly when the value is low. Noam's one-time token
  (action reconnect) sets enforce on the hub; declining keeps shadow.
- **Load**: locks per repo plus heavy slots per machine (`FACTORY_HEAVY_SLOTS`, default 1); light steps never wait for
  another project. Queue wait per task is recorded ('waited'); as a gate, a task that waits past limits.maxWaitMinutes
  (30) goes back to its agent ("factory wait timeout", counted against the factory).
