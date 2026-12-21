// Release failures reach the agent that saved the change and the build watcher, the moment they happen
// (Noam 12.11, R-27354; docs/investigations/2026-11-12-release-failures-reach-nobody.md).
// BUG-1717 agent inbox, TASK-1826 event stream, TASK-1827 where agents run, TASK-1828 fixer waits for a told owner,
// TASK-1829 end to end, TASK-1830 the board says who was told.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import express from 'express';
const require = createRequire(import.meta.url);
const { BuildManager } = require('../../modules/build-manager');
const { mountBuildManagerRoutes } = require('../../modules/build-manager-api');
const { buildView } = require('../../modules/build-manager-view');

const root = resolve(import.meta.dirname, '../..');
const OWNER = 'Lane 16 builder';
const SESSION = 'local_e72baf50-0cc4-4b75-9387-080e9f4a55ab';
const node = code => ['/usr/bin/node', '-e', code];
// The time limit of every check here. None of them tests a time-out, and on the busy merge runner (low CPU and disk
// priority, the whole suite at once) starting Node took over 5 s: a passing check timed out (21.12.2026).
const LIMIT = 20;
let dir, repo, stateDir, manager, config, children, server, base;
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
function commit(value, ...body) {
    writeFileSync(join(repo, 'value'), value); git('add', '-f', '--', 'value');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', value, ...body.flatMap(line => ['-m', line]));
    return git('rev-parse', 'HEAD');
}
function reopen(notifier = ['false']) {
    manager?.close();
    writeFileSync(join(stateDir, 'projects.json'), JSON.stringify(config));
    manager = new BuildManager({ stateDir, notifier });
}
async function drain() { while (await manager.tick()) await manager.notify(); }
// The real worker, in its own process, as on the machine: the server only shares the queue file with it.
function worker() {
    const child = spawn(process.execPath, [join(root, 'scripts/build-manager-worker.js'), stateDir, join(stateDir, 'projects.json'), '--drain'], { stdio: 'pipe' });
    children.push(child);
    return new Promise(done => child.once('close', done));
}
async function serve(target) {
    const app = express(); app.use(express.json());
    mountBuildManagerRoutes(app, target);
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
}
const post = (route, body) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'watchpost-delivery-'));
    repo = join(dir, 'repo'); stateDir = join(dir, 'state');
    mkdirSync(repo); mkdirSync(stateDir);
    git('init', '-q'); git('config', 'user.name', 'Sandbox'); git('config', 'user.email', 'sandbox@example.invalid');
    children = []; server = null;
    const check = { name: 'value check', argv: node("if(require('fs').readFileSync('value','utf8')==='bad'){console.log('FAILED again: tests/test_value.py::test_good');process.exit(2)}"), timeoutSeconds: LIMIT };
    config = { projects: [{ id: 'demo', mode: 'sandbox', repo, quick: [check], full: [check], watch: true }] };
    reopen();
});
afterEach(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
    manager?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('end to end: a failed change seen from git, with no terminal, reaches the agent it names (TASK-1829)', () => {
    it('lands in that agent\'s inbox, on the event stream a waiting watcher holds open, and on the board card as told', async () => {
        await serve(manager);
        // The builder says where it runs (a Claude app session) when it announces its work.
        expect((await post('/api/builds/working', { project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'claude-app', address: SESSION } })).status).toBe(202);
        commit('good'); manager.watch(); await worker();
        // The watcher waits on the stream before anything fails.
        const first = await (await fetch(`${base}/api/builds/events?after=0&wait=0`)).json();
        const waiting = fetch(`${base}/api/builds/events?after=${first.last}&wait=30`).then(res => res.json());
        const bad = commit('bad', 'Root cause: the value card', `Agent: ${OWNER}`);
        const started = Date.now();
        manager.watch();                                   // watcher-style: no terminal, no agent given
        expect(manager.latestChange('demo', bad, manager.projects.get('demo').policy).terminal).toBe('');
        await worker();
        const got = await waiting;
        expect(Date.now() - started).toBeLessThan(60000);
        expect(got.events).toHaveLength(1);
        expect(got.events[0]).toMatchObject({ project: 'demo', sha: bad, kind: 'result', owner: OWNER, where: { kind: 'claude-app', address: SESSION } });
        expect(got.events[0].error).toMatch(/value check/);
        expect(got.events[0].tests).toContain('tests/test_value.py::test_good');
        expect(got.events[0].told).toEqual([{ to: OWNER, status: 'watcher' }]);     // a Claude app session: the watcher forwards it
        expect(got.events[0].logs.length).toBeGreaterThan(0);
        // The agent reads its own inbox by name.
        const inbox = await (await fetch(`${base}/api/builds/inbox?agent=${encodeURIComponent(OWNER)}`)).json();
        expect(inbox.messages).toHaveLength(1);
        expect(inbox.messages[0].message).toMatch(/your change .* broke demo/);
        // The board card says who was told.
        const view = buildView({ status: manager.status(), projects: manager.projects });
        expect(view.projects[0].attention[0].told).toMatch(new RegExp(`^${OWNER} at \\d\\d:\\d\\d$`));
        expect(view.projects[0].attention[0].copy).toContain(`Told: ${OWNER}`);
    }, 60000);
});

