---
name: watchpost-connect
description: Connects the existing agent session to Watchpost without launching another model or taking a task. Use when the user says "connect to Watchpost", "התחבר ל-Watchpost", "תתחבר ל-Watchpost", or "תתחבר לוואטצ׳פוסט".
---

# Connect this agent to Watchpost

Canonical onboarding contract — 18 December 2026.

The request connects the agent already in this conversation. Do not install or
launch another provider, including Gemini CLI when this agent is Antigravity.
Do not create, choose or claim a task merely to connect.

1. Read the [canonical task and outage rules](../../docs/agent-rules/claiming.md).
   This contract governs connection; older task-sync advice does not authorize
   creating a task, replaying claims or assuming ownership during connection.
2. Identify this agent's actual provider and current session. Reuse a previously
   confirmed identity from this conversation or a native host receipt for this run.
   Do not reuse a parent, another provider, or another session's identity just
   because it appears in inherited environment variables.
3. Run `wp-agent connect --project "$PWD" --agent <your-provider>:<your-session> --json`.
   If no trustworthy current-session identity is available, run
   `wp-agent connect --project "$PWD" --provider <your-actual-provider> --json` once.
   This creates only a unique coordination identity, not a model process. Retain
   the returned `agent` and pass it with `--agent` on all later Watchpost commands.
   Do not ask the user to choose or paste setup text.
   If the shell returns command-not-found (exit 127), locate the installed
   `~/.local/bin/wp-agent`; otherwise use `../../bin/wp-agent` resolved from this
   canonical skill directory. This fallback is only for a missing PATH entry,
   never for a tool-policy denial. Do not install or start a provider to connect.
4. Confirm success only when the command exits 0 with `state:online`,
   `presence:registered`, and a verified `context` summary. Tell the user briefly
   that this session connected. `ownershipVerified:false` is expected: connection
   grants no task ownership. If a tool denies this command, report the exact gate;
   do not reroute it through another executable or change permissions yourself.
5. Keep presence fresh with `wp-agent pulse --project "$PWD" --agent <returned-agent> --json`
   while working, at least every ten minutes. Pulse renews only this agent's saved
   claims; it never takes work. When the session ends, `wp-agent exit` with the
   same project and identity ends local lifecycle tracking, not task ownership.
   Follow the canonical rules separately when actual project work is requested.

Use `WATCHPOST_URL` and the installed client configuration. Never request or print
credentials. Unknown projects, refusals, invalid responses and transport outages
are unconfirmed connection states; report them truthfully and follow the canonical
rules. A skill being installed does not prove this session executed it.
