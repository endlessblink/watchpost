'use strict';
// Board door: a small public, key-protected way for agents that cannot reach Noam's PC (claude.ai project chats and
// their threads) to log and keep up to date the tasks of ONE project on the Watchpost board (Noam 09.12.2026).
//
// Safety (Noam asked "is the door safe?"):
// - One key per project. The project comes from the key, never from the request, so a key can only touch its own
//   project's tasks. Keys are stored only as SHA-256 hashes; revoking one is one command.
// - Task tracking only: add, change status, done, cancel/superseded, list. Nothing here deletes a task, runs code,
//   starts a build or hands work to the factory. There is no takeover or requeue: a quiet task just stays as it is.
// - Strict input: known fields only, fixed status words, short limits on every text, at most LIMITS.maxTasks a project.
// - Rate limits per key and per address (bad keys too), and every call (allowed or refused) goes to an audit log.
// - The hub listens only on 127.0.0.1; Caddy (HTTPS) forwards only /watchpost/api/board/* to it.
// The PC is the source of truth for the board. It pulls from here with its own sync key (bin/wp-board pull), applies
// each change through the same path agents use on the PC (wp-task), and reports back what the board shows.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { readForUpdate } = require('../lib/read-for-update');

const STATUSES = ['todo', 'in-progress', 'review', 'paused', 'blocked', 'done', 'cancelled'];
const OPEN = ['todo', 'in-progress', 'review', 'paused', 'blocked'];
const LIMITS = { title: 80, note: 6000, maxTasks: 2000, bodyBytes: 32768, perKeyPerMin: 120, badPerIpPerMin: 10, auditDays: 180 };
const KEY_RE = /^[a-z0-9][a-z0-9._-]{1,60}$/;          // same task-key rule as wp-task
const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const HOW = path.resolve(__dirname, '../docs/board-door.md');

class DoorError extends Error { constructor(code, message) { super(message); this.code = code; } }
const now = () => new Date().toISOString();
const hash = key => crypto.createHash('sha256').update(String(key)).digest('hex');

function boardHome(home) {
    return path.resolve(home || process.env.WATCHPOST_BOARD_HOME
        || path.join(process.env.WATCHPOST_FACTORY_HOME || path.join(os.homedir(), '.local/share/watchpost-factory'), 'board'));
}

// ---------- keys: { keys: [{ name, role: "project"|"sync", project, hash, created }] } ----------
const keysFile = home => path.join(home, 'board-keys.json');
function readKeys(home) { try { return JSON.parse(fs.readFileSync(keysFile(home), 'utf8')).keys || []; } catch { return []; } }
function writeKeys(home, keys) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const tmp = keysFile(home) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ keys }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, keysFile(home));
}
function normProject(p) {
    const v = String(p || '').trim().toLowerCase();
    if (!PROJECT_RE.test(v)) throw new DoorError(400, 'project: lowercase letters, digits, . _ - (up to 48)');
    return v;
}
function addKey(home, { project, role = 'project', name } = {}) {
    if (!['project', 'sync'].includes(role)) throw new Error('role: project or sync');
    const proj = role === 'project' ? normProject(project) : null;
    name = name || (role === 'sync' ? 'pc-sync' : proj);
    if (!/^[A-Za-z0-9._-]{1,48}$/.test(name)) throw new Error('key name: letters, digits, . _ - (up to 48)');
    readForUpdate(keysFile(home)); // unreadable: stop, or every other key would be lost
    const old = readKeys(home).find(k => k.name === name);
    if (old && (old.role !== role || old.project !== proj)) throw new Error(`a key named "${name}" already exists for ${old.project || 'the PC sync'}; pick another name or revoke it first`);
    const key = `wpb_${crypto.randomBytes(32).toString('base64url')}`;
    const keys = readKeys(home).filter(k => k.name !== name);   // adding again replaces (rotates) that key
    keys.push({ name, role, project: proj, hash: hash(key), created: now() });
    writeKeys(home, keys);
    return key;
}
function removeKey(home, name) {
    readForUpdate(keysFile(home));
    const keys = readKeys(home);
    const left = keys.filter(k => k.name !== name);
    writeKeys(home, left);
    return keys.length - left.length;
}
function whoIs(home, key) {
    if (!key || !String(key).startsWith('wpb_')) return null;
    const h = Buffer.from(hash(key));
    const k = readKeys(home).find(x => x.hash && x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), h));
    return k ? { name: k.name, role: k.role, project: k.project } : null;
}

