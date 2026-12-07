# Factory pilot on the Desk (brief for the agent in this terminal)

Noam wants the AI Work Factory (this repo: docs/ai-work-factory.md, docs/factory-proof/README.md) actually running on
the Desk. Start now; write a one-line progress note after each step. Do not ask Noam to run anything.

1. Find the freelance-desk repo on this machine. Run `node bin/watchpost-factory check <desk repo> --run` and note
   exactly what is missing.
2. Fix only the onboarding gaps the check names in the Desk repo's `.watchpost/factory.json` or `.gitignore` (the
   11.11 trial named: no setup line; builders' copies folder not ignored by git). Commit on a new branch
   `factory/desk-onboarding`. Do NOT touch desk_home code, do NOT restart the live Desk.
3. Pilot on a private copy, nothing released (`--release none`). Record this idea in Noam's words with
   `watchpost-factory idea`: "When I record or send a message in the Desk chat, switch to something else and come
   back, the message appears twice. It must appear once." Let the factory plan, build, check and judge it
   (Claude builder, Codex judge, on sign-in). Stop if the spend estimate passes $5.
4. If one of Noam's own hooks blocks a headless builder (sure / plan / no-patch / design / claim gates), stop and
   write which one and its exact message. Do not disable it.
5. Final report under 300 words, plain language, saved to docs/factory-proof/desk-pilot-2026-12-07.md: did the plan
   pass, did a change pass the hidden checks and the judge, did it join the private copy, tokens used, what is
   missing before the factory can run Desk tasks on its own every day.
