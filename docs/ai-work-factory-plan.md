# AI Work Factory — plan

Written 2026-11-11. Status: plan only, nothing built yet.

## What it is

One pipeline that takes an idea and carries it to a live, checked change with as
little of Noam's attention as possible, and that can be switched on in any
software project by adding one small settings file.

    idea -> plan -> tasks with "done" checks -> builders -> independent checker
         -> release -> watch -> report

An honest limit: no factory "works perfectly". What this plan promises instead is
measured reliability: every stage has a pass/fail check, the numbers are shown on
the board, and the factory is only called project-agnostic after it has run on two
projects of different kinds.

## Decisions Noam made (interview, 2026-11-11)

| Question | Decision |
|---|---|
| What work does version one cover? | Software projects first. Other work (video, content, courses) later, as add-ons. |
| How far without him? | Goes live by itself when every check passes and the change can be undone. Stops for anything that costs money, is public, or is hard to undo. |
| Where is the one true task list? | Each project's own plan file. The shared queue and the boards only read it. |
| How many builders at once? | Small and capped: up to three per project, only on tasks that do not touch each other, each with a spend and time limit. |
| Build new or grow what exists? | Grow it from Watchpost. |

Decisions taken by Claude without asking (safe to change later):

- Builders keep the current default agent; the checker is a different agent or model
  from the builder, never the same one.
- First trial project is Watchpost itself; the second must be a different kind of
  project (different language and release style), picked when stage 6 starts.
- Any new or redesigned screen gets a mockup and Noam's pick before it is built.

## What outside research says actually makes this reliable

Sources are listed at the end. The systems that hold up share six things:

1. **"Done" is written before the work**, in a form a machine can check.
2. **The checker is not the builder.** Agents grade their own work too kindly.
3. **The builder cannot see or edit the final checks.** Otherwise it games them
   (deleting tests, placeholder code — measured, not a rumour).
4. **Plain automatic checks first**, an AI's opinion only where nothing else works.
5. **State lives on disk, not in an agent's memory**: plan, task graph, progress,
   so a crash or a fresh agent loses nothing. One fresh agent per task.
6. **Each builder works in its own private copy**, and changes join through one
   queue, one at a time, with automatic search for the change that broke things.

Known ways these factories fail, each of which gets a guard below: saying "done"
early, tampering with tests, drifting from the plan, builders colliding, runaway
cost, stalls, and flooding the owner with questions.

## What already exists here, and what is missing

Already working (reuse, do not rebuild):

| Stage | Existing piece |
|---|---|
| Intake in his words | Request ledger (termfleet-asks, hold-the-ask) |
| Planning | Interview and plan skills; starter plan creation in Watchpost |
| Tasks and dependencies | Per-project MASTER_PLAN.md, Watchpost task engine and "ready" list |
| Starting agents | termfleet-child, termfleet-team |
| Test and release | Watchpost build manager: quick and full lanes, retry, culprit search, release, fixer agent |
| Reporting | Releases board, Flow view, lane-status |
| Approvals | Owner-words record, screen gate |

Gaps the factory must close:

1. Release works for one project only (Freelance Desk). No other project has
   "test this exact change" and "release this exact change" commands.
2. Nothing joins the stages. Idea, plan, tasks and builders are separate manual steps.
3. No required review step between a saved change and the release manager.
4. Builders share one working folder. Only testing is isolated today.
5. Nothing watches a project after release; undo is left to each project.
6. Five separate views instead of one report.
7. Several task lists each claim to be the real one.

## Design

### The per-project settings file

The only thing a project must add: `.watchpost/factory.json`. Everything else is
shared.

| Field | Meaning |
|---|---|
| `setup` | Prepare a fresh copy of the project |
| `check.quick` | Fast checks, under two minutes |
| `check.full` | Full checks for one exact change |
| `smoke` | Start the thing and prove it responds |
| `release` | Put one exact change live |
| `rollback` | Undo the last release |
| `watch` | How to tell, after release, that it is still healthy |
| `plan` | Where the project's plan file is |
| `protected` | Paths builders may never edit (checks, secrets, release scripts) |
| `limits` | Builders at once, time per task, spend per task and per day |
| `ask_owner_when` | Extra safety stops for this project |

A project that leaves `release` empty still gets everything up to "checked and
ready"; it simply never goes live by itself.

### The stages

