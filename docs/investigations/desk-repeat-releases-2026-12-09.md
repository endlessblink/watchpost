# Who kept releasing f25be60 to the Desk, and should the old build manager stay (9.12.2026, read only)

## Finding
The repeated f25be60 releases were run by hand by another agent, not by a service and not by the factory.
- The release running at 00:46 (pid 1903379) is a plain `bash scripts/release.sh` in the desk repo.
- Its parent is a Claude desktop Code session (local session 91f472bd-6b59-4fa0-b00e-154ed2078a34).
  That session was spawned at 18:25Z by coordinator session_01BqB5Rc7Q3Qk28LGRHHaejH, the thread for the Desk's new design.
- That session merged Desk PR #5; f25be60 is that merge.
- It ran release.sh itself at 19:14, 19:22, 19:25, 19:30, 22:41 and 22:46 UTC, matching every failed release.
- My first answer, that the old Watchpost build worker did it, was wrong.
  That worker watches only freelance-desk, a different repo, and its last job was on 30.11.

## The five questions (about the old build manager, watchpost-build-worker)
1. It is the older Watchpost build manager, not the factory.
   - It was added in 6853274 on 10.11.2026, with watch-only mode in ce22333 the same day.
   - The worker is scripts/build-manager-worker.js, and the logic is modules/build-manager.js.
   - The dashboard starts it as a systemd unit, in modules/build-manager.js:1299-1305.
2. It queues a release by polling, not through a hook.
   - Every 9 s, watch() checks each project marked `watch: true` and submits its newest tip if that tip was not checked under the current settings.
   - See build-manager-worker.js:52 and build-manager.js:233-245.
   - Only freelance-desk has watch on. The Desk is not in its list.
3. It does not retry a failing sha.
   - latestChange() skips any sha it already has (build-manager.js:241).
   - Only "busy" outcomes are queued again, at most 3 times (MAX_ATTEMPTS, build-manager.js:37 and 898-905).
   - The f25be60 retries were the other agent repeating its own command.
4. Its failure messages go to an outbox, which posts them through `termfleet-team send` to the change's terminal or the agent's inbox (build-manager.js:92 and 629-653).
   - For the Desk runs nobody was told, because a hand-run release.sh tells no one; only the agent that ran it saw the tail.
5. Locks:
   - The old worker locks only its own lanes (phase-*.lock in its state folder, build-manager.js:425).
   - The Desk's release.sh holds activation.lock plus the `running` file (desk scripts/release.sh:14-15 and 41-44). release-desk.sh goes through that same script, so two Desk releases never run at once; the second is refused.
   - The factory's hidden checks wait for `running` to go (contract.js busy wait).
   - They do not collide. What hurts is that any agent can start a Desk release at any time, outside the factory, and the factory then waits for it.

## Old build manager duties, and whether the factory covers them
| Duty | Factory today | To move it |
|---|---|---|
| Check and release freelance-desk on every save of main (quick and full checks, restart) | No: the factory releases only tasks it built | Register freelance-desk as a factory project; its release step stays its own script |
| After-live checks with per-test blame (5bd1c7f) | Partly: release.js watches health and undoes by itself, but does no per-test blame | Port afterLive/afterBlame into the factory's release watch |
| Culprit search (bisect) when the line goes red | No | Becomes unnecessary once only checked factory work reaches main; otherwise port it |
| Fixer agent for a broken release (S2.108) | Partly: a failed check reopens the task for the factory's own builder | Retire it; the factory's retry plays that role |
| Messages to the agent who broke it (outbox) | The factory asks Noam via questions | Keep one alert path: the factory's questions |
| Marks plan items built when live (markBuilt) | release.js reopens tasks on undo; the join marks done | Check that freelance-desk's plan marks still happen |
| /builds board (build-manager.html) and /api/builds | The factory board | Point /builds at the factory board, then remove it |

## Plan (not applied)
1. One release path. Each project's release script refuses to run unless the factory calls it (FACTORY_TASK set and a joined run for it).
   - An agent that runs it by hand gets one clear line: go through the factory.
   - For the Desk this is a Desk change, so it goes through the factory as a task.
2. The old worker never releases a main tip unless a Watchpost task for that change is approved.
   - Until it is retired: turn freelance-desk's `watch` off and make promote() refuse any change without an approved task.
3. Give up after 2 failures on the same sha.
   - In the factory release runner and in release-desk.sh: a sha that failed release twice is refused until Noam approves a retry.
4. One alert to Noam per stuck release, through the factory's question list, never once per attempt.
5. One shared release lock per project, in the factory's home.
   - Everything that releases or runs heavy checks takes it: release-desk.sh, the factory runner and the old worker while it lives.
   - The project's own lock stays as a second guard.
6. Retire the old build manager: move freelance-desk onto the factory, then stop the service and turn off its start from the dashboard.
   - Backup: its state folder copied to a dated folder.
   - Rollback, one line: `systemctl --user start watchpost-build-worker` (or re-enable the dashboard start).
