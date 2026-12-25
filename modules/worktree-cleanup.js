'use strict';
// Removes old agent worktrees (<project>/.agent-worktrees/*) and their merged bd-* branches, and never anything that
// holds unsaved work: git itself refuses to remove a worktree with changed or new files, and `branch -d` refuses a
// branch that is not merged. What git refuses is kept and reported.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// { cleaned, kept, skipped, failed }; dryRun: `cleaned` is what would be removed, nothing changes.
function cleanupStaleWorktrees(projectRoot, maxAgeHours = 24, { dryRun = false, now = Date.now() } = {}) {
    const dir = path.join(projectRoot, '.agent-worktrees');
    const results = { cleaned: [], kept: [], skipped: [], failed: [] };
    if (!fs.existsSync(dir)) return results;
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const name = entry.name, worktree = path.join(dir, name);
        try {
            const ageHours = Math.round((now - fs.statSync(worktree).mtimeMs) / 3600000);
            if (now - fs.statSync(worktree).mtimeMs <= maxAgeHours * 3600000) { results.skipped.push({ name, ageHours }); continue; }
            // A plain folder (not a worktree) would answer for the project around it.
            if (fs.realpathSync(git(worktree, 'rev-parse', '--show-toplevel').trim()) !== fs.realpathSync(worktree)) {
                results.kept.push({ name, ageHours, why: 'not a git worktree' }); continue;
            }
            if (git(worktree, 'status', '--porcelain').trim()) { results.kept.push({ name, ageHours, why: 'unsaved work' }); continue; }
            // Commits on no branch would be lost with the worktree.
            if (!git(worktree, 'branch', '--contains', 'HEAD', '--format=%(refname)').split('\n').some(b => b.startsWith('refs/heads/'))) {
                results.kept.push({ name, ageHours, why: 'commits on no branch' }); continue;
            }
            if (!dryRun) git(projectRoot, 'worktree', 'remove', worktree);
            results.cleaned.push({ name, ageHours });
        } catch (e) {
            results.failed.push({ name, error: String(e.stderr || e.message).trim().slice(0, 300) });
        }
    }
    if (!dryRun) {
        try {
            git(projectRoot, 'worktree', 'prune');
            for (const branch of git(projectRoot, 'branch', '--list', 'bd-*', '--format=%(refname:short)').split('\n').filter(Boolean)) {
                const id = branch.slice(3);
                if (fs.existsSync(path.join(dir, id)) || fs.existsSync(path.join(dir, `orch-${id}`))) continue;
                try { git(projectRoot, 'branch', '-d', branch); } catch { /* not merged, or in use: kept */ }
            }
        } catch (e) { console.warn('[Cleanup] branches:', e.message); }
    }
    if (results.cleaned.length || results.kept.length || results.failed.length) {
        console.log(`[Cleanup]${dryRun ? ' (look only)' : ''} ${results.cleaned.length} cleaned, ${results.kept.length} kept, ${results.failed.length} failed`);
    }
    return results;
}

module.exports = { cleanupStaleWorktrees };
