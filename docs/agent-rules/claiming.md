<!-- watchpost-claiming:start (written by wp-agent-setup from Watchpost docs/agent-rules/claiming.md; change it there) -->
## Taking work from Watchpost (Noam 18.12.2026)

Any agent (Claude, Codex, anything) may be told "take a free Watchpost task here, do it, open a PR". Several agents may
work on this repo at once; these rules keep them from colliding.

- Take a task only with `wp-task next --project <this repo>` (a named one: `wp-task claim --project <repo> --id <ID>`).
  Exit 0: it is yours. 3: someone else holds it, take another. 5: nothing free, stop. 4: no confirmed answer;
  use the outage procedure below, never assume ownership. 6: no such task. 7: unfinished work can be continued; review the returned context and explicitly
  claim the appropriate ID. Exit 7 claims nothing; do not repeat `next` expecting it to pick for you.
- Read `wp-task context --project <repo>` before choosing work (`--id <ID>` for one task, `--json` for structured
  output). It shows ownership, saved progress, prior location when recorded, and readiness blockers without changing
  tasks or leases. `next` and named `claim` also read this context before requesting ownership. A missing context
  response does not grant ownership. Context is a snapshot; only a successful claim grants ownership.
- `next` asks for an explicit claim when an expired/released/handoff task is ready in the requested lane/priority.
  Held tasks, dependencies and reservations remain protected. Historical canonical Working tasks with unknown
  ownership are shown as `ownership_unknown`, not automatically taken. Nothing here starts another agent.
- You are one session, named `<tool>:<session id>`. `wp-task whoami` shows the name; if it has none, pick one once
  (for example `codex:` and 8 random letters) and pass `--agent <name>` on every call.
- Work only in the worktree and branch that `next`/`claim` printed (its `start:` line makes them), never in the main
  checkout. During a verified outage, the isolated preparation procedure below is the only exception.
- Renew while you work: `wp-task touch --project <repo> --id <ID>` at least every 10 minutes. A lease runs out after
  30 minutes; then another agent may take the task and your token stops working.
- Save useful progress with `touch --note "<done, remaining, verification>" --branch <branch> --worktree <path>
   --pr <URL> --next "<next action>"`. These fields also work with release/handoff. Saved locations are historical
  evidence: inspect them and preserve existing work before continuing. Missing locations remain unknown.
- The pull request body must hold the line `next`/`claim` printed: `Watchpost: <project>#<ID> gen <n>`. Without it,
  or after your lease passed to someone else, Assembly Line does not merge.
- Where the project's list asks for proof, `wp-task done` needs `--evidence "<what was checked, and what it showed>"`; without it the
  close is refused and says so. A task closed by its merged pull request brings the merge as its evidence by itself.
- When that pull request finishes the task, add a second line, `Closes <ID>`: Assembly Line then closes the task once the
  change is live. Without it the task stays open after the merge. Leave it out when more work on the task is still to come.
- Never merge, and never push to main or master. Assembly Line merges.
- When you stop before the end (stuck, out of tokens, session ending), give it back with where it stands:
  `wp-task release --project <repo> --id <ID> --note "<state of the work>"` (or `wp-task handoff ... --reason stuck`).
  The next agent sees the saved progress before choosing and claiming an explicit task.

### All agent types and outages (Noam 18.12.2026)

- When asked to connect an existing agent, follow [the canonical onboarding skill](../../skills/watchpost-connect/SKILL.md).
  `wp-agent connect` enrolls this session and reads context; it does not launch a model or claim work.
- Participation is mandatory for every provider, including nested and factory agents. Use the managed entrypoint
  `wp-agent <provider> --project <repo> -- <provider arguments>` where available. A directly launched agent must
  follow this same protocol; installed instructions alone do not prove its hooks are running.
- Report loss of Watchpost immediately: "Watchpost unavailable; work is unregistered and ownership unverified."
  If the native host provides `TERMFLEET_WATCHPOST_STATE`, read that coordination receipt at startup and after
  a reported failure. Missing or unreadable state grants no ownership; presence registration alone is not a claim.
  A timeout or disconnected server must not stop useful isolated preparation. Authorization failures, another
  owner's claim, unknown tasks, invalid replies and damaged canonical data are refusals, not offline permission.
- From a clean, separate Git worktree on a unique development branch, run
  `wp-task offline begin --project <repo> --id <ID> --note "<intended work>"` (omit ID if not yet known).
  The command checks the outage and records durable local context. If admission or persistence fails, do not edit.
  Preserve prior dirty work; never reset it to satisfy this check. Read-only investigation may continue.
- While provisional, edit, check and commit only in that isolated worktree. Save checkpoints with
  `wp-task offline record --project <repo> --note "<done, remaining, checks>"`; inspect with `wp-task offline status --project <repo>`.
  A new session reads `wp-task offline list --project <repo>` to discover unfinished local work and its original owner.
  To resume an abandoned journal, inspect its worktree and use `offline recover --from-agent <recorded owner>`
  with your own current agent identity. This preserves the original attribution and requires a fresh real claim;
  never impersonate the previous agent or reuse its ownership as proof.
  Do not change shared task status, push, create a PR, deploy or declare completion. Offline work is uncoordinated:
  duplicate effort cannot be ruled out while the central service is unreachable.
- When service returns, run `wp-task offline recover --project <repo> --id <ID>`. Recovery reads fresh context
  and confirms ownership. It never replays old claims or completion updates. Conflicts preserve the local work;
  report them rather than taking another owner's task. After success, review the changes, rerun required checks,
  and use the actual current generation in the PR. A local journal or an old receipt is never proof of ownership.
- Use `wp-agent coverage --json` and `wp-agent-setup check <repo>` to inspect installed integration. A provider
  listed as available is not proof that every existing or future session is managed. Keep uncovered entrypoints visible.
<!-- watchpost-claiming:end -->
