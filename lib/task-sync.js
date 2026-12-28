'use strict';
// wp-task: the one write path agents use to keep project tasks in Watchpost up to date.
//
// Rules it guarantees (Noam, 2026-12-08: "no hidden or visible errors or hangs"):
// - Never blocks real work: every network call has a short timeout and the whole run a deadline.
//   When Watchpost cannot be reached the change waits in a local queue and the command still exits 0.
// - Nothing is lost: each change is written to its own queue file before any network call,
//   and removed only after Watchpost confirmed it.
// - No duplicates: a task is found by its stable key (a "**Key**: <key>" line in its plan entry),
//   so sending the same add twice, or replaying the queue, never creates a second task.
// - Every failure is logged; changes Watchpost refuses go to a dead-letter folder, never silently dropped.
// - One stuck change never holds the others: it holds only the later changes of its own task, and after
//   failing for hours it is parked in dead-letter, where the daily check raises it (14.12).
// - `reconcile` (daily) compares what agents reported with the plan and flags drift as a task on the board.
//
// Watchpost on this PC is the source of truth; the VPS copy is a read-only mirror pushed every minute.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { writeHeaders } = require('./write-key');

const STATUSES = ['todo', 'in-progress', 'review', 'paused', 'blocked', 'done'];
// Watchpost's status endpoint has no "blocked"; "paused" is the closest it can show.
const API_STATUS = { blocked: 'paused' };
const boardStatus = s => API_STATUS[s] || s;

function config(env = process.env) {
    const home = env.WP_TASK_HOME || path.join(os.homedir(), '.local', 'state', 'wp-task');
    return {
        home,
        queueDir: path.join(home, 'queue'),
        deadDir: path.join(home, 'dead-letter'),
        logFile: path.join(home, 'log.jsonl'),
        journalFile: path.join(home, 'journal.json'),
        lockFile: path.join(home, 'flush.lock'),
        reportFile: path.join(home, 'reconcile-latest.md'),
        // No address in code (Noam, 2026-12-08): WATCHPOST_URL, else the one-line file
        // ~/.config/watchpost/url. Moving Watchpost to the VPS changes only that value.
        baseUrl: watchpostUrl(env),
        requestTimeoutMs: Number(env.WP_TASK_REQUEST_TIMEOUT_MS || 2000),
        claimTimeoutMs: Number(env.WP_TASK_CLAIM_TIMEOUT_MS || 60000),
    };
}

function watchpostUrl(env) {
    let url = env.WATCHPOST_URL;
    if (!url) {
        try { url = fs.readFileSync(env.WATCHPOST_URL_FILE || path.join(os.homedir(), '.config', 'watchpost', 'url'), 'utf8').trim(); } catch { url = ''; }
    }
    return url ? url.replace(/\/$/, '') : null;
}

function ensureDirs(cfg) {
    for (const d of [cfg.home, cfg.queueDir, cfg.deadDir]) fs.mkdirSync(d, { recursive: true });
}

function log(cfg, level, msg, extra = {}) {
    try {
        ensureDirs(cfg);
        fs.appendFileSync(cfg.logFile, JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }) + '\n');
    } catch { /* logging must never break the caller */ }
}

function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// ---------- plan parsing ----------

function statusFromText(text) {
    const t = (text || '').toUpperCase();
    if (/DONE|COMPLETE/.test(t)) return 'done';
    if (/IN[ _-]?PROGRESS/.test(t)) return 'in-progress';
    if (/REVIEW/.test(t)) return 'review';
    if (/PAUSED|BLOCKED/.test(t)) return 'paused';
    if (/TODO|BACKLOG|PLANNED|PENDING|OPEN/.test(t)) return 'todo';
    return null;
}

// Tasks written as "### ID: title" blocks (the format Watchpost's add endpoint writes).
function parseTasks(md) {
    const lines = String(md || '').split('\n');
    const tasks = [];
    let cur = null;
    const header = /^###\s+(~~)?([A-Z]+-\d+)(?:~~)?:\s*(.+?)\s*$/;
    for (const line of lines) {
        const h = line.match(header);
        if (h) {
            const suffix = (h[3].match(/\(([^)]*)\)\s*$/) || [])[1];
            cur = { id: h[2], title: h[3].replace(/\s*\([^)]*\)\s*$/, '').trim(), key: null,
                status: h[1] ? 'done' : statusFromText(suffix) };
            tasks.push(cur);
            continue;
        }
        if (/^#{1,3}\s/.test(line)) { cur = null; continue; }
        if (!cur) continue;
        const k = line.match(/^\*\*Key\*\*:\s*(\S+)/);
        if (k) cur.key = k[1];
        const s = line.match(/^\*\*Status\*\*:\s*(.+)$/);
        if (s && cur.status !== 'done') cur.status = statusFromText(s[1]) || cur.status;
    }
    for (const t of tasks) if (!t.status) t.status = 'todo';
    return tasks;
}

function findTask(md, key) {
    return parseTasks(md).find(t => t.key === key) || null;
}

// ---------- Watchpost API ----------

class TransientError extends Error {}
class PermanentError extends Error {}
// No answer at all (down, timeout, no address): every queued change would fail the same way, so a flush stops.
// A TransientError with an HTTP answer belongs to one change only, and the others go on (14.12).
class UnreachableError extends TransientError {}

function failureOf(error) {
    return error.failure || { kind: error instanceof PermanentError ? 'refused' : 'server_error',
        ...(error.status ? { status: error.status } : {}), operation: 'read', outcomeUnknown: false };
}

