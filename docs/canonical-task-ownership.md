# Canonical TermFleet ownership — 18 December 2026

Noam requested “הבעלות על משימות קודם”: a worker must be able to claim a TermFleet task while other workers see that it is held.

The reported failure was a canonical-plan refusal before Watchpost reached its lease handler. The generic lease reader also used the generated Markdown instead of the canonical database. The repair permits only ownership operations and reads task identity/status from the verified canonical snapshot.

## Boundary

- `wp-task claim`, `next`, `touch`, `release` and `handoff` use the existing project lease mechanism and lock.
- The server binds the canonical source to the registered project. Request bodies cannot select a database or task source.
- Board IDs and source IDs refer to the same ownership record. The CLI retains the canonical source ID for storage and renewal commands; its PR ownership line uses the server-returned board alias so Assembly Line can parse it.
- Leases contain ownership metadata only. They do not mirror the canonical task list, alter generated Markdown, mark a task Working, or complete it.
- Task status, dependencies, completion evidence and plan projections remain owned by the canonical editor. Ordinary legacy task writes remain refused, including writes carrying a valid lease token.
- A claim coordinates cooperating agents; it does not lock source files against arbitrary edits. Separate worktrees and non-overlapping task scopes remain necessary.

## Verification

The regression tests exercise the production canonical middleware and claim-route wiring against a disposable canonical database, including the `wp-task` client. Two different sessions request the same task through its two ID spellings; only one may succeed. Tests cover renew/release, stale ownership, canonical source failures, completed work and unchanged plan data. Generic database/Markdown claim tests must remain green.

Use the project's normal full check and release process. Local tests are not proof the live server has loaded the new adapter; verify a real supported claim/readback/renew/release after deployment without using an occupied task as a contention fixture.
