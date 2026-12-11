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
    constructor({ url, key, fetchImpl = fetch, version = require('./inbox').codeVersion() }) { Object.assign(this, { url: String(url).replace(/\/+$/, ''), key, fetchImpl, version }); }
    async call(method, route, body) {
        const r = await this.fetchImpl(`${this.url}/api/factory/inbox${route}`, {
            method, headers: { Authorization: `Bearer ${this.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${method} ${route}: ${r.status} ${data.error || ''}`.trim());
        return data;
    }
    claim(projects) { return this.call('POST', '/claim', { projects, version: this.version }).then(d => d.request); }
    heartbeat(id, note, task, lease) { return this.call('POST', `/${id}/heartbeat`, { note, task, lease }); }
    finish(id, status, result, task, decision, lease) { return this.call('POST', `/${id}/finish`, { status, result, task, lease, ...(decision ? { decision } : {}) }); }
    waiting() { return this.call('GET', '?status=needs-noam&limit=100').then(d => d.requests || []); }
    answer(id, value, label, card) { return this.call('POST', `/${id}/answer`, { value, label, card }); }
}

// The phone side: TermFleet's decision cards (termcontrol bridge, localhost only, factory key).
class TermFleetCards {
    constructor({ url = 'http://127.0.0.1:7810', key, fetchImpl = fetch }) { Object.assign(this, { url: url.replace(/\/+$/, ''), key, fetchImpl }); }
    async call(method, route, body) {
        const r = await this.fetchImpl(`${this.url}/api/factory/decisions${route}`, {
            method, headers: { 'x-termfleet-factory-key': this.key, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`TermFleet ${method} ${route}: ${r.status} ${data.error || ''}`.trim());
        return data;
    }
    post(card) { return this.call('POST', '', card); }
    get(id) { return this.call('GET', `/${encodeURIComponent(id)}`); }
}

// What Noam sees for each kind of stop (Hebrew, his language). "Send to the project's agent" hands the work to the
// project's agent in TermFleet; "write my own" sends his words back into the factory as a new attempt.
function cardFor(req) {
    const kind = req.decision?.kind || 'question';
    const route = { value: `route:${req.project}`, label: 'העבר לסוכן של הפרויקט' };
    const yesNo = (yes, no) => [{ value: 'approve', label: yes }, { value: 'reject', label: no }];
    const options = kind === 'release' ? [...yesNo('שחרר לאוויר', 'לא עכשיו'), route]
        : kind === 'symptom' ? [...yesNo('כן, זה מה שאני רואה', 'לא, זה משהו אחר'), route]
        : kind === 'owner' ? [...yesNo('כן, שזה יהיה שלו', 'לא'), route]
        : kind === 'reconnect' ? yesNo('כן, לחבר כשער', 'עוד לא')
        : kind === 'mode' ? yesNo('כן, להעביר', 'לא')
        : kind === 'handed-back' ? [route, { value: 'drop', label: 'בטל' }]
        : [{ value: 'retry', label: 'נסה שוב' }, route, { value: 'drop', label: 'בטל' }];
    const head = { release: 'מוכן לשחרור', stuck: 'נתקע', symptom: 'זה מה שאתה רואה?', owner: 'מי אחראי?', 'handed-back': 'הוחזר אליך', reconnect: 'לחבר את המפעל כשער?', mode: 'להזיז את מתג המפעל?' }[kind] || 'צריך החלטה';
    return {
        id: req.id, title: `${req.project}: ${head} (${req.id})`.slice(0, 80),
        text: `${String(req.words).slice(0, 500)}\n\n${String(req.result).slice(0, 650)}`.slice(0, 1200),
        options, recommended: 0,
    };
}

// One pass: every request waiting for Noam gets its card (same id = same card), and every answered card goes back
// to the inbox. Returns the ids answered in this pass.
async function syncDecisions({ client, cards, log = () => {} }) {
    const answered = [];
    for (const req of await client.waiting()) {
        try {
            await cards.post(cardFor(req));
            const c = await cards.get(req.id);
            if (c.state === 'answered' && c.answer) {
                const value = c.answer.value === 'own' ? 'own' : c.answer.value;
                await client.answer(req.id, value, c.answer.label, c.id || req.id);
                answered.push(req.id);
                log(`${req.id}: Noam answered ${value}`);
            }
        } catch (e) { log(`decision ${req.id}: ${e.message}`); }
    }
    return answered;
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
    // The release step asks the hub right before going live whether this lease still holds (stage 1, 09.12).
    const releaseEnv = { ...process.env, FACTORY_REQUEST: req.id, FACTORY_LEASE: String(req.lease || '') };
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

    const run = await runCli(['run', dir, '--release', release], { cli, home, env: releaseEnv });
    const state = ideaState({ dir, home, ideaId, tasks });
    if (state.questions.length) return { status: 'needs-noam', result: state.questions.map(q => q.question).join(' | ').slice(0, 2000), task: ideaId };
    if (state.done) {
        return release === 'none'
            ? { status: 'needs-noam', result: `built and passed every check (${tasks.join(', ')}); joined, not released. Release waits for your OK.`, task: ideaId, decision: { kind: 'release' } }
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

// A request that comes back with Noam's answer: act on the answer instead of starting over.
//   approve      -> the project's own release command (onApprove[project], run in the project folder, with
//                   FACTORY_REQUEST, FACTORY_LEASE, FACTORY_TASK and FACTORY_APPROVAL set); none configured = ask again, plainly
//   route:NAME   -> hand it to that agent in TermFleet (termfleet-team send NAME "...")
//   retry / own  -> the whole factory line again, with his words added
async function answerWork(req, opts) {
    const a = req.answer || {};
    const run = (cmd, args, env) => new Promise(resolve => {
        const child = spawn(cmd, args, { cwd: opts.dir, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
        child.on('error', e => resolve({ code: 127, out: e.message }));
        child.on('close', code => resolve({ code: code ?? 1, out }));
    });
    if (a.value === 'approve') {
        const cmd = opts.onApprove?.[req.project];
        if (!cmd) return { status: 'needs-noam', result: 'Approved, but no release step is set for this project on the runner (--on-approve). Nothing released.', task: req.task, decision: { kind: 'question' } };
        await opts.note?.('releasing with Noam\'s approval', req.task);
        // FACTORY_APPROVAL names Noam's answer itself (request, who, when, and the card id when TermFleet gave one),
        // so a release script can record exactly which approval it acted on.
        const approval = [req.id, a.by || 'noam', a.at || '', a.card || ''].filter(Boolean).join(':');
        const r = await run('sh', ['-c', cmd], { FACTORY_REQUEST: req.id, FACTORY_LEASE: String(req.lease || ''), FACTORY_TASK: req.task || '', FACTORY_APPROVAL: approval });
        return r.code === 0 ? { status: 'done', result: `released with Noam's approval: ${tail(r.out, 300)}`, task: req.task }
            : { status: 'needs-noam', result: `release failed: ${tail(r.out)}`, task: req.task, decision: { kind: 'stuck' } };
    }
    if (a.value.startsWith('route:')) {
        const to = a.value.slice(6);
        const text = `[From the AI factory, ${req.id}] ${req.words}\n\nWhere it stands: ${req.result}\nNoam sent this to you. When you finish, report it to the factory inbox (${req.id}).`;
        const r = await run(opts.teamCli || 'termfleet-team', ['send', to, text, '--no-req', 'routed from the factory by Noam'], {});
        return r.code === 0 ? { status: 'done', result: `sent to ${to} in TermFleet`, task: req.task }
            : { status: 'needs-noam', result: `could not send to ${to}: ${tail(r.out)}`, task: req.task, decision: { kind: 'stuck' } };
    }
    const words = `${req.words}\n\nNoam's answer after the last attempt: ${a.label || a.value}`;
    return (opts.work || factoryWork)({ ...req, words, answer: null }, opts);
}

// One request, start to end, with heartbeats while it runs.
async function handle(client, req, { projects, releases = {}, onApprove = {}, teamCli, home, work = factoryWork, heartbeatMs = HEARTBEAT_MS, log = () => {} }) {
    const dir = projects[req.project];
    let last = `started on ${req.project}`, task = '';
    const beat = () => client.heartbeat(req.id, last, task, req.lease).catch(e => log(`heartbeat ${req.id}: ${e.message}`));
    const timer = setInterval(beat, heartbeatMs);
    timer.unref?.();
    try {
        await beat();
        const opts = { dir, release: releases[req.project] || 'none', home, onApprove, teamCli, work, note: async (n, t) => { last = n; task = t || task; await beat(); } };
        const out = req.answer ? await answerWork(req, opts) : await work(req, opts);
        await client.finish(req.id, out.status, out.result, out.task || task, out.decision, req.lease);
        log(`${req.id} ${req.project}: ${out.status} — ${out.result}`);
        return out;
    } catch (e) {
        log(`${req.id}: ${e.message}`);
        await client.finish(req.id, 'failed', `runner error: ${e.message}`, task, null, req.lease).catch(() => {});
        return { status: 'failed', result: e.message };
    } finally { clearInterval(timer); }
}

// The loop: claim, work, repeat; sleep when the queue is empty or the inbox is unreachable.
async function runLoop({ client, projects, releases, onApprove, teamCli, cards = null, home, work, once = false, idleMs = 60000, log = console.log, stop = () => false }) {
    const names = Object.keys(projects);
    if (!names.length) throw new Error('a runner needs at least one --project NAME=DIR');
    const done = [];
    while (!stop()) {
        if (cards) await syncDecisions({ client, cards, log }).catch(e => log(`decisions: ${e.message}`));
        let req = null;
        try { req = await client.claim(names); } catch (e) { log(`inbox not reachable: ${e.message}`); }
        if (req) done.push(await handle(client, req, { projects, releases, onApprove, teamCli, home, work, log }));
        if (once) return done;
        if (!req) await new Promise(r => setTimeout(r, idleMs));
    }
    return done;
}

module.exports = { InboxClient, TermFleetCards, cardFor, syncDecisions, runCli, factoryWork, answerWork, ideaState, handle, runLoop };
