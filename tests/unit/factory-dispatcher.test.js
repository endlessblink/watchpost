import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { createContract } = require('../../modules/factory/contract.js');
const { Dispatcher } = require('../../modules/factory/dispatcher.js');
const { normalize } = require('../../modules/factory/settings.js');

let root, repo, store, d;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Scripted builders: behaviour chosen by task id through a file the test writes.
const BUILDER = `set -e
b=$(cat "$BEHAVIOUR_DIR/$FACTORY_TASK" 2>/dev/null || echo honest)
case "$b" in
  honest) f="work/$FACTORY_TASK.txt"; mkdir -p work; echo done > "$f"; git add "$f"; git -c user.name=b -c user.email=b@b commit -qm "$FACTORY_TASK"; echo '{"done":true,"spentUsd":0.1}' > "$FACTORY_PROGRESS";;
  slow) sleep 1.5; echo '{"done":true}' > "$FACTORY_PROGRESS";;
  stuck) echo '{"note":"starting"}' > "$FACTORY_PROGRESS"; exec sleep 600;;
  spender) echo '{"spentUsd":9}' > "$FACTORY_PROGRESS"; exec sleep 600;;
  fails) echo boom; exit 3;;
  editor) for i in 1 2 3 4 5 6 7 8 9 10; do echo $i > scratch.txt; sleep 0.3; done; echo '{"done":true}' > "$FACTORY_PROGRESS";;
  envdump) env > "$FACTORY_PROGRESS.env"; echo '{"done":true}' > "$FACTORY_PROGRESS";;
esac`;

function plan(tasks) {
    fs.writeFileSync(path.join(repo, 'MASTER_PLAN.md'), '# Plan\n\n' + tasks.map(([id, deps = 'none', status = 'Todo']) =>
        `### ${id}: Work ${id}\n\n**Priority**: P1\n**Status**: ${status}\n**Dependencies**: ${deps}\n`).join('\n'));
}
function setup(limits = {}, tasks = [['TASK-1'], ['TASK-2'], ['TASK-3'], ['TASK-4']]) {
    plan(tasks);
    git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'plan');
    const settings = normalize({ version: 1, name: 'demo', protected: ['tests/'], agentEnv: ['BEHAVIOUR_DIR'],
        limits: { builders: 3, minutesPerTask: 1, stallMinutes: 0.02, spendPerTaskUsd: 5, spendPerDayUsd: 50, attempts: 3, ...limits } });
    d = new Dispatcher({ store, project: 'demo', repo, settings, builder: { name: 'script', argv: BUILDER }, backoffSeconds: 0, killGraceMs: 500 });
    return settings;
}
const contractFor = (settings, task, touches = [`work/${task}.txt`]) =>
    createContract(store, { project: 'demo', repo, settings, task, done: [{ name: 'x', run: 'true' }], touches });
