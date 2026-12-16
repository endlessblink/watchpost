# Weekly VPS update check (Noam 15.12.2026, TASK-1866)

Noam 15.12: "כדאי אולי שיהיה איזשהו תהליך שבודק עדכונים ואותם מציעים לעדכן או לא ... לא רק לשאר השירותים."
The case that showed it: SearXNG ran 2026.6.11 for six months, its engines stopped answering and the Desk's search failed.

## The rule

- The weekly scan only reads. Nothing on the server changes without Noam's yes on that item's own card.
- One card per item: what it is, current → new version, how old the current one is, the risk in one line (from the
  release notes, or an honest "unknown"), the one-line rollback. Security items are marked 🔒 and come first.
- Pinned on purpose (the WhatsApp images, Forgejo; `scripts/vps-updates/policy.json`), images built on the server, held
  apt packages and a Node.js line past its end of life are information only: they are shown and never applied.
- A "no" holds for that version; the item comes back only when a newer version appears.
- Each yes/no item (and each security information item) is a Watchpost task in the `watchpost` plan, lane "VPS updates".
- Open questions are reported through the one monitoring door (`docs/monitoring.md`, monitor `vps-updates`, project
  `vps`, expected weekly), so they appear in the one morning summary. A scan that cannot read the server is a failed
  run there, never silent.

## Commands (on the PC; the server is reached as `bina-ci` over SSH)

```
node bin/vps-updates scan
node bin/vps-updates apply <key> --yes <message id of Noam's yes>
node bin/vps-updates decline <key> --from <message id of Noam's no>
node bin/vps-updates last
```

`scan` runs `scripts/vps-updates/collect.py` on the server through SSH's stdin (nothing is installed there): containers
and their images, a dry run of apt, the pending reboot, runtime versions. Registry digests, tags and release notes are
read anonymously from the PC. State (answers, task ids, last scan) lives in `~/.local/share/watchpost/vps-updates/`.

## What a yes does

`apply` runs `scripts/vps-updates/apply.py` inside a `systemd-run` unit on the server, so a dropped SSH connection does
not stop it halfway, and only one runs at a time.

- Docker image: keep the running image as `<image>:before-<date-time>`, record how the container answers (running,
  its health check, each published port), pull and restart only that compose service, then require three good checks
  in a row. If it does not answer as before: give the old image its name back and restart from it, check again.
- apt: save the list of installed versions and download the current versions still in the archive, upgrade exactly
  the listed packages (config files kept), require every service and container that ran before to run after. If not:
  reinstall the saved versions and restart what stopped. The card says how many packages can be rolled back.
- Reboot: no rollback exists; record what runs, reboot, wait for the server, require everything to run again, report
  what did not.

The task goes to done when the update holds, or to review with the reason when it was rolled back.
