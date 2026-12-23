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

    it('the check is told the change\'s files, and the version before runs only the checks that failed (12.12.2026: 69 minutes a Desk replay)', () => {
        const seen = path.join(root, 'seen.txt');
        // A check list that says which checks failed the way factory-release-checks-run.py does, and records what it was told.
        const cmd = `bash -c 'echo "files=$(cat "$FACTORY_CHANGED" | tr "\\n" " ") only=$FACTORY_ONLY" >> ${seen}; if grep -q bad src/value.txt; then printf "check \\x27ring\\x27 failed: log\\ncheck \\x27tap\\x27 failed: log\\n"; exit 1; fi'`;
        const p = project({ checks: [cmd] });
        shadow.scan(store, 'demo', p);
        commit('src/value.txt', 'bad\n', 'break it');
        shadow.scan(store, 'demo', p);
        const r = shadow.replay(store, 'demo', p, store.db.prepare('SELECT * FROM shadow_tasks').get());
        expect(r).toMatchObject({ status: 'failed' });
        const lines = fs.readFileSync(seen, 'utf8').trim().split('\n');
        expect(lines[0]).toBe('files=src/value.txt  only=');
        expect(lines[1]).toBe('files=src/value.txt  only=ring,tap'); // the change again, only what failed
        expect(lines[2]).toBe('files=src/value.txt  only=ring,tap'); // the version before, only what failed
    });

    it('a check that fails once and passes when run again is flaky: no block, no hold, no lesson (12.12.2026: factory-stage1 under load)', () => {
        const count = path.join(root, 'count.txt');
        // Fails on its first run only.
        const cmd = `bash -c 'n=$(cat ${count} 2>/dev/null || echo 0); echo $((n+1)) > ${count}; if [ "$n" = 0 ]; then printf "check \\x27lease\\x27 failed: flake\\n"; exit 1; fi'`;
        const p = project({ checks: [cmd] });
        shadow.scan(store, 'demo', p);
        commit('src/value.txt', 'fine\n', 'change');
        shadow.scan(store, 'demo', p);
        const r = shadow.replay(store, 'demo', p, store.db.prepare('SELECT * FROM shadow_tasks').get());
        expect(r).toMatchObject({ status: 'passed', reasons: expect.stringContaining('flaky: failed once') });
        expect(require('../../modules/factory/lessons').active(store, 'demo')).toEqual([]);
    });

    it('the version before must fail twice before the project is held and a lesson is written', () => {
        const count = path.join(root, 'count-base.txt');
        // Fails on the change (both runs) and on the first run of the version before; passes on its second.
        const cmd = `bash -c 'n=$(cat ${count} 2>/dev/null || echo 0); echo $((n+1)) > ${count}; if [ "$n" -lt 3 ]; then printf "check \\x27lease\\x27 failed: flake\\n"; exit 1; fi'`;
        const p = project({ checks: [cmd] });
        shadow.scan(store, 'demo', p);
        commit('src/value.txt', 'fine\n', 'change');
        shadow.scan(store, 'demo', p);
        const r = shadow.replay(store, 'demo', p, store.db.prepare('SELECT * FROM shadow_tasks').get());
        expect(r).toMatchObject({ status: 'failed', reasons: expect.stringContaining('would have blocked') });
        expect(fs.readFileSync(count, 'utf8').trim()).toBe('4');
    });

    it('a check list run like the release gets no shared {store} or {port}: each test makes its own (12.12.2026: test_voice, "2 != 1")', () => {
        const env = { DESK_DATA: '{store}', DESK_PORT: '{port}', DESK_TESTS: '1' };
        const release = shadow.shadowEnv({ checks: ['FACTORY_PY=x bash /w/scripts/factory-release-checks.sh --jobs 2'], env }, '4000', '/s');
        expect(release).toEqual({ DESK_TESTS: '1' });
        const single = shadow.shadowEnv({ checks: ['npm test'], env }, '4000', '/s');
        expect(single).toEqual({ DESK_DATA: '/s', DESK_PORT: '4000', DESK_TESTS: '1' });
    });

    it('the change that waited longest replays first, whatever its project (12.12.2026: the Desk waited hours behind Watchpost)', async () => {
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { first: project(), later: project() } }));
        shadow.scan(store, 'later', project());
        commit('src/value.txt', 'fine\n', 'change');
        shadow.scan(store, 'later', project());       // 'later' queued first
        shadow.scan(store, 'first', project());
        commit('src/value.txt', 'fine again\n', 'another');
        shadow.scan(store, 'first', project());
        shadow.scan(store, 'later', project());
        const out = await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity });
        expect(out.replayed).toMatchObject({ project: 'later' });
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

