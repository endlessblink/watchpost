import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { init } = require('../../modules/factory/init.js');

let dir;
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-init-')); git('init', '-q'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('install kit', () => {
    it('a node project gets its commands, protected tests, ignored private copies and a plan file', () => {
        write('package.json', JSON.stringify({ name: 'x', scripts: { test: 'vitest run', build: 'vite build' } }));
        write('package-lock.json', '{}');
        write('tests/a.test.js', '');
        git('add', '-A');
        const r = init(dir);
        const s = JSON.parse(fs.readFileSync(path.join(dir, '.watchpost/factory.json'), 'utf8'));
        expect(r.kind).toBe('node');
        expect(s).toMatchObject({ setup: 'npm ci', check: { quick: 'npm run test', full: 'npm run test' }, smoke: 'npm run build', protected: ['tests/', '.watchpost/factory.json'] });
        expect(r.wrote).toEqual(['.watchpost/factory.json', 'MASTER_PLAN.md', '.gitignore']);
        expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('.worktrees/');
        expect(r.result.items.some(i => i.say.includes('Private copies (.worktrees/) are ignored'))).toBe(true);
    });

    it('a python project with pytest is detected', () => {
        write('pyproject.toml', '[project]\nname="x"\n[tool.pytest.ini_options]\n');
        write('tests/test_a.py', 'def test_a(): pass\n');
        git('add', '-A');
        const r = init(dir);
        const s = JSON.parse(fs.readFileSync(path.join(dir, '.watchpost/factory.json'), 'utf8'));
        expect(r.kind).toBe('python');
        expect(s.check.full).toBe('.venv/bin/python -m pytest -q');
    });

    it('a project without tests is drafted but plainly not ready', () => {
        write('package.json', JSON.stringify({ name: 'x', scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
        git('add', '-A');
        const r = init(dir);
        expect(r.result.ready).toBe(false);
        expect(r.result.items.filter(i => i.level === 'missing').map(i => i.say).join('\n')).toContain('No "check.full"');
    });

    it('keeps an existing settings file and unhides it from a .watchpost/ ignore rule', () => {
        write('.gitignore', '.watchpost/\n');
        write('.watchpost/factory.json', '{"version":1,"name":"mine"}');
        init(dir);
        expect(JSON.parse(fs.readFileSync(path.join(dir, '.watchpost/factory.json'), 'utf8')).name).toBe('mine');
        expect(spawnSync('git', ['check-ignore', '-q', '.watchpost/factory.json'], { cwd: dir }).status).toBe(1); // 1 = not ignored
    });
});
