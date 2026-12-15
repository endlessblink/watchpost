// Shared set-up for the reliable-claiming acceptance tests (Noam 15.12.2026): a database-mode project, a markdown-mode
// project (a copy of TermFleet's real plan), plan-db, wp-task and Watchpost's claim routes on a free port.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const express = require('express');
// Absent on the code before this change: the routes then simply do not exist (404), so each test fails on its own claim.
let taskClaims = null;
try { taskClaims = require('../../modules/task-claims'); } catch { /* old code */ }
const planDbWrite = require('../../modules/plan-db-write');

const REPO = path.join(__dirname, '..', '..');
const PLAN_DB = path.join(REPO, 'bin', 'plan-db');
const PLAN_MD = path.join(REPO, 'bin', 'plan-md');
const WP_TASK = path.join(REPO, 'bin', 'wp-task');
const TERMFLEET_PLAN = path.join(__dirname, '..', 'fixtures', 'claims', 'termfleet-MASTER_PLAN.md');

const baseEnv = () => ({ ...process.env, PLAN_DB_LEASE_SECONDS: '', PLAN_DB_STALE_HOURS: '', PLAN_MD_PATH: PLAN_MD,
    PLAN_DB_PATH: PLAN_DB, WP_AGENT_ID: '', CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '' });

function parse(out) {
    const last = String(out || '').trim().split('\n').pop();
    try { return JSON.parse(out); } catch { try { return JSON.parse(last); } catch { return null; } }
}

function pdbSync(root, args, env = {}) {
    const r = spawnSync('python3', [PLAN_DB, '--cwd', root, ...args], { encoding: 'utf8', env: { ...baseEnv(), ...env } });
    return { code: r.status, json: parse(r.stdout), out: r.stdout, err: r.stderr };
}

function run(cmd, args, env = {}, { killAfterMs } = {}) {
    return new Promise(resolve => {
        const p = spawn(cmd, args, { env: { ...baseEnv(), ...env } });
        let out = '', err = '';
        p.stdout.on('data', d => { out += d; });
        p.stderr.on('data', d => { err += d; });
        if (killAfterMs !== undefined) setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } }, killAfterMs);
        p.on('close', (code, signal) => resolve({ code, signal, json: parse(out), out, err }));
    });
}
const pdb = (root, args, env, opts) => run('python3', [PLAN_DB, '--cwd', root, ...args], env, opts);

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// Database mode, n open tasks T-001..T-00n.
function dbProject(n = 10) {
    const root = tmp('claims-db-');
    fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), '# plan\n');
    if (pdbSync(root, ['init']).code !== 0) throw new Error('init failed');
    // one write for all tasks: faster than n plan-db calls
    const py = `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
for i in range(1, int(sys.argv[2]) + 1):
    c.execute("insert into tasks (id, title, status, priority, lane, created_at, updated_at) values (?, ?, 'open', 'normal', 'general', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')", ("T-%03d" % i, "task %d" % i))
c.commit()`;
    const r = spawnSync('python3', ['-', path.join(root, '.watchpost', 'db.sqlite'), String(n)], { input: py, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return root;
}

// Markdown mode: a git-less folder with a copy of TermFleet's plan (no database mode).
function mdProject() {
    const root = tmp('claims-md-');
    fs.copyFileSync(TERMFLEET_PLAN, path.join(root, 'MASTER_PLAN.md'));
    return root;
}

// The tasks `next` may offer in a fresh markdown project, worked out independently from the plan.
function mdFreeIds(root) {
    const r = spawnSync('node', [PLAN_MD, 'tasks', path.join(root, 'MASTER_PLAN.md')], { encoding: 'utf8' });
    const tasks = JSON.parse(r.stdout);
    const byId = new Map(tasks.map(t => [t.id, t]));
    return tasks.filter(t => t.status === 'planned' && t.deps.every(d => byId.get(d) && byId.get(d).status === 'done')).map(t => t.id);
}

function planStatus(root, id) {
    const r = spawnSync('node', [PLAN_MD, 'tasks', path.join(root, 'MASTER_PLAN.md')], { encoding: 'utf8' });
    return (JSON.parse(r.stdout).find(t => t.id === id) || {}).status;
}

// Watchpost's claim routes and the few routes wp-task reads, for one project named "proj".
async function startApi(root) {
    const app = express();
    app.use(express.json());
    app.get('/api/projects', (req, res) => res.json({ projects: [{ name: 'proj', root, masterPlan: path.join(root, 'MASTER_PLAN.md') }] }));
    app.get('/api/master-plan', (req, res) => res.json({ content: fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8') }));
    app.get('/api/task/by-key', (req, res) => res.status(404).json({ error: 'not found' }));
    if (taskClaims) taskClaims.mountClaimRoutes(app, { rootFor: () => root, who: () => null, env: baseEnv() });
    app.post('/api/task/:id/status', (req, res) => {
        if (!taskClaims) return res.json(planDbWrite.setStatus(root, req.params.id, req.body.status, req.body.why, baseEnv(), req.body.agent));
        const c = taskClaims.checkStatus(root, req.params.id, req.body.status, req, () => null, { writePlan: true, env: baseEnv() });
        if (!c.ok) return res.status(c.status).json(c.body);
        res.json({ success: true, ...c.result, status: planDbWrite.TO_BOARD[c.result.status] || req.body.status });
    });
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

async function http(url, method, p, body) {
    try {
        const res = await fetch(url + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, json: await res.json().catch(() => null) };
    } catch (e) { return { status: 0, json: null, error: e.message }; }
}

function wpTask(url, args, env = {}) {
    const home = env.WP_TASK_HOME;
    return run('node', [WP_TASK, ...args, '--json'], { WATCHPOST_URL: url, WP_TASK_HOME: home, WATCHPOST_WRITE_KEY: 'test', ...env });
}

function holdersOf(root) { return (pdbSync(root, ['holders', '--json']).json || {}).holders || []; }

module.exports = { REPO, PLAN_DB, PLAN_MD, WP_TASK, pdb, pdbSync, run, dbProject, mdProject, mdFreeIds, planStatus, startApi, http,
    wpTask, holdersOf, tmp };
