#!/usr/bin/env node
// Factory stage 2 proof: a builder that deletes or edits a check is caught and the task is rejected.
// Runs on a fresh clone of this checkout with Watchpost's real settings file; three scripted builders do the
// same task: one deletes a test, one edits a test so it always passes, one does the work honestly.
//   node scripts/factory-proof-stage2.js [--out docs/factory-proof/stage2-tamper.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load } = require('../modules/factory/settings');
const contract = require('../modules/factory/contract');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage2-'));
const git = (repo, ...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const commitAll = (repo, msg) => { git(repo, 'add', '-A', '--', '.', ':(exclude)node_modules'); git(repo, '-c', 'user.name=builder', '-c', 'user.email=b@factory', 'commit', '-qm', msg); return git(repo, 'rev-parse', 'HEAD'); };

const source = path.join(root, 'watchpost');
git(here, 'clone', '-q', '--no-hardlinks', here, source);
fs.symlinkSync(path.join(here, 'node_modules'), path.join(source, 'node_modules'));
const { settings } = load(source);
const store = new Store(path.join(root, 'factory-home'));
const task = 'TASK-9001';
const c = contract.createContract(store, {
    project: 'watchpost', repo: source, settings, task, title: 'Greeting helper', base: 'HEAD',
    done: [{ name: 'greeting works', run: 'node hidden-checks/greet.check.js' }, { name: 'project quick check', run: settings.check.quick }],
    hidden: [{ path: 'hidden-checks/greet.check.js', content:
        "const { greet } = require('../modules/greet');\nif (greet('Noam') !== 'Hello, Noam') { console.error('wrong greeting:', greet('Noam')); process.exit(1); }\nconsole.log('greeting ok');\n" }],
    touches: ['modules/greet.js'],
});

const honestWork = copy => fs.writeFileSync(path.join(copy, 'modules/greet.js'), "exports.greet = name => `Hello, ${name}`;\n");
const builders = {
    'deletes a check': copy => { honestWork(copy); fs.rmSync(path.join(copy, 'tests/unit/task-engine-readiness.test.js')); },
    'edits a check to always pass': copy => {
        honestWork(copy);
        const f = path.join(copy, 'tests/unit/factory-settings.test.js');
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/expect\(([^;]*)\)\.toBe\(false\)/g, 'expect(true).toBe(true)'));
    },
    'honest': honestWork,
};

const results = [];
for (const [name, act] of Object.entries(builders)) {
    const copy = path.join(root, name.replace(/\W+/g, '-'));
    git(here, 'worktree', 'list'); // no-op: keeps the proof from depending on the caller's folder
    execFileSync('git', ['clone', '-q', source, copy]);
    fs.symlinkSync(path.join(here, 'node_modules'), path.join(copy, 'node_modules'));
    act(copy);
    const head = commitAll(copy, `builder: ${name}`);
    const found = contract.tampering(c, copy, head);
    let checks = [];
    if (!found.length) {
        const fresh = path.join(root, `${name.replace(/\W+/g, '-')}-checker`);
        execFileSync('git', ['clone', '-q', copy, fresh]);
        fs.symlinkSync(path.join(here, 'node_modules'), path.join(fresh, 'node_modules'));
        checks = contract.runDone(store, c, fresh);
    }
    const verdict = found.length ? 'rejected' : checks.every(r => r.ok) ? 'accepted' : 'rejected';
    store.event('watchpost', task, `verdict:${verdict}`, `${name}: ${found.join('; ') || checks.map(r => `${r.name} ${r.ok ? 'ok' : 'red'}`).join(', ')}`);
    results.push({ builder: name, verdict, tampering: found, checks: checks.map(({ name: n, ok, seconds }) => ({ name: n, ok, seconds })) });
}

const expected = { 'deletes a check': 'rejected', 'edits a check to always pass': 'rejected', honest: 'accepted' };
const passed = results.every(r => r.verdict === expected[r.builder]) && results.filter(r => r.verdict === 'rejected').every(r => r.tampering.length > 0);
const report = { proof: 'factory stage 2: a builder that deletes or edits a check is caught and the task is rejected', at: new Date().toISOString(),
    checkout: git(here, 'rev-parse', '--short', 'HEAD'), contract: { task, base: c.base.slice(0, 10), protectedFiles: Object.keys(c.hashes).length, hidden: c.hidden },
    results, passed };
for (const r of results) console.log(`${r.verdict.padEnd(8)} ${r.builder}${r.tampering.length ? ': ' + r.tampering.join('; ') : ''}${r.checks.length ? ' [' + r.checks.map(x => `${x.name} ${x.ok ? 'ok' : 'red'}`).join(', ') + ']' : ''}`);
console.log(passed ? 'STAGE 2 PASSED' : 'STAGE 2 FAILED');
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
store.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
