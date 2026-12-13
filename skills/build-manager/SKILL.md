---
name: build-manager
description: Use when you save (commit) a change in a project whose releases go through the Watchpost build manager (today Freelance Desk), when you are told "your change broke the release" or "blocked, not by your change", when you want to know whether your change is live, when you are the build watcher waiting for failed runs, or before running any test-and-release or restart script by hand in such a project.
---

# Releases go through the Watchpost build manager

One build manager inside Watchpost (port 6010) tests every saved change of a project, one exact version at a
time, and puts it live. You never release by hand.

## What you do

Each call below sends this machine's agent key (the `sed` part); never print the key or put it in a message.

0. **Say what you are working on and where you run, the moment you start** (Noam watches the Releases board and
   wants work visible before it is saved; a failure of your change is sent to the place you give here). One call;
   repeat it when you move to something else:
   `sed 's/^/Authorization: Bearer /' ~/.config/watchpost/agent-write.key | curl -H @- -fsS -m 8 -H 'Content-Type: application/json' -d '{"project":"<project id>","agent":"<your name>","title":"<3-5 everyday words>","plan":"<plan item, e.g. 8.131>","where":{"kind":"<kind>","address":"<address>"}}' http://127.0.0.1:6010/api/builds/working`
   `where` is how you are reached:
   - TermFleet terminal: `{"kind":"termfleet","address":"$TERMFLEET_PANE_ID"}` (messages are pushed to your pane).
   - Claude app session: `{"kind":"claude-app","address":"local_<your session id>"}` (the build watcher forwards
     each failure to this session; read your inbox too, step 3).
   - Codex: `{"kind":"codex","address":"<your run id>"}`.
   Use the **same name** here and on your `Agent:` line: that name is how a failure finds you. The card disappears
   by itself when your change is saved with that name, or after two quiet hours. If you stop without saving, take it
   back: the same call with `"done":true` instead of title and plan (where you run stays known).
1. **Save your change** on the project's released line. That is the whole release step. Do not run the
   project's test-and-release script, do not restart the app, do not start a second run "to be sure".
2. **Name yourself and the change** in the saved message, each on its own line:
   - `Agent: <your name, as Noam knows you>` (for example `Agent: Desk day plan agent`)
   - `Title: <3-5 everyday words>` (for example `Title: Day plan at any hour`)
   Noam reads these on the Releases page. No technical words in the title.
   - `Built: <plan item>[, <plan item>]` (for example `Built: 13.5`) **only** when this change finishes that item.
     When the change goes live, the manager moves each such item to built in the project's plan by itself, with
     the change and the release time as the reason; you never move it by hand. A `Plan 13.2` mention alone moves
     nothing, so a half-done item stays open.
3. **Read what the manager tells you** before you say a change is live. A failed run goes to the terminal that
   submitted the change, or else to the agent named on its `Agent:` line, at once:
   - with a TermFleet terminal: `sed 's/^/Authorization: Bearer /' ~/.config/watchpost/agent-write.key | curl -H @- -fsS "http://127.0.0.1:6010/api/builds/inbox?terminal=$TERMFLEET_PANE_ID&ack=1"`
   - without one (Claude app, Codex): `sed 's/^/Authorization: Bearer /' ~/.config/watchpost/agent-write.key | curl -H @- -fsSG --data-urlencode "agent=<your Agent: name>" -d ack=1 http://127.0.0.1:6010/api/builds/inbox`
   Reading your inbox also tells the manager you are still there. Or look at the Releases page,
   `http://localhost:6010/builds`. Live means the card is in "Live today"; a red card says who was told.

## What its messages mean

| Message | What you do |
|---|---|
| "your change … broke …" | Fix it and save again. The failing tests are named in the message. |
| "blocked, and not by your change … it broke at X" | Leave your change alone. The owner of X was told once. Do not "fix" X unless Noam asks. |
| "failed at … one of N recent changes broke it; working out which" | Wait; the manager is narrowing it down and will write again. |
| "is waiting: the project was busy" | Nothing is wrong with your change. The next saved change, or "Try again" on its card, moves it. |
| You were started as the "Release fixer" | The release is stopped. Your task names the failing checks and the change that broke them. Fix the cause (an outdated check follows the approved behaviour; wrong code is fixed), never weaken a check, save once with `Agent: Release fixer`, then close your terminal. |
| "is live …, but an after-live check failed" | Your change stays live. Fix what the named after-live check found and save again. |
| "passed every check but did not go live" | The release step itself failed; the old version is still running. Report it, do not retry by hand. |

## The build watcher: wait on the event stream

Every failed, blocked, stopped or untold run is an event, the moment the manager judges it. Wait on it instead of
polling the board (each answer carries `last`; pass it back as `after`):

`curl -fsS -m 60 "http://127.0.0.1:6010/api/builds/events?after=<last>&wait=50"`

Each event has `kind` (`result`, `found`, `culprit`, `fixer-waiting`, `nobody-told`), `project`, `sha`, `subject`,
`owner` (the `Agent:` name), `where` (`{kind, address}` the owner registered, or null), `told` (who got the
message and how: `pending`/`accepted` = pushed to a pane, `inbox` = waiting in the inbox), `error`, `tests` and
`logs`. For an owner with `where.kind = claude-app`, send the event to that session (SendMessage to its id);
for `nobody-told`, find the agent that made the change and tell it, or tell Noam.

A release fixer starts by itself only when the owner was not told or is unreachable, or 20 minutes after the
owner was told and nothing fixed it. A fixer that waits for Noam's approval is a `fixer-waiting` event.

## Rules

- "Tests passed on my side" is not "live". Only the Releases page or the project's release record says live.
- Never edit the manager's project list or another project's release scripts to get a change through.
- A project is on this path only if it is registered: `curl -fsS http://127.0.0.1:6010/api/builds` lists them
  (`mode: release`). For any other project, its own release rules still apply.
- Adding a project: `docs/build-manager-add-a-project.md` in the Watchpost repository. The switch of a project
  needs Noam's yes for that project.
