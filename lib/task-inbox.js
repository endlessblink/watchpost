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

const BIG = 512 * 1024 * 1024; // git output limit; Node's default of 1 MB would cut a long history off
const piped = input => ({ input: Buffer.from(input), stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: BIG });

// Contents of many blobs in one git call: Map(sha -> text)
function readBlobs(git, shas) {
    const out = new Map();
    if (!shas.length) return out;
    const buf = git(['cat-file', '--batch'], { ...piped(shas.join('\n') + '\n'), encoding: 'buffer' });
    let at = 0;
    while (at < buf.length) {
        const eol = buf.indexOf(10, at);
        const [sha, type, size] = buf.toString('utf8', at, eol).split(' ');
        at = eol + 1;
        if (type === 'missing') continue;
        out.set(sha, buf.toString('utf8', at, at + Number(size)));
        at += Number(size) + 1;
    }
    return out;
}

// When each content of each inbox file was last committed, from one walk of the history: Map('file sha' -> seconds)
function commitTimes(git, refs) {
    const times = new Map();
    const log = git(['-c', 'core.quotePath=false', 'log', '--stdin', '--format=C %ct', '--raw', '--no-renames', '--no-abbrev'],
        piped([...refs, '--', DIR].join('\n') + '\n'));
    let when = 0;
    for (const line of log.split('\n')) {
        if (line.startsWith('C ')) { when = Number(line.slice(2)); continue; }
        const m = /^:\S+ \S+ \S+ (\S+) \S+\t(.+)$/.exec(line);
        if (!m) continue;
        const id = `${m[2].slice(DIR.length + 1)} ${m[1]}`;
        times.set(id, Math.max(when, times.get(id) || 0));
    }
    return times;
}

// Every version of every inbox file across the given refs: [{ key, when, item, ref, file }]
// The number of git calls must not grow with branches x files: one call per file per branch was 43,000 calls on Desk
// (336 branches) and the job was killed at its time limit on every run (22.12). Branches that share the same inbox
// folder are listed once, and all commit times and contents come from one call each.
function collect(git, refs) {
    if (!refs.length) return [];
    const found = git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], piped(refs.map(r => `${r}:${DIR}`).join('\n') + '\n')).split('\n');
    const withInbox = refs.map((ref, i) => ({ ref, tree: found[i].split(' ') }))
        .filter(x => x.tree[1] === 'tree').map(x => ({ ref: x.ref, tree: x.tree[0] }));
    if (!withInbox.length) return [];
    const filesOf = new Map();
    for (const { tree } of withInbox) {
        if (filesOf.has(tree)) continue;
        filesOf.set(tree, git(['-c', 'core.quotePath=false', 'ls-tree', tree], { maxBuffer: BIG }).split('\n')
            .map(l => /^\S+ blob (\S+)\t(.+\.json)$/.exec(l)).filter(Boolean).map(m => ({ sha: m[1], file: m[2] })));
    }
    const times = commitTimes(git, withInbox.map(x => x.ref));
    const texts = readBlobs(git, [...new Set([...filesOf.values()].flat().map(f => f.sha))]);
    const items = new Map();
    for (const [sha, text] of texts) { try { items.set(sha, JSON.parse(text)); } catch { /* reported as unreadable below */ } }

    const out = [];
    for (const { ref, tree } of withInbox) {
        for (const { sha, file } of filesOf.get(tree)) {
            const item = items.get(sha);
            const name = file.replace(/\.json$/, '');
            if (!item || typeof item !== 'object') { out.push({ key: name, when: 0, item: null, ref, file, unreadable: true }); continue; }
            const id = `${file} ${sha}`;
            // Content that exists only in a merge commit is not in the walk; ask for it once.
            if (!times.has(id)) times.set(id, Number(git(['log', '-1', '--format=%ct', ref, '--', `${DIR}/${file}`]).trim()) || 0);
            out.push({ key: item.key || name, when: times.get(id), item, ref, file });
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
