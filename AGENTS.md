# Watchpost Agent Instructions

Read `CLAUDE.md` before modifying this repository. It documents the application,
API surface, and the current network/VPS operating contract.

## Security-Critical Contract

- Keep Watchpost bound to `127.0.0.1:6010` by default.
- Do not expose Watchpost directly on `0.0.0.0` or the workstation LAN address.
- Remote access is private Tailnet access through:
  `https://endlessblink.tail07658e.ts.net:6010`
- Manage it only with:

  ```bash
  watchpost remote enable
  watchpost remote disable
  watchpost remote status
  ```

- Use Tailscale Serve, never Funnel, for Watchpost.
- Do not reset or alter the existing Funnel on HTTPS 443; it proxies localhost
  port 9544 for a separate service.

## Mandatory VPS Capability

Watchpost must continue connecting outbound from this PC to the VPS over SSH and
mapping all registered plus auto-discovered Docker/systemd services.

Do not ship a networking or authentication change unless all of these remain true:

1. Local `GET /api/status` returns HTTP 200.
2. Direct LAN access to port 6010 is blocked.
3. Private Tailscale access works when enabled.
4. `GET /api/vps/status` returns resources and services with `sshError: null`.
5. VPS logs, restart, and update API routes remain mounted.

The live baseline recorded on 2026-06-15 was 23 mapped VPS services.

## Verification

Use the same Node runtime as the systemd service:

```bash
/usr/bin/node node_modules/vitest/vitest.mjs run
bash -n watchpost
```

The security/network regression tests are:

- `tests/unit/network-access.test.js`
- `tests/unit/remote-access-cli.test.js`
- `tests/unit/vps-mapping-regression.test.js`

Verify the live service after a restart:

```bash
systemctl --user is-active watchpost.service
ss -ltnp 'sport = :6010'
curl -sS http://127.0.0.1:6010/api/status
curl -sS http://127.0.0.1:6010/api/vps/status
tailscale serve status
```

## Worktree Safety

The worktree may already contain unrelated user changes, especially in
`projects.json`, `server.js`, `.watchpost/`, and restart logs. Preserve them.
Do not reset, clean, or broadly rewrite the worktree.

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

## Taking and handing over tasks (Noam 13.12.2026)

Every agent (Claude threads, Dot, others) takes, hands over and gives back tasks only through `plan-db` claim /
touch / handoff / release, with a note on the state of the work; a hold silent past the limit can be taken.
See `docs/agent-handoff.md`.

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
