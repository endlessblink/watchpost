# Watchpost — MASTER_PLAN

Cross-project orchestration dashboard for tracking tasks, health, changelogs, and dependencies across all local projects.

**Source:** `~/.watchpost/` (own git repo, originally extracted from flow-state subtree).
**Server:** `controlroom/api.js` mounted on `localhost:6010` by `server.js`.
**Live data source:** `readLiveClaudeEntries()` scrapes Claude session JSONL transcripts from `~/.claude/projects/*/sessions/*.jsonl` — meaning manual editor edits are invisible to `/api/changelog`.

---

## Top Priority — Dirty-File Attribution & Session Liveness

These four tasks together close the "who's working on what right now?" gap in Watchpost. They were filed because cross-session cleanup workflows in `rough-cut` couldn't reliably distinguish manual user edits from agent edits, leading to one Claude session sweeping another session's WIP into commits.

### Active Tasks

| ID        | Title                                                                      | Priority | Status | Dependencies |
| --------- | -------------------------------------------------------------------------- | -------- | ------ | ------------ |
| TASK-001  | API: Add `/api/dirty-attribution?cwd=` for git-vs-changelog join           | P0       | DONE   | -            |
| TASK-002  | API: Add `/api/active-sessions?cwd=` for sub-15min session liveness        | P0       | DONE   | -            |
| TASK-003  | API: Add `POST /api/sessions/heartbeat` + JSONL persistence                | P0       | DONE   | -            |
| TASK-004  | Hooks: Wire SessionStart/Stop hooks to POST heartbeat from sessions        | P1       | DONE   | TASK-003     |
| TASK-1771 | API: Daily-rotate heartbeats.jsonl into `data/heartbeats/YYYY-MM-DD.jsonl` | P2       | DONE   | TASK-003     |

---

## Security & Infrastructure

### Active Tasks

| ID        | Title                                                                    | Priority | Status | Dependencies |
| --------- | ------------------------------------------------------------------------ | -------- | ------ | ------------ |
| TASK-1774 | Rotate & retire exposed Anytype + Notion API tokens (post-consolidation) | P2       | TODO   | -            |

### TASK-1774: Rotate & retire exposed Anytype + Notion API tokens

**Priority:** P2 | **Status:** TODO

#### Problem

On 2026-06-04 an AgentShield audit found the Anytype and Notion API tokens stored in plaintext across the agent harness configs. They were **consolidated** to a single canonical source (`~/.config/agent-secrets.env`, chmod 600, sourced from `~/.bashrc`/`~/.profile`) and the live configs now reference env vars — but the tokens were **NOT rotated**. The same (still-valid) tokens remain in ~100 un-scrubbable session-log / history files (`~/.claude/projects/**`, `~/.codex/sessions/**`, VS Code & Antigravity history). Consolidation stops new leaks; only rotation retires the existing exposure.

#### Scope

