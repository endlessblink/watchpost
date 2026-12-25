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
// Suggestions (Noam 14.12.2026, after life-boat was on but never ran: "אם אני פעיל בפרויקט, אז אולי אסמבלי ... צריך
// להציע לי להוסיף אותו"): Assembly Line writes coverage.json (merge_guard/coverage.py) with every project he was active in
// lately and what keeps it off the line. The GET above also returns those with a gap as `suggestions`.
//   POST /api/assembly-line/suggestions/:name  {"action": "add"}   switch on (when it has a repo) + one Assembly Line
//                                                                  task to connect it, listing the reasons
//                                              {"action": "later"} hidden for 30 days
//   Same rule: only Noam or a Watchpost page.
// The reviver (Noam 15.12.2026: "למה הדברים האלה שנופלים מתישהו לא חוזרים אף פעם לבד?" ... "משהו פומבי שקל להבין ... שאני
// יכול לראות אותו עובד בצורה פשוטה ולא מספימה"): Assembly Line writes reviver-status.json (merge_guard/reviver.py) every
// 15 min: what stalled, what it started again and how that ended, what waits on Noam. The GET above returns it, trimmed,
// as `reviver` for one calm card. Read only: nothing here notifies anyone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { readForUpdate } = require('../lib/read-for-update');

function storeFile(env = process.env) {
    return env.WATCHPOST_ASSEMBLY_LINE_FILE || path.join(env.HOME || os.homedir(), '.local', 'share', 'watchpost', 'assembly-line.json');
}

function coverageFile(env = process.env) {
    return env.WATCHPOST_ASSEMBLY_LINE_COVERAGE || path.join(env.HOME || os.homedir(), '.local', 'share', 'merge-guard', 'coverage.json');
}

function reviverFile(env = process.env) {
    return env.WATCHPOST_ASSEMBLY_LINE_REVIVER || path.join(env.HOME || os.homedir(), '.local', 'share', 'merge-guard', 'reviver-status.json');
}

const REVIVER_STALE_S = 3600; // it writes every 15 min; older than this means it is not running
const REVIVER_KEEP = 10;
const REVIVER_WAITING_MAX = 300;

// The card's data, or null when there is no file. `running: false` when the file is old (the reviver stopped).
function readReviver(file, now = Date.now()) {
    let d;
    try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    if (!d || typeof d !== 'object') return null;
    // slug: the full "owner/repo", so the screen can link a pull request on GitHub (21.12.2026)
    const short = x => ({ repo: String(x.repo || '').split('/').pop(),
        slug: /^[\w.-]+\/[\w.-]+$/.test(String(x.repo || '')) ? String(x.repo) : null, pr: x.pr ?? null, class: x.class || null,
        why: String(x.why || '').slice(0, 160) });
    const watching = Array.isArray(d.watching) ? d.watching : [];
    return {
        at: d.at || null, mode: ['observe', 'act', 'off'].includes(d.mode) ? d.mode : 'observe',
        running: now / 1000 - (d.at || 0) <= REVIVER_STALE_S,
        watching: watching.length,
        handsOff: watching.filter(x => x.note && /reported only/.test(x.note)).length,
        // every one that waits on Noam (the screen groups them per project, so the counts must be whole)
        waiting: watching.filter(x => x.waits_on_noam).slice(0, REVIVER_WAITING_MAX).map(x => ({ ...short(x), stalledMin: x.stalled_min || 0 })),
        recent: (Array.isArray(d.recent) ? d.recent : []).slice(0, REVIVER_KEEP).map(x => ({ ...short(x), time: x.time || null,
            action: String(x.action || ''), mode: x.mode || null, outcome: String(x.outcome || '').slice(0, 160) })),
    };
}

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

function readStore(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { projects: obj(data.projects), changes: Array.isArray(data.changes) ? data.changes : [],
            later: obj(data.later), added: obj(data.added) };
    } catch { return { projects: {}, changes: [], later: {}, added: {} }; }
}

// For a change: a store that is there but cannot be read stops it. Read as empty, the save after it would turn every
// other project off.
function readStoreToChange(file) {
    readForUpdate(file);
    return readStore(file);
}

function readCoverage(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(data.projects) ? data : null;
    } catch { return null; }
}

const STALE_S = 3 * 3600; // an answer older than this (the watchdog writes every 30 min) shows nothing rather than old news
const LATER_MS = 30 * 24 * 3600 * 1000;

// The active projects that Assembly Line does not cover, minus the ones Noam put off. One he tapped "add" on stays,
// marked `added` with its task, until the gaps are gone.
function listSuggestions(coverage, store, now = Date.now()) {
    if (!coverage || now / 1000 - (coverage.at || 0) > STALE_S) return [];
    return coverage.projects.filter(p => p && p.project && Array.isArray(p.gaps) && p.gaps.length).filter(p => {
        const later = store.later?.[p.project];
        return !(later && Date.parse(later.until) > now);
    }).map(p => ({ project: p.project, repo: p.repo || null, root: p.root || null, activeAt: p.active_at || null,
        gaps: p.gaps.map(g => ({ code: g.code, text: g.text })), added: store.added?.[p.project] || null }));
}

