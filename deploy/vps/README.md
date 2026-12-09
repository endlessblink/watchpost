# Watchpost hub on the VPS

The always-on Watchpost that holds the factory inbox (docs/factory-inbox.md). It runs beside the read-only
mirror (port 6010) on **127.0.0.1:6011** as user `endlessblink`; nothing listens publicly by itself.

| What | Where |
|---|---|
| Code (one folder per release) | `/opt/watchpost/releases/<sha>`, live = `/opt/watchpost/current` |
| Factory state: queue, runs, agent keys | `/var/lib/watchpost/factory` (never touched by a release or rollback) |
| Settings (notify command, ...) | `/etc/watchpost/hub.env` |
| Backups, 14 days | `/var/backups/watchpost/<date>` (daily 03:30) |
| Health check | `watchpost-hub-check.timer`, every 2 min, restarts the hub if the inbox stops answering |

    sudo bash deploy/vps/deploy.sh BRANCH                         # put a version live; goes back by itself if unhealthy
    sudo /opt/watchpost/current/deploy/vps/deploy.sh --rollback  # back to the version before
    sudo -u endlessblink WATCHPOST_FACTORY_HOME=/var/lib/watchpost/factory node /opt/watchpost/current/bin/watchpost-factory key add NAME [--runner]

Public door: Caddy forwards only `/api/factory/inbox*` to the hub; the full board stays private (Tailscale).
