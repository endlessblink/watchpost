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

## Recheck and release with Noam's approval (2026-12-08 10:47–11:04)

Noam approved it with the card "כן, לבדוק ולשחרר" ("Yes, recheck and release"), message
`cmsg_01GHE3kwCp1ohcu7ngkCaRrgVSnUhu2WekCSkaHmGZ5dRd`. I ran `docs/factory-pilot/release-task-3.sh`, which stops at the first failure.

| Step | Result | Why |
|------|--------|-----|
| Recheck allowed | yes | run 3 was set back to "built" with Noam's message id |
| Hidden check, Desk checks | passed | as in attempt 3 |
| Browser walk (new tester: real Desk, no fakes, voice on) | **rejected**, 0 of 3 runs | see below |
| Judge, join, apply on top of live, Desk release | **not run** | the script stopped at the first failure |

**Released: no.** The live Desk is still `releases/acc0d5a` and `desk.service` is active.

**Why the walk failed. These failures are in the walk, not in the fix:**
1. **The copy's assistants never answered.** The app log for the built copy shows "claude … did not answer, chatgpt … did not either" on every turn. The tester's own note says its Claude login had expired. The test required a real assistant reply after each message, which the task does not ask for, so each typed-message case ended on the Desk's "problem" mark.
2. **Dictation returned no text.** The browser's fake microphone sends a tone, and the real transcriber turns a tone into "". Every dictated case failed at "the transcribed words are not empty".
3. **Factory bug: the before-the-change copy of the test sits inside the test folder.** The run on the fixed code ran it too, so failures from the old code were counted against the fix.

Because of items 1 and 2, the "must fail on today's code" check was also meaningless: today's code failed for the same outside reasons, not because of the duplicate bug.

**Cost:** $0 and no new cost rows. The builder was not run again, and the tester (Codex) runs on subscription.

**Next, factory side only:**
- Keep the before-the-change test outside the folder the after run reads.
- Tell the tester that a built copy has no signed-in assistant and no real speech, and that it may check only what the task changes: the message appears once after leaving and returning, and after a reload.
- Have the walk count a failure on today's code only when it fails on the duplicate itself.

The saved fix (`48cf769`, branch `factory/task-3-a3`) still applies cleanly on top of live. Rechecking it again would need a new OK from Noam.

## Walk fixed, last recheck (2026-12-08 11:09–11:22)

**The walk fix (factory code only, watchpost 6fefb7b, with tests):**
- The before-the-change copy of the walk now runs beside the test folder, and the file filter is exact, so only the change's own walk runs against the fix.
- A built copy can now get files and stand-ins for outside services. The Desk's factory settings, on the private pilot branch at a9b4a9b, use two seams the Desk already has, so no Desk code changed:
  - its own recorded test model, which always replies "Noted." after about 6 seconds;
  - a stand-in speech helper, which always returns "dictated check sentence".
- I checked both by hand on a copy: the reply came from the "recorded" model, and dictation returned the fixed words. No cloud call was made.
- The brief now says to assert only what the scenarios promise, never the reply's words, and passes on the Desk's notes.

**Last recheck,** under the same card (`cmsg_01GHE3kwCp1ohcu7ngkCaRrgVSnUhu2WekCSkaHmGZ5dRd`):

| Step | Result |
|------|--------|
| Hidden check, Desk checks | passed |
| Walk on the code before the change | **failed on all 5 cases**, as it should: the old code shows the bug |
| Walk on the fix | **4 of 5 cases passed**. Typed and dictated messages show once after leaving, coming back and reloading, at 390 and 1440 wide. |
| Failing case | Scenario 2: send a typed message, then reload while the reply is still coming. After the reload, the chat showed **neither the message nor the typing dots**, and the box was empty. On the old code the same step put the message back in the box. |
| Judge, release | **not run**. The run stopped at the first failure. |

**Released: no.** Live is still `releases/acc0d5a` and `desk.service` is active.

**Reading:** this time the walk failed on the task's own promise, not on its own setup. The saved fix most likely loses a message from view while its reply is pending and the page is reloaded. Under the coordinator's rule there is no third recheck. Fixing this needs a new build attempt, which needs a new OK from Noam.

**Cost:** $0. The builder was not run, and the tester (Codex) runs on subscription.

## New build, attempt 4: every check passed, joined, not released (2026-12-08 11:23–11:44)

The coordinator asked for a new build attempt that also fixes "reload while the reply is pending", with no release.

**Factory changes, pushed to watchpost main:**

| Commit | What it does |
|--------|--------------|
| b735955 | The next builder gets, word for word, the browser walk that rejected the last attempt. |
| 31140dc | Tampering is judged from where the run started. The first try of attempt 4 was refused as "edited protected .watchpost/factory.json", but that edit was my own earlier settings commit on the pilot branch, made before the run started; the builder touched none of it. |
| 342ed70 | A tampering rejection that the check, judged again, no longer finds may be checked again. Real tampering still never passes, and a test proves it. |

