import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const w = require('../../modules/plan-db-write');

const bin = path.join(os.homedir(), '.local', 'bin', 'plan-db');
const hasPlanDb = fs.existsSync(bin);

describe.skipIf(!hasPlanDb)('plan-db-write (database-mode projects)', () => {
    let root;
    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdbw-'));
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), '# MASTER PLAN\n');
        execFileSync('python3', [bin, '--cwd', root, 'init'], { encoding: 'utf8' });
    });

    it('detects database mode', () => {
        expect(w.isDbFirst(root)).toBe(true);
        expect(w.isDbFirst(os.tmpdir())).toBe(false);
    });

    it('adds once per key, so a retry never duplicates', () => {
        const a = w.add(root, { title: 'Seed one', key: 'seed-one', lane: 'x', priority: 'High' });
        const b = w.add(root, { title: 'Seed one', key: 'seed-one' });
        expect(a.existed).toBe(false);
        expect(b.existed).toBe(true);
        expect(b.id).toBe(a.id);
        expect(w.findByKey(root, 'seed-one')).toMatchObject({ id: a.id, status: 'todo' });
        expect(w.findByKey(root, 'seed-on')).toBeNull();
    });

    it('sets status through plan-db and the plan file shows it', () => {
        const { id } = w.findByKey(root, 'seed-one');
        expect(w.setStatus(root, id, 'in-progress').status).toBe('in-progress');
        expect(w.setStatus(root, id, 'done').status).toBe('done');
        expect(w.findByKey(root, 'seed-one').status).toBe('done');
        expect(fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8')).toContain('Seed one');
    });
});

// The repo's own plan-db (bin/plan-db), so this runs everywhere, not only where plan-db is installed.
describe('plan-db-write: each agent writes under its own name (Noam 13.12)', () => {
    const env = { ...process.env, PLAN_DB_PATH: path.join(__dirname, '../../bin/plan-db'), PLAN_DB_STALE_HOURS: '' };
    let root;
    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdbw-agent-'));
        execFileSync('python3', [env.PLAN_DB_PATH, '--cwd', root, 'init'], { encoding: 'utf8' });
    });
    const holders = () => JSON.parse(execFileSync('python3', [env.PLAN_DB_PATH, '--cwd', root, 'holders', '--json'], { encoding: 'utf8', env })).holders;

    // 15.12.2026 (reliable claiming): only an agent session holds a task; Watchpost's own write never does.
    let token;
    it('the agent session holds what it moved to in progress; without a name nobody holds it', () => {
        const a = w.add(root, { title: 'Named', key: 'named-one', agent: 'claude:named-0001' }, env);
        token = w.setStatus(root, a.id, 'in-progress', 'start', env, 'claude:named-0001').token;
        expect(token).toMatch(/^1\./);
        const b = w.add(root, { title: 'Unnamed', key: 'unnamed-one' }, env);
        w.setStatus(root, b.id, 'in-progress', 'start', env);
        const h = Object.fromEntries(holders().map(x => [x.id, x.holder]));
        expect(h[a.id]).toBe('claude:named-0001');
        expect(h[b.id]).toBeUndefined();
    });

    it('another agent is refused on a held task; the holder can finish it with its token', () => {
        const { id } = w.findByKey(root, 'named-one');
        expect(() => w.setStatus(root, id, 'in-progress', 'mine now', env, 'codex:other-0002')).toThrow();
        expect(() => w.setStatus(root, id, 'done', 'live', env, 'claude:named-0001')).toThrow();
        expect(w.setStatus(root, id, 'done', 'live', env, 'claude:named-0001', token).status).toBe('done');
    });

    // 28.12.2026: Master Plan has to know which run opened a task to keep a program's repeated attempts in one.
    it('the session that opened a task is kept beside it, and neither holds it nor names it', () => {
        const a = w.add(root, { title: 'Opened', key: 'opened-one', opener: 'codex:run-0001', openedIn: '/tmp/a folder/r1' }, env);
        w.setStatus(root, a.id, 'in-progress', 'start', env);
        const b = w.add(root, { title: 'Odd', key: 'odd-one', opener: 'x y; rm', openedIn: '/tmp/x' }, env);
        const c = w.add(root, { title: 'Plain', key: 'plain-one' }, env);
        const db = new (require('better-sqlite3'))(path.join(root, '.watchpost', 'db.sqlite'), { readonly: true });
        const kept = db.prepare('select task_id, opener, folder from openers').all();
        const agents = db.prepare("select agent from plan_events where task_id in (?, ?, ?) and action = 'add'").all(a.id, b.id, c.id).map(r => r.agent);
        db.close();
        expect(kept).toEqual([{ task_id: a.id, opener: 'codex:run-0001', folder: '/tmp/a folder/r1' }]);
        expect(agents).toEqual(['watchpost-api', 'watchpost-api', 'watchpost-api']);
        expect(holders().find(h => h.id === a.id && h.holder)).toBeUndefined();
    });

    it('a reason that starts with a dash is still taken (not read as a flag)', () => {
        const a = w.add(root, { title: 'Dash', key: 'dash-one', why: '--not a flag' }, env);
        expect(w.setStatus(root, a.id, 'in-progress', '-x also not a flag', env, 'Dot').status).toBe('in-progress');
    });

    it('a name with shell or control characters is refused before plan-db runs', () => {
        expect(() => w.agentName('$(x)')).toThrow(/not allowed/);
        expect(() => w.agentName('a\nb')).toThrow(/not allowed/);
        expect(w.agentName('')).toBe('watchpost-api');
        expect(w.agentName('Dot')).toBe('Dot');
    });
});

// "_" and "%" in a key were read as "any letter": a task keyed fix_login was answered with fix-login's task and never
// added, and the caller was told it already existed (found 25.12.2026).
describe('plan-db-write: a key is matched exactly', () => {
    it('adds fix_login beside fix-login, and finds each by its own key', () => {
        const env = { ...process.env, PLAN_DB_PATH: path.join(__dirname, '../../bin/plan-db') };
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdbw-key-'));
        try {
            fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), '# MASTER PLAN\n');
            execFileSync('python3', [env.PLAN_DB_PATH, '--cwd', root, 'init'], { encoding: 'utf8' });
            const dash = w.add(root, { title: 'With a dash', key: 'fix-login', why: 'a reason' }, env);
            const under = w.add(root, { title: 'With an underscore', key: 'fix_login', why: 'a reason' }, env);
            expect(under).toMatchObject({ existed: false, title: 'With an underscore' });
            expect(w.findByKey(root, 'fix-login').id).toBe(dash.id);
            expect(w.findByKey(root, 'fix_login').id).toBe(under.id);
            expect(w.findByKey(root, 'fix%')).toBeNull();
            expect(w.add(root, { title: 'Again', key: 'fix_login' }, env)).toMatchObject({ existed: true, id: under.id });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
});