function requestError(error, kind, method, status) {
    error.failure = { kind, ...(status ? { status } : {}), operation: method === 'GET' ? 'read' : 'write',
        outcomeUnknown: method !== 'GET' && ['transport_unavailable', 'server_error', 'invalid_response'].includes(kind) };
    return error;
}

async function request(cfg, method, urlPath, body) {
    if (!cfg.baseUrl) throw requestError(new UnreachableError('WATCHPOST_URL is not set (nor ~/.config/watchpost/url)'), 'configuration', method);
    const ctrl = new AbortController();
    // Within a flush, no call runs past the flush's own deadline (cfg.deadlineAt), so a run ends near it.
    const left = cfg.deadlineAt ? Math.max(1, cfg.deadlineAt - Date.now()) : Infinity;
    const timer = setTimeout(() => ctrl.abort(), Math.min(cfg.requestTimeoutMs, left));
    let res, text;
    try {
        res = await fetch(cfg.baseUrl + urlPath, {
            method,
            headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(method === 'GET' ? {} : writeHeaders()) },
            body: body ? JSON.stringify(body) : undefined,
            signal: ctrl.signal,
        });
        text = await res.text();
    } catch (e) {
        // timeout: the address answered too slowly (maybe one slow project); otherwise no connection at all.
        const transport = e.name === 'AbortError' || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(e.cause?.code || e.code);
        throw requestError(Object.assign(new UnreachableError(`Watchpost unreachable (${e.name === 'AbortError' ? 'timeout' : e.message})`),
            e.name === 'AbortError' ? { timeout: true } : { holdsAll: true }), transport ? 'transport_unavailable' : 'configuration', method);
    } finally {
        clearTimeout(timer);
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    // 401: the key is missing or was changed. The change waits in the queue until the key is right; it is not lost.
    // 401 and 429 hold every change alike, so they stop the flush like an unreachable Watchpost.
    if (res.status === 429 || res.status === 401) throw requestError(Object.assign(new UnreachableError(`Watchpost ${res.status}: ${text.slice(0, 200)}`), { holdsAll: true }), res.status === 401 ? 'authorization' : 'rate_limited', method, res.status);
    // A proxy in front of Watchpost (tailscale serve) answers 502/503/504, or a page that is not JSON, when
    // Watchpost itself is down: that is no answer from Watchpost, not a refusal of this one change.
    if ([502, 503, 504].includes(res.status) && json === null) throw requestError(new UnreachableError(`Watchpost unreachable (${res.status} gateway response)`), 'transport_unavailable', method, res.status);
    if (res.status >= 500) throw requestError(Object.assign(new TransientError(`Watchpost ${res.status}: ${text.slice(0, 200)}`), { status: res.status, body: json }), 'server_error', method, res.status);
    if (res.status >= 400) throw requestError(Object.assign(new PermanentError(`Watchpost refused (${res.status}): ${(json && json.error) || text.slice(0, 200)}`), { status: res.status, body: json }), res.status === 403 ? 'authorization' : 'refused', method, res.status);
    if (json === null) throw requestError(new TransientError('Watchpost returned an invalid response'), 'invalid_response', method, res.status);
    return json;
}

// Watchpost falls back to the dashboard's active project for a folder it does not know,
// so a write could land in the wrong plan. Resolve the registered project ourselves and
// always address it by name; an unknown folder is refused instead of guessed.
async function resolveProject(cfg, project, ctx) {
    let list = ctx && ctx.projects;
    if (!list) {
        let j;
        try { j = await request(cfg, 'GET', '/api/projects'); } catch (e) {
            // A refusal of the project list itself (a wrong address answering 404) is no answer about this change.
            if (e instanceof PermanentError) throw Object.assign(new UnreachableError(`Watchpost project list: ${e.message}`), { failure: failureOf(e) });
            throw e;
        }
        list = ((j && j.projects) || []).filter(p => p.root);
        // Watchpost answers an empty list when it could not read its own registry: that is no answer,
        // not "no project is registered" (which would refuse every queued change at once).
        if (!list.length) throw requestError(new UnreachableError('Watchpost answered an empty project list'), 'invalid_response', 'GET');
        if (ctx) ctx.projects = list;
    }
    const resolved = path.resolve(project);
    const all = list;
    const matches = all.filter(p => resolved === p.root || resolved.startsWith(p.root + path.sep));
    if (!matches.length) throw new PermanentError(`${project} is not a registered Watchpost project`);
    const best = matches.sort((a, b) => b.root.length - a.root.length)[0];
    // Projects registered inside this folder: the likely meant ones when the folder itself has no plan.
    const inside = all.filter(p => p.root.startsWith(best.root + path.sep)).map(p => p.name);
    return { name: best.name, inside, root: best.root };
}

// A plan file that does not exist will never appear by retrying (14.12: a change filed under the parent
// folder ai-development failed 139 times with "Failed to read MASTER_PLAN.md" and held 54 others for 14 hours).
function missingPlan(e) {
    if (!(e instanceof TransientError) || !e.body) return false;
    return /Failed to read MASTER_PLAN/i.test(e.body.error || '') && /ENOENT/.test(e.body.details || '');
}

async function fetchPlan(cfg, project, name, inside) {
    if (!name) ({ name, inside } = await resolveProject(cfg, project));
    let j;
    try {
        j = await request(cfg, 'GET', `/api/master-plan?project=${encodeURIComponent(name)}`);
    } catch (e) {
        if (!missingPlan(e)) throw e;
        const hint = inside && inside.length ? `; projects inside it: ${inside.slice(0, 8).join(', ')}` : '';
        throw new PermanentError(`project "${name}" (${project}) has no MASTER_PLAN.md: wrong --project folder?${hint}`);
    }
    if (!j || typeof j.content !== 'string') throw new TransientError('Watchpost returned no plan');
    return j.content;
}

