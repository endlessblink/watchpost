# Rough Cut: review-only Factory pilot

## Workflow

1. In a disposable local clone, pin the current destination commit and create a candidate branch. Do not change the actual destination. A human can make a scoped change in this clone and run the project's focused application test, with the destination copy failing and the candidate passing. Use a clean environment and do not run release scripts or disabled legacy Factory commands.
2. Save the candidate in that clone, keeping a local destination reference at the pinned base. Run `bin/watchpost-factory review CLONE refs/heads/review-destination EXPECTED_BASE CANDIDATE` from Watchpost with both full commit IDs. Keep the JSON and independent test result. The command never changes refs or runs application code. It refuses stale bases, duplicate candidates, unrelated ancestry and structurally invalid diffs.
3. The owner reviews the exact candidate and test evidence, verifies the *real* destination still matches the pinned base, and chooses whether to merge outside Watchpost. If it moved, review and rerun tests on the new candidate. A green review is not approval. This pilot neither merges, pushes nor deploys; it does not modify independent GitHub rules or release tooling.

## Real functional benchmark: odd-sized recording region

[Upstream contributor PR #11](https://github.com/endlessblink/rough-cut/pull/11) already supplies the fix. The benchmark does not claim authorship or a new fix.

- Exact local upstream-tracking base: `e4078c661a088a879834f8fbfa04d95c76f65166`.
- Contributor patch advertised commit `07ab312074fda2274a9e3d613bf67f9b222187fc`, downloaded via GitHub (`SHA256 956abe063b119d8295d38abf8e3518b6927d3f01a64b61eb61fa5a99d0dbb4e7`). Checked both old and new file blob IDs against the patch; applied only its two recording files in an isolated archive, not the real repository.
- Same app-function-to-encoder test both times: import `resolveCaptureDisplayInfo` from the actual recording-session backend; request 1349×741 at (8, 10); feed the returned size to libx264/yuv420p using synthetic video. Base returned **1349×741**, encoder exit **187** (width not divisible by two). Candidate returned **1348×740**, same origin, encoder exit **0**. The contributor's targeted Node regression test passed (**1/1**).
- Watchpost's real review command inspected the candidate tree as disposable local commit `5b74c0c2abc627b087b9aa2d99f84008aaed6f78` (different commit metadata, two exact changed blobs), returned `ready-for-human-review`, whitespace passed, and left the destination at `e4078c…`. This status records structural evidence independent of the application test.

No actual screen capture, Windows desktop runtime, full application suite, packaging, public comment, merge, push or deployment was attempted. No real Rough Cut destination changed.
