// Agent set-up for reliable claiming (Noam 15.12.2026): "only Assembly Line merges" — a pre-push guard refuses a push
// to main/master; the shared claiming rules sit in each repo's AGENTS.md and CLAUDE.md; a working session's leases are
// renewed by its own hook, so a lease lives as long as the session works.
import { describe, it, expect, afterAll } from 'vitest';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const f = require('./claims-fixture');

const SETUP = path.join(f.REPO, 'bin', 'wp-agent-setup');
const HOOK = path.join(f.REPO, 'bin', 'wp-task-hook');
const RULES = fs.readFileSync(path.join(f.REPO, 'docs', 'agent-rules', 'claiming.md'), 'utf8');
const AGENT = { ...process.env, CLAUDECODE: '1' };
const NOT_AGENT = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|WP_AGENT_ID|CODEX_)/.test(k)));
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', env: AGENT });
const setup = (...a) => spawnSync('bash', [SETUP, ...a], { encoding: 'utf8' });

function repoWithRemote() {
    const dir = f.tmp('wp-setup-');
    git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    git(dir, 'clone', '-q', path.join(dir, 'origin.git'), 'work');
    const work = path.join(dir, 'work');
    fs.writeFileSync(path.join(work, 'a.txt'), 'a');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'first');
    expect(git(work, 'push', '-q', 'origin', 'HEAD:main').status).toBe(0);
    return work;
}

function change(work, name) {
    fs.writeFileSync(path.join(work, name), name);
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', name);
}

describe('pre-push guard', () => {
    it('refuses an agent\'s push to main, lets a branch through; Assembly Line and Noam may push', () => {
        const work = repoWithRemote();
        expect(setup('hook', work).status).toBe(0);
        change(work, 'b.txt');
        const main = git(work, 'push', 'origin', 'HEAD:main');
        expect(main.status).not.toBe(0);
        expect(main.stderr).toMatch(/merged only by Assembly Line/);
        expect(git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/task/T-1-g1').status).toBe(0);
        const al = spawnSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, encoding: 'utf8', env: { ...AGENT, WP_MAIN_PUSH: 'assembly-line' } });
        expect(al.status).toBe(0);
        change(work, 'c.txt');  // Noam's own push (no agent) is not the guard's business
        expect(spawnSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, encoding: 'utf8', env: NOT_AGENT }).status).toBe(0);
        change(work, 'd.txt');  // a Codex session is an agent too
        expect(spawnSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: work, encoding: 'utf8', env: { ...NOT_AGENT, CODEX_SANDBOX: 'linux' } }).status).not.toBe(0);
    });

    it('keeps an existing pre-push hook running first, and installing twice changes nothing', () => {
        const work = repoWithRemote();
        const hooks = path.join(work, '.git', 'hooks');
        fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho mine >&2\nexit 1\n', { mode: 0o755 });
        expect(setup('hook', work).status).toBe(0);
        expect(setup('hook', work).status).toBe(0);
        expect(fs.readFileSync(path.join(hooks, 'pre-push.local'), 'utf8')).toMatch(/echo mine/);
        const r = git(work, 'push', 'origin', 'HEAD:refs/heads/side');
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/mine/);
    });
});

describe('shared rules in AGENTS.md and CLAUDE.md', () => {
    it('adds the block once, keeps the file\'s own text, and replaces an old block in place', () => {
        const work = repoWithRemote();
        fs.writeFileSync(path.join(work, 'AGENTS.md'), '# Own rules\n\nKeep this.\n');
        expect(setup('check', work).status).toBe(1);
        expect(setup('rules', work).status).toBe(0);
        expect(setup('rules', work).status).toBe(0);
        const agents = fs.readFileSync(path.join(work, 'AGENTS.md'), 'utf8');
        expect(agents.startsWith('# Own rules\n\nKeep this.\n')).toBe(true);
        expect(agents.split('watchpost-claiming:start').length).toBe(2);
        expect(fs.readFileSync(path.join(work, 'CLAUDE.md'), 'utf8')).toContain('wp-task next');
        const old = agents.replace('Never merge', 'Merge freely');
        fs.writeFileSync(path.join(work, 'AGENTS.md'), old + '\nAfter.\n');
        expect(setup('rules', work).status).toBe(0);
        const fixed = fs.readFileSync(path.join(work, 'AGENTS.md'), 'utf8');
        expect(fixed).not.toContain('Merge freely');
        expect(fixed.trimEnd().endsWith('After.')).toBe(true);
        expect(setup('hook', work).status).toBe(0);
        expect(setup('check', work).status).toBe(0);
    });

    it('the rules name every step an agent needs', () => {
        for (const must of ['wp-task next', 'wp-task touch', 'Watchpost: <project>#<ID> gen <n>', 'Never merge', 'wp-task release'])
            expect(RULES).toContain(must);
    });
});

