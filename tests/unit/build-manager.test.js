import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
const require = createRequire(import.meta.url);
const { BuildManager } = require('../../modules/build-manager');
let dir, repo, stateDir, manager, config, children;
const root = resolve(import.meta.dirname, '../..');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
function save(text, file = 'value') {
    writeFileSync(join(repo, file), text);
    git('add', '-f', '--', file);
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', text.slice(0, 60));
    return git('rev-parse', 'HEAD');
}
function reopen() {
    manager?.close();
    writeFileSync(join(stateDir, 'projects.json'), JSON.stringify(config));
    manager = new BuildManager({ stateDir, notifier: ['false'] });
}
const T1 = 'terminal-aaaaaaaaaa', T2 = 'terminal-bbbbbbbbbb';
const node = code => ['/usr/bin/node', '-e', code];
const valueCheck = () => ({ name: 'value check', argv: node("if(require('fs').readFileSync('value','utf8')==='bad') process.exit(2)"), timeoutSeconds: 5 });
const pass = name => ({ name, argv: ['/usr/bin/true'], timeoutSeconds: 5 });
async function drain() { while (await manager.tick()) {} }
function worker(mode = '--drain') {
    const child = spawn('flock', ['--no-fork', '--nonblock', join(stateDir, 'worker.lock'), process.execPath,
        join(root, 'scripts/build-manager-worker.js'), stateDir, join(stateDir, 'projects.json'), mode], { stdio: 'pipe' });
    children.push(child);
    const done = new Promise(resolve => child.once('close', code => resolve(code)));
    return { child, done };
}
async function until(predicate) {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 25)); }
    throw new Error('Timed out waiting for test evidence');
}
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'watchpost-build-'));
    repo = join(dir, 'repo'); stateDir = join(dir, 'state');
    mkdirSync(repo); mkdirSync(stateDir);
    git('init', '-q'); git('config', 'user.name', 'Sandbox'); git('config', 'user.email', 'sandbox@example.invalid');
    children = [];
    const check = { name: 'value check', argv: ['/usr/bin/node', '-e', "if(require('fs').readFileSync('value','utf8')==='bad') process.exit(2)"], timeoutSeconds: 5 };
    config = { projects: [{ id: 'demo', mode: 'sandbox', repo, quick: [check], full: [check] }] };
    reopen();
});
afterEach(async () => {
    for (const child of children) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(r => child.once('close', r))));
    manager?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('the worker loads new code by itself', () => {
    it('exits cleanly between steps once its code changes on disk, so it is started again on the new code', async () => {
        const { done } = worker('serve');
        await new Promise(r => setTimeout(r, 1500));
        const script = join(root, 'scripts/build-manager-worker.js');
        const later = new Date(Date.now() + 1000);
        const { utimesSync, statSync } = await import('node:fs');
        const before = statSync(script);
        utimesSync(script, before.atime, later);
        try { expect(await Promise.race([done, new Promise(r => setTimeout(() => r('still running'), 15000))])).toBe(0); }
        finally { utimesSync(script, before.atime, before.mtime); }
    }, 20000);
});

describe('changed check settings', () => {
    it('a watched project replaces a job made under old settings instead of failing it; an unwatched one still reports it', async () => {
        config.projects[0].watch = true; reopen();
        const sha = save('good');
        const old = manager.submit({ project: 'demo', sha });
        config.projects[0].full = [pass('new full check')]; reopen();     // new policy
        await manager.quickStep();
        expect(manager.job(old.id).status).toBe('superseded');
        expect(manager.job(old.id).error).toMatch(/check settings changed/);
        // ... and the same newest change is checked again under the new settings by itself
        const again = manager.watch();
        expect(again.map(job => [job.sha, job.status])).toEqual([[sha, 'pending']]);
        expect(manager.watch()).toEqual([]);
        await drain();
        config.projects[0].watch = false; reopen();
        const other = manager.submit({ project: 'demo', sha: save('good2') });
        config.projects[0].full = [pass('another')]; reopen();
        await manager.quickStep();
        expect(manager.job(other.id).status).toBe('failed');
    });
});

describe('culprit searches cannot starve', () => {
    const queued = (sha, kind = 'change', extra = {}) => manager.db.prepare("INSERT INTO jobs(project,sha,policy,status,created_at,attempt,kind,target,spec) VALUES('demo',?,?,'queued',?,?,?,?,?)")
        .run(sha, manager.projects.get('demo').policy, new Date().toISOString(), extra.attempt || 1, kind, extra.target || null, extra.spec || null).lastInsertRowid;
    const finished = (sha, kind, status, at, full = true) => {
        const id = manager.db.prepare("INSERT INTO jobs(project,sha,policy,status,created_at,finished_at,attempt,kind) VALUES('demo',?,?,?,?,?,?,?)")
            .run(sha, manager.projects.get('demo').policy, status, at, at, 1, kind).lastInsertRowid;
        if (full) manager.db.prepare("INSERT INTO phases(job,phase,name,attempt,result,seconds,log) VALUES(?,'full','value check',1,?,0,'')").run(id, status === 'passed' ? 'passed' : 'exit:2');
        return id;
    };
    it('while the release is red, changes and searches take turns; while it is green, changes go first', () => {
        const sha = c => c.repeat(40);
        finished(sha('a'), 'change', 'failed', '2026-11-10T10:00:00.000Z');                 // red
        const change = queued(sha('c')); const bisect = queued(sha('b'), 'bisect', { attempt: 2 });
        expect(manager.nextFull().id).toBe(bisect);                                            // a change ran last: the search's turn
        finished(sha('b'), 'bisect', 'failed', '2026-11-10T10:10:00.000Z');
        expect(manager.nextFull().id).toBe(change);                                            // a search ran last: a change's turn
        finished(sha('d'), 'change', 'passed', '2026-11-10T10:20:00.000Z');                 // green again
        expect(manager.nextFull().id).toBe(change);                                            // release first
        manager.db.prepare("UPDATE jobs SET status='superseded' WHERE id=?").run(change);
        expect(manager.nextFull().id).toBe(bisect);                                            // nothing else waiting: the search runs
    });
});

