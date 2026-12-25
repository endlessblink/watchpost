import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const guard = require('../../modules/factory/load-guard.js');
const { Store } = require('../../modules/factory/store.js');
const shadow = require('../../modules/factory/shadow.js');
const GUARD = path.resolve('modules/factory/load-guard.js');

// A shadow replay never loads the machine and always gives way to real work (coordinator 09.12.2026, after a test
// timed out at load 22 while a Desk replay ran).
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-guard-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const run = (args, opts = {}) => spawnSync(process.execPath, [GUARD, ...args], { encoding: 'utf8', timeout: 30000, ...opts });

describe('load guard', () => {
    it('runs the check and passes its exit code through, keeping the peak load', () => {
        const peak = path.join(root, 'peak');
        expect(run(['--limit', '100000', '--every', '0.1', '--peak', peak, '--', 'bash', '-c', 'sleep 0.4; exit 3']).status).toBe(3);
        expect(Number(fs.readFileSync(peak, 'utf8'))).toBeGreaterThanOrEqual(0);
    });

    it('pauses the check while the machine is busy and gives way when it stays busy', () => {
        const out = path.join(root, 'out');
        // Limit 0: always "busy". The check is paused at once and never finishes; after the pause limit it gives way.
        const r = run(['--limit', '0', '--every', '0.2', '--max-pause', '1', '--', 'bash', '-c', `sleep 5; echo done > ${out}`]);
        expect(r.status).toBe(guard.BUSY);
        expect(r.stderr).toContain('paused');
        expect(r.stderr).toContain('stayed busy');
        expect(fs.existsSync(out)).toBe(false);
    });

    // 15.12.2026 04:11, main 9a81e604c (and pull requests 8 and 27): the check above had been stopped after 1.5 s, and the step after
    // its "sleep 5" was written all the same. The guard woke the whole group first and stopped it a moment later, one process after
    // the other. The moment is made long here, so that it happens every time.
    it('a check it stops never takes one more step', () => {
        const out = path.join(root, 'out'), slow = path.join(root, 'slow.js');
        fs.writeFileSync(slow, `const kill = process.kill.bind(process);
process.kill = (...a) => { const r = kill(...a); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); return r; };`);
        const r = run(['--limit', '0', '--every', '0.2', '--max-pause', '0.1', '--', 'bash', '-c',
            `trap 'echo one more step > ${out}' CONT; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; done`],
        { env: { ...process.env, NODE_OPTIONS: `--require ${slow}` } });
        expect(r.status).toBe(guard.BUSY);
        expect(fs.existsSync(out)).toBe(false);
    });

    it('gives way at once to someone else holding a release lock', async () => {
        const lock = path.join(root, 'release.lock');
        fs.writeFileSync(lock, '');
        const holder = spawn('flock', [lock, 'sleep', '20'], { stdio: 'ignore' });
        await new Promise(r => setTimeout(r, 300));
        try {
            const r = run(['--limit', '100000', '--every', '0.2', '--yield-lock', lock, '--', 'sleep', '15']);
            expect(r.status).toBe(guard.BUSY);
            expect(r.stderr).toContain('giving way');
        } finally { holder.kill(); }
    });

    it('reads waiters and holders from /proc/locks, ignoring our own', () => {
        const f = path.join(root, 'heavy.lock'); fs.writeFileSync(f, '');
        const ino = fs.statSync(f).ino;
        const text = l => () => l.join('\n');
        expect(guard.lockState(f, new Set([10]), text([`1: FLOCK  ADVISORY  WRITE 10 08:02:${ino} 0 EOF`]))).toEqual({ waiting: false, heldByOther: false });
        expect(guard.lockState(f, new Set([10]), text([`1: FLOCK  ADVISORY  WRITE 10 08:02:${ino} 0 EOF`, `1: -> FLOCK  ADVISORY  WRITE 11 08:02:${ino} 0 EOF`])))
            .toEqual({ waiting: true, heldByOther: false });
        expect(guard.lockState(f, new Set([10]), text([`2: FLOCK  ADVISORY  WRITE 12 08:02:${ino} 0 EOF`]))).toEqual({ waiting: false, heldByOther: true });
        expect(guard.lockState(f, new Set([10]), text([`2: FLOCK  ADVISORY  WRITE 12 08:02:${ino + 1} 0 EOF`]))).toEqual({ waiting: false, heldByOther: false });
    });
});

describe('shadow replay under the guard', () => {
    let repo, store;
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
    const commit = msg => { fs.appendFileSync(path.join(repo, 'a.txt'), `${msg}\n`); git('add', '-A'); execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', msg], { cwd: repo }); };
    beforeEach(() => {
        repo = path.join(root, 'repo'); fs.mkdirSync(repo); git('init', '-q', '-b', 'main'); commit('start');
        store = new Store(path.join(root, 'home')); shadow.ensure(store);
    });
    afterEach(() => store.close());

    it('records the peak load of each replay in the ledger', () => {
        const p = { repo, checks: ['sleep 0.5'] };
        shadow.scan(store, 'demo', p); commit('change'); shadow.scan(store, 'demo', p);
        const done = shadow.replay(store, 'demo', p, store.db.prepare('SELECT * FROM shadow_tasks').get(), { loadLimit: 100000, guardEvery: 0.1 });
        expect(done.status).toBe('passed');
        expect(done.peak_load).toBeGreaterThanOrEqual(0);
    });

    it('a replay that meets a release of the project goes back in the queue, not a fault', async () => {
        const lock = path.join(root, 'activation.lock'); fs.writeFileSync(lock, '');
        const p = { repo, checks: ['sleep 10'], releaseLock: lock };
        shadow.scan(store, 'demo', p); commit('change'); shadow.scan(store, 'demo', p);
        const row = store.db.prepare('SELECT * FROM shadow_tasks').get();
        const holder = spawn('flock', [lock, 'sleep', '20'], { stdio: 'ignore' });
        await new Promise(r => setTimeout(r, 300));
        try {
            expect(shadow.replay(store, 'demo', p, row, { loadLimit: 100000, guardEvery: 0.2 })).toEqual({ busy: true });
            expect(store.db.prepare('SELECT status FROM shadow_tasks').get().status).toBe('queued');
        } finally { holder.kill(); }
    });
});
