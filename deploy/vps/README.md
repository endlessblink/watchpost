# Watchpost hub on the VPS

The always-on Watchpost that holds the factory inbox (docs/factory-inbox.md). It runs beside the read-only
mirror (port 6010) on **127.0.0.1:6011** as user `endlessblink`; nothing listens publicly by itself.

| What | Where |
|---|---|
| Code (one folder per release) | `/opt/watchpost/releases/<sha>`, live = `/opt/watchpost/current` |
| Factory state: queue, runs, agent keys | `/var/lib/watchpost/factory` (never touched by a release or rollback) |
| Settings (notify command, ...) | `/etc/watchpost/hub.env` |
| Backups, 14 days | `/var/backups/watchpost/<date>-<time>` (daily 03:30 and before every release, each in a folder of its own): factory state, the cloud agents' board (`board/`), their keys, the GitHub watcher's files, and in `version` the release that ran then. Every copy is opened before it counts; a release without a good one stops. The newest backup and the newest one of the version before are kept however old they are |
| Health check | `watchpost-hub-check.timer`, every 2 min, restarts the hub if the inbox stops answering |

    sudo bash deploy/vps/deploy.sh BRANCH                         # put a version live; goes back by itself if unhealthy
    sudo /opt/watchpost/current/deploy/vps/deploy.sh --rollback  # back to the version before
    sudo -u endlessblink WATCHPOST_FACTORY_HOME=/var/lib/watchpost/factory node /opt/watchpost/current/bin/watchpost-factory key add NAME [--runner]

Before the switch `deploy.sh` notes which project boards and screens answer; if any of them stops answering on the new
version, it goes back. The hub has a copy of the plans only: the Assembly Line's switches, task reminders and task claims live
on the PC, and here they say so and refuse changes (`WATCHPOST_HUB=1`, `modules/pc-only.js`).

Public door: Caddy forwards only `/api/factory/inbox*` to the hub; the full board stays private (Tailscale).

## Board door (docs/board-door.md)

Per-project keys that let cloud agents log and update their project's tasks; task tracking only.

1. Caddy: add `deploy/vps/caddy-board-door.snippet` inside the `api.in-theflow.com` block, then `caddy reload`.
2. Keys, on the hub (state in `/var/lib/watchpost/factory/board`, never touched by a release):

       sudo -u endlessblink WATCHPOST_FACTORY_HOME=/var/lib/watchpost/factory /opt/watchpost/node/bin/node /opt/watchpost/current/bin/wp-board key add research
       ... key add-sync | key list | key revoke NAME | audit --project research

3. PC: the sync key goes in `~/.config/watchpost/board-sync.key` (mode 600); install and start
   `deploy/pc/wp-board-pull.{service,timer}` as user units. A board-only project (no code) is made with
   `wp-board project add <name>`.
