// Changing the priority of TASK-1 changed TASK-12, whichever came first in the plan (found 25.12.2026).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

const PLAN = ['# plan', '', '### TASK-12: Twelve', '', '**Priority**: P1', '**Status**: Backlog', '', '### TASK-1: One', '',
    '**Priority**: P2 | **Status**: Backlog', '', '#### Notes', 'Priority is free text here', '', '#### ~~TASK-3~~ — Three', '**Status**: Done', '',
    '```', '### TASK-1: an example', '**Priority**: P3', '```', ''].join('\n');
let s;
beforeAll(async () => { s = await liveServer({ demo: PLAN, other: PLAN }); }, 60000);
afterAll(() => s?.stop());

describe('one field of one task', () => {
    it('changes the priority of that task only', async () => {
        const r = await s.post('/api/task/TASK-1?project=demo', { property: 'priority', value: 'P0' });
        expect(r).toMatchObject({ status: 200, body: { success: true } });
        expect(s.plan('demo')).toBe(PLAN.replace('**Priority**: P2 |', '**Priority**: P0 |'));
        expect(s.plan('other')).toBe(PLAN);
    });
    it('gives a task with no priority one, also under a "####" header', async () => {
        const r = await s.post('/api/task/TASK-3?project=other', { property: 'priority', value: 'P1' });
        expect(r.status).toBe(200);
        expect(s.plan('other')).toBe(PLAN.replace('Three\n', 'Three\n**Priority**: P1\n'));
        const { body } = await s.get('/api/tasks/list?project=other');
        expect(body.tasks.find(t => t.id === 'TASK-3').priority).toBe('P1');
    });
    it('sets the complexity, once, and changes it the next time', async () => {
        for (const value of ['Low', 'High']) expect((await s.post('/api/task/TASK-12/complexity?project=other', { complexity: value })).status).toBe(200);
        expect(s.plan('other').match(/\*\*Complexity\*\*: .*/g)).toEqual(['**Complexity**: High']);
    });
    it('refuses an unknown task and a value that would add lines, and writes nothing', async () => {
        const before = s.plan('demo');
        expect((await s.post('/api/task/TASK-2?project=demo', { property: 'priority', value: 'P0' })).status).toBe(404);
        expect((await s.post('/api/task/TASK-.*?project=demo', { property: 'priority', value: 'P0' })).status).toBe(404);
        expect((await s.post('/api/task/TASK-1?project=demo', { property: 'priority', value: 'P0\n### TASK-9: x' })).status).toBe(400);
        expect(s.plan('demo')).toBe(before);
    });
});
