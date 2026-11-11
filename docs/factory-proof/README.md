# AI Work Factory — proof of every stage

Build of [the plan](../ai-work-factory-plan.md), 2026-11-11, branch `factory/ai-work-factory`. Each stage's
"Passes when" check was run; the output is kept in this folder. How it works: [../ai-work-factory.md](../ai-work-factory.md).

| # | Passes when | Result | Proof |
|---|---|---|---|
| 0 | One task changed in the plan shows the same everywhere | Passed (6 write routes, 7 views). Before the fix, lanes and dependency counts disagreed. Old `bd` list removed on Noam's yes | `stage0-one-truth.json`, `stage0-one-truth-before-fix.json` |
| 1 | Check passes on Watchpost and fails on a project with no test command | Passed (Watchpost full suite and smoke green; cc-linux-enhancments copy named the missing test command) | `stage1-check.txt` |
| 2 | A builder that deletes or edits a check is caught and rejected | Passed (both tampering builders rejected with the file named; the honest one accepted) | `stage2-tamper.json` |
| 3 | Three tasks run together without collision; a stuck one is stopped and reported | Passed (8 s overlap, each changed only its file; stuck one stopped after 15 s and reported) | `stage3-dispatch.json` |
| 4 | A change with faked "done" does not get through | Passed (placeholder and empty "done" rejected; honest change joined) | `stage4-checker.json` |
| 5 | A bad release on Watchpost is undone by itself | Passed on a private Watchpost with a private build manager (a change that passed every check but crashed 8 s after start was undone; task reopened; lesson task added; Noam told) | `stage5-undo.json` |
| 6 | A second, different project goes idea to live with no factory code changed | Passed: Watchpost (JavaScript) and the Jellyfin worker (Python, Noam's pick), both on private live copies, local AI builder, no question to Noam | `stage6-watchpost.json`, `stage6-jellyfin-worker.json` |
| 7 | Noam sees both projects in one place | Passed: board A (Noam's pick) with both projects and all six numbers, desktop and phone width | `stage7-board.json` |
| 8 | A fresh project is onboarded in under fifteen minutes | Passed: one command, ready with its quick check run green, no hand-written settings; its first idea built by a local model (gemma4 e4b), checked and joined; whole run 66 s. Earlier runs with qwen2.5 7B onboarded fine but that model failed the idea three times (refused by the checker each time) | `stage8-onboarding.json` |
| 9 | Roles: rules route screen/code/risky; a screen task waits for the mockup pick; QA and reviewer send work back with the reason; real cost per role on the board | Passed (planner said "code" for all three tasks, the rules made them code, screen and risky; the screen task waited for the pick; QA rejected the first try for a missing title and it passed on the retry; the risky task was reviewed and then waited for Noam's yes; cost by role on the board). Agents were scripts; Noam's two answers were given by the script through the board route | `stage9-roles.json` |

Note on stage 6: the two trials once shared one factory record (so the board could show both), and the trial report listed every project's runs, so the Jellyfin proof showed a Watchpost task. The factory's own lookups always filter by project; the report now does too, and the Jellyfin proof was re-run in its own record.

## Real-agent trial, 11.11.2026: FAILED (cost $0.91)

Noam's yes: one small task, private copy, under $5, nothing live. Real Claude (`claude -p`, capped at $1.50 per
attempt) built; real Codex was to be the AI judge. Result in `real-agents-trial.json`:

- All three Claude attempts ended "builder ended without saying done"; the factory stopped after three, as designed,
  and asked Noam. Nothing was checked by Codex and nothing joined. Total 489 s, builder cost **$0.91**.
- Why: the builders inherited this desktop session's environment (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`), so
  Noam's task-list rule, which switches itself off for headless runs, treated them as desktop sessions and asked for
  a task-list tool they do not have.
- Fix: every agent the factory starts (builder, designer, QA, reviewer, AI judge) now gets a clean, explicit
  environment (`modules/factory/agent-env.js`): only paths, user, language, temp folders, the agent tools' sign-in,
  the `FACTORY_*` values, and names a project lists in `agentEnv`; never `CLAUDE_CODE_*`, `CLAUDECODE`,
  `CODEX_COMPANION_*`, `TERMFLEET_*`. Test: a builder started from a "claude-desktop" environment does not receive it.
  The factory check warns when it runs inside an agent session. Not re-tried: a second paid run needs Noam's yes.
- Still likely to stop a headless builder (read, not changed): these of Noam's gates have no headless exemption and
  only their own off-switches: the "sure" gate, plan gate, no-patch gate and design gate (block edits), and the claim,
  no-trial and plan-continue gates (block stopping). Whether factory builders should be exempt is Noam's decision.

## Real-agent trial 2, 11.11.2026: did not pass, because of a factory bug (cost $0.78 Claude + Codex unmeasured)

Noam's second yes (same limits), run after the clean-environment fix. Result in `real-agents-trial-2.json`:

- **Real Claude built it three times** (22-27 s each, $0.24-0.27 each, $0.78 in all) and every build **passed the
  automatic hidden tests and the project's tests**. The clean environment worked: no gate stopped the builders.
- **Real Codex judged all three** (about 35,000 tokens each), but the factory rejected all three: it read the verdict
  from the last line of Codex's combined output, and Codex prints its token count *after* its answer. So the factory
  read "35,260", not PASS or FAIL. Codex's actual answers were not kept. This is a factory bug, not a Codex "no";
  whether Claude's work would have passed the judge is unknown.
- Codex cost: **not measurable in dollars** from here. The Codex CLI prints only a token count; dollars are only on
  the OpenAI usage page.
- Fix (72 factory tests pass): the judge now writes its final answer to a file (`codex exec -o`), the verdict is
  read only from that answer (or the main output), never from progress or token lines, and the full answer is kept
  in the record. Two new tests mimic Codex's output. Not re-tried: a third paid run needs Noam's yes.

## Shown only with stand-ins, or never run (exact list)

| Piece | What the proofs used | Never run for real |
|---|---|---|
| Builder | Real Claude: trial 1 blocked by inherited session settings; trial 2 built three times and passed the automatic tests (see above). Stages 2, 3, 4, 9: shell scripts. Stage 6: a small local model (qwen2.5 7B); stage 8: gemma4 e4b; both through Ollama | Claude as builder (the default, `claude -p`) |
| Planner | Every plan was written as data by this Claude session; the factory has no planner agent | A planner agent of any kind |
| Checker | Real: the automatic checks (hidden tests, project tests, smoke) are code and ran for real. Real Codex ran as the AI judge in trial 2, but its verdicts were misread (see above) | A correctly read Codex verdict |
| Designer | Stage 9: a script writing two HTML files | A real designer agent |
| QA | Stage 9: a script that greps the copy for a title | Codex (or any agent) driving the running app in a browser |
| Reviewer | Stage 9: a script that always says yes | Codex reviewing a risky change |
| Real cost per role | Stage 9: scripts printing a made-up `total_cost_usd` | Cost read from a real `claude -p` / Codex run |
| Noam's answers | Stage 9: the proof script answered the mockup pick and the risky yes through the board's answer route | Noam answering on the board |
| Release and undo | Stages 5, 6: real code, but only on private copies (own port, own home); stage 5 also through a private build manager | The running Watchpost, the real Jellyfin service, the live build manager |
| Stage 5 bad change | Written by the proof script, not by a builder | — |

## Honest limits

- Every builder in these proofs is a script or a small local model (qwen2.5 7B through Ollama). No cloud model
  was called (house rule). The default builder (Claude) and the AI judge (Codex) are wired but untried here.
- "Live" was always a private copy. Noam said "not yet" (11.11) to putting the factory on the running Watchpost;
  nothing running was changed.
- The local model needed exact task notes and sometimes failed a task three times; the factory correctly refused
  its wrong work each time and stopped to ask. Model quality limits the builder, not the gate.
- Cost per task is what a builder reports; the local model reports $0.