describe('the agent inbox (BUG-1717)', () => {
    it('a change naming its agent and no terminal gets one message for that agent; read and acknowledged by name', async () => {
        commit('good'); manager.watch(); await drain();
        commit('bad', `Agent: ${OWNER}`); manager.watch(); await drain();
        expect(manager.agentInbox(OWNER)).toHaveLength(1);
        expect(manager.agentInbox(OWNER, { ack: true })).toHaveLength(1);
        expect(manager.agentInbox(OWNER)).toHaveLength(0);
        expect(() => manager.agentInbox('<b>')).toThrow(/agent name/);
    });

    it('an agent registered with a TermFleet pane gets the message pushed to that pane', async () => {
        const sent = join(dir, 'sent');
        reopen(node(`require('fs').appendFileSync(${JSON.stringify(sent)}, process.argv[1]+'\\n')`));
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'termfleet', address: 'terminal-cccccccccc' } });
        commit('good'); manager.watch(); await drain();
        commit('bad', `Agent: ${OWNER}`); manager.watch(); await drain();
        expect(readFileSync(sent, 'utf8').trim().split('\n')).toEqual(['terminal-cccccccccc']);
        expect(manager.agentInbox(OWNER)).toHaveLength(1);       // still kept in the inbox
    });

    it('a change from a terminal still goes to that terminal, and the culprit\'s agent is told when it blocks a later one', async () => {
        commit('good'); manager.watch(); await drain();
        const bad = commit('bad', `Agent: ${OWNER}`); manager.submit({ project: 'demo', sha: bad });
        const later = commit('bad', 'unrelated'); manager.submit({ project: 'demo', sha: later, terminal: 'terminal-dddddddddd' });
        await drain();
        expect(manager.inbox('terminal-dddddddddd')[0].message).toMatch(new RegExp(`not by your change.*from ${OWNER}`));
        expect(manager.agentInbox(OWNER).map(m => m.message).join()).toMatch(/your change/);
    });
});

describe('the event stream (TASK-1826)', () => {
    it('every failure is an event with its owner, failing tests and logs; nothing twice', async () => {
        commit('good'); manager.watch(); await drain();
        expect(manager.events()).toEqual([]);
        commit('bad'); manager.watch(); await drain();          // no agent named at all
        const [event] = manager.events();
        expect(event).toMatchObject({ kind: 'result', owner: '', told: [] });
        expect(manager.events({ after: event.id })).toEqual([]);
    });

    it('long-polls: empty after the wait; refuses bad numbers', async () => {
        await serve(manager);
        const t = Date.now();
        const empty = await (await fetch(`${base}/api/builds/events?after=0&wait=1`)).json();
        expect(empty.events).toEqual([]); expect(Date.now() - t).toBeGreaterThanOrEqual(900);
        expect((await fetch(`${base}/api/builds/events?after=x`)).status).toBe(400);
        expect((await fetch(`${base}/api/builds/events?wait=999`)).status).toBe(400);
    });
});

