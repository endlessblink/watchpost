# Factory reliability roadmap

Noam approved stage 1 on 09.12.2026: "build it if it's needed and worthwhile; create documentation to come back to later".
The research behind it: https://claude.ai/artifact/7PyZ9CBCnc63rMaCcF6XJQ

Each item has a gap number, the fix, and the principle behind it. Stage 1 is built. Stages 2-4 wait until Noam picks them up.

## Stage 1 (built, 09.12.2026)

| Gap | Fix | Principle |
| --- | --- | --- |
| G1 | One release ledger (`release_ledger` in the factory store). It holds factory releases, hand releases through `release-watchpost.sh` and `release-desk.sh`, the Desk's `releases/` folders and its check-list receipts (read only). Fields: project, sha, who, when, how, request, lease. CLI: `watchpost-factory ledger record / live / list`. | One record of what went live, and who put it there. |
| G2 | The live watchdog runs every 10 minutes (`watchpost-factory-watch.timer`). It compares each project's live sha with the ledger and sends one line per unknown sha. Watchpost's live sha is the commit its checkout held when the service last started. | Anything live must be accounted for. |
| G3 | Releasing a sha that is already live answers "already live" and runs nothing. | Releases are idempotent. |
| G4 | Right before the irreversible step, `release-watchpost.sh`, `release-desk.sh` and the factory release (`release.js`) ask the hub whether lease N of REQ-n is still valid (`watchpost-factory lease-ok`). They refuse if it is not, or if the hub does not answer. A hand release with no request is allowed outside enforce and goes in the ledger as "hand". | Fencing tokens: a stale holder never acts. Fail closed. |
| G5 | Single retry owner. The build manager no longer requeues "busy" (`BUSY_REQUEUES = 0`) and the release scripts fail fast with a reason. Only the factory retries. Safety stops (protected files, a check that also fails when run alone) are never retried. | One layer retries, so retries never multiply. |
| G6 | Nightly backup at 03:17 (`watchpost-factory-backup.timer`). It takes an online SQLite backup of every factory database (never `cp`), runs `PRAGMA integrity_check` on each copy, and keeps 14 days in `~/.local/share/watchpost-factory/backups`. A monthly restore drill (`watchpost-factory-restore-drill.timer`, the 1st at 04:10) restores the newest backup into a temp folder and checks it. | A backup counts only once it has been restored. |

## Stage 2: close the remaining race windows

| Gap | Fix | Principle |
| --- | --- | --- |
| G7 | Check the lease before `git push` too, not only before the release. | Fence every outside-visible write. |
| G8 | Merge-queue rule: a change reaches main only after its checks pass on top of the current main. | Test what will actually ship. |
| G9 | One shared "heavy" command. Every agent and script runs full suites through it (lock, nice/ionice, load guard) instead of its own copy. | One gate, not many similar ones. |
| G10 | The factory updates its own code only when idle (no run, no release, no replay). | Never change the engine mid-flight. |
| G11 | A weekly end-to-end card to Noam's phone: one small request goes all the way to a shadow release, and the card shows whether it passed. | Prove the whole path regularly, not its parts. |

## Stage 3: bound every failure

| Gap | Fix | Principle |
| --- | --- | --- |
| G12 | An overall deadline per run, and on timeout a process-group kill (no orphans left holding locks). | Every wait has an end. |
| G13 | A half-open circuit breaker per project: after repeated failures it stops sending work, then lets one trial through. | Stop hammering what is broken. |
| G14 | A per-test flakiness log, with a time-boxed quarantine (a flaky test is skipped for N days, then must pass again). | Name flaky tests; never ignore them forever. |
| G15 | An error budget: too many failed or undone releases in a week demotes the project from enforce to shadow, and Noam is told. | Autonomy is earned and can be lost. |

## Stage 4: learn on purpose

| Gap | Fix | Principle |
| --- | --- | --- |
| G16 | Automatic failure drills: the factory breaks a copy on purpose (a dead hub, a full disk, a stale lease) and checks that it reacts correctly. | Test the safety nets, not only the happy path. |
| G17 | A per-agent baseline: how often each agent's work passes, and how long it takes, so a drop is seen. | Measure each worker against itself. |
| G18 | An overlap check between tasks: two tasks touching the same files are not run at the same time. | Find conflicts before they happen. |
