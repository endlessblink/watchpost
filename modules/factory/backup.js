'use strict';
// Nightly backup of the factory's databases (reliability stage 1, Noam 09.12.2026): the factory store with its shadow
// ledger and the release ledger (factory.sqlite), and every other *.sqlite in the factory home. Each is copied with
// SQLite's online backup (the same as the sqlite3 shell's .backup, never cp: a copy taken mid-write is still whole),
// then the copy is checked with PRAGMA integrity_check. One folder a day under backups/, 14 days kept.
// The monthly restore drill restores the newest backup into a temporary folder and checks that it opens, is whole and
// holds the factory's tables. Results are kept as events, so a backup that stopped working is seen.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const defaultHome = () => process.env.WATCHPOST_FACTORY_HOME || path.join(os.homedir(), '.local', 'share', 'watchpost-factory');

function databases(home) {
    const out = [];
    const walk = (dir, depth) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory() && depth < 2 && !['backups', 'shadow'].includes(e.name)) walk(p, depth + 1);
            else if (e.isFile() && e.name.endsWith('.sqlite')) out.push(p);
        }
    };
    walk(home, 0);
    return out;
}
const integrity = file => {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try { return db.pragma('integrity_check', { simple: true }); } finally { db.close(); }
};
function note(home, kind, detail) {
    try {
        const { Store } = require('./store');
        const s = new Store(home);
        try { s.event('', '', kind, JSON.stringify(detail).slice(0, 2000)); } finally { s.close(); }
    } catch { /* the store itself may be what is broken: the result is still returned */ }
}

async function backup({ home = defaultHome(), keepDays = 14, day = new Date().toISOString().slice(0, 10) } = {}) {
    home = path.resolve(home);
    const dir = path.join(home, 'backups', day);
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    for (const src of databases(home)) {
        const dest = path.join(dir, path.relative(home, src).replace(/\//g, '__'));
        const tmp = `${dest}.part`;
        fs.rmSync(tmp, { force: true });
        let check;
        try {
            const db = new Database(src, { readonly: true, fileMustExist: true });
            try { await db.backup(tmp); } finally { db.close(); }
            // A copy is one self-contained file: no write-ahead log beside it.
            const c = new Database(tmp);
            try { c.pragma('journal_mode = DELETE'); } finally { c.close(); }
            check = integrity(tmp);
        } catch (e) { check = `could not copy: ${e.message}`; }
        if (check === 'ok') fs.renameSync(tmp, dest); else fs.rmSync(tmp, { force: true });
        for (const x of ['-wal', '-shm']) fs.rmSync(`${tmp}${x}`, { force: true });
        files.push({ db: path.relative(home, src), ok: check === 'ok', check, bytes: check === 'ok' ? fs.statSync(dest).size : 0 });
    }
    // Keep the newest keepDays days.
    const days = fs.readdirSync(path.join(home, 'backups')).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    const removed = days.slice(0, Math.max(0, days.length - keepDays));
    for (const d of removed) fs.rmSync(path.join(home, 'backups', d), { recursive: true, force: true });
    const r = { ok: files.length > 0 && files.every(f => f.ok), day, files, removed };
    note(home, r.ok ? 'backup' : 'backup-failed', r);
    return r;
}

async function restoreDrill({ home = defaultHome(), need = ['events', 'runs', 'shadow_tasks'] } = {}) {
    home = path.resolve(home);
    const root = path.join(home, 'backups');
    const days = fs.existsSync(root) ? fs.readdirSync(root).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
    if (!days.length) { const r = { ok: false, why: 'no backup to restore' }; note(home, 'restore-drill-failed', r); return r; }
    const day = days[days.length - 1];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-restore-'));
    const files = [];
    try {
        for (const f of fs.readdirSync(path.join(root, day)).filter(n => n.endsWith('.sqlite'))) {
            const restored = path.join(tmp, f);
            const src = new Database(path.join(root, day, f), { readonly: true, fileMustExist: true });
            try { await src.backup(restored); } finally { src.close(); }
            const check = integrity(restored);
            const db = new Database(restored, { readonly: true });
            let tables = [];
            try { tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name); } finally { db.close(); }
            const missing = f === 'factory.sqlite' ? need.filter(t => !tables.includes(t)) : [];
            files.push({ db: f, ok: check === 'ok' && !missing.length, check, tables: tables.length, missing });
        }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    const r = { ok: files.length > 0 && files.every(f => f.ok), day, files };
    note(home, r.ok ? 'restore-drill' : 'restore-drill-failed', r);
    return r;
}

module.exports = { databases, backup, restoreDrill };
