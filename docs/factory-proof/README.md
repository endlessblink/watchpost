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
| 5 | A bad release on Watchpost is undone by itself | Passed on a private Watchpost with a private build manager (a change that passed every check but crashed 8 s after start was undone; task reopened; lesson task added; Noam told). **Then passed on the running Watchpost (11.11, live run 3)**, see below | `stage5-undo.json`, `stage5-undo-live.json` |
| 6 | A second, different project goes idea to live with no factory code changed | Passed: Watchpost (JavaScript) and the Jellyfin worker (Python, Noam's pick), both on private live copies, local AI builder, no question to Noam | `stage6-watchpost.json`, `stage6-jellyfin-worker.json` |
| 7 | Noam sees both projects in one place | Passed: board A (Noam's pick) with both projects and all six numbers, desktop and phone width | `stage7-board.json` |
| 8 | A fresh project is onboarded in under fifteen minutes | Passed: one command, ready with its quick check run green, no hand-written settings; its first idea built by a local model (gemma4 e4b), checked and joined; whole run 66 s. Earlier runs with qwen2.5 7B onboarded fine but that model failed the idea three times (refused by the checker each time) | `stage8-onboarding.json` |
| 9 | Roles: rules route screen/code/risky; a screen task waits for the mockup pick; QA and reviewer send work back with the reason; real cost per role on the board | Passed (planner said "code" for all three tasks, the rules made them code, screen and risky; the screen task waited for the pick; QA rejected the first try for a missing title and it passed on the retry; the risky task was reviewed and then waited for Noam's yes; cost by role on the board). Agents were scripts; Noam's two answers were given by the script through the board route | `stage9-roles.json` |
| 10 | The planner's checks fail on the buggy code and pass after the known fix; invented tasks and vague checks are refused | Passed with scripts (10 checks) and with real agents: Claude planned all three bugs on the first attempt (42 s, about $0.27 of plan usage), Codex said PASS, all 3 checks failed first and passed after the known fix. A local model (gemma4 e4b) never wrote an acceptable plan, and none of its plans got through | `stage10-planner.json`, `stage10-planner-real.json` |
| 11 | A dead button that passes unit tests is rejected by a browser walk; the right change passes 3 of 3 headless | Passed with a script tester and with Claude as the tester (213 s): dead button rejected with a trace per run, test with no checks refused, correct change 3/3, a kept walk caught a later change that broke an earlier screen; no screen used | `stage11-tester.json`, `stage11-tester-real.json` |
| 12 | Saved pages, budgeted live canaries and source signals catch outside-site breakage safely | Passed against a local fake job site: broken parser caught on a saved page, a site redesign caught by the canary (new page kept, task opened, Noam told), over-budget and account-risk fetches refused, a release that dropped a source to zero undone by itself | `stage12-outside.json` |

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

## Real-agent trial 2, 11.11.2026: did not pass (Claude $0.78; Codex about 105,500 tokens, no dollar figure)

Noam's second yes (same limits), run after the clean-environment fix. Result in `real-agents-trial-2.json`:

- **Real Claude built it three times** (22-27 s and $0.24-0.27 each, $0.78 in all). Each time the **hidden test and
  the project's tests passed**: the only reason recorded against each attempt is the judge's, and any failed check
  would have been listed with it. The clean environment worked: no gate stopped the builders.
- **The judge step produced no readable verdict.** Real Codex ran three times (35,260 + 35,149 + 35,116 = 105,525
  tokens), but the only output the factory kept was Codex's own stop-hook lines and its token count. No PASS or FAIL
  text from Codex was captured, so whether Codex approved Claude's work is unknown. The factory then wrongly treated
  "no verdict" as a rejection, used up the builder's three attempts on it, and nothing joined.
- **Codex cost:** about 105,500 tokens; the Codex CLI prints no dollar figure, so the dollar cost is only on the
  OpenAI usage page and is not measured here.
- **Fixes, no paid run (75 factory tests pass):** the judge writes its final message to a file (`codex exec -o`, from
  the CLI's own help: "Specifies file where the last message from the agent should be written"); the verdict is read
  only from that answer and must be a last line of exactly `PASS` or `FAIL: <reason>`; "no readable verdict" is its
  own outcome: the same build is judged again (not rebuilt, the builder's attempts are not used), and after two
  unreadable verdicts it waits for Noam. Tests use captured Codex-style output (stop-hook lines and a token count on
  the second stream, the answer only in the file). A third paid run needs Noam's yes.

## Real-agent trial 3, 11.11.2026: PASSED (on sign-in; Claude about $0.26 of plan usage, Codex 35,651 tokens)

Noam's yes in this session ("Yes, run it"), after the sign-in rule and the judge fix. Result in `real-agents-trial-3.json`:

- Sign-in checked by each CLI before it started and recorded: builder **Claude on claude.ai (first party, Max
  plan)**, judge **Codex logged in using ChatGPT**. No provider key reached either agent.
- **Real Claude built the slug helper on the first attempt** (23 s), the hidden test and the project's tests passed,
  **real Codex judged it and answered PASS**, the factory read that verdict from Codex's answer file, and the change
  **joined** the private copy's main line. Whole run 70 s, one attempt.
- Usage: Claude reported about $0.26 (its own estimate on the signed-in plan, not a charge); Codex 35,651 tokens, no
  dollar figure.
- Seen in Codex's answer: it tried to record completion in TermFleet (its own instructions) and its read-only sandbox
  refused; nothing was written. Not a factory problem, but the judge prompt could tell it not to.

## Bigger real-agent trial, 11.11.2026: PASSED (sign-in only; about $1.38 of Claude plan usage)

Noam's yes ("Bigger real trial first"). One idea ("a title card: slug, word count and Title Case in one call") split
into four tasks on a fresh private project. Result in `real-agents-bigger-trial.json`:

- Three independent tasks (slug, word count, Title Case) were built by **real Claude at the same time**, each passed
  its hidden test and the project's tests, was judged by **real Codex (PASS)**, and joined one at a time with the full
  check again on top. The dependent task (the card) waited until all three had joined.
- The card failed once: its private copy started from the plan-time version, so its hidden test could not find
  `./slug`. The retry, told why, passed the hidden test, Codex and the join check. **Fixed since:** every builder's
  copy now starts from the newest main line (tested; stages 3 and 9 pass again).
- 5 builder runs, 4 tasks joined, no collisions, idea closed, every agent on sign-in (Claude claude.ai Max; Codex
  ChatGPT). Total 282 s. Usage about $1.38 by Claude's own estimate (not a charge); Codex reports tokens only.
- Not exercised in this trial: release, health watch and undo (no release step on a private copy); the design step,
  QA and reviewer (all four were code tasks, so the rule router sent none there). The plan was written as data by the
  planning Claude session.

## Stage 5 on the running Watchpost, 11.11.2026: PASSED on the third run

Noam's yes ("Prove undo on live"). Script `scripts/factory-proof-stage5-live.js`. A deliberately bad change (Watchpost's
"next task id" answers an error once the server has run 45 s) was saved on top of main, passed the project's quick,
full (314 tests) and smoke checks, and was put live on the running Watchpost (port 6010) by the factory's own release
step with the real settings (health every 30 s for 10 min, undo after two bad answers). The live build manager and
Freelance Desk were not used; the build worker kept running throughout.

- **Run 1: FAILED, and found a real flaw** (`stage5-undo-live-run1-failed.json`). The health watch caught the break,
  but another agent (the Release fixer) saved to main 30 s after the bad release, and the undo refused because newer
  work sat on top. The bad code stayed live about 2 minutes until it was undone by hand (`e35b5d1`). **Fixed**
  (`2d9743d`, Noam's yes): the undo now removes only the released change and keeps others' work; if the two clash
  it changes nothing and asks a person. Tested on a throwaway repository (fails on the old script).
- **Run 2: undo worked, notice missing** (`stage5-undo-live-run2-notice-missing.json`). Undone by itself in 93 s,
  but the board did not tell Noam: an unread notice from run 1 hid it (one open notice per kind). **Fixed:** one
  notice per release; test added (fails before the fix).
- **Run 3: PASSED** (`stage5-undo-live.json`). Live 17:16:27 UTC; "next task id" broken for users 17:17:12-17:17:57
  (45 s); undone by itself after 3 health checks (96 s from release); main's code back to before; Watchpost answering;
  learn task added; Noam told on the board; build worker untouched.
- On main's history: each bad change and the factory's undo commit right after it (`155f529`/`f6e4627`,
  `3be3748`/`57ac5b7`), plus run 1's by-hand undo. The learn tasks the runs added (TASK-1823 to TASK-1825) are about
  the deliberate breaks and were closed.

## Part 2 (stages 10-12), 11.11.2026

Plan: [../ai-work-factory-plan-part2.md](../ai-work-factory-plan-part2.md). Noam's yes for each paid trial.

- **Stage 10 real trial 1 failed because of the factory, not the agents** (`stage10-planner-real-run1-judge-misread.json`, Claude
  about $0.53): Claude's plan passed every rule, but the judge brief only named the plan file, and Codex judged the
  project's old test instead. Fixed: the plan itself is in the judge's brief. Trial 2 passed (above).
- **A local model exposed a real gap:** without the second opinion, a one-task plan for a three-bug request passed every
  rule. The plan judge is now required, and must be a different agent from the planner.
- **Stage 13 step 1, Desk on a private copy (Noam's yes "test copy first"; nothing live touched).** Script
  `scripts/factory-trial-desk.js`. Run 1 (`stage13-desk-trial-run1-refused.json`): the factory check named two real
  Desk gaps (no setup line; builders' copies folder not ignored by git), and the planner rule wrongly refused Python
  checks named by module (`python3 -m unittest tests.x`); fixed with a test. Run 2
  (`stage13-desk-trial-run2-plan-judged-wrong.json`): factory check ready, Desk's real saved AllJobs page passes with
  Desk's own parser, Claude's plan passed every rule, and Codex refused it twice ("the checks demand the wrong
  thing"), so nothing was built. Not verifiable afterwards because the plan files were not kept; the trial now keeps
  them. Next: the first real fix from the Desk reliability plan as the trial task.
- **Desk item 16.16 on the factory (Noam's yes; private copy; nothing released).** The factory claimed 16.16 ("a recorded
  sample and a contract test for every enabled job source") from the Desk reliability plan. Three runs, each finding
  something real: run 1 (`stage13-desk-16.16-run1-plan-refused.json`) showed the judge's critique was lost (only its
  last line was kept) and that Noam's request tracker recorded factory briefs as his words; both fixed (judge writes the
  whole review last and the planner gets it; the tracker skips factory agents, TermFleet exception E-20, 11 stray
  entries dropped). Run 2 (`...-run2-unclear-note.json`): a full plan was stopped because the planner put a side note
  under "unclear"; fixed (a note next to tasks is an assumption). Run 3 (`...-run3-needs-recordings.json`, Claude
  289,680 tokens, Codex 126,610 tokens): Codex refused the plan for a real reason: several sources have no recorded
  real page and the plan used stand-ins. 16.16 is not buildable offline until the missing sources are captured live
  under the polite and LinkedIn-safe rules, which needs Noam's yes. Released back to the Desk plan with that reason.
- **Usage in tokens** (Noam: "Why do you keep giving money value instead of tokens?"): every agent's tokens are now
  recorded beside the CLI's dollar estimate; the status command shows tokens first. The board sentence still shows
  the estimate until the design gate is passed.

## Sign-in source of the real-agent trials

Neither real-agent trial (1 or 2) recorded which sign-in its agents used. No provider key was set in this machine's
environment at the time, so they most likely ran on the CLI sign-ins, but that is not proven. From 11.11.2026 every
run records it, and the factory refuses to start a Claude or Codex agent that is not on its signed-in account. The
dollar figures in both trials ($0.91, $0.78) are Claude's own usage estimates, not proven charges.

## Shown only with stand-ins, or never run (exact list)

| Piece | What the proofs used | Never run for real |
|---|---|---|
| Builder | Real Claude: trial 1 blocked by inherited session settings; trial 2 built three times and passed the automatic tests; trial 3 built and joined (see above). Stages 2, 3, 4, 9: shell scripts. Stage 6: a small local model (qwen2.5 7B); stage 8: gemma4 e4b; both through Ollama | Claude as builder (the default, `claude -p`) |
| Planner | Every plan was written as data by this Claude session; the factory has no planner agent | A planner agent of any kind |
| Checker | Real: the automatic checks (hidden tests, project tests, smoke) are code and ran for real. Real Codex ran as the AI judge in trial 2 (no readable verdict) and in trial 3 (PASS, read correctly) | — |
| Designer | Stage 9: a script writing two HTML files | A real designer agent |
| QA | Stage 9: a script that greps the copy for a title | Codex (or any agent) driving the running app in a browser |
| Reviewer | Stage 9: a script that always says yes | Codex reviewing a risky change |
| Real cost per role | Stage 9: scripts printing a made-up `total_cost_usd` | Cost read from a real `claude -p` / Codex run |
| Noam's answers | Stage 9: the proof script answered the mockup pick and the risky yes through the board's answer route | Noam answering on the board |
| Release and undo | Stages 5, 6: private copies; stage 5 also through a private build manager. Stage 5 live: the running Watchpost, released by the factory's own release step | The real Jellyfin service, the live build manager |
| Stage 5 bad change | Written by the proof script, not by a builder | — |

## Honest limits

- Every builder in these proofs is a script or a small local model (qwen2.5 7B through Ollama). No cloud model
  was called (house rule). The default builder (Claude) and the AI judge (Codex) are wired but untried here.
- "Live" was always a private copy. Noam said "not yet" (11.11) to putting the factory on the running Watchpost;
  nothing running was changed.
- The local model needed exact task notes and sometimes failed a task three times; the factory correctly refused
  its wrong work each time and stopped to ask. Model quality limits the builder, not the gate.
- Cost per task is what a builder reports; the local model reports $0.
