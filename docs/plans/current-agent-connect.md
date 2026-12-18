# Connect the current agent — 18 December 2026

Reuse bounded lifecycle enrollment and existing identity resolution. Add a connect
command that returns identity, verified presence and context summary, and canonical
onboarding/rule locations. It never launches another provider or claims work.
Missing identity is explicit; the onboarding skill establishes one unique identity
once and reuses it for subsequent commands. A missing project, refusal or outage
must remain visible instead of printing success.

Add one short canonical skill with English and Hebrew discovery triggers. Existing
global instruction markers point to that file, including the shared Gemini and
Antigravity instruction surface. Preserve surrounding instruction text and the
current safe dry-run/apply installer. Do not edit synced skills or global files.

Run failing CLI regressions before implementation: existing identity, explicit
identity, repeat connection, missing identity, unknown project, refusal and outage,
no provider launch and no task claim. Test installer pointer preservation and the
canonical skill path. Run focused regressions, independent review, full checks and
guarded PR before installation or real-agent acceptance.
