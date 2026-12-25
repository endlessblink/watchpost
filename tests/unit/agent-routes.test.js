// A task id in the merge route ran as a shell command, and a claim said "not found" after changing the task (25.12.2026).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

let s, repo;
beforeAll(async () => {
    s = await liveServer({ demo: '# demo\n\n### TASK-1: One\n\n**Status**: Planned\n\n### TASK-2: Two\n\n**Status**: Planned\n' });
    repo = path.dirname(s.app); // the routes merge in the folder Watchpost is installed in
    s.git(repo, 'init', '-q', '-b', 'main'); s.git(repo, 'commit', '-q', '--allow-empty', '-m', 'start');
    s.git(repo, 'config', 'user.name', 't'); s.git(repo, 'config', 'user.email', 't@example.invalid');
}, 60000);
afterAll(() => s?.stop());
const status = async id => (await s.get('/api/tasks/list?project=demo')).body.tasks.find(t => t.id === id).status;

describe('merge', () => {
    it('never runs what is in the id', async () => {
        const mark = path.join(s.tmp, 'ran');
        for (const id of [`x;touch ${mark};`, `$(touch ${mark})`, '--abort', '../x']) {
            expect((await s.post(`/api/beads/merge/${encodeURIComponent(id)}?project=demo`)).status, id).toBe(400);
        }
        expect(fs.existsSync(mark)).toBe(false);
    });
    it('still merges a task\'s branch', async () => {
        s.git(repo, 'checkout', '-q', '-b', 'bd-TASK-2'); s.git(repo, 'commit', '-q', '--allow-empty', '-m', 'the work'); s.git(repo, 'checkout', '-q', 'main');
        expect((await s.post('/api/beads/merge/TASK-2?project=demo')).status).toBe(200);
        expect(s.git(repo, 'log', '--format=%s').split('\n')).toEqual(expect.arrayContaining(['Merge bd-TASK-2: Task completed', 'the work']));
    });
});

describe('claim', () => {
    it('refuses to start an agent and leaves the task as it was', async () => {
        expect((await s.post('/api/beads/claim/TASK-1?project=demo', { autoStart: true })).status).toBe(501);
        expect(await status('TASK-1')).toBe('planned');
    });
    it('claims a task and says so; an unknown one is not found', async () => {
        expect(await s.post('/api/beads/claim/TASK-1?project=demo')).toMatchObject({ status: 200, body: { success: true, status: 'in_progress' } });
        expect(await status('TASK-1')).toBe('in_progress');
        expect((await s.post('/api/beads/claim/TASK-99?project=demo')).status).toBe(404);
    });
});
