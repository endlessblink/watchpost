'use strict';
// AI Work Factory inbox: the one door every agent uses to hand work to the factory, from anywhere and on any model
// (Claude, Codex, a phone chat bot, a script). Plain HTTP with a per-agent key; nothing agent-specific.
//
//   agent  -> POST /api/factory/inbox            { project, words }    -> { id: "REQ-12", status: "queued" }
//   agent  -> GET  /api/factory/inbox/REQ-12                           -> status, result, what it waits for
//   runner -> POST /api/factory/inbox/claim       { projects: [...] }  -> the oldest queued request it can work on
//   runner -> POST /api/factory/inbox/REQ-12/heartbeat { note }        (at least every 30 minutes)
//   runner -> POST /api/factory/inbox/REQ-12/finish    { status, result }
//
// The factory, not the agent, owns a request once it is in: a runner that goes quiet past the stall limit loses it,
// it goes back to the queue for another runner, and after the attempt limit it stops and asks Noam once.
// Requests live in the factory's own SQLite file (store.js), never in an agent's memory.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { now } = require('./store');
const { readForUpdate } = require('../../lib/read-for-update');

const STATUSES = ['queued', 'working', 'done', 'needs-noam', 'failed', 'cancelled', 'seen'];
const FINISHED = ['done', 'needs-noam', 'failed', 'cancelled'];
const DEFAULTS = { stallMinutes: 60, attempts: 3 };

function ensureTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS requests (
            n INTEGER PRIMARY KEY, project TEXT NOT NULL, words TEXT NOT NULL, agent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued', runner TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
            task TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, claimed_at TEXT, heartbeat_at TEXT, finished_at TEXT, reported_at TEXT);
    `);
    // Where to send the result back to the agent that asked (added 08.12.2026).
    const cols = db.prepare("SELECT name FROM pragma_table_info('requests')").all().map(c => c.name);
    if (!cols.includes('callback')) db.exec("ALTER TABLE requests ADD COLUMN callback TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('called_back_at')) db.exec('ALTER TABLE requests ADD COLUMN called_back_at TEXT');
    // What Noam is asked (kind + text) and his answer (added 08.12.2026).
    if (!cols.includes('decision')) db.exec("ALTER TABLE requests ADD COLUMN decision TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('answer')) db.exec("ALTER TABLE requests ADD COLUMN answer TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('callback_tries')) db.exec('ALTER TABLE requests ADD COLUMN callback_tries INTEGER NOT NULL DEFAULT 0');
    // Work an agent registers and does itself ("doing": "self"), with its own quiet limit (added 08.12.2026).
    if (!cols.includes('stall_minutes')) db.exec('ALTER TABLE requests ADD COLUMN stall_minutes INTEGER');
    // Lease number: a new one on every claim, so a stale holder with the same name is refused (review 08.12).
    if (!cols.includes('lease')) {
        db.exec('ALTER TABLE requests ADD COLUMN lease INTEGER NOT NULL DEFAULT 0');
        db.exec("UPDATE requests SET lease=1 WHERE status='working'"); // work held before leases existed: lease 1
    }
    // Work found in git that nobody registered ("doing": "seen"), one row per project + commit (added 09.12.2026).
    if (!cols.includes('sha')) db.exec("ALTER TABLE requests ADD COLUMN sha TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('branch')) db.exec("ALTER TABLE requests ADD COLUMN branch TEXT NOT NULL DEFAULT ''");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS requests_seen_sha ON requests(project, sha) WHERE sha != ''");
}
const MAX_STALL = 1440;
function stallOk(v) {
    if (v === undefined || v === null || v === '') return null;
    const m = Number(v);
    if (!Number.isInteger(m) || m < 10 || m > MAX_STALL) throw new InboxError(400, `stall_minutes: a whole number from 10 to ${MAX_STALL}`);
    return m;
}

// A callback is an https address (or http on this machine): the result goes straight back to the agent that asked.
function callbackOk(url) {
    if (!url) return true;
    try {
        const u = new URL(url);
        return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
    } catch { return false; }
}

const rid = n => `REQ-${n}`;
const num = id => { const m = /^REQ-(\d+)$/.exec(String(id || '')); return m ? Number(m[1]) : null; };
const json = t => { try { return t ? JSON.parse(t) : null; } catch { return null; } };
function view(r) {
    if (!r) return null;
    const { n, decision, answer, ...rest } = r;
    return { id: rid(n), ...rest, decision: json(decision), answer: json(answer) };
}
const DECISION_KINDS = ['release', 'question', 'stuck', 'symptom', 'owner', 'handed-back', 'reconnect'];

class Inbox {
    constructor(store, { stallMinutes = DEFAULTS.stallMinutes, attempts = DEFAULTS.attempts, clock = () => Date.now() } = {}) {
        Object.assign(this, { store, db: store.db, stallMinutes, attempts, clock });
        ensureTables(this.db);
    }
    at() { return new Date(this.clock()).toISOString(); }
    row(id) { const n = num(id); return n === null ? null : this.db.prepare('SELECT * FROM requests WHERE n=?').get(n); }
    get(id) { return view(this.row(id)); }
    list({ status, project, limit = 50 } = {}) {
        const where = [], args = [];
        if (status) { where.push('status=?'); args.push(status); }
        if (project) { where.push('project=?'); args.push(project); }
        return this.db.prepare(`SELECT * FROM requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY n DESC LIMIT ?`)
            .all(...args, Math.max(1, Math.min(500, Number(limit) || 50))).map(view);
    }

    // doing: "self" registers work the agent does itself: it starts as working with the agent as its runner, the agent
    // sends heartbeats and finishes it with its own key. If it goes quiet past its limit, the factory takes it over.
    // doing: "seen" records work found in git that nobody registered (sha = the commit). Never claimed by a runner;
    // the same commit seen again (from the PC or the VPS) returns the first record with duplicate: true.
    submit({ agent, project, words, callback = '', doing = '', stall_minutes = null, sha = '', branch = '' }) {
        callback = String(callback || '').trim();
        if (!callbackOk(callback) || callback.length > 2000) throw new InboxError(400, 'callback: an https address the result is sent to when the request ends');
        project = String(project || '').trim();
        words = String(words || '').trim();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(project)) throw new InboxError(400, 'project: the factory name of a project (letters, digits, . _ -)');
        if (!words) throw new InboxError(400, 'words: what should be built or fixed, in plain words');
        if (words.length > 20000) throw new InboxError(400, 'words: at most 20000 characters');
        if (doing && !['self', 'factory', 'seen'].includes(doing)) throw new InboxError(400, 'doing: "self" (you do it and report), "seen" (work found in git) or "factory" (default)');
        if (doing === 'seen') {
            sha = String(sha || '').trim().toLowerCase();
            if (!/^[0-9a-f]{40}$/.test(sha)) throw new InboxError(400, 'sha: the full 40-character commit id');
            branch = String(branch || '').slice(0, 200);
            const had = this.db.prepare('SELECT n FROM requests WHERE project=? AND sha=?').get(project, sha);
            if (had) return { ...this.get(rid(had.n)), duplicate: true };
            const t = this.at();
            const n = this.db.prepare("INSERT INTO requests(project,words,agent,callback,created_at,status,sha,branch,finished_at) VALUES(?,?,?,?,?,'seen',?,?,?)").run(project, words, agent, '', t, sha, branch, t).lastInsertRowid;
            this.store.event(project, rid(n), 'unregistered', `${agent} saw ${sha.slice(0, 9)}${branch ? ' on ' + branch : ''}: ${words.replace(/\s+/g, ' ').slice(0, 200)}`);
            return this.get(rid(n));
        }
        const stall = stallOk(stall_minutes);
        const n = this.db.prepare('INSERT INTO requests(project,words,agent,callback,created_at,stall_minutes) VALUES(?,?,?,?,?,?)').run(project, words, agent, callback, this.at(), stall).lastInsertRowid;
        this.store.event(project, rid(n), 'request', `${agent}: ${words.replace(/\s+/g, ' ').slice(0, 300)}`);
        if (doing === 'self') {
            const t = this.at();
            this.db.prepare("UPDATE requests SET status='working', runner=?, attempts=1, claimed_at=?, heartbeat_at=?, lease=lease+1 WHERE n=?").run(agent, t, t, n);
            this.store.event(project, rid(n), 'claimed', `${agent} does it itself`);
        }
        return this.get(rid(n));
    }

    // The oldest queued request for one of the runner's projects ("*" = any). One at a time per request.
    claim({ runner, projects = ['*'] }) {
        this.sweep();
        const any = projects.includes('*');
        const take = this.db.transaction(() => {
            const r = any
                ? this.db.prepare("SELECT * FROM requests WHERE status='queued' ORDER BY n LIMIT 1").get()
                : this.db.prepare(`SELECT * FROM requests WHERE status='queued' AND project IN (${projects.map(() => '?').join(',')}) ORDER BY n LIMIT 1`).get(...projects);
            if (!r) return null;
            const t = this.at();
            this.db.prepare("UPDATE requests SET status='working', runner=?, attempts=attempts+1, claimed_at=?, heartbeat_at=?, lease=lease+1 WHERE n=? AND status='queued'").run(runner, t, t, r.n);
            return r.n;
        });
        const n = take();
        if (n === null) return null;
        const r = this.row(rid(n));
        this.store.event(r.project, rid(n), 'claimed', `${runner}, attempt ${r.attempts}`);
        return view(r);
    }

    // lease: the number the claim gave. When given (always over HTTP) it must be the current one.
    owned(id, runner, lease = null) {
        const r = this.row(id);
        if (!r) throw new InboxError(404, 'no such request');
        if (r.status !== 'working' || r.runner !== runner) throw new InboxError(409, `${rid(r.n)} is ${r.status}${r.runner ? ' with ' + r.runner : ''}, not working with ${runner}`);
        if (lease !== null && Number(lease) !== r.lease) throw new InboxError(409, `${rid(r.n)}: lease ${lease} is old (current ${r.lease}); this work was taken over`);
        return r;
    }
    heartbeat(id, runner, { note = '', task = '', stall_minutes = null, lease = null } = {}) {
        const r = this.owned(id, runner, lease);
        const stall = stallOk(stall_minutes);
        this.db.prepare('UPDATE requests SET heartbeat_at=?, note=?, task=?, stall_minutes=COALESCE(?, stall_minutes) WHERE n=?').run(this.at(), String(note).slice(0, 2000) || r.note, String(task || r.task).slice(0, 64), stall, r.n);
        if (note && note !== r.note) this.store.event(r.project, rid(r.n), 'progress', String(note).slice(0, 500));
        return this.get(id);
    }
    finish(id, runner, { status, result = '', task = '', decision = null, lease = null }) {
        if (!['done', 'needs-noam', 'failed', 'queued'].includes(status)) throw new InboxError(400, 'status: done, needs-noam, failed, or queued (give it back)');
        const r = this.owned(id, runner, lease);
        if (status === 'queued') return this.release(r, `${runner} gave it back: ${result}`);
        if (status === 'failed' && r.attempts < this.attempts) return this.release(r, `attempt ${r.attempts} failed: ${result}`);
        if (status === 'failed') { this.close(r, 'needs-noam', `stopped after ${r.attempts} attempts: ${result}`, task, { kind: 'stuck' }); return this.get(id); }
        if (status === 'needs-noam') {
            const kind = DECISION_KINDS.includes(decision?.kind) ? decision.kind : 'question';
            this.close(r, status, result, task, { kind });
            return this.get(id);
        }
        this.close(r, status, result, task);
        return this.get(id);
    }
    // Noam's answer to a request that waits for him. Reject or drop closes it; anything else puts it back in the
    // queue with his answer, for the runner to act on (release, send to an agent, try again with his words).
    answer(id, { value, label = '', card = '' } = {}, by = 'noam') {
        const r = this.row(id);
        if (!r) throw new InboxError(404, 'no such request');
        if (r.status !== 'needs-noam') throw new InboxError(409, `${rid(r.n)} is ${r.status}, not waiting for Noam`);
        value = String(value || '').trim();
        if (!/^(approve|reject|retry|drop|own|route:[A-Za-z0-9._-]{1,64})$/.test(value)) throw new InboxError(400, 'value: approve, reject, retry, drop, own, or route:NAME');
        if (card && json(r.decision)?.used_cards?.includes(String(card).slice(0, 128))) throw new InboxError(409, `${rid(r.n)}: this card's answer was already used; this is a new question`);
        const a = { value, label: String(label || value).slice(0, 2000), by, at: this.at(), ...(card ? { card: String(card).slice(0, 128) } : {}) };
        this.db.prepare('UPDATE requests SET answer=?, reported_at=COALESCE(reported_at, ?) WHERE n=?').run(JSON.stringify(a), this.at(), r.n);
        this.db.prepare("UPDATE questions SET status='answered', answer=?, answered_at=? WHERE project=? AND task=? AND kind='request' AND status='open'").run(a.label, this.at(), r.project, rid(r.n));
        this.store.event(r.project, rid(r.n), 'answered', `${by}: ${value}${a.label !== value ? ' — ' + a.label.slice(0, 300) : ''}`);
        if (value === 'reject' || value === 'drop') { this.close(this.row(id), 'cancelled', `Noam: ${a.label}`); return this.get(id); }
        this.db.prepare("UPDATE requests SET status='queued', runner='', attempts=0, finished_at=NULL, reported_at=NULL, called_back_at=NULL, callback_tries=0, note=? WHERE n=?").run(`Noam answered: ${a.label}`.slice(0, 2000), r.n);
        return this.get(id);
    }
    cancel(id, why = '') {
        const r = this.row(id);
        if (!r) throw new InboxError(404, 'no such request');
        if (FINISHED.includes(r.status)) return this.get(id);
        this.close(r, 'cancelled', why || 'cancelled');
        return this.get(id);
    }
    release(r, why) {
        if (r.attempts >= this.attempts) {
            this.close(r, 'needs-noam', `stopped after ${r.attempts} attempts. Last: ${why}`, '', { kind: 'stuck' });
            return this.get(rid(r.n));
        }
        this.db.prepare("UPDATE requests SET status='queued', runner='', note=? WHERE n=?").run(String(why).slice(0, 2000), r.n);
        this.store.event(r.project, rid(r.n), 'requeued', why);
        return this.get(rid(r.n));
    }
    close(r, status, result, task = '', decision = null) {
        // Asking Noam again is a new question: his earlier answer (kept in the events) must not stand in for the next one.
        // The card that carried it is remembered as used, so one approval never releases twice.
        if (status === 'needs-noam') {
            const used = [...(json(r.decision)?.used_cards || []), json(r.answer)?.card].filter(Boolean);
            if (used.length) decision = { ...decision, used_cards: [...new Set(used)] };
            this.db.prepare("UPDATE requests SET answer='', reported_at=NULL WHERE n=?").run(r.n);
        }
        this.db.prepare('UPDATE requests SET status=?, result=?, task=?, finished_at=?, decision=? WHERE n=?').run(status, String(result).slice(0, 8000), String(task || r.task).slice(0, 64), this.at(), decision ? JSON.stringify(decision) : '', r.n);
        this.store.event(r.project, rid(r.n), status, String(result).slice(0, 500));
        if (status === 'needs-noam') this.store.ask(r.project, rid(r.n), 'request', `${rid(r.n)} from ${r.agent}: ${String(result).slice(0, 400)}`);
    }

    // Watchdog: a runner that has not reported within the stall limit loses the request.
    sweep() {
        const quiet = r => r.stall_minutes || this.stallMinutes;
        const stale = this.db.prepare("SELECT * FROM requests WHERE status='working'").all()
            .filter(r => r.heartbeat_at < new Date(this.clock() - quiet(r) * 60000).toISOString());
        for (const r of stale) this.release(r, `${r.runner} went quiet for over ${quiet(r)} minutes`);
        return stale.map(r => rid(r.n));
    }

    // Finished requests not yet reported to Noam (the notifier marks them).
    unreported() { return this.db.prepare(`SELECT * FROM requests WHERE status IN ('done','needs-noam','failed') AND reported_at IS NULL ORDER BY n`).all().map(view); }
    // Finished requests whose agent asked to be called back and has not been reached yet (5 tries).
    callbacksDue() { return this.db.prepare(`SELECT * FROM requests WHERE status IN ('done','needs-noam','failed','cancelled') AND callback!='' AND called_back_at IS NULL AND callback_tries < 5 ORDER BY n`).all().map(view); }
    calledBack(id, ok) {
        if (ok) this.db.prepare('UPDATE requests SET called_back_at=? WHERE n=?').run(this.at(), num(id));
        else this.db.prepare('UPDATE requests SET callback_tries=callback_tries+1 WHERE n=?').run(num(id));
    }
    markReported(id) { this.db.prepare('UPDATE requests SET reported_at=? WHERE n=?').run(this.at(), num(id)); }
}

