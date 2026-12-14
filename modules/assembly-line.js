'use strict';
// Which projects Assembly Line (the PC runner that checks, merges and releases, ex merge-guard) works on.
// Noam 14.12.2026: "אולי שתהיה דרך לבחור ויזואלית את הפרויקטים שאני רוצה" ... "אפשר לחבר אותו לווטצ'פוסט אולי?"
// One switch per project, in Watchpost. Kept in its own file, not in projects.json (that file is edited by hand and by
// other tools), keyed by the project's name with its folder kept too: a renamed project is found again by a name in its
// `aliases` or by its folder. A project that is not in the file is off; nothing here ever turns all projects on.
// Each entry may list `previousRepos`: other names the project answers to (a repo renamed on GitHub, or a second repo
// of the same project). The runner accepts those names too, so a repo whose folder remote and repos.json key are
// renamed one after the other never reads as off in between.
//   GET  /api/assembly-line/projects        every project that has a GitHub repo, with on/off (the runner reads this)
//   POST /api/assembly-line/projects/:name  {"on": true|false}: only Noam (his key, a paired phone) or a Watchpost page;
//                                           an agent's key may not flip it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function storeFile(env = process.env) {
    return env.WATCHPOST_ASSEMBLY_LINE_FILE || path.join(env.HOME || os.homedir(), '.local', 'share', 'watchpost', 'assembly-line.json');
}

function readStore(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { projects: data.projects && typeof data.projects === 'object' ? data.projects : {}, changes: Array.isArray(data.changes) ? data.changes : [] };
    } catch { return { projects: {}, changes: [] }; }
}

function writeStore(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n');
    fs.renameSync(tmp, file);
}

// "owner/name" of a GitHub remote URL, else null.
function githubRepo(url) {
    const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
    return m ? `${m[1]}/${m[2]}` : null;
}

// The project folder's origin, kept a few minutes (the list is long).
function makeRemoteReader({ ttlMs = 5 * 60 * 1000, now = Date.now,
    run = root => execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }) } = {}) {
    const cache = new Map();
    return root => {
        if (!root) return null;
        const hit = cache.get(root);
        if (hit && now() - hit.at < ttlMs) return hit.repo;
        let repo = null;
        try { repo = githubRepo(run(root)); } catch { repo = null; }
        cache.set(root, { at: now(), repo });
        return repo;
    };
}

const namesOf = project => [project.name, ...(Array.isArray(project.aliases) ? project.aliases : [])].filter(Boolean);

// The stored entry of a project and its key: by its name, then a name in its aliases, then its folder.
function findEntry(store, project) {
    for (const n of namesOf(project)) if (store.projects[n]) return [n, store.projects[n]];
    if (project.root) for (const [n, e] of Object.entries(store.projects)) if (e && e.root === project.root) return [n, e];
    return [null, null];
}

// What the screen and the runner see: one row per GitHub repo of the owner's own (and any project that is on), the
// ones on first. Several Watchpost projects can sit in one repo (sub-folders): the one that is on, else the one at the
// top of the repo, stands for it. `owner` (Watchpost's own GitHub owner) leaves out clones of other people's repos.
function listSelection(projects, store, repoOf, { owner = null } = {}) {
    const byRepo = new Map();
    const out = [];
    for (const p of projects) {
        const [, e] = findEntry(store, p);
        const on = !!(e && e.on === true);
        const repo = repoOf(p.root);
        const mine = repo && (!owner || repo.split('/')[0].toLowerCase() === owner.toLowerCase());
        if (!on && (!mine || p.archived)) continue;
        const previous = Array.isArray(e?.previousRepos) ? e.previousRepos.filter(r => typeof r === 'string' && r !== repo) : [];
        const row = { project: p.name, label: e?.label || null, repo, repos: [repo, ...previous].filter(Boolean), root: p.root || null,
            on, changedAt: e?.at || null, changedBy: e?.by || null };
        const key = repo ? repo.toLowerCase() : `project:${p.name}`;
        const seen = byRepo.get(key);
        if (seen) {
            const better = (row.on && !seen.on) || (row.on === seen.on && (row.root || '').length < (seen.root || '').length);
            if (better) { out[out.indexOf(seen)] = row; byRepo.set(key, row); }
            continue;
        }
        byRepo.set(key, row);
        out.push(row);
    }
    return out.sort((a, b) => (b.on - a.on) || (a.label || a.project).localeCompare(b.label || b.project));
}

// The GitHub owner of Watchpost's own checkout: Noam's account, read rather than written down. A copy with no git
// falls back to the owner most of the switched-on projects belong to.
function ownOwner(repoOf, { dir = path.resolve(__dirname, '..'), projects = [], store = { projects: {} } } = {}) {
    const repo = repoOf(dir);
    if (repo) return repo.split('/')[0];
    const count = {};
    for (const p of projects) {
        const r = findEntry(store, p)[1]?.on === true && repoOf(p.root);
        if (r) count[r.split('/')[0]] = (count[r.split('/')[0]] || 0) + 1;
    }
    return Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

function setOn(store, project, on, by, at = new Date().toISOString()) {
    const [key, old] = findEntry(store, project);
    if (key && key !== project.name) delete store.projects[key];
    store.projects[project.name] = { ...(old || {}), on: !!on, root: project.root || old?.root || null, at, by };
    store.changes = [{ project: project.name, on: !!on, at, by }, ...store.changes].slice(0, 200);
    return store.projects[project.name];
}

function mountAssemblyLineRoutes(app, { readProjects, who, file = storeFile(), repoOf = makeRemoteReader(), express = require('express') } = {}) {
    const projectsNow = () => readProjects().projects || [];
    app.get('/api/assembly-line/projects', (_req, res) => {
        const store = readStore(file);
        const projects = projectsNow();
        const owner = ownOwner(repoOf, { projects, store });
        res.set('Cache-Control', 'no-store').json({ projects: listSelection(projects, store, repoOf, { owner }), changes: store.changes.slice(0, 20) });
    });
    app.post('/api/assembly-line/projects/:name', express.json(), (req, res) => {
        const by = who(req);
        if (!['noam', 'page'].includes(by)) return res.status(403).json({ error: 'only Noam, or a Watchpost page he opened, can turn Assembly Line on or off for a project' });
        if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'send {"on": true} or {"on": false}' });
        const project = projectsNow().find(p => namesOf(p).includes(req.params.name));
        if (!project) return res.status(404).json({ error: `Watchpost does not know the project "${String(req.params.name).slice(0, 200)}"` });
        const store = readStore(file);
        const entry = setOn(store, project, req.body.on, by === 'page' ? 'noam (Watchpost page)' : 'noam');
        writeStore(file, store);
        res.json({ project: project.name, on: entry.on, at: entry.at });
    });
}

module.exports = { mountAssemblyLineRoutes, listSelection, ownOwner, setOn, readStore, writeStore, githubRepo, makeRemoteReader, findEntry, storeFile };
