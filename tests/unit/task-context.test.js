import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const express = require('express');
const { dbProject, mdProject, tmp, pdb, startApi, wpTask, run, WP_TASK, http } = require('./claims-fixture');
const { createCanonicalPlan } = require('../fixtures/canonical-claim-plan.cjs');
const roots = [], apis = [], plans = [];
const keep = root => (roots.push(root), root);
const snapshot = root => Object.fromEntries(fs.readdirSync(root, { recursive: true }).filter(p => fs.statSync(path.join(root, p)).isFile()).map(p => [p, fs.readFileSync(path.join(root, p)).toString('base64')]));
const context = (root, args = [], env = {}) => pdb(root, ['context', '--by', 'codex:reader', ...args], env);
afterEach(async () => { for (const api of apis.splice(0)) await api.close(); for (const p of plans.splice(0)) p.close(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('read-only task continuation context', () => {
    it('reads fresh Markdown without creating a lease DB/cache and refuses missing source', async () => {
        const root = keep(mdProject()), before = snapshot(root);
        const r = await context(root);
        expect(r.code, r.err).toBe(0);
        expect(r.json.tasks.length).toBeGreaterThan(0);
        expect(snapshot(root)).toEqual(before);
        const empty = keep(tmp('context-empty-'));
        expect((await context(empty)).code).not.toBe(0);
        expect(fs.readdirSync(empty)).toEqual([]);
    });

    it('preserves saved progress and previous owner without exposing tokens or modifying files', async () => {
        const root = keep(dbProject(3));
        const got = await pdb(root, ['claim', 'T-001', '--by', 'codex:first']);
        const saved = await pdb(root, ['touch', 'T-001', '--by', 'codex:first', '--token', got.json.token, '--note', 'Tests pass', '--branch', 'task/old', '--worktree', '.worktrees/old', '--pr', 'https://example.test/pr/1', '--next', 'Review']);
        expect(saved.code, saved.err).toBe(0);
        const beforeTouchRead = snapshot(root);
        const active = await context(root);
        expect(active.json.candidates).toEqual([]);
        expect(snapshot(root)).toEqual(beforeTouchRead);
        await pdb(root, ['touch', 'T-001', '--by', 'codex:first', '--token', got.json.token, '--note', 'Tests still pass']);
        await pdb(root, ['release', 'T-001', '--by', 'codex:first', '--token', got.json.token, '--note', 'Tests pass; interrupted']);
        const before = snapshot(root), r = await context(root);
        expect(r.code, r.err).toBe(0);
        expect(r.json.candidates).toEqual(['T-001']);
        const task = r.json.tasks.find(t => t.id === 'T-001');
        expect(task.previous_holder).toBe('codex:first');
        expect(task.progress).toMatchObject({ branch: 'task/old', worktree: '.worktrees/old', pr: 'https://example.test/pr/1' });
        expect(task.progress_provenance.branch).toMatchObject({ agent: 'codex:first', generation: 1 });
        expect(task.last_note).toContain('Tests pass');
        expect(task.progress_events.some(e => e.reason.includes('next: Review'))).toBe(true);
        expect(JSON.stringify(r.json)).not.toContain(got.json.token);
        expect(snapshot(root)).toEqual(before);
    });

    it('reads committed WAL progress without changing source files and exposes expired work', async () => {
        const root = keep(dbProject(2));
        const got = await pdb(root, ['claim', 'T-001', '--by', 'codex:first']);
        const db = new Database(path.join(root, '.watchpost/db.sqlite'));
        try {
            db.pragma('wal_autocheckpoint = 0');
            db.prepare('UPDATE leases SET expires_at=?,seen_at=1,note=? WHERE task_id=?').run(1, 'Saved only in WAL', 'T-001');
            const before = snapshot(root), r = await context(root);
            expect(r.code, r.err).toBe(0);
            expect(r.json.candidates).toEqual(['T-001']);
            expect(r.json.tasks.find(t => t.id === 'T-001')).toMatchObject({ ownership: 'expired', last_note: 'Saved only in WAL' });
            expect(snapshot(root)).toEqual(before);
            expect(JSON.stringify(r.json)).not.toContain(got.json.token);
        } finally { db.close(); }
    });

    it('reports blockers and filters candidates by lane, priority, dependencies and reservation', async () => {
        const root = keep(dbProject(3));
        const got = await pdb(root, ['claim', 'T-001', '--by', 'codex:first']);
        await pdb(root, ['handoff', 'T-001', '--by', 'codex:first', '--token', got.json.token, '--to', 'claude', '--note', 'Need review']);
        expect((await context(root)).json.candidates).toEqual([]);
        expect((await context(root, ['--by', 'claude:reader'])).json.candidates).toEqual(['T-001']);
        expect((await context(root, ['--by', 'claude:reader', '--lane', 'other'])).json.candidates).toEqual([]);
        expect((await context(root, ['--by', 'claude:reader', '--priority', 'high'])).json.candidates).toEqual([]);
        const db = new Database(path.join(root, '.watchpost/db.sqlite'));
        db.prepare('INSERT INTO deps VALUES (?,?)').run('T-001', 'T-002'); db.close();
        const r = await context(root, ['--by', 'claude:reader']);
        expect(r.json.candidates).toEqual([]);
        expect(r.json.tasks.find(t => t.id === 'T-001').blockers).toContain('unfinished_dependencies');
    });

    it('exposes aged generic Working without inventing ownership or starting inactivity clocks', async () => {
        const root = keep(dbProject(2));
        const db = new Database(path.join(root, '.watchpost/db.sqlite'));
        db.prepare("UPDATE tasks SET status='in_progress' WHERE id='T-001'").run(); db.close();
        const before = snapshot(root), r = await context(root);
        expect(r.json.candidates).toEqual(['T-001']);
        expect(r.json.tasks[0]).toMatchObject({ ownership: 'ownership_unknown', previous_holder: null });
        expect(snapshot(root)).toEqual(before);
    });

    it('keeps historical canonical Working uncertain and invalid scope ineligible', async () => {
        const root = keep(tmp('context-canonical-')), plan = createCanonicalPlan(root); plans.push(plan);
        plan.tasks[4].title += ' — Progress: Design drafted; implementation remains'; plan.publish();
        const env = { PLAN_DB_CANONICAL_ROOT: root, PLAN_DB_CANONICAL_DB: plan.dbPath };
        const before = snapshot(root), fresh = await context(root, [], env);
        expect(fresh.code, fresh.err).toBe(0);
        expect(fresh.json.tasks.find(t => t.id === 'REC.1').scope_revision).toBe(1);
        expect(fresh.json.tasks.find(t => t.id === 'REC.1').scope_sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(fresh.json.tasks.find(t => t.id === 'REC.5').ownership).toBe('ownership_unknown');
        expect(fresh.json.tasks.find(t => t.id === 'REC.5').source_progress).toBe('Design drafted; implementation remains');
        expect(fresh.json.tasks.find(t => t.id === 'REC.4').blockers).toContain('unfinished_dependencies');
        expect(snapshot(root)).toEqual(before);
        const got = await pdb(root, ['claim', 'REC-1', '--by', 'codex:first'], env);
        await pdb(root, ['handoff', 'REC.1', '--by', 'codex:first', '--token', got.json.token, '--note', 'Continue here'], env);
        expect((await context(root, [], env)).json.candidates).toEqual(['REC.1']);
        plan.tasks[0].revision = 2; plan.publish();
        const changed = await context(root, [], env);
        expect(changed.json.candidates).toEqual([]);
        expect(changed.json.tasks.find(t => t.id === 'REC.1').scope_revision).toBe(2);
        expect(changed.json.tasks.find(t => t.id === 'REC.1').blockers).toContain('scope_changed');
        expect(changed.json.tasks.find(t => t.id === 'REC.1').aliases).toEqual(['REC.1', 'REC-1']);
        const beforeFailure = snapshot(root);
        const missing = await context(root, [], { ...env, PLAN_DB_CANONICAL_DB: path.join(root, 'absent.sqlite') });
        expect(missing.code).not.toBe(0);
        expect(snapshot(root)).toEqual(beforeFailure);
    });

    it('reads a WAL store with no writer in place without changing it, and refuses rollback recovery or corrupt authority', async () => {
        const root = keep(tmp('context-canonical-wal-')), plan = createCanonicalPlan(root);
        plan.db.pragma('journal_mode = WAL'); plan.close();
        const env = { PLAN_DB_CANONICAL_ROOT: root, PLAN_DB_CANONICAL_DB: plan.dbPath };
        const before = snapshot(root);
        expect((await context(root, [], env)).code).toBe(0);
        // SQLite may add its own sidecars here (an empty -wal, a -shm); nothing else, and the store stays byte for byte.
        const name = path.basename(plan.dbPath), { [`${name}-wal`]: wal = '', [`${name}-shm`]: shm, ...rest } = snapshot(root);
        expect(rest).toEqual(before);
        expect(wal).toBe('');
        fs.writeFileSync(`${plan.dbPath}-journal`, 'unfinished rollback');
        const withJournal = snapshot(root);
        expect((await context(root, [], env)).code).not.toBe(0);
        expect(snapshot(root)).toEqual(withJournal);
        fs.unlinkSync(`${plan.dbPath}-journal`);
        fs.writeFileSync(plan.dbPath, 'corrupt database');
        const corrupt = snapshot(root);
        expect((await context(root, [], env)).code).not.toBe(0);
        expect(snapshot(root)).toEqual(corrupt);
    });

    it('next returns context with exit 7 before claiming; named continuation receives prior progress', async () => {
        const root = keep(dbProject(2)), api = await startApi(root); apis.push(api);
        const env = { WP_TASK_HOME: path.join(root, 'client') };
        const call = (...args) => wpTask(api.url, [...args, '--project', root, '--agent', 'codex:reader'], env);
        const got = await pdb(root, ['claim', 'T-001', '--by', 'codex:first']);
        await pdb(root, ['release', 'T-001', '--by', 'codex:first', '--token', got.json.token, '--note', 'Implementation saved', '--branch', 'task/previous']);
        const before = fs.readFileSync(path.join(root, '.watchpost/db.sqlite'));
        const next = await call('next');
        expect(next.code, next.err).toBe(7);
        expect(next.json.context.candidates).toEqual(['T-001']);
        expect(fs.readFileSync(path.join(root, '.watchpost/db.sqlite'))).toEqual(before);
        const claimed = await call('claim', '--id', 'T-001');
        expect(claimed.code, claimed.err).toBe(0);
        expect(claimed.json.context.tasks[0].progress.branch).toBe('task/previous');
        const visible = await run('node', [WP_TASK, 'context', '--project', root], { ...env, WATCHPOST_URL: api.url });
        expect(visible.code, visible.err).toBe(0);
        expect(visible.out).toContain('Implementation saved');
        const read = await http(api.url, 'GET', '/api/task/context?project=proj');
        expect(read.status).toBe(200);
        expect(JSON.stringify(read.json)).not.toContain(claimed.json.token);
        expect((await call('claim', '--id', 'NO-999')).code).toBe(6);
        // A new claim still uses its atomic lock after reading context: another holder wins.
        expect((await wpTask(api.url, ['claim', '--project', root, '--id', 'T-001', '--agent', 'claude:other'], { WP_TASK_HOME: path.join(root, 'other') })).code).toBe(3);
        expect((await call('next')).code).toBe(0); // Fresh work remains available beside an active task.
    });

    it('never claims when context is missing or malformed', async () => {
        const root = keep(dbProject(1)), app = express();
        let writes = 0, malformed = false;
        app.get('/api/projects', (_req, res) => res.json({ projects: [{ name: 'proj', root }] }));
        app.get('/api/task/context', (_req, res) => malformed ? res.json({ ok: true }) : res.status(404).json({ error: 'unsupported context' }));
        app.post('/api/task/next', (_req, res) => { writes++; res.json({ id: 'T-001' }); });
        const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        const url = `http://127.0.0.1:${server.address().port}`;
        apis.push({ close: () => new Promise(resolve => server.close(resolve)) });
        const call = () => wpTask(url, ['next', '--project', root, '--agent', 'codex:reader'], { WP_TASK_HOME: path.join(root, 'client') });
        expect((await call()).code).not.toBe(0);
        malformed = true;
        expect((await call()).code).toBe(2);
        expect(writes).toBe(0);
    });
});
