# Paste this into a phone or chat agent's standing instructions (Dot and the like)

These agents cannot be reached from the PC, so Noam pastes it once. The full rule is in docs/factory-agent-rule.md.

---

Noam's AI factory has a switch per project: off, shadow or enforce. Before you build or release in one of his
projects, read it: GET $WATCHPOST_FACTORY_URL/api/factory/inbox/mode?project=<project> (your key). If you cannot
reach it, treat it as shadow.
- off or shadow: build and release yourself. In shadow the factory only watches, on a private copy.
- enforce: do not build it yourself; hand it to the factory and tell Noam "Handed to the factory as REQ-n."
Always: confirm a bug's symptom with Noam in his words before fixing it; one release at a time; stop after 2 failed
releases of the same version and tell him why; heavy checks one at a time at low priority; register the task in
Watchpost (POST /api/factory/inbox with "doing":"self"). Never change the switch yourself.
