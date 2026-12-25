// Twelve agents adding a task at the same moment: ten tasks were lost and ids were given twice (found 25.12.2026).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

const task = n => `### TASK-${n}: number ${n}\n\n**Priority**: P2\n**Status**: Planned\n`;
let s;
beforeAll(async () => { s = await liveServer({ adds: `# plan\n\n## Active Tasks\n\n${task(1)}`, statuses: `# plan\n\n${[1, 2, 3, 4, 5, 6].map(task).join('\n')}` }); }, 60000);
afterAll(() => s?.stop());

describe('writes to one plan at the same moment', () => {
    it('keeps every added task, each with its own id', async () => {
        const answers = await Promise.all([...Array(12)].map((_, i) => s.post('/api/task/add', { title: `added ${i}`, project: 'adds' })));
        expect(answers.map(a => a.status)).toEqual(Array(12).fill(200));
        const ids = answers.map(a => a.body.task.id);
        expect(new Set(ids).size).toBe(12);
        const plan = s.plan('adds');
        for (const a of answers) expect(plan).toContain(`### ${a.body.task.id}: ${a.body.task.title}\n`);
        expect(plan).toContain(task(1));
    });
    it('keeps every status change', async () => {
        const ids = [1, 2, 3, 4, 5, 6].map(n => `TASK-${n}`);
        const answers = await Promise.all(ids.map(id => s.post(`/api/task/${id}/status?project=statuses`, { status: 'done' })));
        expect(answers.map(a => a.status)).toEqual(ids.map(() => 200));
        const { body } = await s.get('/api/tasks/list?project=statuses');
        expect(Object.fromEntries(body.tasks.map(t => [t.id, t.status]))).toEqual(Object.fromEntries(ids.map(id => [id, 'done'])));
    }, 60000);
});