describe('agents say where they run (TASK-1827)', () => {
    it('keeps the newest place per agent name, refuses unknown kinds and bad addresses, and the board shows the platform', async () => {
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'termfleet', address: 'terminal-cccccccccc' } });
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'claude-app', address: SESSION } });
        expect(manager.whereIs(OWNER)).toMatchObject({ kind: 'claude-app', address: SESSION });
        expect(() => manager.working({ project: 'demo', agent: OWNER, title: 'x', where: { kind: 'fax', address: '1' } })).toThrow(/where/);
        expect(() => manager.working({ project: 'demo', agent: OWNER, title: 'x', where: { kind: 'termfleet', address: 'pane 1' } })).toThrow(/where/);
        const view = buildView({ status: manager.status(), projects: manager.projects });
        expect(view.projects[0].building[0]).toMatchObject({ by: OWNER, on: 'Claude app' });
        // done keeps the registration: the agent can still be reached after its change is saved
        manager.working({ project: 'demo', agent: OWNER, done: true });
        expect(manager.whereIs(OWNER).address).toBe(SESSION);
    });

    it('the HTTP route accepts where and nothing else new', async () => {
        await serve(manager);
        expect((await post('/api/builds/working', { project: 'demo', agent: OWNER, title: 'x', where: { kind: 'codex', address: 'codex-run-1' } })).status).toBe(202);
        expect((await post('/api/builds/working', { project: 'demo', agent: OWNER, title: 'x', where: 'terminal-1' })).status).toBe(400);
        expect((await post('/api/builds/working', { project: 'demo', agent: OWNER, title: 'x', shell: 'rm' })).status).toBe(400);
    });
});

describe('the release fixer waits for a told owner (TASK-1828)', () => {
    const starter = file => ({ projects: { demo: { fixer: { start: node(`require('fs').appendFileSync(${JSON.stringify(file)}, 'started\\n')`) } } } });
    it('an owner that was told and is reachable gets 20 minutes; the fixer starts only after that', async () => {
        const file = join(dir, 'fixers');
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify(starter(file)));
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'claude-app', address: SESSION } });
        commit('good'); manager.watch(); await drain();
        commit('bad', `Agent: ${OWNER}`); manager.watch(); await drain();
        expect(manager.fixers('demo').map(f => f.status)).toEqual(['held']);
        await manager.notify();
        expect(existsSync(file)).toBe(false);
        // 21 minutes later with no fix: the fixer starts
        manager.db.prepare('UPDATE fixers SET created_at=?').run(new Date(Date.now() - 21 * 60000).toISOString());
        await manager.notify(); await manager.notify();
        expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual(['started']);
        expect(manager.fixers('demo')[0].status).toBe('started');
    });

    it('the owner fixes it within the 20 minutes: no fixer ever starts', async () => {
        const file = join(dir, 'fixers');
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify(starter(file)));
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'claude-app', address: SESSION } });
        commit('good'); manager.watch(); await drain();
        commit('bad', `Agent: ${OWNER}`); manager.watch(); await drain();
        commit('fixed', `Agent: ${OWNER}`); manager.watch(); await drain();
        expect(manager.fixers('demo').map(f => f.status)).toEqual(['resolved']);
        expect(existsSync(file)).toBe(false);
    });

    it('a fixer terminal left waiting for Noam\'s approval is an event for the watcher', async () => {
        const waits = 'The new terminal did NOT start its task. It is waiting for Noam to review 3 unknown hooks.';
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify({ projects: { demo: { fixer: { start: node(`console.log(JSON.stringify({childPaneId:'pane-a'}));console.log(${JSON.stringify(waits)});process.exit(1)`) } } } }));
        commit('good'); manager.watch(); await drain();
        commit('bad'); manager.watch(); await drain();
        expect(manager.events().map(e => e.kind)).toEqual(['result', 'fixer-waiting']);
    });
});

