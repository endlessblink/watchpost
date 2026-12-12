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
    WATCHPOST_RELEASE_RESTART: 'true', WATCHPOST_RELEASE_HEALTH: 'true', WATCHPOST_RELEASE_HEALTH_WAIT: '0',
    WATCHPOST_TRIAL_LOG: path.join(dir, 'trial.jsonl'), WATCHPOST_TRIAL_SNAPSHOT: 'true', WATCHPOST_TRIAL_TREE: 'echo same',
    WATCHPOST_RELEASE_SUBJECTS: '', ...env } });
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

    // Trial (Noam 12.12.2026): regressions and lost work.
    const trial = () => { try { return fs.readFileSync(path.join(dir, 'trial.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
    it('a bug fix does not ship without a symptom test; --not-a-bug-fix lets a non-fix through', () => {
        const r = run({ WATCHPOST_RELEASE_SUBJECTS: 'Fix the board losing tasks' });
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/fixes a bug.*--symptom/s);
        expect(fs.existsSync(path.join(dir, 'state', `failed-${spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()}`))).toBe(false);
        expect(trial().map(e => e.kind)).toContain('stopped-no-symptom');
        expect(run({ WATCHPOST_RELEASE_SUBJECTS: 'תיקון באג בלוח' }).status).toBe(1);
        expect(run({ WATCHPOST_RELEASE_SUBJECTS: 'Fix wording', WATCHPOST_NOT_A_FIX: 'only text' }).status).toBe(0);
    });
    it('a bug fix ships only when its symptom check proves it; a failing proof counts as a failed release', () => {
        const ok = run({ WATCHPOST_RELEASE_SUBJECTS: 'fix: x', WATCHPOST_SYMPTOM_TEST: 'tests/unit/x.test.js', WATCHPOST_SYMPTOM_CHECK: 'echo proved;true' });
        expect(ok.status).toBe(0);
        const bad = run({ FACTORY_HOME: path.join(dir, 'home2'), WATCHPOST_RELEASE_SUBJECTS: 'fix: x', WATCHPOST_SYMPTOM_TEST: 'tests/unit/x.test.js', WATCHPOST_SYMPTOM_CHECK: 'echo "it also passes on the live version"; false' });
        expect(bad.status).toBe(1);
        expect(bad.stdout).toMatch(/FAILED \(1\/2\).*symptom check: it also passes/s);
        expect(trial().map(e => e.kind)).toEqual(expect.arrayContaining(['symptom-proved', 'released', 'stopped-symptom']));
    });
    it('what starts is what was tested: code that changes during the checks stops the release; the tested code is recorded', () => {
        const flip = path.join(dir, 'flip');
        const r = run({ WATCHPOST_TRIAL_TREE: `if [ -e ${flip} ]; then echo b; else touch ${flip}; echo a; fi` });
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/changed while the checks ran/);
        expect(run({ WATCHPOST_TRIAL_TREE: 'echo tree1' }).status).toBe(0);
        expect(fs.readFileSync(path.join(dir, 'state', 'tested-tree'), 'utf8').trim()).toBe('tree1');
    });
    it('failed checks are written to the trial log', () => {
        run({ WATCHPOST_RELEASE_CHECK: "echo ' FAIL  tests/unit/x.test.js > it breaks'; false" });
        const e = trial().find(x => x.kind === 'stopped-tests');
        expect(e.why).toMatch(/x\.test\.js > it breaks/);
        expect(fs.readFileSync(e.log, 'utf8')).toMatch(/FAIL/);
    });
});

