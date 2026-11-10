#!/usr/bin/env node
'use strict';
// Acceptance fixture only. Never runs Desk restart, live HTTP, hooks, or full suite.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const { BuildManager, DEFAULT_STATE, sleep } = require('../modules/build-manager');
const root = path.resolve(__dirname, '..');
const source = path.resolve(root, '../../bots+automation/freelance-desk');
const proofPath = path.join(DEFAULT_STATE, 'desk-sandbox-proof.json');

function git(repo, ...args) {
    return execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 30000,
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}
function prepare() {
    assert.equal(execFileSync('git', ['check-ignore', '.worktrees/desk-sandbox'], { cwd: root, encoding: 'utf8' }).trim(), '.worktrees/desk-sandbox');
    fs.mkdirSync(path.join(root, '.worktrees'), { recursive: true });
    const workspace = fs.mkdtempSync(path.join(root, '.worktrees/desk-sandbox-'));
    const original = git(source, 'rev-parse', 'HEAD');
    const bootstrap = new BuildManager({ stateDir: path.join(workspace, 'bootstrap') });
    const repo = bootstrap.snapshot({ id: 0, project: 'export', sha: original }, { repo: source }, path.join(workspace, 'export'));
    bootstrap.close();
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'Watchpost sandbox');
    git(repo, 'config', 'user.email', 'sandbox@example.invalid');
    function commit(message) {
        git(repo, 'add', '-f', '--all'); git(repo, 'commit', '-qm', message);
        return git(repo, 'rev-parse', 'HEAD');
    }
    const baseline = commit('Exact exported Desk baseline; private acceptance copy');
    const settings = path.join(repo, '.claude/settings.json');
    const originalSettings = fs.readFileSync(settings, 'utf8');
    const changed = JSON.parse(originalSettings);
    Object.values(changed.hooks)[0][0].hooks.push({ type: 'command', command: 'python3 scripts/hooks/watchpost_sandbox_fixture.py' });
    fs.writeFileSync(settings, JSON.stringify(changed, null, 2));
    const broken = commit('Sandbox only: introduce an unlisted hook to reproduce inventory failure');
    fs.writeFileSync(settings, originalSettings);
    const repaired = commit('Sandbox only: repair hook inventory without touching desk_home');
    assert(!git(repo, 'diff', '--name-only', broken, repaired).split('\n').some(file => file.startsWith('desk_home/')));
    const quick = [
        { name: 'Desk parity', argv: ['/usr/bin/python3', '-m', 'unittest', 'tests.test_desk_parity'], timeoutSeconds: 90 },
        { name: 'Hook inventory', argv: ['/usr/bin/python3', '-m', 'unittest', 'tests.core.test_hook_inventory'], timeoutSeconds: 90 },
    ];
    fs.mkdirSync(DEFAULT_STATE, { recursive: true, mode: 0o700 });
    const configPath = path.join(DEFAULT_STATE, 'projects.json');
    const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { projects: [] };
    assert(!config.projects.some(project => project.id === 'desk-sandbox'), 'Sandbox already registered; use its saved proof or a new reviewed id');
    config.projects.push({ id: 'desk-sandbox', mode: 'sandbox', repo, quick, full: quick });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.writeFileSync(proofPath, JSON.stringify({ workspace, original, baseline, broken, repaired, preparedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ proofPath, original, baseline, broken, repaired }));
}

async function run() {
    const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    const base = 'http://127.0.0.1:6010';
    const terminal = process.argv[3] || '';
    if (proof.jobs?.length === 3) {
        const status = await (await fetch(`${base}/api/builds`)).json();
        const jobs = proof.jobs.map(old => status.jobs.find(job => job.id === old.id));
        assert.deepEqual(jobs.map(job => job.status), ['passed', 'failed', 'passed']);
        assert.equal(status.projects.find(p => p.id === 'desk-sandbox').live.sha, proof.repaired);
        proof.jobs = jobs;
        proof.readBackAt = new Date().toISOString();
        proof.result = 'sandbox-build-checks-passed';
        proof.notificationGate = jobs[1].notification?.status || 'not requested';
        fs.writeFileSync(proofPath, JSON.stringify(proof, null, 2), { mode: 0o600 });
        console.log(JSON.stringify({ result: proof.result, readBack: true, notificationGate: proof.notificationGate, coverage: proof.coverage }));
        return;
    }
    async function submit(sha) {
        const response = await fetch(`${base}/api/builds`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ project: 'desk-sandbox', sha, terminal }) });
        assert.equal(response.status, 202); return response.json();
    }
    async function wait(id) {
        for (let i = 0; i < 180; i++) {
            const status = await (await fetch(`${base}/api/builds`)).json();
            const job = status.jobs.find(job => job.id === id);
            if (['passed', 'failed', 'superseded', 'interrupted'].includes(job?.status) &&
                (!terminal || job.status !== 'failed' || ['accepted', 'failed'].includes(job.notification?.status))) return { job, status };
            await sleep(500);
        }
        throw new Error('Sandbox manager did not finish in 90 seconds');
    }
    const baseline = await wait((await submit(proof.baseline)).id);
    assert.equal(baseline.job.status, 'passed', JSON.stringify(baseline.job));
    const broken = await wait((await submit(proof.broken)).id);
    assert.equal(broken.job.status, 'failed');
    assert(broken.job.error.includes('Desk parity') && broken.job.error.includes('Hook inventory'));
    assert(broken.job.attribution.startsWith('first failing change:'));
    assert.equal(broken.status.projects.find(p => p.id === 'desk-sandbox').live.sha, proof.baseline);
    const repaired = await wait((await submit(proof.repaired)).id);
    assert.equal(repaired.job.status, 'passed', JSON.stringify(repaired.job));
    assert.equal(repaired.status.projects.find(p => p.id === 'desk-sandbox').live.sha, proof.repaired);
    const older = await submit(proof.baseline);
    assert.equal(older.id, baseline.job.id);
    const report = { ...proof, verifiedAt: new Date().toISOString(), result: 'sandbox-build-checks-passed',
        notificationGate: terminal ? broken.job.notification?.status : 'not requested',
        jobs: [baseline.job, broken.job, repaired.job],
        coverage: 'Real copied Desk parity/inventory checks only; no full Desk suite, app runtime, restart or live deployment' };
    fs.writeFileSync(proofPath, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ result: report.result, jobs: report.jobs.map(j => ({ id: j.id, status: j.status, notification: j.notification })), coverage: report.coverage }));
}
if (process.argv[2] === 'prepare') prepare();
else if (process.argv[2] === 'run') run().catch(error => { console.error(error); process.exitCode = 1; });
else { console.error('Usage: node scripts/build-manager-desk-sandbox.js prepare | run [TERMINAL]'); process.exitCode = 1; }
