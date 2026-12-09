import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { createContract, loadContract } = require('../../modules/factory/contract.js');
const { Checker } = require('../../modules/factory/checker.js');
const { Dispatcher } = require('../../modules/factory/dispatcher.js');
const { Factory } = require('../../modules/factory/runner.js');
const { idea, planTasks } = require('../../modules/factory/intake.js');
const { normalize } = require('../../modules/factory/settings.js');
const { metrics } = require('../../modules/factory/metrics.js');
const roles = require('../../modules/factory/roles.js');

let root, repo, store, settings;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
// Scripted reviewers: they write the verdict the test asks for in $VERDICTS/<role>.
const reviewer = name => ({ name, argv: `cat "$VERDICTS/$FACTORY_ROLE" > "$FACTORY_VERDICT" 2>/dev/null; echo '{"total_cost_usd": 0.07}'` });
const verdict = (role, v) => { fs.mkdirSync(process.env.VERDICTS, { recursive: true }); fs.writeFileSync(path.join(process.env.VERDICTS, role), JSON.stringify(v)); };

function built(task, files, { builder = 'claude', touches = Object.keys(files) } = {}) {
    const copy = path.join(repo, '.worktrees', task);
    const base = createContract(store, { project: 'demo', repo, settings, task, title: `work ${task}`, touches,
        done: [{ name: 'files there', run: `test -f ${Object.keys(files)[0]}` }], scenarios: ['opening the page shows the title'] }).base;
    git(repo, 'worktree', 'add', '-q', '-b', `f/${task}`, copy, base);
    for (const [rel, text] of Object.entries(files)) write(copy, rel, text);
    git(copy, 'add', '-A'); git(copy, '-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-qm', task);
    return store.db.prepare(`INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,claimed_done,head) VALUES('demo',?,1,?,?,?,'built',?,1,?)`)
        .run(task, builder, `f/${task}`, copy, new Date().toISOString(), git(copy, 'rev-parse', 'HEAD')).lastInsertRowid;
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-roles-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    process.env.VERDICTS = path.join(root, 'verdicts');
    git(repo, 'init', '-q', '-b', 'main');
    write(repo, '.gitignore', '.worktrees/\n');
    write(repo, 'tests/t.sh', 'exit 0\n');
    write(repo, 'MASTER_PLAN.md', ['TASK-1', 'TASK-2', 'TASK-3'].map(t => `### ${t}: work\n\n**Status**: In Progress\n`).join('\n'));
    git(repo, 'add', '-A'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
    settings = normalize({ version: 1, name: 'demo', check: { quick: 'bash tests/t.sh', full: 'bash tests/t.sh' }, protected: ['tests/'],
        riskyPaths: ['billing/'], qa: reviewer('codex-qa'), review: reviewer('codex-review'), agentEnv: ['VERDICTS'] });
    store = new Store(path.join(root, 'home'));
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('rule router', () => {
    it('decides the kind from files, and a planner can only make it stricter', () => {
        expect(roles.kindOf(['src/a.js'], settings)).toBe('code');
        expect(roles.kindOf(['src/page.html'], settings)).toBe('screen');
        expect(roles.kindOf(['src/page.html', 'billing/pay.js'], settings)).toBe('risky');
        const c1 = createContract(store, { project: 'demo', repo, settings, task: 'TASK-1', done: [{ name: 'x', run: 'true' }], touches: ['web/index.html'], kind: 'code' });
        expect(c1).toMatchObject({ kind: 'screen', plannerKind: 'code', route: { qa: true, review: false } });
        const c2 = createContract(store, { project: 'demo', repo, settings, task: 'TASK-2', done: [{ name: 'x', run: 'true' }], touches: ['src/a.js'], kind: 'risky' });
        expect(c2).toMatchObject({ kind: 'risky', route: { review: true, owner: true } });
    });
});

describe('intake', () => {
    it('labels the idea with its strictest task, and pauses an unclear idea for Noam', () => {
        const id = idea(store, { project: 'demo', repo, settings, words: 'Charge for exports' });
        planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [
            { key: 'a', title: 'Export button', touches: ['web/export.html'], done: [{ name: 'x', run: 'true' }] },
            { key: 'b', title: 'Charge', touches: ['billing/charge.js'], done: [{ name: 'x', run: 'true' }] }] });
        expect(fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8')).toContain('**Risk**: risky');
        const vague = idea(store, { project: 'demo', repo, settings, words: 'Make it better' });
        expect(planTasks(store, { project: 'demo', repo, settings, ideaId: vague, unclear: 'better how: faster, prettier, or cheaper?' })).toEqual({});
        expect(store.openQuestions('demo').map(q => q.kind)).toContain('unclear');
    });
});

describe('design gate', () => {
    it('a screen task gets mockups and waits for Noam\'s pick before any builder starts', async () => {
        const s = { ...settings, qa: undefined, designer: { name: 'designer', argv: 'for i in 1 2; do echo "<h1>Option $i</h1>" > "$FACTORY_DESIGN_DIR/option-$i.html"; done; echo \'{"total_cost_usd": 0.2}\'' } };
        createContract(store, { project: 'demo', repo, settings: s, task: 'TASK-1', title: 'New page', done: [{ name: 'x', run: 'true' }], touches: ['web/new.html'] });
        execFileSync('sed', ['-i', 's/In Progress/Todo/', path.join(repo, 'MASTER_PLAN.md')]);
        const f = new Factory({ store, project: 'demo', repo, settings: s, builder: { name: 'b', argv: 'true' }, checker: { name: 'c' }, mode: 'enforce' });
        await f.step();
        const q = store.openQuestions('demo').find(x => x.kind === 'design');
        expect(q.question).toMatch(/1\) .*option-1\.html .*2\) .*option-2\.html/);
        expect(f.dispatcher.runs('TASK-1')).toEqual([]);
        expect(f.dispatcher.pick()).not.toContain('TASK-1');
        store.answer(q.id, 'pick:2');
        expect(f.dispatcher.pick()).toContain('TASK-1');
        expect(metrics(store, { project: 'demo' }).costByRole.designer).toBe(0.2);
        f.close();
    });
});