// ---------- operations ----------

function validateOp(op) {
    if (!op || !op.kind) throw new PermanentError('missing kind');
    if (!op.project) throw new PermanentError('missing --project');
    if (!op.key || !/^[a-z0-9][a-z0-9._-]{1,60}$/.test(op.key)) throw new PermanentError('--key must be 2-61 chars of a-z 0-9 . _ -');
    if (op.agent !== undefined && !/^[\p{L}\p{N}][\p{L}\p{N} ._:'"״׳()\-]{0,79}$/u.test(String(op.agent).trim())) {
        throw new PermanentError('--agent: up to 80 letters, digits, spaces and . _ : - \' " ( )');
    }
    if (op.kind === 'add') {
        if (!op.title) throw new PermanentError('missing --title');
        if (op.title.length > 80) throw new PermanentError(`title is ${op.title.length} chars, max 80`);
        if (op.status && !STATUSES.includes(op.status)) throw new PermanentError(`unknown status ${op.status}`);
    } else if (op.kind === 'status') {
        if (!STATUSES.includes(op.to)) throw new PermanentError(`--to must be one of ${STATUSES.join(', ')}`);
    } else {
        throw new PermanentError(`unknown kind ${op.kind}`);
    }
}

function journalSet(cfg, op, id, status) {
    const j = readJson(cfg.journalFile, {});
    j[op.project] = j[op.project] || {};
    j[op.project][op.key] = { id, status, updated: new Date().toISOString() };
    writeAtomic(cfg.journalFile, JSON.stringify(j, null, 2));
}

async function setStatus(cfg, name, id, to, agent, why, evidence) {
    const body = { status: boardStatus(to), project: name };
    if (agent) body.agent = agent;
    if (why) body.why = why;
    if (evidence) body.evidence = evidence;
    await request(cfg, 'POST', `/api/task/${encodeURIComponent(id)}/status`, body);
}

async function findByKey(cfg, name, key) {
    try {
        const j = await request(cfg, 'GET', `/api/task/by-key?project=${encodeURIComponent(name)}&key=${encodeURIComponent(key)}`);
        return j && j.task ? { id: j.task.id, status: j.task.status } : null;
    } catch (e) {
        if (e instanceof PermanentError) return null; // 404: no such key (or a markdown project)
        throw e;
    }
}

// A named agent saying "in progress" again is its sign of life (and claims the task if nobody holds it), so it is sent
// even when the board already shows in progress; plan-db refuses it if another agent holds the task.
const heldBy = (op, want) => !!op.agent && boardStatus(want) === boardStatus('in-progress');

async function applyOp(cfg, op, ctx) {
    validateOp(op);
    const offline = require('./task-offline');
    if (offline.isProvisional(cfg, { project: op.project, agent: op.agent, worktree: op.worktree })) {
        throw Object.assign(new TransientError('Provisional offline work awaits reconciliation; queued change retained'), { deferredOffline: true });
    }
    const { name, inside } = await resolveProject(cfg, op.project, ctx);
    const md = await fetchPlan(cfg, op.project, name, inside);
    // Database-mode projects render their plan without "**Key**:" lines; Watchpost looks the key up instead.
    const existing = findTask(md, op.key) || await findByKey(cfg, name, op.key);
    if (op.kind === 'add') {
        let task = existing;
        if (!task) {
            const description = `**Key**: ${op.key}` + (op.why ? `\n\n${op.why}` : '');
            const r = await request(cfg, 'POST', '/api/task/add', {
                project: name, title: op.title, type: op.type || 'TASK',
                priority: op.priority || 'Medium', lane: op.lane || '', description, key: op.key, why: op.why,
                ...(op.agent ? { agent: op.agent } : {}),
                ...(op.opener ? { opener: op.opener, openedIn: op.openedIn } : {}), // only kept beside the task: it never holds it
            });
            if (!r || !r.task || !r.task.id) throw new TransientError('Watchpost add returned no id');
            task = { id: r.task.id, status: r.task.status || 'todo' };
        }
        const want = op.status || (existing ? null : 'todo');
        if (want && (task.status !== boardStatus(want) || heldBy(op, want))) await setStatus(cfg, name, task.id, want, op.agent, op.agent || want === 'done' ? op.why : undefined, op.evidence);
        journalSet(cfg, op, task.id, want || task.status);
        return { id: task.id, existed: !!existing };
    }
    if (!existing) throw new PermanentError(`no task with key "${op.key}" in this project (add it first)`);
    if (existing.status !== boardStatus(op.to) || heldBy(op, op.to)) await setStatus(cfg, name, existing.id, op.to, op.agent, op.why, op.evidence);
    journalSet(cfg, op, existing.id, op.to);
    return { id: existing.id };
}

// ---------- queue ----------

function enqueue(cfg, op) {
    validateOp(op);
    ensureDirs(cfg);
    const item = { ...op, queuedAt: new Date().toISOString(), attempts: 0 };
    const name = `${String(Date.now()).padStart(15, '0')}-${process.hrtime.bigint().toString().slice(-9)}-${crypto.randomBytes(4).toString('hex')}.json`;
    writeAtomic(path.join(cfg.queueDir, name), JSON.stringify(item));
    return name;
}

function queueFiles(cfg) {
    try { return fs.readdirSync(cfg.queueDir).filter(f => f.endsWith('.json')).sort(); } catch { return []; }
}

function deadFiles(cfg) {
    try { return fs.readdirSync(cfg.deadDir).filter(f => f.endsWith('.json')).sort(); } catch { return []; }
}

function acquireLock(cfg, staleMs = 60000) {
    ensureDirs(cfg);
    try {
        const fd = fs.openSync(cfg.lockFile, 'wx');
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return true;
    } catch {
        try {
            if (Date.now() - fs.statSync(cfg.lockFile).mtimeMs > staleMs) {
                fs.unlinkSync(cfg.lockFile);
                return acquireLock(cfg, staleMs);
            }
        } catch { /* raced with another flusher */ }
        return false;
    }
}

function releaseLock(cfg) { try { fs.unlinkSync(cfg.lockFile); } catch { /* already gone */ } }

// A change that keeps failing with an answer from Watchpost is parked in dead-letter (and so raised by
// reconcile) once Watchpost answered it with a failure this often AND the first such answer is this old.
// Tries while Watchpost gave no answer do not count: they say nothing about the change itself.
const PARK_ATTEMPTS = 20;
const PARK_AGE_MS = 2 * 3600 * 1000;
const COUNT_GAP_MS = 5 * 60 * 1000;
const RESET_GAP_MS = 3 * 3600 * 1000;

// After a change got no proper answer (timeout, a 5xx page that is not JSON, 502-504), ask Watchpost one cheap
// question. If it answers, the failure belongs to that change alone (a slow or broken project, a route that
// threw): hold its task and count it toward parking. If not, Watchpost is down and the flush stops.
async function watchpostAnswers(cfg, ctx) {
    if (ctx.answers !== undefined) return ctx.answers; // asked once per flush
    try {
        const j = await request(cfg, 'GET', '/api/projects');
        const list = ((j && j.projects) || []).filter(p => p.root);
        if (list.length) ctx.projects = list;
        ctx.answers = list.length > 0;
    } catch { ctx.answers = false; }
    return ctx.answers;
}

function toDead(cfg, file, name, item, error, extra = {}) {
    writeAtomic(path.join(cfg.deadDir, name), JSON.stringify({ ...item, error, failedAt: new Date().toISOString(), ...extra }));
    fs.unlinkSync(file);
}

// Sends queued changes. Order only matters within one task (Watchpost project + key): an add must land
// before its status change. So a change Watchpost cannot take right now holds back only its own task (and,
// when its project does not answer in time, that project for the rest of the run); every other change is
// still sent (14.12: one stuck change held 54 of other projects for 14 hours). Tasks with no failure behind
// them go first, so a slow or broken project at the head of the queue cannot eat the deadline of the rest.
// Only when Watchpost gives no answer at all, or refuses the write key (401/429), does the flush stop.
async function flush(cfg, { deadlineMs = 4000, now = () => Date.now() } = {}) {
    const end = Date.now() + deadlineMs;
    // The deadline caps calls only after the first change of this run was tried: that one always gets the full
    // time per call, as before, so a loaded machine still sends at least one change per run (14.12, PC check).
    cfg = { ...cfg, deadlineAt: null };
    const out = { sent: 0, dead: 0, parked: 0, held: 0, pending: 0, busy: false, error: null, results: {} };
    if (!acquireLock(cfg)) { out.busy = true; out.pending = queueFiles(cfg).length; return out; }
    const ctx = { projects: null };     // /api/projects, read once per flush
    const held = new Set();             // tasks with an earlier change still waiting in the queue
    const heldProjects = new Set();     // projects that did not answer one change in time this run
    const seen = new Set();
    const folderKey = it => `${path.resolve(String(it.project))}\u0000${it.key}`;
    const resolveName = async it => {
        try { return (await resolveProject(cfg, it.project, ctx)).name; } catch (e) {
            if (e instanceof UnreachableError) throw e;
            return null; // refused below by applyOp with its reason
        }
    };
    const taskKey = async it => { const n = await resolveName(it); return n ? `${n}\u0000${it.key}` : folderKey(it); };
    // Parks one change and, at once, every later change of the same task still in the queue.
    const park = async (file, name, item, why) => {
        toDead(cfg, file, name, item, why, { parked: true });
        out.parked++;
        log(cfg, 'error', `parked in dead-letter: ${why}`, { op: item });
        const k = await taskKey(item).catch(() => null);
        if (!k) return; // cannot tell which changes share its task: park only this one
        for (const other of queueFiles(cfg)) {
            const f = path.join(cfg.queueDir, other);
            const it = readJson(f, null);
            if (!it || it.key !== item.key || await taskKey(it).catch(() => null) !== k) continue;
            toDead(cfg, f, other, it, `an earlier change of this task was parked (${name}); resend it after fixing that`, { parked: true });
            seen.add(other);
            out.parked++;
            log(cfg, 'error', 'parked behind a parked change of the same task', { op: { kind: it.kind, key: it.key, project: it.project } });
        }
    };
    // Tasks with a failure behind them go last; the order inside each task stays as queued.
    const ordered = async names => {
        const rows = [];
        for (const n of names) {
            const item = readJson(path.join(cfg.queueDir, n), null);
            rows.push({ n, item, k: item ? await taskKey(item) : null });
        }
        const troubled = new Set(rows.filter(r => r.item && r.item.failedAnswers > 0).map(r => r.k));
        return [...rows.filter(r => !troubled.has(r.k)), ...rows.filter(r => troubled.has(r.k))].map(r => r.n);
    };
    try {
        outer: for (;;) {
            // Read the folder again after each pass, so a change queued meanwhile is still sent in this run.
            const fresh = queueFiles(cfg).filter(n => !seen.has(n));
            if (!fresh.length) break;
            let names;
            try { names = await ordered(fresh); } catch (e) {
                // Watchpost did not answer the project list: nothing can be sent now, and nothing is counted.
                const first = readJson(path.join(cfg.queueDir, fresh[0]), {}) || {};
                out.error = e.message;
                log(cfg, 'warn', `will retry: ${e.message}`, { op: { kind: first.kind, key: first.key, project: first.project }, waiting: fresh.length });
                break;
            }
            for (const name of names) {
                seen.add(name);
                if (Date.now() >= end) { out.error = 'deadline reached'; break outer; }
                const file = path.join(cfg.queueDir, name);
                if (!fs.existsSync(file)) continue; // sent, or parked with its task, meanwhile
                const item = readJson(file, null);
                if (!item) {
                    fs.renameSync(file, path.join(cfg.deadDir, name));
                    out.dead++;
                    log(cfg, 'error', 'unreadable queue file moved to dead-letter', { file: name });
                    continue;
                }
                let k = folderKey(item);
                let project = null;
                try {
                    project = await resolveName(item);
                    if (project) k = `${project}\u0000${item.key}`;
                    if (held.has(k) || (project && heldProjects.has(project))) { held.add(k); out.held++; continue; }
                    try { out.results[name] = await applyOp(cfg, item, ctx); } finally { cfg.deadlineAt = end; }
                    fs.unlinkSync(file);
                    out.sent++;
                } catch (e) {
                    if (e.deferredOffline) { held.add(k); out.held++; out.error = e.message; continue; }
                    if (e instanceof PermanentError) {
                        toDead(cfg, file, name, item, e.message);
                        out.dead++;
                        log(cfg, 'error', `refused, moved to dead-letter: ${e.message}`, { op: item });
                        // A refused add means its later status changes can only fail; they are refused in turn.
                        continue;
                    }
                    item.attempts = (item.attempts || 0) + 1;
                    item.lastError = e.message;
                    out.error = e.message;
                    const timeUp = Date.now() >= end;
                    if (e instanceof UnreachableError && (e.holdsAll || timeUp || !await watchpostAnswers(cfg, ctx))) {
                        // No answer, the write key refused, or no time left to tell: nothing is counted against the change.
                        writeAtomic(file, JSON.stringify(item));
                        log(cfg, 'warn', `will retry: ${e.message}`, { op: { kind: item.kind, key: item.key, project: item.project }, attempts: item.attempts });
                        if (timeUp) out.error = 'deadline reached';
                        break outer;
                    }
                    held.add(k);
                    // Watchpost answers but this project did not in time: it waits for the rest of the run.
                    // (A 5xx page for one change holds only its own task.)
                    if (e.timeout && project) heldProjects.add(project);
                    // At most one counted failure per COUNT_GAP_MS, so 20 of them really span hours, however
                    // often agents flush; a quiet gap of hours (an outage) starts the count again.
                    const t = now();
                    const last = item.lastFailedAt ? Date.parse(item.lastFailedAt) : null;
                    if (last !== null && t - last > RESET_GAP_MS) { item.failedAnswers = 0; item.firstFailedAt = null; }
                    if (last === null || t - last >= COUNT_GAP_MS || !item.failedAnswers) {
                        item.failedAnswers = (item.failedAnswers || 0) + 1;
                        item.lastFailedAt = new Date(t).toISOString();
                    }
                    item.firstFailedAt = item.firstFailedAt || new Date(t).toISOString();
                    const failingFor = now() - Date.parse(item.firstFailedAt);
                    if (item.failedAnswers >= PARK_ATTEMPTS && failingFor >= PARK_AGE_MS) {
                        await park(file, name, item, `Watchpost failed it ${item.failedAnswers} times over ${Math.round(failingFor / 60000)} min: ${e.message}`);
                        continue;
                    }
                    writeAtomic(file, JSON.stringify(item));
                    log(cfg, 'warn', `will retry: ${e.message}`, { op: { kind: item.kind, key: item.key, project: item.project }, attempts: item.attempts });
                }
            }
        }
    } finally {
        releaseLock(cfg);
    }
    out.dead += out.parked;
    out.pending = queueFiles(cfg).length;
    return out;
}

// Queue first, then try to send within the deadline. Never throws for network trouble.
async function submit(cfg, op, opts) {
    const name = enqueue(cfg, op);
    const r = await flush(cfg, opts);
    return {
        ...r,
        queued: queueFiles(cfg).includes(name),
        refused: deadFiles(cfg).includes(name),
        result: r.results[name] || null,
    };
}

// ---------- claims: answered at once, never queued (Noam 15.12.2026, watchpost-reliable-claiming) ----------
// An agent must know right away whether it holds a task: a claim that waits in a queue lets it work on a task someone
// else holds. So claim, next, touch, release, handoff and a done with a token go straight to Watchpost and say:
//   0 you hold it (or the change is done), 2 refused (no agent session name, bad arguments), 3 someone else holds it
//   or your token is no longer the current one, 4 Watchpost unreachable (do NOT start work), 5 next found no free task.

const EXIT = { OK: 0, BAD: 2, HELD: 3, UNREACHABLE: 4, NONE_FREE: 5, NOT_FOUND: 6, CONTINUATION: 7 };

// BUG-1725: lean-ctx gives the shells it starts the session names of the agent that was last active on this PC, so a
// Codex session's shell can carry the name of a Claude session beside it. The name is borrowed when the process that
// brought it in, the nearest ancestor that started without it, is lean-ctx and not the agent itself.
function isBorrowed(key, value) {
    try {
        for (let pid = process.ppid; pid > 1;) {
            const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
            if (!env.includes(`${key}=${value}`)) {
                return path.basename(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]) === 'lean-ctx';
            }
            pid = Number(/^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]);
        }
    } catch { /* no /proc (not Linux), or a process that is gone or not ours: nothing says it is borrowed */ }
    return false;
}

