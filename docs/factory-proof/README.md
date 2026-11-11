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
| 8 | A fresh project is onboarded in under fifteen minutes | Passed: one command, ready (quick check run green), no hand-written settings, under a second; whole run 396 s. Extra step not passed: its first idea did not get through because the local 7B builder left stray dashes three times; the checker refused it each time and it stopped to ask | `stage8-onboarding.json` |
| 9 | Roles: rules route screen/code/risky; a screen task waits for the mockup pick; QA and reviewer send work back with the reason; real cost per role on the board | Passed (planner said "code" for all three tasks, the rules made them code, screen and risky; the screen task waited for the pick; QA rejected the first try for a missing title and it passed on the retry; the risky task was reviewed and then waited for Noam's yes; cost by role on the board). Agents were scripts; Noam's two answers were given by the script through the board route | `stage9-roles.json` |

## Honest limits

- Every builder in these proofs is a script or a small local model (qwen2.5 7B through Ollama). No cloud model
  was called (house rule). The default builder (Claude) and the AI judge (Codex) are wired but untried here.
- "Live" was always a private copy. Noam said "not yet" (11.11) to putting the factory on the running Watchpost;
  nothing running was changed.
- The local model needed exact task notes and sometimes failed a task three times; the factory correctly refused
  its wrong work each time and stopped to ask. Model quality limits the builder, not the gate.
- Cost per task is what a builder reports; the local model reports $0.
