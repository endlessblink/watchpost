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
// Wait for a builder's spend to be on disk, however busy the machine is (a fixed sleep raced, 14.12).
async function spendWritten(id, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const run = d.running().find(r => r.task === id);
        try { if (run && JSON.parse(fs.readFileSync(path.join(d.runDir(run), 'progress.json'), 'utf8')).spentUsd) return; } catch { /* not written yet */ }
        if (Date.now() > end) throw new Error(`${id}: no spend written within ${timeoutMs} ms`);
        await sleep(50);
    }
}
// Wait for a real event on disk or in the dispatcher, not a fixed clock (TASK-1863, 14.12: at load 16-18 a builder's start
// took longer than the 1.2 s the old sleeps allowed).
async function until(what, cond, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        if (cond()) return;
        if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs} ms`);
        await sleep(50);
    }
}
const copyOf = id => d.running().find(r => r.task === id)?.copy;
const progressWritten = id => { const run = d.running().find(r => r.task === id); return !!run && fs.existsSync(path.join(d.runDir(run), 'progress.json')); };
async function tickUntil(id, want, timeoutMs = 15000) {
    await until(`${id} ${want}`, () => { d.tick(); return status(id).includes(want); }, timeoutMs);
}
// Returns as soon as the builders are done; the limit is long because a busy machine starts them slowly.
async function settle(ms = 20000) {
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

// Noam's one-time approval: the test stands in for the hub (a token that is accepted, or refused).
const ok = { approval: 'tok', consume: async () => ({ ok: true }) };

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
        const s = setup({ stallMinutes: 10 }); // about copies and branches, not stalls: a slow start on a busy PC is no stall (TASK-1863)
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
        await until('TASK-1 progress note', () => progressWritten('TASK-1'));
        d.tick();
        expect(status('TASK-1')).toEqual(['building']); // its note is fresh: not stalled yet
        await tickUntil('TASK-1', 'stalled');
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
        await spendWritten('TASK-2'); d.tick();
        expect(status('TASK-2')).toEqual(['over-spend']);
        await tickUntil('TASK-1', 'over-time');
        expect(status('TASK-1')).toEqual(['over-time']);
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.task, x.kind, x.safety]).sort()).toEqual([['TASK-1', 'over-time', 1], ['TASK-2', 'over-spend', 1]]);
        expect(d.plan.task('TASK-1').status).toBe('paused');
        expect(d.pick()).toEqual([]);
    });

    it('a run over both its spend and its time is stopped for its spend (14.12: the over-spend test raced on a busy PC)', async () => {
        const s = setup({ minutesPerTask: 0.02, stallMinutes: 10 });
        contractFor(s, 'TASK-2'); behave('TASK-2', 'spender');
        d.step();
        await spendWritten('TASK-2');
        const now = Date.now();
        d.clock = () => now + 60 * 1000; // the first look comes after the time limit, as on a loaded machine
        d.tick();
        expect(status('TASK-2')).toEqual(['over-spend']);
    });

    it('a retry is told why the earlier attempt was not accepted', async () => {
        const s = setup({ stallMinutes: 10 }); // about failed attempts, not stalls: a slow start on a busy PC is no stall (TASK-1863)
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
        const s = setup({ stallMinutes: 10 }); // about failed attempts, not stalls (TASK-1863)
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        d.step(); await settle();
        d.backoffSeconds = 3600;
        expect(d.pick()).toEqual([]);
        await sleep(20);
        store.event('demo', 'TASK-1', 'retry', '');
        expect(d.pick()).toEqual(['TASK-1']);
    });

    it('three failed attempts stop for Noam', async () => {
        const s = setup({ stallMinutes: 10 }); // about failed attempts, not stalls (TASK-1863)
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        for (let i = 0; i < 3; i++) { d.step(); await settle(); }
        expect(status('TASK-1')).toEqual(['failed', 'failed', 'failed']);
        expect(store.openQuestions('demo')[0].question).toMatch(/3 failed attempts/);
        expect(d.pick()).toEqual([]);
    });

    it('Noam\'s "retry" gives a stopped task one more attempt, and its note reaches the builder (8.12.2026)', async () => {
        const s = setup({ attempts: 1, stallMinutes: 10 }); // about failed attempts, not stalls (TASK-1863)
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        d.step(); await settle();
        expect(d.pick()).toEqual([]);
        const { retry } = require('../../modules/factory/intake.js');
        await expect(retry(store, { project: 'demo', repo, settings: s, task: 'TASK-2', ...ok })).rejects.toThrow(/not stopped/);
        await expect(retry(store, { project: 'demo', repo, settings: s, task: 'TASK-1' })).rejects.toThrow(/approval token/);
        expect(store.openQuestions('demo').length).toBe(1); // a refused retry answers nothing
        const asked = [];
        const r = await retry(store, { project: 'demo', repo, settings: s, task: 'TASK-1', note: 'typed message still shows twice', approval: 'tok', consume: async a => { asked.push(a); return { ok: true }; } });
        expect(asked).toEqual([{ token: 'tok', task: 'TASK-1', action: 'retry', attempt: 2 }]);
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

    it('a change rejected only because the factory\'s tester failed is checked again as it is; a real rejection never (8.12.2026)', async () => {
        const s = setup();
        const { recheck } = require('../../modules/factory/intake.js');
        const add = (reasons) => {
            const id = store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head,error) VALUES('demo','TASK-1',1,'script','b','c','rejected','2026-12-08T00:00:00Z','abc123def0','x')").run().lastInsertRowid;
            store.db.prepare("INSERT INTO verdicts(run,checker,result,reasons,at) VALUES(?,'codex','rejected',?,'2026-12-08T00:00:00Z')").run(id, JSON.stringify(reasons));
            return id;
        };
        const real = add(['done check "x" failed (exit 1): FAIL']);
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: real, ...ok })).rejects.toThrow(/rejected by a check of the change itself/);
        const mixed = add(['tester (codex-tester) test refused: the tester wrote no test', 'quick check failed (exit 1): x']);
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: mixed, ...ok })).rejects.toThrow(/not by the factory/);
        const ours = add(['tester (codex-tester) test refused: the tester wrote no test']);
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: ours })).rejects.toThrow(/one-time approval token/);
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: ours, approval: 'used', consume: async () => ({ ok: false, reason: 'token already used' }) })).rejects.toThrow(/token already used/);
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(ours).status).toBe('rejected');
        expect(await recheck(store, { project: 'demo', repo, settings: s, run: ours, ...ok })).toMatchObject({ run: ours, task: 'TASK-1' });
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(ours).status).toBe('built');
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: ours, ...ok })).rejects.toThrow(/only a rejected/);
        const walk = add(['tester (codex-tester): 3 of 3 browser runs failed: element(s) not found']);
        expect(await recheck(store, { project: 'demo', repo, settings: s, run: walk, ...ok })).toMatchObject({ run: walk });
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: add(['done check "x" failed (exit 1): FAIL']), ...ok })).rejects.toThrow(/not by the factory/);
        // a full-check refusal: only with a stated factory fix; the hidden checks never
        const full = add(["full check failed (exit 1): check 'gate' failed"]);
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: full, ...ok })).rejects.toThrow(/not by the factory/);
        expect(await recheck(store, { project: 'demo', repo, settings: s, run: full, ...ok, why: 'check copy lost git history; fixed in ccc73a4' })).toMatchObject({ run: full });
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: add(['done check "x" failed (exit 1): FAIL', "full check failed (exit 1): y"]), ...ok, why: 'w' })).rejects.toThrow(/not by the factory/);
        // the token is asked for this exact task, action and attempt, and only a short fingerprint of it is kept
        const asked = [];
        const w2 = add(['tester (codex-tester): 1 of 3 browser runs failed']);
        await recheck(store, { project: 'demo', repo, settings: s, run: w2, approval: 'secret-token', consume: async a => { asked.push(a); return { ok: true }; } });
        expect(asked).toEqual([{ token: 'secret-token', task: 'TASK-1', action: 'recheck', attempt: 1 }]);
        expect(JSON.stringify(store.db.prepare("SELECT detail FROM events WHERE kind IN ('approval','recheck')").all())).not.toContain('secret-token');
    });

    it('a "tampering" rejection the check no longer finds may be checked again; real tampering never (8.12.2026)', async () => {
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
        await expect(recheck(store, { project: 'demo', repo, settings: s, run: add(cheat), ...ok })).rejects.toThrow(/not by the factory/);
        const good = add(honest);
        expect(await recheck(store, { project: 'demo', repo, settings: s, run: good, ...ok })).toMatchObject({ run: good });
    });

    it('a joined task the release refused opens again only with Noam\'s approval, and the refusal is the lesson (8.12.2026)', async () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const { reopen } = require('../../modules/factory/intake.js');
        await expect(reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'x', ...ok })).rejects.toThrow(/only a joined task/);
        store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,head) VALUES('demo','TASK-1',1,'script','b','c','joined','2026-12-08T00:00:00Z','abc')").run();
        await expect(reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'ring check' })).rejects.toThrow(/approval token/);
        await expect(reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'ring check', ownerApproved: 'cmsg_1' })).rejects.toThrow(/approval token/);
        await expect(reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: '', ...ok })).rejects.toThrow(/--why/);
        const r = await reopen(store, { project: 'demo', repo, settings: s, task: 'TASK-1', why: 'a tap on a closed ring did not open it', ...ok });
        expect(r).toMatchObject({ task: 'TASK-1', attemptsAllowed: 4 });
        d.plan.sync();
        expect(d.pick()).toEqual(['TASK-1']);
        expect(d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'))).toContain('after joining, the release refused it: a tap on a closed ring did not open it');
    });

    it('one task may get its own stall limit; edits in the copy count as progress; the brief names both (8.12.2026)', async () => {
        const s = setup({ stallMinutes: 0.02 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        const { setTaskLimit } = require('../../modules/factory/intake.js');
        await expect(setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'attempts', value: 9 })).rejects.toThrow(/only/);
        await expect(setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'stallMinutes', value: 0 })).rejects.toThrow(/1 to 120/);
        await setTaskLimit(store, { project: 'demo', task: 'TASK-1', key: 'stallMinutes', value: 30 });
        expect(d.stallMinutes('TASK-1')).toBe(30);
        expect(d.stallMinutes('TASK-2')).toBe(0.02);
        const brief = d.brief('TASK-1', require('../../modules/factory/contract.js').loadContract(store, 'demo', 'TASK-1'), '/runs/9');
        expect(brief).toContain('(/runs/9/progress.json)');
        expect(brief).toMatch(/at least every 5 minutes.*30 minutes is stopped as stalled/);
        // a builder that only edits files (no note, no log, no commit) is not stalled while it keeps editing
        behave('TASK-2', 'editor'); // edits for 3s, stall limit 1.2s
        d.start('TASK-2');
        // from its first edit on (a busy PC may take over 1.2 s to start it, TASK-1863), its edits keep it alive
        await until('TASK-2 first edit', () => { const c = copyOf('TASK-2'); return !!c && fs.existsSync(path.join(c, 'scratch.txt')); });
        for (let i = 0; i < 6; i++) { await sleep(500); d.tick(); }
        expect(status('TASK-2')).not.toContain('stalled');
        await settle();
        expect(status('TASK-2')).not.toContain('stalled');
    });

    it('over the daily cap, only a task Noam allowed may start, once, and only up to the amount he allowed (9.12.2026)', async () => {
        const s = setup({ spendPerDayUsd: 1 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,spend) VALUES('demo','TASK-9',1,'b','br','c','failed',?,1.5)").run(new Date().toISOString());
        expect(d.pick()).toEqual([]);
        const { setTaskLimit } = require('../../modules/factory/intake.js');
        await expect(setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 2 })).rejects.toThrow(/approval token/);
        await expect(setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 2, approval: 'x', consume: async () => ({ ok: false, reason: 'not signed' }) })).rejects.toThrow(/not signed/);
        expect(d.pick()).toEqual([]);
        await expect(setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 9, ...ok })).rejects.toThrow(/0.01 to 5/);
        await setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 2, ...ok });
        expect(d.pick()).toEqual(['TASK-2']); // 1.5 < 1 + 2
        expect(d.pick()).toEqual([]);         // used up once it was picked
        await setTaskLimit(store, { project: 'demo', task: 'TASK-2', key: 'spendOverDayUsd', value: 0.4, ...ok });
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
    it('a builder lost when the factory restarted is the factory\'s fault, not an attempt; past 2 a day the project pauses and asks (9.12.2026)', async () => {
        const s = setup({ attempts: 1, stallMinutes: 5 });
        contractFor(s, 'TASK-1');
        const restart = () => {
            for (const r of d.running()) d.kill(r);
            d.close();
            d = new Dispatcher({ store, project: 'demo', repo, settings: s, builder: { name: 'script', argv: BUILDER }, backoffSeconds: 3600, killGraceMs: 500 });
        };
        behave('TASK-1', 'stuck');
        for (let n = 1; n <= 2; n++) {
            d.step(); restart(); await sleep(150); d.tick();
            expect(status('TASK-1').at(-1)).toBe('factory-fault');
            expect(d.pick()).toEqual(['TASK-1']); // not an attempt, and no back-off (attempts: 1, back-off 1 h)
        }
        d.step(); restart(); await sleep(150); d.tick(); // the third fault in a day
        expect(status('TASK-1')).toEqual(['factory-fault', 'factory-fault', 'factory-fault']);
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.kind, x.safety])).toEqual([['factory-fault', 1]]);
        expect(q[0].question).toMatch(/not counted as attempts/);
        expect(d.pick()).toEqual([]);
        expect(d.lessons('TASK-1')).toEqual([]); // a fault is no lesson for the builder
        const { retry } = require('../../modules/factory/intake.js');
        const r = await retry(store, { project: 'demo', repo, settings: s, task: 'TASK-1', ...ok });
        expect(r.attemptsAllowed).toBe(1); // no extra attempt: faults never counted
        d.plan.sync();
        expect(d.pick()).toEqual(['TASK-1']);
    });

    it('a project setup that fails before the builder starts is the factory\'s fault (9.12.2026)', () => {
        const s = setup({ attempts: 1 });
        s.setup = 'false';
        contractFor(s, 'TASK-1');
        d.step();
        expect(status('TASK-1')).toEqual(['factory-fault']);
        expect(store.openQuestions('demo')).toEqual([]);
        expect(d.pick()).toEqual(['TASK-1']);
    });
    it('a build starts only on a line that contains what is live, and starts by itself once it does (9.12.2026)', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const main = git('rev-parse', '--abbrev-ref', 'HEAD');
        git('checkout', '-q', '-b', 'live');
        fs.writeFileSync(path.join(repo, 'hotfix.txt'), 'live fix\n');
        git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'live hotfix');
        const live = git('rev-parse', 'HEAD');
        git('checkout', '-q', main);
        s.liveSha = `echo ${live}`;
        expect(d.step()).toEqual([]);
        expect(status('TASK-1')).toEqual([]);
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.kind, x.safety])).toEqual([['live-base', 1]]);
        expect(q[0].question).toMatch(new RegExp(`live version ${live.slice(0, 10)} is not in the line`));
        expect(d.pick()).toEqual([]);
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-edit', 'live');
        d.liveLookedAt = 0;
        expect(d.pick()).toEqual(['TASK-1']);
        expect(store.openQuestions('demo')).toEqual([]);
        // cannot tell what is live: nothing starts either
        s.liveSha = 'exit 3';
        expect(d.step()).toEqual([]);
        expect(store.openQuestions('demo')[0].question).toMatch(/cannot tell what is live/);
    });
    it('a repo that names another owner is not touched until Noam allows it with his token; the factory owners list counts too (9.12.2026)', async () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        fs.mkdirSync(path.join(repo, '.watchpost'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.watchpost', 'owner.json'), JSON.stringify({ owner: 'the Desk project thread' }));
        expect(d.step()).toEqual([]);
        expect(status('TASK-1')).toEqual([]);
        const q = store.openQuestions('demo');
        expect(q.map(x => [x.kind, x.safety])).toEqual([['owner', 1]]);
        expect(q[0].question).toMatch(/belongs to the Desk project thread/);
        const { allowOwner } = require('../../modules/factory/guard.js');
        await expect(allowOwner(store, { project: 'demo', repo })).rejects.toThrow(/approval token/);
        await allowOwner(store, { project: 'demo', repo, ...ok });
        expect(d.pick()).toEqual(['TASK-1']);
        // an owner named only in the factory's own list (a repo the factory must not write into)
        fs.rmSync(path.join(repo, '.watchpost', 'owner.json'));
        fs.writeFileSync(path.join(store.home, 'owners.json'), JSON.stringify({ [fs.realpathSync(repo)]: { owner: 'another thread' } }));
        expect(d.pick()).toEqual([]);
        expect(store.openQuestions('demo')[0].question).toMatch(/belongs to another thread/);
    });

    it('a project whose folder is gone is refused and marked missing, never deleted (9.12.2026)', () => {
        const s = setup();
        contractFor(s, 'TASK-1');
        const away = `${repo}-moved`;
        fs.renameSync(repo, away);
        try {
            expect(d.pick()).toEqual([]);
            expect(d.pick()).toEqual([]);
            expect(store.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='missing'").get().n).toBe(1);
            expect(require('../../modules/factory/guard.js').missing(store, 'demo')).toBe(true);
        } finally { fs.renameSync(away, repo); }
        expect(d.pick()).toEqual(['TASK-1']);
        expect(require('../../modules/factory/guard.js').missing(store, 'demo')).toBe(false);
    });

    it('after each attempt the factory archives and removes its own old attempt branches; it keeps the last failure and never touches others (9.12.2026)', async () => {
        const s = setup({ attempts: 3, stallMinutes: 10 }); // about failed attempts, not stalls (TASK-1863)
        contractFor(s, 'TASK-1'); behave('TASK-1', 'fails');
        git('branch', 'someone-else');
        for (let i = 0; i < 3; i++) { d.step(); await settle(); }
        expect(status('TASK-1')).toEqual(['failed', 'failed', 'failed']);
        const heads = git('for-each-ref', '--format=%(refname)', 'refs/heads').split('\n');
        expect(heads.filter(h => h.includes('factory/'))).toEqual(['refs/heads/factory/task-1-a3']);
        expect(heads).toContain('refs/heads/someone-else');
        expect(git('for-each-ref', '--format=%(refname)', 'refs/factory-archive').split('\n')).toEqual(['refs/factory-archive/TASK-1/a1', 'refs/factory-archive/TASK-1/a2']);
        expect(fs.readdirSync(path.join(repo, '.worktrees'))).toEqual(['factory-task-1-a3']);
    });
    it('records how long each task waited for the factory; as a gate, past the limit it goes back to its agent (9.12.2026)', () => {
        const s = setup({ builders: 1, stallMinutes: 600, minutesPerTask: 600 });
        contractFor(s, 'TASK-1'); contractFor(s, 'TASK-2');
        behave('TASK-1', 'stuck');
        let t = Date.now();
        d.clock = () => t; d.maxWaitMinutes = 30;
        expect(d.step()).toHaveLength(1);                 // TASK-1 starts, TASK-2 waits (one builder)
        t += 10 * 60000; d.step();
        expect(status('TASK-2')).toEqual([]);
        t += 25 * 60000; d.step();                        // 35 minutes: handed back
        expect(store.db.prepare("SELECT detail FROM events WHERE task='TASK-2' AND kind='factory-wait-timeout'").get().detail).toMatch(/"limit":30/);
        expect(store.openQuestions('demo').map(q => [q.task, q.kind])).toContainEqual(['TASK-2', 'handed-back']);
        expect(d.candidates().map(c => c.id)).not.toContain('TASK-2');
        expect(JSON.parse(store.db.prepare("SELECT detail FROM events WHERE task='TASK-1' AND kind='waited'").get().detail).minutes).toBe(0);
        const shadow = require('../../modules/factory/shadow.js');
        expect(shadow.report(store, 'demo').queue).toMatchObject({ waits: 1, wait_timeouts: 1 });
        expect(shadow.streak(store, 'demo')).toBe(0);    // a wait timeout counts against the factory
    });

    it('two unrelated projects build at the same time; neither waits for the other (9.12.2026)', async () => {
        const s = setup({ builders: 1 });
        contractFor(s, 'TASK-1');
        const repo2 = path.join(root, 'repo2'); fs.mkdirSync(repo2);
        const g2 = (...a) => execFileSync('git', a, { cwd: repo2, encoding: 'utf8' }).trim();
        g2('init', '-q'); fs.writeFileSync(path.join(repo2, '.gitignore'), '.worktrees/\n');
        fs.writeFileSync(path.join(repo2, 'MASTER_PLAN.md'), '# Plan\n\n### TASK-9: Other work\n\n**Priority**: P1\n**Status**: Todo\n**Dependencies**: none\n');
        g2('add', '-A'); g2('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'plan');
        const s2 = normalize({ ...s, name: 'other' });
        createContract(store, { project: 'other', repo: repo2, settings: s2, task: 'TASK-9', done: [{ name: 'x', run: 'true' }], touches: ['work/TASK-9.txt'] });
        
        const d2 = new Dispatcher({ store, project: 'other', repo: repo2, settings: s2, builder: { name: 'script', argv: BUILDER }, backoffSeconds: 0, killGraceMs: 500 });
        try {
            expect(d.step()).toHaveLength(1);
            expect(d2.step()).toHaveLength(1);
            expect(d.running().length + d2.running().length).toBe(2);
            const until = Date.now() + 6000;
            while ((d.running().length || d2.running().length) && Date.now() < until) { d.tick(); d2.tick(); await sleep(50); }
            expect(store.db.prepare("SELECT project, status, error FROM runs ORDER BY project").all().map(r => ({ project: r.project, status: r.status }))).toEqual([{ project: 'demo', status: 'built' }, { project: 'other', status: 'built' }]);
        } finally { for (const r of d2.running()) d2.kill(r); d2.close(); }
    });
});
