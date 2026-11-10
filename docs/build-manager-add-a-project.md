# Putting a project's releases through the build manager

The same five steps for every project. Each step can be undone; nothing real is released before step 4.
The first project that went through them is Freelance Desk ([build-manager-desk-cutover.md](build-manager-desk-cutover.md)).

## What the project must have first

1. **A test command for one exact version.** Given a full commit hash it tests that code and nothing newer.
   Exit 0 = green, anything else = red. If it can answer "busy, try later", it uses its own exit code for that.
2. **A release command for one exact version.** It refuses unless that exact code was tested green, puts it
   live, checks the app afterwards and steps back by itself when the check fails. Exit 0 = live.
3. **One released line.** The folder the app is released from has one checked-out line; private branches never
   release.

A project without tests can still be registered as a trial copy (`mode: sandbox`): its changes are checked by
whatever quick checks it has and nothing is released.

## The five steps

| Step | What happens | Risk | Undo |
|---|---|---|---|
| 1. Watch | Add an entry with `mode: sandbox`, `watch: true` and the project's quick checks. The manager reads the newest saved change by itself and names breaking changes on the Releases page. | None: nothing in the project changes. | Remove the entry. |
| 2. Proof | Add a second entry `<id>-proof` with `mode: release`, the real test command as the full check and `/usr/bin/true` as the release step. Submit the newest change once. Compare the result with the project's own. | None: it cannot release. | Remove the entry. |
| 3. Real entry, off | Add the real entry (`mode: release`, real test and release commands, no `watch`). Nothing submits to it yet. | None. | Remove the entry. |
| 4. Switch | In one quiet moment (no release running): the project's save hook submits to the manager instead of starting its own release, every other way to release is closed, the watch and proof entries are removed. **Needs Noam's yes for that project.** | The project releases only through the manager from here. | Revert the hook change, remove the entry, restart Watchpost. |
| 5. Watch three releases | Follow the first three releases on the Releases page and compare with the project's own release record. | | |

Right after the switch, set `watch: true` on the real entry: the manager then also notices saved changes by
itself, so a hand-off that fails (Watchpost restarting at that second) is still picked up. Never before the switch.

After changing the manager's `projects.json`, when nothing is being tested: `systemctl --user stop
watchpost-build-worker` (it starts again by itself) and restart Watchpost.
Page settings (the project's display name, its release record, "hide this practice copy") go in `view.json`
beside it, never in the entry: any field in an entry changes its fingerprint and re-runs its checks.

## The entry

Field reference: "Operator reference" in [build-manager.md](build-manager.md). Decisions to take per project:

- **Quick checks**: under two minutes together, run on a private copy with no access to the real app.
- **Full check**: the project's own complete test command; `host: true` when it needs the machine's real tools;
  `retryAlone: true` when it has tests that fail only on a crowded machine.
- **Machine limits**: a heavy test or release command is wrapped in `systemd-run --user --wait --collect --pipe`
  with memory and priority limits, as in `docs/build-manager-desk-entry.json`.
- **`laterExit`**: the exit codes by which the project's command says "busy, try later". The manager queues the
  same change again by itself (three attempts) and blames nobody.
- **`restartWhen` / `restartUnless`**: which folders mean "the app must restart". Every saved change is checked;
  only these restart the app.

## The save hook line

```bash
curl -fsS -m 3 -H 'Content-Type: application/json' \
  -d "{\"project\":\"<id>\",\"sha\":\"$(git rev-parse HEAD)\",\"terminal\":\"${TERMFLEET_PANE_ID:-}\"}" \
  http://127.0.0.1:6010/api/builds >/dev/null 2>&1 || echo "$(date -Iseconds) $(git rev-parse HEAD)" >> .state/build-manager-missed.txt
```

If Watchpost is down the change is noted and the next successful submission covers it, because the manager
always tests the newest state and works out what lies in between.

## What every agent working in such a project must know

The short version every agent reads is the skill `skills/build-manager/SKILL.md`.

- Saving a change is all it takes. Never run the project's test-and-release script by hand, never restart the app.
- Name yourself and the change: two lines in the saved message, `Agent: <your name>` and `Title: <3-5 everyday
  words>` (or the `agent` / `title` fields of the submission). The Releases page shows them.
- Read your messages: `GET /api/builds/inbox?terminal=<your terminal id>&ack=1`, or the Releases page.
  - "your change … broke …" → fix it and save again. Nothing else is needed.
  - "blocked, and not by your change … it broke at X" → do not touch your change; X's owner has been told once.
  - "is waiting: the project was busy" → nothing is wrong; it goes on with the next saved change or "Try again".
- One id identifies a piece of work to another agent: the "Copy for agent" button on its card.

## Tests for this path

`tests/unit/build-manager.test.js` covers the entry rules (a trial copy can never release, a release project
must say how it goes live), the "busy, try later" retry, the agent name and title, and the order guarantees.
`scripts/build-manager-desk-proof.js` is the end-to-end proof on a private copy of a real project.