const SESSION_VARS = [['CLAUDE_CODE_SESSION_ID', 'claude'], ['CODEX_SESSION_ID', 'codex'], ['CODEX_THREAD_ID', 'codex'], ['CODEX_CONVERSATION_ID', 'codex']];

// One identity per agent session: <tool>:<session-id>. Given, or from the session's own environment.
function agentIdentity(given, env = process.env) {
    if (given && given !== true) return String(given).trim();
    if (env.WP_AGENT_ID) return env.WP_AGENT_ID.trim();
    for (const [key, tool] of SESSION_VARS) if (env[key] && !isBorrowed(key, env[key])) return `${tool}:${env[key]}`;
    return '';
}

function noIdentityMessage(env = process.env) {
    const borrowed = SESSION_VARS.some(([key]) => env[key]);
    return `no agent session name${borrowed ? " (this shell carries another agent's session name, which is not yours)" : ''}: `
        + 'pick one once, <tool>:<8 random letters or digits>, and pass it as --agent on every wp-task call (or set WP_AGENT_ID)';
}

function leaseDir(cfg, agent) { return path.join(cfg.home, 'leases', String(agent).replace(/[^A-Za-z0-9._:-]/g, '_').replace(/:/g, '__')); }
function leaseFile(cfg, agent, project, id) { return path.join(leaseDir(cfg, agent), `${project}__${id}.json`); }
function saveLease(cfg, agent, project, id, data) {
    fs.mkdirSync(leaseDir(cfg, agent), { recursive: true });
    writeAtomic(leaseFile(cfg, agent, project, id), JSON.stringify({ project, id, agent, ...data, savedAt: new Date().toISOString() }));
}
function readLease(cfg, agent, project, id) { return readJson(leaseFile(cfg, agent, project, id), null); }
function dropLease(cfg, agent, project, id) { try { fs.unlinkSync(leaseFile(cfg, agent, project, id)); } catch { /* none */ } }
function myLeases(cfg, agent) {
    try {
        return fs.readdirSync(leaseDir(cfg, agent)).filter(f => f.endsWith('.json')).map(f => readJson(path.join(leaseDir(cfg, agent), f), null)).filter(Boolean);
    } catch { return []; }
}

