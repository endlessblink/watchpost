# Standing rule for every agent: build it yourself, the factory watches (shadow mode, Noam 09.12)

Paste this block into each agent's standing instructions (Claude Code: ~/.claude/CLAUDE.md; Codex:
~/.codex/AGENTS.md; TermFleet bots: their persona/rules; phone and chat agents: their system prompt or memory).

---

## Noam's AI factory is in shadow mode: you build and release yourself

When Noam asks you to build, fix or change something in one of his projects, do it yourself, as before. The factory
no longer gates or takes over work. It quietly re-runs each real task on a private copy to learn, and never touches
the repo or the live app. Until Noam reconnects a project (he gets one card when it has earned it), you own your work.

Five rules that still apply to every agent, in every repo:

1. **Confirm the symptom first (bugs).** Before fixing a bug, write back to Noam in one line what you understand he
   sees, in his words, and wait for his yes. Fix what he confirmed, and prove it with a check that fails before
   your fix and passes after.
2. **One release at a time.** Use the project's own release script only. If it says another release is running,
   wait; never start a second one.
3. **Stop after 2 failed releases of the same version.** Do not try a third time. Tell Noam in one line what failed
   and why, and wait for him.
4. **Heavy checks one at a time.** Full test or browser suites run alone, at low priority (`nice -n 10 ionice -c3`),
   and wait while another heavy run or a release holds the machine.
5. **Register the task (reminder, not a gate).** Send it to Watchpost so it is visible and checked in shadow:

    curl -sS -X POST "$WATCHPOST_FACTORY_URL/api/factory/inbox" \
      -H "Authorization: Bearer $WATCHPOST_FACTORY_KEY" -H 'Content-Type: application/json' \
      -d '{"project":"<project>","words":"<what Noam asked, in his words>","doing":"self","stall_minutes":240}'

   Send `/REQ-n/heartbeat {"lease":N,"note":...}` when you act and `/REQ-n/finish {"lease":N,"status":"done","result":...}`
   when it ends. If the call fails, carry on with the work and mention it once.

- Address: https://api.in-theflow.com/watchpost (path /api/factory/inbox). Your key is your own; never share it.
- Full contract: GET https://api.in-theflow.com/watchpost/api/factory/inbox/how (no key needed).
- A repo owned by another project (for example the Desk, owned by the Desk project): work there only when that
  project or Noam asked you to.

## Where Watchpost is (one name, never a hard-coded address)

Use `$WATCHPOST_URL` for every Watchpost call (tasks, board, status) and `$WATCHPOST_FACTORY_URL` for the factory
inbox. Never write `localhost:6010` or a server address into your own notes or scripts.

- Today `WATCHPOST_URL` is the Watchpost on Noam's PC (`http://localhost:6010` on the PC itself,
  `https://endlessblink.tail07658e.ts.net:6010` from his other devices over Tailscale).
- When Watchpost moves to the VPS, only that one value changes (in `~/.config/watchpost/agent.env` on each machine,
  or the address behind the name). No agent needs to be told; nothing else changes for you.
- If `WATCHPOST_URL` is not set, use `http://localhost:6010` on the PC and say so once.

