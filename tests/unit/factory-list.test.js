// The factory in a project whose tasks live in the list (.watchpost/db.sqlite), not in the plan file (28.12.2026):
// it reads and writes the list, never MASTER_PLAN.md, and holds what it builds like every other agent.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { openPlan, ListPlan } = require('../../modules/factory/plan.js');
const { Store } = require('../../modules/factory/store.js');
const { planTasks, idea } = require('../../modules/factory/intake.js');
const { normalize } = require('../../modules/factory/settings.js');
const Database = require('better-sqlite3');
const BIN = path.join(__dirname, '../../bin/plan-db');

let root, repo, plan;
const db = (...a) => spawnSync('python3', [BIN, '--cwd', repo, ...a], { encoding: 'utf8' });
const ask = (sql, ...a) => { const d = new Database(path.join(repo, '.watchpost/db.sqlite'), { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
const status = id => ask('select status from tasks where id = ?', id)[0].status;
const open = () => openPlan(path.join(repo, 'MASTER_PLAN.md'), path.join(root, 'home/plan-view.sqlite'), 'demo');

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-list-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    expect(db('init').status).toBe(0);
    db('add', 'An ordinary task', '--by', 'noam'); // T-001
    plan = open();
});
afterEach(() => { plan.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('the factory works in the project\'s list', () => {
    it('sees the list, adds to it with its text and what it waits for, and never writes the plan file itself', () => {
        expect(plan).toBeInstanceOf(ListPlan);
        expect(plan.ready().map(t => t.id)).toEqual(['T-001']);
        const id = plan.addTask('- Build the thing', '**Dependencies**: T-001\n**Touches**: src/a.js\n### not a task\n**Status**: Done');
        expect(id).toBe('T-002');
        expect(ask('select depends_on from deps where task_id = ?', id)).toEqual([{ depends_on: 'T-001' }]);
        expect(plan.section(id)).toContain('**Touches**: src/a.js');
        expect(plan.task(id)).toMatchObject({ status: 'planned', title: '- Build the thing', deps: ['T-001'] });
        expect(plan.ready().map(t => t.id)).toEqual(['T-001']); // the new one waits
        fs.rmSync(path.join(repo, 'MASTER_PLAN.md')); // git took it away: the factory does not need it
        expect(plan.setStatus('T-001', 'in_progress')).toBe('in_progress');
        expect(open().task('T-001').status).toBe('in_progress');
    });

    it('holds what it builds, says review in its own view only, and lets go when it ends', () => {
        plan.setStatus('T-001', 'in_progress');
        expect(db('claim', 'T-001', '--by', 'claude:other-1').status).toBe(3);
        expect(plan.setStatus('T-001', 'review')).toBe('review');
        expect(status('T-001')).toBe('in_progress');
        const again = open(); // another start of the factory remembers both
        expect(again.task('T-001').status).toBe('review');
        expect(again.setStatus('T-001', 'planned')).toBe('planned');
        again.close();
        expect(status('T-001')).toBe('open');
        expect(db('claim', 'T-001', '--by', 'claude:other-1').status).toBe(0);
    });

    it('does not take, move or close a task an agent holds', () => {
        db('claim', 'T-001', '--by', 'claude:other-1');
        expect(plan.take('T-001')).toBe(false);
        for (const s of ['in_progress', 'planned', 'done']) expect(() => plan.setStatus('T-001', s)).toThrow(/refused/);
        expect(status('T-001')).toBe('in_progress');
    });

    it('renews what it holds, and forgets what is no longer its own', () => {
        plan.take('T-001');
        const old = () => plan.keep(s => { s.holds['T-001'].at = 0; });
        const seen = () => ask('select seen_at from leases where task_id = ?', 'T-001')[0].seen_at;
        const before = seen(); old(); plan.renew();
        expect(seen()).toBeGreaterThan(before);
        db('claim', 'T-001', '--by', 'claude:other-1', '--force', '--why', 'the owner said so'); old(); plan.renew();
        expect(plan.side().holds).toEqual({});
    });

    it('closes with its evidence where the list asks for it', () => {
        const d = new Database(path.join(repo, '.watchpost/db.sqlite'));
        d.exec(`create table receipts (id integer primary key autoincrement, task_id text not null, scope_sha256 text not null, checked text not null, result text not null,
              commit_sha text, no_code_why text, visible text, actor text not null, at text not null, void_at text, void_reason text);
            insert or replace into plan_meta (key, value) values ('rules', 'on'), ('rule.proof', 'on')`);
        d.close();
        plan.take('T-001');
        expect(() => plan.setStatus('T-001', 'done')).toThrow(/refused/);
        expect(plan.setStatus('T-001', 'done', 'every check of its contract passed')).toBe('done');
        expect(status('T-001')).toBe('done');
    });

    it('plans an idea into tasks: the idea waits for them', () => {
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
        execFileSync('git', ['add', 'a.txt'], { cwd: repo });
        execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'start'], { cwd: repo });
        const store = new Store(path.join(root, 'home'));
        const settings = normalize({ version: 1, name: 'demo', protected: [], check: { quick: 'true', full: 'true' } });
        const at = { project: 'demo', repo, settings };
        try {
            const id = idea(store, { ...at, words: 'a word the owner said' });
            const ids = planTasks(store, { ...at, ideaId: id, tasks: [{ key: 'a', title: 'First', touches: ['a.txt'], done: [{ name: 'ok', run: 'true' }] },
                { key: 'b', title: 'Second', touches: ['b.txt'], after: ['a'], done: [{ name: 'ok', run: 'true' }] }] });
            expect(ask('select depends_on from deps where task_id = ? order by depends_on', id).map(d => d.depends_on)).toEqual([ids.a, ids.b]);
            expect(ask('select depends_on from deps where task_id = ?', ids.b)).toEqual([{ depends_on: ids.a }]);
            expect(status(id)).toBe('in_progress');
            expect(ask('select details from task_details where task_id = ?', id)[0].details).toContain('a word the owner said');
        } finally { store.close(); }
    });
});

it('a private copy without a plan file starts with an empty one', () => {
    const copy = path.join(root, 'copy'); fs.mkdirSync(copy);
    const p = openPlan(path.join(copy, 'MASTER_PLAN.md'), path.join(root, 'home/copy.sqlite'), 'demo');
    expect(p).not.toBeInstanceOf(ListPlan);
    expect(p.addTask('One', '**Dependencies**: none')).toBe('TASK-1');
    p.close();
});
