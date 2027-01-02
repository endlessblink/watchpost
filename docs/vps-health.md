# The server watches itself (Noam 30.12.2026)

Finds and tells only. Nothing here restarts, repairs or updates anything; that needs Noam's yes.

| What | When | Where |
|---|---|---|
| Server check, no AI | every 10 minutes | `watchpost-hub-health.timer`: `collect.py` (root, reads only) into `run.js` (endlessblink) |
| Weekly Claude scan | Sunday 08:30 | `watchpost-hub-weekly-scan.timer`: `collect.py --logs` into `weekly.js` |
| Waiting updates | Sunday 09:00, from the PC | `docs/vps-updates.md`, as before |

Findings go to the monitoring board (`docs/monitoring.md`), project `vps`, monitors `vps-health` and `vps-weekly`, and to
the top of the Server screen (`GET /api/vps/problems`). No problem: nothing is shown. Every 10 minutes and not once a day,
because a bot that stops in the night should not wait until morning (Life-Boat, 30.12.2026, 00:44 to 09:16).

## What counts as a problem (`modules/vps-health/judge.js`, limits in `policy.json`)

- Load, memory, disk, file count; a failed service; a service in `vps/bots.json` that does not run.
- A bot that is down, gone, unhealthy or keeps falling: every container with a restart policy, those in `vps/bots.json`, and
  `expect_containers`. It counts after 20 minutes, so a normal release is quiet and a release that did not bring the
  bot back is not. Quiet: bots in `stopped_on_purpose` (with the reason), and a stopped container
  whose restart policy is `no`, unless it is in `expect_containers`.
- A service held back by its CPU limit: more than half of its time slots cut, for half an hour.
- A backup older than its `max_hours`, by the newest file in its folder. It says a file was written, not that it can be restored.
- `/usr/local/sbin/vps-bot-watchdog` is not the one Life-Boat knows (`LB_WATCHDOG_SHA256` in `/etc/lifeboat/test.deploy`;
  no other line of that file is used, and no value leaves `collect.py`).
- The whole server went down with no orderly stop (shown for 48 hours).
- A part that could not be read is a finding, and what was open about it stays open.

## The weekly scan

Claude gets the facts as text with no tools, so it can change nothing. From the logs it gets only error counts per service, never log text,
because bots may log private things. Subscription sign-in from `/etc/watchpost/agents.env`; API keys are not passed on.

## Alerts to the phone (off until set)

`/etc/watchpost/alerts.env` (root, 600) holds two addresses of a service outside the server, such as Healthchecks.io:
`WATCHPOST_ALERT_ALIVE_URL` is asked on every run, and its silence means the server is down; `WATCHPOST_ALERT_PROBLEMS_URL`
gets the open problems at `/fail`. They are keys: never print them.

## By hand, on the server

    systemctl start watchpost-hub-health && journalctl -u watchpost-hub-health -n 20 --no-pager
    systemctl disable --now watchpost-hub-health.timer      # off until the next release
