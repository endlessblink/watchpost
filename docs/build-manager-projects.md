# Which project moves to the build manager next (survey, 2026-11-10)

Read-only survey of the projects registered in Watchpost that had a saved change in the last 30 days. Nothing was
run or changed. Freelance Desk is the first project and is not listed. How to move a project:
[build-manager-add-a-project.md](build-manager-add-a-project.md).

None of these projects releases from a save hook today; every release is started by hand. Test durations are not
written down anywhere and must be measured in the "watch" step.

| Project | What "live" means | How it releases today | Tests | Effort to move |
|---|---|---|---|---|
| mail-rathon | Cloudflare Worker + database, and a browser extension reloaded by hand | `npm run deploy`; extension `npm run package` | `npm run test:backend`, `npm run test:extension` | Easy: one command each, small, no local service |
| bina-ve-ze | Website on Vercel | By hand, `npm run deploy:prod`, only with approval (pushes to main are blocked by a hook) | `npm test` and three more | Easy: standard web build; production needs an approval step |
| termfleet (+ termcontrol) | Installed desktop app, plus services that run from the working folder | By hand: `npm run release:install`; `scripts/ship-safe.mjs` for TermControl | No single command: several suites and many `verify:*` scripts | Medium: strict release tooling exists, but two release paths |
| imaginebox | Blender add-on zip, plus a local service | By hand: prepare, then promote with a checksum | No single command | Medium: promoting into a live Blender needs a person |
| in-control-kernel | Local tool server run from the working folder, plus an extension | No release step at all | Many tests, no single command | Medium: nothing to hook into yet |
| claude-and-conquer | Unclear: its own notes say the live bot is elsewhere | By hand: copy to the server, restart | `npm test` | Medium: first settle which copy is live |
| cc-linux-enhancments | Several small services run from the working folder | None: a saved edit is live on restart | None unified | Hard: a mix of unrelated tools |
| rough-cut-mvp | Installed desktop app, website, Windows releases | By hand: packaging scripts | `pnpm test`, `pnpm test:release` | Hard: heavy packaging, needs a visual check |
| lifeboat-live (Hermes fork) | Local Telegram gateway service | By hand: restart the service | Upstream tests; real proof is a conversation | Hard: large fork |
| bots-directory | Nothing is released | | | Not applicable |

Not determined: any test duration; whether imaginebox's checksum is tied to a saved version; which copy of
claude-and-conquer is live; whether bina-ve-ze still auto-deploys on push.

Suggested order after the Desk: **mail-rathon** (smallest, cleanest), then **bina-ve-ze**, then **termfleet**
(most active, biggest gain, biggest job). The choice is Noam's; ask after the Desk's first three releases.
Watchpost itself is not on the list: it is the manager.