describe('a failure that passes later clears itself', () => {
    it('a failed change leaves "failed" once a newer change containing it passes the same checks; its culprit hunt stops and its agent is told', async () => {
        const good = save('good');
        manager.submit({ project: 'demo', sha: good }); await drain();
        const bad = save('bad');
        const broken = manager.submit({ project: 'demo', sha: bad, terminal: T1 }); await drain();
        expect(manager.job(broken.id).status).toBe('failed');
        // an older failure from another line of history is never cleared by an unrelated pass
        const fixed = save('fixed');
        manager.submit({ project: 'demo', sha: fixed, terminal: T2 }); await drain();
        const after = manager.job(broken.id);
        expect(after.status).toBe('fixed');
        expect(after.attribution).toBe(`fixed later: ${fixed} passed the same quick checks`);
        expect(manager.db.prepare("SELECT message FROM outbox WHERE job=? AND kind='fixed'").get(broken.id).message).toMatch(/pass now, in the newer change/);
        expect(manager.db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind='bisect' AND status IN ('queued','pending')").get().n).toBe(0);
        expect(manager.live('demo').sha).toBe(fixed);
    });

    it('a pass on a change that does not contain the failure clears nothing, and a sweep on start clears failures fixed earlier', async () => {
        const base = save('good');
        manager.submit({ project: 'demo', sha: base }); await drain();
        const bad = save('bad');
        const broken = manager.submit({ project: 'demo', sha: bad }); await drain();
        git('checkout', '-qb', 'side', base); const side = save('side');
        manager.submit({ project: 'demo', sha: side }).id;
        await drain();
        expect(manager.job(broken.id).status).toBe('failed');
        // a pass recorded directly (as by an older worker without this rule), then the start-up sweep
        git('checkout', '-q', '-'); const later = save('later');
        const job = manager.submit({ project: 'demo', sha: later });
        manager.db.prepare("INSERT INTO phases(job,phase,name,attempt,result,seconds,log) VALUES(?,?,?,1,'passed',0,'')").run(job.id, 'quick', 'value check');
        manager.recover();
        expect(manager.job(broken.id).status).toBe('fixed');
    });

    it('a newer run that fails only on other tests clears the older failure; one that fails on the same test, or names none, does not', async () => {
        const failed = (sha, tests) => {
            const job = manager.submit({ project: 'demo', sha });
            manager.db.prepare("UPDATE jobs SET status='failed',spec=? WHERE id=?").run(JSON.stringify({ phase: 'full', names: ['suite'] }), job.id);
            manager.db.prepare("INSERT INTO phases(job,phase,name,attempt,result,seconds,log,detail) VALUES(?,'full','suite',1,'exit:2',0,'',?)").run(job.id, JSON.stringify(tests));
            return job.id;
        };
        const first = failed(save('one'), ['browser_a', 'browser_b']);
        failed(save('two'), ['browser_b', 'other']);                                   // browser_b still fails
        manager.sweepFixed('demo');
        expect(manager.job(first).status).toBe('failed');
        failed(save('three'), []);                                                    // a crash names nothing
        manager.sweepFixed('demo');
        expect(manager.job(first).status).toBe('failed');
        failed(save('four'), ['other']);                                              // only another test fails
        manager.sweepFixed('demo');
        expect(manager.job(first).status).toBe('fixed');
    });
});

describe('a stopped release goes to a fixer agent by itself (Noam 11.11)', () => {
    const starter = file => ({ projects: { demo: { fixer: { start: node(`const fs=require('fs');const a=process.argv.slice(1);fs.appendFileSync(${JSON.stringify(file)}, JSON.stringify({args:a,task:fs.readFileSync(a[a.length-1],'utf8')})+'\\n')`).concat(['{repo}', '{title}', '{task}']) } } } });
    const started = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const commit = (value, ...body) => {
        writeFileSync(join(repo, 'value'), value); git('add', '-f', '--', 'value');
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', value, ...body.flatMap(line => ['-m', line]));
        return git('rev-parse', 'HEAD');
    };

    it('a change that breaks the checks starts one fixer with the failing tests and that change\'s own message, shown as being built, ended by the next release', async () => {
        const file = join(dir, 'fixers');
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify(starter(file)));
        manager.submit({ project: 'demo', sha: commit('good') }); await drain();
        const bad = commit('bad', 'Root cause: the approved card keeps his task', 'Agent: Desk planner agent');
        manager.submit({ project: 'demo', sha: bad }); await drain();       // watcher-style: no terminal known
        expect(manager.fixers('demo').map(f => [f.culprit, f.status])).toEqual([[bad, 'queued']]);
        expect(manager.nowWorking().some(w => w.agent === 'Release fixer')).toBe(true);
        // a second failure while the fixer works starts no second agent
        manager.submit({ project: 'demo', sha: commit('bad', 'still bad') }); await drain();
        await manager.notify(); await manager.notify();
        const runs = started(file);
        expect(runs).toHaveLength(1);
        expect(runs[0].args.slice(-3, -1)).toEqual([repo, `Release fix ${bad.slice(0, 8)}`]);
        expect(runs[0].task).toMatch(/Failing checks: quick checks failed: value check/);
        expect(runs[0].task).toContain(`The change that broke them is ${bad.slice(0, 8)}`);
        expect(runs[0].task).toContain('Root cause: the approved card keeps his task');
        expect(runs[0].task).toMatch(/never weaken a check/);
        expect(manager.fixers('demo')[0].status).toBe('started');
        // the release moves again: the fixer is done and leaves "Being built"
        manager.submit({ project: 'demo', sha: commit('fixed') }); await drain();
        expect(manager.fixers('demo')[0].status).toBe('resolved');
        expect(manager.nowWorking().some(w => w.agent === 'Release fixer')).toBe(false);
    });

    it('starts nothing without the setting, while a culprit is still being narrowed down, or a third time for the same change', async () => {
        const file = join(dir, 'fixers');
        manager.submit({ project: 'demo', sha: commit('good') }); await drain();
        const bad = commit('bad');
        manager.submit({ project: 'demo', sha: bad }); await drain();
        expect(manager.fixers('demo')).toEqual([]);                           // no setting: off
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify(starter(file)));
        expect(manager.handOff(manager.job(1), { suspects: ['a', 'b'] })).toBe(null);
        const failed = manager.db.prepare("SELECT * FROM jobs WHERE status='failed'").get();
        expect(manager.handOff(failed, { culprit: bad })).toBeTruthy();
        manager.db.prepare("UPDATE fixers SET status='failed'").run();
        expect(manager.handOff(failed, { culprit: bad })).toBeTruthy();
        manager.db.prepare("UPDATE fixers SET status='failed'").run();
        expect(manager.handOff(failed, { culprit: bad })).toBe(null);       // two tries: a person decides
    });

    it('when the first agent is refused, the fallback starts instead', async () => {
        const file = join(dir, 'fixers');
        const setting = starter(file);
        setting.projects.demo.fixer = { start: node('process.exit(4)'), fallback: setting.projects.demo.fixer.start };
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify(setting));
        manager.submit({ project: 'demo', sha: commit('good') }); await drain();
        manager.submit({ project: 'demo', sha: commit('bad') }); await drain();
        await manager.notify();
        expect(started(file)).toHaveLength(1);
        expect(manager.fixers('demo')[0].status).toBe('started');
    });

    it('a fixer waiting for Noam\'s approval holds the place (no new terminal per failure); a refused one leaves nothing open', async () => {
        const closed = join(dir, 'closed');
        const refuse = (pane, words) => node(`console.log(JSON.stringify({childPaneId:${JSON.stringify(pane)}}));console.log(${JSON.stringify(words)});process.exit(1)`);
        const close = node(`require('fs').appendFileSync(${JSON.stringify(closed)}, process.argv[1]+'\\n')`).concat(['{pane}']);
        const waits = 'The new terminal did NOT start its task. It is waiting for Noam to review 3 unknown hooks.';
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify({ projects: { demo: { fixer: { start: refuse('pane-a', waits), fallback: refuse('pane-b', waits), close } } } }));
        const shut = () => existsSync(closed) ? readFileSync(closed, 'utf8').trim().split('\n') : [];
        manager.submit({ project: 'demo', sha: commit('good') }); await drain();
        manager.submit({ project: 'demo', sha: commit('bad') }); await drain();
        await manager.notify();
        expect(manager.fixers('demo').map(f => [f.status, JSON.parse(f.panes)])).toEqual([['waiting', ['pane-b']]]);
        expect(shut()).toEqual(['pane-a']);                                   // only one terminal stays, the one that will start
        expect(manager.nowWorking().find(w => w.agent === 'Release fixer').title).toBe('Waiting for your approval to start');
        // the next stopped release opens no second terminal
        manager.submit({ project: 'demo', sha: commit('bad', 'again') }); await drain();
        await manager.notify();
        expect(manager.fixers('demo')).toHaveLength(1);
        // the release moves again: the waiting terminal is closed, its task is no longer current
        manager.submit({ project: 'demo', sha: commit('fixed') }); await drain();
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(manager.fixers('demo')[0].status).toBe('resolved');
        expect(shut()).toEqual(['pane-a', 'pane-b']);
        // refused for another reason: whatever it opened is closed, and the place is free
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify({ projects: { demo: { fixer: { start: refuse('pane-c', 'usage limit reached'), close } } } }));
        manager.submit({ project: 'demo', sha: commit('bad', 'broken again') }); await drain();
        await manager.notify();
        expect(manager.fixers('demo')[0].status).toBe('failed');
        expect(shut()).toEqual(['pane-a', 'pane-b', 'pane-c']);
    });
});

