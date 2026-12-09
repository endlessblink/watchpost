import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const SCRIPT = path.resolve(__dirname, '../../scripts/release-desk.sh');

let top, desk, home, fhome, store;
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: desk, encoding: 'utf8' }).trim();
const commit = (file, text, msg) => { fs.mkdirSync(path.dirname(path.join(desk, file)), { recursive: true }); fs.writeFileSync(path.join(desk, file), text); git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
const run = (status, base, head) => store.db.prepare("INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,base,head) VALUES('desk','TASK-9',1,'b','br','c',?,'2026-12-08T00:00:00Z',?,?)").run(status, base, head);
const release = (task = 'TASK-9') => spawnSync('bash', [SCRIPT, 'cmsg_test'], { encoding: 'utf8',
    env: { ...process.env, FACTORY_TASK: task, DESK_REPO: desk, DESK_PILOT: desk, DESK_HOME: home, FACTORY_HOME: fhome, FACTORY_MODE_READER: 'echo {"mode":"enforce"}' } });
const released = () => fs.existsSync(path.join(top, 'released')) ? fs.readFileSync(path.join(top, 'released'), 'utf8').trim() : '';

let live, settings, own;
beforeEach(() => {
    top = fs.mkdtempSync(path.join(os.tmpdir(), 'release-desk-'));
    desk = path.join(top, 'desk'); home = path.join(top, 'home'); fhome = path.join(top, 'fhome');
    fs.mkdirSync(desk); fs.mkdirSync(path.join(home, 'releases'), { recursive: true });
    git('init', '-q');
    fs.writeFileSync(path.join(desk, '.gitignore'), '.worktrees/\n');
    // the Desk's own release path, stood in: it records the commit it would release
    commit('scripts/release.sh', `git rev-parse HEAD > "${top}/released"; cat app.js >> "${top}/released"\n`, 'release path');
    live = commit('app.js', 'old\n', 'live');
    fs.symlinkSync(`releases/${live.slice(0, 7)}`, path.join(home, 'current'));
    settings = commit('.watchpost/factory.json', '{}', 'factory settings');
    own = commit('app.js', 'fixed\n', 'the fix');
    store = new Store(fhome);
    const c = path.join(fhome, 'desk', 'contracts', 'TASK-9');
    fs.mkdirSync(path.join(c, 'hidden', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(c, 'hidden', 'tests', 'fix_check.sh'), 'grep -qx fixed app.js\n');
    fs.writeFileSync(path.join(c, 'contract.json'), JSON.stringify({ hidden: ['tests/fix_check.sh'], done: [{ name: 'fixed', run: 'bash tests/fix_check.sh' }] }));
});
afterEach(() => { store.close(); fs.rmSync(top, { recursive: true, force: true }); });

describe('release-desk.sh (8.12.2026)', () => {
    it('releases only the task\'s own commits on top of live, after its hidden check passes again', () => {
        run('joined', settings, own);
        const r = release();
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const [sha, text] = released().split('\n');
        expect(text).toBe('fixed');
        const files = execFileSync('git', ['ls-tree', '-r', '--name-only', sha], { cwd: desk, encoding: 'utf8' });
        expect(files).not.toContain('.watchpost/factory.json'); // factory settings are not released
        expect(git('rev-parse', `${sha}~1`)).toBe(live);
        expect(r.stdout).toContain('approved by Noam\'s message cmsg_test');
    });

    it('stops when the last run is not joined, when no task is named, or when an unknown change sits between live and the run', () => {
        run('rejected', settings, own);
        expect(release().stdout).toMatch(/STOP: the last run of TASK-9 is rejected/);
        expect(release('').status).not.toBe(0);
        const stranger = commit('other.js', 'x\n', 'someone else');
        const fix2 = commit('app.js', 'fixed\n\n', 'fix again');
        run('joined', stranger, fix2);
        const r = release();
        expect(r.stdout).toMatch(new RegExp(`STOP: ${stranger} is neither TASK-9's own change`));
        expect(released()).toBe('');
    });

    it('when another change went live meanwhile, puts the task\'s change on top of what is live now', () => {
        run('joined', settings, own);
        git('checkout', '-q', '-b', 'other', live);
        const newer = commit('other.js', 'released by someone else\n', 'another release');
        git('checkout', '-q', '-');
        fs.unlinkSync(path.join(home, 'current'));
        fs.symlinkSync(`releases/${newer.slice(0, 7)}`, path.join(home, 'current'));
        const r = release();
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const [sha, text] = released().split('\n');
        expect(text).toBe('fixed');
        expect(git('rev-parse', `${sha}~1`)).toBe(newer);
    });

    it('stops when the hidden check fails on the live-based candidate', () => {
        const bad = commit('app.js', 'wrong\n', 'not the fix');
        run('refused', settings, own); // an earlier attempt of the same task: its commits are the task's own too
        run('joined', own, bad);
        const r = release();
        expect(r.stdout).toMatch(/STOP: a hidden check of TASK-9 fails/);
        expect(released()).toBe('');
    });
    it('the Desk in shadow or off is never released by the factory (9.12.2026 switch)', () => {
        const r = spawnSync('bash', [SCRIPT, 'msg-1'], { encoding: 'utf8', env: { ...process.env, FACTORY_TASK: 'TASK-1', FACTORY_MODE_READER: 'echo {"mode":"shadow"}' } });
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/the Desk is in shadow mode: the factory does not release it/);
    });
});
