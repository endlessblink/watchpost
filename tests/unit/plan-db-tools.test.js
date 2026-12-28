// A task that a tool opened by itself never comes before one the owner asked for (Noam, 28.12.2026).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const bin = path.join(__dirname, '../../bin/plan-db');
const ME = 'claude:tools-0001';

describe('a tool\'s own task', () => {
    let root;
    const run = (...a) => JSON.parse(execFileSync('python3', [bin, '--cwd', root, ...a], { encoding: 'utf8' }).trim().split('\n').pop());
    const add = (title, by, priority, why = '') => run('add', title, '--by', by, '--priority', priority, '--why', why).id;
    const sql = text => { const db = new Database(path.join(root, '.watchpost', 'db.sqlite')); try { db.exec(text); } finally { db.close(); } };
    const order = n => Array.from({ length: n }, () => run('next', '--by', ME).id);
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-'));
        execFileSync('git', ['init', '-q', root]);
        execFileSync('python3', [bin, '--cwd', root, 'init']);
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('comes after the others in next and in the plan file, and is still there', () => {
        const alarm = add('Unstable test: a', 'robot:watch', 'high'), old = add('Unstable test: b', 'import', 'high', 'key:unstable-b');
        const low = add('Something small', ME, 'low'), other = add('Not that tool', 'robotic:x', 'normal');
        sql(`insert into plan_meta (key, value) values ('tools', '["robot", "key:unstable-"]')`);
        execFileSync('python3', [bin, '--cwd', root, 'render']);
        const plan = fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8');
        expect(plan.indexOf('Something small')).toBeLessThan(plan.indexOf('Unstable test: a'));
        expect(plan.indexOf('Something small')).toBeGreaterThan(0);
        expect(order(4)).toEqual([other, low, alarm, old]);
    });

    it('is the owner\'s once a message of theirs is linked to it', () => {
        const alarm = add('Unstable test: a', 'robot:watch', 'high');
        const mine = add('Something small', ME, 'low');
        sql(`create table requests (id text, source text); create table request_tasks (request_id text, task_id text);
             insert into plan_meta (key, value) values ('tools', '["robot"]');
             insert into requests values ('R-1', 'typed'); insert into request_tasks values ('R-1', '${alarm}');`);
        expect(order(2)).toEqual([alarm, mine]);
    });

    it('goes by priority alone in a list that names no tool', () => {
        const low = add('Something small', ME, 'low'), alarm = add('Unstable test: a', 'robot:watch', 'high');
        expect(order(2)).toEqual([alarm, low]);
    });
});
