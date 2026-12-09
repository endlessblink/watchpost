'use strict';
// Watchpost API for the TermFleet Watchpost plugin (Noam 09.12.2026), served by the mobile plugin (mountRoot). TermFleet reaches it only through WATCHPOST_URL.
//   GET  /api/today?since=ISO                 what happened: the latest nightly audit + up to 50 items, newest first
//   GET  /api/decisions?state=pending         one list of what waits for Noam: factory questions, approvals, inbox
//   POST /api/decisions/:id/answer            his answer; a second answer is refused (409) with the one recorded
//   POST /api/task/:id/comment?project=NAME   a comment on a project task; GET /api/task/:id/comments lists them
//   GET  /api/project-tasks?project=NAME      a project's tasks, open first
//   GET  /api/task-statuses                   every status a task can have, so a new one never breaks a client
// Reads are open (the server listens on this machine and Tailscale only). A write from anywhere but this machine needs
// "Authorization: Bearer <key>": the factory key named "termfleet" (writeKeys) or a paired phone's token. Other agent
// keys are refused here, so no agent can answer a decision in Noam's name. "Only Noam closes" is enforced elsewhere.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { Store, factoryHome } = require('../../modules/factory/store');
const { Inbox, InboxError, whoIs } = require('../../modules/factory/inbox');

// Status words are the ones POST /api/task/:id/status takes; the task DB's own words map onto them.
const STATUSES = [
    { value: 'todo', label: 'לביצוע', open: true },
    { value: 'in-progress', label: 'בבנייה', open: true },
    { value: 'review', label: 'בבדיקה', open: true },
    { value: 'paused', label: 'מושהה', open: true },
    { value: 'done', label: 'הושלם', open: false },
];
const FROM_DB = { planned: 'todo', in_progress: 'in-progress', review: 'review', paused: 'paused', done: 'done' };
const statusOf = s => FROM_DB[s] || String(s || 'todo');
const isOpen = s => STATUSES.find(x => x.value === s)?.open ?? true;
const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3 };
const short = (t, n = 120) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
const DAY_MS = 86400000;
const MAX_ITEMS = 50;
const json = t => { try { return t ? JSON.parse(t) : null; } catch { return null; } };

class ApiError extends Error { constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; } }

// This machine itself, not a request proxied in (Tailscale Serve and other proxies add these headers).
function isLocalRequest(req) {
    const ip = String(req.socket?.remoteAddress || '');
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    return loopback && !req.get('x-forwarded-for') && !req.get('tailscale-user-login') && !req.get('forwarded');
}

// ---------- today ----------
// The nightly audit is a factory event of kind "audit" whose detail is JSON {summary, closed, stuck, created, problems}.
function latestAudit(store) {
    const e = store.db.prepare("SELECT detail, at FROM events WHERE kind='audit' ORDER BY id DESC LIMIT 1").get();
    const d = e && json(e.detail);
    if (!d) return null;
    const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return { at: d.at || e.at, summary: String(d.summary || ''), closed: n(d.closed), stuck: n(d.stuck), created: n(d.created), problems: Array.isArray(d.problems) ? d.problems.map(String) : n(d.problems) };
}

function factoryItems(store, since) {
    const items = [];
    new Inbox(store); // makes sure the requests table exists on a fresh factory home
    const rows = store.db.prepare('SELECT * FROM requests WHERE created_at>=? OR finished_at>=? ORDER BY n DESC LIMIT 200').all(since, since);
    for (const r of rows) {
        const id = `REQ-${r.n}`;
        const title = short(r.words);
        if (r.created_at >= since) items.push({ id: `inbox:${id}:new`, project: r.project, kind: 'task_new', title, at: r.created_at, task_id: r.task || id });
        if (r.finished_at && r.finished_at >= since) {
            const kind = { done: 'task_done', 'needs-noam': 'waiting', failed: 'failure' }[r.status];
            if (kind) items.push({ id: `inbox:${id}:${r.status}`, project: r.project, kind, title: short(r.result) || title, at: r.finished_at, task_id: r.task || id });
        }
    }
    // Factory runs' own events (inbox requests' events are already covered above).
    const KIND = { live: 'task_done', finished: 'task_done', failed: 'failure', stuck: 'failure', undone: 'failure', note: 'note' };
    for (const e of store.db.prepare("SELECT * FROM events WHERE at>=? AND kind IN ('live','finished','failed','stuck','undone','note') AND task NOT LIKE 'REQ-%' ORDER BY id DESC LIMIT 200").all(since)) {
        items.push({ id: `event:${e.id}`, project: e.project, kind: KIND[e.kind], title: short(e.detail) || e.task || e.kind, at: e.at, task_id: e.task || null });
    }
    return items;
}

