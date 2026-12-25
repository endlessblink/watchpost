'use strict';
// Finds work pushed to GitHub that nobody registered in Watchpost, and puts it on the board as "unregistered work"
// (inbox status "seen"). Read-only on GitHub. Runs on the VPS hub every few minutes (watchpost-github-watch.timer).
//
// Config (/var/lib/watchpost/github-watch.json; the watcher is off until this file exists):
//   { "owners": ["endlessblink"],                 every repo of these accounts (project name = repo name)
//     "repos": [{ "project": "site", "repo": "endlessblink/my-site-repo" }],   extra or renamed ones
//     "skip": ["endlessblink/some-archive"] }      repos to leave out
// Token (optional, /etc/watchpost/github.env GITHUB_TOKEN=...): a fine-grained token with Contents: read.
// Without it only public repos are seen, at GitHub's 60 calls an hour.
//
// A commit counts as registered when its message names a task: REQ-12, T-142, TASK-3 ... (any ABC-123).
// Merge commits are skipped. Each (project, commit) is recorded once; the PC side dedupes against the same rows.
const fs = require('node:fs');
const path = require('node:path');
const { Inbox } = require('./inbox.js');

const API = 'https://api.github.com';
const AGENT = 'github-watch';
const FIRST_LOOK_DAYS = 7;     // a branch seen for the first time: only its last week of commits
const PER_BRANCH = 30;         // at most this many new commits per branch per run
const TASK_ID = /\b(?:REQ-\d+|[A-Z][A-Z0-9]*-\d+)\b/;

const registered = message => TASK_ID.test(String(message || ''));

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

class GitHub {
    constructor({ token = '', fetchImpl = globalThis.fetch, etags = {} } = {}) {
        this.token = token; this.fetch = fetchImpl; this.etags = etags; this.calls = 0; this.left = null; this.resetAt = 0;
    }
    // Returns { status, data } ; 304 means "unchanged since last time" (does not use up the hourly allowance).
    async get(route, { etagKey = '' } = {}) {
        if (this.left !== null && this.left < 3) throw Object.assign(new Error('GitHub hourly allowance used up'), { rateLimited: true });
        const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'watchpost-github-watch' };
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
        if (etagKey && this.etags[etagKey]) headers['If-None-Match'] = this.etags[etagKey];
        const r = await this.fetch(`${API}${route}`, { headers, signal: AbortSignal.timeout(20000) });
        this.calls++;
        const left = r.headers.get('x-ratelimit-remaining');
        if (left !== null) { this.left = Number(left); this.resetAt = Number(r.headers.get('x-ratelimit-reset') || 0) * 1000; }
        if (r.status === 304) return { status: 304, data: null };
        if ((r.status === 403 || r.status === 429) && this.left === 0) throw Object.assign(new Error('GitHub hourly allowance used up'), { rateLimited: true });
        if (!r.ok) throw Object.assign(new Error(`GitHub ${route}: ${r.status}`), { status: r.status });
        if (etagKey && r.headers.get('etag')) this.etags[etagKey] = r.headers.get('etag');
        return { status: r.status, data: await r.json() };
    }
}

// Which repos to watch: listed ones + every repo of the listed owners (minus skipped and archived).
async function reposToWatch(gh, config) {
    const out = new Map();
    const skip = new Set((config.skip || []).map(s => s.toLowerCase()));
    for (const owner of config.owners || []) {
        const route = gh.token ? `/user/repos?per_page=100&affiliation=owner&sort=pushed` : `/users/${encodeURIComponent(owner)}/repos?per_page=100&sort=pushed`;
        const { data } = await gh.get(route);
        for (const r of data || []) {
            if (r.archived || r.owner?.login?.toLowerCase() !== owner.toLowerCase()) continue;
            out.set(r.full_name.toLowerCase(), { project: r.name, repo: r.full_name });
        }
    }
    for (const r of config.repos || []) if (r.repo) out.set(r.repo.toLowerCase(), { project: r.project || r.repo.split('/')[1], repo: r.repo });
    return [...out.values()].filter(r => !skip.has(r.repo.toLowerCase()));
}