// 12.12.2026: every Desk replay for three days failed on the release gate, which wanted ~140 live GPT turns on the change
// AND on the version before it (stale recorded digests on the line). Replays judge such a gate with no model; a check
// broken on the line holds the project and asks once; a real lack of live turns asks once a day; and what is learned
// reaches the planner and builders.
describe('the shadow learner: no model, ask once, learn', () => {
    const lessons = require('../../modules/factory/lessons.js');
    const touchedLine = ids => ids.length ? `the model is given something else on ${ids.length} of 9 cases; only these need a live run: ${ids.join(' ')}\n` : 'the model is given the same as before on every case: no live run is needed\n';
    const cases = (ids) => { for (const [id, turns] of ids) { fs.mkdirSync(path.join(repo, 'tests/cases'), { recursive: true }); fs.writeFileSync(path.join(repo, 'tests/cases', `${id}-what-it-checks.json`), JSON.stringify({ id, turns: Array(turns).fill({}), runs: 1 })); } };  // named as the Desk names them
    const gated = (extra = {}) => project({ touched: { command: 'cat touched.txt', cases: 'tests/cases', budget: 'budget.json', ledger: 'ledger.json' }, ...extra });
    const day = shadow.localDate();
    const budget = (cap, used) => { fs.writeFileSync(path.join(repo, 'budget.json'), JSON.stringify({ turns_per_day: cap })); fs.writeFileSync(path.join(repo, 'ledger.json'), JSON.stringify({ [day]: used })); };
    const shadowQs = () => store.db.prepare("SELECT task, question, status FROM questions WHERE kind='shadow' ORDER BY id").all();

    it('a change is judged by the cases it newly touches, against the version before it; the line\'s own debt is a lesson, asked once', () => {
        cases([['A1', 2], ['B2', 3]]);
        commit('touched.txt', touchedLine(['A1']), 'start the debt');
        budget(30, 0);
        shadow.scan(store, 'demo', gated());
        commit('touched.txt', touchedLine(['A1', 'B2']), 'touch B2');
        shadow.scan(store, 'demo', gated());
        const r = shadow.replay(store, 'demo', gated(), store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get());
        expect(r.status).toBe('failed');
        expect(r.reasons).toMatch(/would wait for a live run: 1 case\(s\) this change touches \(B2\), 3 turns; 0 of 30 live turns used today/);
        expect(lessons.active(store, 'demo').map(l => l.signature)).toEqual(['gate-debt']);
        expect(shadowQs()).toEqual([expect.objectContaining({ task: 'gate-debt', status: 'open' })]);
        // a change that touches nothing new passes; the debt is not asked about again while the first card is open
        commit('src/value.txt', 'good again\n', 'unrelated');
        shadow.scan(store, 'demo', gated());
        const ok = shadow.replay(store, 'demo', gated(), store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get());
        expect(ok).toMatchObject({ status: 'passed', reasons: expect.stringContaining('2 already waited before it') });
        expect(shadowQs()).toHaveLength(1);
        // the line paid its debt: the lesson expires and the card is resolved
        commit('touched.txt', touchedLine([]), 'live pass recorded');
        commit('src/value.txt', 'good once more\n', 'after the pass');
        shadow.scan(store, 'demo', gated());
        for (const row of store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued' ORDER BY id").all()) shadow.replay(store, 'demo', gated(), row);
        expect(lessons.active(store, 'demo')).toEqual([]);
        expect(shadowQs()[0].status).toBe('answered');
    });

    it('live turns that do not fit today, by the real ledger: status quota and ONE card a day; the budget file is never written', () => {
        cases([['B2', 3], ['C3', 4]]);
        commit('touched.txt', touchedLine([]), 'start');
        budget(30, 28);
        const before = fs.readFileSync(path.join(repo, 'budget.json'), 'utf8');
        shadow.scan(store, 'demo', gated());
        commit('touched.txt', touchedLine(['B2']), 'touch B2');
        commit('touched.txt', touchedLine(['B2', 'C3']), 'touch C3');
        shadow.scan(store, 'demo', gated());
        const rows = store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued' ORDER BY id").all();
        const a = shadow.replay(store, 'demo', gated(), rows[0]);
        const b = shadow.replay(store, 'demo', gated(), rows[1]);
        expect(a).toMatchObject({ status: 'quota', reasons: expect.stringContaining('28 of 30 live turns used today') });
        expect(b.status).toBe('quota');
        // (the second change also finds B2 already waiting before it: that is the line's debt, its own card)
        const qs = shadowQs().filter(q => q.task.startsWith('quota:'));
        expect(qs).toHaveLength(1);
        expect(qs[0].task).toBe(`quota:${day}`);
        expect(qs[0].question).toMatch(/נוצלו 28 מתוך 30, נשארו 2. להעלות את התקרה של היום ל-31/);
        expect(fs.readFileSync(path.join(repo, 'budget.json'), 'utf8')).toBe(before);
        expect(lessons.active(store, 'demo').map(l => l.kind).sort()).toEqual(['gate-debt', 'quota']);
        // the card the phone would get is recorded word for word
        const card = JSON.parse(store.db.prepare("SELECT detail FROM events WHERE kind='shadow-card'").get().detail);
        expect(card).toMatchObject({ title: expect.stringContaining('demo'), options: [{ value: 'raise' }, { value: 'no' }], recommended: 0 });
    });

    it('a check broken on the line itself holds the project: one card, no more replays, a daily look at the tip lets it go', async () => {
        const p = project({ checks: ['test -f src/ok.txt'] });
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: p } }));
        shadow.scan(store, 'demo', p);
        commit('src/a.txt', '1\n', 'one'); commit('src/b.txt', '2\n', 'two');
        shadow.scan(store, 'demo', p);
        const posted = [];
        const cards = { post: async c => { posted.push(c); return {}; } };
        const opts = { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity, cards };
        const first = await shadow.tick(store, { ...opts, day: '2026-12-12' });
        expect(first.replayed).toMatchObject({ status: 'fault', reasons: expect.stringContaining('demo is held') });
        await new Promise(r => setTimeout(r, 20));
        // no card and no lesson until a clean run on the line's tip fails too (13.12.2026)
        expect(posted).toHaveLength(0);
        expect(lessons.active(store, 'demo')).toEqual([]);
        // next pass: the first look at the tip fails too; now the card, with the kept log; after it, nothing more that day
        const second = await shadow.tick(store, { ...opts, day: '2026-12-12' });
        expect(second.replayed).toBe(null);
        expect(second.probed).toMatchObject({ project: 'demo', held: true });
        await new Promise(r => setTimeout(r, 20));
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ id: expect.stringMatching(/^shadow-demo-broken-check:/), options: [{ value: 'route:demo' }, { value: 'ack' }] });
        const logs = fs.readdirSync(path.join(store.home, 'shadow', 'demo', 'probe-logs'));
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatch(/-fail\.log$/);
        expect(posted[0].text).toContain(logs[0]);
        const third = await shadow.tick(store, { ...opts, day: '2026-12-12' });
        expect(third.probed).toBe(undefined);
        expect(third.skipped.join()).toMatch(/demo: held/);
        expect(store.db.prepare("SELECT COUNT(*) n FROM shadow_tasks WHERE status='queued'").get().n).toBe(1);
        expect(posted).toHaveLength(1);
        expect(fs.readFileSync(path.join(store.home, 'lessons', 'demo.md'), 'utf8')).toMatch(/\[broken-check\] demo's check fails on the line itself/);
        // the line is fixed; the next day's look at the tip passes: hold, lesson and card go, replays resume
        commit('src/ok.txt', 'ok\n', 'fix the line');
        const next = await shadow.tick(store, { ...opts, day: '2026-12-13' });
        expect(next.probed).toMatchObject({ project: 'demo', held: false });
        expect(shadow.openHold(store, 'demo')).toBe(undefined);
        expect(lessons.active(store, 'demo')).toEqual([]);
        expect(shadowQs().every(q => q.status === 'answered')).toBe(true);
        // what landed while it was broken is not judged by it; what comes after is replayed as usual
        expect(store.db.prepare("SELECT status FROM shadow_tasks WHERE words='two'").get().status).toBe('skipped');
        commit('src/c.txt', '3\n', 'three');
        shadow.scan(store, 'demo', p);
        const after = await shadow.tick(store, { ...opts, day: '2026-12-13' });
        expect(after.replayed).toMatchObject({ status: 'passed', words: 'three' });
    });

    it('a hold that passes on a clean copy of the tip never reaches the phone: no card, no lesson, replays go on (13.12.2026: the factory\'s own leaks)', async () => {
        // the check passes only where the replay's copy does not leave a file behind: here the leak is a marker the replay
        // folder gets and a clean probe folder does not
        const p = project({ checks: ['test ! -f .leak'] });
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: p } }));
        shadow.scan(store, 'demo', p);
        commit('src/a.txt', '1\n', 'one');
        shadow.scan(store, 'demo', p);
        const row = store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get();
        shadow.hold(store, 'demo', { command: 'test ! -f .leak', sha: row.base, tail: 'FAILED: leak' });
        const posted = [];
        const cards = { post: async c => { posted.push(c); return {}; } };
        const t = await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity, cards, day: '2026-12-13' });
        await new Promise(r => setTimeout(r, 20));
        expect(t.probed).toMatchObject({ project: 'demo', held: false });
        expect(posted).toHaveLength(0);
        expect(lessons.active(store, 'demo')).toEqual([]);
        expect(shadow.openHold(store, 'demo')).toBe(undefined);
        expect(fs.readdirSync(path.join(store.home, 'shadow', 'demo', 'probe-logs'))[0]).toMatch(/-pass\.log$/);
    });

    it('checks turned away while a release holds the machine are busy, never a failure: the probe and the replay wait (15.12.2026: 97 Desk checks refused)', async () => {
        // the project's own runner refuses (exit 1, "REFUSED: ...") while the flag file says a release holds the machine
        const flag = path.join(root, 'release-running');
        const command = `if [ -f '${flag}' ]; then echo "check 'gate' failed"; echo 'REFUSED: a release waits for the machine (ship); it goes first, then the next heavy run'; exit 1; fi; test -f src/ok.txt`;
        const p = project({ checks: [command] });
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: p } }));
        shadow.scan(store, 'demo', p);
        commit('src/a.txt', '1\n', 'one');
        shadow.scan(store, 'demo', p);
        const posted = [];
        const cards = { post: async c => { posted.push(c); return {}; } };
        const opts = { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity, cards, day: '2026-12-15' };
        // a confirmed hold, already looked at yesterday: today's look at the tip is turned away
        const row = store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get();
        shadow.hold(store, 'demo', { command, sha: row.base, tail: 'FAILED: R18' });
        store.db.prepare("UPDATE shadow_holds SET confirmed_at=?, probed_at=?").run('2026-12-12T19:00:00.000Z', '2026-12-14T00:00:00.000Z');
        fs.writeFileSync(flag, '');
        const refused = await shadow.tick(store, opts);
        expect(refused.probed).toBe(undefined);
        expect(refused.skipped.join()).toMatch(/demo: held.*turned away \(busy\)/);
        const h = shadow.openHold(store, 'demo');
        expect(h.probed_at.slice(0, 10)).toBe('2026-12-14');
        expect(store.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='shadow-hold-probe'").get().n).toBe(0);
        expect(fs.existsSync(path.join(store.home, 'shadow', 'demo', 'probe-logs'))).toBe(false);
        // the release is over and the line passes: the same day's next quiet pass looks again and lets the hold go
        fs.rmSync(flag);
        commit('src/ok.txt', 'ok\n', 'fix the line');
        const released = await shadow.tick(store, opts);
        expect(released.probed).toMatchObject({ project: 'demo', held: false });
        expect(shadow.openHold(store, 'demo')).toBe(undefined);
        // a replay turned away goes back in the queue, never judged
        commit('src/c.txt', '3\n', 'three');
        shadow.scan(store, 'demo', p);
        fs.writeFileSync(flag, '');
        const waited = await shadow.tick(store, opts);
        expect(waited.replayed).toMatchObject({ busy: true });
        expect(store.db.prepare("SELECT status FROM shadow_tasks WHERE words='three'").get().status).toBe('queued');
        expect(store.db.prepare("SELECT COUNT(*) n FROM shadow_holds WHERE released_at IS NULL").get().n).toBe(0);
        await new Promise(r => setTimeout(r, 20));
        expect(posted).toHaveLength(0);
    });

    it('a hold whose check left the settings lets go without running the old command (16.12.2026: the Desk held 4 days by its old --swap)', async () => {
        const p = project({ checks: ['test -f src/ok.txt'] });
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: { demo: p } }));
        shadow.scan(store, 'demo', p);
        commit('src/a.txt', '1\n', 'one');
        shadow.scan(store, 'demo', p);
        const row = store.db.prepare("SELECT * FROM shadow_tasks WHERE status='queued'").get();
        // held on a command the settings no longer carry; it would fail forever if run
        shadow.hold(store, 'demo', { command: 'false --old-swap', sha: row.base, tail: 'FAILED: O2 R18' });
        store.db.prepare("UPDATE shadow_holds SET confirmed_at=?, probed_at=?").run('2026-12-12T19:00:00.000Z', '2026-12-15T00:00:00.000Z');
        const t = await shadow.tick(store, { modeImpl: shadowMode, notify: 'cat >/dev/null', loadLimit: Infinity, cards: { post: async () => ({}) }, day: '2026-12-16' });
        expect(t.probed).toMatchObject({ project: 'demo', held: false });
        expect(shadow.openHold(store, 'demo')).toBe(undefined);
        expect(store.db.prepare('SELECT released_why FROM shadow_holds').get().released_why).toMatch(/no longer in the settings/);
        expect(fs.existsSync(path.join(store.home, 'shadow', 'demo', 'probe-logs'))).toBe(false);
    });

    it('what is learned reaches the planner\'s prompt and every builder\'s brief; a missed bug becomes a lesson', () => {
        shadow.scan(store, 'demo', project());
        commit('src/other.txt', 'v1\n', 'add other');
        commit('src/other.txt', 'v2\n', 'fix other');
        shadow.scan(store, 'demo', project());
        for (const row of store.db.prepare('SELECT * FROM shadow_tasks').all()) shadow.replay(store, 'demo', project(), row);
        shadow.reconcile(store, 'demo', project());
        const said = lessons.forPrompt(store, 'demo').join('\n');
        expect(said).toMatch(/"add other" .* passed every check and still shipped a bug .*src\/other.txt/);
        const { Dispatcher } = require('../../modules/factory/dispatcher.js');
        const d = Object.create(Dispatcher.prototype);
        Object.assign(d, { store, project: 'demo', plan: { section: () => '' }, runs: () => [], stallMinutes: () => 30 });
        expect(d.brief('T-1', { title: 't', done: [], protected: [], touches: [] })).toContain('passed every check and still shipped a bug');
        const planner = fs.readFileSync(path.resolve(__dirname, '../../modules/factory/planner.js'), 'utf8');
        expect(planner).toMatch(/require\('\.\/lessons'\)\.forPrompt\(store, project\)/);
        expect(lessons.render(store, 'demo').text).toMatch(/^# What the factory learned about demo/);
    });
});
