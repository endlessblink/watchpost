# The hub through the Assembly Line

Not switched on. Until someone adds the entry below, nothing here runs.

- `watchpost.sh`: the release. `--check` only reads the server and says whether a release could go out.
- `watchpost-live.sh`: which commit the hub runs.

Switching on (each step is the owner's decision):

1. Merge this branch **with a merge commit** (label `guard: merge-commit`): the server's version must stay an ancestor of main.
2. Copy the two scripts into the line's own `deploy/release/` and `deploy/live/`, by a change to the line itself.
3. In the line's `repos.json`, under `endlessblink/watchpost`, add:

       "release": {"cmd": "bash ~/.local/share/merge-guard/app/deploy/release/watchpost.sh --host <ssh target>", "limit_min": 30},
       "live": {"cmd": "bash ~/.local/share/merge-guard/app/deploy/live/watchpost-live.sh --host <ssh target>", "project": "<Watchpost folder>"}

The first release takes the hub from its side branch to main, many commits at once. Its database is copied first
(`/var/backups/watchpost/<date>`); going back restores the code and the units, not the data.

Not covered: the Watchpost on the owner's PC. It runs from a working folder that people edit, so it needs a release folder of
its own before the line can update it.
