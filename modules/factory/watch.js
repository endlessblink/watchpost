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
//             releases/<sha>) or live.checkout (Watchpost runs from its checkout: the commit its folder held when
//             live.service last started, from the folder's reflog). A live commit the release ledger (ledger.js) does
//             not know gets ONE line to Noam per commit.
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

// On the line: in the local branch of that name or in its remote copy (12.12.2026: the Desk's local main stood 216
// commits behind origin/main, and commits that had landed were taken for branch work).
function onLine(repo, sha, line) {
    const names = line.includes('/') ? [line] : [line, `refs/remotes/origin/${line}`];
    return names.some(ref => spawnSync('git', ['merge-base', '--is-ancestor', sha, ref], { cwd: repo }).status === 0);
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
                // Only the project's line joins the shadow queue (12.12.2026: every branch's commits made the Desk's queue
                // 415 long); a branch's work is replayed when it lands on the line (shadow.js scan).
                if (!onLine(repo, sha, p.line || 'main')) continue;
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
// The commit a checkout held at a moment: the newest reflog entry of HEAD at or before it.
function headAt(repo, iso) {
    const out = git(repo, ['log', '-g', '--format=%H %gd', '--date=iso-strict', 'HEAD']) || '';
    for (const l of out.split('\n')) {
        const m = l.match(/^([0-9a-f]{40}) HEAD@\{(.+)\}$/);
        if (m && Date.parse(m[2]) <= Date.parse(iso)) return m[1];
    }
    return null;
}
function serviceStart(unit) {
    const r = spawnSync('systemctl', ['--user', 'show', unit, '-p', 'ActiveEnterTimestamp', '--value'], { encoding: 'utf8' });
    const t = Date.parse((r.stdout || '').trim().replace(/^\w{3} /, '').replace(/ ([A-Z]{2,5})$/, ''));
    return r.status === 0 && Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function liveSha(p, { startedAt = serviceStart } = {}) {
    const live = p.live || {};
    const repo = path.resolve(home(p.repo));
    let name;
    if (live.pointer) {
        try { name = path.basename(fs.readlinkSync(home(live.pointer))); } catch { return { sha: null, why: 'no live pointer' }; }
    } else if (live.checkout) {
        const at = live.service ? startedAt(live.service) : null;
        name = (at && headAt(repo, at)) || 'HEAD';
    } else return { sha: null, why: 'no live source set' };
    const sha = git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
    return sha ? { sha } : { sha: null, why: `live ${name} is not a commit of the repo` };
}
function watchLive(store, project, p, { tell, startedAt } = {}) {
    ensure(store);
    const ledger = require('./ledger');
    ledger.sync(store, project, p);
    const { sha, why } = liveSha(p, startedAt ? { startedAt } : {});
    if (!sha) return { sha: null, why };
    const prev = store.db.prepare('SELECT * FROM live_watch WHERE project=? AND sha=?').get(project, sha);
    const rel = ledger.known(store, project, sha);
    // Known later (the ledger caught up, or the release was recorded after the fact): accounted for from now on.
    if (prev && (prev.known || !rel)) return { sha, accounted: !!prev.known, why: prev.why };
    const message = git(path.resolve(home(p.repo)), ['log', '-1', '--format=%B', sha]) || '';
    const known = rel ? 1 : 0;
    const reason = rel ? `in the release ledger: ${rel.how}${rel.who ? ` by ${rel.who}` : ''}${rel.req ? ` (${rel.req})` : ''}, ${rel.at}` : 'not in the release ledger';
    if (prev) {
        store.db.prepare('UPDATE live_watch SET known=?, why=? WHERE project=? AND sha=?').run(known, reason, project, sha);
        return { sha, accounted: true, why: reason };
    }
    store.db.prepare('INSERT INTO live_watch(project,sha,known,why,at) VALUES(?,?,?,?,?)').run(project, sha, known, reason, now());
    if (!known) {
        const subject = message.split('\n')[0].slice(0, 120);
        tell(store, `live:${sha}`, project, `${project} is live on ${sha.slice(0, 7)} ("${subject}"), which no release in the ledger accounts for.`);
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

module.exports = { TASK_ID, ensure, registered, onLine, catchCommits, postSeen, liveSha, headAt, watchLive, pass, report };
