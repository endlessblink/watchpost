# Rough Cut isolated agent candidate, short filmstrips

The Watchpost CLI produced a candidate for an ordinary Rough Cut defect,
separate from the contributor's odd-sized recording-region PR. A 0.2-second
synthetic clip did not produce a timeline filmstrip, even though FFmpeg exited 0.
The proposed sub-second fallback repeats the first decoded frame. Clips of one
second or more still use the existing faster keyframe sampling code.

- [Exact proposed patch](rough-cut-short-filmstrip-proposal.patch): one source file, ten added lines.
- [Test evidence and hashes](rough-cut-short-filmstrip-evidence.json): pinned
  local master `91c6cfb667039420d38c5e9ab06a292227515409`; the destination did not move.
- The independent [probe](../../tests/fixtures/factory-repair/rough-cut-filmstrip.mjs)
  and [result contract](../../tests/fixtures/factory-repair/rough-cut-filmstrip-contract.json)
  stayed outside the agent's scope. The same probe ran offline on both snapshots:
  the normal 7-second clip passed both times; the 0.2-second clip failed on base
  (exit 7) and passed on candidate (exit 0). It checked 516×48 PNG dimensions
  and that the first tile contained the expected red frame. No packaged GUI,
  full application suite, or user recording was tested.

## Repeat for another single ordinary bug

1. Pin the local destination's full ref and SHA. Run
   `bin/watchpost-factory candidate-brief DIR REF BASE SCOPE FILE...` for one
   to three exact regular source files. Review the brief for sensitive data
   before sharing it with an agent. Use a text-only agent session without tools,
   adding your description of the bug. Save the returned JSON as `RESPONSE`.
   There is no provider integration or automatic dispatch.
2. The reviewer supplies a trusted Node probe independently of the candidate,
   then runs
   `bin/watchpost-factory candidate-verify DIR REF BASE SCOPE PROBE RESPONSE FILE...`.
   Use `--context PATH,PATH` for exact pinned dependencies that may be read by
   the probe but not edited or sent in the brief. The default trusted probe
   prints exactly `factory-probe:miss` and exits 10 on the known failure, and
   prints exactly `factory-probe:pass` and exits 0 on success. The optional
   `--probe-contract FILE` describes a different independently known pair of
   results. Failures to start the sandbox, load dependencies, or finish within
   the time limit produce no candidate report; there is no host fallback.
3. Save the returned JSON and exact patch. Recheck the real destination and
   human-review the code and test evidence. The CLI never applies to the real
   checkout, updates a ref, pushes, approves, launches an agent, or deploys.

Bubblewrap runs the probe with a separate network and process namespace, no
host home, cleared environment, hidden Git metadata, exact snapshot mounted
read-only, and bounded scratch storage and runtime. It sees read-only system
runtime libraries and binaries, not other project files. A hostile patch can
still try to counterfeit its own test behavior inside the sandbox, so an
expected result is evidence of the tested behavior, not a security or merge
approval. Review the patch and keep manual approval outside Watchpost.
