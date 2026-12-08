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
- Exceptions: a question, research, writing, or a change Noam explicitly asks you to make yourself right now.