async function directCall(cfg, method, urlPath, body) {
    try {
        return { code: EXIT.OK, json: await request(cfg, method, urlPath, body) };
    } catch (e) {
        if (e instanceof PermanentError) {
            const code = e.status === 409 ? EXIT.HELD : e.status === 404 ? EXIT.NOT_FOUND : EXIT.BAD;
            return { code, json: e.body || null, error: (e.body && (e.body.message || e.body.error)) || e.message, failure: failureOf(e) };
        }
        return { code: EXIT.UNREACHABLE, json: null, error: e.message, failure: failureOf(e) };
    }
}

// The task id for --id, or for --key (looked up the way add/status do).
async function taskIdFor(cfg, op) {
    if (op.id) return op.id;
    if (!op.key) throw new PermanentError('give --id or --key');
    const { name, inside } = await resolveProject(cfg, op.project);
    const md = await fetchPlan(cfg, op.project, name, inside);
    const t = findTask(md, op.key) || await findByKey(cfg, name, op.key);
    if (!t) throw new PermanentError(`no task with key "${op.key}" in this project`);
    return t.id;
}

// op: { kind: claim|next|touch|release|handoff|done, project, agent, id?, key?, token?, note?, to?, reason?, lane?, priority?, display?, why? }
async function readContext(cfg, name, op) {
    const query = new URLSearchParams({ project: name });
    for (const key of ['id', 'lane', 'priority', 'agent']) if (op[key]) query.set(key, op[key]);
    const result = await directCall(cfg, 'GET', `/api/task/context?${query}`);
    if (result.code === EXIT.OK && (!Array.isArray(result.json?.tasks) || !Array.isArray(result.json?.candidates))) {
        return { code: EXIT.BAD, error: 'Watchpost returned invalid task context; do not start work', failure: { kind: 'invalid_response', operation: 'read', outcomeUnknown: false } };
    }
    if (result.code === EXIT.OK && op.canonicalRoot) {
        const file = contextFile(cfg, op.canonicalRoot);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const observedAt = new Date().toISOString();
        const prior = op.id ? readJson(file, null)?.context?.tasks || [] : [];
        const tasks = new Map(prior.map(t => [t.id, t]));
        for (const task of result.json.tasks) tasks.set(task.id, { ...task, cached_at: observedAt });
        writeAtomic(file, JSON.stringify({ project: name, root: op.canonicalRoot, observedAt,
            context: { ...result.json, tasks: [...tasks.values()] } }));
    }
    return result;
}

