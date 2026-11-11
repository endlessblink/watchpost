#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { BuildManager, sleep } = require('../modules/build-manager');

async function main() {
    const manager = new BuildManager({ stateDir: process.argv[2], configPath: process.argv[3] });
    const drain = process.argv[4] === '--drain';
    // Wait until commands orphaned by a dead worker have let go of both lanes.
    for (const lane of ['quick', 'full']) {
        while (true) {
            try { execFileSync('flock', ['--nonblock', path.join(manager.stateDir, `phase-${lane}.lock`), 'true']); break; }
            catch { await sleep(1000); }
        }
    }
    manager.recover();
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
        manager.killActive();
        manager.close();
        process.exit(0);
    });
    if (drain) {
        while (await manager.tick()) await manager.notify();
        manager.close();
        return;
    }
    // New code is picked up by itself: once the manager's code changes on disk, no lane starts new work; when the
    // running steps are done the worker exits and the dashboard starts it again within seconds. Waiting for an idle
    // moment never came on 10.11 (saves arrived back to back for hours), so new rules never reached the worker.
    // The project list counts too: a changed check setting reaches the worker without anyone restarting it.
    const code = [require.resolve('../modules/build-manager'), __filename, process.argv[3]].filter(Boolean);
    const stamp = () => code.map(file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } }).join(',');
    const loaded = stamp();
    let running = 0;
    // Two lanes side by side: a long complete run never delays the quick answer to a newly saved change.
    const lane = async step => {
        while (true) {
            if (stamp() !== loaded) {
                if (!running) { console.error('[Build manager] new code on disk; restarting to load it'); manager.close(); process.exit(0); }
                await sleep(1000); continue;
            }
            running += 1;
            let worked;
            try { worked = await step(); } finally { running -= 1; }
            if (!worked) await sleep(1000);
        }
    };
    await Promise.all([lane(() => manager.quickStep()), lane(() => manager.fullStep()),
        lane(async () => { await manager.notify(); return false; }),
        lane(async () => { manager.watch(); await sleep(9000); return false; })]);
}
main().catch(error => { console.error(error); process.exit(1); });
