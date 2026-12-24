// Acceptance tests A-J of "reliable task claiming for any agent" (Noam 15.12.2026, key watchpost-reliable-claiming):
// "אני צריך לוודא שזה באמת אמין, שזה באמת קורה, שאף אחד לא פספס את זה". Each failed on the code before this change.
// I runs A-H again on a markdown-mode project (a copy of TermFleet's plan). K and L are Assembly Line's.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const f = require('./claims-fixture');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ids = n => Array.from({ length: n }, (_, i) => `claude:sess-${String(i).padStart(3, '0')}-${Math.random().toString(36).slice(2, 8)}`);

function project(kind, n = 10) {
    if (kind === 'db') return { root: f.dbProject(n), free: Array.from({ length: n }, (_, i) => `T-${String(i + 1).padStart(3, '0')}`) };
    const root = f.mdProject();
    return { root, free: f.mdFreeIds(root) };
}

// Every task claimed exactly once, everyone else told "none free".
function expectExactlyOnce(results, free, callers) {
    expect(results.filter(r => !r.won && !r.none)).toEqual([]);  // no caller left without an answer
    const won = results.filter(r => r.won).map(r => r.id);
    expect(new Set(won).size).toBe(won.length);            // zero duplicates
    expect(won.length).toBe(Math.min(free.length, callers)); // every free task claimed
    for (const id of won) expect(free).toContain(id);
    expect(results.filter(r => r.none).length).toBe(callers - won.length);
}

const cliNext = async (root, by) => {
    const r = await f.pdb(root, ['next', '--by', by]);
    return { won: r.code === 0, none: r.code === 5, id: r.json && r.json.id, code: r.code, err: r.err };
};

