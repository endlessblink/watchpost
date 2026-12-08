'use strict';
// AI Work Factory state on disk, never in an agent's memory: one SQLite file per factory home, plus one folder
// per project for contracts (hidden checks) and run logs. A crash or a fresh agent loses nothing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

function factoryHome(home) {
    return path.resolve(home || process.env.WATCHPOST_FACTORY_HOME || path.join(os.homedir(), '.local/share/watchpost-factory'));
}
const now = () => new Date().toISOString();

class Store {
    constructor(home) {
        this.home = factoryHome(home);
        fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
        this.db = new Database(path.join(this.home, 'factory.sqlite'));
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('busy_timeout = 5000');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS runs (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, attempt INTEGER NOT NULL,
                builder TEXT NOT NULL, branch TEXT NOT NULL, copy TEXT NOT NULL, status TEXT NOT NULL,
                started_at TEXT NOT NULL, ended_at TEXT, seconds REAL, spend REAL NOT NULL DEFAULT 0,
                claimed_done INTEGER NOT NULL DEFAULT 0, head TEXT, error TEXT NOT NULL DEFAULT '', pid INTEGER);
            CREATE TABLE IF NOT EXISTS verdicts (
                id INTEGER PRIMARY KEY, run INTEGER NOT NULL, checker TEXT NOT NULL, result TEXT NOT NULL,
                reasons TEXT NOT NULL, at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS releases (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', sha TEXT NOT NULL,
                result TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS questions (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
                question TEXT NOT NULL, safety INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
                answer TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, answered_at TEXT);
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
                detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
        `);
        // Sign-in source of each run's agent (added 11.11.2026; older records have none).
        const cols = this.db.prepare("SELECT name FROM pragma_table_info('runs')").all().map(c => c.name);
        if (!cols.includes('signin')) this.db.exec("ALTER TABLE runs ADD COLUMN signin TEXT NOT NULL DEFAULT ''");
        // The version a run's private copy started from (added 11.11.2026).
        if (!cols.includes('base')) this.db.exec("ALTER TABLE runs ADD COLUMN base TEXT");
    }
    projectDir(project) {
        const dir = path.join(this.home, project);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
    }
    event(project, task, kind, detail = '') {
        this.db.prepare('INSERT INTO events(project,task,kind,detail,at) VALUES(?,?,?,?,?)').run(project, task || '', kind, String(detail).slice(0, 4000), now());
    }
    ask(project, task, kind, question, { safety = false } = {}) {
        const open = this.db.prepare("SELECT id FROM questions WHERE project=? AND task=? AND kind=? AND status='open'").get(project, task || '', kind);
        if (open) return open.id;
        return this.db.prepare('INSERT INTO questions(project,task,kind,question,safety,at) VALUES(?,?,?,?,?,?)')
            .run(project, task || '', kind, question, safety ? 1 : 0, now()).lastInsertRowid;
    }
    answer(id, answer) {
        this.db.prepare("UPDATE questions SET status='answered', answer=?, answered_at=? WHERE id=?").run(answer, now(), id);
    }
    // Extra attempts Noam granted a task by answering "retry" (each grants one more than limits.attempts).
    // A limit set for one task only (Noam's coordinator 8.12.2026: the Desk duplicate-message task gets 30 stall minutes,
    // the project default stays). The newest 'limit' event for that key wins; null when none.
    taskLimit(project, task, key) {
        const rows = this.db.prepare("SELECT detail FROM events WHERE project=? AND task=? AND kind='limit' ORDER BY id DESC").all(project, task || '');
        for (const r of rows) { try { const d = JSON.parse(r.detail); if (d.key === key) return Number(d.value) > 0 ? Number(d.value) : null; } catch { /* not ours */ } }
        return null;
    }
    retries(project, task) {
        return this.db.prepare("SELECT COUNT(*) n FROM events WHERE project=? AND task=? AND kind='retry'").get(project, task || '').n;
    }
    openQuestions(project) {
        return this.db.prepare(`SELECT * FROM questions WHERE status='open' ${project ? 'AND project=?' : ''} ORDER BY safety DESC, id`).all(...(project ? [project] : []));
    }
    close() { this.db.close(); }
}

module.exports = { Store, factoryHome, now };
