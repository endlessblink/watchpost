// Stage 10: the planner's rules. The plan is accepted by rules (shape, quotes, fail-first) plus a second opinion.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { vetShape, failFirst, makePlan } = require('../../modules/factory/planner.js');
const { Store } = require('../../modules/factory/store.js');
const { normalize } = require('../../modules/factory/settings.js');

const WORDS = 'the adder returns the wrong sum for two numbers';
let root, repo;
const hidden = (body) => ({ path: 'tests/plan/add.test.js', content: `const t=require('node:test');const a=require('node:assert');t.test('x',()=>{${body}});\n` });
const task = (extra = {}) => ({ key: 'add', title: 'Adder returns the right sum', serves: 'returns the wrong sum', touches: ['add.js'],
    hidden: [hidden("a.equal(require('../../add')(2,3),5)")], done: [{ name: 'sum', run: 'node --test tests/plan/add.test.js' }], ...extra });

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-planner-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'add.js'), 'module.exports = (a, b) => a - b;\n');
    fs.writeFileSync(path.join(repo, 'MASTER_PLAN.md'), '# Plan\n');
    execFileSync('bash', ['-c', 'git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init'], { cwd: repo });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan rules', () => {
    it('accepts a task that quotes the request and runs its own test file', () => {
        expect(vetShape({ tasks: [task()] }, { words: WORDS })).toEqual([]);
    });
    it('refuses invented scope, checks that prove nothing, and checks that do not run a kept test file', () => {
        expect(vetShape({ tasks: [task({ serves: 'add a dark mode' })] }, { words: WORDS })[0]).toMatch(/invented scope/);
        expect(vetShape({ tasks: [task({ done: [{ name: 'ok', run: 'true' }] })] }, { words: WORDS })[0]).toMatch(/proves nothing/);
        expect(vetShape({ tasks: [task({ done: [{ name: 'all', run: 'node --test tests/' }] })] }, { words: WORDS })[0]).toMatch(/own test files/);
        expect(vetShape({ tasks: [task({ serves: 'F9' })] }, { words: WORDS })[0]).toMatch(/does not have/);
    });
    it('a screen task must list the scenarios the tester walks in a browser (7.12.2026 Desk pilot)', () => {
        expect(vetShape({ tasks: [task({ kind: 'screen' })] }, { words: WORDS })[0]).toMatch(/scenarios/);
        expect(vetShape({ tasks: [task({ kind: 'screen', scenarios: [' '] })] }, { words: WORDS })[0]).toMatch(/scenarios/);
        expect(vetShape({ tasks: [task({ kind: 'screen', scenarios: ['Type 2 and 3, press add, see 5'] })] }, { words: WORDS })).toEqual([]);
        expect(vetShape({ tasks: [task({ kind: 'code' })] }, { words: WORDS })).toEqual([]);
    });
    it('a Python check may name its test file by module (python3 -m unittest tests.plan.test_add)', () => {
        const py = task({ hidden: [{ path: 'tests/plan/test_add.py', content: 'import unittest\n' }], done: [{ name: 'sum', run: 'PYTHONPATH=src python3 -m unittest tests.plan.test_add' }] });
        expect(vetShape({ tasks: [py] }, { words: WORDS })).toEqual([]);
        const other = task({ hidden: [{ path: 'tests/plan/test_add.py', content: 'import unittest\n' }], done: [{ name: 'sum', run: 'python3 -m unittest tests.plan.test_add_more' }] });
        expect(vetShape({ tasks: [other] }, { words: WORDS })[0]).toMatch(/own test files/);
    });
    it('a note under "unclear" next to real tasks does not stop the plan', () => {
        expect(vetShape({ tasks: [task()], unclear: 'pytest is missing, used unittest' }, { words: WORDS })).toEqual([]);
    });
    it('a finding needs evidence', () => {
        expect(vetShape({ findings: [{ id: 'F1', cause: 'minus instead of plus' }], tasks: [task({ serves: 'F1' })] }, { words: WORDS })[0]).toMatch(/evidence/);
    });
    it('fail first: a check must fail on today\'s code; a guard must pass', () => {
        expect(failFirst(repo, 'HEAD', [task()], { dir: path.join(root, 'ff') }).reasons).toEqual([]);
        const passing = task({ hidden: [hidden("a.equal(typeof require('../../add'),'function')")] });
        expect(failFirst(repo, 'HEAD', [passing], { dir: path.join(root, 'ff') }).reasons[0]).toMatch(/already passes/);
        expect(failFirst(repo, 'HEAD', [{ ...passing, guard: true }], { dir: path.join(root, 'ff') }).reasons).toEqual([]);
        expect(failFirst(repo, 'HEAD', [{ ...task(), guard: true }], { dir: path.join(root, 'ff') }).reasons[0]).toMatch(/not a guard/);
        expect(failFirst(repo, 'HEAD', [task({ done: [{ name: 'x', run: 'no-such-tool tests/plan/add.test.js' }] })], { dir: path.join(root, 'ff') }).reasons[0]).toMatch(/cannot run/);
    });
    it('never accepts a plan without a second opinion from a different agent', () => {
        const store = new Store(path.join(root, 'home'));
        const s = normalize({ version: 1, name: 'p', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' }, planner: { name: 'a', argv: ['true'] } });
        expect(() => makePlan(store, { project: 'p', repo, settings: s, words: WORDS })).toThrow(/plan judge/);
        expect(() => makePlan(store, { project: 'p', repo, settings: { ...s, planJudge: { name: 'a', argv: ['true'] } }, words: WORDS })).toThrow(/different agent/);
        store.close();
    });
});
