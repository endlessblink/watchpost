# Monitoring in Watchpost (Noam 15.12.2026, key monitoring-in-watchpost)

Every admin monitor of every project reports here, so Noam has one place and one morning summary.
Monitors only report. A monitor never stops, interrupts, resolves or closes any work.

## Report (any project, any machine, any cloud run)

```
POST <watchpost address>/api/factory/inbox/monitor/report
Authorization: Bearer <your agent key>       (the same keys as /api/factory/inbox)
Content-Type: application/json

{ "monitor": "waiting-email", "project": "desk", "expect_minutes": 60, "ok": true,
  "findings": [ { "key": "card:cmsg_123", "kind": "waiting", "what": "release card waits on Noam since 11:21",
                  "do": "answer the card", "link": "https://claude.ai/...", "hold_hours": 0 } ] }
```

- Send the WHOLE current set for that monitor and project every run. A key you sent before and leave out now is closed.
- `key` is stable for the same problem (for example the thread or card id). Keys starting with `_` are Watchpost's.
- `hold_hours`: leave the finding out of the morning summary until it has held this long (thread hygiene: the thread
  is reminded first, Noam hears only what still holds 12h later).
- Could not run, or a source could not be read? Send `"ok": false, "error": "<why>"`. Nothing closes, and the failure
  itself shows as a finding. Never fail silently.
- A monitor that has not reported for twice its `expect_minutes` shows as a finding by itself.

## Read

- The server itself (health, bots, backups): `docs/vps-health.md`.
- `GET /api/factory/inbox/monitor/board`: every monitor (last run, silent or not) and every open finding.
- `GET /api/factory/inbox/monitor/summary`: the morning summary text in Hebrew (new, closed since the last summary, still open).
- `POST /api/factory/inbox/monitor/summary/sent`: call it only after the summary reached Noam; the next summary counts from here.
