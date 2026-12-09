'use strict';
// Work nobody registered (Noam 09.12.2026: "but we said I'd work from many places, not only your PC"). The PC half,
// read-only toward every repo (no fetch, no checkout, no ref is written):
//   catcher   every branch of every tracked project (local and remote-tracking refs), each pass. A new commit whose
//             message or branch has no task id (REQ-n or [A-Z][A-Z0-9]*-\d+, the hub's own rule) is registered on the hub
//             as unregistered work: POST /api/factory/inbox {project, words, doing:"seen", sha, branch} with the runner
//             key; a duplicate (duplicate:true) counts as registered. It also joins the shadow queue. One row per sha;
//             a post that failed is tried again next pass. Merge commits are skipped (as on the hub). Project names
//             match the hub's (the GitHub repo name). The first look at a project only notes the tips.
//   watchdog  what is live per project: live.pointer (a link whose name is the commit, e.g. the Desk's current ->
//             releases/<sha>) or live.checkout (the folder's HEAD, Watchpost runs from its checkout). A live commit
//             that matches no registered task (an id in its message) and no known release (live.receipts: <sha>.json
//             files; live.released: files with one released commit per line) gets ONE line to Noam per commit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { now } = require('./store');

const TASK_ID = /\b(?:REQ-\d+|[A-Z][A-Z0-9]*-\d+)\b/;
const MAX_NEW_PER_BRANCH = 30;

function ensure(store) {
    store.db.exec(`
        CREATE TABLE IF NOT EXISTS seen_commits (project TEXT NOT NULL, sha TEXT NOT NULL, branch TEXT NOT NULL,
            author TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', committed_at TEXT, registered INTEGER NOT NULL,
            req TEXT, sent_at TEXT, error TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, PRIMARY KEY(project, sha));
        CREATE TABLE IF NOT EXISTS seen_refs (project TEXT NOT NULL, ref TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY(project, ref));
        CREATE TABLE IF NOT EXISTS live_watch (project TEXT NOT NULL, sha TEXT NOT NULL, known INTEGER NOT NULL,
            why TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, PRIMARY KEY(project, sha));
    `);
}
const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const git = (cwd, args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.trim() : null;
};
const registered = (message, branch) => TASK_ID.test(message || '') || TASK_ID.test(branch || '');

function refs(repo) {
    const out = git(repo, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads', 'refs/remotes']) || '';
    return out.split('\n').filter(Boolean).map(l => l.split(' ')).filter(([ref]) => !/\/HEAD$/.test(ref) && ref !== 'HEAD');
}

// New commits on every branch since the last look; unregistered ones go to the hub and the shadow queue.
function catchCommits(store, project, p) {
    ensure(store);
    const repo = path.resolve(home(p.repo));
    const all = refs(repo);
    const known = store.db.prepare('SELECT ref, sha FROM seen_refs WHERE project=?').all(project);
    const out = { new: 0, unregistered: 0 };
    if (known.length) {
        const seenTips = [...new Set(known.map(k => k.sha))];
        for (const [ref, tip] of all) {
            if (known.some(k => k.ref === ref && k.sha === tip)) continue;
            const list = git(repo, ['rev-list', '--no-merges', `--max-count=${MAX_NEW_PER_BRANCH}`, '--reverse', tip, '--not', ...seenTips]) || '';
            for (const sha of list.split('\n').filter(Boolean)) {
                if (store.db.prepare('SELECT 1 FROM seen_commits WHERE project=? AND sha=?').get(project, sha)) continue;
                const [author, at, ...body] = (git(repo, ['log', '-1', '--format=%an%n%cI%n%B', sha]) || '').split('\n');
                const message = body.join('\n').trim();
                const reg = registered(message, ref) ? 1 : 0;
                store.db.prepare('INSERT INTO seen_commits(project,sha,branch,author,message,committed_at,registered,at) VALUES(?,?,?,?,?,?,?,?)')
                    .run(project, sha, ref, author || '', message.slice(0, 2000), at || null, reg, now());
                out.new++;
                if (reg) continue;
                out.unregistered++;
                const parent = git(repo, ['rev-parse', `${sha}^`]);
                store.db.prepare('INSERT OR IGNORE INTO shadow_tasks(project,sha,base,task,words,at) VALUES(?,?,?,?,?,?)')
                    .run(project, sha, parent, '', message.slice(0, 2000), now());
            }
        }
    }
    const setRef = store.db.prepare('INSERT INTO seen_refs(project,ref,sha) VALUES(?,?,?)');
    store.db.transaction(() => {
        store.db.prepare('DELETE FROM seen_refs WHERE project=?').run(project);
        for (const [ref, tip] of all) setRef.run(project, ref, tip);
    })();
    return out;
}

// Unregistered commits not yet on the hub: post each (the hub dedupes by project and sha; a duplicate answers with
// the existing request). Stops at the first failure of the hub itself, so a hub that is down costs one try a pass.
async function postSeen(store, { url = process.env.WATCHPOST_FACTORY_URL, key = process.env.WATCHPOST_FACTORY_KEY, fetchImpl = fetch, timeoutMs = 10000, max = 50 } = {}) {
    ensure(store);
    const rows = store.db.prepare('SELECT * FROM seen_commits WHERE registered=0 AND req IS NULL ORDER BY committed_at, at LIMIT ?').all(max);
    const out = { sent: 0, failed: 0 };
    if (!rows.length) return out;
    if (!url || !key) return { ...out, failed: rows.length, why: 'no hub address or key' };
    const mark = store.db.prepare('UPDATE seen_commits SET error=? WHERE project=? AND sha=?');
    for (const c of rows) {
        const subject = c.message.split('\n')[0].slice(0, 160);
        const words = `Unregistered work on ${c.branch} by ${c.author || 'unknown'} at ${c.committed_at || '?'} (${c.sha.slice(0, 10)}): ${subject}`;
        try {
            const r = await fetchImpl(`${String(url).replace(/\/+$/, '')}/api/factory/inbox`, {
                method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ project: c.project, words, doing: 'seen', sha: c.sha, branch: c.branch }), signal: AbortSignal.timeout(timeoutMs),
            });
            const d = await r.json().catch(() => ({}));
            const req = d.id || d.req || null;
            if (r.ok && req) {
                store.db.prepare("UPDATE seen_commits SET req=?, sent_at=?, error='' WHERE project=? AND sha=?").run(String(req), now(), c.project, c.sha);
                out.sent++;
                continue;
            }
            mark.run(`hub answered ${r.status}${d.error ? `: ${d.error}` : ''}`.slice(0, 300), c.project, c.sha);
            out.failed++;
            if (r.status >= 500 || [401, 403, 404].includes(r.status)) break;
        } catch (e) {
            mark.run(`hub unreachable: ${e.message}`.slice(0, 300), c.project, c.sha);
            out.failed++;
            break;
        }
    }
    return out;
}