// The code version a hub or runner runs (git commit of its folder), so a runner on other code refuses to work.
const versions = new Map();
function codeVersion(dir = path.resolve(__dirname, '../..')) {
    if (!versions.has(dir)) {
        let v = '';
        try { v = require('child_process').execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { v = ''; }
        versions.set(dir, v);
    }
    return versions.get(dir);
}

class InboxError extends Error { constructor(code, message) { super(message); this.code = code; } }

// Keys: one per agent or runner, stored only as a SHA-256 hash in <factory home>/inbox-keys.json.
// { "keys": [{ "name": "phone-chat", "role": "agent"|"runner", "hash": "...", "created": "..." }] }
const hash = key => crypto.createHash('sha256').update(String(key)).digest('hex');
function keysFile(home) { return path.join(home, 'inbox-keys.json'); }
function readKeys(home) {
    try { return JSON.parse(fs.readFileSync(keysFile(home), 'utf8')).keys || []; } catch { return []; }
}
// To change the keys: a file that cannot be read stops the change instead of losing every other key.
function keysToChange(home) { readForUpdate(keysFile(home)); return readKeys(home); }
function writeKeys(home, keys) {
    const tmp = `${keysFile(home)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ keys }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, keysFile(home));
}
function addKey(home, { name, role = 'agent' }) {
    if (!/^[A-Za-z0-9._-]{1,48}$/.test(name || '')) throw new Error('key name: letters, digits, . _ - (up to 48)');
    if (!['agent', 'runner'].includes(role)) throw new Error('role: agent or runner');
    const keys = keysToChange(home).filter(k => k.name !== name);
    const key = `wpf_${crypto.randomBytes(24).toString('base64url')}`;
    keys.push({ name, role, hash: hash(key), created: now() });
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    writeKeys(home, keys);
    return key;
}
function removeKey(home, name) {
    const keys = keysToChange(home);
    const left = keys.filter(k => k.name !== name);
    writeKeys(home, left);
    return keys.length - left.length;
}
function whoIs(home, key) {
    if (!key) return null;
    const h = hash(key);
    const k = readKeys(home).find(x => x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
    return k ? { name: k.name, role: k.role } : null;
}

module.exports = { codeVersion, Inbox, InboxError, STATUSES, FINISHED, DEFAULTS, callbackOk, addKey, removeKey, readKeys, whoIs, rid, num };
