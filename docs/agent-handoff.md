# Handing tasks between agents (Noam 13.12.2026)

Noam: "להבא צריכה להיות דרך בין סוכנים להתמסר". Dot, Claude threads and any other agent may take tasks from
Watchpost, so work does not stall when one of them runs out of budget. One holder per task; the hold moves only
through these commands, and every move is in the task's events with the agent and the note.

`plan-db` (this repo's `bin/plan-db`, installed as `~/.local/bin/plan-db`) is the only writer:

| What | Command |
|---|---|
| See who holds what | `plan-db --cwd <repo> holders` (`--stale`, `--agent dot`, `--json`) |
| Take a free task | `plan-db --cwd <repo> claim T-123 --by <your name>` (refused while another agent holds it) |
| Sign of life (keeps the hold) | `plan-db --cwd <repo> touch T-123 --by <you> [--note "..."]` |
| Hand it to a named agent | `plan-db --cwd <repo> handoff T-123 --by <you> --to <agent> --note "<done / not done>" --branch <b> --pr <n> --next "<next step>"` |
| Give it back (out of budget, stuck) | `plan-db --cwd <repo> release T-123 --by <you> --note "..." [--branch ...] [--to blocked]` |
| One task: holder, last note, events | `plan-db --cwd <repo> show T-123` |

- A note is required on every handoff and release: what is done, what is not, branch, PR, next step.
- Any status change or claim by the holder is a sign of life. A hold with no sign of life for the project's limit
  (`plan-db stale-hours <h>`, default 8) is stale: the next agent's `claim` takes it, gets the last note in its
  answer, and the take is logged with the old holder's name.
- `--force` takes a live hold only on Noam's word; say so in `--why`.
- Done, dropped or open ends the hold. Another agent cannot move a held task back to open or in progress.
- The same name in another case is the same agent (Dot = dot). Use one stable name per agent.
- `MASTER_PLAN.md` shows the holder and hours since the last sign of life (`dot (2.5h)`, `watchpost-api (stale 20h)`).

## Agents that cannot run plan-db (cloud threads)

They write through Watchpost (the cloud inbox file, `wp-task`, or the API) and name themselves:

- Inbox file `.watchpost-inbox/<key>.json`: add `"agent": "<the thread's own name>"`. Status `in-progress` claims the
  task for that agent; every new commit of the file while it is in progress is a sign of life; put the state of the work
  in `"why"`. `done` ends the hold.
- `wp-task add|status ... --agent "<name>" [--why "..."]`; API: `agent` in the body of `/api/task/add` and `/api/task/:id/status`.
- Without a name the write is Watchpost's own (`watchpost-api`). A refused write (another agent holds the task) goes to
  wp-task's dead-letter folder and the daily check raises it.
