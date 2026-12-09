'use strict';
// After each attempt the factory removes its OWN old attempt copies and branches (9.12.2026: 13 factory branches were
// left in the Desk). Only branches the factory recorded in its runs table and named factory/...; never anything else.
// Kept: the joined one, the newest ended one that was not joined (the last failure, for a look), and every run still
// building or waiting to be checked or joined. Before a branch is removed its commit is kept under
// refs/factory-archive/<task>/a<attempt>, so nothing is lost.
const fs = require('fs');
const { spawnSync } = require('child_process');

const ACTIVE = ['building', 'built', 'checked', 'judge-stuck'];
const g = (repo, ...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });

function tidyAttempts(store, { project, repo, task }) {
    if (!repo || !fs.existsSync(repo)) return [];
    const runs = store.db.prepare('SELECT * FROM runs WHERE project=? AND task=? ORDER BY id').all(project, task);
    const keep = new Set(runs.filter(r => r.status === 'joined' || ACTIVE.includes(r.status)).map(r => r.id));
    const lastFailed = [...runs].reverse().find(r => r.ended_at && r.status !== 'joined' && !ACTIVE.includes(r.status));
    if (lastFailed) keep.add(lastFailed.id);
    const removed = [];
    for (const r of runs) {
        if (keep.has(r.id) || !/^factory\//.test(r.branch)) continue;
        const sha = g(repo, 'rev-parse', '--verify', '-q', `refs/heads/${r.branch}^{commit}`).stdout.trim();
        if (!sha) continue; // already gone
        const archive = `refs/factory-archive/${task}/a${r.attempt}`;
        if (g(repo, 'update-ref', archive, sha).status !== 0) continue; // never remove what could not be kept
        if (r.copy && fs.existsSync(r.copy)) g(repo, 'worktree', 'remove', '--force', r.copy);
        g(repo, 'worktree', 'prune');
        if (g(repo, 'branch', '-D', r.branch).status === 0) removed.push({ branch: r.branch, archive, sha });
    }
    if (removed.length) store.event(project, task, 'tidied', removed.map(x => `${x.branch} -> ${x.archive}`).join('; '));
    return removed;
}

module.exports = { tidyAttempts };