| # | Stage | What happens | Guard against |
|---|---|---|---|
| 1 | Intake | Request stored in Noam's words with an id | Forgotten or shrunk requests |
| 2 | Plan | Short interview only on real gaps; plan sized to the job (a small fix gets three lines, not a document) | Over-heavy specs |
| 3 | Work contract | Each task gets its "done" checks before work starts. Final checks are stored outside the builder's copy | Early "done", test tampering |
| 4 | Dispatch | Ready tasks (nothing blocking them) go to fresh builders, each in its own private copy under the project's `.worktrees/`, max three | Collisions, lost context |
| 5 | Build | Builder works one task, records progress on disk, may not touch `protected` paths | Drift, tampering |
| 6 | Check | A different agent runs the hidden checks and uses the running thing like a user would. Automatic checks decide; AI opinion only for what cannot be automated | Self-grading |
| 7 | Join and release | Existing build manager: one change at a time, culprit search, release when green | Broken main line |
| 8 | Watch | Health watched for a set time after release; unhealthy means automatic undo and a reopened task | Silent breakage |
| 9 | Report | One board: built, live, stuck, waiting for Noam. Questions are batched; only safety stops interrupt | Owner overload |
| 10 | Learn | Every failure that reached release becomes a new permanent check | Repeat failures |

### Safety stops (always wait for Noam)

Spending money, anything public, messages to people, deleting data, changes that
cannot be undone, touching secrets, a task over its spend or time limit, and three
failed attempts on the same task.

### Watchdogs

Per-task time and spend limits, stall detection (no progress for a set time),
automatic retry with back-off, then stop and report. A daily spend ceiling per
project that pauses the factory, never silently continues.

## Build order

Each stage ends with a check that either passes or does not.

| # | Stage | Passes when |
|---|---|---|
| 0 | One truth. Project plan becomes the only task list; other lists become read-only views; dead pieces listed for Noam's approval before any removal | One task changed in the plan shows the same everywhere |
| 1 | Settings file plus a "factory check" command that inspects a project and says exactly what is missing. Trial: Watchpost | The check passes on Watchpost and correctly fails on a project with no test command |
| 2 | Work contract and hidden checks | A builder that deletes or edits a check is caught and the task is rejected |
| 3 | Dispatcher with private copies, cap, limits, watchdogs | Three independent tasks run together with no collision; a deliberately stuck one is stopped and reported |
| 4 | Independent checker as a required gate before release | A change with deliberately faked "done" does not get through |
| 5 | Release manager opened to any project, plus watch and automatic undo | A deliberately bad release on Watchpost is undone by itself |
| 6 | Second trial on a different kind of project, using only the settings file | Goes idea to live with no factory code changed |
| 7 | One board and batched questions (mockup first) | Noam can see the state of both projects in one place |
| 8 | Install kit: one command adds the factory to a project | A fresh project is onboarded in under fifteen minutes |

Stage 6 is the real proof of "works in any project". Until it passes, the factory
is proven on one project only.

## The numbers on the board

- Share of tasks that went live with no touch from Noam
- False "done" rate (said done, failed the checker)
- Releases undone automatically
- Cost and time per task
- Questions asked of Noam per day

## Risks and open points

- **Projects with weak checks.** The factory is only as reliable as a project's
  checks. The "factory check" in stage 1 must say so plainly instead of pretending.
- **Cost.** Builder plus checker costs several times a single agent. Limits are
  part of stage 3, not an afterthought.
- **Cloud model calls for testing** are not allowed from here; any trial that needs
  one is run by Noam or uses the local model.
- **Not verified:** the outside research could not use search (the local search
  service returned nothing), so it rests on known primary sources and may miss
  tools released after mid-2026. Two source pages were blocked and are quoted
  second-hand.
- **Later, not now:** non-software work (video, content), and running across the
  second machine.

## Sources

- StrongDM software factory — https://factory.strongdm.ai/ and https://simonwillison.net/2026/Feb/7/software-factory/
- Attractor — https://github.com/strongdm/attractor
- Beads — https://github.com/steveyegge/beads
- Gas Town — https://github.com/steveyegge/gastown
- Ralph loop — https://ghuntley.com/ralph/
- Anthropic, long-running harnesses — https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Anthropic, harness design — https://www.anthropic.com/engineering/harness-design-long-running-apps
- Anthropic, C compiler — https://www.anthropic.com/engineering/building-c-compiler
- Harness engineering (Fowler) — https://martinfowler.com/articles/exploring-gen-ai/harness-engineering.html
- OpenAI Symphony — https://github.com/openai/symphony
- Cursor, scaling agents — https://cursor.com/blog/scaling-agents
- Devin performance review — https://cognition.ai/blog/devin-annual-performance-review-2025
- ImpossibleBench (test gaming) — https://arxiv.org/abs/2510.20270
- AGENTS.md — https://agents.md/
