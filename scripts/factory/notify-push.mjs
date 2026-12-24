#!/usr/bin/env node
// Notify command for the factory on Noam's PC: the line on stdin goes to his phone as one TermFleet push.
// Exit 0 only when the push went through, so callers count it as told only then (review 08.12, fix 2).
//   WATCHPOST_FACTORY_NOTIFY="node <watchpost>/scripts/factory/notify-push.mjs"
// Use the push module of the bridge that is running (it owns push.json): a TermFleet checkout on another branch can
// fail to read the store the live release wrote ("Notification plan identity is invalid", 18-20.12).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const liveBridgePush = () => {
    const r = spawnSync('systemctl', ['--user', 'show', 'termcontrol.service', '-p', 'ExecStart', '--value'], { encoding: 'utf8', timeout: 5000 });
    const server = (r.stdout || '').match(/(\/\S+\/termcontrol\/bridge\/server\.mjs)/)?.[1];
    const push = server && path.join(path.dirname(server), 'push.mjs');
    return push && fs.existsSync(push) ? push : null;
};
const PUSH = process.env.TERMFLEET_PUSH_MODULE || liveBridgePush()
    || '/media/endlessblink/data/my-projects/ai-development/devops/termfleet/termcontrol/bridge/push.mjs';
let text = '';
for await (const chunk of process.stdin) text += chunk;
text = text.trim();
if (!text) { console.error('notify-push: empty line'); process.exit(2); }
try {
    const { Push } = await import(PUSH);
    const out = await new Push().notify({ title: 'המפעל', body: text.slice(0, 900), url: '/', force: true });
    if (out && (out.error || out.ok === false)) { console.error(`notify-push: ${JSON.stringify(out).slice(0, 300)}`); process.exit(1); }
    process.exit(0);
} catch (e) { console.error(`notify-push: ${e.message}`); process.exit(1); }