// One run: returns { repos, branches, seen, skipped, errors, calls }.
async function watchOnce({ store, config, state, token = '', fetchImpl, now = Date.now(), log = () => {} }) {
    state.heads = state.heads || {}; state.etags = state.etags || {};
    const gh = new GitHub({ token, fetchImpl, etags: state.etags });
    const inbox = new Inbox(store, { clock: () => now });
    const sum = { repos: 0, branches: 0, seen: 0, skipped: 0, errors: [], calls: 0 };
    try {
        const repos = await reposToWatch(gh, config);
        for (const { project, repo } of repos) {
            sum.repos++;
            let branches;
            try {
                const b = await gh.get(`/repos/${repo}/branches?per_page=100`, { etagKey: `branches:${repo}` });
                if (b.status === 304) continue;     // nothing pushed anywhere in this repo
                branches = b.data || [];
            } catch (e) { if (e.rateLimited) throw e; if (e.status !== 409) sum.errors.push(`${repo}: ${e.message}`); continue; } // 409 = empty repo
            // The saved etag means "all branches of this version were looked at". Until that is true it is withheld, or a run
            // that stops halfway would get "unchanged" (304) next time and never see the commits it did not reach.
            const etagKey = `branches:${repo}`, etag = state.etags[etagKey];
            delete state.etags[etagKey];
            for (const br of branches) {
                const key = `${repo}#${br.name}`, head = br.commit?.sha;
                sum.branches++;
                if (!head || state.heads[key] === head) continue;
                const since = state.heads[key] ? '' : `&since=${new Date(now - FIRST_LOOK_DAYS * 86400000).toISOString()}`;
                const { data: commits } = await gh.get(`/repos/${repo}/commits?sha=${encodeURIComponent(br.name)}&per_page=${PER_BRANCH}${since}`);
                for (const c of commits || []) {
                    if (c.sha === state.heads[key]) break;           // reached what we saw last time
                    const message = c.commit?.message || '';
                    if ((c.parents || []).length > 1 || registered(message)) { sum.skipped++; continue; }
                    const r = inbox.submit({ agent: AGENT, project, words: message.split('\n')[0].slice(0, 300) || c.sha, doing: 'seen', sha: c.sha, branch: br.name });
                    if (!r.duplicate) { sum.seen++; log(`${project} ${br.name} ${c.sha.slice(0, 9)} ${r.id}`); }
                }
                state.heads[key] = head;
            }
            if (etag) state.etags[etagKey] = etag;
        }
    } catch (e) {
        if (!e.rateLimited) throw e;
        sum.errors.push(`stopped: ${e.message}${gh.resetAt ? ` until ${new Date(gh.resetAt).toISOString()}` : ''}`);
    }
    sum.calls = gh.calls;
    state.lastRun = { at: new Date(now).toISOString(), ...sum };
    return sum;
}

async function main() {
    const home = process.env.WATCHPOST_FACTORY_HOME || '/var/lib/watchpost/factory';
    const configFile = process.env.WATCHPOST_GITHUB_WATCH_CONFIG || '/var/lib/watchpost/github-watch.json';
    const config = readJson(configFile, null);
    if (!config) { console.log(`no config at ${configFile}; nothing to watch`); return; }
    const stateFile = path.join(home, 'github-watch-state.json');
    const state = readJson(stateFile, {});
    const { Store } = require('./store.js');
    const store = new Store(home);
    try {
        const sum = await watchOnce({ store, config, state, token: process.env.GITHUB_TOKEN || '', log: l => console.log(`seen: ${l}`) });
        console.log(`github-watch: ${sum.repos} repos, ${sum.branches} branches, ${sum.seen} new unregistered, ${sum.skipped} registered/merges, ${sum.calls} calls${sum.errors.length ? `, errors: ${sum.errors.join('; ')}` : ''}`);
    } finally {
        writeJson(stateFile, state);
        store.close();
    }
}

module.exports = { watchOnce, reposToWatch, registered, GitHub, main };
if (require.main === module) main().catch(e => { console.error(`github-watch: ${e.message}`); process.exit(1); });
