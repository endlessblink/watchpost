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
    manager = new BuildManager({ stateDir });
}
async function drain() { while (await manager.tick()) {} }
function worker() {
    const child = spawn('flock', ['--no-fork', '--nonblock', join(stateDir, 'worker.lock'), process.execPath,
        join(root, 'scripts/build-manager-worker.js'), stateDir, join(stateDir, 'projects.json'), '--drain'], { stdio: 'pipe' });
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
        git('checkout', '-qb', 'other', a); const c = save('c');
        expect(() => manager.submit({ project: 'demo', sha: c })).toThrow('Unrelated history');
        await drain(); expect(manager.live('demo').sha).toBe(b);
    });

    it('quick-checks all submitted states, coalesces full builds and handles a non-app repair', async () => {
        const a = save('good'); const b = save('bad'); const c = save('good');
        const jobs = [a, b, c].map(sha => manager.submit({ project: 'demo', sha }));
        await drain();
        expect(jobs.map(j => manager.job(j.id).status)).toEqual(['superseded', 'failed', 'passed']);
        expect(manager.job(jobs[1].id).attribution).toContain('first failing change:');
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

    it('does not promote a running version when a newer candidate arrives', async () => {
        config.projects[0].full[0] = { name: 'slow', argv: ['/usr/bin/node', '-e', 'setTimeout(()=>{},250)'], timeoutSeconds: 3 }; reopen();
        const a = save('good'); const first = manager.submit({ project: 'demo', sha: a }); await manager.tick();
        const running = manager.tick();
        const b = save('new good'); manager.submit({ project: 'demo', sha: b });
        await running; expect(manager.job(first.id).status).toBe('superseded'); expect(manager.live('demo')).toBeNull();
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

    it('recovers interrupted work without automatic replay and allows an explicit new attempt', async () => {
        const sha = save('good'); const job = manager.submit({ project: 'demo', sha });
        manager.db.prepare("UPDATE jobs SET status='building' WHERE id=?").run(job.id);
        reopen(); manager.recover();
        expect(manager.job(job.id).status).toBe('interrupted');
        const retry = manager.retry(job.id); expect(retry.attempt).toBe(2); expect(retry.id).not.toBe(job.id);
        expect(() => manager.retry(job.id)).toThrow('newest attempt');
        await drain(); expect(manager.job(retry.id).status).toBe('passed');
        expect(manager.job(job.id).status).toBe('interrupted');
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
});