function acceptance(kind) {
    describe(`${kind === 'db' ? 'database' : 'markdown (I)'} mode`, () => {
        it('A: 50 agents call next at once on 10 free tasks: each claimed exactly once, 40 none free (20 runs)', async () => {
            const runs = kind === 'db' ? 20 : 3; // markdown: TermFleet's plan has 16 free tasks; 3 full runs (each reads a 450 KB plan)
            for (let run = 0; run < runs; run++) {
                const p = project(kind);
                try {
                    const callers = ids(50);
                    const results = await Promise.all(callers.map(by => cliNext(p.root, by)));
                    expectExactlyOnce(results, p.free, 50);
                    // and the store agrees: one holder per claimed task, each a different caller
                    const holders = f.holdersOf(p.root);
                    expect(holders.length).toBe(results.filter(r => r.won).length);
                    expect(new Set(holders.map(h => h.holder)).size).toBe(holders.length);
                } finally { fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
            }
        }, 600000);

        it('B: the same across the CLI, wp-task and the HTTP API mixed together', async () => {
            for (let run = 0; run < 3; run++) {
                const p = project(kind);
                const api = await f.startApi(p.root);
                const home = f.tmp('wp-home-');
                try {
                    const callers = ids(50);
                    const results = await Promise.all(callers.map(async (by, i) => {
                        if (i % 3 === 0) return cliNext(p.root, by);
                        if (i % 3 === 1) {
                            const r = await f.wpTask(api.url, ['next', '--project', p.root, '--agent', by], { WP_TASK_HOME: home });
                            return { won: r.code === 0, none: r.code === 5, id: r.json && r.json.id, code: r.code, err: r.err || (r.json && r.json.error) };
                        }
                        const r = await f.http(api.url, 'POST', '/api/task/next', { project: 'proj', agent: by });
                        return { won: r.status === 200 && !!(r.json && r.json.ok), none: !!(r.json && r.json.none_free), id: r.json && r.json.id, status: r.status, err: r.error || (r.json && r.json.error) };
                    }));
                    expectExactlyOnce(results, p.free, 50);
                } finally { await api.close(); fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
            }
        }, 600000);

        describe('one project', () => {
            let p, id, id2;
            beforeAll(() => { p = project(kind); [id, id2] = p.free; });
            afterAll(() => fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

            it('C: two sessions both called "claude" are refused; with different session ids the second claim is refused', () => {
                expect(f.pdbSync(p.root, ['claim', id, '--by', 'claude']).code).toBe(2);
                expect(f.pdbSync(p.root, ['claim', id, '--by', 'Claude']).code).toBe(2);
                const first = f.pdbSync(p.root, ['claim', id, '--by', 'claude:01Bq7f3c-a']);
                expect(first.code).toBe(0);
                const second = f.pdbSync(p.root, ['claim', id, '--by', 'claude:01Bq7f3c-b']);
                expect(second.code).toBe(3);
                expect(second.json).toMatchObject({ refused: 'held', holder: 'claude:01Bq7f3c-a' });
            });

            it('D: a claim with no name, or as watchpost-api (or another shared name), is refused', async () => {
                for (const by of ['', ' ', 'watchpost-api', 'codex', 'gpt', 'agent', 'claude:claude']) {
                    expect(f.pdbSync(p.root, ['claim', id2, '--by', by]).code, by).toBe(2);
                    expect(f.pdbSync(p.root, ['next', '--by', by]).code, by).toBe(2);
                }
                const api = await f.startApi(p.root);
                try {
                    expect((await f.http(api.url, 'POST', `/api/task/${id2}/claim`, { project: 'proj' })).status).toBe(400);
                    expect((await f.http(api.url, 'POST', '/api/task/next', { project: 'proj', agent: 'watchpost-api' })).status).toBe(400);
                } finally { await api.close(); }
                expect(f.holdersOf(p.root).map(h => h.id)).not.toContain(id2);
            });

            it('E: wp-task claim on a held task exits 3 at once and writes nothing to the queue or dead-letter', async () => {
                const api = await f.startApi(p.root);
                const home = f.tmp('wp-home-');
                try {
                    const t0 = Date.now();
                    const r = await f.wpTask(api.url, ['claim', '--project', p.root, '--id', id, '--agent', 'codex:7f3c9a1b'], { WP_TASK_HOME: home });
                    expect(r.code).toBe(3);
                    expect(Date.now() - t0).toBeLessThan(10000);
                    expect(r.json).toMatchObject({ holder: 'claude:01Bq7f3c-a' });
                    for (const d of ['queue', 'dead-letter']) {
                        const dir = path.join(home, d);
                        expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
                    }
                    // and Watchpost unreachable is exit 4: do not start work
                    const down = await f.wpTask('http://127.0.0.1:9', ['claim', '--project', p.root, '--id', id2, '--agent', 'codex:7f3c9a1b'], { WP_TASK_HOME: home });
                    expect(down.code).toBe(4);
                } finally { await api.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
            });

            it('H: a different agent marking a held task done is refused; Assembly Line close-on-live is accepted and logged', () => {
                const r = f.pdbSync(p.root, ['done', id, '--by', 'codex:7f3c9a1b', '--why', 'looks done']);
                expect(r.code).toBe(3);
                expect(f.pdbSync(p.root, ['status', id, 'open', '--by', 'watchpost-api', '--why', 'x']).code).toBe(3);
                expect(f.pdbSync(p.root, ['done', id, '--by', 'claude:01Bq7f3c-a', '--why', 'no token']).code).toBe(3);
                let show = f.pdbSync(p.root, ['show', id]).json;
                expect(show.events.filter(e => e.action === 'refused').length).toBeGreaterThanOrEqual(3);
                expect(show.lease.holder).toBe('claude:01Bq7f3c-a');
                const ok = f.pdbSync(p.root, ['done', id, '--by', 'assembly-line:close-on-live', '--why', 'live in abc123']);
                expect(ok.code).toBe(0);
                show = f.pdbSync(p.root, ['show', id]).json;
                expect(show.events[0]).toMatchObject({ action: 'status', new_status: 'done', agent: 'assembly-line:close-on-live' });
                expect(show.events.find(e => e.action === 'override').reason).toContain('claude:01Bq7f3c-a');
                if (kind === 'md') expect(f.planStatus(p.root, id)).toBe('done');
            });
        });

        describe('leases (2 seconds)', () => {
            let p, id;
            beforeAll(() => { p = project(kind); id = p.free[0]; expect(f.pdbSync(p.root, ['lease-seconds', '2']).code).toBe(0); });
            afterAll(() => fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

            it('F: no heartbeat: after 2 s a second agent takes it with the first one\'s last note; the old token is refused', async () => {
                const a = f.pdbSync(p.root, ['claim', id, '--by', 'claude:zombie-01']).json;
                expect(f.pdbSync(p.root, ['touch', id, '--by', 'claude:zombie-01', '--token', a.token, '--note', 'test written, fix half done']).code).toBe(0);
                expect(f.pdbSync(p.root, ['claim', id, '--by', 'codex:next-agent']).code).toBe(3);
                await sleep(2300);
                const b = f.pdbSync(p.root, ['claim', id, '--by', 'codex:next-agent']);
                expect(b.code).toBe(0);
                expect(b.json).toMatchObject({ took_from: 'claude:zombie-01', generation: a.generation + 1 });
                expect(b.json.last_note).toContain('test written, fix half done');
                // The new holder's lease must outlive the checks below even on a busy machine (2 s did not, under CI).
                expect(f.pdbSync(p.root, ['lease-seconds', '120']).code).toBe(0);
                expect(f.pdbSync(p.root, ['touch', id, '--by', 'codex:next-agent', '--token', b.json.token]).code).toBe(0);
                for (const args of [['touch'], ['done', '--why', 'x'], ['release', '--note', 'x'], ['status', 'blocked', '--why', 'x'],
                    ['handoff', '--note', 'x']]) {
                    const [verb, ...rest] = args;
                    const r = f.pdbSync(p.root, verb === 'status' ? ['status', id, ...rest, '--by', 'claude:zombie-01', '--token', a.token]
                        : [verb, id, '--by', 'claude:zombie-01', '--token', a.token, ...rest]);
                    expect(r.code, verb).toBe(3);
                }
                expect(f.pdbSync(p.root, ['show', id]).json.lease).toMatchObject({ holder: 'codex:next-agent', state: 'live' });
                expect(f.pdbSync(p.root, ['release', id, '--by', 'codex:next-agent', '--token', b.json.token, '--note', 'n']).code).toBe(0);
                expect(f.pdbSync(p.root, ['lease-seconds', '2']).code).toBe(0);
            });

            it('G: touch every 1 s for 10 s keeps it: nobody can take it', async () => {
                // CLI duration + sleep(1000) can exceed the 2 s lease on a busy runner.
                // Control only lease time; contenders still race through real processes and locks.
                const start = Math.floor(Date.now() / 1000);
                const at = (second, args) => f.run('python3', [
                    path.join(f.REPO, 'tests', 'fixtures', 'plan-db-clock.py'), String(start + second),
                    f.PLAN_DB, '--cwd', p.root, ...args,
                ]);
                const a = await at(0, ['claim', id, '--by', 'claude:keeper-01']);
                expect(a.code, a.err).toBe(0);
                expect(a.json.token).toBeTruthy();
                const touch = ['touch', id, '--by', 'claude:keeper-01', '--token', a.json.token];
                for (let second = 1; second <= 10; second++) {
                    const [heartbeat, claim, next] = await Promise.all([
                        at(second, touch),
                        at(second, ['claim', id, '--by', `codex:thief-claim-${second}`]),
                        at(second, ['next', '--by', `codex:thief-next-${second}`]),
                    ]);
                    expect(heartbeat.code, heartbeat.err).toBe(0);
                    expect(claim.code, claim.out).toBe(3);
                    expect([0, 5], next.err).toContain(next.code);
                    expect(next.json?.id).not.toBe(id);
                    const show = await at(second, ['show', id]);
                    expect(show.code, show.err).toBe(0);
                    expect(show.json.lease).toMatchObject({
                        holder: 'claude:keeper-01', generation: a.json.generation, state: 'live',
                        expires_at: new Date((start + second + 2) * 1000).toISOString().replace('.000Z', 'Z'),
                    });
                }
                // Stopping renewal must still allow takeover at the unchanged 2 s boundary.
                const contender = ['claim', id, '--by', 'codex:after-heartbeats'];
                expect((await at(11, contender)).code).toBe(3);
                const takeover = await at(12, contender);
                expect(takeover.code, takeover.err).toBe(0);
                expect(takeover.json).toMatchObject({ took_from: 'claude:keeper-01', generation: a.json.generation + 1 });
                expect((await at(12, touch)).code).toBe(3);
            }, 30000);
        });
    });
}

describe('reliable claiming (watchpost-reliable-claiming)', () => {
    acceptance('db');
    acceptance('md');

    it('J: kill -9 of a claimer in the middle of a claim, 100 times: the database stays consistent, no half claim', async () => {
        const root = f.dbProject(120);
        try {
            const kills = [];
            for (let i = 0; i < 100; i++) kills.push(f.pdb(root, ['next', '--by', `claude:killed-${i}`], {}, { killAfterMs: 20 + (i * 7) % 120 }));
            const done = await Promise.all(kills);
            expect(done.filter(r => r.signal === 'SIGKILL').length).toBeGreaterThan(0);
            const py = `
import sqlite3, sys, json, time
c = sqlite3.connect(sys.argv[1]); c.row_factory = sqlite3.Row
bad = []
if c.execute("pragma integrity_check").fetchone()[0] != "ok": bad.append("integrity")
for t in c.execute("select id, status from tasks"):
    l = c.execute("select * from leases where task_id = ?", (t["id"],)).fetchone()
    held = bool(l and l["holder"])
    if t["status"] == "in_progress" and not held: bad.append("in progress with no lease: " + t["id"])
    if held and t["status"] != "in_progress": bad.append("lease on a task not in progress: " + t["id"])
    if held and not (l["token"] and l["expires_at"] and l["generation"] >= 1): bad.append("half lease: " + t["id"])
holders = [r[0] for r in c.execute("select holder from leases where holder is not null")]
if len(holders) != len(set(holders)): bad.append("one agent holds two tasks")
print(json.dumps(bad))`;
            const r = require('child_process').spawnSync('python3', ['-', path.join(root, '.watchpost', 'db.sqlite')], { input: py, encoding: 'utf8' });
            expect(JSON.parse(r.stdout)).toEqual([]);
            // and the next claim still works
            expect(f.pdbSync(root, ['next', '--by', 'claude:after-kills']).code).toBe(0);
        } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    }, 120000);
});

// Noam 15.12.2026: "תעבוד על WatchPost עד שהוא נקי" with two agents at once, and an agent stuck or out of tokens
// hands its task back with a note so another agent, of any provider, takes it.
describe('agents working side by side until the project is clean', () => {
    it('three agents loop next -> work -> done until none free: every task done exactly once, never two at once', async () => {
        const root = f.dbProject(12);
        try {
            const seen = [];
            const agent = async by => {
                for (;;) {
                    const r = await f.pdb(root, ['next', '--by', by]);
                    if (r.code === 5) return;
                    expect(r.code, r.err).toBe(0);
                    seen.push(r.json.id);
                    await sleep(20);
                    const d = await f.pdb(root, ['done', r.json.id, '--by', by, '--token', r.json.token, '--why', 'built']);
                    expect(d.code, d.err).toBe(0);
                }
            };
            await Promise.all([agent('claude:loop-a1'), agent('codex:loop-b2'), agent('gemini:loop-c3')]);
            expect(seen.length).toBe(12);
            expect(new Set(seen).size).toBe(12);
            expect(f.pdbSync(root, ['list', '--status', 'done', '--json']).json.length).toBe(12);
        } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    }, 120000);

    it('an agent out of tokens hands the task back; the next agent of another provider gets it first, with the note', () => {
        const root = f.dbProject(5);
        try {
            const a = f.pdbSync(root, ['next', '--by', 'claude:quota-01']).json;
            expect(f.pdbSync(root, ['next', '--by', 'claude:other-01']).json.id).not.toBe(a.id);
            const h = f.pdbSync(root, ['handoff', a.id, '--by', 'claude:quota-01', '--token', a.token, '--reason', 'quota',
                '--note', 'tests written, fix half done', '--branch', 'task/t-001-g1']);
            expect(h.code).toBe(0);
            const waiting = f.holdersOf(root).find(x => x.id === a.id);
            expect(waiting).toMatchObject({ wanted_reason: 'quota' });
            const b = f.pdbSync(root, ['next', '--by', 'codex:fresh-01']).json;
            expect(b.id).toBe(a.id);
            expect(b.last_note).toContain('tests written, fix half done | branch: task/t-001-g1');
            expect(f.pdbSync(root, ['touch', a.id, '--by', 'claude:quota-01', '--token', a.token]).code).toBe(3);
        } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    });

    it('a handoff to one provider is offered only to that provider until a lease time passes', () => {
        const root = f.dbProject(1);
        try {
            const a = f.pdbSync(root, ['next', '--by', 'claude:stuck-01']).json;
            expect(f.pdbSync(root, ['handoff', a.id, '--by', 'claude:stuck-01', '--token', a.token, '--to', 'codex', '--reason', 'stuck',
                '--note', 'cannot get the emulator up']).code).toBe(0);
            expect(f.pdbSync(root, ['next', '--by', 'claude:other-02']).code).toBe(5);
            expect(f.pdbSync(root, ['next', '--by', 'codex:helper-02']).json.id).toBe(a.id);
        } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    });

    it('fix 9: old holds by watchpost-api or a shared name become "in progress, no holder" and are offered after a lease time', async () => {
        const root = f.dbProject(2);
        try {
            const py = `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("delete from plan_meta where key = 'leases_migrated'")
c.execute("delete from leases")
c.execute("create table if not exists claims (task_id text primary key, holder text not null, claimed_at text not null, seen_at text not null, note text not null default '')")
c.execute("update tasks set status = 'in_progress', updated_at = '2026-12-15T00:00:00Z'")
c.execute("insert into claims values ('T-001', 'watchpost-api', '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z', '')")
c.execute("insert into claims values ('T-002', 'claude:real-session-9', '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z', 'mine')")
c.commit()`;
            require('child_process').spawnSync('python3', ['-', path.join(root, '.watchpost', 'db.sqlite')], { input: py });
            const show1 = f.pdbSync(root, ['show', 'T-001']).json;
            expect(show1.holder).toBeNull();
            expect(show1.events.find(e => e.action === 'unheld').reason).toContain('watchpost-api');
            // a real session keeps its hold, as a lease from its last sign of life (a day ago: run out, so free to take)
            expect(f.pdbSync(root, ['show', 'T-002']).json.lease).toMatchObject({ holder: 'claude:real-session-9', state: 'expired' });
            const first = f.pdbSync(root, ['next', '--by', 'codex:new-01']).json;
            expect(first).toMatchObject({ id: 'T-002', took_from: 'claude:real-session-9', last_note: 'mine' });
            // the freed one was freed just now: not offered before a lease time without activity...
            expect(f.pdbSync(root, ['next', '--by', 'codex:new-02']).code).toBe(5);
            // ...and offered after it (lease 1 s here)
            f.pdbSync(root, ['lease-seconds', '1']);
            await sleep(1200);
            expect(f.pdbSync(root, ['next', '--by', 'codex:new-02']).json.id).toBe('T-001');
        } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    });
});