describe('a working session renews its own leases', () => {
    let api;
    afterAll(async () => { if (api) await api.close(); });

    it('the hook renews what the session holds, at most once per interval', async () => {
        const root = f.dbProject(3);
        api = await f.startApi(root);
        const home = f.tmp('wp-home-');
        const me = 'claude:hook-0001-test';
        const got = await f.wpTask(api.url, ['next', '--project', root, '--agent', me], { WP_TASK_HOME: home });
        expect(got.code, JSON.stringify(got)).toBe(0);
        const seen = () => (f.holdersOf(root).find(h => h.holder === me) || {}).seen_at;
        const before = seen();
        expect(before).toBeTruthy();
        await new Promise(r => setTimeout(r, 1100));
        const env = { ...process.env, CLAUDE_CODE_SESSION_ID: 'hook-0001-test', WP_AGENT_ID: '', WP_TASK_HOME: home,
            WATCHPOST_URL: api.url, WATCHPOST_WRITE_KEY: 'test', WP_TOUCH_EVERY: '600' };
        expect((await f.run('bash', [HOOK, 'touch'], env)).code).toBe(0);
        let after = before;
        for (let i = 0; i < 50 && after === before; i++) { await new Promise(r => setTimeout(r, 100)); after = seen(); }
        expect(after).not.toBe(before);
        // within the interval: no second call
        await new Promise(r => setTimeout(r, 1100));
        await f.run('bash', [HOOK, 'touch'], env);
        await new Promise(r => setTimeout(r, 1500));
        expect(seen()).toBe(after);
    });

    // BUG-1722: under load the hook's 1-second limit cut it off after Watchpost had applied the renewal but before it
    // noted the time, so the next prompt renewed again (Assembly Line check on PR 38, 19.12.2026). A renewal cut off
    // mid-way still counts for its interval.
    it('a renewal cut off by the time limit is not sent again within the interval', async () => {
        const root = f.dbProject(3);
        const api2 = await f.startApi(root);
        const hang = require('http').createServer(() => { /* never answers: the hook's time limit cuts it off */ });
        await new Promise(r => hang.listen(0, '127.0.0.1', r));
        try {
            const home = f.tmp('wp-home-');
            const me = 'claude:hook-0002-test';
            expect((await f.wpTask(api2.url, ['next', '--project', root, '--agent', me], { WP_TASK_HOME: home })).code).toBe(0);
            const seen = () => (f.holdersOf(root).find(h => h.holder === me) || {}).seen_at;
            const env = { ...process.env, CLAUDE_CODE_SESSION_ID: 'hook-0002-test', WP_AGENT_ID: '', WP_TASK_HOME: home,
                WATCHPOST_WRITE_KEY: 'test', WP_TOUCH_EVERY: '600' };
            await f.run('bash', [HOOK, 'touch'], { ...env, WATCHPOST_URL: `http://127.0.0.1:${hang.address().port}` });
            const before = seen();
            await new Promise(r => setTimeout(r, 1100));
            await f.run('bash', [HOOK, 'touch'], { ...env, WATCHPOST_URL: api2.url });
            await new Promise(r => setTimeout(r, 1500));
            expect(seen()).toBe(before);
        } finally { hang.close(); await api2.close(); }
    });

    it('a session that holds nothing does nothing', () => {
        const home = f.tmp('wp-home-');
        const env = { ...process.env, CLAUDE_CODE_SESSION_ID: 'idle-0002-test', WP_AGENT_ID: '', WP_TASK_HOME: home, WATCHPOST_URL: 'http://127.0.0.1:9' };
        expect(spawnSync('bash', [HOOK, 'touch'], { env, input: '{}' }).status).toBe(0);
        expect(fs.existsSync(path.join(home, 'leases'))).toBe(false);
    });
});
