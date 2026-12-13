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

async function request(cfg, method, urlPath, body) {
    if (!cfg.baseUrl) throw new TransientError('WATCHPOST_URL is not set (nor ~/.config/watchpost/url)');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.requestTimeoutMs);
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
        throw new TransientError(`Watchpost unreachable (${e.name === 'AbortError' ? 'timeout' : e.message})`);
    } finally {
        clearTimeout(timer);
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    // 401: the key is missing or was changed. The change waits in the queue until the key is right; it is not lost.
    if (res.status >= 500 || res.status === 429 || res.status === 401) throw new TransientError(`Watchpost ${res.status}: ${text.slice(0, 200)}`);
    if (res.status >= 400) throw new PermanentError(`Watchpost refused (${res.status}): ${(json && json.error) || text.slice(0, 200)}`);
    return json;
}

// Watchpost falls back to the dashboard's active project for a folder it does not know,
// so a write could land in the wrong plan. Resolve the registered project ourselves and
// always address it by name; an unknown folder is refused instead of guessed.
async function projectName(cfg, project) {
    const j = await request(cfg, 'GET', '/api/projects');
    const resolved = path.resolve(project);
    const matches = ((j && j.projects) || []).filter(p => p.root && (resolved === p.root || resolved.startsWith(p.root + path.sep)));
    if (!matches.length) throw new PermanentError(`${project} is not a registered Watchpost project`);
    return matches.sort((a, b) => b.root.length - a.root.length)[0].name;
}

async function fetchPlan(cfg, project, name) {
    name = name || await projectName(cfg, project);
    const j = await request(cfg, 'GET', `/api/master-plan?project=${encodeURIComponent(name)}`);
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

async function setStatus(cfg, name, id, to, agent, why) {
    const body = { status: boardStatus(to), project: name };
    if (agent) body.agent = agent;
    if (why) body.why = why;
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

async function applyOp(cfg, op) {
    validateOp(op);
    const name = await projectName(cfg, op.project);
    const md = await fetchPlan(cfg, op.project, name);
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
            });
            if (!r || !r.task || !r.task.id) throw new TransientError('Watchpost add returned no id');
            task = { id: r.task.id, status: r.task.status || 'todo' };
        }
        const want = op.status || (existing ? null : 'todo');
        if (want && (task.status !== boardStatus(want) || heldBy(op, want))) await setStatus(cfg, name, task.id, want, op.agent, op.agent ? op.why : undefined);
        journalSet(cfg, op, task.id, want || task.status);
        return { id: task.id, existed: !!existing };
    }
    if (!existing) throw new PermanentError(`no task with key "${op.key}" in this project (add it first)`);
    if (existing.status !== boardStatus(op.to) || heldBy(op, op.to)) await setStatus(cfg, name, existing.id, op.to, op.agent, op.agent ? op.why : undefined);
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

// Sends queued changes in order. Stops at the first one Watchpost cannot take right now,
// so a later status change never overtakes the add it depends on.
async function flush(cfg, { deadlineMs = 4000 } = {}) {
    const end = Date.now() + deadlineMs;
    const out = { sent: 0, dead: 0, pending: 0, busy: false, error: null, results: {} };
    if (!acquireLock(cfg)) { out.busy = true; out.pending = queueFiles(cfg).length; return out; }
    try {
        for (;;) {
            const files = queueFiles(cfg);
            if (!files.length) break;
            if (Date.now() >= end) { out.error = 'deadline reached'; break; }
            const name = files[0];
            const file = path.join(cfg.queueDir, name);
            const item = readJson(file, null);
            if (!item) {
                fs.renameSync(file, path.join(cfg.deadDir, name));
                out.dead++;
                log(cfg, 'error', 'unreadable queue file moved to dead-letter', { file: name });
                continue;
            }
            try {
                out.results[name] = await applyOp(cfg, item);
                fs.unlinkSync(file);
                out.sent++;
            } catch (e) {
                if (e instanceof PermanentError) {
                    writeAtomic(path.join(cfg.deadDir, name), JSON.stringify({ ...item, error: e.message, failedAt: new Date().toISOString() }));
                    fs.unlinkSync(file);
                    out.dead++;
                    log(cfg, 'error', `refused, moved to dead-letter: ${e.message}`, { op: item });
                    continue;
                }
                item.attempts = (item.attempts || 0) + 1;
                item.lastError = e.message;
                writeAtomic(file, JSON.stringify(item));
                out.error = e.message;
                log(cfg, 'warn', `will retry: ${e.message}`, { op: { kind: item.kind, key: item.key, project: item.project }, attempts: item.attempts });
                break;
            }
        }
    } finally {
        releaseLock(cfg);
    }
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
        issues.push(`Refused by Watchpost: ${it.kind} "${it.key}": ${it.error || 'unreadable change'}`);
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
            await submit(cfg, { kind: 'status', project: flagProject, key: DRIFT_KEY, to: 'done' }, { deadlineMs: 4000 });
        }
    }
    return { issues, report };
}

module.exports = {
    config, parseTasks, findTask, enqueue, flush, submit, reconcile, applyOp, queueFiles, deadFiles,
    TransientError, PermanentError, STATUSES, DRIFT_KEY,
};