// Each registered project's task DB, opened read-only; a project without one is skipped.
function projectItems(projects, since) {
    const items = [];
    for (const p of projects) {
        const file = p.root && path.join(p.root, '.watchpost', 'db.sqlite');
        if (!file || p.planDoor || !fs.existsSync(file)) continue;
        let db;
        try {
            db = new Database(file, { readonly: true, fileMustExist: true });
            for (const t of db.prepare('SELECT id, title, created_at FROM tasks WHERE created_at>=? ORDER BY created_at DESC LIMIT 50').all(since))
                items.push({ id: `task:${p.name}:${t.id}:new`, project: p.name, kind: 'task_new', title: short(t.title), at: t.created_at, task_id: t.id });
            for (const t of db.prepare("SELECT id, title, closed_at FROM tasks WHERE status='done' AND closed_at>=? ORDER BY closed_at DESC LIMIT 50").all(since))
                items.push({ id: `task:${p.name}:${t.id}:done`, project: p.name, kind: 'task_done', title: short(t.title), at: t.closed_at, task_id: t.id });
        } catch { /* a locked or old-shaped DB is left out, never an error for the whole feed */ } finally { try { db?.close(); } catch { /* closed */ } }
    }
    return items;
}

// ---------- decisions ----------
const SOURCES = ['factory_question', 'approval', 'inbox'];
const YES_NO = [{ value: 'approve', label: 'אישור' }, { value: 'reject', label: 'דחייה' }, { value: 'later', label: 'אחר כך' }, { value: 'comment', label: 'הערה' }];
const picksOf = q => (q.kind === 'design' ? (q.question.match(/\b\d+\) /g) || []).length : 0);

function pendingDecisions(store) {
    const out = [];
    const inbox = new Inbox(store);
    // An inbox request waiting for Noam also opens a factory question (kind "request"): it is listed once, as the inbox item.
    for (const q of store.openQuestions().filter(q => q.kind !== 'request')) {
        const picks = picksOf(q);
        const options = picks
            ? [...Array.from({ length: picks }, (_, i) => ({ value: `pick:${i + 1}`, label: `${i + 1}` })), { value: 'later', label: 'אחר כך' }, { value: 'comment', label: 'הערה' }]
            : YES_NO;
        out.push({ id: `factory_question:${q.id}`, source: 'factory_question', project: q.project, task_id: q.task || null, title: short(q.question, 100), body: q.question, options, created_at: q.at });
    }
    for (const r of inbox.list({ status: 'needs-noam', limit: 200 })) {
        if (r.answer) continue;
        const source = r.decision?.kind === 'release' ? 'approval' : 'inbox';
        out.push({ id: `${source}:${r.id.slice(4)}`, source, project: r.project, task_id: r.task || r.id, title: short(r.words, 100), body: r.result || r.words, options: YES_NO, created_at: r.finished_at || r.created_at });
    }
    out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return out;
}

// later and comment leave a factory question open (state "later" / "commented"); on an inbox item a comment sends the
// work back with his words (the inbox's "retry"), which answers it.
function answerDecision(store, id, { value, text = '' }, by) {
    const m = /^([a-z_]+):(\d+)$/.exec(String(id));
    if (!m || !SOURCES.includes(m[1])) throw new ApiError(404, 'no such decision');
    const [, source, num] = m;
    value = String(value || '').trim();
    text = String(text || '').slice(0, 2000);
    if (!/^(approve|reject|later|comment|pick:[1-9])$/.test(value)) throw new ApiError(400, 'value: approve, reject, pick:N, later or comment');
    if (value === 'comment' && !text.trim()) throw new ApiError(400, 'text: the comment');

    if (source === 'factory_question') {
        const q = store.db.prepare('SELECT * FROM questions WHERE id=?').get(Number(num));
        if (!q || q.kind === 'request') throw new ApiError(404, 'no such decision');
        if (q.status !== 'open') throw new ApiError(409, 'already answered', { answer: { value: q.answer, at: q.answered_at } });
        if (value === 'later' || value === 'comment') {
            store.event(q.project, q.task, value, `${by}: ${text || value}`);
            return { ok: true, state: value === 'later' ? 'later' : 'commented' };
        }
        if (value.startsWith('pick:') && Number(value.slice(5)) > picksOf(q)) throw new ApiError(400, `this question has ${picksOf(q)} picks`);
        const answer = value === 'approve' ? 'yes' : value === 'reject' ? 'no' : value;
        store.answer(q.id, answer);
        store.event(q.project, q.task, 'answered', `${q.kind}: ${answer} (${by}${text ? ': ' + text.slice(0, 300) : ''})`);
        return { ok: true, state: 'answered' };
    }

    const inbox = new Inbox(store);
    const r = inbox.get(`REQ-${num}`);
    if (!r || (r.decision?.kind === 'release' ? 'approval' : 'inbox') !== source) throw new ApiError(404, 'no such decision');
    if (r.answer || r.status !== 'needs-noam') throw new ApiError(409, 'already answered', { answer: r.answer || { value: r.status } });
    if (value.startsWith('pick:')) throw new ApiError(400, 'this decision has no picks: approve, reject, later or comment');
    if (value === 'later') { store.event(r.project, r.id, 'later', `${by}: later`); return { ok: true, state: 'later' }; }
    try { inbox.answer(r.id, { value: value === 'comment' ? 'retry' : value, label: text || value }, by); } catch (e) { throw e instanceof InboxError ? new ApiError(e.code, e.message) : e; }
    return { ok: true, state: 'answered' };
}

