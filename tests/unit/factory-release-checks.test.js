// 8.12.2026 Desk: attempt 4 passed the factory, then the Desk's release stopped it on a check the factory never ran (a
// ring that a tap did not open, one time in two). The factory's full check now runs the project's own release check list.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/factory-release-checks.sh');
function project(lines) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-release-checks-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'release.sh'), ['#!/bin/bash', 'PY=python3', ...lines, 'echo released'].join('\n') + '\n');
    return dir;
}
// The script reads FACTORY_CHANGED and FACTORY_ONLY; a shadow replay of this repo sets them for its own run (12.12.2026: this
// file failed under the shadow and Watchpost was held three times). Each run here gets only what it names.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FACTORY_CHANGED' && k !== 'FACTORY_ONLY'));
const run = (dir, ...args) => spawnSync('bash', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env: { FACTORY_LOAD: '0', ...baseEnv, FACTORY_PY: 'python3' } });

describe('the project release check list, run by the factory', () => {
    it('runs every check line, skips only the release-moment ones that name the live install, and passes', () => {
        const dir = project([
            'check one bash -c "echo 1 >> ran"',
            'check two bash -c "echo 2 >> ran"  # a comment',
            'check store "$PY" scripts/store_check.py trial "$HOME_DIR/current"',
            'echo not a check',
        ]);
        try {
            const r = run(dir);
            expect(r.status).toBe(0);
            expect(r.stdout).toMatch(/2 run\(s\)/);
            expect(r.stdout).toMatch(/skipped as release-moment only: store/);
            expect(fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split('\n').sort()).toEqual(['1', '2']);
            expect(fs.existsSync(path.join(dir, 'released'))).toBe(false);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    it('fails when any check fails, and a check that fails one time in three fails when repeated', () => {
        const flaky = "check ring bash -c 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; [ $n -ne 2 ]'";
        const once = project([flaky]);
        const thrice = project([flaky]);
        try {
            expect(run(once).status).toBe(0);
            const r = run(thrice, '--repeat', 'ring=3', '--jobs', '1');
            expect(r.status).not.toBe(0);
            expect(r.stdout).toMatch(/3 run\(s\)/);
            expect(r.stdout).toMatch(/release checks failed/);
        } finally { for (const d of [once, thrice]) fs.rmSync(d, { recursive: true, force: true }); }
    });
    it('does not stop at the first failure; a failed check gets one lone rerun, a real failure still fails (8.12.2026)', () => {
        const dir = project([
            "check bad bash -c 'exit 1'",
            "check flaky bash -c 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; [ $n -ne 1 ]'",
            "check later bash -c 'echo yes > later'",
        ]);
        const ok = project(["check flaky bash -c 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; [ $n -ne 1 ]'"]);
        try {
            const r = run(dir, '--jobs', '1');
            expect(r.status).not.toBe(0);
            expect(r.stdout).toMatch(/check 'bad' failed/);
            expect(r.stdout).not.toMatch(/check 'flaky' failed/);
            expect(fs.existsSync(path.join(dir, 'later'))).toBe(true);
            const r2 = run(ok);
            expect(r2.status).toBe(0);
            expect(r2.stdout).toMatch(/passed only when run again alone .*: flaky/);
        } finally { for (const d of [dir, ok]) fs.rmSync(d, { recursive: true, force: true }); }
    });
    it('a check the project refused because its own release is running waits for that release and runs again (8.12.2026)', () => {
        // the "release" ends a second after the check is first refused; a strict (repeated) check gets no ordinary rerun
        const busy = "check ring bash -c 'if [ ! -e seen ]; then touch seen running; (sleep 1; rm -f running) & echo \"REFUSED: the release of abc1234 runs since 21:14:28; nothing heavy beside it (wait for $PWD/running to go)\"; exit 1; fi; [ ! -e running ]'";
        const real = "check bad bash -c 'echo REFUSED: something else; exit 1'";
        const dir = project([busy]);
        const other = project([real]);
        try {
            const r = spawnSync('bash', [SCRIPT, '--repeat', 'ring=1'], { cwd: dir, encoding: 'utf8', env: { ...baseEnv, FACTORY_PY: 'python3', FACTORY_BUSY_POLL_SECONDS: '0.2' } });
            expect(r.status, r.stdout).toBe(0);
            const r2 = run(other, '--jobs', '1');
            expect(r2.status).not.toBe(0);
            expect(r2.stdout).toMatch(/check 'bad' failed/);
        } finally { for (const d of [dir, other]) fs.rmSync(d, { recursive: true, force: true }); }
    });
    it('--swap runs one check with a word replaced: the shadow runs the gate on saved answers, no model (12.12.2026)', () => {
        const dir = project(['check gate bash -c \'echo "$1" > gate-mode; [ "$1" = --playback ]\' _ --gate', 'check other bash -c "echo --gate > other"']);
        try {
            expect(run(dir).status).not.toBe(0);                     // as the release runs it: --gate
            const r = run(dir, '--swap', 'gate:--gate=--playback');
            expect(r.status, r.stdout).toBe(0);
            expect(r.stdout).toMatch(/swapped: gate: --gate -> --playback/);
            expect(fs.readFileSync(path.join(dir, 'gate-mode'), 'utf8').trim()).toBe('--playback');
            expect(fs.readFileSync(path.join(dir, 'other'), 'utf8').trim()).toBe('--gate');   // other checks untouched
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    it('--narrow/--when with the change\'s files: a slow check runs only when the change touches its globs or its own file; FACTORY_ONLY runs only the named ones (12.12.2026)', () => {
        const dir = project([
            'check unit bash -c "echo unit >> ran"',
            'check gate bash -c "echo gate >> ran"',
            'check zones bash tests/zones_check.sh',
            'check picks bash tests/picks_check.sh',
        ]);
        fs.mkdirSync(path.join(dir, 'tests'));
        for (const n of ['zones', 'picks']) fs.writeFileSync(path.join(dir, 'tests', `${n}_check.sh`), `echo ${n} >> ran\n`);
        const changed = path.join(dir, 'changed.txt');
        const go = (files, extra = {}) => {
            fs.writeFileSync(changed, files.join('\n') + '\n'); fs.rmSync(path.join(dir, 'ran'), { force: true });
            const r = spawnSync('bash', [SCRIPT, '--narrow', '_check\\.sh', '--when', 'web/* desk/parts/*/web/*'], { cwd: dir, encoding: 'utf8',
                env: { ...baseEnv, FACTORY_LOAD: '0', FACTORY_PY: 'python3', FACTORY_CHANGED: changed, ...extra } });
            expect(r.status, r.stdout).toBe(0);
            return [fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split('\n').sort(), r.stdout];
        };
        try {
            const [prompt, said] = go(['desk/sheet.md']);
            expect(prompt).toEqual(['gate', 'unit']);
            expect(said).toMatch(/left out, the change does not touch them: zones picks/);
            expect(go(['desk/parts/next/web/next.js'])[0]).toEqual(['gate', 'picks', 'unit', 'zones']);
            expect(go(['tests/zones_check.mjs'])[0]).toEqual(['gate', 'unit', 'zones']);
            expect(go(['desk/sheet.md'], { FACTORY_ONLY: 'gate,picks' })[0]).toEqual(['gate', 'picks']);
            // Without the change's files (the release itself), every check runs.
            fs.rmSync(path.join(dir, 'ran'), { force: true });
            expect(spawnSync('bash', [SCRIPT, '--narrow', '_check\\.sh', '--when', 'web/*'], { cwd: dir, encoding: 'utf8', env: { ...baseEnv, FACTORY_LOAD: '0', FACTORY_PY: 'python3' } }).status).toBe(0);
            expect(fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split('\n').sort()).toEqual(['gate', 'picks', 'unit', 'zones']);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    it('a busy machine runs at most 2 checks at once (9.12.2026)', () => {
        const dir = project(['check one bash -c "echo 1 >> ran"', 'check two bash -c "echo 2 >> ran"', 'check three bash -c "echo 3 >> ran"']);
        try {
            const busy = spawnSync('bash', [SCRIPT, '--jobs', '4'], { cwd: dir, encoding: 'utf8', env: { ...baseEnv, FACTORY_PY: 'python3', FACTORY_LOAD: '999' } });
            expect(busy.status).toBe(0);
            expect(busy.stdout).toMatch(/2 checks at a time instead of 4/);
            const calm = spawnSync('bash', [SCRIPT, '--jobs', '4'], { cwd: dir, encoding: 'utf8', env: { ...baseEnv, FACTORY_PY: 'python3', FACTORY_LOAD: '0' } });
            expect(calm.stdout).not.toMatch(/at a time/);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});