// The task that hands the connecting to the agents: what is missing, in the order it has to be fixed.
function connectTask(s) {
    const label = s.project;
    return { title: `לחבר את ${label} לפס הייצור`.slice(0, 80), key: `assembly-line-connect-${label}`.replace(/[^A-Za-z0-9._-]+/g, '-'),
        why: `פעיל לאחרונה ולא מכוסה בפס: ${s.gaps.map(g => g.text).join('; ')}. תיקייה: ${s.root || '?'}. ` +
            'Noam tapped "להוסיף" in Watchpost (14.12 rule: active projects get suggested). Follow docs/HOW-IT-WORKS.md ' +
            '"Connect a new repo"; save and push the work first; never push a live bot\'s folder without checking what runs.' };
}

function writeStore(file, data) {
    for (const k of ['later', 'added']) if (data[k] && !Object.keys(data[k]).length) delete data[k];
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

function mountAssemblyLineRoutes(app, { readProjects, who, file = storeFile(), coverage = coverageFile(), reviver = reviverFile(), addTask = null,
    repoOf = makeRemoteReader(), now = Date.now, express = require('express') } = {}) {
    const projectsNow = () => readProjects().projects || [];
    // A change that could not be saved answers with the reason.
    const answered = fn => async (req, res) => {
        try { await fn(req, res); } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
    };
    app.get('/api/assembly-line/projects', (_req, res) => {
        const store = readStore(file);
        const projects = projectsNow();
        const owner = ownOwner(repoOf, { projects, store });
        const cov = readCoverage(coverage);
        res.set('Cache-Control', 'no-store').json({ projects: listSelection(projects, store, repoOf, { owner }), changes: store.changes.slice(0, 20),
            suggestions: listSuggestions(cov, store, now()), coverageAt: cov?.at || null, reviver: readReviver(reviver, now()) });
    });
    app.post('/api/assembly-line/suggestions/:name', express.json(), answered(async (req, res) => {
        const by = who(req);
        if (!['noam', 'page'].includes(by)) return res.status(403).json({ error: 'only Noam, or a Watchpost page he opened, can act on a suggestion' });
        const action = req.body?.action;
        if (!['add', 'later'].includes(action)) return res.status(400).json({ error: 'send {"action": "add"} or {"action": "later"}' });
        const s = listSuggestions(readCoverage(coverage), readStore(file), now()).find(x => x.project === req.params.name);
        if (!s) return res.status(404).json({ error: `no open suggestion for "${String(req.params.name).slice(0, 200)}"` });
        readForUpdate(file); // before the task is made, not after
        const at = new Date(now()).toISOString();
        const byName = by === 'page' ? 'noam (Watchpost page)' : 'noam';
        if (action === 'later') {
            const store = readStoreToChange(file);
            store.later[s.project] = { until: new Date(now() + LATER_MS).toISOString(), at, by: byName };
            writeStore(file, store);
            return res.json({ project: s.project, later: store.later[s.project] });
        }
        let task = null;
        try {
            task = addTask ? await addTask(connectTask(s)) : null;
        } catch (e) {
            return res.status(500).json({ error: `the task was not created: ${String(e.message || e).slice(0, 200)}` });
        }
        const store = readStoreToChange(file);
        const project = projectsNow().find(p => namesOf(p).includes(s.project) || (s.root && p.root === s.root));
        const on = !!(project && s.repo);
        if (on) setOn(store, project, true, byName, at);
        store.added[s.project] = { at, by: byName, task: task ? { id: task.id, title: task.title } : null, switchedOn: on };
        writeStore(file, store);
        res.json({ project: s.project, on, task: store.added[s.project].task });
    }));
    app.post('/api/assembly-line/projects/:name', express.json(), answered(async (req, res) => {
        const by = who(req);
        if (!['noam', 'page'].includes(by)) return res.status(403).json({ error: 'only Noam, or a Watchpost page he opened, can turn Assembly Line on or off for a project' });
        if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'send {"on": true} or {"on": false}' });
        const project = projectsNow().find(p => namesOf(p).includes(req.params.name));
        if (!project) return res.status(404).json({ error: `Watchpost does not know the project "${String(req.params.name).slice(0, 200)}"` });
        const store = readStoreToChange(file);
        const entry = setOn(store, project, req.body.on, by === 'page' ? 'noam (Watchpost page)' : 'noam');
        writeStore(file, store);
        res.json({ project: project.name, on: entry.on, at: entry.at });
    }));
}

module.exports = { mountAssemblyLineRoutes, readReviver, reviverFile, listSelection, listSuggestions, connectTask, readCoverage, coverageFile, ownOwner, setOn, readStore, writeStore, githubRepo, makeRemoteReader, findEntry, storeFile };
