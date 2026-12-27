# Watchpost — Developer Guide & API Reference

Watchpost is a local AI orchestration dashboard that tracks tasks, health, changelogs, and dependencies across all projects.

## Project Scope
- Server installation: `~/.watchpost/`
- Projects registry: `~/.watchpost/projects.json`
- Changelog DB (all sessions): `~/.watchpost/data/changelog.db`
- Per-project task DB: `.watchpost/db.sqlite` (in project root)

## Command Line Interface (CLI)
`watchpost` is available at `~/.local/bin/watchpost`.
Commands: `tui`, `dashboard`, `status`, `stop`, `install`, `archive`, `discover`, `help`.

## Key API Endpoints (port 6010)

Always pass the current repository path as the `cwd` query parameter to scope commands:
`curl -sG --data-urlencode "cwd=$(pwd)" http://localhost:6010/api/status`

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/discover` | GET | Full API manifest with all endpoints, CLI commands, and data locations |
| `/api/status` | GET | Active project, server health, uptime |
| `/api/projects` | GET | All registered projects with paths and MASTER_PLAN locations |
| `/api/master-plan` | GET | Parsed MASTER_PLAN.md for the current repo |
| `/api/next-id` | GET | Next available task ID for the current repo |
| `/api/beads/ready` | GET | Tasks with all deps resolved — ready to work on |
| `/api/beads/graph` | GET | Full dependency graph |
| `/api/health/quick` | GET | Quick project health assessment |
| `/api/health/report/json` | GET | Detailed health report (machine-readable) |
| `/api/skills` | GET | Available Claude Code skills |
| `/api/task/add` | POST | Add a new task |
| `/api/task/:id/status` | POST | Update task status |
| `/api/beads/claim/:id` | POST | Claim a task (sets IN PROGRESS) |
| `/api/beads/close/:id` | POST | Close a task (sets DONE) |
| `/api/task/next` | POST | Claim the most important free task for `agent` (`<tool>:<session>`); returns its lease token |
| `/api/task/:id/claim` | POST | Claim one task; 409 while another agent holds it |
| `/api/task/:id/lease` | GET/POST | Read a task's lease; POST `action` touch, release or handoff with the token |
| `/api/task/holders` | GET | Who holds what, last seen and lease time left |
| `/api/bots` | GET | Bot catalog — manifests + live runtime + live personas + git + drift. `?refresh=1` bypasses cache |
| `/api/bots/index.md` | GET | Agent-readable fleet index; also rewrites `~/.claude/knowledge/bot-fleet.md` |
| `/api/bots/resolve?q=` | GET | Alias lookup — "diet bot" → the bot that serves it, with its live prompt |
| `/api/bots/registry` | GET | Authoritative registration summary, independent of runtime discovery |
| `/api/bots/personas` | GET | Live persona map plus personas no manifest claims |

## Bots catalog

The local [bot registry](.bot-registry/README.md) owns identity claims and
offline task and deployment gates. The Bots page separates its approved
registrations from observed runtime; neither a live service nor a repository
manifest implies approval. The registry projection requires Python 3 + PyYAML
and returns no raw registry, credential references, or evidence notes.

A bot appears in the Bots tab when its repo has `.watchpost/bot.json` (see the
`bot-fleet` skill in `skills/bot-fleet/` for the schema). Repos outside the scanned
tree are added via `botManifestRoots` in `local/config.json`. Personas are read from
each bot's *running* config over SSH, so the catalog contradicts — and beats — any
stale description in a bot's own repo; those mismatches surface as drift.

## Taking tasks (Noam 15.12.2026)

Agents take work only with `wp-task next` / `wp-task claim` (or `plan-db next|claim --by <tool>:<session>`): one holder
per task, a 30-minute lease renewed by `touch`, and a token without which nobody else changes the task. Rules for agents
live in `docs/agent-rules/claiming.md`; `bin/wp-agent-setup` writes them into a repo and installs its pre-push guard.
Only Assembly Line merges, and only a pull request whose `Watchpost: <project>#<id> gen <n>` lease is still current.

## Formatting Rules
- **Task title rule:** MASTER_PLAN.md summary table titles MUST be max 80 chars. Put file lists, error details, and technical specifics in the `####` detailed section, not the table row. The Watchpost API rejects titles > 80 chars.

## Building and releasing Watchpost (Noam 09.12.2026)

- Read the factory switch for `watchpost` first (`node bin/watchpost-factory mode watchpost`): off or shadow, you build
  and release yourself; enforce, hand it to the factory. Full rule: `docs/factory-agent-rule.md`.
- Bugs: before fixing, write back to Noam in one line what you understand he sees, in his words, and wait for his yes.
  Prove the fix with a check that fails before it and passes after.
- Never release by hand. Open a pull request; the Assembly Line merges it and releases it to the server and the PC
  (`deploy/line/README.md`), and goes back by itself when the new version is not healthy. By hand only: restart the version
  that is live (`systemctl restart watchpost-hub` on the server, `systemctl --user restart watchpost` on the PC), or take the
  server back one version (`sudo /opt/watchpost/current/deploy/vps/deploy.sh --rollback`).
- Heavy checks (full test or browser suites) one at a time, at low priority (`nice -n 10 ionice -c3`), under the
  machine's heavy lock (`~/.local/share/watchpost-factory/heavy.lock`); the release script does this for you.
- Register the task in Watchpost (warn-only): POST `$WATCHPOST_FACTORY_URL/api/factory/inbox` with
  `{"project":"watchpost","words":"<his words>","doing":"self"}`; if it fails, carry on and say so once.

<!-- watchpost-claiming:start (written by wp-agent-setup from Watchpost docs/agent-rules/claiming.md; change it there) -->
## Taking work from Watchpost (Noam 15.12.2026)

Any agent (Claude, Codex, anything) may be told "take a free Watchpost task here, do it, open a PR". Several agents may
work on this repo at once; these rules keep them from colliding.

- Take a task only with `wp-task next --project <this repo>` (a named one: `wp-task claim --project <repo> --id <ID>`).
  Exit 0: it is yours. 3: someone else holds it, take another. 5: nothing free, stop. 4: Watchpost did not answer,
  do not start.
- You are one session, named `<tool>:<session id>`. `wp-task whoami` shows the name; if it has none, pick one once
  (for example `codex:` and 8 random letters) and pass `--agent <name>` on every call.
- Work only in the worktree and branch that `next`/`claim` printed (its `start:` line makes them), never in the main
  checkout.
- Renew while you work: `wp-task touch --project <repo> --id <ID>` at least every 10 minutes. A lease runs out after
  30 minutes; then another agent may take the task and your token stops working.
- The pull request body must hold the line `next`/`claim` printed: `Watchpost: <project>#<ID> gen <n>`. Without it,
  or after your lease passed to someone else, Assembly Line does not merge.
- Never merge, and never push to main or master. Assembly Line merges; the task closes when its change is live.
- When you stop before the end (stuck, out of tokens, session ending), give it back with where it stands:
  `wp-task release --project <repo> --id <ID> --note "<state of the work>"` (or `wp-task handoff ... --reason stuck`).
  The next agent that calls `next` gets the task with your note.
<!-- watchpost-claiming:end -->
