#!/usr/bin/env node
'use strict';
// Proof on a PRIVATE COPY of Freelance Desk, with its real parity, hook-inventory and core checks.
// Reads the Desk repository (git only); never runs its hooks, its release script, its service or port 8790.
// Everything lives under this repository's ignored .worktrees/ folder and is removed at the end unless --keep.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const { BuildManager } = require('../modules/build-manager');
const root = path.resolve(__dirname, '..');
const source = path.resolve(root, '../../bots+automation/freelance-desk');
const T1 = 'terminal-proof-breaker', T2 = 'terminal-proof-bystander';

function git(repo, ...args) {
    return execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 60000,
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

async function main() {
    assert.equal(execFileSync('git', ['check-ignore', '.worktrees/x'], { cwd: root, encoding: 'utf8' }).trim(), '.worktrees/x');
    fs.mkdirSync(path.join(root, '.worktrees'), { recursive: true });
    const workspace = fs.mkdtempSync(path.join(root, '.worktrees/desk-proof-'));
    const original = git(source, 'rev-parse', 'HEAD');
    const bootstrap = new BuildManager({ stateDir: path.join(workspace, 'bootstrap') });
    const repo = bootstrap.snapshot({ id: 0, project: 'export', sha: original }, { repo: source }, path.join(workspace, 'export'));
    bootstrap.close();
    git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Watchpost proof'); git(repo, 'config', 'user.email', 'proof@example.invalid');
    const commit = message => { git(repo, 'add', '-f', '--all'); git(repo, 'commit', '-qm', message); return git(repo, 'rev-parse', 'HEAD'); };
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
    const python = (...args) => ['/usr/bin/nice', '-n', '19', '/usr/bin/python3', '-m', 'unittest', ...args];
    // The Desk's own settings for a harmless run, as its test workflow sets them.
    const env = { PYTHONPATH: 'src', FD_DATA_DIR: '$PRIVATE', FD_WORK_FOLDER: '$PRIVATE', FD_DISABLE_NOTIFICATIONS: '1' };
    const quick = [
        { name: 'Desk parity', argv: python('tests.test_desk_parity'), timeoutSeconds: 120, env },
        { name: 'Hook inventory', argv: python('tests.core.test_hook_inventory'), timeoutSeconds: 120, env },
    ];
    const full = [...quick, { name: 'Core suite', argv: python('discover', '-s', 'tests/core', '-t', '.'), timeoutSeconds: 1500, env }];
    const stateDir = path.join(workspace, 'state');
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, 'projects.json'), JSON.stringify({ projects: [{ id: 'desk-copy', mode: 'sandbox', repo, quick, full }] }));
    const manager = new BuildManager({ stateDir, notifier: ['false'] });
    const drain = async () => { while (await manager.tick()) { /* serial */ } };
    const submit = (sha, terminal) => manager.submit({ project: 'desk-copy', sha, terminal });
    const live = () => manager.live('desk-copy')?.sha;
    const seconds = job => Math.round(manager.status().jobs.find(j => j.id === job.id).phases.reduce((sum, p) => sum + p.seconds, 0));
    const proof = { deskCommit: original, steps: [] };
    const step = (name, facts) => { proof.steps.push({ name, ...facts }); console.error(`ok: ${name}`); };

    // 1. The copied Desk as it is passes and becomes the live version of the copy.
    const baseline = git(repo, 'rev-parse', 'HEAD');  // the copy is already its own repository of exactly the saved files
    const first = submit(baseline, T2); await drain();
    assert.equal(manager.job(first.id).status, 'passed', manager.job(first.id).error);
    assert.equal(live(), baseline);
    step('the copied Desk passes its parity, hook-inventory and core checks', { seconds: seconds(first) });

    // 2. Today's failure: one terminal adds a hook nobody listed; another terminal saves an unrelated change after it.
    const settings = path.join(repo, '.claude/settings.json');
    const originalSettings = fs.readFileSync(settings, 'utf8');
    const changed = JSON.parse(originalSettings);
    Object.values(changed.hooks)[0][0].hooks.push({ type: 'command', command: 'python3 scripts/hooks/watchpost_proof_fixture.py' });
    fs.writeFileSync(settings, JSON.stringify(changed, null, 2));
    const broken = commit('Proof only: add a hook nobody listed');
    write('docs/watchpost-proof-note.md', 'unrelated\n');
    const bystander = commit('Proof only: an unrelated note from another terminal');
    const breaker = submit(broken, T1); const blocked = submit(bystander, T2); await drain();
    assert.equal(manager.job(breaker.id).status, 'failed');
    assert(manager.job(breaker.id).attribution.startsWith(`first failing change: ${broken}`));
    assert(manager.job(breaker.id).error.includes('Desk parity') && manager.job(breaker.id).error.includes('Hook inventory'));
    assert.equal(manager.job(blocked.id).attribution, `broken earlier by ${broken}; not caused by this change`);
    const toBreaker = manager.inbox(T1).map(m => m.message), toBystander = manager.inbox(T2).map(m => m.message);
    assert(toBreaker.some(m => m.includes('your change') && m.includes(broken.slice(0, 8))));
    assert(toBystander.some(m => m.includes('not by your change') && m.includes(T1)));
    assert.equal(live(), baseline);
    step('the breaking change is named within the quick check, both terminals are told who broke it, the old version stays live',
        { secondsToAnswer: seconds(breaker), failed: manager.job(breaker.id).error, toBreaker: toBreaker[0], toBystander: toBystander[0] });

    // 3. The repair touches nothing under desk_home and still releases.
    fs.writeFileSync(settings, originalSettings);
    const repaired = commit('Proof only: repair the hook list');
    assert(!git(repo, 'diff', '--name-only', bystander, repaired).split('\n').some(file => file.startsWith('desk_home/')));
    const repair = submit(repaired, T1); await drain();
    assert.equal(manager.job(repair.id).status, 'passed', manager.job(repair.id).error); assert.equal(live(), repaired);
    step('a repair outside desk_home goes live', { seconds: seconds(repair) });

    // 4. A change saved during a long run does not throw the finished run away.
    write('docs/watchpost-proof-note.md', 'second\n'); const during = commit('Proof only: change tested in the long run');
    const long = submit(during, T2); await manager.quickStep();
    const running = manager.fullStep();
    write('docs/watchpost-proof-note.md', 'third\n'); const later = commit('Proof only: saved while the long run was going');
    const next = submit(later, T2); await running;
    assert.equal(manager.job(long.id).status, 'passed'); assert.equal(live(), during);
    await drain(); assert.equal(manager.job(next.id).status, 'passed'); assert.equal(live(), later);
    step('a version that finished its complete checks goes live although a newer change arrived; the newer one follows', {});

    // 5. A break only the complete checks see, buried under later changes: found by bisecting, its terminal told.
    write('docs/watchpost-proof-note.md', 'fourth\n'); const before = commit('Proof only: harmless change before the break');
    write('tests/core/test_watchpost_proof_fixture.py', 'import unittest\n\n\nclass ProofFixture(unittest.TestCase):\n    def test_deliberately_red(self):\n        self.fail("deliberate")\n');
    const deep = commit('Proof only: a break only the complete checks see');
    write('docs/watchpost-proof-note.md', 'fifth\n'); const after1 = commit('Proof only: harmless change after the break');
    write('docs/watchpost-proof-note.md', 'sixth\n'); const after2 = commit('Proof only: newest change');
    submit(before, T2); const deepJob = submit(deep, T1); submit(after1, T2); const newest = submit(after2, T2);
    for (let i = 0; i < 4; i++) await manager.quickStep();
    await manager.fullStep();
    assert.equal(manager.job(newest.id).status, 'failed');
    assert(manager.job(newest.id).error.includes('test_deliberately_red'), manager.job(newest.id).error);
    const firstAnswer = manager.job(newest.id).attribution;
    await drain();
    assert.equal(manager.job(newest.id).attribution, `broken earlier by ${deep}; not caused by this change`);
    assert(manager.inbox(T1).some(m => m.message.includes('is blocking every later release') && m.message.includes(deep.slice(0, 8))));
    assert.equal(live(), later);
    step('a break hidden under three later changes is named by test name, then traced to the exact change by bisecting',
        { failed: manager.job(newest.id).error, firstAnswer, finalAnswer: manager.job(newest.id).attribution,
            helperRuns: manager.status().jobs.filter(j => j.kind === 'bisect').length, culpritJob: deepJob.id });

    proof.result = 'all five steps held';
    proof.at = new Date().toISOString();
    manager.close();
    if (!process.argv.includes('--keep')) fs.rmSync(workspace, { recursive: true, force: true });
    console.log(JSON.stringify(proof, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
