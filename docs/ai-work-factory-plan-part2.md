# AI Work Factory — part 2: the four missing pieces

Noam, 11.11.2026: "then lets do all of this properly and structurally with research... this are the exact things I
built ai factory to do". Part 1 (stages 0-9) is done with proof, including undo on the running Watchpost
([proof](factory-proof/README.md)). What stops the factory from taking Desk fixes end to end:

1. Nobody turns an idea or an investigation into tasks: every plan so far was written by hand.
2. Desk is not on the factory, and the factory never released through the live build manager.
3. The tester that uses the app was a stand-in script.
4. Nothing checks the outside world (job sites, accounts) safely, where many Desk failures come from.

Same rules as part 1: agents only on signed-in CLIs, headless only, the factory's rules decide and AI only writes or
judges, every stage ends in a check that passes or does not, and paid or live steps wait for Noam's yes.

## What the research says (short)

- **Plans need checks that fail first.** In bug-fix research the accepted standard is a "fail-to-pass" test: it must
  fail on today's code and pass after the fix (SWT-Bench, TDD-Bench, Google's agentic bug reproduction). Agents write
  such tests only 20-30% of the time unaided, so the check has to be *run*, not trusted. One test can cover only one
  face of a problem (2026 study), so a plan judge also compares tasks against the request.
- **Planner, builder, evaluator are separate agents that agree on "done" before work** (Anthropic, harness design for
  long-running apps, March 2026: planner expands the request, builder works in sprints, evaluator drives the running
  app with Playwright and they agree "sprint contracts" first).
- **A browser agent should write the test, not be the test.** Playwright 1.56+ ships planner, generator and healer
  agents: one explores the app and writes a plan, one turns it into ordinary Playwright test files, one repairs them.
  The release gate is the plain test run (same result every time), with trace and screenshots as evidence.
- **Outside sites need three layers.** Saved-page tests catch our own parsing mistakes but stay green when a site
  changes; small live "known answer" checks (canaries) catch site changes; production numbers (records per source,
  share of fields filled, against the last weeks) catch quiet decay. Live checks must be rare and budgeted
  (vendor and practitioner write-ups, not peer-reviewed).

Sources: [SWT-Bench](https://alphaxiv.org/abs/2406.12952), [TDD-Bench Verified](https://alphaxiv.org/abs/2412.02883),
[Agentic bug reproduction at Google](https://arxiv.org/html/2502.01821), [Otter](https://arxiv.org/html/2502.05368v2),
[fail-to-pass is not enough (2026)](https://arxiv.org/html/2603.07326v1),
[Anthropic harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps),
[Playwright test agents](https://playwright.dev/docs/test-agents),
[Zyte: testing scrapers](https://www.zyte.com/learn/how-to-test-web-scrapers-during-development/),
[Scrapfly: testing before production](https://scrapfly.io/blog/posts/how-to-test-web-scraper-before-production).
Not verified: the Anthropic post was read through search summaries only; the scraper practices are from blogs.

## Stage 10 — Planner and investigator

**What it does.** Takes an idea, a bug report, or "investigate why X keeps failing" plus where to look (the plan, git
history, logs, Noam's request notes). An agent writes: findings grouped by root cause, then tasks. Each task names
the part of Noam's words it serves, its files, its dependencies, and its check *as a runnable test file*.

**Rules, not AI, accept the plan:**
- Fixed format; every task has a runnable check; size limits per task.
- **Fail first:** each new check is run on today's code and must fail (a "guard" check for something that works is
  allowed only if marked so). A check that already passes, or cannot run, sends the plan back with the reason.
- **No invented scope:** a task that cannot point to Noam's words or to a finding is refused.
- **Second opinion:** a different agent (Codex) reads request + plan and answers PASS or FAIL: missing parts,
  invented parts. Two FAILs wait for Noam.
- The accepted checks are stored outside the builders' copies (stage 2's hidden checks), so builders cannot edit them.

**Passes when:** on a private copy with three planted bugs, the planner's tasks each come with a check that fails on
the buggy code and passes after the known fix; a plan with an invented task and a plan with a vague check
("works well") are both refused by the rules. First with a script and a local model, then one real run on Noam's
signed-in accounts (his yes first).

## Stage 11 — A real tester that uses the app

**What it does.** For a screen task (and risky ones that change behaviour), after the automatic checks pass: an agent
opens the running copy in a headless browser (Playwright), walks the flows the task changed, and **writes them as an
ordinary Playwright test**. The factory, not the agent, runs that test three times; it must pass every time. The
trace and screenshots are kept as evidence on the board. If the app changed on purpose, a repair step may update the
test, but only within the task's own flows. Tests that pass are kept in the project, so the same walk guards every
later change.

**Passes when:** on a private copy, a change that passes every unit test but has a dead button (or wrong text on
the screen) is rejected by the tester with a screenshot, and the correct change passes, three runs out of three,
with no visible window. One real-agent run on sign-in (his yes first).

## Stage 12 — Safe checks of the outside world

**What it does.** A project's settings can name its outside sources. For each source, three layers:
1. **Saved pages** — real pages captured once and kept in the project; parser checks run on them in every build.
   No network.
2. **Known-answer canaries** — a small live fetch of a few hand-checked records, on a schedule, under a hard budget
   per source and per account per day. Builders and testers never call outside sites; only this scheduled step does.
   Sources with account risk (LinkedIn) are saved-pages only unless Noam says otherwise, following his LinkedIn
   safe-reading rules.
3. **Production signals** — records found per source, share of fields filled, compared with the last weeks. A drop
   counts as unhealthy in the release watch (so a release that quietly breaks a source is undone like a crash), and
   between releases it opens a task with the new saved page attached, ready for the planner.

**Passes when:** with a local fake job site: a parser change that breaks on a saved page is caught in the build; a
layout change on the fake site is caught by the canary and opens a task with the new page; a canary over its daily
budget is refused; a release that drops one source's records to zero is undone by itself.

## Stage 13 — Desk on the factory, through the live build manager

**What it does.** Desk gets its settings file, made from what the live build manager already runs for it (its test
suite and restart). The factory sends joined changes to the live build manager (one change at a time, culprit
search, release when green), adds Desk's health watch and source signals (stage 12) for automatic undo, and reports
on the board. The build manager code itself is owned by the Watchpost build track; this stage only adds an entry and
uses its submit route, coordinated with that session.

**Steps:** factory check on Desk says what is missing → trial on the Desk sandbox entry (never releases) → Noam's yes
→ one small real Desk fix from idea to live.

**Passes when:** one real Desk task goes idea → plan → build → judge → tester → live build manager → live → watched,
with no hand edits; and a deliberately bad Desk change is undone by itself (on the sandbox, or live only with his
yes).

## Order and the first real job

10 → 11 → 12 → 13, each with its own proof file next to part 1's. The first real job for the finished factory is the
Desk reliability plan now being written in its own session: its findings become stage 10's input, and its fixes are
built by the factory once Desk is switched on.

## Waits for Noam

- Each real-agent trial (stages 10, 11): runs on his signed-in accounts, uses plan usage.
- Stage 12 live canaries on real sites, and anything touching LinkedIn.
- Stage 13: switching Desk's release path to the factory, and any live bad-release test on Desk.
