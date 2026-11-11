# One truth for tasks (factory stage 0)

Noam's decision (2026-11-11): each project's own plan file (`MASTER_PLAN.md`) is the single task list. Every
other list only reads it. Checked 2026-11-11 on Watchpost.

## Every task list, and whether it reads the plan

| List | Where it lives | Who writes it | Reads the plan? | Verdict |
|---|---|---|---|---|
| Project plan file | `<project>/MASTER_PLAN.md` | Agents via the task API, by hand | It is the plan | **The truth** |
| Watchpost task engine | `<project>/.watchpost/db.sqlite` | Rebuilt from the plan whenever the file changes (mtime); its claim/close routes write the status back into the plan | Yes | View. Fixed: it ignored the `**Lane**:` line and lists had no dependency counts |
| `/api/master-plan` | Server | Reads the file | Yes | View |
| `/api/beads/*` (ready, list, graph) | Server | Engine-backed | Yes | View. Fixed: dependency counts were always 0 |
| Kanban, Timeline, Stats, Flow pages | Browser | Read the APIs above | Yes | Views |
| Terminal board (TUI) | `tui/src/lib/masterplan-parser.js` | Its own parser of the plan file | Yes | View (second parser; the proof checks it agrees) |
| `bd` (Beads) fallback | was `runBd()` in `server.js` | was Beads' own database | **No** | **Removed** on Noam's yes (11.11.2026). Its five status writes (claim, merge, stop, close, agent failure) now go to the plan file; the startup step that rewrote task states in bd is gone |
| Build manager "built" marks | `plan_marks` in the build manager's database | Runs the project's own command that edits its plan | Writes through the plan | View plus writer-through-plan |
| Cross-agent queue | `devops/agent-ops/MASTER_PLAN.md` | `agent_ops.py` | **No** — it keeps its own copies of tasks that belong to project plans (e.g. Rough Cut, Life-Boat items with a project workspace) | **Competing list.** Its own rules call it "the only canonical task-state store". Conflicts with Noam's decision. Listed for Noam |
| Request ledger | `termfleet-asks` | Hooks, agents | n/a | Requests in Noam's words, not tasks. Stays (factory intake) |
| Agent session to-do lists | In each session | The agent | n/a | Short-lived working notes, not a store |
| Personal tasks | FlowState | Noam | n/a | Personal, not project work. Out of scope |

## What the factory does

- It reads and writes tasks only through the project's plan file (task API or the plan file itself).
- It never writes to the cross-agent queue or to `bd`.

## Waiting for Noam (nothing removed)

1. ~~Retire the `bd` fallback~~ — done, Noam said yes on 11.11.2026.
2. The cross-agent queue: keep it only for work that has no project, and make its project items links to the
   project plan instead of copies. This changes another system's rules, so it is his call.

## Proof

`scripts/factory-proof-one-truth.js` starts a private Watchpost from a checkout (own port and home folder, the
live install is not touched), adds a task with a lane and a dependency, changes it through every write route
(plan route, engine route, a hand edit of the file, prerequisite finished) and reads it back from every view.

- On the code live today: status agreed, but lane and dependencies disagreed in every step
  (`docs/factory-proof/stage0-one-truth-before-fix.json`).
- After the fix: all five steps agree in every view (`docs/factory-proof/stage0-one-truth.json`).
