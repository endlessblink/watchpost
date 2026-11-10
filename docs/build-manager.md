# One release desk

Watchpost owns one durable queue. A request names an exact saved change and its
terminal. The manager copies that version, checks it, and only then makes that
same copy available. Saving another change cannot change a running build.

Only one command runs at a time across the manager. Quick checks run first, then
the newest passing waiting version gets the complete checks. Older waiting full
builds are replaced, but their quick-check results remain in the history. A new
request during complete checks prevents the older version being promoted.

Ancestry, not timestamps or arrival order, decides which change is newer. A late
older request cannot roll back the app. Unrelated histories are refused. A failed
change stays visible; a later repair can proceed. The manager never silently
removes a bad change from a dependent history. A failing candidate is named; blame
is only confirmed if its immediate parent passed the same check policy.

The first adapter is **sandbox only**. It writes an atomic version receipt inside
its private workspace; it cannot restart Desk. The full live Desk suite and live
deployment remain the Desk owner's cut-over responsibility. “Sandbox live” in
the view means the private receipt, never port 8790.

## Concrete candidate and proof

Replace per-commit release processes and moving HEAD reads with one persistent
SQLite queue, one operating-system worker lock, immutable Git snapshots, and
explicit argv checks. This should remove overlapping manager tests and SHA drift.
Falsifiable proof: concurrent submitters/workers never overlap commands, an older
request never wins, changing HEAD never changes tested bytes, failure leaves the
receipt untouched, restart never repeats an uncertain promotion, and a repaired
descendant can pass. Run these tests before any sandbox acceptance trial.

No cleanup/refactor is planned. Reuse Express, better-sqlite3, Git and flock;
add no dependency. Commands and policies come from a local trusted configuration,
never from an HTTP request. Keep local/Tailnet binding and VPS routes unchanged.

## Research and decisions

