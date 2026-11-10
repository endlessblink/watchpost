# Prompt for the Freelance Desk owner terminal

Paste everything below the line into the Freelance Desk terminal that owns releases.

---

Noam decided (10.11.2026, question card in the Watchpost build-track session: "Should the real Freelance Desk
releases move to the build manager today (as soon as one full test run through it passes), or after a day of
watch-only?" — his answer: "Move it today (Recommended)"; later: "lets get it done … the final plan is having all
future agents in all projects using this reliably"). Your part is the Desk side. The Watchpost build-track
instance does the Watchpost side and never edits the Desk.

Read first:
- `/media/endlessblink/data/my-projects/ai-development/devops/watchpost/docs/build-manager.md` (top section, two minutes)
- `/media/endlessblink/data/my-projects/ai-development/devops/watchpost/docs/build-manager-desk-cutover.md`
  (written before your new `scripts/release_queue.sh`; the idea holds, the script names are yours to map)
- Live view of what the manager already sees of the Desk (watch-only, switches nothing): http://localhost:6010/builds

What the build manager does: it takes each saved change of the Desk's main folder in order, runs a quick check
within minutes, runs the full tests on one exact version at a time, then calls the Desk's own release step for
that same version, names the change that broke things and leaves a message for the terminal that made it.

What it needs from the Desk (structural, with tests in the Desk's own suite, no live Desk in tests):

1. **Test exactly this version.** One command that takes a full commit hash and runs everything the Desk requires
   before a release (the full Desk suite with its retry step, and the local CI) on a clean copy of exactly that
   commit — never "whatever HEAD is". Exit 0 green, non-zero red. It prints the names of failing tests in the lines
   you already write (`FAILED again: …`, `FAIL: … (…)`). It restarts nothing.
2. **Release exactly this version.** One command that takes a full commit hash, refuses unless (1) was green for
   that exact code, then does what your release does today (wait for a reply or running job, switch the release
   copy, restart, health check, automatic step back, the `releases.jsonl` line). Exit 0 live, non-zero not live.
   Both can be modes of your existing scripts (`desk_home/safe_restart.sh`, `scripts/release_queue.sh`); keep all
   protections you have.
3. **Tell the build-track instance** the two exact command lines and the name of the environment variable that
   holds a terminal's TermFleet id (the manager accepts ids of the form `terminal-…`). Leave them in
   `/home/endlessblink/.config/Claude/side-session-notes/local_a787fc39-557b-4c3a-b6dd-ef14ad4b9482/` as a note.
   Do not switch anything yet.

Then the gate Noam set: the build-track instance runs (1) once through the manager on the newest commit. Only when
that passes:

4. **The switch (yours, one commit, undoable by reverting it):** `scripts/hooks/post-commit` stops starting your
   queue and instead submits the commit:
   `curl -fsS -m 3 -H 'Content-Type: application/json' -d "{\"project\":\"freelance-desk\",\"sha\":\"$(git rev-parse HEAD)\",\"terminal\":\"<terminal id variable>\"}" http://127.0.0.1:6010/api/builds`
   (on failure: note the commit in `.state/build-manager-missed.txt`; the manager also notices new commits by
   itself, so a missed call only loses the terminal name). Do it when no release unit is running. Every commit on
   the main folder is submitted, whatever it touches: the manager checks all of them and restarts the Desk only
   when files under `desk_home/` other than `desk_home/tests/` changed since the last release.
5. **Close the other doors:** anything else that can start a release (the Desk's own fix queue in
   `desk_home/server.py`, a manual run of the restart script) either submits to the manager or refuses with
   "releases go through the Watchpost build manager".
6. **Hear the manager:** one line in the Desk's prompt hook that prints, when not empty, the result of
   `http://127.0.0.1:6010/api/builds/inbox?terminal=<id>&ack=1`. That is how "your change broke the release" or
   "blocked, but not by your change: it broke at X" reaches an agent; TermFleet refuses pushes from a background
   program.

Rules: never test against or restart the live Desk outside your normal release; no `git stash`; keep the freeze
switch working; report to Noam in a few plain sentences. If anything here conflicts with a protection the Desk
has today, keep the protection and say so in the note.
