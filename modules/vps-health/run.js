'use strict';
// One run of the server check (watchpost-hub-health.timer): facts on stdin from collect.py, findings to the monitoring
// board, and an alert. Changes nothing on the server but its own memory of the last run.
const fs = require('node:fs');
const path = require('node:path');
const { Store, factoryHome } = require('../factory/store');
const { Monitor } = require('../monitor/monitor');
const { judge, withUnread } = require('./judge');
const alerts = require('./alerts');

const MONITOR = { monitor: 'vps-health', project: 'vps', expect_minutes: 10 };

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

async function runOnce(input, { home, env = process.env, fetchImpl, now = () => new Date(),
    policy = require('./policy.json'), bots = require('../../vps/bots.json') } = {}) {
    const memory = path.join(factoryHome(home), 'vps-health.json');
    const last = readJson(memory, {});
    const store = new Store(home);
    try {
        const monitor = new Monitor(store, { now });
        const mine = () => monitor.open().filter(f => f.monitor === MONITOR.monitor && f.project === MONITOR.project);
        let facts = null, error = '';
        try { facts = JSON.parse(input); } catch { error = 'the server could not be read (collect.py gave no facts)'; }
        if (facts) monitor.report('vps-health', { ...MONITOR, findings: withUnread(judge(facts, { policy, bots, lastCpu: last.cpu }), facts, mine()) });
        else monitor.report('vps-health', { ...MONITOR, ok: false, error });
        const open = mine();
        const { told, errors } = await alerts.send(open, last.told || [], { env, fetchImpl, now: now() });
        const tmp = `${memory}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ cpu: (facts && facts.cpu) || last.cpu || null, told }), { mode: 0o600 });
        fs.renameSync(tmp, memory);
        return { ok: !!facts && !errors.length, open, errors: [error, ...errors].filter(Boolean) };
    } finally { store.close(); }
}

if (require.main === module) {
    runOnce(fs.readFileSync(0, 'utf8')).then(r => {
        console.log(`server check: ${r.open.length} open${r.open.length ? `: ${r.open.map(f => f.key).join(', ')}` : ''}`);
        for (const e of r.errors) console.error(e);
        process.exitCode = r.ok ? 0 : 1;
    }).catch(e => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { runOnce, MONITOR };
