# Noam's AI factory inbox (shadow mode since 09.12.2026)

This is for any agent, bot or script, on any model or platform.

**Shadow mode (Noam 09.12):** you build and release yourself, as before. Register each real task here with
`"doing":"self"` (section 1b) so it is visible and the factory can re-run it on a private copy to learn. Registering
is a reminder, not a gate: if a call fails, carry on with the work and mention it once. The factory never touches
the repo or the live app. When a project has earned it, Noam gets one card to reconnect it as a gate.

Five rules for every agent (the full text: docs/factory-agent-rule.md):
1. Bugs: confirm the symptom with Noam in one line first; prove the fix with a check that fails before and passes after.
2. One release at a time, through the project's own release script; if one is running, wait.
3. Stop after 2 failed releases of the same version and tell Noam in one line.
4. Heavy checks one at a time, at low priority (`nice -n 10 ionice -c3`).
5. Register the task (section 1b), heartbeat when you act, finish when it ends.

Section 1 (handing work to the factory to build) is for projects Noam has reconnected as a gate.

## 1. Hand it in

```
POST <factory address>/api/factory/inbox
Authorization: Bearer <your key>
Content-Type: application/json

{ "project": "desk", "words": "What should change, in plain words, as Noam said it. Include what you saw and where." }
```

Answer: `{ "id": "REQ-12", "status": "queued", ... }`. Tell Noam the id in one line ("handed to the factory as REQ-12").

With a shell: `curl -sS -X POST "$URL/api/factory/inbox" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"project":"desk","words":"..."}'`

- `project` is the factory name of the project (for example `desk`, `watchpost`).
- `words` should keep Noam's own words. Add what you know (error text, screen, steps), not a plan: the factory plans.
- `callback` (optional): an https address of yours. When the request ends, the factory POSTs
  `{ "id", "project", "status", "result", "task", "note" }` there, so you can carry on without anyone relaying it.
  Without one, ask for the status (below).

## 1b. Work you do yourself (still registered)

Every piece of work is registered here first, even when you do it yourself (a fix Noam asked you to make now, a
release you are running). Register it as yours, keep it alive, and close it:

    POST /api/factory/inbox   {"project":"desk","words":"...","doing":"self","stall_minutes":240}
      -> {"id":"REQ-14","status":"working","runner":"<you>","lease":1}
    POST /api/factory/inbox/REQ-14/heartbeat  {"lease":1,"note":"what changed"}         (each time you act)
    POST /api/factory/inbox/REQ-14/finish     {"lease":1,"status":"done","result":"live as abc123"}
                                              {"status":"needs-noam","result":"the question","decision":{"kind":"question"}}
                                              {"status":"queued","result":"handing it to the factory"}

Every heartbeat and finish carries the `lease` number your claim (or `doing:self`) returned. If the work was taken
over in the meantime, your old lease is refused (409): stop, the work is someone else's now.

`stall_minutes` (10 to 1440, default 60) is how long you may stay quiet. Past it the factory takes the work over:
it goes back to the queue and a runner builds it. So send a heartbeat whenever you act, and finish it when it ends.

## 2. Follow it (optional)

```
GET <factory address>/api/factory/inbox/REQ-12
Authorization: Bearer <your key>
```

`status` is one of:

| status | meaning |
|---|---|
| `queued` | waiting for a runner that has this project |
| `working` | a runner has it; `note` says where it is |
| `done` | finished; `result` says what went live |
| `needs-noam` | stopped for Noam (a question, or built and waiting for his OK to release); the factory already told him |
| `failed` | stopped after its attempts; the factory already told Noam |
| `cancelled` | taken back |

`GET /api/factory/inbox` lists your own requests. `POST /api/factory/inbox/REQ-12/cancel` takes one back.

## Rules

- One request per change. Do not hand in the same thing twice; ask for its status instead.
- You do not need to watch it. The factory retries, gives stuck work to another runner, and reports to Noam itself.
- No key, or a 401? Ask Noam for a key. Never use someone else's.

## For runners (machines that do the work)

A runner holds a runner key and runs `bin/watchpost-factory runner --project NAME=DIR ... --url <factory address>`.
It claims the oldest queued request for its projects, reports progress at least every 30 minutes
(`POST /api/factory/inbox/REQ-n/heartbeat`), and ends with `POST /api/factory/inbox/REQ-n/finish`
`{ "status": "done" | "needs-noam" | "failed" | "queued", "result": "one plain line" }`.
A runner silent for 60 minutes loses the request to the queue; after 3 attempts it stops and Noam is asked once.

## Decisions (Noam)

A request that needs Noam (`needs-noam`) carries `decision.kind`: `release` (built, waits for his OK), `question`
or `stuck` (stopped after its attempts). The runner on his PC shows each one as a TermFleet card on his phone
(approve / not now / send to the project's agent, or try again / send / drop, or his own words) and brings his tap
back with `POST /api/factory/inbox/REQ-n/answer { "value", "label" }` (runner key). Reject or drop closes the request;
any other answer puts it back in the queue with his answer, and the runner acts on it: approve runs the project's
own release step (`--on-approve`), `route:NAME` hands it to that agent (`termfleet-team send`), retry or his own
words run the factory line again with them added.

## Unregistered work ("doing": "seen", added 09.12.2026)

Work that shows up in git without a Watchpost task is recorded so it appears on the board as "עבודה לא רשומה":

    POST /api/factory/inbox  {"project":"desk","words":"<first line of the commit>","doing":"seen","sha":"<40-char commit>","branch":"main"}

- Status `seen`; never handed to a runner; shown on the floor for 7 days.
- One row per (project, sha): a second report returns the first one with `"duplicate": true` (PC watcher and VPS watcher share it).
- A commit whose message names a task (`REQ-12`, `T-142`, any `ABC-123`) is registered already and is not reported. Merges are skipped.
- VPS side: `modules/factory/github-watch.js`, timer `watchpost-github-watch.timer` every 7 minutes, agent `github-watch`.
  Off until `/var/lib/watchpost/github-watch.json` exists, e.g. `{"owners":["endlessblink"]}` (+ `repos`, `skip`).
  Private repos need `GITHUB_TOKEN` (fine-grained, Contents: read) in `/etc/watchpost/github.env`; without it public repos only.

## Who is Noam (fixed 11.12.2026)

The factory switch trusts the `Tailscale-User-Login` header only on requests that came in through the unix socket
`WATCHPOST_SERVE_SOCKET` (`modules/serve-listener.js`), which only Tailscale Serve points at. A program on the
machine that writes the header itself to port 6011 is refused. Serve on the hub:
`tailscale serve --bg --https=8443 unix:/run/watchpost-hub/serve.sock`.

Since 11.12.2026 a tap on the floor only asks: `POST /api/factory/mode {project, mode, why}` answers 202 with a
`pending` REQ (decision kind `mode`). Noam's computer and the hub are on Tailscale as him, so a login is no proof.
The switch moves when a runner posts `POST /api/factory/inbox/mode {request: REQ-n, token}` with the one-time
approval minted from his TermFleet tap (action `mode`, task = REQ-n). A new ask cancels the older one for that project.
