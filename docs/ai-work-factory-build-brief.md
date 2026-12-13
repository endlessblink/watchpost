# Build the AI Work Factory, end to end, with structured tasks

Noam's words (request R-26913, 2026-11-11): "Open a new instance with opus 5.5 and
let it build e2e with structural tasks"

## Your job

Build the factory described in `docs/ai-work-factory-plan.md` (this repo:
`/media/endlessblink/data/my-projects/ai-development/devops/watchpost`). Read that
plan fully first. Its decisions table is settled; do not reopen it.

Work through the plan's "Build order" stages 0 to 8, in order. A stage is finished
only when its "Passes when" check has actually been run and passed, with the output
kept as proof. Never report a stage as passing on reasoning alone.

## Structured tasks first

Before writing any factory code:

1. Read this repo's `CLAUDE.md` (Watchpost API, port 6010, always pass `cwd`).
2. Turn the build order into tasks in this repo's `MASTER_PLAN.md`, through the
   Watchpost task API, one parent task per stage and child tasks under it, each with
   its dependencies and its pass check written down before work starts. Table titles
   are at most 80 characters; details go in the `####` section.
3. Work only on tasks whose dependencies are done. Claim a task before starting it,
   close it only with proof. Commit per finished task with a plain message.

## What already exists (reuse, do not rebuild)

The plan's "What already exists here" table lists the pieces: the request ledger,
the task engine and ready list, `termfleet-child` / `termfleet-team`, the build
manager (`modules/build-manager.js`, `docs/build-manager-add-a-project.md`,
`docs/build-manager-projects.md`), the releases board. Read those before designing.

## Hard rules

- **Do not touch work in progress that is not yours.** At the time of writing the
  working tree has uncommitted changes in `flow/index.html`,
  `modules/build-manager.js`, `projects.json`, `skills/build-manager/SKILL.md` and
  `tests/unit/build-manager.test.js`. Find out whose they are (another agent may be
  mid-task) before editing those files; never revert, stash or commit them as yours.
- **`~/.watchpost` points at this repo**, so edits here change the running install.
  The build manager is live for Freelance Desk. Do your work in a worktree under
  `.worktrees/` and do not restart the build worker, change the live build-manager
  registry, or switch any project's release path without Noam's yes.
- No live or test calls to cloud model providers. Local Ollama only, minimal.
- No visible browser, no `tauri dev`, no driving his screen. Headless only.
- Never call bare `ffmpeg`. Never commit secrets.
- Start other instances only with `termfleet-child spawn`, never tmux or nohup.
- Push nothing and open no pull request unless Noam asks.

## Stop and ask Noam (button question, one at a time)

- Stage 0: before removing or retiring any existing list, hook or file. Listing them
  and making other lists read-only views is fine; deletion is not.
- Stage 5: before the generalized release manager replaces what serves Freelance
  Desk today, and before any deliberately bad release is tried on a live project.
- Stage 6: the choice of the second trial project (must be a different kind of
  project from Watchpost).
- Stage 7: show a mockup of the board and get his pick before building any screen.
- Anything that spends money, is public, messages people, deletes data, or cannot
  be undone.

Everything else: decide, do it, and carry on. Do not stop between stages to ask
whether to continue.

## Reporting

Noam is a product manager; he does not read code or run commands. Keep `Goal:` and
`Task:` lines current. Use `termfleet-say` for short progress he can see on his
phone. When a stage passes, one or two plain sentences: what is now true, and what
he can look at (with a working link). Mark request R-26913 with `termfleet-asks`
when there is something real for him to try.

## Done means

Stages 0 to 8 each passed their check with kept proof, the factory ran idea-to-live
on two different kinds of project, and the numbers listed in the plan are visible
on the board. If something cannot be finished, say exactly what and why; do not
round it up to done.