describe('the plan follows the releases (Desk P-0145)', () => {
    const commit = (value, ...body) => {
        writeFileSync(join(repo, 'value'), value); git('add', '-f', '--', 'value');
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', value, ...body.flatMap(line => ['-m', line]));
        return git('rev-parse', 'HEAD');
    };
    const door = (file, fail = false) => node(`require('fs').appendFileSync(${JSON.stringify(file)}, process.argv.slice(1).join('|') + '\\n'); ${fail ? 'process.exit(3)' : ''}`);

    it('moves only the items a live change marks "Built:", once each, with the commit and run as the reason, then refreshes the plan table', async () => {
        const moves = join(dir, 'moves'), refreshes = join(dir, 'refreshes');
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify({ projects: { demo: { planBuilt: { built: [...door(moves), 'built', '{item}', '--why', '{why}'], refresh: door(refreshes) } } } }));
        commit('one', 'Half of it. Plan 13.2');
        const two = commit('two', 'Built: 13.5, 13.6', 'Plan 13.5');
        manager.submit({ project: 'demo', sha: two }); await drain();
        expect(manager.live('demo').sha).toBe(two);
        let lines = readFileSync(moves, 'utf8').trim().split('\n');
        expect(lines.map(line => line.split('|')[1])).toEqual(['13.5', '13.6']);       // 13.2 was only cited, never moved
        expect(lines[0]).toMatch(new RegExp(`--why\\|Live since .*change ${two.slice(0, 8)} says "Built: 13.5" and went live in release check run \\d+`));
        expect(readFileSync(refreshes, 'utf8').trim().split('\n')).toHaveLength(1);

        const three = commit('three', 'Built: 13.5 13.7');
        manager.submit({ project: 'demo', sha: three }); await drain();
        lines = readFileSync(moves, 'utf8').trim().split('\n');
        expect(lines.map(line => line.split('|')[1])).toEqual(['13.5', '13.6', '13.7']); // 13.5 already moved: not again
        expect(manager.planMarks('demo').map(mark => [mark.item, mark.result])).toEqual([['13.7', 'moved'], ['13.6', 'moved'], ['13.5', 'moved']]);
    });

    it('a failing plan door is recorded and never stops the release; no settings means nothing is run', async () => {
        const moves = join(dir, 'moves');
        const one = commit('one', 'Built: 2.1');
        manager.submit({ project: 'demo', sha: one }); await drain();
        expect(manager.live('demo').sha).toBe(one);
        expect(existsSync(moves)).toBe(false); expect(manager.planMarks('demo')).toEqual([]);
        writeFileSync(join(stateDir, 'view.json'), JSON.stringify({ projects: { demo: { planBuilt: { built: [...door(moves, true), '{item}'] } } } }));
        const two = commit('two', 'Built: 2.2');
        manager.submit({ project: 'demo', sha: two }); await drain();
        expect(manager.job(manager.live('demo').job).status).toBe('passed');
        expect(manager.live('demo').sha).toBe(two);
        expect(manager.planMarks('demo').map(mark => [mark.item, mark.result])).toEqual([['2.2', 'failed']]);
    });
});