describe('QA and reviewer', () => {
    let checker;
    beforeEach(() => { checker = new Checker({ store, project: 'demo', repo, settings, checker: { name: 'checker' } }); });
    afterEach(() => checker.close());

    it('a QA "no" sends the work back with the finding, and the next builder brief carries it', () => {
        verdict('qa', { pass: false, findings: ['scenario 1: the title is missing'] });
        const id = built('TASK-1', { 'web/index.html': '<p>no title</p>' });
        const v = checker.check(id);
        expect(v.result).toBe('rejected');
        expect(v.reasons).toEqual(['qa (codex-qa) found: scenario 1: the title is missing']);
        const d = new Dispatcher({ store, project: 'demo', repo, settings });
        expect(d.brief('TASK-1', loadContract(store, 'demo', 'TASK-1'))).toContain('scenario 1: the title is missing');
        d.close();
    });

    it('both "yes" on a risky change still waits for Noam; the cost of each role is kept', () => {
        verdict('review', { pass: true, findings: [], costUsd: 0.3 });
        const id = built('TASK-2', { 'billing/charge.js': 'charge()' });
        expect(checker.check(id)).toMatchObject({ result: 'needs-owner', reasons: ['it is a risky change (risky)'] });
        expect(metrics(store, { project: 'demo' }).costByRole).toMatchObject({ review: 0.3 });
    });

    it('no verdict fails closed; a reviewer may not judge its own build', () => {
        const id = built('TASK-1', { 'web/index.html': '<h1>t</h1>' });
        expect(checker.check(id).reasons[0]).toMatch(/qa \(codex-qa\) gave no verdict/);
        const id2 = built('TASK-3', { 'web/other.html': '<h1>t</h1>' }, { builder: 'codex-qa' });
        expect(checker.check(id2).reasons[0]).toMatch(/refused, codex-qa built this change/);
    });

    it('a "no" for style alone does not block; a named scenario or a real-risk tag does', () => {
        verdict('qa', { pass: false, findings: ['naming: the variable could be clearer', 'scenario 9: not a scenario of this task'] });
        const id = built('TASK-1', { 'web/index.html': '<h1>t</h1>' });
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
        expect(store.db.prepare("SELECT detail FROM events WHERE kind='finding-ignored'").get().detail).toMatch(/naming: the variable could be clearer/);
        verdict('review', { pass: false, findings: ['readability: long function', 'bug: charges twice when retried'] });
        const id2 = built('TASK-2', { 'billing/charge.js': 'charge()' });
        expect(checker.check(id2).reasons).toEqual(['review (codex-review) found: bug: charges twice when retried']);
    });

    it('reviewers run only after the tests pass', () => {
        verdict('qa', { pass: true, findings: [] });
        settings.check.full = 'exit 1';
        const id = built('TASK-1', { 'web/index.html': '<h1>t</h1>' });
        const v = checker.check(id);
        expect(v.reasons.join()).toMatch(/full check failed/);
        expect(v.reasons.join()).not.toMatch(/qa/);
        expect(fs.existsSync(path.join(store.projectDir('demo'), 'review'))).toBe(false);
    });

    it('a "code" task that changed a screen file is rerouted and needs a mockup first', () => {
        settings.designer = { name: 'designer', argv: 'true' };
        const id = built('TASK-1', { 'src/a.js': '1', 'web/page.html': '<h1>x</h1>' }, { touches: ['src/a.js'] });
        expect(checker.check(id).reasons).toEqual(['it changed screen files, so it is now a screen task and needs a mockup pick before it is built']);
        expect(loadContract(store, 'demo', 'TASK-1')).toMatchObject({ kind: 'screen', tightened_from: 'code' });
    });
});

describe('real cost', () => {
    it('is read from what an agent printed', () => {
        expect(roles.costFromOutput('{"type":"result","total_cost_usd": 0.4213}')).toBe(0.4213);
        expect(roles.costFromOutput('no cost here')).toBe(0);
    });
});

describe('usage in tokens (Noam 11.11.2026: tokens, not money)', () => {
    it('reads Claude usage and Codex "tokens used", and stores tokens beside the dollar estimate', async () => {
        const { tokensFromOutput, recordCost } = require('../../modules/factory/roles.js');
        const { Store } = require('../../modules/factory/store.js');
        const { metrics } = require('../../modules/factory/metrics.js');
        expect(tokensFromOutput('{"usage":{"input_tokens":10,"cache_creation_input_tokens":5,"cache_read_input_tokens":100,"output_tokens":20},"total_cost_usd":0.4}')).toBe(135);
        expect(tokensFromOutput('done\ntokens used\n35,651\n')).toBe(35651);
        const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-tokens-'));
        const store = new Store(home);
        recordCost(store, { project: 'p', task: 'TASK-1', role: 'judge', agent: 'codex', tokens: 35651 });
        recordCost(store, { project: 'p', task: 'TASK-1', role: 'builder', agent: 'claude', usd: 0.4, tokens: 135 });
        const m = metrics(store, { project: 'p' });
        expect(m.tokensByRole).toEqual({ builder: 135, judge: 35651 });
        expect(m.tokensPerTask).toBe(35786);
        store.close(); fs.rmSync(home, { recursive: true, force: true });
    });
});
