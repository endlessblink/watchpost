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
const run = (dir, ...args) => spawnSync('bash', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, FACTORY_PY: 'python3' } });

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
});