function contextFile(cfg, project) {
    return path.join(cfg.home, 'context', crypto.createHash('sha256').update(path.resolve(project)).digest('hex') + '.json');
}
function cachedContext(cfg, project) { return readJson(contextFile(cfg, project), null); }

async function contextOp(cfg, op) {
    if (!op.project) return { code: EXIT.BAD, error: 'missing --project' };
    try {
        const { name, root } = await resolveProject(cfg, op.project);
        return { ...await readContext(cfg, name, { ...op, canonicalRoot: root, agent: agentIdentity(op.agent) }), project: name };
    } catch (e) {
        return { code: e instanceof PermanentError ? EXIT.BAD : EXIT.UNREACHABLE, error: e.message, failure: failureOf(e) };
    }
}

async function claimOp(cfg, op, { onContext } = {}) {
    // A claim waits for its answer (Noam 15.12.2026): many agents at once queue on the project's lock, and a big
    // markdown plan takes a moment to read, so the claim's own time limit is long; a Watchpost that is down still
    // answers "unreachable" at once (no connection).
    cfg = { ...cfg, requestTimeoutMs: Math.max(cfg.requestTimeoutMs, cfg.claimTimeoutMs || 0) };
    const agent = agentIdentity(op.agent);
    if (!op.project) return { code: EXIT.BAD, error: 'missing --project' };
    if (!agent) return { code: EXIT.BAD, error: noIdentityMessage() };
    let name, id, root;
    try {
        ({ name, root } = await resolveProject(cfg, op.project));
        if (op.kind !== 'next') id = await taskIdFor(cfg, op);
    } catch (e) {
        if (e instanceof PermanentError) return { code: EXIT.BAD, error: e.message, failure: failureOf(e) };
        return { code: EXIT.UNREACHABLE, error: e.message, failure: failureOf(e) };
    }
    const requestedId = id;
    let context;
    if (['next', 'claim'].includes(op.kind)) {
        const before = await readContext(cfg, name, { ...op, id, agent, canonicalRoot: root });
        if (before.code !== EXIT.OK) return { ...before, id, project: name, agent };
        context = before.json;
        if (onContext) onContext(context);
        if (op.kind === 'next' && context.candidates.length) {
            return { code: EXIT.CONTINUATION, project: name, agent,
                json: { continuation_required: true, context, message: 'Review saved progress, then use wp-task claim --project <repo> --id <ID>. No task was claimed.' } };
        }
    }
    // The canonical server may accept a board display ID but return its source ID.
    // Keep one local token receipt, so both spellings renew the same ownership.
    if (id && !['claim', 'next'].includes(op.kind)) {
        const saved = readLease(cfg, agent, name, id) || myLeases(cfg, agent).find(l => l.project === name && l.aliases?.includes(id));
        if (saved) id = saved.id;
    }
    const base = { project: name, agent };
    const tokenFor = () => op.token || (readLease(cfg, agent, name, id) || {}).token;
    let r;
    if (op.kind === 'next') {
        r = await directCall(cfg, 'POST', '/api/task/next', { ...base, lane: op.lane, priority: op.priority, display: op.display, why: op.why });
        if (r.code === EXIT.OK && r.json && r.json.none_free) return { code: EXIT.NONE_FREE, json: r.json };
        if (r.code === EXIT.OK && r.json && r.json.id) { id = r.json.id; }
    } else if (op.kind === 'claim') {
        r = await directCall(cfg, 'POST', `/api/task/${encodeURIComponent(id)}/claim`, { ...base, display: op.display, why: op.why });
    } else if (['touch', 'release', 'handoff'].includes(op.kind)) {
        r = await directCall(cfg, 'POST', `/api/task/${encodeURIComponent(id)}/lease`, { ...base, action: op.kind, token: tokenFor(),
            note: op.note, to: op.to, reason: op.reason, branch: op.branch, worktree: op.worktree, pr: op.pr, next: op.next });
    } else if (op.kind === 'done') {
        r = await directCall(cfg, 'POST', `/api/task/${encodeURIComponent(id)}/status`, { ...base, status: 'done', token: tokenFor(), why: op.why || op.note, evidence: op.evidence });
    } else {
        return { code: EXIT.BAD, error: `unknown ${op.kind}` };
    }
    if (r.code === EXIT.OK && r.json?.id) id = r.json.id;
    if (r.code === EXIT.OK && r.json && r.json.token && id) {
        const previous = readLease(cfg, agent, name, id);
        const aliases = [...new Set([...(previous?.aliases || []), ...(r.json.aliases || []), requestedId].filter(value => typeof value === 'string' && value && value !== id))];
        saveLease(cfg, agent, name, id, { token: r.json.token, generation: r.json.generation, expires_at: r.json.expires_at, aliases });
    }
    if ((r.code === EXIT.OK && ['release', 'handoff', 'done'].includes(op.kind)) || r.code === EXIT.HELD) {
        if (id && op.kind !== 'claim' && op.kind !== 'next') dropLease(cfg, agent, name, id);
    }
    if (r.code === EXIT.OK && op.kind === 'touch' && r.json) {
        const l = readLease(cfg, agent, name, id);
        if (l) saveLease(cfg, agent, name, id, { ...l, expires_at: r.json.expires_at });
    }
    return { ...r, ...(context ? { json: { ...r.json, context } } : {}), id, project: name, agent };
}