describe('who was told (TASK-1830)', () => {
    it('a red card nobody was told about says so; after 5 minutes one alert and one log line', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            commit('good'); manager.watch(); await drain();
            const bad = commit('bad'); manager.watch(); await drain();
            const view = buildView({ status: manager.status(), projects: manager.projects });
            expect(view.projects[0].attention[0].told).toBe('nobody');
            await manager.notify();
            expect(manager.events().filter(e => e.kind === 'nobody-told')).toEqual([]);
            manager.db.prepare("UPDATE jobs SET finished_at=? WHERE status='failed'").run(new Date(Date.now() - 6 * 60000).toISOString());
            await manager.notify(); await manager.notify();
            const alerts = manager.events().filter(e => e.kind === 'nobody-told');
            expect(alerts).toHaveLength(1); expect(alerts[0].sha).toBe(bad);
            expect(log.mock.calls.filter(call => String(call.join(' ')).includes('nobody was told'))).toHaveLength(1);
        } finally { log.mockRestore(); }
    });
});

describe('checks after going live (Desk plan 16.6): never block or undo a release, always tell the owner', () => {
    const release = after => {
        const deploy = { name: 'release', argv: ['/usr/bin/true'], timeoutSeconds: LIMIT };
        config.projects[0] = { ...config.projects[0], mode: 'release', deploy: [deploy], after };
        reopen();
    };
    const liveCheck = { name: 'live smoke', argv: node("if(require('fs').readFileSync('value','utf8')==='odd'){console.log('FAILED again: tests/test_live.py::test_ping');process.exit(3)}"), timeoutSeconds: LIMIT };

    it('a failing after-check leaves the release live, tells the owner, is an event, and the card says "after live: red"', async () => {
        release([liveCheck]);
        manager.working({ project: 'demo', agent: OWNER, title: 'Odd value', where: { kind: 'claude-app', address: SESSION } });
        commit('good'); manager.watch(); await drain();
        expect(manager.agentInbox(OWNER)).toEqual([]);
        const odd = commit('odd', `Agent: ${OWNER}`); manager.watch(); await drain();
        const job = manager.latestChange('demo', odd, manager.projects.get('demo').policy);
        expect(job.status).toBe('passed');
        expect(manager.live('demo').sha).toBe(odd);                       // still live, nothing undone
        const told = manager.agentInbox(OWNER);
        expect(told).toHaveLength(1);
        expect(told[0].message).toMatch(/is live.*after-live check.*live smoke.*test_ping/);
        const [event] = manager.events().filter(e => e.kind === 'after');
        expect(event).toMatchObject({ sha: odd, owner: OWNER, where: { kind: 'claude-app', address: SESSION }, told: [{ to: OWNER, status: 'watcher' }] });
        expect(event.tests).toContain('tests/test_live.py::test_ping');
        const card = buildView({ status: manager.status(), projects: manager.projects }).projects[0].rest.find(w => w.id === odd.slice(0, 8));
        expect(card.state).toBe('live');
        expect(card.after).toMatchObject({ state: 'red', failed: [{ check: 'live smoke', tests: ['tests/test_live.py::test_ping'] }] });
        expect(card.told).toMatch(new RegExp(`^${OWNER} at`));
    });

    it('passing after-checks tell nobody; adding the setting does not re-run the checks of a change already judged', async () => {
        release(undefined);
        const sha = commit('good'); manager.watch(); await drain();
        const policy = manager.projects.get('demo').policy;
        release([liveCheck]);
        expect(manager.projects.get('demo').policy).toBe(policy);
        expect(manager.watch()).toEqual([]);
        commit('fine'); manager.watch(); await drain();
        expect(manager.events()).toEqual([]);
        expect(manager.status().jobs[0].phases.filter(p => p.phase === 'after').map(p => p.result)).toEqual(['passed']);
        expect(sha).toBeTruthy();
    });

    it('refuses an after-check that would touch the real machine in a sandbox project', () => {
        config.projects[0].after = [{ ...liveCheck, host: true }];
        expect(() => reopen()).toThrow('Invalid project configuration');
    });
});

