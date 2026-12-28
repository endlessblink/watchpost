'use strict';
// Claims over HTTP (Noam 15.12.2026, watchpost-reliable-claiming). Every claim, lease and status check is plan-db's,
// under the project's flock: this module only calls it, so the CLI, wp-task, the API and the board share one check.
//
//   POST /api/task/next          {project|cwd, agent, display?, lane?, priority?}   -> the task you now hold, or none_free
//   POST /api/task/:id/claim     {project|cwd, agent, display?, why?}
//   POST /api/task/:id/lease     {project|cwd, action: touch|release|handoff, agent, token, note?, to?, reason?, branch?, pr?, next?}
//   GET  /api/task/:id/lease     ?project=   the lease (Assembly Line checks a PR's task with it)
//   GET  /api/task/holders       ?project=   every lease and every task waiting for another agent (the board)
//
// HTTP answers: 200 ok (none_free: true when next found nothing), 400 refused (no agent session, bad arguments),
// 404 no such task, 409 someone else holds it or the token is not the current one.

const path = require('path');
const { execFile, spawnSync } = require('child_process');

const BOARD_TO_DB = { todo: 'open', open: 'open', planned: 'open', 'in-progress': 'in_progress', in_progress: 'in_progress',
    review: 'in_progress', paused: 'blocked', blocked: 'blocked', done: 'done', dropped: 'dropped' };
const HTTP = { 0: 200, 1: 404, 2: 400, 3: 409, 5: 200 };

function planDbBin(env = process.env) {
    return env.PLAN_DB_PATH || path.join(__dirname, '..', 'bin', 'plan-db');
}

// { code, json, err }: never throws for a refusal; plan-db's last stdout line is its JSON answer.
function planDb(root, args, env = process.env) {
    return new Promise(resolve => {
        execFile('python3', [planDbBin(env), '--cwd', root, ...args], { encoding: 'utf8', timeout: 60000, env },
            (error, stdout, stderr) => {
                const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
                resolve({ code, json: parse(stdout), err: String(stderr || '').trim() });
            });
    });
}

const opt = (flag, v) => (v === undefined || v === null || v === true || String(v).trim() === '' ? [] : [`${flag}=${String(v)}`]);

// The name a write is made under: the agent session it names, else Noam (his key, a paired phone, or a Watchpost page),
// else Watchpost itself, which never takes a hold.
function writerFor(req, who) {
    const agent = String((req.body && req.body.agent) || '').trim();
    if (agent) return agent;
    const w = who ? who(req) : null;
    return w === 'noam' || w === 'page' ? 'noam' : 'watchpost-api';
}

function parse(stdout) {
    const last = String(stdout || '').trim().split('\n').pop();
    try { return JSON.parse(stdout); } catch { try { return JSON.parse(last); } catch { return null; } }
}

// The check every status write makes first, whatever route or page it comes from (synchronous, so the older routes
// can call it as they are). writePlan false (markdown mode): plan-db checks and updates the lease, and the caller writes
// the plan file as before. Database mode: plan-db's status is the write itself.
// Returns { ok: true, result } or { ok: false, status, body }.
function checkStatus(root, id, boardStatus, req, who, { writePlan = false, env } = {}) {
    const to = BOARD_TO_DB[String(boardStatus || '').toLowerCase()];
    if (!to) return { ok: false, status: 400, body: { error: `unknown status ${boardStatus}` } };
    const by = writerFor(req, who);
    const named = /^noam\b/i.test(by) && !['noam', 'page'].includes(who ? who(req) : null); // an agent that writes his name, not his own tap
    const body = (req && req.body) || {};
    const said = String(body.why || body.reason || body.note || '').trim();
    const why = said || `status ${boardStatus} via Watchpost`;
    const e = env || process.env;
    const r = spawnSync('python3', [planDbBin(e), '--cwd', root, 'status', id, to, `--by=${by}`, `--why=${why}`,
        ...opt('--evidence', body.evidence), ...(said ? [] : ['--unexplained']), ...(named ? ['--not-his-tap'] : []),
        ...opt('--token', body.token), ...(writePlan ? [] : ['--no-plan-write'])], { encoding: 'utf8', timeout: 60000, env: e });
    const json = parse(r.stdout);
    if (r.status === 0) return { ok: true, result: json || {} };
    return { ok: false, status: HTTP[r.status] || 500,
        body: { ...(json || {}), error: (json && json.message) || String(r.stderr || r.error || 'plan-db failed').trim().slice(0, 400) } };
}

function send(res, r) {
    const body = r.json || { ok: false, message: r.err || 'plan-db failed' };
    if (r.code !== 0 && !body.error) body.error = body.message || r.err;
    return res.status(HTTP[r.code] || 500).json(body);
}