- [GitHub merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue): check the combined target version before advancing; required checks must belong to the tested version. Local linear-history streams use exact commits instead of synthesizing merge groups.
- [bors reference](https://bors.tech/documentation/): required statuses belong to the merge commit, timeouts are explicit, and try mode runs without updating main. The “not rocket science” invariant is to advance only to checked code. The original Graydon essay URL was inaccessible during research; do not treat it as retrieved evidence.
- [Zuul gating](https://zuul-ci.org/docs/zuul/latest/gating.html): speculative gating is relevant when isolating independent changes. This first implementation deliberately serializes; dependent broken commits need a repair, not automatic cherry-pick guesses.
- [Test impact analysis](https://martinfowler.com/articles/rise-test-impact-analysis.html): use an explicit reviewed source-to-test map; unknown changes fall back to all quick checks. Selection accelerates feedback and never replaces the full gate.
- [pytest flaky tests](https://docs.pytest.org/en/stable/explanation/flaky.html): nondeterminism needs visibility. Only explicitly allowlisted checks get one isolated retry, both results are retained, and a successful retry is labeled flaky. No automatic quarantine or removal of required protection.

## Persistence and recovery design

Submission validates a full commit SHA, registered project, and linear ancestry.
SQLite transactions deduplicate requests and preserve the newest observed SHA.
The worker holds `flock` for its entire lifetime; phases execute under a second
lock so orphaned commands also exclude a replacement worker. Interrupted work is
recorded as interrupted, never reported as passed. Logs, phase results, version
receipts and notification outcomes are retained. Failed terminal delivery remains
visible and retries separately; it must not change the build result.

## Cut-over gate (not applied)

Desk owner must supply and review: a complete isolated test adapter, safe
environment/database/browser isolation, reviewed impact map, serialized retry
allowlist, promotion plus health/rollback adapter, and one release authority.
Replace `scripts/hooks/post-commit` per-commit systemd launch with an exact-SHA
submission from **every** relevant commit (including non-desk_home fixes). Replace
`desk_home/safe_restart.sh` direct entry points with manager submissions or explicit
refusal; audit all other release triggers. Keep old triggers disabled only after
draining existing units and proving no competing publisher. Do not run that
cut-over here. All projects need their own owner-approved adapter before the
universal-only-release rule can be enforced.

## Work evidence

Task lane: FEATURE-1, Build manager. Build gates passed; **manual_action_required**
for terminal delivery/owner handoff. Production cut-over is not applied.

### Investigation read-back (2026-11-10)

Bot reference: `freelance-desk`. Source was
`b3d82a01d7f4b7f18eac37220d9a16f5ce6a12df`; installed release Git revision
was `b26ed9fcf119d93d4dadde35e9878fb6df45207a` (not loaded-runtime proof).
No Desk source, hooks, service, release directory, live HTTP, or live tests changed.
Read the requested protocol, parallel lanes, October cascade review, release
scripts, parallel runner, retry runner, local CI and sanitized ledger aggregates.

Confirmed: the recorded SHA precedes the restart lock, while tested HEAD follows
it; one unit per commit queues redundant work; non-desk_home fixes do not trigger;
local CI overlaps the full runner; the lock path depends on caller runtime dir;
isolated retries run after the suite's lock ends and lack the runner's private
environment. Tree-only caches omit policy identity. Current ledger totals differ
slightly from the assignment snapshot: Nov 8–9 = 70 live / 85 not live, Nov 10 =
2 live / 9 not live. These intervals do not independently prove overlapping tests.

### Delivered and checked

- The actual Watchpost service mounts `/api/builds` and `/builds`; the main app
  includes a Builds tab. The worker is supervised alongside Watchpost, with
  global worker/phase locks and an independent orphan-command timeout.
- 49 focused tests passed: 15 queue/process regressions, 18 HTTP boundary checks,
  7 existing network/remote/VPS regressions and 9 project-navigation checks. Node
  syntax and shell syntax pass.
  Submission deduplication was exercised with three real CLI processes, exclusion
  with two real workers, and orphan recovery by killing a real worker.
- The service actually uses Node 22.19.0 at `~/.local/bin/node`. The instructed
  `/usr/bin/node` is Node 20 and cannot load the installed SQLite native ABI 127;
  its 7 network tests pass, but SQLite tests require the service runtime. No
  dependency was rebuilt or replaced.
- Whole-suite run: 185 passed, 3 failed in untouched files: one agent-track markup
  expectation and two project-filter checks referencing undefined `planOnly`.
  The responsible page/test files have no diff from HEAD. These failures remain.
- Real copied Desk checks: baseline job 1 passed; deliberately added unlisted-hook
  job 2 failed both parity and inventory; its checked parent identified the first
  failing change. The private version receipt stayed at job 1. Repair job 3 passed
  even though the repair changed no desk_home file. The queue's working checkout
  was already at the repair while older exact snapshots were tested.
- Baseline SHA `13281788df3d6a8c1997acae02a6579422e7aa5f`, broken SHA
  `68a0dd539bd7472585b05911e35f381049f4c397`, repaired SHA
  `4c4af5d4419db38685a35e369d02d79810897baa`. Isolated copies are beneath the
  ignored `.worktrees/` root, excluded from nodemon, unit test discovery and the
  hidden-directory project scanner; no external backup/sync job was changed.
- Headless desktop/mobile browser and actual main-tab click verified pass/fail/pass,
  exact SHAs, attribution and failed delivery text, with no page/console errors or
  horizontal overflow. Disposable visual child inspected screenshots; parent did
  not view images. Desktop `/tmp/watchpost-build-manager-review.png` SHA-256
  `83f93c4b594b66c069beb7556efb3e27b871b78ff63b8d2fbbb6db86b6af7a32`;
  mobile `/tmp/watchpost-build-manager-review-mobile.png` SHA-256
  `854cd1881e40ddb6ff3dc303e324f746ff614093720d86c8cd85a3d3ccee5e44`.
- After Watchpost restart: local status 200, direct LAN `192.168.5.45:6010`
  refused, private Tailnet status 200, VPS resources present with 29 mapped
  services and `sshError: null`. Existing VPS logs/restart/update route regression
  tests pass; they were not invoked against services. Tailscale Serve still has
  private port 6010 and the separate existing Funnel on 443 was not altered.

### Open delivery gate

The persistent failure outbox made three bounded attempts and records the actual
error: `Exact supported agent input identity is unavailable; nothing was sent.`
The direct owner handoff through `termfleet-team send ... --observe` also refused:
`the original agent connection is unavailable or changed`. Neither was delivered.
`termfleet-team identity --json` reports no pane identity. Do not invent a caller
identity, use another agent's environment, or bypass TermFleet's delivery gate.
CLI exit 0 would mean **accepted**, not a confirmed recipient read receipt.

Manual action: restore/reopen the authenticated Desk owner terminal connection in
TermFleet. Then retry the stored notification and send this note to that owner,
verify recipient receipt, and let the Desk owner carry out the cut-over gates.
No production adapter, full Desk suite, 10-minute release target, or universal
release enforcement is claimed. Missing submission events have no reliable original
terminal attribution; all-trigger submission coverage is a cut-over prerequisite.

## Operator reference

Configuration is private local JSON at
`~/.local/share/termfleet/watchpost-build-manager/projects.json`; it accepts only
`mode: sandbox` projects with `id`, absolute `repo`, and nonempty `quick`/`full`
arrays of `{name, argv, timeoutSeconds}`. Optional `retryAlone: true` is an explicit
retry allowlist. Optional `impact` has `{prefix, checks: [name]}` entries; unmapped
changes run every quick check. Configuration is trusted executable policy, not an
OS security sandbox. Commands must be reviewed, foreground-only, local, and safe
with private HOME/data/temp paths. No credential environment or real model login
is inherited. No production promotion command exists.

Policy digest includes the entire project configuration. Include toolchain/policy
revision in `policyVersion`; restart Watchpost when changing configuration. There
is no cache of test verdicts across different policies. Failed/uncertain builds
require explicit recorded retry; the original evidence remains. Snapshots reject
tracked links/submodules/credential filenames, verify Git blob bytes after archive
export, and fingerprint tracked files after checks. They are not an OS isolation
boundary against malicious configured commands. Artifacts are retained for evidence;
disk retention/cleanup is an owner-reviewed follow-up before broad onboarding.

```bash
# Run from the Watchpost repository, using the verified service runtime.
~/.local/bin/node node_modules/vitest/vitest.mjs run tests/unit/build-manager.test.js tests/unit/build-manager-api.test.js tests/unit/network-access.test.js tests/unit/remote-access-cli.test.js tests/unit/vps-mapping-regression.test.js
~/.local/bin/node bin/watchpost-build status
~/.local/bin/node bin/watchpost-build submit PROJECT FULL_SHA TERMINAL
~/.local/bin/node bin/watchpost-build retry JOB
~/.local/bin/node bin/watchpost-build retry-notice 2
# Re-read existing acceptance evidence; does not rebuild or roll back the copy.
~/.local/bin/node scripts/build-manager-desk-sandbox.js run
```

The one-time `prepare` command creates the exact Desk export and three private
fixture commits; it refuses an existing registration. It never checks out or
tests the live Desk. Private proof is retained in the state directory's
`desk-sandbox-proof.json`. Review the actual page at
<https://endlessblink.tail07658e.ts.net:6010/builds>.
