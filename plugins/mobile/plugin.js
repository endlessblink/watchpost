'use strict';
// Mobile plugin: the API the phone (TermFleet's optional Watchpost plugin) uses. Base: /api/plugins/mobile/v1.
// Read: today, projects, tasks, factory, decisions, events. Write: task actions and decision answers, both
// through Watchpost's own API so the same rules apply. Auth: paired device token (Authorization: Bearer).
const fs = require('fs');
const path = require('path');
const { Devices } = require('./devices');
const { History, DAY_MS } = require('./history');
const { changesToday, auditDefaults, auditSummary, auditFindings, buildEvents } = require('./today');
const { mountTermfleetRoutes } = require('./termfleet-api');
const SHARED = new WeakMap(); // ctx -> state shared by mount and mountRoot

const STATUSES = ['todo', 'in-progress', 'paused', 'review', 'done'];
const ACTIONS = ['approve', 'reject', 'status', 'comment'];
const CACHE_MS = 30000;
const isReview = s => /review/i.test(String(s || ''));
const isOpen = s => !/^(done|dropped|closed)$/i.test(String(s || ''));

function answersFor(q) {
    if (q.kind === 'design' && q.picks > 0) return [...Array(q.picks)].map((_, i) => `pick:${i + 1}`).concat('later');
    if (q.stop || /^undone/.test(String(q.kind))) return ['seen', 'later'];
    return ['yes', 'no', 'later'];
}