function mountClaimRoutes(app, { rootFor, who, env, envForRoot } = {}) {
    const root = (req, res) => {
        let r = null;
        try { r = rootFor(req); } catch { r = null; }
        if (!r) res.status(404).json({ error: 'no project with a plan for this request (send project or cwd)' });
        return r;
    };
    const agentOf = req => String((req.body && req.body.agent) || '').trim();
    const E = (root, req) => envForRoot ? envForRoot(root, req) : env || process.env;

    app.get('/api/task/context', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        send(res, await planDb(r0, ['context', ...opt('--id', req.query.id), ...opt('--by', req.query.agent),
            ...opt('--lane', req.query.lane), ...opt('--priority', req.query.priority)], E(r0, req)));
    });

    app.post('/api/task/next', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        const b = req.body || {};
        send(res, await planDb(r0, ['next', `--by=${agentOf(req)}`, ...opt('--display', b.display), ...opt('--lane', b.lane),
            ...opt('--priority', b.priority), ...opt('--why', b.why)], E(r0, req)));
    });

    app.get('/api/task/holders', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        send(res, await planDb(r0, ['holders', '--json'], E(r0, req)));
    });

    app.post('/api/task/:id/claim', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        const b = req.body || {};
        // --force takes a live hold: only Noam (his key, phone or page) may ask for it.
        const force = b.force && ['noam', 'page'].includes(who ? who(req) : null);
        send(res, await planDb(r0, ['claim', req.params.id, `--by=${agentOf(req)}`, ...opt('--display', b.display),
            ...opt('--why', b.why), ...(force ? ['--force'] : [])], E(r0, req)));
    });

    // A close or a cancel by his own tap is taken back by his own tap (Noam 27.12.2026).
    app.post('/api/task/:id/undo', async (req, res) => {
        if (agentOf(req) || !['noam', 'page'].includes(who ? who(req) : null)) return res.status(403).json({ error: 'only Noam\'s own tap can be taken back here' });
        const r0 = root(req, res); if (!r0) return;
        send(res, await planDb(r0, ['undo', req.params.id, '--by=noam'], E(r0, req)));
    });

    app.get('/api/task/:id/lease', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        const r = await planDb(r0, ['show', req.params.id, '--events', '3'], E(r0, req));
        if (r.code !== 0 || !r.json) return send(res, r);
        res.json({ id: r.json.task?.id || req.params.id, status: r.json.task && r.json.task.status, lease: r.json.lease, last_note: r.json.last_note });
    });

    app.post('/api/task/:id/lease', async (req, res) => {
        const r0 = root(req, res); if (!r0) return;
        const b = req.body || {};
        const action = String(b.action || '');
        if (!['touch', 'release', 'handoff'].includes(action)) return res.status(400).json({ error: 'action must be touch, release or handoff' });
        const args = [action, req.params.id, `--by=${agentOf(req)}`, ...opt('--token', b.token), ...opt('--note', b.note),
            ...opt('--branch', b.branch), ...opt('--worktree', b.worktree), ...opt('--pr', b.pr), ...opt('--next', b.next)];
        if (action === 'release') args.push(...opt('--to', b.to));
        if (action === 'handoff') args.push(...opt('--to', b.to), ...opt('--reason', b.reason));
        if (action !== 'touch' && !b.note) args.push('--note=(no note)');
        send(res, await planDb(r0, args, E(r0, req)));
    });
}

// Every lease of a project, for the board: { [taskId]: { holder, tool, state, seconds_left, seen_ago_seconds, generation,
// wanted_reason, reserved_for } }. Read-only; a project without the leases table has none.
function readLeases(root, now = Date.now() / 1000, { canonicalPath } = {}) {
    const fs = require('fs');
    const file = path.join(root, '.watchpost', 'db.sqlite');
    if (!root || !fs.existsSync(file)) return {};
    let db;
    try {
        const Database = require('better-sqlite3');
        db = new Database(file, { readonly: true, fileMustExist: true });
        if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'leases'").get()) return {};
        let canonical;
        if (canonicalPath) {
            canonical = new Map(require('./termfleet-canonical-plan').readTermFleetPlan(canonicalPath, { ownership: true }).tasks.map(t => [t.sourceId, t]));
            if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'canonical_lease_scopes'").get()) return {};
        }
        const out = {};
        for (const l of db.prepare('select * from leases where holder is not null or wanted_reason is not null').all()) {
            if (canonical) {
                const task = canonical.get(l.task_id);
                const scope = db.prepare('select scope_sha256, scope_revision from canonical_lease_scopes where task_id = ?').get(l.task_id);
                if (!task || ['done', 'superseded'].includes(task.status) || !scope ||
                    scope.scope_sha256 !== task.scope_sha256 || scope.scope_revision !== task.scope_revision) continue;
            }
            out[l.task_id] = l.holder ? {
                holder: l.holder, display: l.display || '', tool: String(l.holder).split(':')[0], generation: l.generation,
                state: (l.expires_at || 0) > now ? 'live' : 'expired', seconds_left: Math.max(0, Math.round((l.expires_at || 0) - now)),
                seen_ago_seconds: Math.max(0, Math.round(now - (l.seen_at || now))),
            } : { holder: null, state: 'free', wanted_reason: l.wanted_reason, reserved_for: l.reserved_for || null };
        }
        return out;
    } catch { return {}; } finally { try { db && db.close(); } catch { /* closed */ } }
}

module.exports = { readLeases, mountClaimRoutes, checkStatus, planDb, writerFor, BOARD_TO_DB };
