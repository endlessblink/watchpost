'use strict';
// Writes for database-mode projects (`plan-db init`): their tasks live in <root>/.watchpost/db.sqlite and
// MASTER_PLAN.md is only a rendering of it, so the markdown write path would be silently lost.
// plan-db stays the only writer (locking, event log, re-render); this module only calls it and reads.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');

const TO_DB = { todo: 'open', 'in-progress': 'in_progress', review: 'in_progress', paused: 'blocked', blocked: 'blocked', done: 'done' };
const TO_BOARD = { open: 'todo', in_progress: 'in-progress', blocked: 'paused', done: 'done', dropped: 'done' };
const TO_PRIORITY = { high: 'high', p0: 'high', p1: 'high', medium: 'normal', normal: 'normal', p2: 'normal', low: 'low', p3: 'low' };
const KEY_PREFIX = 'key:';

function dbPath(root) { return path.join(root, '.watchpost', 'db.sqlite'); }

function readOnly(root, fn) {
    const file = dbPath(root);
    if (!fs.existsSync(file)) return null;
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try { return fn(db); } finally { db.close(); }
}

function isDbFirst(root) {
    try {
        return !!readOnly(root, db => {
            const row = db.prepare("select value from plan_meta where key = 'mode'").get();
            return row && row.value === 'db_first';
        });
    } catch { return false; }
}

function findByKey(root, key) {
    return readOnly(root, db => {
        const row = db.prepare(
            "select t.id, t.title, t.status from plan_events e join tasks t on t.id = e.task_id " +
            "where e.action = 'add' and (e.reason = ? or substr(e.reason, 1, length(?)) = ?) order by e.id limit 1"
        ).get(KEY_PREFIX + key, KEY_PREFIX + key + ' ', KEY_PREFIX + key + ' '); // not LIKE: "_" in a key would match any letter
        return row ? { id: row.id, title: row.title, status: TO_BOARD[row.status] || row.status } : null;
    });
}

function planDb(root, args, env = process.env) {
    const bin = env.PLAN_DB_PATH || path.join(os.homedir(), '.local', 'bin', 'plan-db');
    const out = execFileSync('python3', [bin, '--cwd', root, ...args], { encoding: 'utf8', timeout: 15000 });
    const last = out.trim().split('\n').pop();
    return JSON.parse(last);
}

// Who writes (Noam 13.12, agents hand tasks to each other): each agent writes under its own name. Since 15.12 only an
// agent session (<tool>:<session-id>) can hold a task; without a name the write is Watchpost's own ("watchpost-api"),
// which never takes a hold.
const DEFAULT_AGENT = 'watchpost-api';
const AGENT_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._:'"״׳()\-]{0,79}$/u;
function agentName(agent) {
    if (agent === undefined || agent === null || String(agent).trim() === '') return DEFAULT_AGENT;
    const a = String(agent).trim();
    if (!AGENT_RE.test(a)) throw new Error(`agent name not allowed: ${a.slice(0, 40)}`);
    return a;
}

// Which session opened the task and in which folder. It is a fact beside the task, not a name on it, so one that is not usable is left out.
function openedBy(opener, folder) {
    if (typeof opener !== 'string' || !/^[a-z]+:[A-Za-z0-9._-]{4,80}$/.test(opener)) return [];
    const where = typeof folder === 'string' && folder.length < 1000 && !/[\u0000-\u001f]/.test(folder) ? folder : '';
    return [`--opener=${opener}`, ...(where ? [`--opened-in=${where}`] : [])];
}

function add(root, { title, key, lane, priority, why, agent, opener, openedIn }, env) {
    if (key) {
        const found = findByKey(root, key);
        if (found) return { ...found, existed: true };
    }
    const reason = (key ? `${KEY_PREFIX}${key} ` : '') + (why || 'added via Watchpost API');
    const r = planDb(root, ['add', title, '--lane', lane || 'general',
        '--priority', TO_PRIORITY[String(priority || '').toLowerCase()] || 'normal',
        `--by=${agentName(agent)}`, `--why=${reason.trim()}`, ...openedBy(opener, openedIn)], env);
    return { id: r.id, title, status: TO_BOARD[r.status] || 'todo', existed: false };
}

// A held task moves only with its holder's token (Noam 15.12.2026); a claim (in progress by an agent session) returns it.
function setStatus(root, id, boardStatus, why, env, agent, token, evidence) {
    const to = TO_DB[boardStatus];
    if (!to) throw new Error(`unknown status ${boardStatus}`);
    const r = planDb(root, ['status', id, to, `--by=${agentName(agent)}`, `--why=${why || `status ${boardStatus} via Watchpost API`}`,
        ...(token ? [`--token=${token}`] : []), ...(evidence ? [`--evidence=${evidence}`] : [])], env);
    return { id: r.id, status: TO_BOARD[r.status] || boardStatus, ...(r.token ? { token: r.token, generation: r.generation } : {}) };
}

module.exports = { dbPath, readOnly, isDbFirst, findByKey, add, setStatus, agentName, TO_DB, TO_BOARD };
