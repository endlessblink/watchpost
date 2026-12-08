# Factory pilot on the Desk, run 2 (8 December 2026)

**Result: the plan passed and a change was built and checked, but the hidden check rejected it. Nothing joined the
private copy, nothing was released. Total spend $3.22 of the $5 cap.**

**Why last night's run stopped.** The program that started the planner was closed while the planner was still
working, so no plan, cost or event was saved. Nothing in the factory was broken; I started it again in the foreground.
Claude and Codex were both on their subscription sign-ins.

**Stages**
| Stage | Result | Reason |
|---|---|---|
| Plan, round 1 (2 planner runs) | refused | judge: the cause was stated as proven and the test could reject a correct fix; then a factory rule: the title had 84 characters |
| Plan, round 2 (earlier plan reused) | refused | judge: two checks could pass without proving the behaviour |
| Plan, round 3 | accepted, then set aside by me | its check only crashed on today's code (voice part off in a fresh store, a page wait that never ends), so no fix could pass it |
| Plan, round 4 | **PASS** (TASK-3) | the check now fails on today's code for the bug itself: his message shows twice, and sent words come back into the box |
| Build, attempt 1 | built | Claude fixed dictated words returning to the box; typed messages unchanged |
| Hidden check | **rejected** | dictated case now passes; typed message still shows twice while a reply is pending and comes back after a reload |
| Browser walk, judge | not reached | they run only after the hidden check passes |
| Build, attempt 2 | stopped by me | its $2.20 limit would have broken the $5 cap; it had spent nothing |

**Cost and tokens per role:** planner (Claude) 5 runs, $2.64, 424,700 tokens. Plan judge (Codex) 5 runs, $0, 122,821.
Builder (Claude) 1 run, $0.58, 91,302. Total $3.22, 638,823 tokens.

**What blocked it, and the factory fixes (Watchpost main):**
- `0bbf2b5`: an overlong title is shortened, not refused; a written plan can be reused.
- `494fb6b`: a check that the Desk's runner refuses (a live release was running) no longer counts as "fails today".
- `f43448e`: one planner run per round, to stay inside a cap.
- `da66d10`: the judge sees how each check failed today, so a crash is not taken for the bug.
- `d43b09e`: a rejection names the test's own failure lines, not the server's tracebacks.

**Hooks:** none of Noam's hooks blocked a headless agent. No Desk code or test was changed and the live Desk was not touched.

**Next:** TASK-3 is paused, waiting for a retry. A third attempt now gets the exact typed-message failures.