describe('persistent exact-revision queue', () => {
    it('deduplicates, pins bytes despite moving HEAD and dirty checkout, persists the same receipt', async () => {
        const sha = save('good');
        const job = manager.submit({ project: 'demo', sha });
        expect(manager.submit({ project: 'demo', sha }).id).toBe(job.id);
        save('bad'); writeFileSync(join(repo, 'value'), 'dirty');
        await drain();
        expect(manager.job(job.id).status).toBe('passed');
        expect(readFileSync(join(manager.live('demo').snapshot, 'value'), 'utf8')).toBe('good');
        reopen(); expect(manager.live('demo').sha).toBe(sha);
        expect(readFileSync(join(repo, 'value'), 'utf8')).toBe('dirty');
    });

    it('rejects divergence and never lets late ancestor requests roll back the tip', async () => {
        const a = save('a'); const b = save('b');
        manager.submit({ project: 'demo', sha: b });
        expect(manager.submit({ project: 'demo', sha: a }).status).toBe('superseded');
        config.projects[0].branch = git('branch', '--show-current'); reopen();
        manager.submit({ project: 'demo', sha: b });
        git('checkout', '-qb', 'other', a); const c = save('c');
        expect(() => manager.submit({ project: 'demo', sha: c })).toThrow('not on the released line');
        await drain(); expect(manager.live('demo').sha).toBe(b);
    });

    it('quick-checks all submitted states, coalesces full builds and handles a non-app repair', async () => {
        const a = save('good'); const b = save('bad'); const c = save('good');
        const jobs = [a, b, c].map(sha => manager.submit({ project: 'demo', sha }));
        await drain();
        // the failed state is cleared by itself once the newer change passes the same checks (Noam 10.11)
        expect(jobs.map(j => manager.job(j.id).status)).toEqual(['superseded', 'fixed', 'passed']);
        expect(manager.job(jobs[1].id).attribution).toBe(`fixed later: ${c} passed the same quick checks`);
        expect(manager.job(jobs[1].id).error).toMatch(/^quick checks failed: value check/);   // what went wrong stays on record
        expect(manager.status().jobs.flatMap(j => j.phases).filter(p => p.phase === 'full')).toHaveLength(1);
        expect(manager.live('demo').sha).toBe(c);
    });

    it('does not let a failed quick admission block the earlier passing candidate', async () => {
        const a = save('good'); const first = manager.submit({ project: 'demo', sha: a });
        await manager.tick();
        const b = save('bad'); manager.submit({ project: 'demo', sha: b });
        await drain(); expect(manager.live('demo').sha).toBe(a);
        expect(manager.job(first.id).status).toBe('passed');
    });

    it('puts a fully tested version live even when a newer change arrived meanwhile, then the newer one (no starvation)', async () => {
        config.projects[0].full[0] = { name: 'slow', argv: ['/usr/bin/node', '-e', 'setTimeout(()=>{},250)'], timeoutSeconds: 3 }; reopen();
        const a = save('good'); const first = manager.submit({ project: 'demo', sha: a }); await manager.tick();
        const running = manager.tick();
        const b = save('new good'); manager.submit({ project: 'demo', sha: b });
        await running; expect(manager.job(first.id).status).toBe('passed'); expect(manager.live('demo').sha).toBe(a);
        await drain(); expect(manager.live('demo').sha).toBe(b);
    });

    it('keeps a prior receipt on full failure and retains all failures and a notice outbox', async () => {
        const a = save('good'); manager.submit({ project: 'demo', sha: a }); await drain();
        config.projects[0].full = [1, 2].map(n => ({ name: `failed ${n}`, argv: ['/usr/bin/node', '-e', 'process.exit(4)'], timeoutSeconds: 2 })); reopen();
        const b = save('new'); const job = manager.submit({ project: 'demo', sha: b, terminal: 'terminal-1234567890' }); await drain();
        expect(manager.live('demo').sha).toBe(a);
        expect(manager.job(job.id).error).toContain('failed 1'); expect(manager.job(job.id).error).toContain('failed 2');
        expect(manager.status().jobs[0].notification.status).toBe('pending');
        expect(manager.job(job.id).attribution).toContain('candidate only');
    });

    it('records a bounded isolated flaky retry, while unlisted checks never retry', async () => {
        config.projects[0].quick = [{ name: 'browser', retryAlone: true, timeoutSeconds: 2, argv: ['/usr/bin/node', '-e',
            "const f=require('fs'),p=require('path').join(process.env.HOME,'once');if(!f.existsSync(p)){f.writeFileSync(p,'1');process.exit(2)}"] }]; reopen();
        const sha = save('good'); manager.submit({ project: 'demo', sha }); await drain();
        expect(manager.status().jobs[0].flaky).toEqual(['quick: browser']);
        expect(manager.status().jobs[0].phases.map(p => p.result)).toEqual(['exit:2', 'passed', 'passed']);
    });

    it('fails closed when checks modify tracked code, or tracked links/credentials are present', async () => {
        config.projects[0].full = [{ name: 'mutator', argv: ['/usr/bin/node', '-e', "require('fs').writeFileSync('value','changed')"], timeoutSeconds: 2 }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha }); await drain();
        expect(manager.job(job.id).error).toContain('source changed'); expect(manager.live('demo')).toBeNull();
        const secret = save('placeholder', '.env'); const rejected = manager.submit({ project: 'demo', sha: secret }); await drain();
        expect(manager.job(rejected.id).error).toContain('credential');
        expect(existsSync(join(stateDir, 'demo/runs', String(rejected.id), 'source/.env'))).toBe(false);
    });

    it('starts interrupted checks again by itself, but never repeats an interrupted go-live without a person', async () => {
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha, terminal: T1 });
        manager.db.prepare("UPDATE jobs SET status='building' WHERE id=?").run(job.id);
        reopen(); manager.recover();
        expect(manager.job(job.id).status).toBe('interrupted');
        const again = manager.latestChange('demo', sha, job.policy); expect(again.attempt).toBe(2); expect(again.status).toBe('pending');
        expect(() => manager.retry(job.id)).toThrow('newest attempt');
        manager.db.prepare("UPDATE jobs SET status='deploying' WHERE id=?").run(again.id);
        reopen(); manager.recover();
        expect(manager.job(again.id).status).toBe('interrupted'); expect(manager.latestChange('demo', sha, job.policy).id).toBe(again.id);
        expect(manager.inbox(T1).at(-1).message).toContain('Stopped while going live');
        const retry = manager.retry(again.id); await drain(); expect(manager.job(retry.id).status).toBe('passed');
    });

    it('gives up after three interruptions instead of looping, and says so', () => {
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha, terminal: T1 });
        for (let i = 0; i < 3; i++) {
            const current = manager.latestChange('demo', sha, job.policy);
            manager.db.prepare("UPDATE jobs SET status='checking' WHERE id=?").run(current.id); manager.recover();
        }
        expect(manager.latestChange('demo', sha, job.policy).attempt).toBe(3);
        expect(manager.inbox(T1).at(-1).message).toContain('interrupted three times');
    });

    it('reconciles a durable promotion receipt after a crash before the DB commit', async () => {
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha }); await drain();
        manager.db.prepare("UPDATE jobs SET status='building', finished_at=NULL WHERE id=?").run(job.id);
        reopen(); manager.recover(); expect(manager.job(job.id).status).toBe('passed'); expect(manager.live('demo').sha).toBe(sha);
    });

    it('uses full quick coverage for unknown changes and reviewed impact coverage otherwise', () => {
        save('good'); const sha = save('docs', 'readme.md');
        const project = manager.projects.get('demo');
        project.quick.push({ name: 'other', argv: ['true'], timeoutSeconds: 1 });
        project.impact = [{ prefix: 'value', checks: ['value check'] }];
        expect(manager.selectQuick(project, { sha })).toHaveLength(2);
        project.impact.push({ prefix: 'readme.md', checks: ['other'] });
        expect(manager.selectQuick(project, { sha }).map(c => c.name)).toEqual(['other']);
    });

    it('two real worker processes run one set of commands and never overlap', async () => {
        const marker = join(dir, 'running');
        const argv = ['/usr/bin/node', '-e', `const f=require('fs');const fd=f.openSync(${JSON.stringify(marker)},'wx');setTimeout(()=>{f.closeSync(fd);f.unlinkSync(${JSON.stringify(marker)})},200)`];
        config.projects[0].quick = [{ name: 'exclusive', argv, timeoutSeconds: 3 }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha });
        const a = worker(), b = worker(); const codes = await Promise.all([a.done, b.done]);
        expect(codes.sort()).toEqual([0, 1]); expect(manager.job(job.id).status).toBe('passed');
        expect(manager.status().jobs[0].phases).toHaveLength(2);
    });

    it('deduplicates concurrent CLI submitters using the shared durable database', async () => {
        const sha = save('good');
        const requests = [1, 2, 3].map(() => new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [join(root, 'bin/watchpost-build'), 'submit', 'demo', sha], {
                env: { ...process.env, WATCHPOST_BUILD_STATE: stateDir }, stdio: ['ignore', 'pipe', 'pipe'] });
            children.push(child);
            let stdout = '', stderr = '';
            child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
            child.once('error', reject); child.once('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
        }));
        const jobs = await Promise.all(requests);
        expect(new Set(jobs.map(job => job.id)).size).toBe(1);
        expect(manager.status().jobs).toHaveLength(1);
    });

    it('fails queued work closed after a policy change instead of reusing old checks', async () => {
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha }); await manager.tick();
        config.projects[0].policyVersion = 'new test policy'; reopen(); await drain();
        expect(manager.job(job.id).error).toContain('policy changed'); expect(manager.live('demo')).toBeNull();
        const replacement = manager.submit({ project: 'demo', sha }); await drain();
        expect(manager.job(replacement.id).status).toBe('passed');
    });

    it('an independent timeout frees an orphan check after its worker is killed', async () => {
        config.projects[0].quick = [{ name: 'hang', argv: ['/usr/bin/node', '-e', 'setInterval(()=>{},1000)'], timeoutSeconds: 1 }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha });
        const first = worker();
        await until(() => manager.job(job.id).phase === 'quick: hang');
        await new Promise(r => setTimeout(r, 100)); first.child.kill('SIGKILL'); await first.done;
        const replacement = worker(); expect(await replacement.done).toBe(0);
        expect(manager.job(job.id).status).toBe('interrupted'); expect(manager.live('demo')).toBeNull();
    });

    // ---- the classes of failure measured on 10.11 in Freelance Desk -------------------------------------------

    it('tells a later terminal that an earlier change broke the checks, and names that change and its terminal', async () => {
        const a = save('good'); manager.submit({ project: 'demo', sha: a }); await drain();
        const b = save('bad'); const broke = manager.submit({ project: 'demo', sha: b, terminal: T1 });
        const c = save('unrelated', 'other'); const blocked = manager.submit({ project: 'demo', sha: c, terminal: T2 });
        await drain();
        expect(manager.job(broke.id).attribution).toContain(`first failing change: ${b}`);
        expect(manager.job(blocked.id).attribution).toBe(`broken earlier by ${b}; not caused by this change`);
        expect(manager.inbox(T1).map(m => m.message).join()).toContain('your change');
        expect(manager.inbox(T1)).toHaveLength(1);
        const told = manager.inbox(T2)[0].message;
        expect(told).toContain('not by your change'); expect(told).toContain(b.slice(0, 8)); expect(told).toContain(T1);
        expect(manager.live('demo').sha).toBe(a);
    });

    it('finds the breaking change among several untested ones by bisecting, and tells its terminal', async () => {
        config.projects[0].quick = [pass('fast')]; reopen();
        const a = save('good'); manager.submit({ project: 'demo', sha: a }); await drain();
        const b = save('x', 'one'); const c = save('bad'); const d = save('y', 'two'); const e = save('z', 'three');
        manager.submit({ project: 'demo', sha: b, terminal: T2 }); const culprit = manager.submit({ project: 'demo', sha: c, terminal: T1 });
        manager.submit({ project: 'demo', sha: d, terminal: T2 }); const newest = manager.submit({ project: 'demo', sha: e, terminal: T2 });
        for (let i = 0; i < 4; i++) await manager.quickStep();
        await manager.fullStep();
        expect(manager.job(newest.id).status).toBe('failed'); expect(manager.job(newest.id).attribution).toContain('one of 4 changes');
        expect(manager.job(culprit.id).status).toBe('superseded');
        await drain();
        expect(manager.job(newest.id).attribution).toBe(`broken earlier by ${c}; not caused by this change`);
        expect(manager.inbox(T1).map(m => m.message).join()).toContain('is blocking every later release');
        expect(manager.inbox(T2).some(m => m.kind === 'found' && m.message.includes(c.slice(0, 8)))).toBe(true);
        const helpers = manager.status().jobs.filter(j => j.kind === 'bisect');
        expect(helpers.length).toBeGreaterThanOrEqual(1); expect(helpers.length).toBeLessThanOrEqual(3);
        expect(manager.live('demo').sha).toBe(a);
        expect(manager.submit({ project: 'demo', sha: c }).id).toBe(culprit.id);
    });

    it('while the release is red, a waiting fix runs right after one culprit search, never behind all of them', async () => {
        config.projects[0].quick = [pass('fast')]; reopen();
        const a = save('good'); manager.submit({ project: 'demo', sha: a }); await drain();
        save('x', 'one'); save('bad'); const d = save('y', 'two');
        manager.submit({ project: 'demo', sha: d }); await manager.quickStep(); await manager.fullStep();
        const fix = save('good'); const repaired = manager.submit({ project: 'demo', sha: fix }); await manager.quickStep();
        await manager.fullStep();                                   // the search's turn: a change ran last
        expect(manager.db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind='bisect' AND finished_at IS NOT NULL").get().n).toBe(1);
        await manager.fullStep();                                   // then the fix
        expect(manager.job(repaired.id).status).toBe('passed'); expect(manager.live('demo').sha).toBe(fix);
    });

    it('names the failing tests of every red check in one run, not one per run', async () => {
        const noisy = (name, test) => ({ name, timeoutSeconds: 5, argv: node(`console.log('FAIL: ${test} (pkg.mod.Case.${test})\\nFAIL: other (pkg.mod.Case.other)');process.exit(1)`) });
        config.projects[0].quick = [noisy('suite one', 'test_a'), noisy('suite two', 'test_b'),
            { name: 'custom', timeoutSeconds: 5, failurePattern: '^BROKEN (\\S+)', argv: node("console.log('BROKEN widget');process.exit(1)") }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha, terminal: T1 }); await drain();
        const error = manager.job(job.id).error;
        for (const name of ['pkg.mod.Case.test_a', 'pkg.mod.Case.test_b', 'pkg.mod.Case.other', 'widget']) expect(error).toContain(name);
        expect(manager.inbox(T1)[0].message).toContain('pkg.mod.Case.test_a');
    });

    it('accepts a rewritten (amended) released line instead of refusing every later change', async () => {
        const a = save('good'); const b = save('second', 'two');
        const old = manager.submit({ project: 'demo', sha: b }); await manager.quickStep();
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '-m', 'second, reworded'); const amended = git('rev-parse', 'HEAD');
        const fresh = manager.submit({ project: 'demo', sha: amended });
        expect(manager.job(old.id).status).toBe('superseded');
        await drain(); expect(manager.job(fresh.id).status).toBe('passed'); expect(manager.live('demo').sha).toBe(amended);
        expect(a).not.toBe(amended);
    });

    it('does not put a version live whose history was rewritten while it was being tested', async () => {
        config.projects[0].full[0] = { name: 'slow', argv: node('setTimeout(()=>{},250)'), timeoutSeconds: 3 }; reopen();
        save('good'); const b = save('second', 'two'); const old = manager.submit({ project: 'demo', sha: b }); await manager.quickStep();
        const running = manager.fullStep();
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '-m', 'reworded'); const amended = git('rev-parse', 'HEAD');
        manager.submit({ project: 'demo', sha: amended }); await running;
        expect(manager.job(old.id).status).toBe('superseded'); expect(manager.live('demo')).toBeNull();
        await drain(); expect(manager.live('demo').sha).toBe(amended);
    });

    it('goes live through the project release step, only when the app changed, and keeps the old version when that step fails', async () => {
        const marker = join(dir, 'deploys');
        const deploy = { name: 'release', timeoutSeconds: 5, argv: node(`const f=require('fs');if(f.existsSync('fail-deploy'))process.exit(3);f.appendFileSync(${JSON.stringify(marker)},process.env.WATCHPOST_BUILD_SHA+'\\n')`) };
        config.projects[0] = { ...config.projects[0], quick: [pass('fast')], full: [pass('all')], mode: 'release', deploy: [deploy], restartWhen: ['app/'], restartUnless: ['app/tests/'] }; reopen();
        mkdirSync(join(repo, 'app/tests'), { recursive: true });
        const a = save('one', 'app/main'); manager.submit({ project: 'demo', sha: a }); await drain();
        const b = save('docs', 'readme'); const docs = manager.submit({ project: 'demo', sha: b }); await drain();
        const c = save('t', 'app/tests/t'); manager.submit({ project: 'demo', sha: c }); await drain();
        expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual([a]);
        expect(manager.job(docs.id).status).toBe('passed'); expect(manager.job(docs.id).deployed).toBe(0);
        expect(manager.live('demo').sha).toBe(c); expect(manager.live('demo').deployedSha).toBe(a);
        const d = save('two', 'app/main'); manager.submit({ project: 'demo', sha: d }); await drain();
        expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual([a, d]);
        const e = save('x', 'fail-deploy'); save('three', 'app/main'); const f = git('rev-parse', 'HEAD');
        const failed = manager.submit({ project: 'demo', sha: f, terminal: T1 }); await drain();
        expect(manager.job(failed.id).status).toBe('failed'); expect(manager.job(failed.id).error).toContain('going live failed');
        expect(manager.live('demo').sha).toBe(d); expect(manager.inbox(T1)[0].message).toContain('did not go live');
        expect(e).not.toBe(f);
    });

    it('a project that releases only with approval goes live only for an approved version, once', async () => {
        const marker = join(dir, 'deploys');
        const deploy = { name: 'release', timeoutSeconds: 5, argv: node(`require('fs').appendFileSync(${JSON.stringify(marker)},process.env.WATCHPOST_BUILD_SHA+'\\n')`) };
        config.projects[0] = { ...config.projects[0], quick: [pass('fast')], full: [pass('all')], mode: 'release', deploy: [deploy], releaseOnlyWithApproval: true }; reopen();
        const a = save('one'); const first = manager.submit({ project: 'demo', sha: a }); await drain();
        expect(existsSync(marker)).toBe(false);
        expect(manager.job(first.id).status).toBe('failed');
        expect(manager.job(first.id).error).toContain('only through an approved task');
        expect(() => manager.approveRelease({ project: 'demo', sha: a, ownerApproved: '' })).toThrow();
        const b = save('two');
        manager.approveRelease({ project: 'demo', sha: b, ownerApproved: 'cmsg_test_approval' });
        manager.submit({ project: 'demo', sha: b }); await drain();
        expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual([b]);
        expect(manager.db.prepare('SELECT COUNT(*) n FROM release_approvals WHERE used_at IS NULL').get().n).toBe(0);
    });

    it('refuses a sandbox that could touch a real app and a release project with no release step', () => {
        const base = config.projects[0];
        for (const bad of [{ ...base, deploy: [pass('go')] }, { ...base, mode: 'release' }, { ...base, quick: [{ ...pass('q'), host: true }] }, { ...base, mode: 'live' }]) {
            writeFileSync(join(stateDir, 'bad.json'), JSON.stringify({ projects: [bad] }));
            expect(() => new BuildManager({ stateDir: join(dir, 'other-state'), configPath: join(stateDir, 'bad.json') })).toThrow('Invalid project configuration');
        }
    });

    it('keeps every message in an inbox the terminal can read itself, whether or not the push arrived', async () => {
        const sha = save('bad'); manager.submit({ project: 'demo', sha, terminal: T1 }); await drain();
        for (let i = 0; i < 3; i++) await manager.notify();
        expect(manager.status().jobs[0].notification.status).toBe('failed');
        expect(manager.inbox(T1)).toHaveLength(1);
        expect(manager.inbox(T1, { ack: true })).toHaveLength(1); expect(manager.inbox(T1)).toHaveLength(0);
        expect(() => manager.inbox('someone')).toThrow('valid terminal');
    });

    it('answers a newly saved change quickly while a long complete run is still going', async () => {
        config.projects[0].full = [{ name: 'slow', argv: node('setTimeout(()=>{},2500)'), timeoutSeconds: 10 }]; reopen();
        const a = save('good'); const first = manager.submit({ project: 'demo', sha: a });
        worker('--serve');
        await until(() => manager.job(first.id).status === 'building');
        const b = save('bad'); const second = manager.submit({ project: 'demo', sha: b });
        await until(() => manager.job(second.id).status === 'failed');
        expect(manager.job(first.id).status).toBe('building');
        await until(() => manager.job(first.id).status === 'passed'); expect(manager.live('demo').sha).toBe(a);
    }, 15000);

    it('removes old private copies but keeps the live one, the newest ones and every log', async () => {
        const shas = []; for (let i = 0; i < 7; i++) { shas.push(save(`v${i}`)); manager.submit({ project: 'demo', sha: shas[i] }); await drain(); }
        const kept = [1, 2, 3, 4, 5, 6, 7].filter(id => existsSync(join(stateDir, 'demo/runs', String(id), 'source')));
        expect(kept).toEqual([5, 6, 7]);
        expect(existsSync(manager.live('demo').snapshot)).toBe(true);
        expect(existsSync(join(stateDir, 'demo/runs/1/manifest.json'))).toBe(true);
    });

    it('gives each check only the settings its own project entry names, with a private folder of its own', async () => {
        const out = join(dir, 'seen');
        config.projects[0].quick = [{ name: 'env', timeoutSeconds: 5, env: { MY_SETTING: 'x', MY_DIR: '$PRIVATE/data' },
            argv: node(`require('fs').writeFileSync(${JSON.stringify(out)},JSON.stringify([process.env.MY_SETTING,process.env.MY_DIR,process.env.HOME,process.env.FD_DATA_DIR||null]))`) }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha }); await manager.quickStep();
        const [setting, folder, home, leaked] = JSON.parse(readFileSync(out, 'utf8'));
        expect(setting).toBe('x'); expect(folder).toBe(join(stateDir, 'demo/runs', String(job.id), 'private/data'));
        expect(home).toBe(join(stateDir, 'demo/runs', String(job.id), 'private')); expect(leaked).toBeNull();
        writeFileSync(join(stateDir, 'bad.json'), JSON.stringify({ projects: [{ ...config.projects[0], quick: [{ ...pass('q'), env: { 'bad name': 'x' } }] }] }));
        expect(() => new BuildManager({ stateDir: join(dir, 'other-state'), configPath: join(stateDir, 'bad.json') })).toThrow('Invalid project configuration');
    });

    it('watch-only: notices the newest saved change by itself, once, and skips what was saved in between', async () => {
        config.projects[0].watch = true; reopen();
        save('good'); const b = save('second', 'two');
        expect(manager.watch().map(j => j.sha)).toEqual([b]); expect(manager.watch()).toEqual([]);
        await drain(); expect(manager.live('demo').sha).toBe(b);
        const c = save('bad'); manager.watch(); await drain();
        expect(manager.status().jobs[0].attribution).toContain(`first failing change: ${c}`); expect(manager.watch()).toEqual([]);
        expect(manager.live('demo').sha).toBe(b);
    });

    it('the private copy is its own repository of exactly the saved files, so checks that ask Git get the right answer', async () => {
        const out = join(dir, 'tracked');
        config.projects[0].quick = [{ name: 'tracked', timeoutSeconds: 5,
            argv: ['/bin/sh', '-c', `git ls-files > ${out} && git status --porcelain >> ${out}`] }]; reopen();
        save('good'); writeFileSync(join(repo, 'unsaved'), 'x'); const sha = save('more', 'two');
        const job = manager.submit({ project: 'demo', sha }); await manager.quickStep();
        expect(manager.job(job.id).status).toBe('queued'); expect(readFileSync(out, 'utf8')).toBe('two\nvalue\n');
    });

    it('a check that answers "busy, try later" fails fast with its reason, is not tried again here (only the factory retries) and is never counted as a broken change', async () => {
        const once = join(dir, 'busy-once');
        config.projects[0].full = [{ name: 'suite', laterExit: [75], retryAlone: true, timeoutSeconds: 5,
            argv: node(`const f=require('fs');if(!f.existsSync(${JSON.stringify(once)})){f.writeFileSync(${JSON.stringify(once)},'1');process.exit(75)}`) }]; reopen();
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha, terminal: T1 }); await drain();
        expect(manager.job(job.id).status).toBe('interrupted'); expect(manager.job(job.id).error).toContain('busy');
        expect(manager.status().jobs.find(j => j.id === job.id).phases.filter(p => p.phase === 'full').map(p => p.result)).toEqual(['busy']);
        expect(manager.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project='demo'").get().n).toBe(1);   // no second try here
        const notes = manager.db.prepare('SELECT message FROM outbox').all().map(n => n.message);
        expect(notes).toHaveLength(1); expect(notes[0]).toContain('only the factory retries'); expect(notes[0]).not.toContain('broke');
        // Retried by hand (or by the factory) once the project is free, it passes: the change was never at fault.
        manager.retry(job.id); await drain();
        expect(manager.latestChange('demo', sha, job.policy).status).toBe('passed'); expect(manager.live('demo').sha).toBe(sha);
    });

    it('a release step that answers "try later" stops at once (no retry here), stays not live and tells the terminal', async () => {
        const deploy = { name: 'release', laterExit: [1], timeoutSeconds: 5, argv: node('process.exit(1)') };
        config.projects[0] = { ...config.projects[0], quick: [pass('fast')], full: [pass('all')], mode: 'release', deploy: [deploy] }; reopen();
        const sha = save('good'); manager.submit({ project: 'demo', sha, terminal: T1 }); await drain();
        const tries = manager.db.prepare("SELECT status FROM jobs WHERE project='demo' ORDER BY id").all();
        expect(tries.map(t => t.status)).toEqual(['interrupted']);
        expect(manager.live('demo')).toBeNull();
        const notes = manager.db.prepare('SELECT message FROM outbox').all();
        expect(notes).toHaveLength(1); expect(notes[0].message).toContain('busy'); expect(notes[0].message).not.toContain('broke');
        writeFileSync(join(dir, 'bad.json'), JSON.stringify({ projects: [{ ...config.projects[0], deploy: [{ ...deploy, laterExit: ['1'] }] }] }));
        expect(() => new BuildManager({ stateDir: join(dir, 'other'), configPath: join(dir, 'bad.json') })).toThrow('Invalid project configuration');
    });

    it('keeps the agent name and short title a change was submitted with, adds them to a change already seen, refuses markup', async () => {
        const sha = save('good'); const seen = manager.submit({ project: 'demo', sha });
        const named = manager.submit({ project: 'demo', sha, agent: ' Desk day plan agent ', title: 'Day plan at any hour' });
        expect(named.id).toBe(seen.id); expect([named.agent, named.title]).toEqual(['Desk day plan agent', 'Day plan at any hour']);
        expect(manager.submit({ project: 'demo', sha, agent: 'Someone else' }).agent).toBe('Desk day plan agent');
        manager.db.prepare("UPDATE jobs SET status='building' WHERE id=?").run(seen.id); reopen(); manager.recover();
        expect(manager.latestChange('demo', sha, seen.policy)).toMatchObject({ attempt: 2, agent: 'Desk day plan agent', title: 'Day plan at any hour' });
        expect(() => manager.submit({ project: 'demo', sha: save('next'), agent: '<b>x</b>' })).toThrow('plain text');
        expect(() => manager.submit({ project: 'demo', sha: save('more'), title: 'x'.repeat(61) })).toThrow('plain text');
    });

    it('names the failing tests of the Desk retry line and of pytest, and never the word "again:"', () => {
        const log = join(dir, 'log');
        writeFileSync(log, 'FAILED again: desk.tests.A.test_one\nFAILED tests/test_b.py::test_two - boom\n');
        expect(manager.failures(log)).toEqual(['desk.tests.A.test_one', 'tests/test_b.py::test_two']);
    });

    it('gives the worker a unit of its own under systemd, so restarting the dashboard never kills a running test', () => {
        const plain = manager.workerCommand({});
        expect(plain[0]).toBe('flock'); expect(plain.join(' ')).toContain('scripts/build-manager-worker.js');
        const unit = manager.workerCommand({ INVOCATION_ID: 'abc', PATH: '/usr/bin' });
        expect(unit.slice(0, 5)).toEqual(['systemd-run', '--user', '--quiet', '--collect', '--unit=watchpost-build-worker']);
        expect(unit).toContain('--setenv=PATH=/usr/bin'); expect(unit.slice(-plain.length)).toEqual(plain);
        expect(manager.workerCommand({ INVOCATION_ID: 'abc', WATCHPOST_BUILD_WORKER_INLINE: '1' })).toEqual(plain);
    });

    it('shows what an agent says it is working on until its change is saved, it takes it back, or two quiet hours pass', async () => {
        const row = manager.working({ project: 'demo', agent: ' Desk goal agent ', title: 'Quick messages, one answer', plan: '8.131' });
        expect(row).toMatchObject({ project: 'demo', agent: 'Desk goal agent', title: 'Quick messages, one answer', plan: '8.131' });
        manager.working({ project: 'demo', agent: 'Desk goal agent', title: 'Quick messages, one answer' });
        expect(manager.status().working.map(w => [w.agent, w.title, w.started_at === row.started_at])).toEqual([['Desk goal agent', 'Quick messages, one answer', true]]);
        manager.working({ project: 'demo', agent: 'Second agent', title: 'Other work' });
        writeFileSync(join(repo, 'value'), 'good'); git('add', '-f', '--', 'value');
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'A change.\n\nAgent: Desk goal agent\nTitle: Quick messages');
        manager.submit({ project: 'demo', sha: git('rev-parse', 'HEAD') });
        expect(manager.status().working.map(w => w.agent)).toEqual(['Second agent']);
        expect(manager.working({ project: 'demo', agent: 'Second agent', done: true })).toMatchObject({ working: false });
        manager.working({ project: 'demo', agent: 'Old agent', title: 'Forgotten' });
        manager.db.prepare('UPDATE working SET seen_at=?').run(new Date(Date.now() - 3 * 3600 * 1000).toISOString());
        expect(manager.status().working).toEqual([]);
        for (const bad of [{ project: 'nope', agent: 'A', title: 'T' }, { project: 'demo', agent: '', title: 'T' }, { project: 'demo', agent: 'A', title: '' },
            { project: 'demo', agent: 'A', title: '<b>T</b>' }, { project: 'demo', agent: 'A', title: 'T', plan: 'eight' }]) expect(() => manager.working(bad)).toThrow();
    });

    it('bases the quick-check choice on everything saved since the last submitted state', () => {
        const project = manager.projects.get('demo');
        project.quick.push(pass('other')); project.impact = [{ prefix: 'value', checks: ['value check'] }, { prefix: 'readme', checks: ['other'] }];
        const a = save('good'); save('changed'); const c = save('docs', 'readme');
        expect(manager.selectQuick(project, { sha: c }).map(x => x.name)).toEqual(['other']);
        expect(manager.selectQuick(project, { sha: c, base: a }).map(x => x.name)).toEqual(['value check', 'other']);
    });
});
