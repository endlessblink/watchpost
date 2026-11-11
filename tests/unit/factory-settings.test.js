import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const settings = createRequire(import.meta.url)('../../modules/factory/settings.js');
let dir;
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
const good = {
    version: 1, name: 'demo', setup: 'true', plan: 'MASTER_PLAN.md',
    check: { quick: 'true', full: ['/bin/bash', '-c', 'exit 0'] }, smoke: 'true',
    release: 'true', rollback: 'true', watch: { command: 'true', minutes: 1, everySeconds: 1 },
    protected: ['tests/', '.watchpost/factory.json'], limits: { builders: 2 },
};
const levels = (r, level) => r.items.filter(i => i.level === level).map(i => i.say).join('\n');

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-settings-'));
    git('init', '-q');
    write('.gitignore', '.worktrees/\n');
    write('MASTER_PLAN.md', '# Plan\n');
    for (let i = 0; i < 5; i++) write(`tests/t${i}.test.js`, '');
    git('add', '.');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('settings file', () => {
    it('a complete file loads with defaults filled in', () => {
        write('.watchpost/factory.json', JSON.stringify(good));
        const { settings: s, problems } = settings.load(dir);
        expect(problems).toEqual([]);
        expect(s.limits).toMatchObject({ builders: 2, minutesPerTask: 60, attempts: 3 });
    });

    it('names every wrong field', () => {
        const bad = { version: 2, name: 'Bad Name', check: { quick: '' , full: [1] }, limits: { builders: 4, spendPerDayUsd: -1 },
            protected: ['/etc'], plan: '../x', ask_owner_when: ['x'], watch: { minutes: 0 } };
        const p = settings.validate(bad).join('\n');
        for (const f of ['"version"', '"name"', '"check.full"', '"limits.builders"', '"limits.spendPerDayUsd"', '"protected"', '"plan"', '"ask_owner_when"', '"watch.minutes"']) {
            expect(p).toContain(f);
        }
    });

    it('turns a shell line into a bash command and keeps a word list', () => {
        expect(settings.toArgv('npm test')).toEqual(['/bin/bash', '-c', 'npm test']);
        expect(settings.toArgv(['npm', 'test'])).toEqual(['npm', 'test']);
        expect(settings.firstProgram('FOO=1 npm run test')).toBe('npm');
    });
});

describe('factory check', () => {
    it('a complete project is ready', () => {
        write('.watchpost/factory.json', JSON.stringify(good));
        const r = settings.inspect(dir);
        expect(levels(r, 'missing')).toBe('');
        expect(r.ready).toBe(true);
    });

    it('a project with no settings file says how to start', () => {
        const r = settings.inspect(dir);
        expect(r.ready).toBe(false);
        expect(levels(r, 'missing')).toContain('No settings file');
    });

    it('a project with no test command fails and names it', () => {
        const s = { ...good, check: { quick: 'true' } };
        write('.watchpost/factory.json', JSON.stringify(s));
        const r = settings.inspect(dir);
        expect(r.ready).toBe(false);
        expect(levels(r, 'missing')).toContain('No "check.full"');
    });

    it('a project with no tests at all is not ready', () => {
        git('rm', '-q', '-r', '--cached', 'tests');
        fs.rmSync(path.join(dir, 'tests'), { recursive: true });
        write('.watchpost/factory.json', JSON.stringify(good));
        const r = settings.inspect(dir);
        expect(levels(r, 'missing')).toContain('No test files');
    });

    it('a program that is not installed is named', () => {
        write('.watchpost/factory.json', JSON.stringify({ ...good, smoke: 'no-such-program-xyz --start' }));
        expect(levels(settings.inspect(dir), 'missing')).toContain('"no-such-program-xyz"');
    });

    it('release without undo or health watch is not ready', () => {
        const { rollback, watch, ...rest } = good;
        write('.watchpost/factory.json', JSON.stringify(rest));
        const m = levels(settings.inspect(dir), 'missing');
        expect(m).toContain('No "rollback"');
        expect(m).toContain('No "watch.command"');
    });

    it('no release is allowed but said plainly', () => {
        const { release, rollback, watch, ...rest } = good;
        write('.watchpost/factory.json', JSON.stringify(rest));
        const r = settings.inspect(dir);
        expect(r.ready).toBe(true);
        expect(levels(r, 'warn')).toContain('never go live by themselves');
    });

    it('unprotected checks, unignored private copies and known-broken tests are said', () => {
        write('.gitignore', '');
        write('.watchpost/factory.json', JSON.stringify({ ...good, protected: ['src/secret.js'], knownBroken: [{ test: 'x.test.js', why: 'stale' }] }));
        const r = settings.inspect(dir);
        expect(levels(r, 'missing')).toContain('".worktrees/" is not ignored');
        expect(levels(r, 'warn')).toContain('does not cover the test folder');
        expect(levels(r, 'warn')).toContain('Known broken test');
    });

    it('a program the setup step makes is a warning, and --run runs the setup to prove it', () => {
        const s = { ...good, setup: 'mkdir -p .venv/bin && printf "#!/bin/sh\\nexit 0\\n" > .venv/bin/py && chmod +x .venv/bin/py', check: { quick: '.venv/bin/py -q', full: '.venv/bin/py' } };
        write('.watchpost/factory.json', JSON.stringify(s));
        const r = settings.inspect(dir);
        expect(r.ready).toBe(true);
        expect(levels(r, 'warn')).toContain('which the setup step makes');
        const ran = settings.inspect(dir, { run: true });
        expect(levels(ran, 'missing')).toBe('');
        expect(levels(ran, 'ok')).toContain('Quick check ran green');
    });

    it('warns when it runs inside an agent session', () => {
        write('.watchpost/factory.json', JSON.stringify(good));
        process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
        try { const w = levels(settings.inspect(dir), 'warn'); expect(w).toContain('runs inside an agent session'); expect(w).toContain('CLAUDE_CODE_ENTRYPOINT'); }
        finally { delete process.env.CLAUDE_CODE_ENTRYPOINT; }
    });

    it('--run reports a red quick check', () => {
        write('.watchpost/factory.json', JSON.stringify({ ...good, check: { quick: 'exit 3', full: 'true' } }));
        const r = settings.inspect(dir, { run: true });
        expect(levels(r, 'missing')).toContain('Quick check is red');
    });
});
