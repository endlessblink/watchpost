'use strict';
// TermFleet's Watchpost plugin contract (TermFleet spec 09.12.2026): fixed top-level paths, mounted by the mobile
// plugin's mountRoot. Same data as /api/plugins/mobile/v1, in the shapes TermFleet's plugin was built against.
// Reads are open (Watchpost is only on localhost / Tailscale). Writes need "Authorization: Bearer <key>" unless the
// call is made on this machine directly: a paired phone token, or a factory key named in options.writeKeys
// (default ["termfleet"]), so no other agent key can answer in Noam's name.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATUSES = [
    { value: 'todo', label: 'לביצוע', open: true },
    { value: 'in-progress', label: 'בעבודה', open: true },
    { value: 'paused', label: 'מושהה', open: true },
    { value: 'review', label: 'מחכה לבדיקה שלך', open: true },
    { value: 'done', label: 'הושלם', open: false },
];
const DONE = /^(done|dropped|closed)$/i;
const LABEL = { yes: 'כן', no: 'לא', later: 'אחר כך', seen: 'ראיתי' };
const DAY_MS = 86400000;

function isLocal(req) {
    const a = String(req.socket?.remoteAddress || '');
    const loop = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
    // Tailscale Serve and other proxies connect from localhost too; their headers mark the call as not local.
    return loop && !req.get('x-forwarded-for') && !req.get('tailscale-user-login') && !req.get('forwarded');
}

function auditOf(readText, file) {
    const r = file && readText(file);
    if (!r) return null;
    const text = r.text;
    const num = k => { const m = new RegExp(`\\b${k}\\b\\s*[:=]\\s*(\\d+)`, 'i').exec(text); return m ? Number(m[1]) : null; };
    return { at: r.mtime, summary: (text.split('\n').map(s => s.trim()).find(Boolean) || '').slice(0, 500),
        closed: num('closed'), stuck: num('stuck'), created: num('created'), problems: num('problems') };
}

