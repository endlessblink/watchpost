import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// One-week trial (Noam 12.12.2026): no agent loses another's unsaved work, and a bug fix is proved against the live
// version. These run on throw-away git repos, never on Watchpost's own folder.
const T = path.join(__dirname, '..', '..', 'scripts', 'trial');
let dir, repo, env;
const sh = (cmd, cwd = repo) => spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env });
const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', env });
const trial = () => { try { return fs.readFileSync(env.WATCHPOST_TRIAL_LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-guards-'));
    repo = path.join(dir, 'repo');
    env = { ...process.env, WATCHPOST_TRIAL_LOG: path.join(dir, 'trial.jsonl'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.js'), 'one\n');
    fs.writeFileSync(path.join(repo, 'projects.json'), '{}\n');
    git('add', '.'); git('commit', '-qm', 'start');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('snapshot.sh', () => {
    it('keeps unsaved work that `git reset --hard` and `git clean -fd` would wipe, and brings it back', () => {
        fs.writeFileSync(path.join(repo, 'a.js'), 'two (unsaved)\n');
        fs.writeFileSync(path.join(repo, 'new.js'), 'brand new\n');
        const before = git('status', '--porcelain').stdout;
        expect(sh(`bash ${T}/snapshot.sh snap ${repo} test`).status).toBe(0);
        expect(git('status', '--porcelain').stdout).toBe(before); // the folder and index are untouched
        sh('git reset -q --hard && git clean -qfd');
        expect(fs.existsSync(path.join(repo, 'new.js'))).toBe(false);
        const ref = git('for-each-ref', '--format=%(refname)', 'refs/watchpost-snapshots/').stdout.trim();
        expect(ref).toMatch(/^refs\/watchpost-snapshots\/main\/\d{8}-\d{6}$/);
        expect(sh(`bash ${T}/snapshot.sh restore ${repo} ${ref} a.js new.js`).status).toBe(0);
        expect(fs.readFileSync(path.join(repo, 'a.js'), 'utf8')).toBe('two (unsaved)\n');
        expect(fs.readFileSync(path.join(repo, 'new.js'), 'utf8')).toBe('brand new\n');
        expect(trial().map(e => e.kind)).toEqual(expect.arrayContaining(['snapshot', 'restored']));
    });
    it('covers every working folder of the repo, and takes no new snapshot when nothing changed', () => {
        git('worktree', 'add', '-q', path.join(dir, 'other'), '-b', 'other');
        fs.writeFileSync(path.join(dir, 'other', 'b.js'), 'agent two\n');
        fs.writeFileSync(path.join(repo, 'a.js'), 'agent one\n');
        sh(`bash ${T}/snapshot.sh snap ${repo}`);
        sh(`bash ${T}/snapshot.sh snap ${repo}`);
        const refs = git('for-each-ref', '--format=%(refname)', 'refs/watchpost-snapshots/').stdout.trim().split('\n');
        expect(refs.map(r => r.split('/')[2]).sort()).toEqual(['main', 'other']);
    });
    it('the code id ignores files the server rewrites, and changes with code', () => {
        const id = () => sh(`bash ${T}/snapshot.sh tree ${repo}`).stdout.trim();
        const a = id();
        fs.writeFileSync(path.join(repo, 'projects.json'), '{"x":1}\n');
        fs.writeFileSync(path.join(repo, 'notes.txt'), 'not code\n');
        expect(id()).toBe(a);
        fs.writeFileSync(path.join(repo, 'n.js'), 'code\n');
        expect(id()).not.toBe(a);
    });
});

describe('symptom-check.sh', () => {
    const live = () => git('rev-parse', 'HEAD').stdout.trim();
    const runner = { SYMPTOM_RUNNER: 'bash' };
    it('proves a fix: the symptom test fails on the live version and passes on the new one', () => {
        const old = live();
        fs.writeFileSync(path.join(repo, 'a.js'), 'fixed\n'); git('commit', '-qam', 'fix');
        fs.writeFileSync(path.join(repo, 'sym.sh'), 'grep -q fixed a.js\n');
        env = { ...env, ...runner };
        const r = sh(`bash ${T}/symptom-check.sh ${repo} ${old} sym.sh`);
        expect(r.stdout).toMatch(/proved/);
        expect(r.status).toBe(0);
        expect(git('worktree', 'list').stdout.trim().split('\n')).toHaveLength(1); // the throw-away copy is gone
    });
    it('refuses a test that passes on both versions, and a fix that does not fix', () => {
        const old = live();
        env = { ...env, ...runner };
        fs.writeFileSync(path.join(repo, 'sym.sh'), 'true\n');
        expect(sh(`bash ${T}/symptom-check.sh ${repo} ${old} sym.sh`).stdout).toMatch(/also passes on the live version/);
        fs.writeFileSync(path.join(repo, 'sym.sh'), 'grep -q fixed a.js\n');
        const r = sh(`bash ${T}/symptom-check.sh ${repo} ${old} sym.sh`);
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/bug is not gone/);
    });
});

describe('git-safety-hook.mjs', () => {
    it('knows which git commands can wipe unsaved work', async () => {
        const { risky } = await import(path.join(T, 'git-safety-hook.mjs'));
        for (const c of ['git reset --hard', 'git reset --hard HEAD~1', 'git checkout -- .', 'git checkout .', 'git checkout -f main', 'git restore src/a.js',
            'git clean -fd', 'git clean -xdf', 'git stash', 'git stash -u', 'git switch -f main', 'git rebase main', 'git push --force', 'git push -f origin x',
            'cd /x && git reset --hard', 'git -C /x checkout -- .', 'sudo git clean -fd']) expect(risky(c), c).toBe(true);
        for (const c of ['git status', 'git log --oneline', 'git checkout -b new', 'git checkout main', 'git diff', 'git push origin main', 'git reset HEAD a.js',
            'git clean -n', 'echo reset --hard', 'grep "git checkout -- ." notes.md', "echo 'git reset --hard'", 'rg -n "git stash" docs']) expect(risky(c), c).toBe(false);
    });
    it('never blocks: bad input still exits 0', () => {
        const r = spawnSync('node', [path.join(T, 'git-safety-hook.mjs')], { input: 'not json', encoding: 'utf8' });
        expect(r.status).toBe(0);
        const r2 = spawnSync('node', [path.join(T, 'git-safety-hook.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git reset --hard' }, cwd: dir }), encoding: 'utf8', env });
        expect(r2.status).toBe(0);
    });
});

describe('backup-task-dbs.js', () => {
    it('copies each project task database online, checks the copy, and logs the result', async () => {
        const Database = (await import('better-sqlite3')).default;
        const p = path.join(dir, 'proj');
        fs.mkdirSync(path.join(p, '.watchpost'), { recursive: true });
        const db = new Database(path.join(p, '.watchpost', 'db.sqlite'));
        db.exec("CREATE TABLE tasks (id TEXT); INSERT INTO tasks VALUES ('TASK-1'),('TASK-2');"); db.close();
        fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects: [{ root: p }, { root: path.join(dir, 'gone') }] }));
        const r = spawnSync('node', [path.join(T, 'backup-task-dbs.js'), '--dest', path.join(dir, 'bk'), '--projects', path.join(dir, 'projects.json')], { encoding: 'utf8', env });
        expect(r.status).toBe(0);
        const out = JSON.parse(r.stdout.trim().split('\n').pop());
        expect(out.failed).toBe(0);
        expect(out.copied).toBeGreaterThanOrEqual(1);
        const day = fs.readdirSync(path.join(dir, 'bk'))[0];
        const copy = fs.readdirSync(path.join(dir, 'bk', day)).find(f => f.includes('proj'));
        const c = new Database(path.join(dir, 'bk', day, copy), { readonly: true });
        expect(c.prepare('SELECT count(*) n FROM tasks').get().n).toBe(2); c.close();
        expect(trial().map(e => e.kind)).toContain('backup');
    });
});

describe('report.js', () => {
    it('counts what was caught', () => {
        fs.writeFileSync(env.WATCHPOST_TRIAL_LOG, [
            { at: '2026-12-13T10:00:00Z', kind: 'stopped-tests', why: 'checks failed' },
            { at: '2026-12-13T11:00:00Z', kind: 'risky-git', command: 'git reset --hard', saved: 'yes' },
            { at: '2026-12-13T12:00:00Z', kind: 'released' },
        ].map(o => JSON.stringify(o)).join('\n') + '\n');
        const r = JSON.parse(spawnSync('node', [path.join(T, 'report.js'), '--json'], { encoding: 'utf8', env }).stdout);
        expect(r.caught).toBe(2);
        expect(r.releases).toBe(1);
    });
});
