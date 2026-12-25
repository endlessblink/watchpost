// The hourly worktree cleanup deleted unsaved work and unmerged branches, and any page could start it (25.12.2026).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

let s, root;
const dir = name => path.join(root, '.agent-worktrees', name);
const old = name => { const t = new Date(Date.now() - 48 * 3600000); fs.utimesSync(dir(name), t, t); };
const git = (...args) => s.git(root, ...args);
beforeAll(async () => {
    s = await liveServer({ demo: '# demo\n' });
    root = s.roots.demo;
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'start');
    for (const name of ['clean', 'unsaved', 'unmerged', 'fresh']) git('worktree', 'add', '-q', dir(name), '-b', `bd-${name}`);
    git('worktree', 'add', '-q', '--detach', dir('loose'));
    for (const name of ['unmerged', 'loose']) s.git(dir(name), 'commit', '-q', '--allow-empty', '-m', `work of ${name}`);
    fs.writeFileSync(path.join(dir('unsaved'), 'new.txt'), 'work');
    fs.mkdirSync(dir('plain')); fs.writeFileSync(path.join(dir('plain'), 'notes.txt'), 'work');
    git('branch', 'bd-merged');
    for (const name of ['clean', 'unsaved', 'unmerged', 'loose', 'plain']) old(name);
}, 60000);
afterAll(() => s?.stop());
const names = list => list.map(x => x.name).sort();

describe('cleaning old agent worktrees', () => {
    it('a GET only looks', async () => {
        const { body } = await s.get(`/api/cleanup-worktrees?projectRoot=${encodeURIComponent(root)}`);
        expect(names(body.cleaned)).toEqual(['clean', 'unmerged']);
        expect(fs.readdirSync(path.join(root, '.agent-worktrees')).length).toBe(6);
    });
    it('refuses a folder that is not a registered project', async () => {
        expect((await s.post('/api/cleanup-worktrees', { projectRoot: path.dirname(root) })).status).toBe(400);
    });
    it('removes what holds nothing unsaved, and keeps the rest and every commit', async () => {
        const { body } = await s.post('/api/cleanup-worktrees', { projectRoot: root, maxAgeHours: 24 });
        expect(names(body.cleaned)).toEqual(['clean', 'unmerged']);
        expect(names(body.kept)).toEqual(['loose', 'plain', 'unsaved']);
        expect(names(body.skipped)).toEqual(['fresh']);
        expect(fs.readdirSync(path.join(root, '.agent-worktrees')).sort()).toEqual(['fresh', 'loose', 'plain', 'unsaved']);
        expect(fs.readFileSync(path.join(dir('unsaved'), 'new.txt'), 'utf8')).toBe('work');
        expect(git('branch', '--format=%(refname:short)').trim().split('\n').sort()).toEqual(['bd-fresh', 'bd-unmerged', 'bd-unsaved', 'main']);
    });
    it('also with force', async () => {
        const { body } = await s.post('/api/cleanup-worktrees', { projectRoot: root, force: true });
        expect(names(body.cleaned)).toEqual(['fresh']);
        expect(fs.existsSync(path.join(dir('unsaved'), 'new.txt'))).toBe(true);
    });
});
