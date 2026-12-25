import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLAN_DB = path.resolve(import.meta.dirname, '../../bin/plan-db');
let base;
const project = name => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', dir]);
    return dir;
};
const run = (dir, ...args) => execFileSync('python3', [PLAN_DB, '--cwd', dir, ...args], { encoding: 'utf8' });
const tasks = dir => JSON.parse(run(dir, 'list', '--status', 'all', '--json')).sort((a, b) => a.id.localeCompare(b.id));

beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-reimport-')); });
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

describe('importing a plan that plan-db rendered itself', () => {
    it('brings back every task as it was, when the database is gone', () => {
        const old = project('old');
        run(old, 'init');
        const add = (title, ...more) => run(old, 'add', title, '--by', 'claude:abcd1', ...more);
        add('Fix login', '--priority', 'high', '--lane', 'ui');
        add('Add a | b menu', '--priority', 'low');
        add('Same title');
        add('Same title', '--lane', 'server');
        add('Working on it', '--status', 'in_progress');
        add('Closed', '--status', 'done');
        add('Given up', '--status', 'dropped');
        add('Waiting', '--status', 'blocked');

        const fresh = project('fresh');
        fs.copyFileSync(path.join(old, 'MASTER_PLAN.md'), path.join(fresh, 'MASTER_PLAN.md'));
        run(fresh, 'init');
        expect(tasks(fresh)).toEqual(tasks(old));
        expect(tasks(fresh)).toHaveLength(8);
    });

    it('still reads a hand-written table and a checklist', () => {
        const dir = project('hand');
        fs.writeFileSync(path.join(dir, 'MASTER_PLAN.md'), [
            '## Broken now', '', '| What | Where |', '|---|---|', '| Menu is stuck | header |', '',
            '## Done', '', '- [x] First thing', ''].join('\n'));
        run(dir, 'init');
        expect(tasks(dir).map(t => [t.title, t.status, t.priority])).toEqual([['Menu is stuck', 'open', 'high'], ['First thing', 'done', 'normal']]);
    });
});
