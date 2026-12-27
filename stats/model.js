'use strict';
// The Stats screen's numbers, from the same task list the Board shows (/api/tasks/list), so the two always agree.
// Reading them out of MASTER_PLAN.md took the title column for the status: finished tasks counted as open, titles
// were lost, and "Up next" was always empty (25.12.2026). Loaded by stats/index.html and by its test.
(function (root) {
    const KINDS = { TASK: 'tasks', FEATURE: 'tasks', INQUIRY: 'tasks', BUG: 'bugs', ROAD: 'roads', ISSUE: 'issues', IDEA: 'ideas' };
    const STARTED = { in_progress: 'progress', paused: 'progress', review: 'monitoring' };
    const LEVEL = { high: 0, medium: 1, low: 2 };

    function level(priority) {
        const p = String(priority || '').toUpperCase();
        if (/P0|P1|CRITICAL|HIGH/.test(p)) return 'high';
        if (/P2|MEDIUM/.test(p)) return 'medium';
        return 'low';
    }

    function statsFromTasks(tasks) {
        const data = {
            health: {}, active: [], workOnNext: [], completed: [], openBugs: [],
            priorities: { p1: { done: 0, open: 0 }, p2: { done: 0, open: 0 }, p3: { done: 0, open: 0 } },
            types: {
                tasks: { total: 0, done: 0, label: 'Tasks' }, bugs: { total: 0, done: 0, label: 'Bugs' },
                roads: { total: 0, done: 0, label: 'Roadmap' }, issues: { total: 0, done: 0, label: 'Issues' },
                ideas: { total: 0, done: 0, label: 'Ideas' },
            },
        };
        const finished = [];
        for (const t of tasks) {
            const prefix = String(t.id).split('-')[0].toUpperCase();
            const kind = KINDS[prefix] || 'tasks';
            const done = t.status === 'done' || t.status === 'closed';
            const type = prefix.toLowerCase();
            const title = t.title || t.id;
            data.types[kind].total++;
            if (done) data.types[kind].done++;
            // A task without a priority is in no priority row, as before.
            const row = /P0|P1|CRITICAL|HIGH/i.test(t.priority || '') ? 'p1' : /P2|MEDIUM/i.test(t.priority || '') ? 'p2' : /P3|LOW/i.test(t.priority || '') ? 'p3' : null;
            if (row) data.priorities[row][done ? 'done' : 'open']++;
            if (done) { finished.push({ id: t.id, title, type, date: t.closed_at ? String(t.closed_at).slice(0, 10) : '', at: t.closed_at || t.updated_at || '' }); continue; }
            const started = STARTED[t.status];
            data.active.push({ id: t.id, title, status: started || 'todo', files: '' });
            if (!started && level(t.priority) !== 'low') data.workOnNext.push({ id: t.id, title, priority: level(t.priority), type, status: 'planned' });
            if (kind === 'bugs') data.openBugs.push({ id: t.id, title, priority: level(t.priority), notes: '' });
        }
        const order = { progress: 0, monitoring: 1, todo: 2 };
        data.active.sort((a, b) => order[a.status] - order[b.status]);
        data.workOnNext.sort((a, b) => LEVEL[a.priority] - LEVEL[b.priority] || (b.type === 'bug') - (a.type === 'bug'));
        data.workOnNext = data.workOnNext.slice(0, 5);
        data.completed = finished.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 15);

        const openP1 = data.priorities.p1.open;
        const openBugs = data.openBugs.length;
        const [status, message] = openP1 >= 3 ? ['critical', `${openP1} critical items need attention`]
            : openBugs >= 5 ? ['critical', `${openBugs} bugs need fixing`]
            : openP1 >= 1 || openBugs >= 3 ? ['warning', 'Some high-priority items pending']
            : ['good', 'Project is progressing well'];
        data.health = { status, message, openBugs, activeCount: data.active.length,
            completion: tasks.length ? Math.round(finished.length / tasks.length * 100) : 0 };
        return data;
    }

    if (typeof module === 'object' && module.exports) module.exports = { statsFromTasks };
    else root.StatsModel = { statsFromTasks };
})(typeof window === 'undefined' ? globalThis : window);