1. Regenerate both tokens in their dashboards: Notion (integration → refresh secret) and Anytype (app → API key).
2. Update the canonical env file `~/.config/agent-secrets.env` with the new values (the CLI tools — Claude Code, OpenCode — pick them up automatically via `${VAR}` / `{env:VAR}`).
3. Update the two literal holdouts by hand (GUI-launched, don't read shell env): `~/.config/Claude/claude_desktop_config.json` and `~/.codex/config.toml`.
4. Delete the stale backups that still hold the OLD literal token: `~/.claude/settings.json.bak-*`, `~/.config/opencode/opencode.json.bak-*`, `~/.codex/config.toml.bak-*`.
5. Optionally move secrets into Doppler (see `~/.claude/knowledge/doppler-setup.md`) instead of the plaintext env file.

#### Key files / refs

- Canonical source: `~/.config/agent-secrets.env`
- Consumers + full context: memory `claude-config-hardening.md` and `agentshield-audit.md`
- Re-audit afterward: `npx -y ecc-agentshield@<ver> scan` (static only — never `--opus`).

#### Verification

- After rotation, the OLD token no longer authenticates (Notion/Anytype API returns 401 for it).
- A fresh terminal → `claude` / `opencode` → Notion + Anytype MCP tools still respond (new token works via env).
- `grep -rlF "<old-token>"` against the live configs returns nothing (logs excluded — those are expected to retain it).

---

## Active Work

### TASK-001: API: Add `/api/dirty-attribution?cwd=` for git-vs-changelog join

**Priority:** P0 | **Status:** DONE

#### Problem

Right now, attributing a dirty file in a worktree to "manual user edit vs agent edit vs shared in-flight" requires shelling out per file and joining against `/api/changelog` results in a Python script. The data Watchpost needs is already in memory via `getCombinedChangelogEntries()`; what's missing is one focused endpoint that performs the join.

#### Scope

- Run `git -C <cwd> status --porcelain` (with a 3s timeout via `child_process.execFile`) to enumerate dirty files for the requested cwd.
- For each file, query the existing in-memory changelog entries (last N days, default 1) filtered by `cwd` and `file`.
- Return per-file: `{file, sessions[{sid, lastSeenMs, edits, tasks[]}], lastClaudeEditMs, fileMtimeMs, verdict}` where `verdict` is one of `manual` (no agent hits in last 24h), `agent` (single agent owns it), or `shared` (multiple agents).
- Add a per-cwd cache with a short TTL (~2s) so polling clients don't re-spawn git unnecessarily.

#### Key files

- `~/.watchpost/controlroom/api.js` — add handler next to existing `/api/changelog` group (~line 1170).
- Reuse `getCombinedChangelogEntries`, `getProjectNameFromCwd` already defined in the same file.

#### Verification

- `curl -sG --data-urlencode "cwd=$(pwd)" http://localhost:6010/api/dirty-attribution | python3 -m json.tool` — returns array, each entry has `file`, `verdict`, `sessions`.
- Verdict matches the manual cross-check on a known-mixed worktree (rough-cut's current state is a good test).
- Response time < 200ms on a worktree with 20 dirty files (cache miss).

---

### TASK-002: API: Add `/api/active-sessions?cwd=` for sub-15min session liveness

**Priority:** P0 | **Status:** DONE

#### Problem

The `/next` skill currently infers "this task is being worked on right now by another session" from a heuristic over `/api/changelog` (weighted hits ≥ 3 in last 30min). That works but is noisy and re-implemented at every caller. Lift it into Watchpost.

#### Scope

- Walk in-memory changelog entries from `getCombinedChangelogEntries(0.5)` (last 30 min by default; query param `?minutes=N` overrides).
- Group by `sid`, optionally filter by `cwd` if the query param is provided.
- For each sid, compute: `{sid, agent, lastSeenMs, toolCalls, distinctFiles, taskTags[]}`.
- Optionally merge with the heartbeat layer from TASK-003 (so a session that hasn't made a tool call but is still alive shows up).

#### Key files

- `~/.watchpost/controlroom/api.js` — handler next to TASK-001's.

#### Verification

- `curl -sG --data-urlencode "cwd=$(pwd)" http://localhost:6010/api/active-sessions` returns the current live-session list.
- The rough-cut `/next` skill can replace its inline weighted-hits computation with this endpoint and produce identical actively-worked sets.

---

### TASK-003: API: Add `POST /api/sessions/heartbeat` + JSONL persistence

**Priority:** P0 | **Status:** DONE (2026-04-27)

#### Problem

Watchpost only knows a session is alive if it has emitted a tool call in the recent past. Sessions that are "warm but quiet" (waiting on user input, between tool calls, paused mid-investigation) look dead. A small heartbeat ping closes that gap and makes `/api/active-sessions` accurate.

#### Scope

- New `POST /api/sessions/heartbeat` accepting `{sid, cwd, activeTaskId?, agent?}`. Updates an in-memory map keyed by `sid` with `{cwd, activeTaskId, agent, lastSeenMs}`.
- Debounced flush to `~/.watchpost/data/heartbeats.jsonl` (one line per update) so a Watchpost restart doesn't blank-slate liveness. Rebuild map on boot from the last N hours of the JSONL.
- `/api/active-sessions` (TASK-002) reads from this map merged with the changelog-derived liveness.

#### Side effects to watch

- No auth; any localhost process can poison the heartbeat list. Mention in handler comment — Watchpost is local-only by design.
- JSONL grows unbounded; add a daily rotation hook similar to `data/changelog/<project>/YYYY-MM-DD.jsonl`.

#### Key files

- `~/.watchpost/controlroom/api.js` — handler + small in-memory store.
- `~/.watchpost/data/heartbeats.jsonl` — new persistence path.

#### Verification

- `curl -X POST -H 'Content-Type: application/json' -d '{"sid":"abc","cwd":"/tmp"}' http://localhost:6010/api/sessions/heartbeat` returns 200.
- `/api/active-sessions` reflects the new sid within 1s.
- Restarting Watchpost rebuilds the map from disk; sub-15min heartbeats remain.

---

### TASK-004: Hooks: Wire SessionStart/Stop hooks to POST heartbeat from sessions

**Priority:** P1 | **Status:** DONE (2026-04-27)

**Depends on:** TASK-003

#### Problem

The heartbeat endpoint is useless without sessions actually pinging it. Wire `SessionStart` and `Stop` (and optionally a throttled `PostToolUse`) hooks in `~/.claude/settings.json` so every Claude Code session calls in.

#### Scope

- Add hooks via the `update-config` skill (do not hand-edit settings.json):
  - `SessionStart`: `curl -m 1 -s -X POST -H 'Content-Type: application/json' -d "{\"sid\":\"$CLAUDE_SESSION_ID\",\"cwd\":\"$PWD\"}" http://localhost:6010/api/sessions/heartbeat || true`
  - `Stop`: same payload (final liveness ping before exit).
- `-m 1` (1s timeout) and `|| true` (so a Watchpost outage never breaks session startup or exit).
- Optional: `PostToolUse` throttled to ≥ 60s between calls so long sessions stay marked alive without spamming the endpoint.

#### Key files

- `~/.claude/settings.json` — patched via `update-config` skill.

#### Verification

- Start a fresh Claude Code session in any project.
- `curl -sG --data-urlencode "minutes=2" http://localhost:6010/api/active-sessions` shows the new sid within seconds.
- Killing Watchpost mid-session does not cause the hook to error out (runs `|| true`).

---

### TASK-1771: API: Daily-rotate heartbeats.jsonl into `data/heartbeats/YYYY-MM-DD.jsonl`

**Priority:** P2 | **Status:** DONE (2026-04-27)

**Depends on:** TASK-003

#### Problem

TASK-003 shipped a single unbounded `data/heartbeats.jsonl`. With TASK-004's SessionStart+Stop hooks now active and PostToolUse expansion possible, the file grows linearly with session count. Boot replay scans the whole file every time. Spec called this out under "Side effects to watch" but deferred to a follow-up.

#### Scope

- Write new heartbeats to `data/heartbeats/YYYY-MM-DD.jsonl` (UTC date, matching the changelog rotation pattern at `data/changelog/<project>/YYYY-MM-DD.jsonl`).
- Boot replay reads today's + yesterday's daily file plus the legacy `data/heartbeats.jsonl` (read-only) so existing entries don't disappear after upgrade.
- Replay still applies the 24h window filter — anything older is dropped on rebuild.
- Daily directory is created lazily on first flush.

#### Key files

- `controlroom/api.js` — replace `HEARTBEATS_FILE` write target with a date-keyed file under `HEARTBEATS_DIR`; expand `loadHeartbeatsFromDisk` to scan multiple sources.
- `.gitignore` — add `data/heartbeats/`.

#### Verification

- POST a heartbeat → file lands in `data/heartbeats/YYYY-MM-DD.jsonl` for today's UTC date.
- Pre-seed yesterday's file with a fresh entry → restart Watchpost → that sid replays into the in-memory map and surfaces in `/api/active-sessions`.
- Pre-seed `data/heartbeats.jsonl` (legacy) with a fresh entry → restart → that sid also replays.
- Pre-seed an old (>24h) entry → restart → that sid does NOT appear.

---

## Flow View Redesign

| ID        | Title                                                               | Priority | Status | Dependencies |
| --------- | ------------------------------------------------------------------- | -------- | ------ | ------------ |
| TASK-1772 | Flow: make active-instances per-lane sequence the default Flow view | P2       | DONE   | -            |

### TASK-1772: Flow: make active-instances per-lane sequence the default Flow view

**Priority:** P2 | **Status:** DONE (2026-05-09)

#### Goal

Make the delivery-lane / active-instances rendering (`renderDeliveryView()` in `flow/index.html`) the unconditional default for the Flow tab — including for projects whose MASTER*PLAN.md has no delivery lines, sprint framing, or derivable lines today. Currently the lane view is \_already* the default for projects with lines (e.g. rough-cut), but Flow falls back to a dagre DAG ("streams" mode) when none parse.

#### Current state (verified by code map of `flow/index.html`)

- `init()` (line 4272) calls `fetchAndRender(true)` → `renderGraph()` (line 2275).
- `renderGraph()` lines 2280–2295 picks delivery vs streams:
  ```js
  const lines = deliveryLines.length > 0 ? deliveryLines
              : sprints.length > 0     ? buildLinesFromSprints(...)
              :                          buildDerivedDeliveryLines(tasks);
  if (lines.length > 0) { setViewMode('delivery'); renderDeliveryView(tasks, lines); return; }
  setViewMode('streams');   // dagre DAG fallback
  ```
- Lane renderers already exist:
  - `renderDeliveryView()` (lines ~2937–2980) — section frame + subtitle.
  - `renderCurrentFlowRow()` (lines ~2831–2882) — per-lane card chain with `blocked / in-progress / planned / upcoming` states.
  - `deriveLineStates()` (lines ~2674–2740) — classifies state and `isLiveInstance` from `activeLocks` + `activityEntries`.
- Streams toolbar (lines ~1560–1615) is hidden whenever mode ≠ 'streams' (line 3789), so promoting delivery to default automatically hides the DAG-only toolbar without further work.
- No view-toggle UI exists today — the choice is implicit in `renderGraph()`.

#### What "different from what we have" actually means

Comparing the screenshot (rough-cut, delivery view) to a project without delivery lines:

- Today: the screenshot view is rough-cut-only (it has explicit delivery lines in its MASTER_PLAN). Other projects render the dagre DAG by default.
- Goal: the lane / active-instances rendering is the universal landing view, with the DAG retained as an optional drilldown rather than the no-lines fallback.

#### Scope

- In `renderGraph()` (around line 2291), drop the `lines.length > 0` gate so `setViewMode('delivery')` + `renderDeliveryView(tasks, lines)` runs unconditionally; the existing `<div class="flow-empty">No active instances from current rough-cut logs or locks…</div>` branch (line ~2975) covers the empty case.
- Add a small toolbar toggle (Lanes / Graph) so the dagre view stays reachable. Place it in the toolbar block at lines 1560–1615 alongside the existing streams toggles, but make it visible regardless of `viewMode`. Default selection: Lanes.
- Audit `deriveLineStates()` to confirm its data sources (`activeLocks`, `activityEntries`) are wired to the same feeds as `/api/active-sessions` and `/api/dirty-attribution` (TASK-001/002/003), so liveness signals stay consistent across the dashboard. If they diverge, file a follow-up rather than rewiring inside this task.
- Do not delete `flow/index.html.bak-pre-fullseq-20260508-004931`; it stays as the rollback point for the pre-promotion layout.

#### Key files

- `flow/index.html` — `renderGraph()` line ~2280, toolbar lines 1560–1615, mode-visibility line 3789.
- `flow/index.html.bak-pre-fullseq-20260508-004931` — kept as historical reference (already untracked).
- `controlroom/api.js` — read-only audit only; no API changes expected for this task.

#### Verification

- Open the Flow tab against a project WITH delivery lines (rough-cut) → lane view renders identically to the current screenshot. No regression.
- Open the Flow tab against a project WITHOUT delivery lines (e.g. watchpost itself) → lane view's empty state renders instead of the DAG. Toolbar shows the new Lanes / Graph toggle.
- Click Graph in the toolbar → dagre view renders as before. Click Lanes → returns to the lane view.
- Each lane shows a chain with at least one BLOCKED/NEXT card and the `Continue` CTA jumps to the gating task's detail.
- Selecting any card in any lane opens the right detail pane with next-up score and depends-on chips populated from the same source as `/api/master-plan`.
- Lanes appear/disappear as rough-cut instances start/stop (verify against `/api/active-sessions`).
- Old layout is reachable via the secondary toggle and still renders without errors.

---

## Project Discovery

| ID            | Title                                                          | Priority | Status               | Dependencies |
| ------------- | -------------------------------------------------------------- | -------- | -------------------- | ------------ |
| ~~TASK-1773~~ | ✅ Auto-discover projects from Claude Code session transcripts | P1       | ✅ DONE (2026-05-09) | -            |

### ~~TASK-1773~~: Auto-discover projects from Claude Code session transcripts (✅ DONE)

**Priority:** P1 | **Status:** ✅ DONE (2026-05-09)

#### Problem

Watchpost only learned about projects via two paths:

1. Bulk seed from `data/outlook.json` (`server.js:122-178`) — but `outlook.json` is written by an external producer that doesn't enumerate every project on disk. `rough-cut-mvp` (156KB MASTER_PLAN.md, active git repo, daily Claude sessions) was missing from its payload, so it stayed invisible.
2. On-demand `findProjectForCwd()` (`server.js:243-310`) — only fires when an API request arrives with `?cwd=…` inside the project. Projects never queried that way stayed invisible forever.

Net effect: a project with a real MASTER_PLAN.md and active Claude sessions could be invisible to `/api/projects`, `/api/master-plan`, the Flow view, and `/master-plan:next` until the user happened to make a Watchpost call from inside it.

#### Resolution

Added `discoverFromClaudeTranscripts()` to `server.js`:

- Walks every `.jsonl` file under `wpPaths.claudeProjectsDirs()` (respects `WATCHPOST_CLAUDE_PROJECTS_DIR` / `WATCHPOST_CLAUDE_PROJECTS_DIRS`).
- Reads only the first ~16KB of each transcript and extracts the first `cwd` field — bounded cost regardless of session length.
- For each unique cwd: registers it iff the cwd itself has `MASTER_PLAN.md` (root or `docs/`) or a `.watchpost.json` marker. **Deliberately skips cwds with only `.git`** to avoid false-positives like `~/` or scratch dirs.
- Idempotent: dedupes against existing roots/names; second invocation adds 0.
- Source per machine: transcripts are local, so no `mapPathToCurrentOS()` needed for the discovered cwd itself, but stored existing-project paths are still mapped before comparison.

Wiring:

- Runs once at server startup (gated `if (require.main === module)` so tests can require `server.js` without listening).
- New endpoints: `POST /api/discover/refresh`, `GET /api/discover/status`.
- `server.js` now exports `{ discoverFromClaudeTranscripts, getRegisteredProjects, findProjectForCwd }`.

#### Verification

- `tests/regression-discover-transcripts.js` — 8/8 pass: scans transcripts, extracts cwds, registers ≥1 project, persists with the right shape, rough-cut-mvp soft-check, idempotency.
- `tests/regression-projects-bootstrap.js` — 7/7 pass after relaxing the post-bootstrap "exactly empty" assertion (startup discovery now legitimately populates the file).
- Live restart: registry went 22 → 26 projects. Three new ones surfaced (`MAIN VULT`, `steady-stream`, `bina-ve-ze`) — all have a real `MASTER_PLAN.md` on disk.
- `POST /api/discover/refresh` returns `{ discovered: 0, scanned: 22539, transcriptCwds: 27 }` after warm-up — confirms idempotency under load.
- `GET /api/discover/status` exposes the new `bySource` breakdown: `{ manual: 3, auto-discovered: 20, transcript-discovered: 3 }`.

#### Files

- `server.js` — new function, two endpoints, gated startup, module.exports.
- `tests/regression-discover-transcripts.js` — new.
- `tests/regression-projects-bootstrap.js` — assertion relaxed to match new startup behavior.

---

## Migrated Historical Tasks From FlowState

These entries were moved from `flow-state/docs/MASTER_PLAN.md` so Watchpost work is tracked in the Watchpost repo. Source IDs and completion statuses are preserved.

| ID            | Title                                                       | Priority | Status  |
| ------------- | ----------------------------------------------------------- | -------- | ------- |
| ~~TASK-1770~~ | Watchpost VPS Server monitoring panel                       | P2       | DONE    |
| ~~TASK-1755~~ | Watchpost Control Room UI redesign + smart project switcher | P2       | DONE    |
| ~~TASK-1751~~ | AI cover generation improvements + cover gallery            | P3       | DONE    |
| ~~TASK-1754~~ | Drag-to-reorder projects in Control Room                    | P3       | DONE    |
| ~~TASK-1745~~ | Restore BUG-1716 parser fix — #### headers + column-order   | P1       | DONE    |
| ~~TASK-1746~~ | Add Changelog/Logs tab to Watchpost dashboard               | P2       | DONE    |
| ~~TASK-1747~~ | Watchpost cover art API integration                         | P3       | DONE    |
| ~~TASK-1748~~ | Watchpost project detail panel — summary + cover upload     | P2       | DONE    |
| ~~TASK-1749~~ | Mark TASK-303 orchestrator section as archived              | P3       | DONE    |
| ~~TASK-1752~~ | Control Room activity views + combinable filters            | P2       | DONE    |
| ~~TASK-1750~~ | Create favicon for Watchpost dashboard                      | P3       | DONE    |
| ~~TASK-1483~~ | Redesign Watchpost Dashboard UI                             | P2       | DONE    |
| ~~BUG-1716~~  | Watchpost parser shows priority as workspace task title     | P1       | DONE    |
| ~~BUG-1113~~  | Stale worktrees not cleaned up                              | P0       | DONE    |
| TASK-1462     | Watchpost TUI — Multi-Project Support                       | P2       | PLANNED |

### ~~TASK-1770~~: Watchpost VPS Server monitoring panel

**Priority:** P2 | **Status:** DONE (2026-04-17)

#### Goal

Add a "Server" tab to Watchpost with live monitoring of all VPS services and infrastructure.

#### Completed scope

- New `vps/` panel with Services + Health sub-tabs.
- Live Docker auto-discovery so running containers appear automatically on each poll.
- `vps/bots.json` enrichment registry with names, covers, dashboard links, restart commands, and category grouping.
- SSH via stdin piping with ControlMaster reuse.
- HTTP pings for reachability.
- Health sub-tab with CPU sparkline, RAM/disk bars, load average, uptime, top processes, and network I/O.
- Cover sharing from VPS services to local project covers via `projectAlias`.
- DNS and Caddy proxy setup for `botson.noamnau.com` and `waha.noamnau.com`.

#### Files

- `watchpost/vps/api.js`
- `watchpost/vps/index.html`
- `watchpost/vps/bots.json`
- `watchpost/server.js`
- `watchpost/index.html`

---

### ~~TASK-1755~~: Watchpost Control Room UI redesign + smart project switcher

**Priority:** P2 | **Status:** DONE (2026-04-09)

#### Goal

Redesign the Control Room and main dashboard project switching UX. Replace the flat native dropdown with a command palette, add a hero card for the active project, editorial card covers with overlaid names, decluttered topbar, status-aware card borders, Spotlight pattern, masterPlan-filtered switcher, and Browse All Projects modal with card grid.

#### Files

- `watchpost/controlroom/index.html`
- `watchpost/controlroom/api.js`
- `~/.watchpost/index.html`
- `~/.watchpost/local/views/controlroom/index.html`

---

### ~~TASK-1751~~: AI cover generation improvements + cover gallery

**Priority:** P3 | **Status:** DONE (2026-04-10)

#### Note

The source FlowState plan used duplicate `TASK-1755` IDs for this and the Control Room redesign. Assigned `TASK-1751` here so the migrated task keeps a valid unique task ID.

#### Completed scope

- Refined cover prompt to minimize unwanted AI text.
- Cover containers use 4:3 aspect-ratio instead of fixed height.
- Cover history versioning saves old covers before overwrite.
- Cover gallery modal supports browsing and restoring past covers.
- Generation debounce prevents duplicate API calls.
- Fixed event listener accumulation bug in the detail panel.

---

### ~~TASK-1754~~: Drag-to-reorder projects in Control Room

**Priority:** P3 | **Status:** DONE (2026-04-05)

#### Goal

Let users drag project cards to set a custom display order in the Control Room Projects tab. Persist order in `~/.watchpost/projects.json`, falling back to Last Active sorting when no custom order is set.

#### Files

- `~/.watchpost/local/views/controlroom/index.html`
- `~/.watchpost/server.js`

---

### ~~TASK-1745~~: Restore BUG-1716 parser fix — #### headers + column-order

**Priority:** P1 | **Status:** DONE (2026-04-04)

#### Problem

BUG-1716 fix was marked DONE but lost when Watchpost files reverted to pre-edit state. Needed to re-apply parser fixes.

#### Restored scope

- `kanban/index.html` parser matches `####` headers, not just `###`.
- `~/.watchpost/modules/task-engine.js` supports tables with `ID|Priority|Description` order.
- Robust priority extraction in both parsers.

#### Files

- `watchpost/kanban/index.html`
- `~/.watchpost/modules/task-engine.js`

---

### ~~TASK-1746~~: Add Changelog/Logs tab to Watchpost dashboard

**Priority:** P2 | **Status:** DONE (2026-04-05)

#### Problem

A changelog capture system existed and was actively logging, but the dashboard tab to view those logs was missing. Data was intact under `~/.watchpost/data/changelog/`.

#### Goal

Add a "Logs" tab that renders changelog data in a searchable, per-project timeline view showing what each AI session did.

#### Files

- `watchpost/index.html`
- `watchpost/logs/index.html`

---

### ~~TASK-1747~~: Watchpost cover art API integration

**Priority:** P3 | **Status:** DONE (2026-04-05)

#### Problem

Control Room had placeholder gradients for project covers. Backend supported pluggable image generation through `POST /api/projects/:name/generate-cover`, but no provider was configured.

#### Goal

Configure and test at least one image generation API for auto-generating project cover art from the dashboard.

#### Files

- `watchpost/controlroom/api.js`
- `~/.watchpost/settings.json`

---

### ~~TASK-1748~~: Watchpost project detail panel — summary + cover upload

**Priority:** P2 | **Status:** DONE (2026-04-05)

#### Problem

The Control Room detail slide-in panel had project info, but the 7-day summary and cover upload/change flow needed testing and polish.

#### Goal

Wire the detail panel summary to `/api/projects/:name/summary`, test cover upload, and ensure notes save correctly.

#### Files

- `watchpost/controlroom/index.html`

---

### ~~TASK-1749~~: Mark TASK-303 orchestrator section as archived in MASTER_PLAN

**Priority:** P3 | **Status:** DONE (2026-04-05)

#### Problem

TASK-303 Watchpost Orchestrator still showed as paused with pending subtasks after the orchestrator was intentionally removed.

#### Goal

Archive TASK-303, update status to ARCHIVED, and evaluate remaining subtasks such as BUG-1019 OOM prevention independently.

#### Result

Orchestrator was archived as removed and superseded by Claude Code's built-in agent tooling and oh-my-claudecode multi-agent orchestration.

---

### ~~TASK-1752~~: Control Room — Activity-based project views + combinable filters

**Priority:** P2 | **Status:** DONE (2026-04-05)

#### Problem

Control Room only grouped by folder category.

#### Goal

Add a Group By dropdown for Category, Activity Level, Task Status, or None, working alongside existing sort controls. Category chips update to match the selected grouping.

#### Files

- `watchpost/controlroom/index.html`

---

### ~~TASK-1750~~: Create favicon for Watchpost dashboard

**Priority:** P3 | **Status:** DONE (2026-04-05)

#### Problem

Watchpost dashboard at `localhost:6010` had no favicon.

#### Goal

Create a recognizable favicon matching the Watchpost brand.

#### Files

- `watchpost/favicon.ico`
- `watchpost/index.html`

---

### ~~TASK-1483~~: Redesign Watchpost Dashboard UI

**Priority:** P2 | **Status:** DONE (2026-04-04)

#### Implemented

Control Room landing page with project grid/list, category grouping, filter chips, sort dropdown, kickstart prompts, copy-path, notes section, archive/delete. Orchestrator removed from `server.js`, `kanban`, and `index.html`.

---

### ~~BUG-1716~~: Watchpost parser shows "P1" as title for workspace tasks

**Priority:** P1 | **Status:** DONE (2026-03-24)

#### Problem

Workspace tasks showed priority as the title in Watchpost kanban. Root causes were parsers matching only `###` headers and assuming `ID|Title|Priority` table order.

#### Fix

Updated Watchpost parsers for `####` header support, column-order detection, and robust priority extraction. Added detail sections for workspace tasks in the source plan.

---

### ~~BUG-1113~~: Stale Worktrees Not Cleaned Up - Forces Claude Code Context Bloat

**Priority:** P0 | **Status:** DONE (2026-02-22) | **Parent:** TASK-303

#### Problem

The Watchpost orchestrator created git worktrees in `.agent-worktrees/` for each task but did not clean them up after completion, wasting context and disk space.

#### Expected behavior

- Clean up worktrees after task completion.
- Automatically clean worktrees older than 24 hours.
- Provide a manual cleanup command in the UI.

#### Status note

Likely resolved or superseded by orchestrator removal.

#### Files

- `~/.watchpost/server.js`

---

### TASK-1462: Watchpost TUI — Multi-Project Support

**Priority:** P2 | **Status:** PLANNED

#### Problem

`watchpost tui` currently only works with FlowState. Running from another project directory shows 0 tasks.

#### Goal

Make `watchpost tui` work with any project that has a `MASTER_PLAN.md` by parsing it directly.

#### Approach

- Verify `~/.local/bin/watchpost` wrapper propagates `WATCHPOST_CWD` after restart.
- Parse tasks directly from `MASTER_PLAN.md` headers.
- Map `MASTER_PLAN.md` statuses to TUI columns.
- Dead beads code removal was completed via TASK-1480.

#### Files

- `~/.watchpost/tui/src/lib/bd-client.js`
- `~/.watchpost/tui/src/lib/masterplan-parser.js`
- `~/.watchpost/tui/src/hooks/use-board-data.js`

---

## Foundation (DONE / Pre-existing)

| ID           | Title                                  | Priority | Status |
| ------------ | -------------------------------------- | -------- | ------ |
| ~~TASK-000~~ | Initial import from flow-state subtree | P0       | DONE   |


### FEATURE-1: One reliable build manager for ordered project releases (🔄 IN PROGRESS)

**Priority**: High
**Status**: In Progress
**Lane**: Build manager

Owner request 2026-11-10: investigate Desk release races and proven queues; design and implement a persistent single-owner exact-commit build manager inside Watchpost. Prove only on an isolated Desk copy. Include tests, status view, attribution and terminal notification; hand cut-over plan to Desk owner and Noam. Never change Desk source/hooks or live runtime.

#### Build manager evidence and next gate

- Design note (two-minute read first, details below, sources kept): [docs/build-manager.md](docs/build-manager.md). Desk cut-over plan, not applied: [docs/build-manager-desk-cutover.md](docs/build-manager-desk-cutover.md).
- 2026-11-10, first version (commit 6853274, Codex helper): persistent queue, exact snapshots, one worker, quick/full checks, ancestry ordering, status view. Independently re-checked the same day: its 33 manager tests pass and its saved Desk-copy proof reads back correctly.
- 2026-11-10, review and structural rework (Claude session "Watchpost build track"): a fully tested version now always goes live (no starvation by newer saves); quick and full lanes run side by side; the breaking change is named by walking back to the last passing change, carried forward to later terminals, or found by bisecting; every failing test of every red check is reported in one run; messages wait in a per-terminal inbox because TermFleet refuses pushes from a background program; interrupted checks restart themselves; amended history is accepted from the released line and private branches are refused; release projects get a release step and a restart rule; old private copies are pruned.
- Verified: 47 focused tests (28 manager, 19 HTTP) pass; whole suite 202 pass, 3 fail in untouched pages (agent-track markup, two project-filter checks; unchanged from before this lane); status page checked headless at desktop and phone width with no errors; fresh proof on a private Desk copy: see "Evidence" in the design note.
- 2026-11-10 12:3x: Noam chose "Start watch-only now". Applied without touching the Desk: project `freelance-desk-watch` (trial mode, `watch: true`) checks every newest saved Desk change on a private copy; first change picked up and quick-checked within seconds.
- Open: (1) after a day of watch-only, Noam's go for the real switch (stages 2-3 of the cut-over plan). (2) Desk owner work listed in the cut-over plan (exact-commit modes of its release script, the hook line, the inbox line in its prompt hook). (3) The whole Desk suite has not been run through the manager; that is stage 2 of the cut-over. (4) Push delivery to terminals stays refused by TermFleet; the inbox is the reliable path.
- Production Desk, its hooks and release triggers are untouched.

---

## AI Work Factory (R-26913)

Build of `docs/ai-work-factory-plan.md`, stages 0 to 8. One parent task per stage; each child names its dependencies and its pass check. Code lives on branch `factory/ai-work-factory` (worktree `.worktrees/factory`); proof files in `docs/factory-proof/`.


### ~~TASK-1775~~: Factory stage 0: one truth for tasks (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1776, TASK-1777, TASK-1778, TASK-1779
**Passes when**: One task changed in the plan shows the same in every view (proof script output kept).



### ~~TASK-1776~~: Factory: list every task list and which one is the truth (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1775
**Dependencies**: none
**Passes when**: docs/factory-one-truth.md names each list, who writes it, and whether it reads the plan.



### ~~TASK-1777~~: Factory: make the other lists read-only views of the plan (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1775
**Dependencies**: TASK-1776
**Passes when**: No view keeps its own task copy that can drift; any writer goes through the plan file.



### ~~TASK-1778~~: Factory: proof that one plan change shows the same everywhere (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1775
**Dependencies**: TASK-1777
**Passes when**: scripts/factory-proof-one-truth.js changes one task and reads it back identically from every view; output in docs/factory-proof/.



### ~~TASK-1779~~: Factory: ask Noam before retiring dead task lists (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1775
**Dependencies**: TASK-1776
**Passes when**: Noam answered a button question; nothing removed without his yes.



### ~~TASK-1780~~: Factory stage 1: settings file and factory check (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1781, TASK-1782, TASK-1783, TASK-1784
**Passes when**: Factory check passes on Watchpost and correctly fails on a project with no test command.



### ~~TASK-1781~~: Factory: settings file format and loader (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1780
**Dependencies**: TASK-1778
**Passes when**: Unit tests: valid file loads; each missing or wrong field is named.



### ~~TASK-1782~~: Factory: factory check command that says exactly what is missing (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1780
**Dependencies**: TASK-1781
**Passes when**: Unit tests: check lists every missing piece and warns plainly on weak checks.



### ~~TASK-1783~~: Factory: Watchpost's own settings file (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1780
**Dependencies**: TASK-1782
**Passes when**: Factory check on Watchpost reports ready.



### ~~TASK-1784~~: Factory: stage 1 proof on Watchpost and a project with no tests (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1780
**Dependencies**: TASK-1783
**Passes when**: Proof output: Watchpost passes; a project with no test command fails naming it.



### ~~TASK-1785~~: Factory stage 2: work contract and hidden checks (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1786, TASK-1787, TASK-1788
**Passes when**: A builder that deletes or edits a check is caught and the task is rejected.



### ~~TASK-1786~~: Factory: work contract per task, stored outside the builder copy (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1785
**Dependencies**: TASK-1784
**Passes when**: Unit tests: contract written before work, with checks and protected paths, outside the copy.



### ~~TASK-1787~~: Factory: catch edits to protected paths and checks (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1785
**Dependencies**: TASK-1786
**Passes when**: Unit tests: deleted, edited or added protected file is named and rejected.



### ~~TASK-1788~~: Factory: stage 2 proof with a tampering builder (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1785
**Dependencies**: TASK-1787
**Passes when**: Proof output: tampering builder rejected; honest builder accepted.



### ~~TASK-1789~~: Factory stage 3: dispatcher with private copies and watchdogs (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1790, TASK-1791, TASK-1792, TASK-1793
**Passes when**: Three independent tasks run together with no collision; a stuck one is stopped and reported.



### ~~TASK-1790~~: Factory: pick ready tasks that do not touch each other, cap three (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1789
**Dependencies**: TASK-1788
**Passes when**: Unit tests: blocked, overlapping and over-cap tasks are not started.



### ~~TASK-1791~~: Factory: run each builder in its own copy under .worktrees (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1789
**Dependencies**: TASK-1790
**Passes when**: Unit tests: each builder gets its own branch and folder; progress kept on disk.



### ~~TASK-1792~~: Factory: watchdogs for time, spend, stalls, retries and daily ceiling (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1789
**Dependencies**: TASK-1791
**Passes when**: Unit tests: over-time, over-spend and stalled builders are stopped; three failures stop for Noam.



### ~~TASK-1793~~: Factory: stage 3 proof with three builders and one stuck (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1789
**Dependencies**: TASK-1792
**Passes when**: Proof output: three ran in parallel without collision; the stuck one was stopped and reported.



### ~~TASK-1794~~: Factory stage 4: independent checker gate before release (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1795, TASK-1796, TASK-1797
**Passes when**: A change with deliberately faked "done" does not get through.



### ~~TASK-1795~~: Factory: independent checker on a fresh copy, never the builder (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1794
**Dependencies**: TASK-1793
**Passes when**: Unit tests: checker refuses when it is the builder; runs hidden checks on a fresh copy.



### ~~TASK-1796~~: Factory: join checked changes one at a time, then hand to release (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1794
**Dependencies**: TASK-1795
**Passes when**: Unit tests: only checked changes join the main line, one at a time.



### ~~TASK-1797~~: Factory: stage 4 proof with a faked done (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1794
**Dependencies**: TASK-1796
**Passes when**: Proof output: faked done rejected, real done joined.



### TASK-1798: Factory stage 5: release for any project, watch and auto undo (⏸️ PAUSED)

**Priority**: P1
**Status**: Paused
**Lane**: AI Work Factory

**Dependencies**: TASK-1799, TASK-1800, TASK-1801, TASK-1802
**Passes when**: A deliberately bad release of Watchpost (private copy unless Noam allows live) is undone by itself.



### ~~TASK-1799~~: Factory: build manager entry made from the settings file (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1798
**Dependencies**: TASK-1797
**Passes when**: Unit tests: entry built from factory.json is accepted by the build manager.



### ~~TASK-1800~~: Factory: release step that watches health and undoes by itself (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1798
**Dependencies**: TASK-1799
**Passes when**: Unit tests: unhealthy after release runs rollback and reopens the task.



### ~~TASK-1801~~: Factory: stage 5 proof, bad Watchpost release undone by itself (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1798
**Dependencies**: TASK-1800
**Passes when**: Proof output: good release live, bad release undone, task reopened.



### TASK-1802: Factory: ask Noam before switching any live release path (⏸️ PAUSED)

**Priority**: P1
**Status**: Paused
**Lane**: AI Work Factory

**Parent**: TASK-1798
**Dependencies**: TASK-1801
**Passes when**: Noam answered; nothing serving Freelance Desk changed without his yes.



### ~~TASK-1803~~: Factory stage 6: idea to live on two kinds of project (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1804, TASK-1805, TASK-1806, TASK-1807
**Passes when**: A second, different project goes idea to live with no factory code changed.



### ~~TASK-1804~~: Factory: idea intake and plan-to-tasks command (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1803
**Dependencies**: TASK-1801
**Passes when**: Unit tests: an idea becomes a ledger entry and tasks with checks in the plan.



### ~~TASK-1805~~: Factory: run the whole line idea to live on Watchpost (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1803
**Dependencies**: TASK-1804
**Passes when**: Proof output: one idea went through every stage to live on Watchpost (copy).



### ~~TASK-1806~~: Factory: ask Noam which second project to try (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1803
**Dependencies**: TASK-1801
**Passes when**: Noam picked a project of a different kind.



### ~~TASK-1807~~: Factory: idea to live on the second project, settings file only (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1803
**Dependencies**: TASK-1805, TASK-1806
**Passes when**: Proof output: idea to live; git shows no factory code changed for it.



### ~~TASK-1808~~: Factory stage 7: one board and batched questions (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1809, TASK-1810, TASK-1811
**Passes when**: Noam can see the state of both projects in one place, with the plan numbers.



### ~~TASK-1809~~: Factory: board numbers (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1808
**Dependencies**: TASK-1797
**Passes when**: Unit tests: numbers computed from factory state.



### ~~TASK-1810~~: Factory: board mockup and Noam picks one (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1808
**Dependencies**: TASK-1809
**Passes when**: Noam picked a mockup.



### ~~TASK-1811~~: Factory: build the picked board with batched questions (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1808
**Dependencies**: TASK-1810, TASK-1807
**Passes when**: Headless check: both projects and all numbers visible; questions batched.



### ~~TASK-1812~~: Factory stage 8: install kit, one command per project (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1813, TASK-1814
**Passes when**: A fresh project is onboarded in under fifteen minutes.



### ~~TASK-1813~~: Factory: init command that adds the factory to a project (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1812
**Dependencies**: TASK-1784
**Passes when**: Unit tests: init writes a settings draft and the check reports what is left.



### ~~TASK-1814~~: Factory: stage 8 proof, fresh project onboarded under 15 minutes (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1812
**Dependencies**: TASK-1813, TASK-1807
**Passes when**: Proof output with timing.



### TASK-1815: Fix three stale page tests (project filter, Flow agent rows)

**Priority**: P2
**Status**: Backlog
**Lane**: AI Work Factory

**Dependencies**: none
**Passes when**: tests/unit/project-archive-filter.test.js and tests/unit/agent-tracks-regression.test.js pass; then remove them from knownBroken in .watchpost/factory.json. Red since 2026-11-06. Flow page is being edited by another lane: coordinate first.



### ~~TASK-1816~~: Factory stage 9: roles, rule router, reviewers and real cost (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: TASK-1817, TASK-1818, TASK-1819, TASK-1820, TASK-1821, TASK-1822
**Passes when**: one proof shows: rules route screen/code/risky; a screen task waits for the mockup pick; QA and reviewer reject sends work back with the reason; real cost per role on the board. Noam approved 11.11 ("Add them and build").



### ~~TASK-1817~~: Factory: rule router (screen, code, risky) from settings paths (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: none
**Passes when**: Unit tests: kind from touched and from changed files; stricter wins; planner label never loosens it.



### ~~TASK-1818~~: Factory: intake risk label and pause for vague ideas (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: TASK-1817
**Passes when**: Unit tests: idea gets the highest kind of its tasks; a plan marked unclear asks Noam and starts nothing.



### ~~TASK-1819~~: Factory: design gate, screen tasks wait for the mockup pick (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: TASK-1817
**Passes when**: Unit tests: no builder starts a screen task before Noam picks a mockup.



### ~~TASK-1820~~: Factory: QA and reviewers after the test gate, in parallel, yes/no only (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: TASK-1817
**Passes when**: Unit tests: they run only after tests pass; a "no" goes back to the builder with the finding; QA/reviewer may not be the builder.



### ~~TASK-1821~~: Factory: real cost per role from the agents' own reports (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: TASK-1820
**Passes when**: Unit tests: cost read from agent output, stored per role, shown on the board.



### ~~TASK-1822~~: Factory: stage 9 proof across the roles (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Parent**: TASK-1816
**Dependencies**: TASK-1818, TASK-1819, TASK-1820, TASK-1821
**Passes when**: Proof output in docs/factory-proof/stage9-roles.json.


### ~~TASK-1823~~: Add a check that catches what broke release d4a64d27 (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: none
**Passes when**: a check in tests/ fails on d4a64d27e420cdf0f9c9e5a3b6dffd5f23543f91 and passes after the fix. Health said: unhealthy: Watchpost on port 6010 does not answer

### ~~TASK-1824~~: Add a check that catches what broke release 155f529c (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: none
**Passes when**: a check in tests/ fails on 155f529c4ebc9090f61580be23832115095fc05d and passes after the fix. Health said: unhealthy: Watchpost on port 6010 does not answer

### ~~TASK-1825~~: Add a check that catches what broke release 3be37481 (✅ DONE)

**Priority**: P1
**Status**: Done
**Lane**: AI Work Factory

**Dependencies**: none
**Passes when**: a check in tests/ fails on 3be374818e185bf92331089ce941d4e4949f0aba and passes after the fix. Health said: unhealthy: Watchpost on port 6010 does not answer


### ~~BUG-1717~~: Release failures reach the agent named in the change, not only a terminal (✅ DONE)

**Priority**: P0
**Status**: Done

Repeat of the 11.11 Release fixer fix (f98bb51) - it didn't hold: the fixer waits for Noam's approval. Evidence: modules/build-manager.js:473 post() returns when job.terminal is empty; jobs 221/223/226/235 have terminal='' and outbox has no rows (builders are Claude app sessions). Change: when a job has no terminal, address the message to the commit's 'Agent:' name (agent inbox, /api/builds/inbox?agent=<name>), and resolve the name to a delivery address registered by the agent (TermFleet pane -> termfleet-team send; Claude app session -> recorded session id, delivered by the watcher). Done: a failed change saved by 'Lane 16 builder' with no terminal produces an outbox row for that agent within 60 s. Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### ~~TASK-1826~~: Failure event stream the build watcher can wait on (✅ DONE)

**Priority**: P0
**Status**: Done

Evidence: the watcher only saw runs 223/226 at its timed check; Noam pasted them first. Change: GET /api/builds/events?after=<id> long-poll (or SSE) that returns each failed/interrupted/blocked run with its owner, failing tests and log path the moment it is judged; also an 'every failure' subscriber row in outbox. Done: a waiting client gets the event within 10 s of the job turning failed. After the first task. Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### ~~TASK-1827~~: Agents register where they run when they announce work (✅ DONE)

**Priority**: P1
**Status**: Done

Evidence: /api/builds/working accepts only project, agent, title, plan, done (modules/build-manager-api.js:25-26), so the manager cannot reach an app session. Change: accept 'where' = {kind: termfleet|claude-app|codex, address} and keep the newest per agent name; the build-manager skill tells every agent to send it. Done: the board shows each working agent's platform. After the first task. Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### ~~TASK-1828~~: Release fixer starts only when the owner is not told or silent 20 min (✅ DONE)

**Priority**: P1
**Status**: Done

Evidence: fixers row 9 (job 223) sat 'waiting' for Noam's approval while the owner (Lane 16 builder) fixed it in 4 min (0c66d040). Change: skip the fixer when the owner agent was told and is alive; start it only after 20 min without a fix, and never as a terminal waiting for approval without telling the watcher. Done: test with an alive owner starts no fixer. After the first two tasks. Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### ~~TASK-1829~~: End-to-end test: a failed change without a terminal reaches its owner (✅ DONE)

**Priority**: P1
**Status**: Done

Change: test in Watchpost that submits a change seen from git with 'Agent: X' and no terminal, makes its check fail, and asserts an inbox row for X, an event on the stream, and a 'told: X' mark on the board card. Fails on today's code (post() drops it). Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### ~~TASK-1830~~: Board shows who was told about each red card; nobody told alerts (✅ DONE)

**Priority**: P2
**Status**: Done

Evidence: post() drops silently with no log (build-manager.js:473). Change: each red card shows 'told: <agent/terminal> at hh:mm' or 'nobody told'; a red card with nobody told for 5 min raises one health alert and a log line. Report: docs/investigations/2026-11-12-release-failures-reach-nobody.md



### TASK-1831: Move all coach data to SQLite + Settings profile (🔄 IN PROGRESS)

**Priority**: Medium
**Status**: In Progress
**Lane**: health-app

**Key**: coach-sqlite-profile

Noam: אני ארצה שהכל יהיה ב-SQLite; profile out of code; MD mirrors



### TASK-1832: לתקן את בדיקת השחרור של Desk (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

הרצה חיה של 140 תורות (אישור נועם 12.12 בכרטיס) רצה; ענף claude/desk-gate-refresh ב-Desk. 87 מתוך 94 עברו; נמצא באג שמונע מהבדיקה לעבור, מתקן



### TASK-1833: לומד המפעל ירוץ בלי GPT, על תשובות שמורות (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

בנוי בענף factory/shadow-learner-playback ב-Watchpost; הרצת Watchpost ידנית עברה, הרצת Desk ידנית רצה; מחכה לבדיקה ולאישור נועם להפעיל מחדש



### TASK-1834: בדיקה שבורה מראש: לעצור ולשלוח כרטיס אחד (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

בנוי בענף factory/shadow-learner-playback: הפרויקט מושהה, כרטיס אחד לכל בדיקה שבורה, בדיקה יומית משחררת לבד



### TASK-1835: מכסה נגמרה: לבקש מנועם להגדיל במקום להיכשל (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

בנוי בענף factory/shadow-learner-playback: לפי הספירה האמיתית, כרטיס אחד ביום; המפעל לא משנה את התקרה בעצמו



### TASK-1836: הלקחים של המפעל ייכנסו לתכנון ולבנייה (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

בנוי בענף factory/shadow-learner-playback: טבלת לקחים, קובץ lessons/<project>.md, נכנס לפרומפט של המתכנן ולכל בונה



### TASK-1837: לנקות את תור הלומד לענף הראשי בלבד (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

416 שורות מחוץ לענף הראשי סומנו pruned (גיבוי ב-watchpost-backups/2026-12-12-shadow-queue-prune); התיקון בקוד בענף factory/shadow-learner-playback, עוד לא חי



### TASK-1838: בדיקת השחרור של Desk ישנה גם בענף הראשי בשרת

**Priority**: P1
**Status**: Todo
**Lane**: AI Work Factory

origin/main של Desk מקדים ב-216 שמירות את main המקומי; גם בו כל 113 המקרים מסומנים כנוגעים (טקסט הכלים השתנה ב-12.12 ו-program:chatgpt נמדד אחרת). רענון אמיתי צריך ריצה חיה של כ-113 מקרים על origin/main, באישור נועם בלבד. ההרצה של 140 התורות היום רוענה על main המקומי הישן.



### TASK-1839: Desk: 'עובד מהבית בחמישי' נשמר בפרופיל ולא בידע

**Priority**: P1
**Status**: Todo
**Lane**: AI Work Factory

בהרצה החיה על 06ebf00 (12.12) המודל שמר 'מעכשיו אני עובד מהבית בכל חמישי' עם profile_set במקום know_add, פעמיים היום (פעם אחת ב-1.12). כנראה מאז PR 111 (11.12) שבו ChatGPT רואה את הכלים בתחילת התור. לבדוק מה חסר למודל כדי להבדיל בין השניים, או אם המקרה קשוח מדי.



### TASK-1840: Desk: התזכורת למעלה עדיין לא יורדת כשהוא אומר שיחכה (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

המקרה של נועם מ-11.12 ('דיברתי עם הבוט על זה והוא השאיר את התזכורת סתם'). PR 139 היה אמור לתקן, ובהרצה החיה על 06ebf00 המקרה עדיין אדום: הבוט שואל 'ממי אתה מתכוון לבקש' ומשאיר את התזכורת למעלה.



### TASK-1841: המפעל: הרצת צל של Desk תיקח דקות ולא שעה (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

בנוי בענף factory/shadow-learner-playback (b011731): בדיקות הדפדפן רצות רק כשהשינוי נוגע במסך, השרת או הקובץ שלהן, הגרסה הקודמת מריצה רק מה שנכשל, 2 במקביל. מדידה אמיתית רצה.



### TASK-1842: Desk: שינוי בפרומפט מביא איתו את ההרצות החיות שלו (👀 REVIEW)

**Priority**: P1
**Status**: Review
**Lane**: AI Work Factory

כלל: שינוי שנוגע במה שהמודל מקבל חייב להביא בדיקות חיות טריות למקרים שהוא נוגע בהם, בתוך המכסה של אותו יום; אחרת בדיקת השחרור נכשלת. ענף ו-PR ב-Desk, בלי מיזוג.



### TASK-1843: Factory: factory-stage1 lease test flaky under shadow load

**Priority**: P2
**Status**: Backlog

12.12: shadow replay 503 (f8515db) failed once on tests/unit/factory-stage1 lease message (expected empty output to contain REQ-3 lease 1 is no longer valid); alone it passes 9/9 twice. The shadow now reruns a failed check once (9f7f859). Find why the lease message is missing under load and fix the test or the script.



### TASK-1844: Desk A2: storeroom reminder gets no day on GPT

**Priority**: P2
**Status**: Backlog

Noam 12.12 card: out of the Desk release gate as a measurement (still runs and is counted), with a fix task each. Fails on_day for 'מחסן' (26 of 35 on GPT since 30.11). Fix what the model is missing, run 3 times, then take A2 off tests/measuring.json.



### TASK-1845: Desk H1: tie between two of his items not made on GPT

**Priority**: P2
**Status**: Backlog

Noam 12.12 card: out of the Desk release gate as a measurement (still runs and is counted), with a fix task each. Turn 1 'tied: 0 ties' (red on 30.11, 1.12, 3.12, 5.12, 12.12). Fix, run 3 times, take H1 off the list.



### TASK-1846: Desk N2: reply does not name the number 20 on GPT

**Priority**: P2
**Status**: Backlog

Noam 12.12 card: out of the Desk release gate as a measurement (still runs and is counted), with a fix task each. reply_names ['20'] missing (red 1.12, 3.12, 9.12, 12.12). Fix, run 3 times, take N2 off the list.



### TASK-1847: Desk R3: reply misses his named items (HR, college...) on GPT

**Priority**: P2
**Status**: Backlog

Noam 12.12 card: out of the Desk release gate as a measurement (still runs and is counted), with a fix task each. reply_names misses several of his items; long-flaky. Fix, run 3 times, take R3 off the list.



### TASK-1848: Desk R18: parts not marked or turn times out on GPT

**Priority**: P2
**Status**: Backlog

Noam 12.12 card: out of the Desk release gate as a measurement (still runs and is counted), with a fix task each. marked_parts 0 of 1, once a 240s timeout. Fix, run 3 times, take R18 off the list.



### BUG-1718: Board shows tasks as open that their plan already marks DONE/DECIDED/EXTERNAL

**Priority**: High
**Status**: Backlog
**Lane**: Board accuracy

Found in the 13 Dec cleanup. The plan file says done but the board reads planned, and the status endpoint answers 'format not supported', so they cannot be closed from Watchpost either. Examples: rough-cut-mvp TASK-055, 056, 216, 217, 218, 222, 263 (headers '### TASK-055 Title' without a colon; table cells like '✅ DONE (2026-05-19)', 'EXTERNAL', 'DECIDED'); bina-meatzevet-courses TASK-283 (bold id in table); botson T-171; arthouse ARTH-132, 134, 135. Fix the parser and the write-back for the whole class (all table and header variants across every registered plan), with a check that scans every plan for ids the plan marks done but the board shows open.

