'use strict';
// The cloud-thread inbox: agents that cannot reach this PC commit `.watchpost-inbox/<key>.json` on any branch of a
// project's repo; this module brings the newest version of each key into Watchpost (through wp-task) and, once a
// task is confirmed done in Watchpost, removes its file from main so the folder does not pile up.
//
// Rules (Noam, 8.12: no hidden errors, nothing piles up):
// - A version is applied only if it is newer (commit time) than the last one applied for that key, so a stale copy on
//   an old branch can never bring back an older status, also after the newer file was cleaned away.
// - A missing file means nothing: removing a file never deletes or changes a task.
// - Cleanup touches main only, only files whose task Watchpost reports as done, through a commit built without any
//   working copy (others work in the repo), pushed only as a fast-forward; anything else waits for the next run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = '.watchpost-inbox';

function gitRunner(repo) {
    return (args, opts = {}) => execFileSync('git', ['-C', repo, ...args],
        { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
}

// Every version of every inbox file across the given refs: [{ key, when, item, ref, file }]
function collect(git, refs) {
    const out = [];
    for (const ref of refs) {
        let files;
        try { files = git(['ls-tree', '--name-only', `${ref}:${DIR}`]).split('\n').filter(f => f.endsWith('.json')); } catch { continue; }
        for (const f of files) {
            try {
                const when = Number(git(['log', '-1', '--format=%ct', ref, '--', `${DIR}/${f}`]).trim()) || 0;
                const item = JSON.parse(git(['show', `${ref}:${DIR}/${f}`]));
                out.push({ key: item.key || f.replace(/\.json$/, ''), when, item, ref, file: f });
            } catch { out.push({ key: f.replace(/\.json$/, ''), when: 0, item: null, ref, file: f, unreadable: true }); }
        }
    }
    return out;
}

const sigOf = item => JSON.stringify([item.title, item.status, item.lane, item.priority, item.agent || null, item.why || null]);
// Signatures saved before 13.12 had 4 fields; such a version counts as applied, so nothing is re-sent over a board change.
const legacySigOf = item => JSON.stringify([item.title, item.status, item.lane, item.priority]);

// Pure: which versions to send. state[key] = { when, sig } of the last applied version.
function pickToApply(versions, state) {
    const newest = new Map();
    for (const v of versions) {
        if (!v.item) continue;
        const prev = newest.get(v.key);
        if (!prev || v.when > prev.when) newest.set(v.key, v);
    }
    const send = [];
    for (const [key, v] of newest) {
        const st = state[key];
        if (st && v.when < st.when) continue;                       // stale: an older copy than what Watchpost already has
        if (st && v.when === st.when && (st.sig === sigOf(v.item) || st.sig === legacySigOf(v.item))) continue; // already applied
        send.push(v);
    }
    return send;
}

// Pure: files on main that may go. statusOf(key) -> board status in Watchpost, or null when unknown.
function cleanupCandidates(mainFiles, state, statusOf) {
    return mainFiles.filter(f => state[f.key] && statusOf(f.key) === 'done').map(f => f.file);
}

// Build a commit on top of `base` without the given inbox files, using a private index (no working copy).
function commitWithout(git, base, files, message) {
    const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-inbox-')), 'index');
    const env = { ...process.env, GIT_INDEX_FILE: index };
    try {
        git(['read-tree', base], { env });
        git(['rm', '--cached', '--quiet', '--', ...files.map(f => `${DIR}/${f}`)], { env });
        const tree = git(['write-tree'], { env }).trim();
        return git(['commit-tree', tree, '-p', base, '-m', message], { env }).trim();
    } finally {
        fs.rmSync(path.dirname(index), { recursive: true, force: true });
    }
}

module.exports = { DIR, gitRunner, collect, pickToApply, cleanupCandidates, commitWithout, sigOf };
