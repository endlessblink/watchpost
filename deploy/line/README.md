# The hub through the Assembly Line

Until someone adds the entry below, nothing here runs.

- `watchpost.sh`: the release. `--check` only reads the server and says whether a release could go out.
- `watchpost-live.sh`: which commit the hub runs.

Switching on (each step is the owner's decision):

1. Merge this branch **with a merge commit** (label `guard: merge-commit`): the server's version must stay an ancestor of main.
2. Copy the two scripts into the line's own `deploy/release/` and `deploy/live/`, by a change to the line itself.
3. In the line's `repos.json`, under `endlessblink/watchpost`, add:

       "release": {"cmd": "bash ~/.local/share/merge-guard/app/deploy/release/watchpost.sh --host <ssh target>", "limit_min": 30},
       "live": {"cmd": "bash ~/.local/share/merge-guard/app/deploy/live/watchpost-live.sh --host <ssh target>", "project": "<Watchpost folder>"}

## One approved release, then off

The owner approved the first release only (23.12.2026). Automatic releases after it need another yes.

1. After the merge, add `--only <full sha of the merge commit>` to the release command. Any other commit then gets "not now"
   (75) before the server is even read, so a later merge cannot go out by accident. Add the entry only when that sha is known.
2. After that release (or a rollback), take the whole `release` entry out of `repos.json`. Keep `live`: it only reads.
3. A refused or rolled-back release is not tried again without the owner.

## What the first release does

The first release takes the hub from its side branch to main, many commits at once. Its databases, the cloud agents' board included, are copied
first (`/var/backups/watchpost/<date>-<time>`); going back restores the code and the units, not the data. It also goes back by itself
when a board or screen that worked before the switch stops loading.

# The Watchpost on the owner's PC

It runs from a working folder that people and agents edit, so any restart ships whatever is there. `watchpost-pc.sh` gives it
a release folder of its own, one for each commit; `watchpost-pc-live.sh` says which commit runs. Nothing here runs until
someone starts it.

- Release folders: `~/.local/share/watchpost-pc/releases/<date>-<commit>`, the live one linked as `current`.
- Data and settings stay in the working folder and are linked in: `.env`, `local/`, `data/`, `projects.json`,
  `.bot-registry/`. The task databases are in each project's own folder and are not touched.
- The bot registry is private and in no repository. A release refuses when it is missing or unreadable, copies it with the
  settings, and goes back when the new version does not show the same bots.
- Before every switch the settings and all databases are copied to `~/.local/share/watchpost-pc/backups/<date>`. Going back
  restores the code, not the data.
- Healthy means: the running process is on the commit, the page opens, no fewer projects load than before, and the process
  stays the same one. Otherwise it goes back by itself.

## Moving out of the working folder (once)

1. Everything that runs only from the working folder must be on main first: its local commits, and its unsaved code.
   `PC_CI_SHA=<commit> bash deploy/line/watchpost-pc.sh --check` in a checkout of the commit names what is missing and
   changes nothing.
2. In the line, a second release for `endlessblink/watchpost`, beside the hub's. Copy `watchpost-pc.sh` to its
   `deploy/release/` and `watchpost-pc-live.sh` to its `deploy/live/` (the release looks for the probe there), then:

       "also_release": [{"name": "release-pc",
         "cmd": "bash ~/.local/share/merge-guard/app/deploy/release/watchpost-pc.sh --first --only <full commit>",
         "class": "light", "limit_min": 45, "quiet_min": 20, "tries": 1,
         "live": {"cmd": "bash ~/.local/share/merge-guard/app/deploy/live/watchpost-pc-live.sh", "project": "<Watchpost folder>"}}]

   `also_release` needs a line version that knows it (its change "A repo may have a second release").

   It runs on the PC as its owner, with the user's systemd, in a checkout of the commit, with `PC_CI_SHA` set, after
   `never-back.sh` with the live command above (not the hub's). Usually 1 to 2 minutes. 45 covers the slowest failure and
   the way back: the line stops a job 5 seconds after its limit, too short to finish going back.

   | Exit | Release | Live command |
   |---|---|---|
   | 0 | live and healthy on the commit, or it already was | prints the full commit |
   | 1 | refused, nothing changed; or failed, and Watchpost is on the old version. The last lines say which | not known: not running, not answering, or no commit found. Prints none |
   | 2 | wrong use: an unknown option, no `PC_CI_SHA`, or another checkout | - |
   | 3 | failed and could not go back: a person is needed now | - |
   | 75 | not now, nothing was changed: another commit than the one in `--only`, or another Watchpost release is running | - |

   The line counts every exit but 0 and 75 as a failure. After 75 it asks again every half hour. It also runs a job again when it
   was stuck or the machine failed; the script refuses a commit that already failed twice.
3. The release writes one file, `~/.config/systemd/user/watchpost.service.d/zz-release-folder.conf`, and restarts Watchpost
   (a few seconds without it). After it, take `--first` out; take `--only` out only when automatic releases are approved.

Undo: `bash deploy/line/watchpost-pc.sh --rollback`. By hand: delete that file, then `systemctl --user daemon-reload` and
`systemctl --user restart watchpost.service`. Watchpost then runs from the working folder again, as that folder is now.

Timers and services that systemd links straight to a file in the working folder's `health/systemd/` may differ from the
release: they stay as they are, and a release does not touch them.

### The PaperBot collection timer

`watchpost-paperbot-collection.timer` runs from the working folder, before and after the move. Its service there holds two
private values; the version in this repository reads them from `~/.config/watchpost/paperbot.env` (`PAPERBOT_HOST`,
`BRAINIAC_DIR`). The move itself does not need the file, but the timer would stop once the working folder is updated from
main, so the release refuses until both fields are there. Make it once, from the values in use; nothing is printed:

    S=~/.watchpost/health/systemd/watchpost-paperbot-collection.service; E=~/.config/watchpost/paperbot.env
    ( umask 077; set -o noclobber; sed -nE -e 's/^ExecStart=.* --host ([^ ]+) .*/PAPERBOT_HOST=\1/p' \
        -e 's#^ExecStart=.* (/[^ ]+)/scripts/paperbot_health\.py$#BRAINIAC_DIR=\1#p' "$S" > "$E" )
    cut -d= -f1 "$E"      # must say PAPERBOT_HOST and BRAINIAC_DIR, one line each

After the release, wait for the timer's next run (every 15 minutes), then:

    systemctl --user is-active watchpost-paperbot-collection.timer
    systemctl --user show watchpost-paperbot-collection.service -p Result -p ExecMainStatus -p ExecMainStartTimestamp

Good: `active`, `Result=success`, and a start later than the release. If not: `bash deploy/line/watchpost-pc.sh --rollback`,
and `systemctl --user start watchpost-paperbot-collection.timer` if it was stopped. The release changes neither the timer nor
its service, so nothing else needs undoing; the settings file can stay.

Stays in the working folder: `~/.watchpost`, the command-line tools (`wp-task`, `plan-db`, `wp-agent`), the timers and the
skills. They change when that folder is updated, not with a release. The build worker is a process of its own and keeps the
code it started with until it is started again. `scripts/release-watchpost.sh` refuses to run after the move.
