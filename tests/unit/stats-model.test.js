// The Stats screen counts the same tasks the Board shows (25.12.2026: it read the title column as the status).
import { describe, expect, it } from 'vitest';
import { statsFromTasks } from '../../stats/model.js';

const task = (id, status, priority = 'P2', more = {}) => ({ id, title: `Title of ${id}`, status, priority, ...more });

describe('Stats numbers from the task list', () => {
    it('counts every status the way the Board does', () => {
        const s = statsFromTasks([task('TASK-1', 'in_progress'), task('TASK-2', 'review'), task('TASK-3', 'paused'), task('TASK-4', 'planned', 'P1'),
            task('BUG-5', 'open', 'P3'), task('FEATURE-6', 'closed'), task('ROAD-7', 'done', '')]);
        expect(s.health).toMatchObject({ completion: 29, activeCount: 5, openBugs: 1, status: 'warning' });
        expect(s.active.map(t => [t.id, t.status])).toEqual([['TASK-1', 'progress'], ['TASK-3', 'progress'], ['TASK-2', 'monitoring'], ['TASK-4', 'todo'], ['BUG-5', 'todo']]);
        expect(s.active[0].title).toBe('Title of TASK-1');
        expect(s.types.tasks).toMatchObject({ total: 5, done: 1 });
        expect(s.types.roads).toMatchObject({ total: 1, done: 1 });
        expect(s.priorities).toEqual({ p1: { done: 0, open: 1 }, p2: { done: 1, open: 3 }, p3: { done: 0, open: 1 } });
    });
    it('puts up to five planned tasks under "Up next": high priority first, bugs before tasks, low left out', () => {
        const s = statsFromTasks([task('TASK-1', 'planned', 'P3'), task('TASK-2', 'planned'), task('BUG-3', 'planned'), task('TASK-4', 'planned', 'high'),
            task('TASK-5', 'planned'), task('TASK-6', 'planned'), task('TASK-7', 'planned')]);
        expect(s.workOnNext.map(t => t.id)).toEqual(['TASK-4', 'BUG-3', 'TASK-2', 'TASK-5', 'TASK-6']);
    });
    it('lists the latest finished first', () => {
        const s = statsFromTasks([task('TASK-1', 'done', 'P2', { closed_at: '2026-12-01T10:00:00Z' }), task('TASK-2', 'done', 'P2', { closed_at: '2026-12-20T10:00:00Z' })]);
        expect(s.completed.map(t => [t.id, t.date])).toEqual([['TASK-2', '2026-12-20'], ['TASK-1', '2026-12-01']]);
    });
    it('is calm about an empty project', () => {
        expect(statsFromTasks([]).health).toMatchObject({ completion: 0, status: 'good' });
    });
});
