# Factory pilot on the Desk, attempt 3 (8 December 2026)

**Result: the fix passed the hidden check (the bug is gone in the factory's own test), but the browser walk failed, so
the change was not joined to the private copy. Nothing released; the live Desk was not touched. Spend $0.92 of the
$5 cap for this attempt.**

Noam approved on a card: push Watchpost main (done, `746c8e7` on GitHub) and run attempt 3 within a new $5.

**Before the build.** The factory offered "Retry" but had no way to do it. Added `watchpost-factory retry`
(`f963cec`): one more attempt, same limits, and a note to the builder with what the check really said in attempt 1.

**Stages**
| Stage | Result | Reason |
|---|---|---|
| Build (Claude) | built, $0.92, 101,700 tokens | three files: dictated words leave once sent (attempt 1's idea), and the page no longer draws a pending message twice or refills the box after a reload |
| Hidden check | **passed** | typed and dictated, phone and computer width: the message stands once and the box stays empty |
| Browser walk, first try | rejected, not the change's fault | the Codex tester "wrote no test": Codex's own shell does not pass the factory's settings on, so it never saw where to write it (reproduced) |
| Factory fix | `48816ae` | the tester's brief now names the file and the app address; its output is kept |
| Recheck of the same change | `bf858d1` | a change rejected only because the factory's tester failed is checked again as it is, with no new build |
| Browser walk, second try | **rejected**, 0 of 3 runs | all 5 steps failed with "element not found" or timeouts. The tester's test replaced the Desk's server with its own fake answers and waited for things the page never shows; the voice part is off in a fresh copy, so there was no microphone button. The page snapshot shows the typed message **once**. |
| Judge | not reached | it runs only after the browser walk passes |

**Cost by role:** builder (Claude) $0.92 and 101,700 tokens; tester (Codex) 2 runs, $0 on subscription, about 102,000
tokens on the second.

**Verdict.** The fix very likely works: the planner's hidden check, which failed on today's code for exactly this bug,
now passes. The change stays out of the private copy because the factory's browser walk is not yet trustworthy
on the Desk.

**Still missing before daily Desk runs:**
1. The tester must test the real app, never a fake server, and must check its walk on today's code too (as plans do).
2. The Desk's start line for a built copy must switch on the parts a scenario needs (voice).
3. Then walk this same change again (it is saved on the branch `factory/task-3-a3`) and, if the walk and judge pass,
   join it to the private copy. Today's recheck rule refuses a failed walk on purpose, so this one needs Noam's OK.
