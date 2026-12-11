'use strict';
const { trustedLogin } = require('../serve-listener.js');
// HTTP door of the factory inbox (see inbox.js). Every call carries "Authorization: Bearer <key>"; keys are made with
// `watchpost-factory key add NAME [--runner]`. GET /api/factory/inbox/how needs no key: it is the contract any agent
// reads to learn how to hand in work.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Store, factoryHome } = require('./store');
const { Inbox, InboxError, whoIs, codeVersion } = require('./inbox');

const HOW = path.resolve(__dirname, '../../docs/factory-inbox.md');

function mountInboxRoutes(app, { ownerLogins = () => String(process.env.WATCHPOST_OWNER_LOGINS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean), tapSecret = () => process.env.WATCHPOST_TERMFLEET_TAP_SECRET || '', hubVersion = () => codeVersion(), home, inbox: inboxOptions = {}, watch = false, notify = process.env.WATCHPOST_FACTORY_NOTIFY || '' } = {}) {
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
    // Every heartbeat/finish over HTTP names the lease its claim gave (a stale holder is refused).
    const leaseOf = req => {
        const v = req.body?.lease;
        if (!Number.isInteger(v) || v < 1) throw new InboxError(400, 'lease: the lease number your claim (or doing:self) returned');
        return v;
    };
    const mine = (r, who) => {
        if (!r) throw new InboxError(404, 'no such request');
        if (who.role !== 'runner' && r.agent !== who.name) throw new InboxError(404, 'no such request');
        return r;
    };

    app.get('/api/factory/inbox/how', (_req, res) => res.type('text/markdown; charset=utf-8').send(fs.readFileSync(HOW, 'utf8')));
    app.post('/api/factory/inbox', express_json, withInbox((inbox, who, req) => {
        const b = req.body || {};
        // A runner key may report work it found in git ("seen"), but never hand in work for itself to do.
        if (who.role !== 'agent' && !(who.role === 'runner' && b.doing === 'seen')) throw new InboxError(403, 'use an agent key to hand in work (a runner key may only report "seen" work)');
        return inbox.submit({ agent: who.name, project: b.project, words: b.words, callback: b.callback, doing: b.doing, stall_minutes: b.stall_minutes, sha: b.sha, branch: b.branch });
    }));
    app.get('/api/factory/inbox', withInbox((inbox, who, req) => {
        const all = inbox.list({ status: req.query.status, project: req.query.project, limit: req.query.limit });
        return { requests: who.role === 'runner' ? all : all.filter(r => r.agent === who.name) };
    }));
    app.post('/api/factory/inbox/claim', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        const projects = Array.isArray(req.body?.projects) && req.body.projects.length ? req.body.projects.map(String) : ['*'];
        // A runner on other code than the hub takes no work (review 08.12): update it first.
        const hub = hubVersion(), theirs = String(req.body?.version || '');
        if (hub && theirs !== hub) throw new InboxError(409, `runner code ${theirs.slice(0, 7) || 'unknown'} differs from the hub ${hub.slice(0, 7)}: update the runner to ${hub}`);
        return { request: inbox.claim({ runner: who.name, projects }), version: hub };
    }));
    app.get('/api/factory/inbox/:id(REQ-\\d+)', withInbox((inbox, who, req) => mine(inbox.get(req.params.id), who)));
    app.post('/api/factory/inbox/:id/heartbeat', express_json, withInbox((inbox, who, req) => {
        holder(inbox, who, req.params.id);
        return inbox.heartbeat(req.params.id, who.name, { note: req.body?.note, task: req.body?.task, stall_minutes: req.body?.stall_minutes, lease: leaseOf(req) });
    }));
    app.post('/api/factory/inbox/:id/finish', express_json, withInbox((inbox, who, req) => {
        holder(inbox, who, req.params.id);
        return inbox.finish(req.params.id, who.name, { status: req.body?.status, result: req.body?.result, task: req.body?.task, decision: req.body?.decision, lease: leaseOf(req) });
    }));
    // Noam's answer, brought by the runner on his PC from his TermFleet card (runner key only).
    app.post('/api/factory/inbox/:id/answer', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        // Who answered is never taken from the body (review 08.12): it is Noam's card, brought by this runner, and the
        // card id must come with it. One-time approval tokens minted by the hub replace this when TermFleet has them.
        const card = String(req.body?.card || '').trim();
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(card)) throw new InboxError(400, 'card: the id of the TermFleet card Noam answered');
        return inbox.answer(req.params.id, { value: req.body?.value, label: req.body?.label, card }, `noam (card, via ${who.name})`);
    }));
    app.post('/api/factory/inbox/:id/cancel', express_json, withInbox((inbox, who, req) => {
        mine(inbox.get(req.params.id), who);
        return inbox.cancel(req.params.id, `cancelled by ${who.name}${req.body?.why ? ': ' + req.body.why : ''}`);
    }));

    // Noam's one-time approvals (approvals.js). mint: a TermFleet-signed tap, relayed by the runner; consume: the factory
    // uses one, once. Secret for the tap signature: $WATCHPOST_TERMFLEET_TAP_SECRET (unset = approvals off, all refused).
    const { Approvals } = require('./approvals');
    const approvalsRoute = fn => withInbox((inbox, who, req) => { runnerOnly(who); return fn(new Approvals(inbox.store), who, req); });
    app.post('/api/factory/approvals/mint', express_json, approvalsRoute((ap, _who, req) => {
        try { return ap.mint(tapSecret(), req.body || {}); } catch (e) { throw new InboxError(e.code || 500, e.message); }
    }));
    app.post('/api/factory/approvals/consume', express_json, approvalsRoute((ap, who, req) => {
        const out = ap.consume(req.body || {}, who.name);
        if (!out.ok) throw new InboxError(409, out.reason);
        return out;
    }));

    // Telling Noam goes through his PC (the VPS cannot reach TermFleet): the PC relay pulls what is not yet told and
    // acks each one only after the phone push went through (scripts/factory/relay-to-noam.mjs).
    app.get('/api/factory/inbox/untold', withInbox((inbox, who) => { runnerOnly(who); return { requests: inbox.unreported() }; }));
    app.post('/api/factory/inbox/:id(REQ-\\d+)/told', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        const r = inbox.get(req.params.id);
        if (!r) throw new InboxError(404, 'no such request');
        inbox.markReported(r.id);
        inbox.store.event(r.project, r.id, 'told', `Noam told by ${who.name}${req.body?.via ? ' via ' + String(req.body.via).slice(0, 40) : ''}`);
        return { id: r.id, told: true };
    }));

    // The factory switch per project (modes.js). Read: agent/runner key here (public door), or the open read below on
    // Tailscale. Change: Noam on the floor over Tailscale (his tailnet login, which Serve sets and strips if forged),
    // or a reconnect card's one-time approval token (action "reconnect", task = project) -> enforce.
    const { Modes, MODES } = require('./modes');
    app.get('/api/factory/inbox/mode', withInbox((inbox, _who, req) => {
        const m = new Modes(inbox.store);
        return req.query.project ? m.get(String(req.query.project)) : { projects: m.all() };
    }));
    app.post('/api/factory/inbox/mode', express_json, withInbox((inbox, who, req) => {
        runnerOnly(who);
        const modes = new Modes(inbox.store);
        // A switch move asked from the floor (REQ-n, decision kind "mode"), confirmed by Noam's tap on the phone.
        if (req.body?.request) {
            const r = inbox.get(String(req.body.request));
            if (!r || r.decision?.kind !== 'mode' || r.status !== 'needs-noam') throw new InboxError(404, 'no switch move waits under that request');
            const out = new Approvals(inbox.store).consume({ token: req.body?.token, task: r.id, action: 'mode', attempt: null }, who.name);
            if (!out.ok) throw new InboxError(409, `not moved: ${out.reason}`);
            const done = modes.set(r.project, r.decision.to, `noam (phone, card ${out.card})`, r.decision.why || 'asked from the floor');
            inbox.db.prepare("UPDATE requests SET status='done', result=?, finished_at=? WHERE n=?").run(`switch moved to ${r.decision.to}`, new Date(inbox.clock()).toISOString(), Number(r.id.slice(4)));
            return done;
        }
        const project = String(req.body?.project || '');
        const out = new Approvals(inbox.store).consume({ token: req.body?.token, task: project, action: 'reconnect', attempt: null }, who.name);
        if (!out.ok) throw new InboxError(409, `not reconnected: ${out.reason}`);
        return modes.set(project, 'enforce', `noam (reconnect card ${out.card})`, 'reconnected from his card');
    }));
    const local = fn => (req, res) => {
        const store = new Store(home);
        try { res.set('Cache-Control', 'no-store').json(fn(new Modes(store), req)); }
        catch (e) { res.status(e.code || 500).json({ error: e.message }); } finally { store.close(); }
    };
    app.get('/api/factory/mode', local((m, req) => req.query.project ? m.get(String(req.query.project)) : { projects: m.all(), changes: m.changes(null, 10) }));
    // From the floor a tap only ASKS: Noam's computer and the hub are on Tailscale as him, so an agent there carries his
    // real login. The switch moves only after his tap on the phone (one-time approval, action "mode", task = REQ-n).
    app.post('/api/factory/mode', express_json, (req, res) => {
        const store = new Store(home);
        try {
            const project = String(req.body?.project || ''), to = String(req.body?.mode || '');
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(project)) throw new InboxError(400, 'project');
            if (!MODES.includes(to)) throw new InboxError(400, `mode: one of ${MODES.join(', ')}`);
            const inbox = new Inbox(store, inboxOptions);
            const waiting = inbox.list({ status: 'needs-noam', project, limit: 200 }).find(r => r.decision?.kind === 'mode');
            if (waiting) inbox.db.prepare("UPDATE requests SET status='cancelled', finished_at=? WHERE n=?").run(new Date(inbox.clock()).toISOString(), Number(waiting.id.slice(4)));
            const asker = trustedLogin(req) || 'floor';
            const why = String(req.body?.why || '').slice(0, 200);
            const r = inbox.submit({ agent: 'floor', project, words: `להעביר את ${project} ל-${to}`, doing: 'self' });
            const text = `${asker} ביקש להעביר את המפעל ב-${project} ל-"${to}". לאשר?`;
            inbox.finish(r.id, 'floor', { status: 'needs-noam', result: text, decision: { kind: 'mode', text, to, why } });
            res.set('Cache-Control', 'no-store').status(202).json({ pending: r.id, project, mode: to, note: 'waits for your tap on the phone' });
        } catch (e) { res.status(e.status || e.code || 500).json({ error: e.message }); } finally { store.close(); }
    });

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
const telling = new Set();
// The one line Noam gets for a finished request.
function lineFor(r) {
    return r.status === 'done' ? `✅ ${r.project}: ${r.result || 'done'} (${r.id}, from ${r.agent})`
        : r.status === 'needs-noam' ? `❓ ${r.project} needs you: ${r.result} (${r.id}, from ${r.agent})`
            : `❌ ${r.project}: ${r.result} (${r.id}, from ${r.agent})`;
}
function watchOnce({ home, inboxOptions = {}, notify = '' }) {
    const store = new Store(home);
    try {
        const inbox = new Inbox(store, inboxOptions);
        inbox.sweep();
        if (!notify) return [];
        const sent = [];
        for (const r of inbox.unreported()) {
            const line = lineFor(r);
            // Counted as told only when the notify command exits 0; otherwise it is tried again next pass (review 08.12).
            if (telling.has(r.id)) continue;
            telling.add(r.id);
            const child = spawn('sh', ['-c', notify], { stdio: ['pipe', 'ignore', 'ignore'] });
            const done = ok => {
                telling.delete(r.id);
                if (!ok) { console.error(`[factory inbox] could not tell Noam about ${r.id}; will try again`); return; }
                const s2 = new Store(home);
                try { new Inbox(s2, inboxOptions).markReported(r.id); } finally { s2.close(); }
            };
            child.on('error', () => done(false));
            child.on('close', code => done(code === 0));
            child.stdin.on('error', () => {});
            child.stdin.end(line);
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

module.exports = { lineFor, mountInboxRoutes, watchOnce, callBack };
