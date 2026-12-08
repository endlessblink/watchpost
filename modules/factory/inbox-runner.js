'use strict';
// Factory inbox runner: takes requests from the inbox (any Watchpost, local or on the VPS, over HTTP) and puts each
// through the factory line on a project folder on this machine: idea -> plan (planner + judge) -> builders ->
// checker -> join -> (release only where allowed). It reports progress while it works, so a runner that dies loses
// the request to another runner after the stall limit, and it reports one plain result at the end.
//
// A runner names the projects it has here, so work for the Desk (which needs Noam's machine) waits in the queue until
// the runner on that machine is on, while work for projects present on the VPS runs there at any hour.
const path = require('path');
const { spawn } = require('child_process');

const CLI = path.resolve(__dirname, '../../bin/watchpost-factory');
const HEARTBEAT_MS = 10 * 60 * 1000;

class InboxClient {
    constructor({ url, key, fetchImpl = fetch }) { Object.assign(this, { url: String(url).replace(/\/+$/, ''), key, fetchImpl }); }
    async call(method, route, body) {
        const r = await this.fetchImpl(`${this.url}/api/factory/inbox${route}`, {
            method, headers: { Authorization: `Bearer ${this.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${method} ${route}: ${r.status} ${data.error || ''}`.trim());
        return data;
    }
    claim(projects) { return this.call('POST', '/claim', { projects }).then(d => d.request); }
    heartbeat(id, note, task) { return this.call('POST', `/${id}/heartbeat`, { note, task }); }
    finish(id, status, result, task) { return this.call('POST', `/${id}/finish`, { status, result, task }); }
}

// Run one factory command; resolves { code, out }.
function runCli(args, { cli = CLI, home, env = process.env, onSpawn } = {}) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [cli, ...args, ...(home ? ['--home', home] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        onSpawn?.(child);
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        child.on('error', e => resolve({ code: 127, out: e.message }));
        child.on('close', code => resolve({ code: code ?? 1, out: out.slice(-20000) }));
    });
}

const tail = (s, n = 600) => { s = String(s || '').trim(); return s.length > n ? '…' + s.slice(-n) : s; };

// The default work for one request: the whole factory line on the project folder. Returns { status, result, task }.
async function factoryWork(req, { dir, release = 'none', home, cli = CLI, note = async () => {} }) {
    const idea = await runCli(['idea', dir, req.words, '--ledger', req.id], { cli, home });
    if (idea.code !== 0) return { status: 'failed', result: `could not record the idea: ${tail(idea.out)}` };
    const ideaId = idea.out.trim().split('\n').pop().trim();
    await note(`recorded as ${ideaId}; planning`, ideaId);

    const think = await runCli(['think', dir, req.words, '--idea', ideaId], { cli, home });
    let plan = {};
    try { plan = JSON.parse(think.out.slice(think.out.indexOf('{'))); } catch { /* not JSON: an error */ }
    if (plan.result === 'unclear') return { status: 'needs-noam', result: `the request is not clear enough to build: ${tail((plan.reasons || []).join('; '))}`, task: ideaId };
    if (plan.result !== 'planned') return { status: 'failed', result: `planning ${plan.result || 'failed'}: ${tail((plan.reasons || []).join('; ') || think.out)}`, task: ideaId };
    const tasks = Object.values(plan.ids || {});
    await note(`planned ${tasks.length} task(s): ${tasks.join(', ')}; building`, ideaId);

    const run = await runCli(['run', dir, '--release', release], { cli, home });
    const state = ideaState({ dir, home, ideaId, tasks });
    if (state.questions.length) return { status: 'needs-noam', result: state.questions.map(q => q.question).join(' | ').slice(0, 2000), task: ideaId };
    if (state.done) {
        return release === 'none'
            ? { status: 'needs-noam', result: `built and passed every check (${tasks.join(', ')}); joined, not released. Release waits for your OK.`, task: ideaId }
            : { status: 'done', result: `live: ${tasks.join(', ')}`, task: ideaId };
    }
    return { status: 'failed', result: `the factory stopped before the end: ${tail(run.out)}`, task: ideaId };
}

// Where an idea stands: its tasks' status in the plan file and the factory's open questions about them.
function ideaState({ dir, home, ideaId, tasks }) {
    const { Store } = require('./store');
    const settings = require('./settings');
    const { Plan } = require('./plan');
    const { settings: s } = settings.load(dir);
    const store = new Store(home);
    try {
        const plan = new Plan(path.join(dir, s.plan), path.join(store.projectDir(s.name), 'plan-view.sqlite'));
        try {
            const statuses = tasks.map(t => plan.task(t)?.status);
            const mine = new Set([ideaId, ...tasks]);
            return {
                done: tasks.length > 0 && statuses.every(x => x === 'done' || x === 'review'),
                questions: store.openQuestions(s.name).filter(q => mine.has(q.task)),
            };
        } finally { plan.close(); }
    } finally { store.close(); }
}

// One request, start to end, with heartbeats while it runs.
async function handle(client, req, { projects, releases = {}, home, work = factoryWork, heartbeatMs = HEARTBEAT_MS, log = () => {} }) {
    const dir = projects[req.project];
    let last = `started on ${req.project}`, task = '';
    const beat = () => client.heartbeat(req.id, last, task).catch(e => log(`heartbeat ${req.id}: ${e.message}`));
    const timer = setInterval(beat, heartbeatMs);
    timer.unref?.();
    try {
        await beat();
        const out = await work(req, { dir, release: releases[req.project] || 'none', home, note: async (n, t) => { last = n; task = t || task; await beat(); } });
        await client.finish(req.id, out.status, out.result, out.task || task);
        log(`${req.id} ${req.project}: ${out.status} — ${out.result}`);
        return out;
    } catch (e) {
        log(`${req.id}: ${e.message}`);
        await client.finish(req.id, 'failed', `runner error: ${e.message}`, task).catch(() => {});
        return { status: 'failed', result: e.message };
    } finally { clearInterval(timer); }
}

// The loop: claim, work, repeat; sleep when the queue is empty or the inbox is unreachable.
async function runLoop({ client, projects, releases, home, work, once = false, idleMs = 60000, log = console.log, stop = () => false }) {
    const names = Object.keys(projects);
    if (!names.length) throw new Error('a runner needs at least one --project NAME=DIR');
    const done = [];
    while (!stop()) {
        let req = null;
        try { req = await client.claim(names); } catch (e) { log(`inbox not reachable: ${e.message}`); }
        if (req) done.push(await handle(client, req, { projects, releases, home, work, log }));
        if (once) return done;
        if (!req) await new Promise(r => setTimeout(r, idleMs));
    }
    return done;
}

module.exports = { InboxClient, runCli, factoryWork, ideaState, handle, runLoop };
