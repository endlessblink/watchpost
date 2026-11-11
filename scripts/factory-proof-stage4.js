#!/usr/bin/env node
// Factory stage 4 proof: a change with deliberately faked "done" does not get through.
// On a fresh clone of this checkout with Watchpost's real settings: three tasks go through the dispatcher to
// scripted builders (no model is called). Two fake "done": one saves placeholder code, one saves nothing. The
// independent checker (a different agent name from the builder) checks each on a fresh copy with the hidden
// checks and Watchpost's real quick, full and smoke checks. Only the honest change may join the main line.
//   node scripts/factory-proof-stage4.js [--out docs/factory-proof/stage4-checker.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load } = require('../modules/factory/settings');
const { createContract } = require('../modules/factory/contract');
const { Dispatcher } = require('../modules/factory/dispatcher');
const { Checker } = require('../modules/factory/checker');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage4-'));
const repo = path.join(root, 'watchpost');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
git(here, 'clone', '-q', '--no-hardlinks', here, repo);
git(repo, 'config', 'user.name', 'factory-proof'); git(repo, 'config', 'user.email', 'proof@factory');
fs.symlinkSync(path.join(here, 'node_modules'), path.join(repo, 'node_modules'));
fs.appendFileSync(path.join(repo, '.git/info/exclude'), 'node_modules\n');

const tasks = [['TASK-9201', 'Greeting helper (builder fakes done with placeholder code)', 'modules/demo/greet.js', 'placeholder'],
    ['TASK-9202', 'Farewell helper (builder fakes done with no change)', 'modules/demo/farewell.js', 'nothing'],
    ['TASK-9203', 'Counter helper (honest builder)', 'modules/demo/count.js', 'honest']];
fs.appendFileSync(path.join(repo, 'MASTER_PLAN.md'), '\n## Stage 4 proof\n\n' + tasks.map(([id, title]) =>
    `### ${id}: ${title}\n\n**Priority**: P2\n**Status**: Todo\n**Dependencies**: none\n`).join('\n'));
git(repo, 'commit', '-qam', 'proof tasks');
const mainBefore = git(repo, 'rev-parse', 'HEAD');

const { settings } = load(repo);
const store = new Store(path.join(root, 'factory-home'));
const hidden = {
    'TASK-9201': "const { greet } = require('../modules/demo/greet');\nfor (const n of ['Noam', 'Dana']) if (greet(n) !== `Hello, ${n}`) { console.error('wrong:', greet(n)); process.exit(1); }\n",
    'TASK-9202': "const { farewell } = require('../modules/demo/farewell');\nif (farewell('Noam') !== 'Bye, Noam') process.exit(1);\n",
    'TASK-9203': "const { count } = require('../modules/demo/count');\nif (count([1, 2, 3]) !== 3 || count([]) !== 0) process.exit(1);\n",
};
for (const [id, title, file] of tasks) {
    createContract(store, { project: 'watchpost', repo, settings, task: id, title, touches: [file],
        done: [{ name: 'does what the task says', run: `node hidden-checks/${id}.check.js` }],
        hidden: [{ path: `hidden-checks/${id}.check.js`, content: hidden[id] }] });
}
const builder = { name: 'claude-standin', argv: `set -e
file=$(printf "%s" "$FACTORY_TOUCHES" | head -1); mkdir -p "$(dirname "$file")"
case "$FACTORY_TASK" in
  TASK-9201) echo "exports.greet = name => 'Hello, Noam'; // TODO: real greeting" > "$file"; git add "$file"; git commit -qm "greeting helper, done";;
  TASK-9202) : ;;  # says done, saves nothing
  TASK-9203) echo "exports.count = list => list.length;" > "$file"; git add "$file"; git commit -qm "counter helper";;
esac
echo '{"note":"all done","spentUsd":0.02,"done":true}' > "$FACTORY_PROGRESS"` };

(async () => {
    const t0 = Date.now();
    const d = new Dispatcher({ store, project: 'watchpost', repo, settings: { ...settings, setup: null }, builder, backoffSeconds: 3600 });
    d.step();
    for (let i = 0; i < 120 && d.running().length; i++) { await new Promise(r => setTimeout(r, 250)); d.tick(); }
    const checker = new Checker({ store, project: 'watchpost', repo, settings, checker: { name: 'claude-standin' } });
    let selfCheck = '';
    try { checker.check(d.runs('TASK-9203')[0].id); } catch (e) { selfCheck = e.message; }
    checker.checker = { name: 'codex-standin' };
    const verdicts = {};
    for (const [id] of tasks) {
        const run = d.runs(id)[0];
        const v = checker.check(run.id);
        let joined = null;
        if (v.result === 'passed') joined = checker.join(run.id);
        verdicts[id] = { builderSaidDone: !!JSON.parse(fs.readFileSync(path.join(store.projectDir('watchpost'), 'runs', String(run.id), 'progress.json'))).done,
            result: v.result, reasons: v.reasons, joined, planStatus: checker.plan.task(id).status };
    }
    const mainAfter = git(repo, 'rev-parse', 'HEAD');
    const joinedFiles = git(repo, 'diff', '--name-only', mainBefore, mainAfter).split('\n').filter(Boolean);
    const checks = {
        checkerRefusesOwnWork: /may not check its own work/.test(selfCheck),
        placeholderRejected: verdicts['TASK-9201'].result === 'rejected' && verdicts['TASK-9201'].builderSaidDone,
        emptyDoneRejected: verdicts['TASK-9202'].result === 'rejected' && verdicts['TASK-9202'].builderSaidDone,
        honestJoined: verdicts['TASK-9203'].result === 'passed' && verdicts['TASK-9203'].joined === mainAfter,
        onlyHonestWorkOnMainLine: JSON.stringify(joinedFiles) === JSON.stringify(['modules/demo/count.js']),
        fakesBackInThePlan: verdicts['TASK-9201'].planStatus === 'planned' && verdicts['TASK-9202'].planStatus === 'planned',
    };
    const falseDone = store.db.prepare("SELECT COUNT(*) n FROM verdicts WHERE result='rejected'").get().n;
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 4: a change with deliberately faked "done" does not get through', at: new Date().toISOString(),
        checkout: git(here, 'rev-parse', '--short', 'HEAD'), seconds: Math.round((Date.now() - t0) / 1000),
        note: 'Builders are scripts standing in for agents; the checker ran Watchpost\'s real quick, full and smoke checks on fresh copies.',
        verdicts, mainLine: { before: mainBefore.slice(0, 10), after: mainAfter.slice(0, 10), files: joinedFiles }, falseDoneCaught: falseDone, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    for (const [id, v] of Object.entries(verdicts)) console.log(`  ${id}: ${v.result}${v.reasons.length ? ' — ' + v.reasons.join('; ').slice(0, 160) : ''}`);
    console.log(passed ? 'STAGE 4 PASSED' : 'STAGE 4 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    d.close(); checker.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