// The heartbeat: renew every lease this agent session holds (wp-task touch --all; the hook runs it every 10 min).
async function touchAll(cfg, agentGiven) {
    const agent = agentIdentity(agentGiven);
    const out = [];
    for (const l of myLeases(cfg, agent)) {
        if (cfg.deadlineAt && Date.now() >= cfg.deadlineAt) {
            out.push({ id: l.id, project: l.project, code: EXIT.UNREACHABLE, error: 'Renewal deadline reached; ownership unconfirmed',
                failure: { kind: 'transport_unavailable', operation: 'write', outcomeUnknown: false } });
            continue;
        }
        let r = await directCall(cfg, 'POST', `/api/task/${encodeURIComponent(l.id)}/lease`, { project: l.project, agent, action: 'touch', token: l.token });
        if (cfg.verifyLeaseAck && r.code === EXIT.OK && (r.json?.ok !== true || r.json.id !== l.id ||
            r.json.holder !== agent || r.json.generation !== l.generation || !(Date.parse(r.json.expires_at) > Date.now()))) {
            r = { code: EXIT.UNREACHABLE, error: 'Invalid renewal acknowledgement; ownership unconfirmed',
                failure: { kind: 'invalid_response', operation: 'write', outcomeUnknown: true } };
        }
        if (r.code === EXIT.OK) saveLease(cfg, agent, l.project, l.id, { ...l, expires_at: r.json && r.json.expires_at });
        else if (r.code === EXIT.HELD || r.code === EXIT.BAD || r.code === EXIT.NOT_FOUND) dropLease(cfg, agent, l.project, l.id);
        out.push({ id: l.id, project: l.project, code: r.code, error: r.error, ...(r.failure ? { failure: r.failure } : {}) });
    }
    return { agent, leases: out };
}

