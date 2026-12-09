// Stage 10: the planner's rules. The plan is accepted by rules (shape, quotes, fail-first) plus a second opinion.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { vetShape, failFirst, makePlan, tidy } = require('../../modules/factory/planner.js');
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
    it('shortens an overlong title itself instead of refusing the plan (8.12.2026 Desk pilot run 2)', () => {
        const plan = { tasks: [task({ title: 'A message sent or dictated in the Desk chat appears once after leaving and returning' })] };
        const notes = tidy(plan);
        expect(plan.tasks[0].title.length).toBeLessThanOrEqual(80);
        expect(plan.tasks[0].title).toBe('A message sent or dictated in the Desk chat appears once after leaving and');
        expect(notes[0]).toMatch(/shortened the title of task "add"/);
        expect(vetShape(plan, { words: WORDS })).toEqual([]);
        expect(tidy({ tasks: [task()] })).toEqual([]);
    });
    it('reuses an earlier plan file as attempt 1 without a new planner run; rules and judge still apply', () => {
        const store = new Store(path.join(root, 'home'));
        const s = normalize({ version: 1, name: 'p', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' },
            planner: { name: 'never', argv: ['/bin/bash', '-c', 'touch "$FACTORY_PLAN_FILE.ran"; exit 1'] },
            planJudge: { name: 'judge', argv: ['/bin/bash', '-c', 'printf %s "$FACTORY_BRIEF_TEXT" > "$FACTORY_ANSWER.prompt"; echo PASS > "$FACTORY_ANSWER"'] } });
        const earlier = path.join(root, 'earlier.json');
        fs.writeFileSync(earlier, JSON.stringify({ tasks: [task({ title: 'x'.repeat(30) + ' ' + 'y'.repeat(60) })] }));
        const r = makePlan(store, { project: 'p', repo, settings: s, ideaId: 'TASK-9', words: WORDS, fromPlan: earlier });
        expect(r.result).toBe('planned');
        const dir = path.join(store.projectDir('p'), 'plan', 'TASK-9');
        expect(fs.existsSync(path.join(dir, 'plan-1.json.ran'))).toBe(false);
        const costs = store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='costs'").get();
        if (costs) expect(store.db.prepare("SELECT COUNT(*) n FROM costs WHERE role='planner'").get().n).toBe(0);
        expect(store.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='plan-reused'").get().n).toBe(1);
        // The judge sees how each check failed on today's code, so a crash is not taken for the bug (8.12.2026).
        const seen = fs.readFileSync(path.join(dir, 'judge-1.txt.prompt'), 'utf8');
        expect(seen).toMatch(/FAIL-FIRST/);
        expect(seen).toMatch(/"exit": 1/);
        expect(seen).toMatch(/fail for the right reason/);
        store.close();
    });
    it('a check the project refuses to run proves nothing; it is run again, and still refused is a reason (8.12.2026)', () => {
        const flag = path.join(root, 'busy');
        fs.writeFileSync(flag, '');
        const busy = task({ done: [{ name: 'sum', run: `if [ -e ${flag} ]; then rm ${flag}; echo "REFUSED: a release runs"; exit 3; fi; node --test tests/plan/add.test.js` }] });
        const once = failFirst(repo, 'HEAD', [busy], { dir: path.join(root, 'ff'), refusedTries: 2, refusedWaitSeconds: 0 });
        expect(once.reasons).toEqual([]);
        expect(once.results[0].refused).toBeUndefined();
        const always = task({ done: [{ name: 'sum', run: 'echo "REFUSED: a release runs" tests/plan/add.test.js; exit 3' }] });
        const r = failFirst(repo, 'HEAD', [always], { dir: path.join(root, 'ff'), refusedTries: 1, refusedWaitSeconds: 0 });
        expect(r.reasons[0]).toMatch(/refused by the project's runner/);
    });
    it('never accepts a plan without a second opinion from a different agent', () => {
        const store = new Store(path.join(root, 'home'));
        const s = normalize({ version: 1, name: 'p', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' }, planner: { name: 'a', argv: ['true'] } });
        expect(() => makePlan(store, { project: 'p', repo, settings: s, words: WORDS })).toThrow(/plan judge/);
        expect(() => makePlan(store, { project: 'p', repo, settings: { ...s, planJudge: { name: 'a', argv: ['true'] } }, words: WORDS })).toThrow(/different agent/);
        store.close();
    });
});

describe('a bug: what Noam sees, in plain Hebrew, tied to his words (9.12.2026)', () => {
    const BUG = 'הודעה כפולה';
    const SEEN = 'אחרי ששולחים הודעה, הטקסט נשאר תקוע בתיבת הכתיבה';
    const bugTask = () => task({ serves: 'F1', done: [{ name: 'text left in the box', run: 'node --test tests/plan/add.test.js', symptom: true }] });
    const findings = [{ id: 'F1', cause: 'the box is not cleared after sending', evidence: ["Noam's report"] }];
    it('refuses a bug plan with no symptom', () => {
        const r = vetShape({ findings, tasks: [bugTask()] }, { words: BUG, symptom: 'my text stays in the box after sending' });
        expect(r.join()).toMatch(/a bug plan needs "symptom"/);
    });
    it('refuses a symptom that is not in Hebrew or does not quote his words', () => {
        const r = vetShape({ findings, symptom: { seen: 'the text stays in the box', quote: 'message sent twice' }, tasks: [bugTask()] }, { words: BUG, symptom: 'x' });
        expect(r.join()).toMatch(/plain Hebrew/);
        expect(r.join()).toMatch(/his exact words/);
    });
    it('a bug plan with the symptom passes the shape rules', () => {
        expect(vetShape({ findings, symptom: { seen: SEEN, quote: BUG }, tasks: [bugTask()] }, { words: BUG, symptom: 'my text stays in the box after sending' })).toEqual([]);
    });
    it('an unclear bug must ask one closed question with 2-4 readings', () => {
        expect(vetShape({ unclear: 'two readings' }, { words: BUG, bug: true }).join()).toMatch(/question.*readings|readings/);
        expect(vetShape({ unclear: 'x', question: 'מה קורה?', readings: ['רק אחת'] }, { words: BUG, bug: true }).join()).toMatch(/2-4/);
        expect(vetShape({ unclear: 'x', question: 'מה קורה?', readings: ['ההודעה נשלחת פעמיים', 'הטקסט נשאר בתיבה'] }, { words: BUG, bug: true })).toEqual([]);
        expect(vetShape({ unclear: 'x' }, { words: WORDS })).toEqual([]); // not a bug: unchanged
    });
    it('ambiguous bug words go to "unclear": the idea pauses and Noam gets one closed question with the readings', async () => {
        const { idea, confirmSymptom } = require('../../modules/factory/intake.js');
        const store = new Store(path.join(root, 'home'));
        const unclear = { unclear: 'his words can mean two things', question: 'מה אתה רואה אחרי ששלחת?', readings: ['ההודעה מופיעה פעמיים', 'הטקסט נשאר בתיבה'] };
        const s = normalize({ version: 1, name: 'p', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' },
            planner: { name: 'planner', argv: ['/bin/bash', '-c', `printf %s "$FACTORY_BRIEF_TEXT" > "$FACTORY_PLAN_FILE.prompt"; cat > "$FACTORY_PLAN_FILE" <<'J'\n${JSON.stringify(unclear)}\nJ`] },
            planJudge: { name: 'judge', argv: ['/bin/bash', '-c', 'touch "$FACTORY_ANSWER.ran"; echo PASS > "$FACTORY_ANSWER"'] } });
        const id = idea(store, { project: 'p', repo, settings: s, words: BUG, bug: true });
        await confirmSymptom(store, { project: 'p', repo, settings: s, ideaId: id, symptom: 'something happens after I send', approval: 't', consume: async () => ({ ok: true }) });
        const r = makePlan(store, { project: 'p', repo, settings: s, ideaId: id, words: BUG });
        expect(r.result).toBe('unclear');
        expect(r.readings).toEqual(unclear.readings);
        const q = store.openQuestions('p').filter(x => x.kind === 'unclear');
        expect(q).toHaveLength(1);
        expect(q[0].question).toContain('מה אתה רואה אחרי ששלחת?');
        expect(q[0].question).toContain('1. ההודעה מופיעה פעמיים');
        expect(q[0].question).toContain('2. הטקסט נשאר בתיבה');
        const dir = path.join(store.projectDir('p'), 'plan', id);
        expect(fs.readFileSync(path.join(dir, 'plan-1.json.prompt'), 'utf8')).toMatch(/more than one way/);
        expect(fs.existsSync(path.join(dir, 'judge-1.txt.ran'))).toBe(false);
        store.close();
    });
    it('the plan judge is told to FAIL a plan whose fail-first check does not show exactly that symptom', async () => {
        const { idea, confirmSymptom } = require('../../modules/factory/intake.js');
        const store = new Store(path.join(root, 'home'));
        const plan = { findings, symptom: { seen: SEEN, quote: BUG }, tasks: [bugTask()] };
        const earlier = path.join(root, 'bug-plan.json');
        fs.writeFileSync(earlier, JSON.stringify(plan));
        const s = normalize({ version: 1, name: 'p', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' },
            planner: { name: 'never', argv: ['/bin/bash', '-c', 'exit 1'] },
            planJudge: { name: 'judge', argv: ['/bin/bash', '-c', 'printf %s "$FACTORY_BRIEF_TEXT" > "$FACTORY_ANSWER.prompt"; echo PASS > "$FACTORY_ANSWER"'] } });
        const id = idea(store, { project: 'p', repo, settings: s, words: BUG, bug: true });
        await confirmSymptom(store, { project: 'p', repo, settings: s, ideaId: id, symptom: 'my text stays in the box after sending', approval: 't', consume: async () => ({ ok: true }) });
        const r = makePlan(store, { project: 'p', repo, settings: s, ideaId: id, words: BUG, fromPlan: earlier, attempts: 1 });
        expect(r.result).toBe('planned');
        const seen = fs.readFileSync(path.join(store.projectDir('p'), 'plan', id, 'judge-1.txt.prompt'), 'utf8');
        expect(seen).toMatch(/does not show exactly that symptom/);
        expect(seen).toContain(SEEN);
        store.close();
    });
});
