'use strict';
// HTTP door of the factory inbox (see inbox.js). Every call carries "Authorization: Bearer <key>"; keys are made with
// `watchpost-factory key add NAME [--runner]`. GET /api/factory/inbox/how needs no key: it is the contract any agent
// reads to learn how to hand in work.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Store, factoryHome } = require('./store');
const { Inbox, InboxError, whoIs } = require('./inbox');

const HOW = path.resolve(__dirname, '../../docs/factory-inbox.md');

function mountInboxRoutes(app, { home, inbox: inboxOptions = {}, watch = false, notify = process.env.WATCHPOST_FACTORY_NOTIFY || '' } = {}) {
    const dir = factoryHome(home);
    const withInbox = fn => (req, res) => {
        const who = whoIs(dir, String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim());
        if (!who) return res.status(401).json({ error: 'a key is needed: Authorization: Bearer <key> (ask Noam for one)', how: '/api/factory/inbox/how' });
        const store = new Store(home);
        try {
            const out = fn(new Inbox(store, inboxOptions), who, req);
            res.set('Cache-Control', 'no-store').json(out);
        } catch (e) {
            res.status(e instanceof InboxError ? e.code : 500).json({ error: e.message });
        } finally { store.close(); }
    };
    const runnerOnly = who => { if (who.role !== 'runner') throw new InboxError(403, 'only a runner key can do this'); };
    // A runner key, or the agent's own key on work it registered with doing: "self" and still holds.
    const holder = (inbox, who, id) => {
        if (who.role === 'runner') return;
        const r = inbox.get(id);
        if (!r || r.agent !== who.name || r.runner !== who.name) throw new InboxError(403, 'only a runner key, or your own key on work you hold');
    };
    const mine = (r, who) => {
        if (!r) throw new InboxError(404, 'no such request');
        if (who.role !== 'runner' && r.agent !== who.name) throw new InboxError(404, 'no such request');
        return r;
    };

    app.get('/api/factory/inbox/how', (_req, res) => res.type('text/markdown; charset=utf-8').send(fs.readFileSync(HOW, 'utf8')));
    app.post('/api/factory/inbox', express_json, withInbox((inbox, who, req) => {
        if (who.role !== 'agent') throw new InboxError(403, 'use an agent key to hand in work');
        const b = req.body || {};
        return inbox.submit({ agent: who.name, project: b.project, words: b.words, callback: b.callback, doing: b.doing, stall_minutes: b.stall_minutes });
    }));
    app.get('/api/factory/inbox', withInbox((inbox, who, req) => {
        const all = inbox.list({ status: req.query.status, project: req.query.project, limit: req.query.limit });
        return { requests: who.role === 'runner' ? all : all.filter(r => r.agent === who.name) };
    }));
    app.post('/api/factory/inbox/claim', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        const projects = Array.isArray(req.body?.projects) && req.body.projects.length ? req.body.projects.map(String) : ['*'];
        return { request: inbox.claim({ runner: who.name, projects }) };
    }));
    app.get('/api/factory/inbox/:id', withInbox((inbox, who, req) => mine(inbox.get(req.params.id), who)));
    app.post('/api/factory/inbox/:id/heartbeat', express_json, withInbox((inbox, who, req) => {
        holder(inbox, who, req.params.id);
        return inbox.heartbeat(req.params.id, who.name, { note: req.body?.note, task: req.body?.task, stall_minutes: req.body?.stall_minutes });
    }));
    app.post('/api/factory/inbox/:id/finish', express_json, withInbox((inbox, who, req) => {
        holder(inbox, who, req.params.id);
        return inbox.finish(req.params.id, who.name, { status: req.body?.status, result: req.body?.result, task: req.body?.task, decision: req.body?.decision });
    }));
    // Noam's answer, brought by the runner on his PC from his TermFleet card (runner key only).
    app.post('/api/factory/inbox/:id/answer', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        return inbox.answer(req.params.id, { value: req.body?.value, label: req.body?.label }, req.body?.by || 'noam');
    }));
    app.post('/api/factory/inbox/:id/cancel', express_json, withInbox((inbox, who, req) => {
        mine(inbox.get(req.params.id), who);
        return inbox.cancel(req.params.id, `cancelled by ${who.name}${req.body?.why ? ': ' + req.body.why : ''}`);
    }));

    if (watch) {
        const tick = () => {
            try { watchOnce({ home, inboxOptions, notify }); } catch (e) { console.error('[factory inbox]', e.message); }
            callBack({ home, inboxOptions }).catch(e => console.error('[factory inbox callbacks]', e.message));
        };
        const timer = setInterval(tick, 60000);
        timer.unref?.();
        tick();
        return { stop: () => clearInterval(timer) };
    }
    return { stop() {} };
}

// One watchdog pass: take requests back from quiet runners, then tell Noam about finished ones (one line each).
function watchOnce({ home, inboxOptions = {}, notify = '' }) {
    const store = new Store(home);
    try {
        const inbox = new Inbox(store, inboxOptions);
        inbox.sweep();
        if (!notify) return [];
        const sent = [];
        for (const r of inbox.unreported()) {
            const line = r.status === 'done' ? `✅ ${r.project}: ${r.result || 'done'} (${r.id}, from ${r.agent})`
                : r.status === 'needs-noam' ? `❓ ${r.project} needs you: ${r.result} (${r.id}, from ${r.agent})`
                    : `❌ ${r.project}: ${r.result} (${r.id}, from ${r.agent})`;
            const child = spawn('sh', ['-c', notify], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
            child.on('error', () => {});
            child.stdin.end(line);
            child.unref();
            inbox.markReported(r.id);
            sent.push(r.id);
        }
        return sent;
    } finally { store.close(); }
}

// Send each finished request's result straight back to the agent that asked for it (its callback address).
// The agent gets { id, project, status, result, task, note }; a 2xx answer counts as delivered, else up to 5 tries.
async function callBack({ home, inboxOptions = {}, fetchImpl = fetch }) {
    const store = new Store(home);
    let due;
    try { due = new Inbox(store, inboxOptions).callbacksDue(); } finally { store.close(); }
    const sent = [];
    for (const r of due) {
        let ok = false;
        try {
            const res = await fetchImpl(r.callback, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'watchpost-factory-inbox' },
                body: JSON.stringify({ id: r.id, project: r.project, status: r.status, result: r.result, task: r.task, note: r.note }), signal: AbortSignal.timeout(10000) });
            ok = res.ok;
        } catch { ok = false; }
        const s2 = new Store(home);
        try { new Inbox(s2, inboxOptions).calledBack(r.id, ok); } finally { s2.close(); }
        if (ok) sent.push(r.id);
    }
    return sent;
}

// Body parsing per route, so mounting this before or after the app's own express.json() both work.
function express_json(req, res, next) {
    if (req._body || req.readableEnded) return next(); // already parsed by the app's express.json()
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 64 * 1024) { res.status(413).json({ error: 'body over 64 KB' }); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
        if (res.headersSent) return;
        try { req.body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; next(); } catch { res.status(400).json({ error: 'body must be JSON' }); }
    });
}

module.exports = { mountInboxRoutes, watchOnce, callBack };