function mountCompat(root, ctx, shared) {
    const { devices, history, allTasks, openQuestions, now } = shared;
    const commentsFile = path.join(ctx.dataDir, 'comments.jsonl');
    const writeKeys = Array.isArray(ctx.options.writeKeys) ? ctx.options.writeKeys : ['termfleet'];
    const record = (by, what) => fs.appendFileSync(path.join(ctx.dataDir, 'actions.jsonl'), JSON.stringify({ at: new Date(now()).toISOString(), device: by, via: 'termfleet-api', ...what }) + '\n');

    // Who is writing, or null (then 401).
    function writer(req) {
        const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
        if (m) {
            const token = m[1].trim();
            const device = devices.check(token);
            if (device) return device.name;
            const key = ctx.factoryStore.keyName(token);
            if (key && writeKeys.includes(key.name)) return key.name;
            return null;
        }
        return isLocal(req) ? 'local' : null;
    }
    const needWriter = (req, res) => {
        const by = writer(req);
        if (!by) res.status(401).json({ error: 'a key is needed: Authorization: Bearer <WATCHPOST_KEY>' });
        return by;
    };
    const projectOk = name => ctx.projects().some(p => p.name === name && !p.archived);
    const titleOf = (tasks, project, id) => ((tasks[project] || []).find(t => t.id === id) || {}).title || id;

    // ---- decisions: factory questions + inbox requests waiting for Noam (approvals are minted from taps, never pending)
    async function pendingDecisions() {
        const out = [];
        let requests = [];
        try { requests = ctx.factoryStore.needsNoam(); } catch { requests = []; }
        const reqIds = new Set(requests.map(r => r.id));
        for (const q of await openQuestions()) {
            if (q.kind === 'request' && reqIds.has(q.task)) continue; // shown once, as the inbox request
            const options = q.answers.map(a => a.startsWith('pick:') ? { value: a, label: `אפשרות ${a.slice(5)}` }
                : { value: a === 'yes' || a === 'seen' ? 'approve' : a === 'no' ? 'reject' : a, label: LABEL[a] || a });
            out.push({ id: `q:${q.id}`, source: 'factory_question', project: q.project, task_id: q.task || null, title: q.title || q.task || q.kind,
                body: q.question, options, created_at: q.at || null });
        }
        for (const r of requests) {
            out.push({ id: `inbox:${r.id}`, source: 'inbox', project: r.project, task_id: r.task || r.id, title: `${r.id}: ${String(r.words || '').split('\n')[0].slice(0, 80)}`,
                body: r.result || r.words || '', options: [{ value: 'approve', label: 'אשר' }, { value: 'reject', label: 'דחה' }, { value: 'retry', label: 'נסה שוב' }, { value: 'later', label: 'אחר כך' }],
                created_at: r.finished_at || r.created_at || null });
        }
        return out.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    }

    root.get('/api/decisions', async (req, res, next) => {
        try {
            const state = String(req.query.state || 'pending');
            if (state !== 'pending') return res.status(400).json({ error: 'state: only pending is listed' });
            const decisions = await pendingDecisions();
            res.set('Cache-Control', 'no-store').json({ decisions, pending: decisions.length });
        } catch (e) { next(e); }
    });

    root.post('/api/decisions/:id/answer', async (req, res) => {
        const by = needWriter(req, res); if (!by) return;
        const id = String(req.params.id);
        const value = String(req.body?.value || '').trim();
        const text = String(req.body?.text || '').trim().slice(0, 2000);
        if (!/^(approve|reject|later|comment|retry|pick:[1-9])$/.test(value)) return res.status(400).json({ error: 'value: approve, reject, pick:N, later or comment' });
        if (value === 'comment' && !text) return res.status(400).json({ error: 'text is required for a comment' });
        try {
            if (id.startsWith('q:')) {
                const q = ctx.factoryStore.question(id.slice(2));
                if (!q) return res.status(404).json({ error: 'no such decision' });
                if (q.status !== 'open') return res.status(409).json({ error: 'already answered', state: 'answered', answer: q.answer, answered_at: q.answered_at });
                const open = (await openQuestions()).find(x => String(x.id) === String(q.id));
                const allowed = open ? open.answers : ['yes', 'no', 'later'];
                if (value === 'later') return res.json({ ok: true, state: 'pending' });
                if (value === 'comment') {
                    appendComment({ project: q.project, task: q.task || id, text, by });
                    return res.json({ ok: true, state: 'pending' });
                }
                const answer = value === 'approve' ? (allowed.includes('seen') ? 'seen' : 'yes') : value === 'reject' ? 'no' : value;
                if (!allowed.includes(answer)) return res.status(400).json({ error: `this decision takes: ${allowed.join(', ')}` });
                await ctx.factory.answer(q.id, answer);
                record(by, { action: 'answer', decision: id, project: q.project, task: q.task, answer, text: text || null });
                return res.json({ ok: true, state: 'answered' });
            }
            if (id.startsWith('inbox:')) {
                const r = ctx.factoryStore.request(id.slice(6));
                if (!r) return res.status(404).json({ error: 'no such decision' });
                if (r.status !== 'needs-noam') return res.status(409).json({ error: 'already answered', state: 'answered', answer: r.answer || null, status: r.status });
                if (value === 'later') return res.json({ ok: true, state: 'pending' });
                if (/^pick:/.test(value)) return res.status(400).json({ error: 'this decision takes: approve, reject, retry, later, comment' });
                const v = value === 'comment' ? 'own' : value;
                ctx.factoryStore.answerRequest(r.id, { value: v, label: text || v }, `noam (Watchpost phone plugin, via ${by})`);
                record(by, { action: 'answer', decision: id, project: r.project, answer: v, text: text || null });
                return res.json({ ok: true, state: 'answered' });
            }
            return res.status(404).json({ error: 'no such decision' });
        } catch (e) { res.status(e.code >= 400 && e.code < 500 ? e.code : e.status && e.status < 500 ? e.status : 502).json({ error: e.message }); }
    });

    // ---- comments (kept by the plugin; also copied to the board's own comments when the project has them)
    function readComments() {
        try { return fs.readFileSync(commentsFile, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
    }
    function appendComment({ project, task, text, by }) {
        const c = { id: crypto.randomBytes(6).toString('hex'), project, task, text, by, at: new Date(now()).toISOString() };
        fs.appendFileSync(commentsFile, JSON.stringify(c) + '\n');
        try { ctx.tasks.comment(project, task, `[${by}] ${text}`); } catch { /* the plugin copy stands */ }
        return c;
    }
    root.post('/api/task/:id/comment', (req, res) => {
        const by = needWriter(req, res); if (!by) return;
        const project = String(req.query.project || req.body?.project || '');
        const text = String(req.body?.text || '').trim().slice(0, 2000);
        if (!projectOk(project)) return res.status(400).json({ error: 'project=NAME is required' });
        if (!text) return res.status(400).json({ error: 'text is required' });
        const who = String(req.body?.by || by).replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || by;
        const c = appendComment({ project, task: req.params.id, text, by: who });
        record(by, { action: 'comment', project, task: req.params.id, text });
        res.json({ ok: true, comment: { id: c.id, text: c.text, by: c.by, at: c.at } });
    });
    root.get('/api/task/:id/comments', (req, res) => {
        const project = String(req.query.project || '');
        if (!projectOk(project)) return res.status(400).json({ error: 'project=NAME is required' });
        res.set('Cache-Control', 'no-store').json({ comments: readComments().filter(c => c.project === project && c.task === req.params.id)
            .map(c => ({ id: c.id, text: c.text, by: c.by, at: c.at })) });
    });

    // ---- tasks
    root.get('/api/task-statuses', (_req, res) => res.json({ statuses: STATUSES }));

    root.get('/api/project-tasks', async (req, res) => {
        const project = String(req.query.project || '');
        if (!projectOk(project)) return res.status(400).json({ error: 'project=NAME is required' });
        try {
            const list = await ctx.tasks.list(project);
            try { history.observe(project, list); } catch { /* history is best effort */ }
            const lastChange = new Map(history.recent(0).filter(c => c.project === project).map(c => [c.id, c.at]));
            const tasks = list.map(t => ({ id: t.id, title: t.title, status: t.status, priority: t.priority || null, updated_at: lastChange.get(t.id) || t.updated_at || null }))
                .sort((a, b) => (DONE.test(a.status) - DONE.test(b.status)) || String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
            res.set('Cache-Control', 'no-store').json({ tasks });
        } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
    });

    // ---- today
    root.get('/api/today', async (req, res, next) => {
        try {
            const since = Number.isFinite(Date.parse(req.query.since || '')) ? Date.parse(req.query.since) : now() - DAY_MS;
            const { tasks } = await allTasks();
            const items = [];
            for (const c of history.recent(since)) {
                const kind = c.kind === 'created' ? 'task_new' : DONE.test(c.to) ? 'task_done' : 'note';
                const title = titleOf(tasks, c.project, c.id);
                items.push({ id: `chg:${c.project}:${c.id}:${c.at}`, project: c.project, kind, task_id: c.id, at: c.at,
                    title: kind === 'note' ? (c.kind === 'reopened' ? `נפתחה מחדש: ${title}` : `${title} (${c.from || '?'} → ${c.to})`) : title });
            }
            let failed = [];
            try { failed = ctx.factoryStore.needsNoam().filter(r => r.decision && r.decision.kind === 'stuck'); } catch { failed = []; }
            for (const r of failed) if (Date.parse(r.finished_at || '') >= since)
                items.push({ id: `fail:${r.id}`, project: r.project, kind: 'failure', task_id: r.task || r.id, at: r.finished_at, title: `נתקע: ${String(r.words || r.id).split('\n')[0].slice(0, 80)}` });
            for (const d of await pendingDecisions()) if (!d.created_at || Date.parse(d.created_at) >= since)
                items.push({ id: `wait:${d.id}`, project: d.project, kind: 'waiting', task_id: d.task_id, at: d.created_at, title: d.title });
            items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
            const a = shared.auditFile();
            res.set('Cache-Control', 'no-store').json({ audit: auditOf(ctx.readText, a), items: items.slice(0, 50) });
        } catch (e) { next(e); }
    });
}

module.exports = { mountCompat, STATUSES, isLocal, auditOf };
