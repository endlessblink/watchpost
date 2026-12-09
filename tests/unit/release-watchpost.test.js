import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Watchpost's own release guards (Noam 09.12.2026): one release at a time, never a third try of a version that failed
// twice, heavy checks under the machine lock at low priority, and the factory switch read first.
const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'release-watchpost.sh');
let dir;
const run = (env = {}) => spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { ...process.env, WATCHPOST_RELEASE_STATE: path.join(dir, 'state'),
    FACTORY_HOME: path.join(dir, 'home'), FACTORY_MODE_READER: 'echo {"mode":"shadow"}', WATCHPOST_RELEASE_CHECK: 'true',
    WATCHPOST_RELEASE_RESTART: 'true', WATCHPOST_RELEASE_HEALTH: 'true', WATCHPOST_RELEASE_HEALTH_WAIT: '0', ...env } });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-watchpost-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('release-watchpost.sh', () => {
    it('releases when the checks pass and Watchpost answers', () => {
        const r = run();
        expect(r.stdout).toMatch(/released [0-9a-f]{10}: Watchpost is up/);
        expect(r.status).toBe(0);
    });
    it('stops after 2 failed releases of the same version', () => {
        expect(run({ WATCHPOST_RELEASE_CHECK: 'false' }).stdout).toMatch(/FAILED \(1\/2\)/);
        expect(run({ WATCHPOST_RELEASE_CHECK: 'false' }).stdout).toMatch(/FAILED \(2\/2\)/);
        const third = run();
        expect(third.status).toBe(1);
        expect(third.stdout).toMatch(/already failed to release 2 times \(last: checks failed.*Do not try a third time/);
    });
    it('one release at a time', async () => {
        fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
        const holder = spawn('flock', [path.join(dir, 'state', 'release.lock'), 'sleep', '3']);
        await new Promise(r => setTimeout(r, 300));
        try {
            const r = run();
            expect(r.status).toBe(1);
            expect(r.stdout).toMatch(/another Watchpost release is running/);
        } finally { holder.kill(); }
    });
    it('on enforce the factory releases it, not an agent; heavy checks wait for the machine lock', async () => {
        expect(run({ FACTORY_MODE_READER: 'echo {"mode":"enforce"}' }).stdout).toMatch(/hand this to the factory/);
        const r = run({ WATCHPOST_RELEASE_CHECK: `ps -o ni= -p $$ > ${dir}/nice; test -n "$(ls /proc/$$/fd)"` });
        expect(r.status).toBe(0);
        expect(Number(fs.readFileSync(path.join(dir, 'nice'), 'utf8'))).toBeGreaterThanOrEqual(10);
    });
});
