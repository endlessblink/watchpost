# Factory pilot on the Desk, 7 December 2026

**Result: stopped at the plan. Nothing was built or released.**

**Onboarding (done).** The Desk now lives at `bots+automation/desk`. The check named one gap: no factory settings file.
I added it on branch `factory/desk-onboarding` (one commit): setup line, quick and full checks, $5 spend caps, protected
tests, "ask Noam first" for config and release files, and git now ignores private copies. No Desk code touched, live
Desk not restarted. I worked in a separate copy because the live checkout holds other agents' unsaved work.
Still missing: the Desk keeps its task list out of git by design, so a fresh copy has no plan file (the pilot copy got an empty one).

**Pilot (private copy `factory/pilot-private`, release none).** Noam's idea is TASK-1, in his words.
- Run 1: Claude found a likely cause (recorded words stay held and return to the box). Codex refused the plan twice:
  tests covered only the server side, not the page, corrected transcripts or two recordings.
- Run 2 (with a pointer to the Desk's headless browser checks): refused by a factory rule, since one task named no files.

**Plan passed:** no. **Change passed hidden checks and judge:** none built. **Joined the copy:** no.
**Hooks:** none of Noam's hooks blocked a headless run.
**Used:** about 474,000 tokens (about $2.6 by the factory's estimate). Another round plus a build would pass $5, so I stopped.

**Missing before daily Desk runs:**
1. Planner must write page-level checks for UI bugs.
2. Test-only tasks must be accepted.
3. A plan file that works with the Desk's out-of-git plan.
4. A smoke check and release line (today changes stop at "checked and ready").
