import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const shadow = require('../../modules/factory/shadow.js');
const { readMode, reconnect } = require('../../modules/factory/mode.js');

// Shadow mode (Noam 09.12.2026): agents build and release by themselves; the factory replays each real change on a
// private copy, learns from what really happened, and asks once to be reconnected when it has earned it.
let root, repo, store;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const commit = (file, text, msg, when) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
    git('add', '-A');
    execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', msg], { cwd: repo, env: { ...process.env, ...(when ? { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } : {}) } });
    return git('rev-parse', 'HEAD');
};
// The project's check: src/value.txt must not say "bad".
const CHECK = '! grep -q bad src/value.txt';
const project = (extra = {}) => ({ repo, checks: [CHECK], ...extra });
const realState = () => [git('for-each-ref'), git('worktree', 'list'), git('status', '--porcelain'), fs.readdirSync(repo).sort().join(',')].join('\n');
const shadowMode = { readMode: async p => ({ project: p, mode: 'shadow' }) };

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-shadow-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    commit('src/value.txt', 'good\n', 'start');
    store = new Store(path.join(root, 'home'));
    shadow.ensure(store);
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('shadow replay', () => {
    it('replays each new change on a private copy and leaves the real repo exactly as it was', () => {
        shadow.scan(store, 'demo', project());          // first look: starts at the tip
        commit('src/value.txt', 'still good\n', 'TASK-7: reword the value');
        const before = realState();
        expect(shadow.scan(store, 'demo', project())).toEqual({ added: 1 });
        const row = store.db.prepare('SELECT * FROM shadow_tasks').get();
        expect(row).toMatchObject({ task: 'TASK-7', words: expect.stringContaining('reword the value'), status: 'queued' });
        const done = shadow.replay(store, 'demo', project(), row);
        expect(done).toMatchObject({ status: 'passed' });
        expect(realState()).toBe(before);              // no branch, worktree, ref or file in the real repo
        expect(fs.readdirSync(path.join(store.home, 'shadow', 'demo'))).toEqual([]);
    });

    it('runs with a throwaway port and store, never the live ones', () => {
        const env = path.join(root, 'env.txt');
        const p = project({ checks: [`env > ${env}`], env: { DESK_PORT: '{port}', DESK_DATA: '{store}' } });
        shadow.scan(store, 'demo', p);
        commit('src/value.txt', 'x\n', 'change');
        shadow.scan(store, 'demo', p);
        shadow.replay(store, 'demo', p, store.db.prepare('SELECT * FROM shadow_tasks').get());
        const vars = Object.fromEntries(fs.readFileSync(env, 'utf8').split('\n').map(l => l.split('=')));
        expect(Number(vars.DESK_PORT)).toBeGreaterThan(1024);
        expect(vars.DESK_DATA.startsWith(path.join(store.home, 'shadow', 'demo'))).toBe(true);
        expect(vars.FACTORY_SHADOW).toBe('1');
    });

    it('a check that fails before the change too is a broken check: the factory\'s fault, and the streak goes back to 0', () => {
        shadow.scan(store, 'demo', project());
        commit('src/a.txt', '1\n', 'one'); commit('src/b.txt', '2\n', 'two');
        shadow.scan(store, 'demo', project());
        for (const row of store.db.prepare('SELECT * FROM shadow_tasks').all()) shadow.replay(store, 'demo', project(), row);
        expect(shadow.streak(store, 'demo')).toBe(2);
        commit('src/c.txt', '3\n', 'three');
        shadow.scan(store, 'demo', project());
        const broken = project({ checks: ['test -f src/never-there.txt'] });
        const r = shadow.replay(store, 'demo', broken, store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get());
        expect(r).toMatchObject({ status: 'fault', reasons: expect.stringContaining('broken check') });
        expect(shadow.streak(store, 'demo')).toBe(0);
        expect(shadow.report(store, 'demo').value.faults).toBe(1);
    });

    it('a replay cut off when the machine went off goes back in the queue and runs again', async () => {
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: project() } }));
        shadow.scan(store, 'demo', project());
        commit('src/value.txt', 'fine\n', 'change');
        shadow.scan(store, 'demo', project());
        store.db.prepare("UPDATE shadow_tasks SET status='running'").run();  // the PC went off mid-replay
        // (machine load is not what this test is about: a busy test machine must not skip the replay)
        const out = await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity });
        expect(out.replayed).toMatchObject({ status: 'passed' });
    });
});