// ---------- reconcile ----------

const DRIFT_KEY = 'wp-task-drift';

function errorsSince(cfg, since) {
    let n = 0;
    let text = '';
    try { text = fs.readFileSync(cfg.logFile, 'utf8'); } catch { return 0; }
    for (const line of text.split('\n')) {
        if (!line) continue;
        try {
            const e = JSON.parse(line);
            if (e.level === 'error' && Date.parse(e.ts) >= since) n++;
        } catch { /* skip bad line */ }
    }
    return n;
}

async function reconcile(cfg, { now = Date.now(), staleDays = 7, stuckMinutes = 30, flagProject = null } = {}) {
    const issues = [];
    const fl = await flush(cfg, { deadlineMs: 20000 });
    for (const f of queueFiles(cfg)) {
        const it = readJson(path.join(cfg.queueDir, f), {});
        const age = (now - Date.parse(it.queuedAt || 0)) / 60000;
        if (age > stuckMinutes) issues.push(`Waiting in queue ${Math.round(age)} min: ${it.kind} "${it.key}" (${it.lastError || 'not sent yet'})`);
    }
    for (const f of deadFiles(cfg)) {
        const it = readJson(path.join(cfg.deadDir, f), {});
        issues.push(`${it.parked ? 'Parked after failing again and again' : 'Refused by Watchpost'}: ${it.kind} "${it.key}": ${it.error || 'unreadable change'}`);
    }
    const journal = readJson(cfg.journalFile, {});
    for (const [project, keys] of Object.entries(journal)) {
        let md;
        try { md = await fetchPlan(cfg, project); } catch (e) { issues.push(`Cannot read the plan of ${path.basename(project)}: ${e.message}`); continue; }
        const tasks = parseTasks(md);
        for (const [key, rec] of Object.entries(keys)) {
            if (key === DRIFT_KEY) continue;
            const t = tasks.find(x => x.key === key);
            if (!t) { issues.push(`Task "${key}" (${rec.id}) is missing from the plan of ${path.basename(project)}`); continue; }
            if (t.status !== boardStatus(rec.status)) issues.push(`Task "${key}" (${t.id}) shows ${t.status} on the board, last reported ${rec.status}`);
            const ageDays = (now - Date.parse(rec.updated)) / 86400000;
            if (rec.status === 'in-progress' && ageDays > staleDays) issues.push(`Task "${key}" (${t.id}) in progress with no update for ${Math.floor(ageDays)} days`);
        }
    }
    const errors = errorsSince(cfg, now - 86400000);
    if (errors) issues.push(`${errors} sync error(s) in the last 24 hours (see the log)`);

    const stamp = new Date(now).toISOString();
    const report = [`# Task sync check — ${stamp}`, '', issues.length ? `${issues.length} issue(s):` : 'All in sync.', '',
        ...issues.map(i => `- ${i}`), '', `Queue sent now: ${fl.sent}, still waiting: ${fl.pending}.`, ''].join('\n');
    ensureDirs(cfg);
    writeAtomic(cfg.reportFile, report);
    log(cfg, issues.length ? 'warn' : 'info', `reconcile: ${issues.length} issue(s)`);

    // Make drift visible on the board itself, and close that task again once everything is clean.
    if (flagProject) {
        const known = (journal[flagProject] || {})[DRIFT_KEY];
        if (issues.length) {
            await submit(cfg, { kind: 'add', project: flagProject, key: DRIFT_KEY, type: 'BUG', priority: 'High',
                title: 'Task sync drift: check the daily sync report',
                why: `Found by the daily task sync check on ${stamp.slice(0, 10)}:\n${issues.map(i => `- ${i}`).join('\n')}`,
                status: 'todo' }, { deadlineMs: 4000 });
        } else if (known && known.status !== 'done') {
            await submit(cfg, { kind: 'status', project: flagProject, key: DRIFT_KEY, to: 'done', why: 'The daily task sync check found no differences', evidence: `daily check of ${stamp}: 0 differences` }, { deadlineMs: 4000 });
        }
    }
    return { issues, report };
}

module.exports = {
    config, parseTasks, findTask, enqueue, flush, submit, reconcile, applyOp, queueFiles, deadFiles,
    claimOp, contextOp, cachedContext, touchAll, agentIdentity, noIdentityMessage, myLeases, EXIT,
    TransientError, PermanentError, UnreachableError, STATUSES, DRIFT_KEY, PARK_ATTEMPTS, PARK_AGE_MS, COUNT_GAP_MS,
};
