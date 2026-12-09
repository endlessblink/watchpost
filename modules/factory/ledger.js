'use strict';
// The release ledger (reliability stage 1, Noam 09.12.2026): every release of every project, whoever made it, in one
// table of the factory store: project, sha, who, when, how, and the request and lease when there is one.
//   - the factory's release step and release-watchpost.sh record themselves (`watchpost-factory ledger record`);
//   - releases made elsewhere are read, never written: the Desk's releases/<sha> folders (its own release.sh makes one
//     per release) and its check-list receipts, Watchpost's release records (release-watchpost.sh's "released" file and
//     the factory step's log); `sync` brings them in, one row per release.
// The live watchdog (watch.js) compares what is live with this ledger. Releasing what is already live answers
// "already live" (isLive) and runs nothing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { now } = require('./store');

function ensure(store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS release_ledger (id INTEGER PRIMARY KEY, project TEXT NOT NULL, sha TEXT NOT NULL,
        who TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, how TEXT NOT NULL, req TEXT NOT NULL DEFAULT '', lease INTEGER,
        source TEXT NOT NULL DEFAULT '', UNIQUE(project, sha, how, at))`);
}
const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const git = (cwd, args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
};
const full = (repo, name) => (/^[0-9a-f]{40}$/.test(name) ? name : git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]));

function record(store, { project, sha, who = '', how, req = '', lease = null, at = now(), source = '' }) {
    ensure(store);
    if (!project || !/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('ledger: a project and a full commit id are needed');
    if (!how) throw new Error('ledger: say how it was released');
    const r = store.db.prepare('INSERT OR IGNORE INTO release_ledger(project,sha,who,at,how,req,lease,source) VALUES(?,?,?,?,?,?,?,?)')
        .run(project, sha, who, at, how, req || '', lease ?? null, source);
    return { recorded: r.changes === 1 };
}
const known = (store, project, sha) => { ensure(store); return store.db.prepare('SELECT * FROM release_ledger WHERE project=? AND sha=? ORDER BY at DESC LIMIT 1').get(project, sha) || null; };
const last = (store, project) => { ensure(store); return store.db.prepare('SELECT * FROM release_ledger WHERE project=? ORDER BY at DESC, id DESC LIMIT 1').get(project) || null; };

// Releases made outside the factory, read from where each project keeps them (shadow.json "live" settings).
function sync(store, project, p) {
    ensure(store);
    const live = p.live || {};
    const repo = path.resolve(home(p.repo));
    let added = 0;
    const add = row => { try { added += record(store, { project, ...row }).recorded ? 1 : 0; } catch { /* not a commit of this repo */ } };
    if (live.releases) {
        const dir = home(live.releases);
        for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
            const sha = full(repo, name);
            if (!sha) continue;
            const st = fs.statSync(path.join(dir, name));
            add({ sha, who: live.releasesBy || '', how: live.releasesHow || 'release script', at: st.mtime.toISOString(), source: path.join(dir, name) });
        }
    }
    if (live.receipts) {
        const dir = home(live.receipts);
        for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')) : []) {
            let d = {};
            try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
            const sha = full(repo, d.commit || f.replace(/\.json$/, ''));
            if (sha) add({ sha, who: d.by || '', how: 'checked list (receipt)', at: d.at ? new Date(d.at * 1000).toISOString() : fs.statSync(path.join(dir, f)).mtime.toISOString(), source: path.join(dir, f) });
        }
    }
    const gitdir = git(repo, ['rev-parse', '--absolute-git-dir']) || '';
    for (const f of [].concat(live.released || [])) {
        const file = home(f).replace('{gitdir}', gitdir);
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
            const parts = line.trim().split(/\s+/);
            if (parts.length < 2 || /\b(undone|undo)\b/.test(line)) continue;
            // release-watchpost.sh: "<sha> <time> [how] [who...]"; the factory step: "<prev> <sha> <time> released".
            const factory = parts[parts.length - 1] === 'released' && parts.length >= 4;
            const sha = factory ? parts[1] : parts[0];
            const at = factory ? parts[2] : parts[1];
            if (!/^[0-9a-f]{40}$/.test(sha) || !Number.isFinite(Date.parse(at))) continue;
            add({ sha, at: new Date(at).toISOString(), how: factory ? 'factory release step' : (parts[2] || 'release script'),
                who: factory ? 'factory' : parts.slice(3).join(' '), source: file });
        }
    }
    return { added };
}

function report(store, project) {
    ensure(store);
    return { releases: store.db.prepare('SELECT COUNT(*) n FROM release_ledger WHERE project=?').get(project).n,
        last: (r => r && { sha: r.sha, who: r.who, at: r.at, how: r.how, req: r.req || null })(last(store, project)) };
}

module.exports = { ensure, record, known, last, sync, report };
