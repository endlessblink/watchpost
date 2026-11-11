#!/usr/bin/env node
// Factory stage 0 proof: one task changed in the plan shows the same everywhere.
//
// Starts a private Watchpost from this checkout (own port, own HOME, so the live install and the live build
// manager are never touched) on a copy of a real plan file, changes one task through each write path, and reads
// it back from every view: the plan file itself, /api/master-plan, /api/tasks/list, /api/beads/list,
// /api/beads/ready, /api/beads/graph and the terminal board's own parser. Any disagreement fails the proof.
//
//   node scripts/factory-proof-one-truth.js [path/to/MASTER_PLAN.md] [--out docs/factory-proof/stage0-one-truth.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const repo = path.join(__dirname, '..');
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = outAt >= 0 ? args.splice(outAt, 2)[1] : null;
const source = args[0] || path.join(repo, 'MASTER_PLAN.md');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-one-truth-'));
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const plan = path.join(project, 'MASTER_PLAN.md');
    fs.copyFileSync(source, plan);
    // A fresh task with a lane and a dependency, added like any agent would, so the proof does not depend on
    // what happens to be in the copied plan.
    const port = 6100 + Math.floor(Math.random() * 800);
    const server = spawn(process.execPath, [path.join(repo, 'server.js')], {
        cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, PORT: String(port), MASTER_PLAN_PATH: plan, INVOCATION_ID: '' },
    });
    let log = '';
    server.stdout.on('data', d => { log += d; });
    server.stderr.on('data', d => { log += d; });
    const base = `http://127.0.0.1:${port}`;
    const q = `cwd=${encodeURIComponent(project)}`;
    const get = async p => (await fetch(`${base}${p}${p.includes('?') ? '&' : '?'}${q}`)).json();
    const post = async (p, body) => (await fetch(`${base}${p}?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: project, ...body }) })).json();
    const steps = [];
    try {
        for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/status`); break; } catch { await sleep(200); } }

        const first = await post('/api/task/add', { title: 'One-truth proof: prerequisite', priority: 'P2', lane: 'Proof lane' });
        const second = await post('/api/task/add', { title: 'One-truth proof: the task that moves', priority: 'P2', lane: 'Proof lane',
            description: `**Dependencies**: ${first.task.id}` });
        const id = second.task.id, dep = first.task.id;

        const { parseMasterPlanTasks } = await import(path.join(repo, 'tui/src/lib/masterplan-parser.js'));
        const statusWord = s => ({ planned: 'planned', open: 'planned', backlog: 'planned', todo: 'planned', in_progress: 'in_progress',
            'in-progress': 'in_progress', review: 'review', inreview: 'review', done: 'done', closed: 'done' }[String(s || '').toLowerCase().replace(/\s+/g, '_')] || String(s));

        const look = async () => {
            const text = fs.readFileSync(plan, 'utf8');
            const header = text.split('\n').find(l => new RegExp(`^###\\s+(~~)?${id}(~~)?:`).test(l)) || '';
            const fileStatus = /✅ DONE/.test(header) ? 'done' : /IN PROGRESS/.test(header) ? 'in_progress' : /REVIEW/.test(header) ? 'review' : 'planned';
            const tasks = (await get('/api/tasks/list?all=1')).tasks || await get('/api/tasks/list');
            const engine = (Array.isArray(tasks) ? tasks : tasks.tasks || []).find(t => t.id === id) || {};
            const beads = ((await get('/api/beads/list?status=' + (fileStatus === 'done' ? 'closed' : ''))).issues || []).find(t => t.id === id) || {};
            const ready = ((await get('/api/beads/ready')).issues || []).some(t => t.id === id);
            const graph = await get('/api/beads/graph');
            const node = (graph.nodes || []).find(n => n.id === id) || {};
            const links = (graph.links || []).filter(l => l.target === id).map(l => l.source);
            const mp = JSON.stringify(await get('/api/master-plan'));
            const tui = parseMasterPlanTasks(plan).find(t => t.id === id) || {};
            const depDone = (Array.isArray(tasks) ? tasks : tasks.tasks || []).find(t => t.id === dep)?.status === 'done';
            return {
                plan: { status: fileStatus, lane: /\*\*Lane\*\*: Proof lane/.test(text.slice(text.indexOf(header))) ? 'Proof lane' : '?', deps: [dep] },
                apiMasterPlan: { containsHeader: mp.includes(header.replace(/"/g, '\\"')) },
                engine: { status: engine.status, lane: engine.lane, deps: engine.dep_count },
                beadsList: { status: statusWord(beads.status), lane: beads.lane, deps: beads.dependency_count },
                beadsReady: { ready, expected: fileStatus === 'planned' && depDone },
                graph: { status: statusWord(node.status), lane: node.lane, deps: links },
                terminalBoard: { status: statusWord(tui.status), found: !!tui.id },
            };
        };
        const agree = v => {
            const problems = [];
            const s = v.plan.status;
            if (!v.apiMasterPlan.containsHeader) problems.push('/api/master-plan does not show the plan heading');
            if (v.engine.status !== s) problems.push(`engine status ${v.engine.status} != plan ${s}`);
            if (v.beadsList.status !== s) problems.push(`beads list status ${v.beadsList.status} != plan ${s}`);
            if (v.graph.status !== s) problems.push(`graph status ${v.graph.status} != plan ${s}`);
            if (v.terminalBoard.status !== s) problems.push(`terminal board status ${v.terminalBoard.status} != plan ${s}`);
            for (const [name, lane] of [['engine', v.engine.lane], ['beads list', v.beadsList.lane], ['graph', v.graph.lane]]) {
                if (lane !== v.plan.lane) problems.push(`${name} lane "${lane}" != plan "${v.plan.lane}"`);
            }
            if (v.engine.deps !== 1 || v.beadsList.deps !== 1 || JSON.stringify(v.graph.deps) !== JSON.stringify(v.plan.deps)) {
                problems.push(`dependencies differ: engine ${v.engine.deps}, beads ${v.beadsList.deps}, graph ${JSON.stringify(v.graph.deps)}`);
            }
            if (v.beadsReady.ready !== v.beadsReady.expected) problems.push(`ready list says ${v.beadsReady.ready}, plan implies ${v.beadsReady.expected}`);
            return problems;
        };
        const step = async (what, act) => {
            if (act) await act();
            await sleep(50);
            const views = await look();
            steps.push({ what, views, problems: agree(views) });
        };

        await step('new task added through the task API');
        await step('status changed through the plan route (/api/task/:id/status)', () => post(`/api/task/${id}/status`, { status: 'in-progress' }));
        await step('status changed through the engine route (/api/tasks/:id/close)', () => post(`/api/tasks/${id}/close`, {}));
        await step('status changed by editing the plan file by hand', () => {
            const text = fs.readFileSync(plan, 'utf8').replace(new RegExp(`^### ~~${id}~~: (.+?) \\(✅ DONE\\)$`, 'm'), `### ${id}: $1 (👀 REVIEW)`)
                .replace(new RegExp(`(### ${id}:[^\\n]*\\n(?:.*\\n)*?)\\*\\*Status\\*\\*: Done`), '$1**Status**: Review');
            fs.writeFileSync(plan, text);
            const t = new Date(Date.now() + 2000); fs.utimesSync(plan, t, t);
        });
        await step('prerequisite done and task back to planned: it must appear as ready', async () => {
            await post(`/api/task/${dep}/status`, { status: 'done' });
            await post(`/api/task/${id}/status`, { status: 'todo' });
        });
        await step('closed through the older close route (/api/beads/close/:id), which used the removed bd store', () => post(`/api/beads/close/${id}`, { reason: 'proof' }));
    } finally {
        server.kill('SIGTERM');
        await sleep(300);
    }
    const passed = steps.length === 6 && steps.every(s => s.problems.length === 0);
    const result = { proof: 'factory stage 0: one task changed in the plan shows the same everywhere', at: new Date().toISOString(),
        source: path.relative(repo, source) || source, checkout: repo, passed, steps };
    const text = JSON.stringify(result, null, 2);
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, text + '\n'); }
    for (const s of steps) console.log(`${s.problems.length ? 'FAIL' : 'ok  '} ${s.what}${s.problems.length ? ': ' + s.problems.join('; ') : ''}`);
    console.log(passed ? 'PASSED: every view agreed with the plan after every change' : 'FAILED');
    if (!passed && log) console.error(log.split('\n').filter(l => /error/i.test(l)).slice(-10).join('\n'));
    fs.rmSync(home, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(2); });
