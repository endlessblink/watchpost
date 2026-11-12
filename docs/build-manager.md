# One release desk (the build manager)

## In two minutes

Watchpost runs one build manager. Every saved change of a project is handed to it, and it alone decides what
goes live.

- **Order comes from the saved history.** Each change is built on the one before it, so "older" and "newer" are
  facts, not judgment. A late request for an older change can never roll the app back.
- **Two lanes.** A *quick lane* answers every saved change within a minute or two (the short checks that touch
  what changed). A *full lane* runs the complete checks on the newest change that passed the quick lane, one run
  at a time. A long run never delays the quick answer to the next change.
- **What passes goes live, always.** While a complete run is going, newer changes pile up behind it as one waiting
  item. When the run passes, that version goes live, then the newest waiting one is tested. Steady saving can no
  longer starve releases (the first version threw a finished run away whenever something newer had arrived).
- **What breaks is named.** Every red check is listed in one go, with the names of the failing tests. The manager
  walks back to the last change that passed the same checks. If exactly one change lies in between, that is the
  culprit. If several do, it tests the middle ones (bisecting) in spare time until one is left. The terminal that
  broke it is told once; every later terminal is told "not your change, it broke at X from terminal Y".
- **Flaky under load is not a failure.** A check on the retry list that fails is run once more with nothing else
  of the manager's running beside it. If it passes then, it is recorded as flaky and does not block.
- **Nothing gets silently stuck.** Interrupted checks start again by themselves (three times at most). A rewritten
  (amended) history is accepted from the released line. Only an interrupted *go-live* waits for a person.
- **A change anywhere can release.** The manager checks every saved change of the released line. Whether the app
  must actually restart is a separate rule per project (`restartWhen` / `restartUnless`), so a fix outside the app
  folder unblocks a release, and a test-only change is checked without restarting anything.
- **One view.** `/builds` in Watchpost: what is live, what is in progress, what is blocked and by which change.

Projects are either a **trial copy** (`sandbox`: checked, nothing real is released) or a **release project**
(`release`: after the complete checks its own release command is run). Since 10.11.2026 the real Freelance Desk is registered in
watch-only mode (`freelance-desk-watch`: its saved changes are checked on private copies and breaking changes
are named; nothing is released or restarted by the manager), beside the earlier trial copy. Moving the real Desk over is described in
[build-manager-desk-cutover.md](build-manager-desk-cutover.md) and is **not applied**.

## What is proven, and what is not

Proven (run `tests/unit/build-manager.test.js`, `tests/unit/build-manager-api.test.js`, and
`scripts/build-manager-desk-proof.js`; results of the last run are in the section "Evidence" below):

- one run per lane, never two workers; exact saved bytes are tested even while the folder keeps changing;
- newest state wins, older waiting runs are dropped, a finished run still goes live;
- the breaking change is named: directly, carried forward to later changes, or by bisecting;
- all failing tests of all red checks are reported in one run;
- flaky retry alone; interrupted work restarts; rewritten history; private branches are refused;
- a release step runs only when the app changed and a failed release step keeps the old version;
- on a private copy of the Desk with its real parity, hook-inventory and core checks: today's failure (an unlisted
  hook from one terminal blocking everyone) is named in the quick check, and the repair outside `desk_home/`
  releases.

Not proven yet:

- The **whole Desk suite** (browser tests, about 10 minutes) has not been run by the manager. In the cut-over the
  Desk's own test runner is called as one check, so this is proven in the trial stage of the cut-over, not here.
