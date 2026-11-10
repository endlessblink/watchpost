#!/usr/bin/env node
'use strict';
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
    // Two lanes side by side: a long complete run never delays the quick answer to a newly saved change.
    const lane = async step => { while (true) { if (!await step()) await sleep(1000); } };
    await Promise.all([lane(() => manager.quickStep()), lane(() => manager.fullStep()),
        lane(async () => { await manager.notify(); return false; }),
        lane(async () => { manager.watch(); await sleep(9000); return false; })]);
}
main().catch(error => { console.error(error); process.exit(1); });
