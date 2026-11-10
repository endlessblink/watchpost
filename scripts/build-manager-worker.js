#!/usr/bin/env node
'use strict';
const path = require('path');
const { execFileSync } = require('child_process');
const { BuildManager, sleep } = require('../modules/build-manager');

async function main() {
    const manager = new BuildManager({ stateDir: process.argv[2], configPath: process.argv[3] });
    while (true) {
        try { execFileSync('flock', ['--nonblock', path.join(manager.stateDir, 'phase.lock'), 'true']); break; }
        catch { await sleep(1000); }
    }
    manager.recover();
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
        if (manager.activeChild?.pid) { try { process.kill(-manager.activeChild.pid, 'SIGKILL'); } catch {} }
        manager.close();
        process.exit(0);
    });
    while (true) {
        const worked = await manager.tick();
        await manager.notify();
        if (!worked && process.argv[4] === '--drain') { manager.close(); return; }
        if (!worked) await sleep(1000);
    }
}
main().catch(error => { console.error(error); process.exit(1); });