**Attempt 4:**
- The builder (Claude) started from the saved fix, with the failing walk and a note in its brief.
- It made commits `a411091` and `61773c7` on `factory/task-3-a4`, changing `desk/agent.py`, `desk/server.py`, `web/app.js` and the voice part. No tests or settings were changed.
- Cost: $0.63 and 82,403 tokens.

| Check | Result |
|-------|--------|
| Tampering (fixed check) | clean |
| Hidden check, Desk quick and full checks | passed |
| Walk on the code before the change | **failed on all 6 cases**, as it should |
| Walk on the change | **3 of 3 runs passed**. This includes the case that failed before: send, reload while the reply is pending, and the message shows once with the typing dots. |
| Judge (Codex) | passed |
| Joined to `factory/pilot-private` | yes, `beb322e` |

**Released: no**, as asked. This is a different change from the one Noam approved for release.
- Live is still `releases/acc0d5a`.
- A dry check, run in a throwaway copy that I then removed, showed the two commits apply cleanly on top of live, and the hidden check passes there.
- The release command is ready, not run: `docs/factory-pilot/release-task-3-a4.sh <Noam's approval id>`. It stops at the first failure and keeps the old release.

**TASK-3 total by the CLIs' estimate:** $2.13 of the $5 cap (builder attempts 1, 3 and 4). The tester and judge are on Codex's subscription. No money was charged.

## Release of attempt 4 with Noam's approval: stopped by a Desk check (2026-12-08 18:20–18:26 Israel time)

Noam approved it with the card "כן, לתקן ולשחרר" ("Yes, fix and release"), message `cmsg_01GHE3kwCp1ohcu7ngkCaRrgEnNT9PWLTQ1JT5axfMtRBu`. I ran `docs/factory-pilot/release-task-3-a4.sh` with that id.

| Step | Result |
|------|--------|
| Run 4 joined in the factory | yes |
| Fix applied on top of live `acc0d5a` | clean; candidate `978a6f5` on branch `factory/task-3-a4-release` |
| Hidden check on that candidate | passed |
| Desk `scripts/release.sh`, all checks | **failed** at the check named "regular": `FAIL full phone light: a tap on a closed ring did not open it` |
| Pointer swap, restart, push | **not done**: release.sh stops before the swap |

**Released: no.** Live is still `releases/acc0d5a`, `desk.service` is active, and the live Desk answers (`/api/release` returns 200).

**Flaky, or caused by the fix?** I reran that one check by itself, three times on each:

| Code | Runs passed |
|------|-------------|
| The candidate | 2 of 3 (counting the release run, it failed 2 of 4) |
| Live code `acc0d5a`, in a throwaway copy I then removed | 3 of 3 |

So the fix most likely makes this check unstable. The likely cause is a line the fix adds to the page: while a sent message is still pending, it reloads the page's state every 1.5 seconds, and a reload can redraw a ring the check had just opened back to closed. The factory's own checks do not include this Desk check, which is why attempt 4 passed in the factory.

**Not done:** checking live after a release, because there was none.

**Next:**
- A new build attempt that keeps the reload fix without the repeated reloading, for example by stopping the follow-up once the reply lands, or by not redrawing over an open ring.
- That attempt should get this failing check as its lesson.
- Then release again through the same path.
- TASK-3 has used $2.13 of its $5 cap.

## Release checks inside the factory, then attempt 5: stalled, nothing released (2026-12-08 18:45–19:45 Israel time)

