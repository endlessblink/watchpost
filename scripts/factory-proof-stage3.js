#!/usr/bin/env node
// Factory stage 3 proof: three independent tasks run together with no collision; a deliberately stuck one is
// stopped and reported. Runs on a fresh clone of this checkout with Watchpost's real settings file. The builders
// are small scripts (no model is called): they change real files, save their work and report progress. The stall
// limit is shortened to 15 seconds for the proof (the real setting is 15 minutes).
//   node scripts/factory-proof-stage3.js [--out docs/factory-proof/stage3-dispatch.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load } = require('../modules/factory/settings');
const { createContract } = require('../modules/factory/contract');
const { Dispatcher } = require('../modules/factory/dispatcher');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage3-'));
const repo = path.join(root, 'watchpost');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
git(here, 'clone', '-q', '--no-hardlinks', here, repo);
git(repo, 'config', 'user.name', 'factory-proof'); git(repo, 'config', 'user.email', 'proof@factory');

const tasks = [['TASK-9101', 'Add a greeting helper', 'modules/demo/greet.js'], ['TASK-9102', 'Add a farewell helper', 'modules/demo/farewell.js'],
    ['TASK-9103', 'Add a counter helper', 'modules/demo/count.js'], ['TASK-9104', 'Add a clock helper (stuck builder)', 'modules/demo/clock.js']];
fs.appendFileSync(path.join(repo, 'MASTER_PLAN.md'), '\n## Stage 3 proof\n\n' + tasks.map(([id, title]) =>
    `### ${id}: ${title}\n\n**Priority**: P2\n**Status**: Todo\n**Dependencies**: none\n`).join('\n'));
git(repo, 'commit', '-qam', 'proof tasks');

const { settings } = load(repo);
settings.limits = { ...settings.limits, stallMinutes: 0.25 };
settings.setup = null; // the builders below need no packages
const store = new Store(path.join(root, 'factory-home'));
for (const [id, title, file] of tasks) {
    createContract(store, { project: 'watchpost', repo, settings, task: id, title, done: [{ name: 'file exists', run: `test -s ${file}` }], touches: [file] });
}
const builder = { name: 'proof-script', argv: `set -e
file=$(printf "%s" "$FACTORY_TOUCHES" | head -1)
if [ "$FACTORY_TASK" = TASK-9104 ]; then echo '{"note":"looking at the clock"}' > "$FACTORY_PROGRESS"; exec sleep 3600; fi
mkdir -p "$(dirname "$file")"
for step in 1 2 3 4; do echo "// step $step of $FACTORY_TASK" >> "$file"; echo "{\\"note\\":\\"step $step\\",\\"spentUsd\\":0.0$step}" > "$FACTORY_PROGRESS"; sleep 2; done
echo "module.exports = '$FACTORY_TASK';" >> "$file"
git add "$file"; git commit -qm "$FACTORY_TASK: $(basename "$file")"
echo '{"note":"finished","spentUsd":0.05,"done":true}' > "$FACTORY_PROGRESS"` };

(async () => {
    const d = new Dispatcher({ store, project: 'watchpost', repo, settings, builder, backoffSeconds: 3600 });
    const t0 = Date.now();
    const started = d.step();
    const firstWave = d.running().map(r => r.task);
    let polls = 0;
    while (d.running().length) { await new Promise(r => setTimeout(r, 500)); d.step(); if (++polls > 240) break; }
    // Phase 2: the stuck one starts only when a slot opens up after the cap of three.
    while (d.runs('TASK-9104').some(r => r.status === 'building') || !d.runs('TASK-9104').length) {
        await new Promise(r => setTimeout(r, 500)); d.step(); if (++polls > 400) break;
    }
    const runs = store.db.prepare('SELECT * FROM runs ORDER BY id').all();
    const byTask = Object.fromEntries(runs.map(r => [r.task, r]));
    const parallel = tasks.slice(0, 3).map(([id]) => byTask[id]);
    const overlapStart = Math.max(...parallel.map(r => Date.parse(r.started_at)));
    const overlapEnd = Math.min(...parallel.map(r => Date.parse(r.ended_at)));
    const changed = Object.fromEntries(parallel.map(r => [r.task, git(r.copy, 'diff', '--name-only', `${git(repo, 'rev-parse', 'HEAD')}`, 'HEAD').split('\n')]));
    const expected = Object.fromEntries(tasks.slice(0, 3).map(([id, , f]) => [id, [f]]));
    const stuck = byTask['TASK-9104'];
    const report = store.db.prepare("SELECT * FROM events WHERE task='TASK-9104' ORDER BY id").all().map(e => `${e.kind}: ${e.detail}`);
    const checks = {
        threeStartedTogether: started.length === 3 && firstWave.length === 3 && !firstWave.includes('TASK-9104'),
        ranAtTheSameTime: overlapEnd - overlapStart > 2000,
        allThreeBuilt: parallel.every(r => r.status === 'built'),
        noCollision: JSON.stringify(changed) === JSON.stringify(expected) && new Set(parallel.map(r => r.copy)).size === 3 && new Set(parallel.map(r => r.branch)).size === 3,
        mainFolderOnlyPlanChanged: git(repo, 'status', '--porcelain') === 'M MASTER_PLAN.md',
        stuckStopped: stuck && stuck.status === 'stalled',
        stuckReported: report.some(l => l.startsWith('stalled: no progress')),
        // Gone, or a finished process the system has not yet cleared (state Z): either way nothing is running.
        stuckProcessGone: require('child_process').spawnSync('ps', ['-o', 'stat=', '-g', String(stuck.pid)], { encoding: 'utf8' })
            .stdout.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('Z')).length === 0,
        planShowsIt: d.plan.task('TASK-9101').status === 'review' && d.plan.task('TASK-9104').status === 'planned',
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 3: three independent tasks run together with no collision; a stuck one is stopped and reported',
        at: new Date().toISOString(), checkout: git(here, 'rev-parse', '--short', 'HEAD'), seconds: Math.round((Date.now() - t0) / 1000),
        note: 'Builders are scripts, not models. Stall limit shortened to 15 s for the proof (real setting 15 min).',
        runs: runs.map(r => ({ task: r.task, status: r.status, started: r.started_at, ended: r.ended_at, seconds: Math.round(r.seconds), branch: r.branch, error: r.error })),
        overlapSeconds: Math.round((overlapEnd - overlapStart) / 1000), changedFiles: changed, stuckReport: report, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(`three builders overlapped for ${result.overlapSeconds}s; stuck: ${report.join(' | ')}`);
    console.log(passed ? 'STAGE 3 PASSED' : 'STAGE 3 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    d.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