describe('what really happened later: value against agents building alone', () => {
    it('caught, missed and false blocks per month, from reverts and quick fixes', () => {
        const old = new Date(Date.now() - 10 * 86400000).toISOString();
        shadow.scan(store, 'demo', project());
        commit('src/value.txt', 'bad\n', 'break it');                          // shadow fails it; reverted later: caught
        commit('src/value.txt', 'good\n', 'Revert "break it"');
        commit('src/other.txt', 'v1\n', 'add other');                          // shadow passes it; fixed within 3 days: missed
        commit('src/other.txt', 'v2\n', 'fix other');
        shadow.scan(store, 'demo', project());
        for (const row of store.db.prepare('SELECT * FROM shadow_tasks').all()) shadow.replay(store, 'demo', project(), row);
        shadow.reconcile(store, 'demo', project());
        const v = shadow.value(store, 'demo');
        expect(v).toMatchObject({ tasks: 4, caught: 1, missed: 1, false_blocks: 0, faults: 0 });
        expect(v.extra_minutes).toBeGreaterThanOrEqual(0);
        expect(v.extra_usd).toBe(0);
        // A blocked change with no revert or fix for 7 days was fine: a false block.
        repo = path.join(root, 'repo2'); fs.mkdirSync(repo); git('init', '-q', '-b', 'main');
        commit('src/value.txt', 'good\n', 'start', old);
        shadow.scan(store, 'two', project());
        commit('src/value.txt', 'bad but fine\n', 'odd but right', old);
        shadow.scan(store, 'two', project());
        shadow.replay(store, 'two', project(), store.db.prepare("SELECT * FROM shadow_tasks WHERE project='two'").get());
        shadow.reconcile(store, 'two', project());
        expect(shadow.value(store, 'two')).toMatchObject({ caught: 0, false_blocks: 1 });
        expect(shadow.lowValue(shadow.value(store, 'two'))).toMatch(/caught nothing/);
    });
});

