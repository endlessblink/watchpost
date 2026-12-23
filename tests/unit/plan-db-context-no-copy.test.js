// 20.12: `plan-db context` copied TermFleet's whole canonical plan store (2.1 GB) to a temp folder on every call. On a
// busy disk that outran wp-task's timeout, so every claim said "Watchpost unreachable", and each killed call left its
// copy behind. The context answer must come from reading the store in place.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync, spawn, execFile } = require('node:child_process');
const { createCanonicalPlan } = require('../fixtures/canonical-claim-plan.cjs');
const repo = path.resolve(__dirname, '../..'), owned = [];
afterEach(() => { for (const f of owned.splice(0)) { f.close(); fs.rmSync(f.root, { recursive: true, force: true }); } });

describe('plan-db context on a canonical plan store', () => {
    it('reads the store in place and never copies it', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-no-copy-'));
        const f = { root, ...createCanonicalPlan(root) }; owned.push(f);
        // Like TermFleet's store: a live writer keeps it in WAL mode, so both sidecars are already there.
        f.db.pragma('journal_mode = WAL'); f.db.pragma('user_version = 1');
        expect(fs.existsSync(`${f.dbPath}-wal`) && fs.existsSync(`${f.dbPath}-shm`)).toBe(true);
        const filesBefore = fs.readdirSync(path.dirname(f.dbPath)).sort();
        const log = path.join(root, 'copies.jsonl');
        const r = spawnSync('python3', [path.join(repo, 'tests/fixtures/plan-db-copy-spy.py'), path.join(repo, 'bin/plan-db'),
            '--cwd', root, 'context'], { encoding: 'utf8', env: { ...process.env, COPY_SPY_LOG: log,
            PLAN_DB_CANONICAL_ROOT: root, PLAN_DB_CANONICAL_DB: f.dbPath } });
        expect(r.status, r.stderr + r.stdout).toBe(0);
        expect(r.stdout).toContain('REC.1');
        const copies = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
        expect(copies.filter(c => path.resolve(c.src) === path.resolve(f.dbPath))).toEqual([]);
        expect(fs.readdirSync(path.dirname(f.dbPath)).filter(n => n !== 'copies.jsonl').sort())
            .toEqual(filesBefore.filter(n => n !== 'copies.jsonl'));
    });

    // 22.12: 15 copies (25 GB) were left behind again: the copy was still made when the sidecars were not there.
    it.each(['delete', 'wal'])('never copies a %s store that has no writer connected', mode => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-no-copy-'));
        const f = { root, ...createCanonicalPlan(root) }; owned.push(f);
        f.db.pragma(`journal_mode = ${mode}`); f.close();
        expect(fs.existsSync(`${f.dbPath}-wal`)).toBe(false);
        const before = fs.readFileSync(f.dbPath), log = path.join(root, 'copies.jsonl');
        const r = spawnSync('python3', [path.join(repo, 'tests/fixtures/plan-db-copy-spy.py'), path.join(repo, 'bin/plan-db'),
            '--cwd', root, 'context'], { encoding: 'utf8', env: { ...process.env, COPY_SPY_LOG: log,
            PLAN_DB_CANONICAL_ROOT: root, PLAN_DB_CANONICAL_DB: f.dbPath } });
        expect(r.status, r.stderr + r.stdout).toBe(0);
        expect(r.stdout).toContain('REC.1');
        expect(fs.existsSync(log)).toBe(false);
        expect(fs.readFileSync(f.dbPath).equals(before)).toBe(true);
    });

    // 'reopen' is TermFleet's real pattern (measured 22.12): a WAL store whose writer connects, commits and leaves, so the
    // sidecars vanish and return all the time.
    it.each(['delete', 'wal', 'reopen'])('sees one whole generation beside a busy writer and never fails it (%s)', async mode => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-live-writer-'));
        const f = { root, ...createCanonicalPlan(root) }; owned.push(f);
        f.db.pragma(`journal_mode = ${mode === 'reopen' ? 'wal' : mode}`);
        if (mode === 'reopen') f.close();
        const writer = spawn(process.execPath, ['-e', `
            const { createHash } = require('node:crypto');
            const Database = require('better-sqlite3'), reopen = process.argv[2] === 'reopen';
            const open = () => new Database(process.argv[1], { timeout: 5000 });
            let db = reopen ? null : open(), n = 0, stop = false;
            process.stdin.on('end', () => { stop = true; }).resume();
            (function next() {
                if (stop) { console.log(n); if (db) db.close(); return; }
                const c = db || open();
                c.transaction(() => {
                    const { g, b } = c.prepare('SELECT g.generation g, g.master_bytes b FROM plan_meta m JOIN plan_generations g USING(generation)').get();
                    const text = b + 'x\\n';
                    c.prepare('UPDATE plan_authority SET row_revision=?').run(g + 1);
                    c.prepare('INSERT INTO plan_generations VALUES (?,?,?)').run(g + 1, text, createHash('sha256').update(text).digest('hex'));
                    c.prepare('UPDATE plan_meta SET generation=?').run(g + 1);
                })();
                if (!db) c.close();
                n++; setTimeout(next, 150); // longer than SQLite's longest 100 ms lock retry, so a waiting reader gets a turn
            })();`, f.dbPath, mode], { cwd: repo });
        let out = '', err = ''; writer.stdout.on('data', d => { out += d; }); writer.stderr.on('data', d => { err += d; });
        const done = new Promise(resolve => writer.on('close', resolve));
        const seen = new Set();
        try {
            // Until 6 generations were seen, not a fixed count: on a busy disk the writer may commit only a few times a second.
            for (const end = Date.now() + 40000; seen.size < 6 && Date.now() < end;) {
                const r = await new Promise(resolve => execFile(process.execPath, [path.join(repo, 'bin/termfleet-plan-read'), f.dbPath],
                    { encoding: 'utf8' }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
                expect(r.error, `${mode}: ${r.stderr}`).toBe(null);
                const plan = JSON.parse(r.stdout);
                expect(plan.tasks.length).toBe(5);
                if (plan.generation > 1) expect(plan.tasks.map(t => t.row_revision)).toEqual(Array(5).fill(plan.generation));
                seen.add(plan.generation);
            }
        } finally { writer.stdin.end(); }
        expect(await done, err).toBe(0);
        expect(Number(out)).toBeGreaterThan(4); // the fixture itself published generation 1
        expect(seen.size).toBeGreaterThan(5);
    }, 60000);
});