describe('after-live failures are blamed per test, never on the newest change by default (build watcher 12.11, job 457)', () => {
    const release = check => {
        const deploy = { name: 'release', argv: ['/usr/bin/true'], timeoutSeconds: LIMIT };
        config.projects[0] = { ...config.projects[0], mode: 'release', deploy: [deploy], after: [check] };
        reopen();
    };
    // Red while a file named "broken" is in the released copy, or always when the check itself cannot run.
    const brokenCheck = { name: 'slow browser', timeoutSeconds: LIMIT, argv: node("if(require('fs').existsSync('broken')){console.log('FAILED again: test_browser');process.exit(1)}") };
    const alwaysRed = { name: 'slow browser', timeoutSeconds: LIMIT, argv: node("console.log('FAILED again: test_browser');process.exit(1)") };
    const change = (file, agent) => {
        writeFileSync(join(repo, file), file); git('add', '-f', '--', file);
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', `add ${file}`, '-m', `Agent: ${agent}`);
        return git('rev-parse', 'HEAD');
    };
    const afterEvents = sha => manager.events().filter(e => e.sha === sha && e.kind.startsWith('after'));

    it('red on every earlier live version too: owner "environment", and the newest change\'s agent is told nothing', async () => {
        release(alwaysRed);
        commit("good");
        const first = change('one', 'Lane 4 builder'); manager.watch(); await drain();
        const second = change('two', 'Planning brain'); manager.watch(); await drain();
        expect(manager.live('demo').sha).toBe(second);
        expect(afterEvents(first).map(e => [e.kind, e.owner])).toEqual([['after:unknown', 'unknown']]);
        expect(afterEvents(second).map(e => [e.kind, e.owner, e.tests])).toEqual([['after:environment', 'environment', ['test_browser']]]);
        expect(afterEvents(second)[0].message).toMatch(/not because of this change.*every earlier live version/);
        expect(manager.agentInbox('Lane 4 builder')).toEqual([]);
        expect(manager.agentInbox('Planning brain')).toEqual([]);
    });

    it('red since an earlier single change: that change\'s agent is told once; the newest change\'s agent is not', async () => {
        release(brokenCheck);
        commit("good");
        change('fine', 'Lane 4 builder'); manager.watch(); await drain();
        const culprit = change('broken', 'Lane 16 builder'); manager.watch(); await drain();
        const newest = change('later', 'Planning brain'); manager.watch(); await drain();
        expect(manager.agentInbox('Lane 16 builder')).toHaveLength(1);
        expect(manager.agentInbox('Lane 16 builder')[0].message).toMatch(/after-live check failed because of it.*test_browser/);
        expect(manager.agentInbox('Planning brain')).toEqual([]);
        const [event] = afterEvents(newest);
        expect(event).toMatchObject({ kind: `after:${culprit.slice(0, 8)}`, culprit, owner: 'Lane 16 builder', tests: ['test_browser'] });
    });

    it('red in a release that carried several changes: owner "unknown", nobody told', async () => {
        release(brokenCheck);
        commit("good");
        change('fine', 'Lane 4 builder'); manager.watch(); await drain();
        change('broken', 'Lane 16 builder');
        const newest = change('later', 'Planning brain'); manager.watch(); await drain();
        expect(manager.live('demo').sha).toBe(newest);
        expect(afterEvents(newest).map(e => [e.kind, e.owner])).toEqual([['after:unknown', 'unknown']]);
        expect(afterEvents(newest)[0].message).toMatch(/one of 2 changes/);
        expect(manager.agentInbox('Lane 16 builder')).toEqual([]);
        expect(manager.agentInbox('Planning brain')).toEqual([]);
    });
});