function mount(router, ctx) {
    const devices = new Devices(ctx.dataDir, { now: ctx.now });
    const now = () => (ctx.now ? ctx.now() : Date.now());
    const actionLog = path.join(ctx.dataDir, 'actions.jsonl');
    const record = (device, what) => fs.appendFileSync(actionLog, JSON.stringify({ at: new Date(now()).toISOString(), device: device.name, deviceId: device.id, ...what }) + '\n');
    const history = new History(ctx.dataDir, { now });
    let cache = null;

    const visibleProjects = () => ctx.projects().filter(p => !p.archived);
    async function allTasks() {
        if (cache && now() - cache.at < CACHE_MS) return cache.data;
        const data = {}; const errors = {};
        for (const p of visibleProjects()) {
            try { data[p.name] = await ctx.tasks.list(p.name); history.observe(p.name, data[p.name]); } catch (e) { errors[p.name] = e.message; }
        }
        cache = { at: now(), data: { tasks: data, errors } };
        return cache.data;
    }
    async function openQuestions() {
        try {
            const board = await ctx.factory.board();
            return (board.projects || []).flatMap(p => (p.waiting || []).map(q => ({ ...q, project: p.project, answers: answersFor(q) })));
        } catch { return []; }
    }
    function reviewsOf(tasks) {
        return Object.entries(tasks).flatMap(([project, list]) => (list || []).filter(x => isReview(x.status))
            .map(x => ({ project, id: x.id, title: x.title, updatedAt: x.updated_at || null })));
    }
    async function today() {
        const { tasks, errors } = await allTasks();
        const audit = auditDefaults(ctx.projects(), ctx.options);
        return {
            at: new Date(now()).toISOString(),
            projects: changesToday(history.recent(now() - DAY_MS), tasks),
            audit: { project: audit.project, summary: auditSummary(ctx.readText, audit.summaryFile), newFindings: auditFindings(audit.root, audit.keyPrefix, now()) },
            errors,
        };
    }

    SHARED.set(ctx, { devices, history, allTasks, openQuestions, now, auditFile: () => auditDefaults(ctx.projects(), ctx.options).summaryFile });

    // Look every few minutes so changes are recorded even while no phone is asking (0 turns it off).
    const everyMin = Number(ctx.options.watchEveryMin ?? 5);
    if (everyMin > 0) {
        const timer = setInterval(() => { cache = null; allTasks().catch(e => ctx.log.warn('look failed:', e.message)); }, everyMin * 60000);
        timer.unref?.();
        setTimeout(() => allTasks().catch(() => {}), 15000).unref?.();
    }

    ctx.acceptWriter?.(token => (devices.check(token) || {}).name || null);

    // Pairing is the only route without a token.
    router.post('/v1/pair', (req, res) => {
        const r = devices.pair(req.body?.code, req.body?.deviceName);
        if (r.error) return res.status(r.status).json({ error: r.error });
        ctx.log.info(`paired device ${r.device.name} (${r.device.id})`);
        res.json(r);
    });

    router.use('/v1', (req, res, next) => {
        const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
        const device = m && devices.check(m[1].trim());
        if (!device) return res.status(401).json({ error: 'pair this device first' });
        req.device = device;
        res.set('Cache-Control', 'no-store');
        next();
    });

    router.get('/v1/me', (req, res) => res.json({ device: req.device, plugin: 'mobile', api: 1 }));
    router.get('/v1/devices', (_req, res) => res.json({ devices: devices.list() }));
    router.delete('/v1/devices/:id', (req, res) => {
        const ok = devices.revoke(req.params.id);
        if (ok) record(req.device, { action: 'revoke-device', target: req.params.id });
        res.status(ok ? 200 : 404).json({ ok });
    });

    router.get('/v1/today', async (_req, res, next) => { try { res.json(await today()); } catch (e) { next(e); } });

    router.get('/v1/projects', async (_req, res, next) => {
        try {
            const { tasks, errors } = await allTasks();
            const questions = await openQuestions();
            res.json({ projects: visibleProjects().map(p => ({
                name: p.name,
                open: (tasks[p.name] || []).filter(x => isOpen(x.status)).length,
                review: (tasks[p.name] || []).filter(x => isReview(x.status)).length,
                decisions: questions.filter(q => q.project === p.name).length,
                error: errors[p.name] || null,
            })) });
        } catch (e) { next(e); }
    });

    router.get('/v1/projects/:project/tasks', async (req, res, next) => {
        try {
            if (!visibleProjects().some(p => p.name === req.params.project)) return res.status(404).json({ error: 'no such project' });
            let list = await ctx.tasks.list(req.params.project);
            if (req.query.status) list = list.filter(x => String(x.status) === String(req.query.status));
            else if (req.query.all !== '1') list = list.filter(x => isOpen(x.status));
            res.json({ project: req.params.project, tasks: list.map(x => ({ id: x.id, title: x.title, status: x.status, priority: x.priority || null,
                lane: x.lane || null, updatedAt: x.updated_at || null, note: x.audit_note || null })) });
        } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
    });

    router.post('/v1/tasks/:id/action', async (req, res) => {
        const { project, action, value } = req.body || {};
        const text = String(req.body?.text || '').trim().slice(0, 2000);
        const id = req.params.id;
        if (!visibleProjects().some(p => p.name === project)) return res.status(400).json({ error: 'project is required' });
        if (!ACTIONS.includes(action)) return res.status(400).json({ error: `action must be one of ${ACTIONS.join(', ')}` });
        if (action === 'status' && !STATUSES.includes(value)) return res.status(400).json({ error: `value must be one of ${STATUSES.join(', ')}` });
        if (action === 'comment' && !text) return res.status(400).json({ error: 'text is required' });
        const by = `phone (${req.device.name})`;
        try {
            let result = {};
            if (action === 'approve') result = await ctx.tasks.setStatus(project, id, 'done', `Approved by Noam from ${by}${text ? ': ' + text : ''}`);
            if (action === 'reject') result = await ctx.tasks.setStatus(project, id, 'todo', `Rejected by Noam from ${by}${text ? ': ' + text : ''}`);
            if (action === 'status') result = await ctx.tasks.setStatus(project, id, value, `Status set by Noam from ${by}${text ? ': ' + text : ''}`);
            if (text && action !== 'status') result.comment = ctx.tasks.comment(project, id, `[${action} from ${by}] ${text}`);
            cache = null;
            record(req.device, { action, project, task: id, value: value || null, text: text || null });
            res.json({ ok: true, ...result });
        } catch (e) {
            res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message, code: e.code || null });
        }
    });

    router.get('/v1/factory', async (_req, res) => {
        try {
            const [floor, board] = await Promise.all([ctx.factory.floor(), ctx.factory.board()]);
            res.json({ floor, numbers: board.numbers || null,
                projects: (board.projects || []).map(p => ({ project: p.project, live: p.live, building: p.building.length, checking: p.checking.length,
                    waiting: p.waiting.length, doneToday: p.done.length, spentToday: p.spentToday })) });
        } catch (e) { res.status(502).json({ error: e.message }); }
    });

    router.get('/v1/decisions', async (_req, res) => res.json({ decisions: await openQuestions() }));

    router.post('/v1/decisions/:id/answer', async (req, res) => {
        const answer = String(req.body?.answer || '').trim().toLowerCase();
        const q = (await openQuestions()).find(x => String(x.id) === String(req.params.id));
        if (!q) return res.status(404).json({ error: 'no such open decision (maybe already answered)' });
        if (!q.answers.includes(answer)) return res.status(400).json({ error: `answer must be one of ${q.answers.join(', ')}` });
        try {
            await ctx.factory.answer(q.id, answer);
            record(req.device, { action: 'answer', decision: q.id, project: q.project, task: q.task, answer });
            res.json({ ok: true });
        } catch (e) { res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message }); }
    });

    router.get('/v1/events', async (req, res, next) => {
        try {
            const t = await today();
            const { tasks } = await allTasks();
            let events = buildEvents({ now: now(), options: ctx.options, today: t, questions: await openQuestions(), reviews: reviewsOf(tasks) });
            const since = Date.parse(req.query.since || '');
            if (Number.isFinite(since)) events = events.filter(e => !e.at || Date.parse(e.at) > since);
            res.json({ at: new Date(now()).toISOString(), events });
        } catch (e) { next(e); }
    });
}

// TermFleet's fixed paths (termfleet-api.js); mount() runs first and leaves the shared state.
function mountRoot(router, ctx) {
    const shared = SHARED.get(ctx);
    if (!shared) throw new Error('mobile: mount() must run before mountRoot()');
    const audit = () => {
        const r = ctx.readText(shared.auditFile() || '');
        if (!r) return null;
        const num = k => { const m = new RegExp(`\\b${k}\\b\\s*[:=]\\s*(\\d+)`, 'i').exec(r.text); return m ? Number(m[1]) : 0; };
        return { at: r.mtime, summary: (r.text.split('\n').map(x => x.trim()).find(Boolean) || '').slice(0, 500),
            closed: num('closed'), stuck: num('stuck'), created: num('created'), problems: num('problems') };
    };
    mountTermfleetRoutes(router, {
        home: ctx.factoryHome,
        listProjects: () => ctx.projects().filter(p => !p.archived),
        engineForProject: name => ctx.tasks.engine(name),
        writeKeys: Array.isArray(ctx.options.writeKeys) ? ctx.options.writeKeys : ['termfleet'],
        otherWriter: token => (shared.devices.check(token) || {}).name || null,
        auditFallback: audit,
    });
}

function health(ctx) {
    return { ok: true, devices: new Devices(ctx.dataDir).list().length };
}

module.exports = { name: 'mobile', version: '1.1.0', mount, mountRoot, health, answersFor };
