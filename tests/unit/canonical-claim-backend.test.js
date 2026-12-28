import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { createCanonicalPlan } = require('../fixtures/canonical-claim-plan.cjs');
const repo = path.resolve(__dirname, '../..'), owned = [];
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-claims-'));
    const f = { root, ...createCanonicalPlan(root) }; owned.push(f); return f;
}
function run(f, args, extra = {}) {
    return new Promise(resolve => {
        const child = spawn('python3', [path.join(repo, 'bin/plan-db'), '--cwd', f.root, ...args], { env: {
            ...process.env, PLAN_DB_CANONICAL_ROOT: f.root, PLAN_DB_CANONICAL_DB: f.dbPath, ...extra,
        } });
        let out = '', err = ''; child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
        child.on('close', code => { let json; try { json = JSON.parse(out); } catch {} resolve({ code, json, out, err }); });
    });
}
afterEach(() => { for (const f of owned.splice(0)) { f.close(); fs.rmSync(f.root, { recursive: true, force: true }); } });
describe('canonical ownership', () => {
    it('two processes contend on aliases without changing canonical state', async () => {
        const f = fixture(), before = fs.readFileSync(f.dbPath), markdown = fs.readFileSync(f.planPath);
        const results = await Promise.all([run(f, ['claim', 'REC.1', '--by=codex:first-session']), run(f, ['claim', 'REC-1', '--by=claude:second-session'])]);
        expect(results.map(r => r.code).sort()).toEqual([0, 3]);
        const win = results.find(r => r.code === 0);
        expect(win.json.id).toBe('REC.1'); expect(win.json.status).toBe('open');
        expect(win.json.aliases).toEqual(['REC.1', 'REC-1']);
        expect(fs.readFileSync(f.dbPath)).toEqual(before); expect(fs.readFileSync(f.planPath)).toEqual(markdown);
        const leases = new Database(path.join(f.root, '.watchpost/db.sqlite'), { readonly: true });
        expect(leases.prepare('SELECT task_id FROM leases').all()).toEqual([{ task_id: 'REC.1' }]);
        expect(leases.prepare("SELECT name FROM sqlite_master WHERE name='tasks'").all()).toEqual([]); leases.close();
    });
    it('renews aliases, hands off and rejects previous token', async () => {
        const f = fixture(), first = await run(f, ['claim', 'REC-1', '--by=codex:first-session']);
        expect(first.code).toBe(0); const token = first.json.token;
        expect((await run(f, ['touch', 'REC-1', '--by=codex:first-session', `--token=${token}`])).code).toBe(0);
        expect((await run(f, ['handoff', 'REC-1', '--by=codex:first-session', `--token=${token}`, '--to=claude', '--note=ready'])).code).toBe(0);
        const second = await run(f, ['claim', 'REC.1', '--by=claude:second-session']); expect(second.code).toBe(0);
        expect(second.json.generation).toBeGreaterThan(first.json.generation);
        expect((await run(f, ['touch', 'REC.1', '--by=codex:first-session', `--token=${token}`])).code).toBe(3);
        expect((await run(f, ['show', 'REC-1'])).json.lease.holder).toBe('claude:second-session');
        expect((await run(f, ['release', 'REC-1', '--by=claude:second-session', `--token=${second.json.token}`, '--note=finished mapping'])).code).toBe(0);
    });
    it('rejects closed tasks and dependencies on superseded work', async () => {
        const f = fixture();
        for (const id of ['REC.2', 'REC-3', 'REC.4']) expect((await run(f, ['claim', id, '--by=codex:first-session'])).code).not.toBe(0);
        expect((await run(f, ['next', '--by=codex:first-session'])).json.id).toBe('REC.1');
        expect((await run(f, ['next', '--by=claude:second-session'])).code).toBe(5);
        const db = new Database(path.join(f.root, '.watchpost/db.sqlite'));
        expect(db.prepare("SELECT * FROM leases WHERE task_id='REC.5'").get()).toBeUndefined(); db.close();
        const explicit = await run(f, ['claim', 'REC.5', '--by=claude:second-session']);
        expect(explicit.code).toBe(0); expect(explicit.json.status).toBe('in_progress');
        const released = await run(f, ['release', 'REC-5', '--by=claude:second-session', `--token=${explicit.json.token}`, '--note=unchanged state']);
        expect(released.code).toBe(0); expect(released.json.status).toBe('in_progress');
    });
    it('fails closed on corrupt authority, never readable Markdown fallback', async () => {
        const f = fixture(); f.db.prepare("UPDATE plan_generations SET master_sha256='bad'").run();
        const r = await run(f, ['claim', 'REC-1', '--by=codex:first-session']);
        expect(r.code).not.toBe(0); expect(r.err + r.out).toContain('Canonical plan snapshot not confirmed');
        expect(fs.existsSync(path.join(f.root, '.watchpost/db.sqlite'))).toBe(false);
    });
    it('rejects status writes, wrong root and scope-changed token', async () => {
        const f = fixture(), first = await run(f, ['claim', 'REC.1', '--by=codex:first-session']); expect(first.code).toBe(0);
        expect((await run(f, ['status', 'REC.1', 'done', '--by=codex:first-session', '--why=not allowed', `--token=${first.json.token}`])).code).toBe(2);
        expect((await run(f, ['show', 'REC.1'], { PLAN_DB_CANONICAL_ROOT: '/not-this-project' })).code).toBe(2);
        f.tasks[0].title = 'A different scope'; f.tasks[0].revision = 2; f.publish();
        expect((await run(f, ['touch', 'REC.1', '--by=codex:first-session', `--token=${first.json.token}`])).code).toBe(3);
        f.tasks[0].title = 'Recover ownership'; f.tasks[0].revision = 3; f.publish();
        expect((await run(f, ['touch', 'REC.1', '--by=codex:first-session', `--token=${first.json.token}`])).code).toBe(3);
        const renewed = await run(f, ['claim', 'REC.1', '--by=codex:first-session']); expect(renewed.code).toBe(0);
        expect(renewed.json.token).not.toBe(first.json.token);
    });
    it('expired ownership can be taken and the old token cannot renew or release it', async () => {
        const f = fixture(), first = await run(f, ['claim', 'REC.1', '--by=codex:first-session']);
        expect(first.code).toBe(0);
        const leases = new Database(path.join(f.root, '.watchpost/db.sqlite'));
        leases.prepare('UPDATE leases SET expires_at=0, seen_at=0').run(); leases.close();
        const second = await run(f, ['claim', 'REC-1', '--by=claude:second-session']);
        expect(second.code).toBe(0); expect(second.json.generation).toBeGreaterThan(first.json.generation);
        for (const action of ['touch', 'release']) expect((await run(f, [action, 'REC.1', '--by=codex:first-session', `--token=${first.json.token}`, '--note=stale'])).code).toBe(3);
    });
});
