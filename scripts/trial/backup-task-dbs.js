#!/usr/bin/env node
'use strict';
// Nightly, checked backup of Watchpost's own task data (trial, Noam 12.12.2026). The factory backup copies only the
// factory's databases; the tasks themselves live in each project's .watchpost/db.sqlite, and the changelog in
// data/changelog.db. Each is copied with SQLite's online backup (whole even mid-write), then the copy is opened and
// checked (integrity_check + it can be read). One folder a day, 14 days kept. Results go to the trial log.
//   node scripts/trial/backup-task-dbs.js [--dest DIR] [--keep 14] [--projects FILE]
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const W = path.resolve(__dirname, '..', '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const DEST = path.resolve(arg('--dest', process.env.WATCHPOST_TASK_BACKUPS || path.join(os.homedir(), '.local', 'share', 'watchpost-backups')));
const KEEP = Number(arg('--keep', 14)) || 14;
const LOG = process.env.WATCHPOST_TRIAL_LOG || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'watchpost-trial', 'events.jsonl');
const log = o => { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n'); } catch { /* never fail on the log */ } };

function roots() {
    const file = arg('--projects', path.join(W, 'projects.json'));
    let list = [];
    try { list = (JSON.parse(fs.readFileSync(file, 'utf8')).projects || []).map(p => p.root).filter(Boolean); } catch { /* none */ }
    return [...new Set(list.map(r => path.resolve(r)))];
}
function sources() {
    const out = [];
    for (const r of roots()) { const f = path.join(r, '.watchpost', 'db.sqlite'); if (fs.existsSync(f)) out.push(f); }
    const own = path.join(W, '.watchpost', 'db.sqlite'); if (fs.existsSync(own) && !out.includes(own)) out.push(own);
    const ch = path.join(W, 'data', 'changelog.db'); if (fs.existsSync(ch)) out.push(ch);
    return out;
}
const nameOf = src => src.replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '__');

function verify(file) {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
        const ok = db.pragma('integrity_check', { simple: true });
        if (ok !== 'ok') return { ok: false, why: String(ok) };
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
        let rows = 0; for (const t of tables) rows += db.prepare(`SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`).get().n;
        return { ok: true, tables: tables.length, rows };
    } finally { db.close(); }
}

async function main() {
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(DEST, day);
    fs.mkdirSync(dir, { recursive: true });
    const results = [];
    for (const src of sources()) {
        const dest = path.join(dir, nameOf(src) + (src.endsWith('.sqlite') ? '' : '.sqlite'));
        const tmp = dest + '.part';
        let r;
        try {
            fs.rmSync(tmp, { force: true });
            const db = new Database(src, { readonly: true, fileMustExist: true, timeout: 10000 });
            try { await db.backup(tmp); } finally { db.close(); }
            const c = new Database(tmp); try { c.pragma('journal_mode = DELETE'); } finally { c.close(); }
            r = verify(tmp);
        } catch (e) { r = { ok: false, why: e.message.split('\n')[0] }; }
        if (r.ok) fs.renameSync(tmp, dest); else fs.rmSync(tmp, { force: true });
        for (const x of ['-wal', '-shm', '-journal']) fs.rmSync(tmp + x, { force: true });
        results.push({ src, ...r });
    }
    const days = fs.readdirSync(DEST).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    for (const d of days.slice(0, Math.max(0, days.length - KEEP))) fs.rmSync(path.join(DEST, d), { recursive: true, force: true });
    const bad = results.filter(r => !r.ok);
    const summary = { kind: bad.length ? 'backup-failed' : 'backup', day, copied: results.length - bad.length, failed: bad.length,
        rows: results.reduce((n, r) => n + (r.rows || 0), 0), bad: bad.map(b => `${b.src}: ${b.why}`).slice(0, 10) };
    log(summary);
    console.log(JSON.stringify(summary));
    process.exit(results.length && !bad.length ? 0 : 1);
}
main().catch(e => { log({ kind: 'backup-failed', why: e.message }); console.error(e.message); process.exit(1); });
