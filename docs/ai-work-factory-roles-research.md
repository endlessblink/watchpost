# AI Work Factory — roles, router and models (research, 2026-11-11)

Question from Noam: which models do what, what is the router, which kinds of agents build and review (UX, UI,
developer, QA…), and what is the loop when something fails. Today the factory has one kind of builder and no
router; this is the proposed addition. Nothing here is built yet.

## What the evidence says, in short

- **Split by job, not by discipline.** The systems that work split *planning*, *doing* and *judging* (Cursor:
  planners, workers, a judge; Anthropic: planner, generator, evaluator). Splitting one change between a "UI agent"
  and a "backend agent" loses context and produces clashing decisions (Cognition, "Don't build multi-agents").
- **The judge must use the running app.** Anthropic's evaluator clicks through the app with Playwright and files
  bugs against an agreed contract; apps that only passed code tests "still had real bugs when you actually tried
  to use them".
- **Separate builder and judge; a model grading its own work is too kind** (Anthropic). Cursor found different
  models are best at different roles and now picks a model per role.
- **Less structure than you'd think.** Cursor removed its "integrator" role (it caused bottlenecks). A study of
  1,600 multi-agent runs found most failures come from bad role design, agents misaligning, and weak verification.
- **Hidden scenarios beat tests that live in the code** (StrongDM): end-to-end user stories kept outside the
  builder's reach.

## Recommended roles

| Role | What it does | Model | Its gate (must pass before the next step) | When it fails |
|---|---|---|---|---|
| Planner | Idea → short spec, tasks, done tests, hidden user scenarios, and a role label per task | Strongest available (Claude Opus class) | Every task has done tests, touched files, a role; every screen change has a design step | You get one batched question only if the idea is unclear |
| Designer | Only for new or changed screens: two mockups in your design rules | Claude with the design skill | **You pick one** (existing house rule) | Back to the planner if you reject both |
| Builder | Builds one task in its own copy; gets a "UI" or "developer" brief depending on the label | Claude (default model) | Its own tests green, says done | Retry with the reason; 3 strikes → you |
| Checker | Hidden tests + project tests + "does it start" on a fresh copy | No AI | All green, nothing protected touched | Back to the builder with the error |
| QA | Uses the running app like a user (headless browser), walks the hidden scenarios, keeps screenshots | A different family from the builder (Codex / GPT) | Every scenario passes | Back to the builder with the bug report and screenshot |
| Reviewer | Reads the change for security and money risks; only on risky paths | Different family (Codex / GPT) | No blocking finding | Back to the builder; a dispute → you |
| Release + watch | Live, watch health, undo by itself | No AI | Healthy for the watch window | Undo, reopen, add a lesson test, tell you |

## The router (one rule)

The planner labels each task when it writes it: **screen** (anything you see), **code** (logic, data, scripts) or
**risky** (money, public, deletes, secrets, the server). Screen tasks go designer → builder (UI brief) → checker →
QA. Code tasks go builder → checker, plus QA when the app has a screen they affect. Risky tasks add the reviewer
and your yes. A path rule backs the label up: a task touching page or style files is treated as a screen task
even if the planner said "code".

## The failure loop

1. A test fails → the same builder retries with the exact error.
2. QA finds a bug → the builder retries with QA's bug report and screenshot.
3. The reviewer blocks → the builder retries with the finding.
4. Three failed attempts on one task → it stops and asks you: retry, change, or drop.
5. The builder says the task itself is wrong or impossible → it goes back to the planner (not retried blindly).
6. You reject both mockups → the designer tries again with your words; a second rejection goes to the planner.
7. After release, unhealthy → undo by itself, task reopened, a lesson test added, you are told.

## What NOT to add, and why

- Separate UX, UI and frontend agents working on the same change: they lose each other's reasoning (Cognition).
  One builder with the right brief does it; design decisions happen before, in the mockup you pick.
- An integrator or merge agent: the join step already does this without AI (Cursor removed theirs).
- Agents debating each other in chat: costly, and a top cause of multi-agent failure in the MAST study.

## Open questions for you (at most 3)

1. QA and reviewer on Codex (a different family from the Claude builder): OK?
2. Mockup pick for every screen change, or only for new screens and redesigns?
3. Cost: QA and the reviewer roughly double the cost of a screen task. Keep $5 per task, or raise it?

## Sources

- Anthropic, harness design for long-running apps (planner / generator / evaluator; Playwright evaluator):
  https://www.anthropic.com/engineering/harness-design-long-running-apps
- Anthropic, multi-agent research system: https://www.anthropic.com/engineering/multi-agent-research-system
- Cursor, scaling agents (planners, workers, judge; model per role; integrator removed): https://cursor.com/blog/scaling-agents
- Cognition, "Don't build multi-agents" (shared context, actions carry decisions): https://cognition.ai/blog/dont-build-multi-agents
- Cemri et al., "Why do multi-agent LLM systems fail?" (MAST, 1,600 traces): https://arxiv.org/abs/2503.13657
- StrongDM software factory (scenarios kept outside the code, satisfaction): https://factory.strongdm.ai/
- Not verified here: claims that a reviewer from a *different model family* catches more than one from the same
  family (practitioner advice, no benchmark found). MetaGPT / ChatDev role papers were not re-read for this note.
