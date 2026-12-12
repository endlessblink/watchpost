# Shadow learner: the Desk's settings once this branch is live (12.12.2026)

The live `shadow.json` (factory home) is not changed by this branch: the code that reads these fields must be live first.
After the merge, the Desk entry becomes (only `checks` and the new `touched` differ; the script path is the main checkout's):

```json
"desk": {
  "repo": "/media/endlessblink/data/my-projects/ai-development/bots+automation/desk",
  "line": "main",
  "checks": [
    "FACTORY_PY=$HOME/.local/share/desk/venv/bin/python bash /media/endlessblink/data/my-projects/ai-development/devops/watchpost/scripts/factory-release-checks.sh --jobs 2 --swap gate:--gate=--playback --narrow '_check\\.(sh|mjs|cjs)|\\.mjs' --when 'web/* desk/parts/*/web/* desk/server.py desk/store.py tests/*.mjs tests/*_seed.py'"
  ],
  "touched": {
    "command": "$HOME/.local/share/desk/venv/bin/python -m tests.replay --changed",
    "cases": "tests/cases",
    "budget": "tests/replay_budget.json",
    "ledger": "tests/replay-ledger.json"
  },
  "env": { "DESK_DATA": "{store}", "DESK_PORT": "{port}", "DESK_TESTS": "1" },
  "releaseLock": "~/.local/share/desk/release-logs/activation.lock",
  "backfill": 0,
  "checkMinutes": 90
}
```

- `line`: the local `main` of the Desk's main checkout stood 216 commits behind `origin/main` on 12.12. The commit catcher
  now also counts `origin/main` as the line; the replay picks its tip from `line`, so either keep the local `main` up to
  date or set `"line": "origin/main"` (the catcher accepts both).
- `--narrow`/`--when` (12.12: a replay ran 119 checks one at a time in 69 minutes): the browser checks run only when the
  change touches the screen, the server, the store, a shared test helper or that check's own file; the version before
  runs only the checks that failed on the change. The release itself still runs every check.
- `--swap gate:--gate=--playback`: the release's gate runs on the saved answers only (no model, no ledger).
- `touched`: `--changed` on the change and on its base (no model); only cases the change newly touches would wait for a
  live run. `budget` and `ledger` are read in the real repo (a private copy's ledger always reads 0 used).
- Then resume: `systemctl --user enable --now watchpost-factory-shadow.timer`.