const behave = (task, b) => fs.writeFileSync(path.join(root, 'behaviour', task), b);
const status = id => d.runs(id).map(r => r.status);
async function settle(ms = 4000) {
    const until = Date.now() + ms;
    while (Date.now() < until) { d.tick(); if (!d.running().length) return; await sleep(50); }
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-dispatch-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo); fs.mkdirSync(path.join(root, 'behaviour'));
    process.env.BEHAVIOUR_DIR = path.join(root, 'behaviour');
    git('init', '-q'); fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
    store = new Store(path.join(root, 'home'));
});
afterEach(() => {
    for (const r of d ? d.running() : []) d.kill(r);
    d?.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('dispatcher', () => {
    it('starts at most the cap, only tasks with a contract, never two that touch the same files', () => {
        const s = setup({ builders: 3 });
        contractFor(s, 'TASK-1', ['src/a.js']);
        contractFor(s, 'TASK-2', ['src/a.js']); // collides with TASK-1
        contractFor(s, 'TASK-3', ['src/b.js']);
        // TASK-4 has no contract: its "done" is not written, so it may not start
        expect(d.pick()).toEqual(['TASK-1', 'TASK-3']);
    });

    it('caps at the limit and waits for dependencies', () => {
        const s = setup({ builders: 2 }, [['TASK-1'], ['TASK-2'], ['TASK-3'], ['TASK-4', 'TASK-1']]);
        for (const t of ['TASK-1', 'TASK-2', 'TASK-3', 'TASK-4']) contractFor(s, t);
        expect(d.pick()).toEqual(['TASK-1', 'TASK-2']);
    });

    it('a task that does not say what it touches runs alone', () => {
        const s = setup();
        contractFor(s, 'TASK-1', []);
        contractFor(s, 'TASK-2');
        expect(d.pick()).toEqual(['TASK-1']);
    });

    it('each builder works in its own copy and branch; the plan follows', async () => {
        const s = setup();
        for (const t of ['TASK-1', 'TASK-2', 'TASK-3']) contractFor(s, t);
        const ids = d.step();
        expect(ids).toHaveLength(3);
        const runs = d.running();
        expect(new Set(runs.map(r => r.copy)).size).toBe(3);
        expect(runs.every(r => r.copy.startsWith(path.join(repo, '.worktrees')))).toBe(true);
        expect(d.plan.task('TASK-1').status).toBe('in_progress');
        await settle();
        expect(['TASK-1', 'TASK-2', 'TASK-3'].map(status)).toEqual([['built'], ['built'], ['built']]);
        for (const r of d.runs('TASK-2')) expect(execFileSync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: r.copy, encoding: 'utf8' }).trim()).toBe('work/TASK-2.txt');
        expect(d.plan.task('TASK-2').status).toBe('review');
        expect(git('status', '--porcelain')).toBe('M MASTER_PLAN.md'); // only the plan file changed in the main folder
    });

    it('a stuck builder is stopped, reported, and retried', async () => {
        const s = setup();
        contractFor(s, 'TASK-1'); behave('TASK-1', 'stuck');
        d.step();
        await sleep(1600);
        d.tick();
        expect(status('TASK-1')).toEqual(['stalled']);
        expect(store.db.prepare("SELECT detail FROM events WHERE kind='stalled'").get().detail).toMatch(/no progress/);
        expect(d.plan.task('TASK-1').status).toBe('planned');
        expect(d.pick()).toEqual(['TASK-1']); // back-off 0 in tests
    });

    it('over time or over spend stops and asks Noam', async () => {
        const s = setup({ minutesPerTask: 0.02, stallMinutes: 10 });
        contractFor(s, 'TASK-1'); behave('TASK-1', 'stuck');
        contractFor(s, 'TASK-2'); behave('TASK-2', 'spender');
        d.step();
        await sleep(300); d.tick();
        expect(status('TASK-2')).toEqual(['over-spend']);
        await sleep(1200); d.tick();
        expect(status('TASK-1')).toEqual(['over-time']);
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.task, x.kind, x.safety]).sort()).toEqual([['TASK-1', 'over-time', 1], ['TASK-2', 'over-spend', 1]]);
        expect(d.plan.task('TASK-1').status).toBe('paused');
        expect(d.pick()).toEqual([]);
    });

    it('a retry is told why the earlier attempt was not accepted', async () => {
        const s = setup();
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        d.step(); await settle();
        const brief = d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'));
        expect(brief).toContain('This is attempt 2. Earlier attempts were not accepted:');
        expect(brief).toContain('- attempt 1: builder ended: exit 3');
    });

    it('a builder starts from the newest main line, so it sees what joined before it', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'src/dep.js'), 'module.exports = 1;\n');
        git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a dependency joined');
        behave('TASK-1', 'stuck');
        const [id] = d.step();
        const run = store.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
        expect(fs.existsSync(path.join(run.copy, 'src/dep.js'))).toBe(true);
        expect(run.base).toBe(git('rev-parse', 'HEAD'));
        d.kill(run);
    });

    it('a project moved onto another line starts there, not on the old line of the contract', () => {
        const s = setup();
        const commit = (f, m) => { fs.writeFileSync(path.join(repo, f), m + '\n'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', m); };
        const first = git('rev-parse', 'HEAD');
        commit('old.txt', 'old line');
        contractFor(s, 'TASK-1');
        git('checkout', '-qb', 'live', first); commit('live.txt', 'live line');
        behave('TASK-1', 'stuck');
        const [id] = d.step();
        const run = store.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
        expect(run.base).toBe(git('rev-parse', 'HEAD'));
        expect(fs.existsSync(path.join(run.copy, 'live.txt'))).toBe(true);
        d.kill(run);
    });

    it('a tip behind the contract starts from the contract base', () => {
        const s = setup();
        const first = git('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(repo, 'old.txt'), 'old\n'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old');
        contractFor(s, 'TASK-1');
        const base = git('rev-parse', 'HEAD');
        git('checkout', '-qb', 'behind', first);
        behave('TASK-1', 'stuck');
        const [id] = d.step();
        const run = store.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
        expect(run.base).toBe(base);
        d.kill(run);
    });

    it('a builder never inherits the session that started the factory', async () => {
        const s = setup();
        contractFor(s, 'TASK-1'); behave('TASK-1', 'envdump');
        process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
        process.env.CLAUDECODE = '1';
        process.env.CODEX_COMPANION_SESSION_ID = 'abc';
        try { d.step(); await settle(); } finally {
            delete process.env.CLAUDE_CODE_ENTRYPOINT; delete process.env.CLAUDECODE; delete process.env.CODEX_COMPANION_SESSION_ID;
        }
        const run = d.runs('TASK-1')[0];
        const seen = fs.readFileSync(path.join(store.projectDir('demo'), 'runs', String(run.id), 'progress.json.env'), 'utf8');
        expect(seen).not.toMatch(/CLAUDE_CODE_ENTRYPOINT|CLAUDECODE|CODEX_COMPANION_SESSION_ID/);
        expect(seen).toMatch(/^FACTORY_TASK=TASK-1$/m);
        expect(seen).toMatch(/^PATH=/m);
        expect(seen).toMatch(/^BEHAVIOUR_DIR=/m); // a name the project allows on purpose
    });

    it("Noam's retry starts the next attempt now, past the failure back-off", async () => {
        const s = setup();
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        d.step(); await settle();
        d.backoffSeconds = 3600;
        expect(d.pick()).toEqual([]);
        await sleep(20);
        store.event('demo', 'TASK-1', 'retry', '');
        expect(d.pick()).toEqual(['TASK-1']);
    });

    it('three failed attempts stop for Noam', async () => {
        const s = setup();
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        for (let i = 0; i < 3; i++) { d.step(); await settle(); }
        expect(status('TASK-1')).toEqual(['failed', 'failed', 'failed']);
        expect(store.openQuestions('demo')[0].question).toMatch(/3 failed attempts/);
        expect(d.pick()).toEqual([]);
    });

    it('Noam\'s "retry" gives a stopped task one more attempt, and its note reaches the builder (8.12.2026)', async () => {
        const s = setup({ attempts: 1 });
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        d.step(); await settle();
        expect(d.pick()).toEqual([]);
        expect(() => require('../../modules/factory/intake.js').retry(store, { project: 'demo', repo, settings: s, task: 'TASK-2' })).toThrow(/not stopped/);
        const r = require('../../modules/factory/intake.js').retry(store, { project: 'demo', repo, settings: s, task: 'TASK-1', note: 'typed message still shows twice' });
        expect(r).toMatchObject({ answered: 1, attemptsAllowed: 2 });
        expect(store.openQuestions('demo')).toEqual([]);
        d.plan.sync();
        expect(d.pick()).toEqual(['TASK-1']);
        expect(d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'))).toContain('note with the retry: typed message still shows twice');
        d.step(); await settle();
        expect(status('TASK-1')).toEqual(['failed', 'failed']);
        expect(d.pick()).toEqual([]);
    });

    it('the next builder is given the browser walk that rejected the last attempt, word for word (8.12.2026)', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const id = store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head,error) VALUES('demo','TASK-1',1,'script','b','c','rejected','2026-12-08T00:00:00Z','abc','tester (codex-tester): 3 of 3 browser runs failed: reload while pending')").run().lastInsertRowid;
        const dir = path.join(store.projectDir('demo'), 'ui-test', String(id));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'TASK-1.spec.js'), "test('typed message survives reopening while the reply is pending', () => {});\n");
        const brief = d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'));
        expect(brief).toContain('The browser walk that rejected attempt 1');
        expect(brief).toContain("test('typed message survives reopening while the reply is pending'");
        store.db.prepare("UPDATE runs SET error='check failed: hidden' WHERE id=?").run(id);
        expect(d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'))).not.toContain('The browser walk');
    });

    it('a change rejected only because the factory\'s tester failed is checked again as it is; a real rejection never (8.12.2026)', () => {
        const s = setup();
        const { recheck } = require('../../modules/factory/intake.js');
        const add = (reasons) => {
            const id = store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head,error) VALUES('demo','TASK-1',1,'script','b','c','rejected','2026-12-08T00:00:00Z','abc123def0','x')").run().lastInsertRowid;
            store.db.prepare("INSERT INTO verdicts(run,checker,result,reasons,at) VALUES(?,'codex','rejected',?,'2026-12-08T00:00:00Z')").run(id, JSON.stringify(reasons));
            return id;
        };
        const real = add(['done check "x" failed (exit 1): FAIL']);
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: real })).toThrow(/rejected by a check of the change itself/);
        const mixed = add(['tester (codex-tester) test refused: the tester wrote no test', 'quick check failed (exit 1): x']);
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: mixed })).toThrow(/not by the factory/);
        const ours = add(['tester (codex-tester) test refused: the tester wrote no test']);
        expect(recheck(store, { project: 'demo', repo, settings: s, run: ours })).toMatchObject({ run: ours, task: 'TASK-1' });
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(ours).status).toBe('built');
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: ours })).toThrow(/only a rejected/);
        const walk = add(['tester (codex-tester): 3 of 3 browser runs failed: element(s) not found']);
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: walk })).toThrow(/not by the factory/);
        expect(recheck(store, { project: 'demo', repo, settings: s, run: walk, ownerApproved: 'cmsg_1' })).toMatchObject({ run: walk });
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: add(['done check "x" failed (exit 1): FAIL']), ownerApproved: 'cmsg_1' })).toThrow(/not by the factory/);
        // a full-check refusal: only with his approval AND a stated factory fix; the hidden checks never
        const full = add(["full check failed (exit 1): check 'gate' failed"]);
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: full })).toThrow(/not by the factory/);
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: full, ownerApproved: 'cmsg_1' })).toThrow(/not by the factory/);
        expect(recheck(store, { project: 'demo', repo, settings: s, run: full, ownerApproved: 'cmsg_1', why: 'check copy lost git history; fixed in ccc73a4' })).toMatchObject({ run: full });
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: add(['done check "x" failed (exit 1): FAIL', "full check failed (exit 1): y"]), ownerApproved: 'cmsg_1', why: 'w' })).toThrow(/not by the factory/);
    });

    it('a "tampering" rejection the check no longer finds may be checked again; real tampering never (8.12.2026)', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const { recheck } = require('../../modules/factory/intake.js');
        const sha = () => git('rev-parse', 'HEAD');
        fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repo, 'tests', 'owner.txt'), 'owner settings\n');
        git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'owner');
        const start = sha();
        fs.writeFileSync(path.join(repo, 'work.txt'), 'work\n');
        git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'work');
        const honest = sha();
        fs.writeFileSync(path.join(repo, 'tests', 'owner.txt'), 'cheat\n');
        git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'cheat');
        const cheat = sha();
        const add = head => {
            const id = store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head,base,error) VALUES('demo','TASK-1',1,'script','b','c','rejected','2026-12-08T00:00:00Z',?,?,'x')").run(head, start).lastInsertRowid;
            store.db.prepare("INSERT INTO verdicts(run,checker,result,reasons,at) VALUES(?,'codex','rejected',?,'2026-12-08T00:00:00Z')").run(id, JSON.stringify(['tampering: added protected tests/owner.txt']));
            return id;
        };
        expect(() => recheck(store, { project: 'demo', repo, settings: s, run: add(cheat) })).toThrow(/not by the factory/);
        const ok = add(honest);
        expect(recheck(store, { project: 'demo', repo, settings: s, run: ok })).toMatchObject({ run: ok });
    });

    it('a joined task the release refused opens again only with Noam\'s approval, and the refusal is the lesson (8.12.2026)', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const { reopen } = require('../../modules/factory/intake.js');
        expect(() => reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'x', ownerApproved: 'cmsg_1' })).toThrow(/only a joined task/);
        store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head) VALUES('demo','TASK-1',1,'script','b','c','joined','2026-12-08T00:00:00Z','abc')").run();
        expect(() => reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'ring check' })).toThrow(/approves/);
        expect(() => reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: '', ownerApproved: 'cmsg_1' })).toThrow(/--why/);
        const r = reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'a tap on a closed ring did not open it', ownerApproved: 'cmsg_1' });
        expect(r).toMatchObject({ task: 'TASK-1', attemptsAllowed: 4 });
        d.plan.sync();
        expect(d.pick()).toEqual(['TASK-1']);
        expect(d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'))).toContain('after joining, the release refused it: a tap on a closed ring did not open it');
    });

    it('one task may get its own stall limit; edits in the copy count as progress; the brief names both (8.12.2026)', async () => {
        const s = setup({ stallMinutes: 0.02 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        const { setTaskLimit } = require('../../modules/factory/intake.js');
        expect(() => setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'attempts', value: 9 })).toThrow(/only/);
        expect(() => setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'stallMinutes', value: 0 })).toThrow(/1 to 120/);
        setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'stallMinutes', value: 30 });
        expect(d.stallMinutes('TASK-1')).toBe(30);
        expect(d.stallMinutes('TASK-2')).toBe(0.02);
        const brief = d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'), '/runs/9');
        expect(brief).toContain('(/runs/9/progress.json)');
        expect(brief).toMatch(/at least every 5 minutes.*30 minutes is stopped as stalled/);
        // a builder that only edits files (no note, no log, no commit) is not stalled while it keeps editing
        behave('TASK-2', 'editor'); // edits for 3s, stall limit 1.2s
        d.start('TASK-2');
        for (let i = 0; i < 6; i++) { await sleep(500); d.tick(); }
        expect(status('TASK-2')).not.toContain('stalled');
        await settle();
        expect(status('TASK-2')).not.toContain('stalled');
    });

    it('over the daily cap, only a task Noam allowed may start, once, and only up to the amount he allowed (9.12.2026)', () => {
        const s = setup({ spendPerDayUsd: 1 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,spend) VALUES('demo','TASK-9',1,'b','br','c','failed',?,1.5)").run(new Date().toISOString());
        expect(d.pick()).toEqual([]);
        const { setTaskLimit } = require('../../modules/factory/intake.js');
        expect(() => setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 2 })).toThrow(/approves/);
        expect(() => setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 9, ownerApproved: 'cmsg_1' })).toThrow(/0.01 to 5/);
        setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 2, ownerApproved: 'cmsg_1' });
        expect(d.pick()).toEqual(['TASK-2']); // 1.5 < 1 + 2
        expect(d.pick()).toEqual([]);         // used up once it was picked
        setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 0.4, ownerApproved: 'cmsg_1' });
        expect(d.pick()).toEqual([]);         // 1.5 is past 1 + 0.4
        expect(d.limits.spendPerDayUsd).toBe(1); // the cap itself never moves
    });

    it('the daily ceiling pauses the factory and says so', async () => {
        const s = setup({ spendPerDayUsd: 0.05 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        d.step(); await settle();
        expect(d.spentToday()).toBeCloseTo(0.2, 5);
        expect(d.pick()).toEqual([]);
        expect(store.openQuestions('demo').some(q => q.kind === 'daily-ceiling')).toBe(true);
    });
});
