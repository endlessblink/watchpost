<!-- watchpost-claiming:start (written by wp-agent-setup from Watchpost docs/agent-rules/claiming.md; change it there) -->
## Taking work from Watchpost (Noam 18.12.2026)

Any agent (Claude, Codex, anything) may be told "take a free Watchpost task here, do it, open a PR". Several agents may
work on this repo at once; these rules keep them from colliding.

- Take a task only with `wp-task next --project <this repo>` (a named one: `wp-task claim --project <repo> --id <ID>`).
  Exit 0: it is yours. 3: someone else holds it, take another. 5: nothing free, stop. 4: Watchpost did not answer,
  do not start. 6: no such task. 7: unfinished work can be continued; review the returned context and explicitly
  claim the appropriate ID. Exit 7 claims nothing; do not repeat `next` expecting it to pick for you.
- Read `wp-task context --project <repo>` before choosing work (`--id <ID>` for one task, `--json` for structured
  output). It shows ownership, saved progress, prior location when recorded, and readiness blockers without changing
  tasks or leases. `next` and named `claim` also read this context before requesting ownership. A missing context
  response means do not start. Context is a snapshot; only a successful claim grants ownership.
- `next` asks for an explicit claim when an expired/released/handoff task is ready in the requested lane/priority.
  Held tasks, dependencies and reservations remain protected. Historical canonical Working tasks with unknown
  ownership are shown as `ownership_unknown`, not automatically taken. Nothing here starts another agent.
- You are one session, named `<tool>:<session id>`. `wp-task whoami` shows the name; if it has none, pick one once
  (for example `codex:` and 8 random letters) and pass `--agent <name>` on every call.
- Work only in the worktree and branch that `next`/`claim` printed (its `start:` line makes them), never in the main
  checkout.
- Renew while you work: `wp-task touch --project <repo> --id <ID>` at least every 10 minutes. A lease runs out after
  30 minutes; then another agent may take the task and your token stops working.
- Save useful progress with `touch --note "<done, remaining, verification>" --branch <branch> --worktree <path>
   --pr <URL> --next "<next action>"`. These fields also work with release/handoff. Saved locations are historical
  evidence: inspect them and preserve existing work before continuing. Missing locations remain unknown.
- The pull request body must hold the line `next`/`claim` printed: `Watchpost: <project>#<ID> gen <n>`. Without it,
  or after your lease passed to someone else, Assembly Line does not merge.
- Never merge, and never push to main or master. Assembly Line merges; the task closes when its change is live.
- When you stop before the end (stuck, out of tokens, session ending), give it back with where it stands:
  `wp-task release --project <repo> --id <ID> --note "<state of the work>"` (or `wp-task handoff ... --reason stuck`).
  The next agent sees the saved progress before choosing and claiming an explicit task.
<!-- watchpost-claiming:end -->