// ---------- comments ----------
const BY = /^\[by ([A-Za-z0-9._-]{1,48})\] /;
function commentView(c) {
    const content = String(c.content ?? c.body ?? '');
    const m = BY.exec(content);
    return { id: c.id, text: m ? content.slice(m[0].length) : content, by: m ? m[1] : null, at: c.created_at };
}

function mountTermfleetRoutes(app, { home, listProjects = () => [], engineForProject = () => undefined, isLocal = isLocalRequest,
    writeKeys = ['termfleet'], otherWriter = () => null, auditFallback = () => null } = {}) {
    const dir = factoryHome(home);
    const send = (res, fn) => {
        try { res.set('Cache-Control', 'no-store').json(fn()); } catch (e) {
            res.status(Number.isInteger(e.code) ? e.code : 500).json({ error: e.message, ...(e.extra || {}) });
        }
    };
    const withStore = fn => { const store = new Store(home); try { return fn(store); } finally { store.close(); } };
    const writer = req => {
        if (isLocal(req)) return 'noam';
        const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
        const who = token ? whoIs(dir, token) : null;
        if (who && writeKeys.includes(who.name)) return who.name;
        const other = token ? otherWriter(token) : null;
        if (other) return other;
        throw new ApiError(401, 'from outside this machine a write needs Authorization: Bearer <WATCHPOST_KEY> (the termfleet key or a paired phone)');
    };
    // engineForProject: undefined = no such project, null = no task database Watchpost can use.
    const projectEngine = name => {
        if (!name) throw new ApiError(400, 'project: the project name');
        const engine = engineForProject(String(name));
        if (engine === undefined) throw new ApiError(404, 'no such project');
        if (!engine) throw new ApiError(409, 'this project has no task database Watchpost can use');
        return engine;
    };

    app.get('/api/task-statuses', (_req, res) => send(res, () => ({ statuses: STATUSES })));

    app.get('/api/today', (req, res) => send(res, () => {
        const sinceMs = req.query.since ? Date.parse(String(req.query.since)) : Date.now() - DAY_MS;
        if (!Number.isFinite(sinceMs)) throw new ApiError(400, 'since: an ISO time');
        const since = new Date(sinceMs).toISOString();
        return withStore(store => {
            const items = [...factoryItems(store, since), ...projectItems(listProjects(), since)]
                .filter(i => i.at && i.at >= since)
                .sort((a, b) => String(b.at).localeCompare(String(a.at)))
                .slice(0, MAX_ITEMS);
            return { audit: latestAudit(store) || auditFallback(), items };
        });
    }));

    app.get('/api/decisions', (req, res) => send(res, () => {
        if (String(req.query.state || 'pending') !== 'pending') throw new ApiError(400, 'state: pending');
        return withStore(store => { const decisions = pendingDecisions(store); return { decisions, pending: decisions.length }; });
    }));

    app.post('/api/decisions/:id/answer', (req, res) => send(res, () => {
        const by = writer(req);
        return withStore(store => answerDecision(store, req.params.id, req.body || {}, by));
    }));

    app.get('/api/project-tasks', (req, res) => send(res, () => {
        const engine = projectEngine(req.query.project);
        const tasks = engine.getTasks().map(t => ({ id: t.id, title: t.title, status: statusOf(t.status), priority: t.priority || null, updated_at: t.updated_at || t.created_at || null }));
        tasks.sort((a, b) => (isOpen(b.status) - isOpen(a.status)) || ((PRIO[a.priority] ?? 9) - (PRIO[b.priority] ?? 9)) || String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        return { tasks };
    }));

    app.get('/api/task/:id/comments', (req, res) => send(res, () => {
        const task = projectEngine(req.query.project).getTask(req.params.id);
        if (!task) throw new ApiError(404, 'no such task');
        return { comments: (task.comments || []).map(commentView) };
    }));

    app.post('/api/task/:id/comment', (req, res) => send(res, () => {
        const who = writer(req);
        const text = String(req.body?.text || '').trim();
        if (!text || text.length > 4000) throw new ApiError(400, 'text: 1 to 4000 characters');
        const by = /^[A-Za-z0-9._-]{1,48}$/.test(String(req.body?.by || '')) ? String(req.body.by) : who;
        const engine = projectEngine(req.query.project || req.body?.project);
        if (!engine.getTask(req.params.id)) throw new ApiError(404, 'no such task');
        const info = engine.addComment(req.params.id, `[by ${by}] ${text}`);
        const c = engine.getTask(req.params.id).comments.find(x => x.id === Number(info.lastInsertRowid));
        return { ok: true, comment: c ? commentView(c) : { id: Number(info.lastInsertRowid), text, by, at: new Date().toISOString() } };
    }));
}

module.exports = { mountTermfleetRoutes, isLocalRequest, STATUSES, pendingDecisions, answerDecision };