- **Push delivery to a terminal.** TermFleet refuses messages from a background program ("Exact supported agent
  input identity is unavailable"). Messages therefore also wait in an inbox per terminal
  (`watchpost-build inbox TERMINAL`, `GET /api/builds/inbox?terminal=…`). Until a terminal hook reads that inbox
  (part of the cut-over), "its terminal is told" means: the message is waiting and visible on `/builds`.
- No real app has been released by the manager.

## Review of the first version (commit 6853274) and what changed

The first version's own claims were re-checked and hold: its 33 manager tests passed, and its saved Desk-copy
proof (pass / fail / pass) reads back correctly. The review against the brief found these structural gaps; each is
fixed in `modules/build-manager.js` with a test for the whole class:

| Gap in the first version | Class of failure | Now |
|---|---|---|
| A fully tested version was thrown away when a newer change had arrived | Nothing goes live while people keep saving | A passing run always goes live (bors: one running batch, one waiting) |
| One line for everything: a new change waited behind a 10-20 minute run for its first answer | "A failure shows only after the full run" | Two lanes; quick answers during a full run |
| Blame only when the direct parent had been checked | "Nothing named the commit that did it" | Walk back to the last passing change; carry the culprit forward; bisect |
| A later terminal was told only "failed" | One terminal's break blocks everyone silently | "Not your change; broke at X from terminal Y" |
| A failure said only "check X (exit 1)" | One new failure per round | Failing test names of every red check, in the message |
| The message went only through a sender TermFleet refuses | The terminal is never told | Inbox per terminal as the reliable path; push stays best effort |
| After any restart the newest change waited for a manual retry | Silent stall | Checks restart themselves; only go-live waits for a person |
| An amended history was refused for ever | Silent stall | Accepted when it is the released line's tip |
| Any commit could be submitted | A private branch could go live | Only changes on the released line |
| Quick-check choice looked at the last commit only | Skipped commits escape the right checks | Looks at everything since the last submitted state |
| No way to release anything | The manager could not become the only way to release | `release` projects with a release step and a restart rule |
| A full copy of the project kept per job, for ever | Disk fills | Old copies removed; logs and results kept |
| A busy lock looked like a failed test | False blame | Recorded as interrupted and retried |

## Research and decisions

- [bors-ng: how it works](https://github.com/bors-ng/bors-ng#how-it-works): changes are tested in batches; "there
  will just be two batches; the one that's running, and the one that's waiting to be run (and is accumulating more
  and more pull requests)"; a passing batch lands; a failing batch is **bisected**; a batch of one "gets kicked
  back to the creator". This is the model of the full lane and of the blame.
- [bors reference](https://bors.tech/documentation/): explicit timeouts; `try` runs without landing; a note that
  the public instance is retired in favour of GitHub merge queues (the method stands, the service does not).
- [GitHub merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue):
  checks must pass "when applied to the latest version of the target branch and any pull requests already in the
  queue"; a build-concurrency limit; the option to merge a group when its last member passed is offered exactly
  for intermittent failures. Local linear history uses exact commits instead of synthesized merge groups.
- [Zuul gating](https://zuul-ci.org/docs/zuul/latest/gating.html): speculative parallel testing of dependent
  changes. Not used: one machine, and overlapping heavy runs are what made the Desk's browser tests time out.
- [Test impact analysis](https://martinfowler.com/articles/rise-test-impact-analysis.html): an explicit reviewed
  map from changed paths to checks; an unmapped change runs every quick check; selection speeds feedback and never
  replaces the full gate.
- [pytest: flaky tests](https://docs.pytest.org/en/stable/explanation/flaky.html): flakiness must stay visible.
  Only listed checks get one retry, alone; both results are kept; a pass on retry is labelled flaky. Nothing is
  quarantined or removed automatically.
- Not retrieved: Graydon Hoare's original "not rocket science" essay (URL unreachable); the rule is quoted from the
  bors documentation only.

Decision that differs from bors: changes are already saved on one line when the manager sees them, so a bad change
cannot be "kicked out" of the line. The manager names it and keeps the last good version live until a repair is
saved. Automatic reverts were rejected: they would rewrite other terminals' work without judgment.

## How it works (details)

- **State**: one SQLite file (`queue.sqlite`) under `~/.local/share/termfleet/watchpost-build-manager/`, plus one
  folder per job with its logs. One worker process holds `worker.lock` for its lifetime; every command runs under
  its lane's lock (`phase-quick.lock`, `phase-full.lock`) with an independent timeout, so a command orphaned by a
  dead worker still ends and a second worker cannot overlap it.
- **Job states**: pending → checking (quick) → queued → building (full) → deploying (release projects) → passed,
  or failed / superseded / interrupted. Helper runs that look for a culprit are jobs of kind `bisect`; they run
  only when no real change is waiting and never go live.
- **Exact copies**: each job is tested on a `git archive` copy of its commit, verified byte for byte, and
  fingerprinted again after the checks. Copies with tracked links, submodules or credential file names are
  refused.
- **Blame** (`blame`): walk the first-parent line back from the failed change; the first change whose recorded
  results for the same failed checks all passed is "good"; the oldest known-failing change after it is the
  culprit when nothing untested lies in between; otherwise the middle untested change is tested next.
- **Messages** (`outbox`): one row per job, terminal and kind (`result`, `culprit`, `found`). `notify` tries a
  TermFleet push three times; `inbox` returns unread rows whatever happened to the push.
- **Promotion**: after the complete checks, if the project has a release step and the restart rule says the app
  changed since the last released commit, the release commands run with the machine's normal environment and the
  variables `WATCHPOST_BUILD_SHA`, `WATCHPOST_BUILD_PROJECT`, `WATCHPOST_BUILD_REPO`, `WATCHPOST_BUILD_JOB`. Only
  then is the live receipt (`<project>/live.json`) replaced atomically. A failed release step leaves the receipt
  and tells the terminal.

## Operator reference

Configuration: `~/.local/share/termfleet/watchpost-build-manager/projects.json` (private, trusted, never taken
from an HTTP request). Restart Watchpost after changing it; a changed configuration is a new policy and old
verdicts are not reused.

```json
{ "projects": [ {
  "id": "example", "mode": "release", "repo": "/abs/path", "branch": "main",
  "quick":  [ { "name": "Lists", "argv": ["/usr/bin/python3", "-m", "unittest", "tests.lists"], "timeoutSeconds": 120, "env": { "PYTHONPATH": "src" } } ],
  "full":   [ { "name": "Suite", "argv": ["/bin/bash", "run_tests.sh"], "timeoutSeconds": 1800, "retryAlone": true,
                "host": true, "failurePattern": "^FAILED again: (\\S+)" } ],
  "deploy": [ { "name": "Release", "argv": ["/bin/bash", "release.sh"], "timeoutSeconds": 1800 } ],
  "impact": [ { "prefix": "docs/", "checks": ["Lists"] } ],
  "restartWhen": ["app/"], "restartUnless": ["app/tests/"]
} ] }
```

- **The worker lives in its own unit** (`watchpost-build-worker`, since 10.11): restarting Watchpost for a page or
  setting change does not touch a running test. After changing the manager's own code or `projects.json`, and only
  when nothing is being tested: `systemctl --user stop watchpost-build-worker`, then restart Watchpost (it starts
  the worker again within ten seconds).
- `laterExit: [codes]` on a check or release step: exit codes by which the project's own command says "busy, try
  later". The same change is queued again by itself (three attempts, only while no newer change waits); nobody is
  blamed.
- A submission may carry `agent` and `title`; the saved message may carry `Agent:` and `Title:` lines instead.
- `view.json` beside `projects.json` holds page settings per project: `title`, `releaseLog`, `practice` (hide),
  `plan` (the project's generated plan file, shown on the Plan tab) and `laneNames` (short lane names by number).
- `mode: sandbox` may not have `deploy` or `host` checks; `mode: release` must have `deploy`.
- `after: [checks]` (optional, Desk plan 16.6): checks run on the released copy right after it goes live (same
  shape as other checks; `host: true` only in a release project). They never block or undo a release. A failure is
  blamed per test from the after results of earlier live versions: the released change itself (`after` event, its
  owner told), an earlier single change (`after:<sha>` event, that change's owner told once), or nobody's change
  (`after:environment` when earlier live versions fail the same tests, `after:unknown` when there is no earlier run
  or the test went red in a release of several changes; only the watcher sees these). The newest change is never
  the default. The board's live card shows "After live: red". Changing `after` does not change the policy
  fingerprint, so nothing is checked again.
- `host: true` runs a check with the machine's normal environment instead of the private one (release projects
  only; needed when a project's own test runner needs its real tools).
- `env` on a check adds that project's own settings; `$PRIVATE` stands for the job's private folder. The manager
  itself passes nothing project-specific.
- `watch: true` makes the manager pick up the newest saved change of the project by itself (no hook needed; no
  terminal is known that way).
- `retryAlone: true` is the flaky retry list. `failurePattern` (one capture group) names failing tests; without it
  the unittest, pytest, vitest and Desk retry formats are recognized.

```bash
# from the Watchpost repository, with the runtime the service uses
~/.local/bin/node node_modules/vitest/vitest.mjs run tests/unit/build-manager.test.js tests/unit/build-manager-api.test.js
~/.local/bin/node bin/watchpost-build status
~/.local/bin/node bin/watchpost-build submit PROJECT FULL_SHA [TERMINAL]
~/.local/bin/node bin/watchpost-build inbox TERMINAL [--ack]
~/.local/bin/node bin/watchpost-build retry JOB
~/.local/bin/node scripts/build-manager-desk-proof.js        # fresh proof on a private Desk copy, about 10 minutes
```

`scripts/build-manager-desk-sandbox.js run` only re-reads the first version's saved proof.

## Evidence

Run on 2026-11-10 against this machine.

- **Manager tests**: 48 pass (29 manager, 19 HTTP). Whole Watchpost suite: 203 pass, 3 fail in pages this lane
  did not touch (one agent-track markup check, two project-filter checks); the same three failed before the lane.
- **Status page**: opened headless at desktop and phone width after the service restart: no page or console
  errors, no sideways scrolling, the old trial records shown in plain words.
- **First version's saved proof**: reads back as pass / fail (named) / pass, live on the repaired version.
- **Fresh proof on a private Desk copy** (`scripts/build-manager-desk-proof.js`, Desk commit of 10.11 about
  11:45, real parity, hook-inventory and core checks, 1012 core tests):
  1. The untouched copy passes all three checks and becomes the copy's live version. (The first attempt failed
     here: one Desk health test needs `PYTHONPATH=src`. The manager named that exact test; the setting now comes
     from the project's entry.)
  2. One terminal adds an unlisted hook, another saves an unrelated note after it: the first is failed and named
     as the first failing change within the quick check (under a second of checks), the second is told "not by
     your change" with the breaking change and its terminal, and the old version stays live.
  3. A repair saved outside `desk_home/` goes live (419 s, almost all of it the core suite).
  4. A version that finished its complete checks goes live although a newer change arrived meanwhile; the newer
     one follows.
  5. A break that only the complete checks see, buried under three later changes: the newest change fails with
     the test named (`test_deliberately_red`), the first answer is "one of 4 changes … narrowing down", and
     after two helper runs the answer is "broken earlier by <that change>; not caused by this change"; the
     terminal that saved the break is told it is blocking every later release.
  Rerun in full on 2026-11-10 15:15-15:55 on a copy of Desk commit `6b1becee`: "all five steps held".
