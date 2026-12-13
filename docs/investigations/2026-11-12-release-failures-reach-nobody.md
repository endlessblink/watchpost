# Release failures reach nobody but Noam (2026-11-12)

## Issue (his words)
"missed again, this needs to be sent to you the moment it happens and you need to send it to an agent to solve (the
one that is working on that task in the platform that they are working on it from)" (R-27354, after pasting the
board text of Freelance Desk runs 223 and 226, twice).

## What happens vs expected
- Expected: when a release run fails, the build watcher and the agent that saved the change are told within a minute,
  on the platform that agent runs on (TermFleet terminal or Claude app session), and that agent fixes it.
- Happens: nobody is told. Noam sees the red card on the Releases board and pastes it by hand. The watcher only
  notices at its next timed check (10-15 min), and the builder only by chance.

## Reproduction (read-only, queue.sqlite, 08:4x)
- `jobs` 221, 223, 226, 235: `terminal = ''`, `agent = ''` for all of them (builders commit from Claude app sessions,
  which have no TermFleet pane; the manager sees the change from git, not from a submit call).
- `outbox` rows for jobs >= 215: none.
- `fixers` row 9 (job 223): status `waiting` (the Release fixer terminal waits for Noam's approval to start).

## End-to-end trace
| Hop | Where | What crosses / goes wrong |
|---|---|---|
| Builder saves change | git commit with `Agent: Lane 16 builder` | no terminal id (Claude app session) |
| Manager picks it up | modules/build-manager.js:212 (watcher path, "No terminal is known this way") | `jobs.terminal = ''` |
| Run fails, blame found | build-manager.js:481-490 `post(job.id, job.terminal, ...)` | |
| **First wrong hop** | build-manager.js:472-473 `post()`: `if (!terminal) return;` | message dropped silently |
| Push | build-manager.js:893-899 `notify()` via `termfleet-team send <terminal>` | nothing to push |
| Fallback | build-manager.js:507-560 Release fixer via TermFleet | waits for Noam's approval (fixers.status='waiting') |
| Board | build-manager-view.js:312-324 `item.copy` | only Noam sees it, pastes it by hand |
| Watcher | Claude app session, timed wake-ups | no push channel; sees it 10-15 min later |

## Root cause
Delivery is keyed only on a TermFleet terminal id. Every builder now runs as a Claude app session, so the id is
empty and `post()` drops the message (build-manager.js:473). The `Agent:` name in the commit, which identifies the
owner, is never used for delivery. There is no "watcher" subscriber and no event stream to wait on.

## Why nothing caught it
- `post()` returns silently; no log, no counter of "failures told to nobody".
- The 11.11 fix (f98bb51, Release fixer) was meant to close exactly this gap ("changes seen by the watcher have none")
  but its terminal waits for Noam's approval, so in practice it is not a fix. This is a repeat.
- No test covers "change without terminal fails -> someone is told".

## Research
- build-manager.js:507-512 comment (11.11): same gap already identified; the fixer route was chosen instead of owner routing.
- skills/build-manager SKILL.md: inbox is per TermFleet terminal only (`inbox?terminal=$TERMFLEET_PANE_ID`).
- Claude app sessions can be reached by another Claude session (SendMessage with the session id); no outside HTTP API
  is known (unconfirmed), so a watcher session is the bridge for app-session builders.
- Interim, in place now: the build watcher runs a background waiter that polls /api/builds every 30 s and wakes the
  watcher the moment a run fails; the watcher forwards it to the owning builder session.

## Tasks created
BUG-1717 (P0, first), TASK-1826 (P0 event stream), TASK-1827 (agents register platform), TASK-1828 (fixer only when owner silent), TASK-1829 (end-to-end test), TASK-1830 (board shows who was told).
