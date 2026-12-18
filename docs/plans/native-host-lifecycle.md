# Native host lifecycle plan — 18 December 2026

Extract the existing presence heartbeat into a shared lifecycle module, preserving
managed launcher arguments, identity isolation, failure warnings and renewals.
First run existing provider regressions; add failing command tests before extraction.

Expose enroll, pulse and exit with explicit project and agent arguments. Return one
bounded JSON result, separating presence and context availability from confirmed
task ownership. Never claim, release or complete tasks automatically. Pulse renews
only confirmed receipts belonging to that exact agent. Transport failure does not
grant offline admission; refusals remain distinct. Use one total deadline below the
native host's 1200 ms limit and save a token-free local observation atomically.

Tests cover valid enrollment without claims, unavailable and refused responses,
deadline on a hanging service, wrong agent exclusion, stale receipt refusal,
presence exit without releasing work, durable observations and existing launcher
behavior. Full checks and release are coordinated by the parent agent.

## Host protocol

`wp-agent enroll|pulse|exit --project <absolute cwd> --agent <provider>:<runid> --json`
returns one JSON object with `version:1`, `phase`, `state` (`online`, `unavailable`,
`refused`), `presence`, `remotePresence`, `ownershipVerified`, `lastVerifiedAt`, and
a bounded generic `error`. Exit codes are 0 for successful observation/local exit,
4 for unavailable service, and 2 for refusal or invalid local state. No tokens or
remote error bodies appear in output or saved lifecycle observations.

Enrollment resolves task context through the existing project registry; the
presence record retains the real working directory. Pulse only renews saved
receipts of the exact supplied identity, including their existing project identity.
`online` without `ownershipVerified` means presence/context only, never task access.

Exit performs no network mutation: `presence:ended` means this local lifecycle
ended; `remotePresence:unconfirmed` remains until the existing heartbeat ages out.
The prior verification time and state remain visible; no task is released or
completed. Hosts must stop pulses when exiting. The 800 ms shared network budget
fits the native host's 1200 ms outer timeout. A killed helper cannot claim success;
the host records its own timeout as unconfirmed.
