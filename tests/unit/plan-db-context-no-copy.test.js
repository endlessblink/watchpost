// 20.12: `plan-db context` copied TermFleet's whole canonical plan store (2.1 GB) to a temp folder on every call. On a
// busy disk that outran wp-task's timeout, so every claim said "Watchpost unreachable", and each killed call left its
// copy behind. The context answer must come from reading the store in place.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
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
});