describe('event owners are the change that broke it (build watcher 12.11, run 254)', () => {
    it('a run blocked by an earlier change names that change\'s agent as owner, and where that agent runs', async () => {
        manager.working({ project: 'demo', agent: 'Lane 13 builder', title: 'Planner', where: { kind: 'claude-app', address: 'local_b2526564-c4cf-4309-8b3c-09e635a52a73' } });
        commit('good'); manager.watch(); await drain();
        const culprit = commit('bad', 'Agent: Lane 13 builder'); manager.submit({ project: 'demo', sha: culprit });
        const later = commit('bad', `Agent: ${OWNER}`); manager.submit({ project: 'demo', sha: later });
        await drain();
        const blocked = manager.events().find(e => e.sha === later);
        expect(blocked).toMatchObject({ owner: 'Lane 13 builder', changeOwner: OWNER, culprit, where: { kind: 'claude-app', address: 'local_b2526564-c4cf-4309-8b3c-09e635a52a73' } });
        expect(manager.events().find(e => e.sha === culprit).owner).toBe('Lane 13 builder');
    });

    it('while the breaking change is still being narrowed down the owner is "unknown, searching"', async () => {
        config.projects[0].quick = [{ name: 'fast', argv: ['/usr/bin/true'], timeoutSeconds: LIMIT }]; reopen();
        commit('good'); manager.watch(); await drain();
        for (const [value, who] of [['x', 'A'], ['bad', 'B'], ['bad', 'C'], ['bad', 'D']]) manager.submit({ project: 'demo', sha: commit(value, `Agent: ${who}`) });
        for (let i = 0; i < 4; i++) await manager.quickStep();
        await manager.fullStep();
        const [event] = manager.events();
        expect(event.attribution).toMatch(/^one of 4 changes/);
        expect(event).toMatchObject({ owner: 'unknown, searching', changeOwner: 'D', where: null });
    });

    it('a failure judged before anyone could be told (older code) is sent to its owner late, not only as "nobody told"', async () => {
        manager.working({ project: 'demo', agent: OWNER, title: 'Value card', where: { kind: 'claude-app', address: SESSION } });
        commit('good'); manager.watch(); await drain();
        const bad = commit('bad', `Agent: ${OWNER}`); manager.watch(); await drain();
        manager.db.prepare('DELETE FROM outbox').run(); manager.db.prepare('DELETE FROM events').run();
        manager.db.prepare("UPDATE jobs SET finished_at=? WHERE status='failed'").run(new Date(Date.now() - 6 * 60000).toISOString());
        await manager.notify();
        expect(manager.agentInbox(OWNER)).toHaveLength(1);
        expect(manager.events().map(e => [e.kind, e.sha, e.told])).toEqual([['result', bad, [{ to: OWNER, status: 'watcher' }]]]);
    });
});

describe('blame compares failing tests, not only the check name (run 254 blamed 751a1f01 for tests it never failed)', () => {
    it('an earlier failure of the same check on other tests is no culprit; the change that broke these tests is', async () => {
        const suite = { name: 'suite', timeoutSeconds: LIMIT, argv: node("const v=require('fs').readFileSync('value','utf8');if(v==='bad'){console.log('FAILED again: test_a');process.exit(2)}if(v==='worse'){console.log('FAILED again: test_b');process.exit(2)}") };
        config.projects[0].quick = [suite]; config.projects[0].full = [suite]; reopen();
        commit('good'); manager.watch(); await drain();
        commit('bad', 'Agent: Lane 16 builder'); manager.watch(); await drain();      // fails test_a
        const worse = commit('worse', 'Agent: Lane 13 builder'); manager.watch(); await drain();   // fails test_b only
        const job = manager.latestChange('demo', worse, manager.projects.get('demo').policy);
        expect(job.attribution).toMatch(new RegExp(`^first failing change: ${worse}`));
        expect(manager.events().find(e => e.sha === worse)).toMatchObject({ owner: 'Lane 13 builder', culprit: null });
    });

    it('an earlier failure on the same tests still is the culprit', async () => {
        const suite = { name: 'suite', timeoutSeconds: LIMIT, argv: node("const v=require('fs').readFileSync('value','utf8');if(v!=='good'){console.log('FAILED again: test_a');process.exit(2)}") };
        config.projects[0].quick = [suite]; config.projects[0].full = [suite]; reopen();
        commit('good'); manager.watch(); await drain();
        const bad = commit('bad', 'Agent: Lane 16 builder'); manager.watch(); await drain();
        const later = commit('still', 'Agent: Lane 13 builder'); manager.watch(); await drain();
        expect(manager.latestChange('demo', later, manager.projects.get('demo').policy).attribution).toBe(`broken earlier by ${bad}; not caused by this change`);
        expect(manager.events().find(e => e.sha === later).owner).toBe('Lane 16 builder');
    });
});