// What is live now, and whether anything accounts for it.
function liveSha(p) {
    const live = p.live || {};
    const repo = path.resolve(home(p.repo));
    let name;
    if (live.pointer) {
        try { name = path.basename(fs.readlinkSync(home(live.pointer))); } catch { return { sha: null, why: 'no live pointer' }; }
    } else if (live.checkout) name = 'HEAD';
    else return { sha: null, why: 'no live source set' };
    const sha = git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
    return sha ? { sha } : { sha: null, why: `live ${name} is not a commit of the repo` };
}
function knownRelease(p, sha) {
    const live = p.live || {};
    if (live.receipts && fs.existsSync(path.join(home(live.receipts), `${sha}.json`))) return 'a checked release';
    const gitdir = git(path.resolve(home(p.repo)), ['rev-parse', '--absolute-git-dir']) || '';
    for (const f of [].concat(live.released || [])) {
        let text = '';
        try { text = fs.readFileSync(home(f).replace('{gitdir}', gitdir), 'utf8'); } catch { continue; }
        // Lines name the released commit (release-watchpost.sh: "<sha> <time>"; the factory step: "<prev> <sha> <time> released").
        if (text.split('\n').some(l => l.split(/\s+/).includes(sha) && !/\b(undone|undo)\b/.test(l))) return 'a release';
    }
    return null;
}
function watchLive(store, project, p, { tell }) {
    ensure(store);
    const { sha, why } = liveSha(p);
    if (!sha) return { sha: null, why };
    const prev = store.db.prepare('SELECT * FROM live_watch WHERE project=? AND sha=?').get(project, sha);
    if (prev) return { sha, accounted: !!prev.known, why: prev.why };
    const message = git(path.resolve(home(p.repo)), ['log', '-1', '--format=%B', sha]) || '';
    const rel = knownRelease(p, sha);
    const reg = (message.match(TASK_ID) || [])[0];
    const known = rel || reg ? 1 : 0;
    const reason = rel ? `live through ${rel}` : reg ? `registered task ${reg}` : 'no registered task and no known release';
    store.db.prepare('INSERT INTO live_watch(project,sha,known,why,at) VALUES(?,?,?,?,?)').run(project, sha, known, reason, now());
    if (!known) {
        const subject = message.split('\n')[0].slice(0, 120);
        tell(store, `live:${sha}`, project, `${project} is live on ${sha.slice(0, 7)} ("${subject}"), which no registered task and no known release accounts for.`);
    }
    return { sha, accounted: !!known, why: reason };
}

// One watch pass over the projects the factory follows (the caller leaves out projects on 'off').
async function pass(store, projects, { tell, post = {} } = {}) {
    const out = { commits: {}, live: {}, hub: null };
    for (const [name, p] of Object.entries(projects)) {
        if (!fs.existsSync(path.resolve(home(p.repo)))) { out.commits[name] = { skipped: 'missing folder' }; continue; }
        try { out.commits[name] = catchCommits(store, name, p); } catch (e) { out.commits[name] = { error: e.message }; }
        try { out.live[name] = watchLive(store, name, p, { tell }); } catch (e) { out.live[name] = { error: e.message }; }
    }
    out.hub = await postSeen(store, post);
    return out;
}

// For the board (shadow-report).
function report(store, project) {
    ensure(store);
    const q = sql => store.db.prepare(sql);
    const live = q('SELECT sha, known, why, at FROM live_watch WHERE project=? ORDER BY at DESC LIMIT 1').get(project);
    return {
        unregistered: {
            seen: q('SELECT COUNT(*) n FROM seen_commits WHERE project=? AND registered=0').get(project).n,
            on_hub: q('SELECT COUNT(*) n FROM seen_commits WHERE project=? AND registered=0 AND req IS NOT NULL').get(project).n,
            waiting: q('SELECT COUNT(*) n FROM seen_commits WHERE project=? AND registered=0 AND req IS NULL').get(project).n,
            recent: q('SELECT sha, branch, author, committed_at, message, req, error FROM seen_commits WHERE project=? AND registered=0 ORDER BY at DESC LIMIT 5').all(project)
                .map(({ message, ...r }) => ({ ...r, subject: message.split('\n')[0].slice(0, 120) })),
        },
        live: live ? { sha: live.sha, accounted: !!live.known, why: live.why, since: live.at,
            unaccounted_ever: q('SELECT COUNT(*) n FROM live_watch WHERE project=? AND known=0').get(project).n } : null,
    };
}

module.exports = { TASK_ID, ensure, registered, catchCommits, postSeen, liveSha, knownRelease, watchLive, pass, report };
