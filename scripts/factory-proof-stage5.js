#!/usr/bin/env node
// Factory stage 5 proof: a deliberately bad release of Watchpost is undone by itself.
// Everything is private: a clone of this checkout is the "live" Watchpost (its own port and home folder), and a
// private build manager (its own state folder) runs the entry made from the clone's settings file. The live
// install, the live build manager and Freelance Desk are not touched.
//   1. A good change goes through the build manager (quick, full, smoke checks) and the factory's release step.
//   2. A bad change passes every check but crashes the server 8 s after it starts. The release step watches
//      health, sees it fail, undoes the release by itself, reopens its task and adds a "learn" task.
// The health window is shortened to 30 s for the proof (Watchpost's real setting: 10 min).
//   node scripts/factory-proof-stage5.js [--out docs/factory-proof/stage5-undo.json]
'use strict';
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { BuildManager } = require('../modules/build-manager');
const { Store } = require('../modules/factory/store');
const { load } = require('../modules/factory/settings');
const { buildManagerEntry } = require('../modules/factory/release');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage5-'));
const live = path.join(root, 'watchpost');
const git = (...a) => execFileSync('git', a, { cwd: live, encoding: 'utf8' }).trim();
const commit = msg => { git('add', '-A', '--', '.', ':(exclude)node_modules'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const health = () => spawnSync('bash', [path.join(live, 'scripts/factory/watchpost-release.sh'), 'health'], { cwd: live, env: process.env, encoding: 'utf8' }).status === 0;

(async () => {
    const t0 = Date.now();
    execFileSync('git', ['clone', '-q', '--no-hardlinks', here, live]);
    git('config', 'user.name', 'factory-proof'); git('config', 'user.email', 'proof@factory');
    fs.symlinkSync(path.join(here, 'node_modules'), path.join(live, 'node_modules'));
    fs.appendFileSync(path.join(live, '.git/info/exclude'), 'node_modules\n');
    fs.appendFileSync(path.join(live, 'MASTER_PLAN.md'), '\n## Stage 5 proof\n\n### TASK-9301: A harmless note\n\n**Status**: Review\n\n### TASK-9302: A change that breaks the running server\n\n**Status**: Review\n');
    const settingsFile = path.join(live, '.watchpost/factory.json');
    const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    s.watch = { ...s.watch, minutes: 0.5, everySeconds: 3 };
    fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n');
    const base = commit('proof: tasks, 30 s health window');

    // The private "live" Watchpost and how to restart it.
    const port = await freePort();
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const restart = path.join(root, 'restart.sh');
    fs.writeFileSync(restart, `PIDF=${root}/server.pid
[ -f "$PIDF" ] && kill -- -"$(cat "$PIDF")" 2>/dev/null; sleep 0.5
cd ${live} && HOME=${home} PORT=${port} INVOCATION_ID= MASTER_PLAN_PATH=${live}/MASTER_PLAN.md setsid ${process.execPath} server.js >> ${root}/server.log 2>&1 < /dev/null &
echo $! > "$PIDF"\n`);
    Object.assign(process.env, { WATCHPOST_LIVE_DIR: live, WATCHPOST_LIVE_PORT: String(port), WATCHPOST_LIVE_RESTART: `bash ${restart}` });
    spawnSync('bash', [restart]);
    for (let i = 0; i < 60 && !health(); i++) await new Promise(r => setTimeout(r, 500));
    // The running version is the base: the release record says so.
    fs.writeFileSync(path.join(live, '.git/factory-releases'), `${git('rev-parse', 'HEAD~1')} ${base} ${new Date().toISOString()} released\n`);

    const factoryHome = path.join(root, 'factory-home');
    const { settings } = load(live);
    const entry = buildManagerEntry(settings, live, { factoryHome });
    const stateDir = path.join(root, 'build-manager'); fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'projects.json'), JSON.stringify({ projects: [entry] }, null, 2));
    const manager = new BuildManager({ stateDir, notifier: ['false'] });
    const drain = async () => { while (await manager.tick()) { /* one step at a time */ } };
    const job = id => manager.job(id);

    // 1. A good change.
    fs.mkdirSync(path.join(live, 'docs/notes'), { recursive: true });
    fs.writeFileSync(path.join(live, 'docs/notes/factory-proof.md'), 'A harmless note.\n');
    const good = commit('A harmless note\n\nBuilt: TASK-9301');
    const j1 = manager.submit({ project: 'watchpost', sha: good, agent: 'proof', title: 'harmless note' });
    await drain();
    const afterGood = { job: job(j1.id).status, error: job(j1.id).error, liveReceipt: manager.live('watchpost')?.sha, healthy: health(), head: git('rev-parse', 'HEAD') };

    // 2. A bad change: every check passes, but the server dies 8 s after it starts.
    fs.appendFileSync(path.join(live, 'server.js'), "\nif (require.main === module) setTimeout(() => { console.error('deliberate crash for the factory stage 5 proof'); process.exit(1); }, 8000);\n");
    const bad = commit('Server change that crashes after start\n\nBuilt: TASK-9302');
    const j2 = manager.submit({ project: 'watchpost', sha: bad, agent: 'proof', title: 'crashing change' });
    await drain();
    await new Promise(r => setTimeout(r, 2000));
    const store = new Store(factoryHome);
    const releases = store.db.prepare('SELECT sha, result, detail FROM releases ORDER BY id').all();
    const questions = store.openQuestions('watchpost').map(q => q.question);
    const plan = fs.readFileSync(path.join(live, 'MASTER_PLAN.md'), 'utf8');
    const head = git('rev-parse', 'HEAD');
    const afterBad = { job: job(j2.id).status, error: job(j2.id).error, liveReceipt: manager.live('watchpost')?.sha, healthy: health(), head,
        headIsUndo: /^Revert/.test(git('log', '-1', '--format=%s')), sameCodeAsGood: git('rev-parse', `${head}^{tree}`) === git('rev-parse', `${good}^{tree}`) };
    // Still healthy a while later (the crash would have hit again by now if the bad code were running).
    await new Promise(r => setTimeout(r, 10000));
    afterBad.stillHealthy10sLater = health();

    const checks = {
        entryAcceptedByBuildManager: manager.projects.get('watchpost')?.mode === 'release',
        goodChangeLive: afterGood.job === 'passed' && afterGood.liveReceipt === good && afterGood.healthy && releases[0]?.result === 'live',
        badChangePassedChecksButWasUndone: releases[1]?.sha === bad && releases[1]?.result === 'undone',
        buildManagerKeptGoodVersion: afterBad.job === 'failed' && afterBad.liveReceipt === good,
        liveFolderBackToGoodCode: afterBad.headIsUndo && afterBad.sameCodeAsGood,
        watchpostHealthyAfterUndo: afterBad.healthy && afterBad.stillHealthy10sLater,
        taskReopened: /### TASK-9302: A change that breaks the running server\n/.test(plan) && /~~TASK-9301~~/.test(plan),
        learnTaskAdded: /Add a check that catches what broke release/.test(plan),
        noamTold: questions.some(q => /undone by itself/.test(q)),
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 5: a deliberately bad release of Watchpost is undone by itself', at: new Date().toISOString(),
        checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), seconds: Math.round((Date.now() - t0) / 1000),
        note: 'Private copy of Watchpost on its own port and home folder, private build manager. Health window 30 s for the proof (real: 10 min).',
        entry: { id: entry.id, mode: entry.mode, quick: entry.quick.map(c => c.name), full: entry.full.map(c => c.name), deploy: entry.deploy.map(c => c.name) },
        afterGood, afterBad, releases, questions, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    for (const r of releases) console.log(`  release ${r.sha.slice(0, 8)}: ${r.result} — ${r.detail.slice(0, 200)}`);
    console.log(passed ? 'STAGE 5 PASSED' : 'STAGE 5 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    store.close(); manager.close();
    try { process.kill(-Number(fs.readFileSync(path.join(root, 'server.pid'), 'utf8')), 'SIGTERM'); } catch { /* gone */ }
    if (!passed) console.error(fs.readFileSync(path.join(root, 'server.log'), 'utf8').split('\n').slice(-15).join('\n'));
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