// ---------- store ----------
class Board {
    constructor(home) {
        this.home = boardHome(home);
        fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
        this.db = new Database(path.join(this.home, 'board.sqlite'));
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('busy_timeout = 5000');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS tasks (
                project TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'Medium', superseded_by TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1, applied_version INTEGER NOT NULL DEFAULT 0,
                board_id TEXT NOT NULL DEFAULT '', board_status TEXT NOT NULL DEFAULT '', board_seen_at TEXT NOT NULL DEFAULT '',
                refused TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (project, key));
            CREATE TABLE IF NOT EXISTS audit (
                n INTEGER PRIMARY KEY, at TEXT NOT NULL, who TEXT NOT NULL, project TEXT NOT NULL DEFAULT '',
                action TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL);`);
    }
    close() { this.db.close(); }

    audit(e) {
        this.db.prepare('INSERT INTO audit(at,who,project,action,task,ip,outcome) VALUES(?,?,?,?,?,?,?)')
            .run(now(), e.who || '-', e.project || '', e.action, String(e.task || '').slice(0, 64), e.ip || '', String(e.outcome).slice(0, 300));
    }
    pruneAudit(days = LIMITS.auditDays) {
        this.db.prepare('DELETE FROM audit WHERE at < ?').run(new Date(Date.now() - days * 864e5).toISOString());
    }
    auditLog({ project, limit = 100 } = {}) {
        return project
            ? this.db.prepare('SELECT * FROM audit WHERE project=? ORDER BY n DESC LIMIT ?').all(project, limit)
            : this.db.prepare('SELECT * FROM audit ORDER BY n DESC LIMIT ?').all(limit);
    }

    get(project, key) { return this.db.prepare('SELECT * FROM tasks WHERE project=? AND key=?').get(project, key) || null; }
    list(project, { state = 'open' } = {}) {
        const rows = this.db.prepare('SELECT * FROM tasks WHERE project=? ORDER BY updated_at DESC').all(project);
        return state === 'all' ? rows : rows.filter(r => OPEN.includes(r.status));
    }

    // Create, or update an existing task with the same key (sending the same add twice never makes two tasks).
    upsert(project, who, body) {
        const b = clean(body, ['key', 'title', 'status', 'note', 'priority']);
        const key = taskKey(b.key);
        const old = this.get(project, key);
        const title = b.title === undefined ? old?.title : text(b.title, 'title', LIMITS.title, true);
        if (!title) throw new DoorError(400, 'title: required (up to 80 characters)');
        const status = b.status === undefined ? (old?.status || 'todo') : statusWord(b.status);
        const note = b.note === undefined ? (old?.note || '') : text(b.note, 'note', LIMITS.note);
        const priority = b.priority === undefined ? (old?.priority || 'Medium') : priorityWord(b.priority);
        if (!old) {
            const n = this.db.prepare('SELECT COUNT(*) c FROM tasks WHERE project=?').get(project).c;
            if (n >= LIMITS.maxTasks) throw new DoorError(409, `this project already holds ${LIMITS.maxTasks} tasks`);
            this.db.prepare(`INSERT INTO tasks(project,key,title,status,note,priority,created_at,updated_at,created_by,updated_by)
                VALUES(?,?,?,?,?,?,?,?,?,?)`).run(project, key, title, status, note, priority, now(), now(), who, who);
            return { task: view(this.get(project, key)), created: true };
        }
        if (old.title === title && old.status === status && old.note === note && old.priority === priority) return { task: view(old), created: false };
        this.db.prepare(`UPDATE tasks SET title=?,status=?,note=?,priority=?,superseded_by=CASE WHEN ?='cancelled' THEN superseded_by ELSE '' END,
            updated_at=?,updated_by=?,version=version+1,refused='' WHERE project=? AND key=?`)
            .run(title, status, note, priority, status, now(), who, project, key);
        return { task: view(this.get(project, key)), created: false };
    }

    setStatus(project, who, key, body, forced) {
        const b = clean(body, forced ? ['note', 'superseded_by'] : ['status', 'note']);
        key = taskKey(key);
        const old = this.get(project, key);
        if (!old) throw new DoorError(404, `no task "${key}" in this project (add it first)`);
        const status = forced || statusWord(b.status);
        const note = b.note === undefined ? old.note : text(b.note, 'note', LIMITS.note);
        let sup = '';
        if (status === 'cancelled' && b.superseded_by !== undefined && b.superseded_by !== '') {
            sup = taskKey(b.superseded_by);
            if (sup === key) throw new DoorError(400, 'superseded_by: another task, not this one');
        }
        if (old.status === status && old.note === note && old.superseded_by === sup) return { task: view(old) };
        this.db.prepare(`UPDATE tasks SET status=?,note=?,superseded_by=?,updated_at=?,updated_by=?,version=version+1,refused=''
            WHERE project=? AND key=?`).run(status, note, sup, now(), who, project, key);
        return { task: view(this.get(project, key)) };
    }

    // ---- the PC's side ----
    pending(limit = 200) {
        return this.db.prepare('SELECT * FROM tasks WHERE version > applied_version ORDER BY updated_at LIMIT ?').all(limit);
    }
    openOnBoard() {
        return this.db.prepare(`SELECT project, key FROM tasks WHERE applied_version > 0 AND refused = '' AND status IN (${OPEN.map(() => '?').join(',')})`).all(...OPEN);
    }
    applied(b) {
        const project = normProject(b.project), key = taskKey(b.key);
        const t = this.get(project, key);
        if (!t) throw new DoorError(404, 'no such task');
        const version = Number(b.version);
        if (!Number.isInteger(version) || version < 1) throw new DoorError(400, 'version: the version that was applied');
        if (b.error) {
            // A refusal stops retrying this version (and shows in the task); a newer change from the agent tries again.
            this.db.prepare('UPDATE tasks SET refused=?, applied_version=? WHERE project=? AND key=? AND version=?')
                .run(text(String(b.error), 'error', 300), version, project, key, version);
            return { ok: true };
        }
        this.db.prepare(`UPDATE tasks SET applied_version=MAX(applied_version,?), board_id=COALESCE(NULLIF(?,''),board_id), refused=''
            WHERE project=? AND key=?`).run(version, String(b.board_id || '').slice(0, 40), project, key);
        return { ok: true };
    }
    // What the board shows now. When nothing from the agent is still waiting, a change Noam made on the board wins.
    boardStatus(b) {
        const project = normProject(b.project);
        const map = b.statuses && typeof b.statuses === 'object' ? b.statuses : {};
        let changed = 0;
        for (const [k, s] of Object.entries(map).slice(0, 500)) {
            if (!KEY_RE.test(k) || !STATUSES.includes(s)) continue;
            const t = this.get(project, k);
            if (!t) continue;
            this.db.prepare('UPDATE tasks SET board_status=?, board_seen_at=? WHERE project=? AND key=?').run(s, now(), project, k);
            // The board has no "blocked" or "cancelled": paused stands for blocked, done for cancelled.
            const same = s === t.status || (s === 'paused' && t.status === 'blocked') || (s === 'done' && t.status === 'cancelled');
            if (!same && t.version === t.applied_version && !t.refused) {
                this.db.prepare("UPDATE tasks SET status=?, updated_at=?, updated_by='board' WHERE project=? AND key=?").run(s, now(), project, k);
                changed++;
            }
        }
        return { ok: true, changed };
    }
}

function view(r) {
    if (!r) return null;
    const onBoard = r.refused ? `refused: ${r.refused}` : r.applied_version >= r.version ? 'on the board' : 'waiting for the PC';
    return {
        key: r.key, title: r.title, status: r.status, note: r.note, priority: r.priority,
        ...(r.superseded_by ? { superseded_by: r.superseded_by } : {}),
        created_at: r.created_at, updated_at: r.updated_at, updated_by: r.updated_by,
        board: { state: onBoard, id: r.board_id || null, status: r.board_status || null },
    };
}
function clean(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DoorError(400, 'send a JSON object');
    const extra = Object.keys(body).filter(k => !allowed.includes(k));
    if (extra.length) throw new DoorError(400, `unknown field(s): ${extra.join(', ')}; allowed: ${allowed.join(', ')}`);
    return body;
}
function taskKey(k) {
    const v = String(k ?? '').trim();
    if (!KEY_RE.test(v)) throw new DoorError(400, 'key: 2-61 characters of a-z 0-9 . _ - (a stable name for the task)');
    return v;
}
function text(v, field, max, required = false) {
    if (typeof v !== 'string') throw new DoorError(400, `${field}: text`);
    const s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
    if (required && !s) throw new DoorError(400, `${field}: required`);
    if (s.length > max) throw new DoorError(400, `${field}: ${s.length} characters, at most ${max}`);
    return s;
}
function statusWord(s) {
    if (!STATUSES.includes(s)) throw new DoorError(400, `status: one of ${STATUSES.join(', ')}`);
    return s;
}
function priorityWord(p) {
    if (!['High', 'Medium', 'Low'].includes(p)) throw new DoorError(400, 'priority: High, Medium or Low');
    return p;
}

// ---------- rate limits (in memory; a restart forgets them, which only makes them kinder) ----------
function limiter() {
    const hits = new Map();
    return (bucket, max) => {
        const t = Date.now(), list = (hits.get(bucket) || []).filter(x => t - x < 60000);
        list.push(t); hits.set(bucket, list);
        if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(x => t - x < 60000)) hits.delete(k);
        return list.length <= max;
    };
}
// Caddy sets X-Forwarded-For from the real client (Cloudflare adds CF-Connecting-IP). Used only for limits and audit.
const clientIp = req => String(req.get('cf-connecting-ip') || (req.get('x-forwarded-for') || '').split(',')[0] || req.socket?.remoteAddress || '').trim().slice(0, 64);

// ---------- HTTP ----------
function mountBoardDoor(app, { home } = {}) {
    const dir = boardHome(home);
    const allow = limiter();
    const express = require('express');
    const router = express.Router();
    router.use(express.json({ limit: LIMITS.bodyBytes }));

    router.get('/how', (req, res) => {
        res.type('text/markdown').set('Cache-Control', 'no-store');
        try { res.send(fs.readFileSync(HOW, 'utf8')); } catch { res.status(404).send('missing docs/board-door.md'); }
    });

    const door = (action, role, fn) => (req, res) => {
        const ip = clientIp(req);
        res.set('Cache-Control', 'no-store');
        const raw = String(req.get('authorization') || '');
        const who = whoIs(dir, raw.replace(/^Bearer\s+/i, '').trim());
        const board = new Board(dir);
        try {
            if (!who) {
                if (!allow(`ip:${ip}:bad`, LIMITS.badPerIpPerMin)) { board.audit({ action, ip, outcome: '429 too many bad keys' }); return res.status(429).json({ error: 'too many tries; wait a minute' }); }
                board.audit({ action, ip, outcome: raw ? '401 unknown key' : '401 no key' });
                return res.status(401).json({ error: 'a key is needed: Authorization: Bearer <key> (ask Noam for one)', how: '/api/board/how' });
            }
            if (who.role !== role) { board.audit({ who: who.name, project: who.project, action, ip, outcome: '403 wrong kind of key' }); return res.status(403).json({ error: 'this key cannot do that' }); }
            if (!allow(`key:${who.name}`, LIMITS.perKeyPerMin)) { board.audit({ who: who.name, project: who.project, action, ip, outcome: '429 rate limit' }); return res.status(429).json({ error: `at most ${LIMITS.perKeyPerMin} calls a minute; wait a little` }); }
            // The server's own JSON parser may have read the body first (up to 100 kB): hold this door to its own limit.
            if (Number(req.get('content-length') || 0) > LIMITS.bodyBytes) throw new DoorError(413, `body over ${LIMITS.bodyBytes} bytes`);
            const out = fn(board, who, req);
            board.audit({ who: who.name, project: who.project || req.body?.project || '', action, task: req.params.key || req.body?.key || '', ip, outcome: 'ok' });
            res.json(out);
        } catch (e) {
            const code = e instanceof DoorError ? e.code : 500;
            try { board.audit({ who: who?.name, project: who?.project || '', action, task: req.params.key || '', ip, outcome: `${code} ${e.message}` }); } catch { /* the audit must not hide the answer */ }
            res.status(code).json({ error: code === 500 ? 'the board door failed; try again later' : e.message });
        } finally { board.close(); }
    };

    // An agent's own project only: the project always comes from its key.
    router.get('/tasks', door('list', 'project', (b, who, req) => ({ project: who.project, tasks: b.list(who.project, { state: req.query.state === 'all' ? 'all' : 'open' }).map(view) })));
    router.get('/tasks/:key', door('get', 'project', (b, who, req) => {
        const t = b.get(who.project, taskKey(req.params.key));
        if (!t) throw new DoorError(404, 'no such task');
        return { task: view(t) };
    }));
    router.post('/tasks', door('add', 'project', (b, who, req) => b.upsert(who.project, who.name, req.body)));
    router.post('/tasks/:key/status', door('status', 'project', (b, who, req) => b.setStatus(who.project, who.name, req.params.key, req.body)));
    router.post('/tasks/:key/done', door('done', 'project', (b, who, req) => b.setStatus(who.project, who.name, req.params.key, req.body || {}, 'done')));
    router.post('/tasks/:key/cancel', door('cancel', 'project', (b, who, req) => b.setStatus(who.project, who.name, req.params.key, req.body || {}, 'cancelled')));

    // The PC's sync key only.
    router.get('/sync/pending', door('sync-pending', 'sync', b => ({ tasks: b.pending(), open: b.openOnBoard() })));
    router.post('/sync/applied', door('sync-applied', 'sync', (b, who, req) => b.applied(req.body || {})));
    router.post('/sync/board-status', door('sync-board', 'sync', (b, who, req) => b.boardStatus(req.body || {})));

    // A body that is not JSON, or too big, gets a plain answer instead of a stack trace.
    router.use((err, req, res, next) => {
        if (!err) return next();
        res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: err.type === 'entity.too.large' ? `body over ${LIMITS.bodyBytes} bytes` : 'send valid JSON' });
    });

    app.use('/api/board', router);
    const b = new Board(dir); try { b.pruneAudit(); } finally { b.close(); }
}

module.exports = { mountBoardDoor, Board, DoorError, addKey, removeKey, readKeys, whoIs, boardHome, view, STATUSES, OPEN, LIMITS };