describe('one run, several changes broke it: one owner per group of tests (build watcher 12.11, run 254)', () => {
    // Each of the files a, b, c breaks its own test when it says "bad".
    const suite = { name: 'suite', timeoutSeconds: LIMIT, argv: node("const fs=require('fs');let bad=false;for(const t of ['a','b','c']){if(fs.existsSync(t)&&fs.readFileSync(t,'utf8')==='bad'){console.log('FAILED again: test_'+t);bad=true}}process.exit(bad?2:0)") };
    const change = (file, text, agent) => {
        writeFileSync(join(repo, file), text); git('add', '-f', '--', file);
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', `${file} ${text}`, '-m', `Agent: ${agent}`);
        return git('rev-parse', 'HEAD');
    };
    const bisects = () => manager.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind='bisect'").get().n;

    it('names each change for its own tests from the results already recorded, tells each owner, and queues no search', async () => {
        config.projects[0].quick = [suite]; config.projects[0].full = [suite]; reopen();
        commit('good'); manager.watch(); await drain();
        const a = change('a', 'bad', 'Lane 8 builder'); manager.watch(); await drain();
        const b = change('b', 'bad', 'Lane 16 builder'); manager.watch(); await drain();
        const c = change('c', 'bad', 'Lane 13 builder'); manager.watch(); await drain();
        const d = change('d', 'fine', 'Lane 4 builder'); manager.watch(); await drain();
        const job = manager.latestChange('demo', d, manager.projects.get('demo').policy);
        expect(job.attribution).toMatch(/^several changes broke it/);
        expect(bisects()).toBe(0);
        const groups = manager.events().filter(e => e.sha === d && e.kind.startsWith('blame:'))
            .map(e => [e.culprit, e.owner, e.tests]).sort((x, y) => x[1].localeCompare(y[1]));
        expect(groups).toEqual([[c, 'Lane 13 builder', ['test_c']], [b, 'Lane 16 builder', ['test_b']], [a, 'Lane 8 builder', ['test_a']]]);
        // each owner holds a message about its own test, not the others'
        for (const [agent, mine, others] of [['Lane 8 builder', 'test_a', ['test_b', 'test_c']], ['Lane 13 builder', 'test_c', ['test_a', 'test_b']]]) {
            const text = manager.agentInbox(agent).map(m => m.message).join('\n');
            expect(text).toContain(mine);
            for (const other of others) expect(text).not.toContain(other);
        }
        expect(manager.agentInbox('Lane 4 builder').map(m => m.message).join()).toMatch(/not by your change/);
    });

    it('a test with untested changes before it still gets a search run, only for that group', async () => {
        config.projects[0].quick = [{ name: 'fast', argv: ['/usr/bin/true'], timeoutSeconds: LIMIT }]; config.projects[0].full = [suite]; reopen();
        commit('good'); manager.watch(); await drain();
        const a = change('a', 'bad', 'Lane 8 builder'); manager.watch(); await drain();      // judged alone: test_a known
        manager.submit({ project: 'demo', sha: change('x', '1', 'Lane 2 builder') });
        manager.submit({ project: 'demo', sha: change('b', 'bad', 'Lane 16 builder') });
        const last = change('y', '1', 'Lane 3 builder'); manager.submit({ project: 'demo', sha: last });
        for (let i = 0; i < 3; i++) await manager.quickStep();
        await manager.fullStep();
        const events = manager.events().filter(e => e.sha === last && e.kind.startsWith('blame:'));
        expect(events.map(e => [e.culprit, e.tests])).toEqual([[a, ['test_a']]]);
        expect(bisects()).toBe(1);                       // test_b: two untested changes, narrowed by a search
    });
});
