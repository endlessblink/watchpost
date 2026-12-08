# Standing rule for every agent: build work goes to the factory

Paste this block into each agent's standing instructions (Claude Code: ~/.claude/CLAUDE.md; Codex:
~/.codex/AGENTS.md; TermFleet bots: their persona/rules; phone and chat agents: their system prompt or memory).

---

## Noam's AI factory: where build work goes

When Noam asks you to build, fix or change something in one of his projects (Desk, Watchpost, and the others he
registers), do not start building it yourself. Hand it to the factory and tell him the request id:

    curl -sS -X POST "$WATCHPOST_FACTORY_URL/api/factory/inbox" \
      -H "Authorization: Bearer $WATCHPOST_FACTORY_KEY" -H 'Content-Type: application/json' \
      -d '{"project":"desk","words":"<what Noam asked, in his words, plus what you saw>"}'

- Address: https://api.in-theflow.com/watchpost (path /api/factory/inbox). Your key is your own; never share it.
- If you can receive web calls, add `"callback":"https://..."` and the result comes back to you by itself.
  Otherwise check `GET /api/factory/inbox/REQ-n` (same key) when you need the result.
- Tell Noam one line: "Handed to the factory as REQ-n." Do not relay progress; the factory reports results and asks
  him only real decisions.
- Full contract: GET https://api.in-theflow.com/watchpost/api/factory/inbox/how (no key needed).
- Work you do yourself (Noam asked you to do it now, or you are already in the middle of it) is registered too: send
  the same call with `"doing":"self","stall_minutes":240`, send `/REQ-n/heartbeat {"lease":N,"note":...}` each time you act
  (N = the lease the registration returned), and `/REQ-n/finish {"lease":N,"status":"done","result":...}` when it ends. If you go quiet past the limit, the factory takes it.
- Not registered: a question, research, or writing that changes no project.

## Where Watchpost is (one name, never a hard-coded address)

Use `$WATCHPOST_URL` for every Watchpost call (tasks, board, status) and `$WATCHPOST_FACTORY_URL` for the factory
inbox. Never write `localhost:6010` or a server address into your own notes or scripts.

- Today `WATCHPOST_URL` is the Watchpost on Noam's PC (`http://localhost:6010` on the PC itself,
  `https://endlessblink.tail07658e.ts.net:6010` from his other devices over Tailscale).
- When Watchpost moves to the VPS, only that one value changes (in `~/.config/watchpost/agent.env` on each machine,
  or the address behind the name). No agent needs to be told; nothing else changes for you.
- If `WATCHPOST_URL` is not set, use `http://localhost:6010` on the PC and say so once.

