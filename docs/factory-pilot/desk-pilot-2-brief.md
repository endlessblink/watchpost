# Factory pilot on the Desk, run 2 (brief for a headless agent)

Run 1 (docs/factory-proof/desk-pilot-2026-12-07.md) stopped at the plan: the judge refused a server-only plan for a
chat-window bug, then a task that only added a test. Fixed in Watchpost commit e22bdff: a screen task must list
"scenarios", which the factory's tester walks in a headless browser; the planner and judge are told so.
Do not ask Noam to run anything. Write a one-line progress note after each step.

1. `git pull -q` in this Watchpost repo, then run `node node_modules/vitest/vitest.mjs run tests/unit/factory-planner.test.js`
   (must pass).
2. In the Desk repo (`/media/endlessblink/data/my-projects/ai-development/bots+automation/desk`), on branch
   `factory/desk-onboarding`, give the factory what a screen task needs, in `.watchpost/factory.json` only:
   - `"app"`: how a built copy starts on a free port with a throwaway store, e.g.
     `{ "start": ".venv/bin/python -m desk.server --port {port}", "ready": "/", "env": { "DESK_DATA": "<a fresh temp dir>", "DESK_TESTS": "1" } }`.
     First check that this really starts the Desk page in a copy without a model sign-in (the chat may answer from the
     tests' stand-in or not at all; the bug is about Noam's own message showing twice, which needs no model answer).
     Adjust until it starts; note what you used.
   - `"qa": { "name": "codex-tester", "mode": "playwright", "argv": [...] }`, a different agent from the builder (Codex,
     signed in, as the plan judge), allowed to write only the test file named by FACTORY_UI_TEST.
   Commit on that branch. Do NOT touch Desk code, do NOT restart the live Desk.
3. Re-plan and run TASK-1 (Noam's duplicate-message idea, already recorded) on the private copy `factory/pilot-private`
   with the updated settings, `--release none`. Same caps as run 1: stop if the task's spend estimate passes $5.
4. If a hook of Noam's blocks the run, stop and name it with its exact message; do not disable it.
5. Report under 300 words, plain language, to `docs/factory-proof/desk-pilot-2026-12-07-run2.md` in this repo: did the
   plan pass, did a change pass hidden checks, the browser walk and the judge, did it join the private copy, tokens
   used, and what is still missing before the factory runs Desk tasks on its own every day.
