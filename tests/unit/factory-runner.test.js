import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { idea, planTasks } = require('../../modules/factory/intake.js');
const { Factory } = require('../../modules/factory/runner.js');
const { normalize } = require('../../modules/factory/settings.js');
const { metrics } = require('../../modules/factory/metrics.js');

let root, repo, store, settings;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const planText = () => fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8');
// A builder that does what the brief's task asks: writes "ok <task>" into each touched file.
const BUILDER = { name: 'script-builder', argv: `set -e
printf "%s\\n" "$FACTORY_TOUCHES" | while read -r f; do mkdir -p "$(dirname "$f")"; echo "ok $FACTORY_TASK" > "$f"; done
git add -A -- src; git -c user.name=b -c user.email=b@b commit -qm "$FACTORY_TASK" -m "Built: $FACTORY_TASK"
echo '{"done":true,"spentUsd":0.01}' > "$FACTORY_PROGRESS"` };

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-runner-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    process.env.LIVE = path.join(root, 'live.txt');
    git('init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
    fs.writeFileSync(path.join(repo, 'MASTER_PLAN.md'), '# Plan\n');
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.writeFileSync(path.join(repo, 'tests/all.sh'), 'test -d .\n');
    git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
    settings = normalize({ version: 1, name: 'demo', check: { quick: 'bash tests/all.sh', full: 'bash tests/all.sh' }, protected: ['tests/'],
        release: `bash -c 'echo "$0" > "$LIVE"'`, rollback: 'true', watch: { command: 'test -s "$LIVE"', minutes: 0.03, everySeconds: 1 },
        limits: { stallMinutes: 1 } });
    store = new Store(path.join(root, 'home'));
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('intake and plan', () => {
    it('keeps the idea in Noam\'s words and refuses tasks without a machine-checkable done', () => {
        const id = idea(store, { project: 'demo', repo, settings, words: 'Show a hello line', ledger: 'R-1' });
        expect(planText()).toContain(`### ${id}: Idea: Show a hello line`);
        expect(planText()).toContain('**Noam\'s words**: "Show a hello line"');
        expect(() => planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [{ key: 'a', title: 'x', touches: ['src/a'], done: [] }] }))
            .toThrow(/machine-checkable/);
        expect(() => planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [{ key: 'a', title: 'x', touches: [], done: [{ name: 'n', run: 'true' }] }] }))
            .toThrow(/which files/);
    });
});

describe('a bug starts from the reporter\'s confirmed symptom (9.12.2026)', () => {
    it('nothing is planned until he confirms what he sees with his token, and the plan must reproduce exactly that', async () => {
        const { confirmSymptom } = require('../../modules/factory/intake.js');
        const { vetShape } = require('../../modules/factory/planner.js');
        const id = idea(store, { project: 'demo', repo, settings, words: 'הודעה כפולה', bug: true });
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.kind, x.safety])).toEqual([['symptom', 1]]);
        expect(q[0].question).toContain('"הודעה כפולה"');
        const task = (mark) => ({ key: 'a', title: 'Fix it', touches: ['src/a.txt'], done: [{ name: 'repro', run: 'grep -q ok src/a.txt', ...(mark ? { symptom: true } : {}) }] });
        expect(() => planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [task(true)] })).toThrow(/without a symptom/);
        await expect(confirmSymptom(store, { project: 'demo', repo, settings, ideaId: id, symptom: 'my text stays in the box after I send it' })).rejects.toThrow(/approval token/);
        await confirmSymptom(store, { project: 'demo', repo, settings, ideaId: id, symptom: 'my text stays in the box after I send it', approval: 't', consume: async () => ({ ok: true }) });
        expect(store.openQuestions('demo')).toEqual([]);
        expect(() => planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [task(false)] })).toThrow(/"symptom": true/);
        expect(Object.keys(planTasks(store, { project: 'demo', repo, settings, ideaId: id, tasks: [task(true)] }))).toEqual(['a']);
        // the planner's rules: no check marked as the symptom is a reason to send the plan back
        const plan = { tasks: [{ ...task(false), serves: 'הודעה כפולה', hidden: [{ path: 'tests/x.sh', content: 'x' }] }] };
        plan.tasks[0].done[0].run = 'bash tests/x.sh';
        expect(vetShape(plan, { words: 'הודעה כפולה', symptom: 'my text stays in the box' }).join()).toMatch(/must reproduce exactly the symptom/);
        plan.tasks[0].done[0].symptom = true;
        plan.symptom = { seen: 'אחרי ששולחים הודעה, הטקסט נשאר בתיבה', quote: 'הודעה כפולה' };
        expect(vetShape(plan, { words: 'הודעה כפולה', symptom: 'my text stays in the box' }).join()).not.toMatch(/symptom/);
    });
});

describe('the whole line, idea to live', () => {
    it('two dependent tasks are built, checked, joined, released, and the idea closes', async () => {
        const ideaId = idea(store, { project: 'demo', repo, settings, words: 'Two small things' });
        const ids = planTasks(store, { project: 'demo', repo, settings, ideaId, tasks: [
            { key: 'a', title: 'First thing', touches: ['src/a.txt'], done: [{ name: 'a written', run: 'grep -q ok src/a.txt' }] },
            { key: 'b', title: 'Second thing', touches: ['src/b.txt'], after: ['a'], done: [{ name: 'b written', run: 'grep -q ok src/b.txt' }] },
        ] });
        const f = new Factory({ store, project: 'demo', repo, settings, builder: BUILDER, checker: { name: 'codex' }, release: 'direct', mode: 'enforce' });
        const log = await f.drain({ everyMs: 100, maxMs: 60000 });
        f.close();
        expect(log.flatMap(s => s.decided.map(d => [d.task, d.result]))).toEqual([[ids.a, 'passed'], [ids.b, 'passed']]);
        expect(log.flatMap(s => s.released.map(r => r.result))).toEqual(['live', 'live']);
        expect(fs.readFileSync(path.join(repo, 'src/b.txt'), 'utf8')).toBe(`ok ${ids.b}\n`);
        expect(fs.readFileSync(process.env.LIVE, 'utf8').trim()).toBe(git('rev-parse', 'HEAD'));
        for (const id of [ids.a, ids.b, ideaId]) expect(planText()).toContain(`### ~~${id}~~`);
        expect(metrics(store, { project: 'demo' })).toMatchObject({ tasksFinished: 2, noTouchShare: 1, falseDoneRate: 0, releasesLive: 2 });
        expect(fs.readdirSync(path.join(repo, '.worktrees'))).toEqual([]);
    });
    it('a joined change the project\'s release refused as busy leaves a question for the hub, never silence (9.12.2026)', async () => {
        const ideaId = idea(store, { project: 'demo', repo, settings, words: 'One small thing' });
        planTasks(store, { project: 'demo', repo, settings, ideaId, tasks: [
            { key: 'a', title: 'First thing', touches: ['src/a.txt'], done: [{ name: 'a written', run: 'grep -q ok src/a.txt' }] },
        ] });
        const busy = { ...settings, release: `bash -c 'echo busy; exit 75'` };
        const f = new Factory({ store, project: 'demo', repo, settings: busy, builder: BUILDER, checker: { name: 'codex' }, release: 'direct', mode: 'enforce' });
        const log = await f.drain({ everyMs: 100, maxMs: 60000 });
        f.close();
        expect(log.flatMap(s => s.released.map(r => r.result))).toEqual(['busy']);
        expect(store.openQuestions('demo').map(q => [q.kind.split(':')[0], q.safety])).toEqual([['release-busy', 1]]);
    });
});
