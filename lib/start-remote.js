'use strict';
// Which git remote the "start:" line of `wp-task next|claim` fetches from (Noam 19.12.2026).
// The Assembly Line's repos.json says which GitHub repo is a project's real one (TermFleet: termfleet-private, while
// its origin is the old public copy). Use the local remote that points there; fall back to origin when none is set.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function reposFile() {
    return process.env.MERGE_GUARD_REPOS || path.join(os.homedir(), '.config', 'merge-guard', 'repos.json');
}

function real(p) {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** "https://github.com/a/b.git" or "git@github.com:a/b" -> "a/b" (lower case), else null. */
function slugOf(url) {
    const m = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
    return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** Remotes of a repo as { name: url }. */
function gitRemotes(project) {
    try {
        const out = execFileSync('git', ['-C', project, 'remote', '-v'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const remotes = {};
        for (const line of out.split('\n')) {
            const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line);
            if (m) remotes[m[1]] = m[2];
        }
        return remotes;
    } catch { return {}; }
}

function remoteHasHead(project, remote) {
    try {
        execFileSync('git', ['-C', project, 'symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`], { stdio: 'ignore' });
        return true;
    } catch { return false; }
}

/**
 * Pure choice. config = parsed repos.json; remotes = { name: url }.
 * 1. The repos.json entry whose live.git / live.project is this folder names the repo.
 * 2. Otherwise, exactly one local remote whose repo is listed in repos.json.
 * 3. Otherwise origin.
 */
function chooseRemote(project, config, remotes) {
    const repos = (config && config.repos) || {};
    const here = real(project);
    const bySlug = {};
    for (const [name, url] of Object.entries(remotes || {})) { const s = slugOf(url); if (s) bySlug[s] = name; }
    for (const [slug, entry] of Object.entries(repos)) {
        const live = entry && entry.live;
        if (!live) continue;
        if ([live.git, live.project].some(p => p && real(p) === here) && bySlug[slug.toLowerCase()]) return bySlug[slug.toLowerCase()];
    }
    const listed = Object.keys(repos).map(s => s.toLowerCase()).filter(s => bySlug[s]).map(s => bySlug[s]);
    const unique = [...new Set(listed)];
    if (unique.length === 1) return unique[0];
    return 'origin';
}

/** { remote, base } for the start line, e.g. { remote: 'private', base: 'private/main' }. */
function startRemote(project, opts = {}) {
    let config = opts.config;
    if (config === undefined) { try { config = JSON.parse(fs.readFileSync(opts.reposFile || reposFile(), 'utf8')); } catch { config = null; } }
    const remotes = opts.remotes || gitRemotes(project);
    const remote = chooseRemote(project, config, remotes);
    const hasHead = opts.hasHead !== undefined ? opts.hasHead : remoteHasHead(project, remote);
    return { remote, base: hasHead || remote === 'origin' ? `${remote}/HEAD` : `${remote}/main` };
}

function startLine(project, worktree, branch, opts) {
    const { remote, base } = startRemote(project, opts);
    return `git -C ${project} fetch -q ${remote} && git -C ${project} worktree add ${worktree} -b ${branch} ${base}`;
}

module.exports = { slugOf, chooseRemote, startRemote, startLine };
