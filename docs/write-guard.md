# Writing to Watchpost needs a key (11.12.2026)

Every write (POST, PUT, PATCH, DELETE, and the two reads that also write: `/api/builds/inbox?ack=1` and
`/api/bots/index.md`) passes `modules/write-guard.js`. What it accepts is listed at the top of that file.

- Scripts and agents on this machine: `lib/write-key.js`, or in a shell
  `sed 's/^/Authorization: Bearer /' ~/.config/watchpost/agent-write.key | curl -H @- -X POST ...`
  (the key never shows in the command line). This is an agent key: it cannot answer in Noam's name.
- Pages Watchpost serves send their own token; nothing to do in a page.
- A write must name a project or folder Watchpost knows. An unknown one is refused, never written to the active project.
- `WATCHPOST_WRITE_GUARD=warn` (default) lets keyless writes through and notes each one in
  `~/.local/state/watchpost/keyless-writes.log`; `enforce` refuses them.