**Closing the gap. Factory code is pushed to watchpost main, up to cf8aece; the Desk settings are `f81f8c3` on the pilot branch.**
- The Desk's full check in the factory is now its whole release list: every `check` line of `scripts/release.sh`, 109 runs, run inside the built copy with a throwaway logs folder and the Desk's own guard that his folders are unchanged.
  - The ring check runs 3 times, alone, after the others, and all 3 runs must pass.
  - Any other failed check gets one lone rerun before it counts.
  - The one check that needs the live install ("store", the trial of his store's move) is left to the release itself.
- Why it works this way: on unchanged live code, the ring check and the calm-return check timed out among four parallel jobs. In that setting, a failure said nothing about the change.
- With these rules, live code `acc0d5a` passed all 109 runs. One check, "share", needed its lone rerun.
- On the old attempt-4 fix, the runner also failed the ring check, and once the "keep" check ("the words did not survive a reload after the failed send").
- `reopen`: a joined task that the release refused opens again only with Noam's approval id, and the refusal becomes the next builder's lesson.

**Attempt 5:**
- Reopened with the ring-check lesson: no periodic refresh, use a targeted update, keep the keep check passing.
- The builder (Claude) started at 19:30 and saved nothing and wrote no progress. The factory's 15-minute stall watchdog stopped it at 19:45.
- No change was made, there is nothing to check, and no cost was recorded: a stopped Claude run does not report one.

**Released: no.** As the coordinator's rule says, a failure stops the work here, with no further attempt. Live is still `releases/acc0d5a`.
TASK-3 spend recorded so far: $2.13 of the $5 cap (attempt 5 recorded none).

**What a next try would need,** if Noam wants one:
- a longer stall limit for this task, or a builder that writes its progress note;
- the same lesson.

## Attempt 6 (8.12.2026, 20:17–20:49 Israel time): rejected at the full check; stopped for good; nothing released

- Factory change first (commit 68aaf22): one task may have its own stall limit (`watchpost-factory limit DIR TASK stallMinutes N`, 1–120; the global default is unchanged). Files the builder edits in its copy now count as progress. The brief names the progress file and says to update it at least every 5 minutes. Factory unit tests: 127 pass; one unrelated failure in the Factory page test comes from other people's uncommitted page edits.
- TASK-3 stall limit set to 30 minutes, for this task only. One more attempt was approved with the same ring lesson. The builder ran on the subscription.
- The builder finished in 10 minutes (commit 51ce8bd on `factory/task-3-a6`, only `web/app.js`, +25/−1): a reload while a reply is pending now follows only the last exchange, with no periodic refresh.
- The full check (the whole Desk release list, the ring check 3 times alone):
  - **ring check (`regular`) passed 3 of 3**;
  - `zones` and `talk-stays` failed once among the parallel jobs and passed alone;
  - **`gate` failed, alone as well**: "this change touches what the model is given on 7 cases (A1 A2 A3 A4 D1 D2 D3): they need a live run on chatgpt/gpt-6.1-sol … The release waits for it."
- My reading: the change touches only the page script, which the model is never given. The real release run of attempt 4 (on Noam's own home) printed "no case is touched by this change". So the gate's refusal most likely comes from the factory's sandboxed home: a different model or different given text is seen there. It does not come from this fix. It still counts as a failed check. As instructed, I stopped here: no recheck, no further attempt, no live model run.
- Live Desk is unchanged: `releases/acc0d5a`, `desk.service` active. Logs: `/media/endlessblink/data/.dev-tmp/endlessblink/tmp.OoOf3InPDb`.
- To release this fix later, two things are needed:
  - the factory must run the gate against Noam's real model setting (or the gate is run on the release path only, as release.sh already does);
  - a fresh approval to try again.

## Evening 8.12: gate quirk fixed, checks extended after Noam hit the bug live, attempt 7 passed everything, release blocked by the line it was built on

- **Gate refusal (attempt 6) was a factory copy problem.** The Desk gate picks 12 rotated cases by the git date each recording was last committed. The factory's check copy was a one-commit archive, so every recording looked new and non-measurement cases were picked. Fixed: the check copy is now a local clone with real history (ccc73a4). On the fixed copy the gate says "no case is touched" (reproduced both ways).
- **Recheck rule** (157aac1): with Noam's approval and a stated factory fix, a full-check refusal may be rechecked; every check runs again.
- **Another session's Desk release (f25be60) ran 4 times, 21:14–21:39, and refused heavy checks beside it.** The factory now waits it out, both in the release-check runner (cc63028) and in the hidden checks (9b3e1c7). That release never went live: its keep check failed twice and two checks timed out.
- **Noam, live (19:35Z):** a message stood twice, was answered twice, and earlier sent words were back in the box. The TASK-3 hidden check now also covers four cases:
  - D: the answer to a send is lost;
  - E: the same send arrives twice;
  - F: send is pressed twice;
  - G: two devices.
- **Fail-first on attempt 6:** D refills the box; E keeps the message 2 times; G refills the other device's box.
- **Attempt 7** (3bdb0e4 on f97a30e): every send has its own id, the Desk keeps and answers an id once, the page asks before putting words back, and another device drops sent words. The factory recorded:
  - the hidden check passed (all cases A–G);
  - the full Desk release list passed, with the ring check 3 times;
  - the browser walk failed on the base and passed 3 of 3;
  - the tester and the judge said yes;
  - the change was joined as 06d7cfc.
- **Release refused before anything changed (live stays acc0d5a).** The pilot line forks from 656613f, not from the live acc0d5a: live is on a separate branch with 20 newer commits. Putting the change on live conflicts in web/app.js. Releasing code that the factory never checked on live's line would be wrong, so I stopped.
- **Prepared, not built:**
  - the pilot copy is now on `factory/pilot-live` = acc0d5a + the factory settings commits only;
  - TASK-3 is reopened with the lesson to port attempt 7 onto that line, resolving the web/app.js conflicts, and to run every check again.
- **Blocker:** today's Desk factory spend is $6.45 by the CLIs' estimate, over the $5 daily cap; TASK-3 total is $3.81 of $5. Attempt 8 needs Noam's OK to go over today's cap, or it can wait for the next day.
- `release-desk.sh` (84814e0, 143ec4f) releases any joined task as one commit on live, after its hidden checks pass again: `FACTORY_TASK=TASK-3 bash scripts/release-desk.sh <approval id>`.
- `factory/desk-onboarding`: commit 9c4db12 (settings as on the pilot); `watchpost-factory check` says READY.
- I did not create `wip/projects-20261208-2114`. It was made at 21:14:22 by the session that released f25be60, and holds 4a4b023 (the projects part).
