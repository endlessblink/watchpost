'use strict';
// The PC's half of the board door (modules/board-door.js): bring what cloud agents logged on the hub onto the real
// board, and tell the hub what the board shows. Runs every minute from a user timer (bin/wp-board pull).
// Everything outside is injected so the logic can be tested without a hub or a board:
//   hub:   { pending() -> {tasks, open}, applied(body), boardStatus(body) }
//   board: { projectRoot(name) -> root|null, apply(op) -> {id}, statuses(name, keys) -> {key: status} }
// A transient failure (board or hub not answering) leaves the change waiting on the hub for the next run;
// a refusal (bad project, bad title) is reported back so the agent sees it in its task.

// The board's own words: it has no "blocked" or "cancelled".
function boardOp(t, root) {
    const cancelled = t.status === 'cancelled';
    const why = [
        cancelled ? `Cancelled${t.superseded_by ? `, superseded by ${t.superseded_by}` : ''}.` : '',
        t.note || '',
        `(logged by ${t.updated_by} through the board door)`,
    ].filter(Boolean).join(' ');
    return {
        kind: 'add', project: root, key: t.key, title: t.title,
        status: cancelled ? 'done' : t.status, priority: t.priority, why: why.slice(0, 6500),
    };
}

async function pullOnce({ hub, board, isTransient = () => false, log = () => {} }) {
    const out = { applied: 0, refused: 0, waiting: 0, boardChanges: 0 };
    const { tasks = [], open = [] } = await hub.pending();
    for (const t of tasks) {
        const root = await board.projectRoot(t.project);
        if (!root) {
            await hub.applied({ project: t.project, key: t.key, version: t.version, error: `"${t.project}" is not a project on the Watchpost board yet (ask Noam to add it)` });
            out.refused++;
            continue;
        }
        try {
            const r = await board.apply(boardOp(t, root));
            await hub.applied({ project: t.project, key: t.key, version: t.version, board_id: r && r.id });
            out.applied++;
        } catch (e) {
            if (isTransient(e)) { out.waiting++; log(`${t.project}/${t.key}: waiting (${e.message})`); continue; }
            await hub.applied({ project: t.project, key: t.key, version: t.version, error: e.message });
            out.refused++;
        }
    }
    // Read back what the board shows for every task still open on the hub (Noam may have moved it himself).
    const byProject = new Map();
    for (const o of open) byProject.set(o.project, [...(byProject.get(o.project) || []), o.key]);
    for (const [project, keys] of byProject) {
        try {
            const statuses = await board.statuses(project, keys);
            if (Object.keys(statuses).length) {
                const r = await hub.boardStatus({ project, statuses });
                out.boardChanges += (r && r.changed) || 0;
            }
        } catch (e) { log(`${project}: could not read the board (${e.message})`); }
    }
    return out;
}

module.exports = { pullOnce, boardOp };
