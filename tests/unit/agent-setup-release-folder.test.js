// 26.12.2026: the PC's Watchpost commands run from the released version, ~/.local/share/watchpost-pc/current, a link that
// each release moves to a new releases/<stamp>-<sha> folder. Old folders are removed. wp-agent-setup and
// `wp-agent instructions --apply` saved the folder behind the link, so once it was gone every push was refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const f = require('./claims-fixture');

let base, links, home, repo;
const env = extra => ({ ...process.env, HOME: home, WP_TASK_HOME: path.join(home, 'wp'), WP_AGENT_RULES: '', ...extra });
const cmd = (name, args, extra) => spawnSync(path.join(links, name), args, { encoding: 'utf8', env: env(extra), input: '' });
const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', env: env() });

function release(name) {
    const dir = path.join(base, 'releases', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const d of ['bin', 'lib', 'modules', 'docs/agent-rules', 'skills/watchpost-connect'])
        fs.cpSync(path.join(f.REPO, d), path.join(dir, d), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(f.REPO, 'node_modules')), path.join(dir, 'node_modules'));
    spawnSync('git', ['init', '-q', dir]);
    fs.rmSync(path.join(base, 'current'), { force: true });
    fs.symlinkSync(dir, path.join(base, 'current'));
    return dir;
}

beforeAll(() => {
    base = fs.realpathSync(f.tmp('wp-release-'));
    links = path.join(base, 'links');
    home = path.join(base, 'home');
    repo = path.join(base, 'repo');
    for (const d of [links, home, repo]) fs.mkdirSync(d);
    const first = release('20261226-aaaaaaa');
    for (const c of ['wp-agent-setup', 'wp-agent', 'wp-task-hook']) fs.symlinkSync(path.join(base, 'current', 'bin', c), path.join(links, c));
    spawnSync('git', ['init', '-q', '--bare', path.join(base, 'origin.git')]);
    git('init', '-q');
    git('remote', 'add', 'origin', path.join(base, 'origin.git'));
    git('commit', '-q', '--allow-empty', '-m', 'first');
    // Set up from the first release; then a second release goes out and the first folder is removed.
    expect(cmd('wp-agent-setup', ['install', repo, '--apply']).status).toBe(0);
    const applied = cmd('wp-agent', ['instructions', '--apply']);
    expect(applied.status, applied.stderr).toBe(0);
    release('20261227-bbbbbbb');
    fs.rmSync(first, { recursive: true });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('set up from a release folder that is later removed', () => {
    it('the push guard still works, and the set-up still counts as current', () => {
        const push = git('push', '-q', 'origin', 'HEAD:refs/heads/side');
        expect(push.status, push.stderr).toBe(0);
        const check = cmd('wp-agent-setup', ['check', repo]);
        expect(check.status, check.stdout).toBe(0);
    });

    it('the global instructions still point at files that exist, and name no release folder', () => {
        const text = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
        const files = [...text.matchAll(/\]\((\/[^)]+)\)/g)].map(m => m[1]);
        expect(files).toHaveLength(2);
        for (const file of files) expect(fs.existsSync(file), file).toBe(true);
        expect(text).not.toContain('/releases/');
    });

    it('wp-task-hook, run through the link, renews what the session holds', async () => {
        const root = f.dbProject(1);
        const api = await f.startApi(root);
        const me = 'claude:release-0001';
        const vars = env({ CLAUDE_CODE_SESSION_ID: 'release-0001', WP_AGENT_ID: '', WATCHPOST_URL: api.url, WATCHPOST_WRITE_KEY: 'test' });
        const seen = () => f.holdersOf(root).find(h => h.holder === me).seen_at;
        try {
            const got = await f.run('node', [f.WP_TASK, 'next', '--project', root, '--agent', me], vars);
            expect(got.code, got.err).toBe(0);
            const before = seen();
            await new Promise(r => setTimeout(r, 1100));
            // The hook gives up after 1 second by design, which a busy machine can use up: then ask again.
            let hook;
            for (const until = Date.now() + 15000; Date.now() < until;) {
                hook = await f.run(path.join(links, 'wp-task-hook'), ['touch'], vars);
                if (!hook.err && seen() !== before) break;
            }
            expect(hook.code).toBe(0);
            expect(hook.err).toBe('');
            expect(seen()).not.toBe(before);
        } finally { await api.close(); fs.rmSync(root, { recursive: true, force: true }); }
    });
});