describe('the switch, the threshold and the lines to Noam', () => {
    it('hub unreachable means shadow; only the hub\'s word turns a project to enforce', async () => {
        expect((await readMode('demo', { url: '', key: '' })).mode).toBe('shadow');
        expect((await readMode('demo', { url: 'http://hub', key: 'k', fetchImpl: async () => { throw new Error('down'); } })).mode).toBe('shadow');
        expect((await readMode('demo', { url: 'http://hub', key: 'k', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ mode: 'gate-all' }) }) })).mode).toBe('shadow');
        const seen = [];
        const hub = async (url, init) => { seen.push([url, init?.headers?.Authorization]); return { ok: true, status: 200, json: async () => ({ project: 'demo', mode: 'enforce', since: 'x', by: 'noam' }) }; };
        expect(await readMode('demo', { url: 'http://hub/', key: 'k', fetchImpl: hub })).toMatchObject({ mode: 'enforce', source: 'hub' });
        expect(seen[0]).toEqual(['http://hub/api/factory/inbox/mode?project=demo', 'Bearer k']);
        expect(await reconnect('demo', '', { url: 'http://hub', key: 'k', fetchImpl: hub })).toEqual({ ok: false, reason: 'no approval token' });
    });

    it('in shadow or off the factory runner touches nothing; off projects are not even replayed', async () => {
        const { Factory } = require('../../modules/factory/runner.js');
        const f = Object.create(Factory.prototype);
        Object.assign(f, { project: 'demo', mode: async () => ({ mode: 'shadow', source: 'hub' }) });
        expect(await f.step()).toEqual({ started: [], decided: [], released: [], idle: 'shadow (hub)' });
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: project() } }));
        shadow.scan(store, 'demo', project());
        commit('src/value.txt', 'x\n', 'change');
        const out = await shadow.tick(store, { modeImpl: { readMode: async p => ({ project: p, mode: 'off' }) }, notify: 'cat >/dev/null' });
        expect(out).toMatchObject({ scanned: {}, replayed: null });
    });

    it('shadow yields to real factory work and stops at the daily usage cap', async () => {
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: project() }, usdPerDay: 5 }));
        shadow.scan(store, 'demo', project());
        commit('src/value.txt', 'x\n', 'change');
        store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at) VALUES('real','T',1,'b','x','x','building','now')").run();
        const enforceReal = { readMode: async p => ({ project: p, mode: p === 'real' ? 'enforce' : 'shadow' }) };
        expect((await shadow.tick(store, { modeImpl: enforceReal, notify: 'cat >/dev/null' })).skipped).toContain('the factory has real work');
        // A run left over in a project that is not on enforce holds nothing up.
        expect((await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null' })).skipped).not.toContain('the factory has real work');
        store.db.prepare("UPDATE shadow_tasks SET status='queued'").run();
        store.db.prepare('DELETE FROM runs').run();
        const day = new Date().toISOString().slice(0, 10);
        store.db.prepare("INSERT INTO shadow_tasks(project,sha,status,usd,at,finished_at) VALUES('demo','old','passed',5,?,?)").run(`${day}T00:00:00Z`, `${day}T00:00:01Z`);
        const out = await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null', day });
        expect(out.skipped.join()).toMatch(/daily shadow usage reached/);
        expect(out.replayed).toBe(null);
    });

    it('one line a day and one a week through the hub notify command, each once', async () => {
        const told = path.join(root, 'told.txt');
        const notify = `cat >> ${told}; echo >> ${told}`;
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: project() } }));
        await shadow.tick(store, { modeImpl: shadowMode, notify, day: '2026-12-13' });   // a Sunday
        await shadow.tick(store, { modeImpl: shadowMode, notify, day: '2026-12-13' });
        const lines = fs.readFileSync(told, 'utf8').trim().split('\n');
        expect(lines).toEqual([
            'Factory shadow 2026-12-12: demo 0 faults, agreement n/a.',
            'Factory shadow, week 2026-W50: demo 0/20 clean, 0/14 days all met.',
        ]);
        // Without a notify command the line waits for the hub; it is not lost.
        shadow.tell(store, 'daily:2026-12-14', '', 'later', { notify: '' });
        expect(store.db.prepare("SELECT told_at FROM shadow_lines WHERE kind='daily:2026-12-14'").get().told_at).toBe(null);
        // ...and is told once a notify command works.
        expect(shadow.tell(store, 'daily:2026-12-14', '', 'later', { notify: 'false' })).toBe(false);
        expect(shadow.tell(store, 'daily:2026-12-14', '', 'later', { notify })).toBe(true);
        expect(shadow.tell(store, 'daily:2026-12-14', '', 'later', { notify })).toBe(false);
        expect(fs.readFileSync(told, 'utf8').trim().split('\n').pop()).toBe('later');
    });

    it('at 20 clean and 14 days all met: one reconnect question with the value numbers; low value is said plainly', async () => {
        const day = new Date().toISOString().slice(0, 10);
        const ins = store.db.prepare("INSERT INTO shadow_tasks(project,sha,status,minutes,at,finished_at) VALUES('demo',?,'passed',2,?,?)");
        for (let i = 0; i < 19; i++) ins.run(`s${i}`, new Date().toISOString(), new Date().toISOString());
        for (let i = 0; i < 14; i++) store.db.prepare("INSERT INTO shadow_daily(project,day,metrics,all_met) VALUES('demo',?,'{}',1)").run(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
        expect(shadow.reconnectCard(store, 'demo', { today: day })).toBe(null);          // 19: not yet
        ins.run('s19', new Date().toISOString(), new Date().toISOString());
        const id = shadow.reconnectCard(store, 'demo', { today: day });
        const q = store.db.prepare('SELECT * FROM questions WHERE id=?').get(id);
        expect(q).toMatchObject({ kind: 'reconnect', safety: 1 });
        expect(q.question).toMatch(/20 shadow tasks in a row.*caught 0, false blocks 0, missed 0, extra 2 min.*Low value: .*caught nothing.*Declining is reasonable/s);
        expect(shadow.reconnectCard(store, 'demo', { today: day })).toBe(null);          // only once
        // His token reconnects through the hub; a refusal changes nothing.
        const refused = await shadow.answerReconnect(store, 'demo', { token: 'bad', modeImpl: { reconnect: async () => ({ ok: false, reason: 'refused (409)' }) } });
        expect(refused.ok).toBe(false);
        expect(store.openQuestions('demo').map(x => x.kind)).toEqual(['reconnect']);
        const calls = [];
        const yes = await shadow.answerReconnect(store, 'demo', { token: 'tok', modeImpl: { reconnect: async (p, t) => { calls.push([p, t]); return { ok: true, mode: 'enforce' }; } } });
        expect(yes).toMatchObject({ ok: true, mode: 'enforce' });
        expect(calls).toEqual([['demo', 'tok']]);
        expect(store.openQuestions('demo')).toEqual([]);
    });

    it('the 7 numbers: a continue without a fresh token of Noam\'s is counted', () => {
        store.event('demo', 'TASK-1', 'approval', '{}'); store.event('demo', 'TASK-1', 'retry', '');
        store.event('demo', 'TASK-1', 'retry', '');      // a second continue on the same token
        const m = shadow.metrics(store, 'demo');
        expect(Object.keys(m)).toEqual(shadow.METRICS);
        expect(m.continues_without_token).toMatchObject({ value: 1, met: false });
        expect(m.unreleased_live_versions.met).toBe(null);   // shadow: recorded, not counted
        expect(m.failure_drills.target).toBe(6);
    });
});
