'use strict';
// Before any work on a project (9.12.2026, Noam's summary of the Desk run): the factory started work on the Desk
// while another project already owned it and was fixing the same bug, and 90 of Watchpost's project records point at
// folders that no longer exist. So, before planning, building, checking or joining:
//   - a project whose folder does not exist is refused and marked "missing" (its record is never deleted);
//   - a repo owned by someone else is not touched until Noam allows it with his one-time token.
// The owner is read from the repo's own .watchpost/owner.json ({"owner": "..."}) or, for a repo the factory must not
// write into (the Desk), from owners.json in the factory home ({"<repo folder>": {"owner": "..."}}).
const fs = require('fs');
const path = require('path');

const SELF = 'watchpost-factory';

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function real(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }

function ownerOf(store, repo) {
    const own = readJson(path.join(repo, '.watchpost', 'owner.json'));
    if (own && typeof own.owner === 'string' && own.owner.trim()) return { owner: own.owner.trim(), from: '.watchpost/owner.json' };
    const all = readJson(path.join(store.home, 'owners.json')) || {};
    const entry = all[real(repo)] || all[path.resolve(repo)];
    if (entry && typeof entry.owner === 'string' && entry.owner.trim()) return { owner: entry.owner.trim(), from: 'the factory owners list' };
    return null;
}

// Noam allowed the factory to work on a repo with this owner (one-time token, see allowOwner).
function allowed(store, project, owner) {
    for (const e of store.db.prepare("SELECT detail FROM events WHERE project=? AND kind='owner-allowed' ORDER BY id DESC").all(project)) {
        try { if (JSON.parse(e.detail).owner === owner) return true; } catch { /* not ours */ }
    }
    return false;
}

// null when the factory may work on the project now; else { why }.
function blocked(store, { project, repo }) {
    if (!repo || !fs.existsSync(repo)) {
        const last = store.db.prepare("SELECT kind FROM events WHERE project=? AND kind IN ('missing','found') ORDER BY id DESC LIMIT 1").get(project);
        if (!last || last.kind !== 'missing') store.event(project, '', 'missing', `the project folder does not exist: ${repo}`);
        return { why: `the project folder does not exist (${repo}); the project is marked missing and nothing is done` };
    }
    const last = store.db.prepare("SELECT kind FROM events WHERE project=? AND kind IN ('missing','found') ORDER BY id DESC LIMIT 1").get(project);
    if (last && last.kind === 'missing') store.event(project, '', 'found', repo);
    const o = ownerOf(store, repo);
    if (o && o.owner !== SELF && !allowed(store, project, o.owner)) {
        store.ask(project, '', 'owner', `${project} belongs to ${o.owner} (${o.from}). The factory does not touch it. Let the factory work on it?`, { safety: true });
        return { why: `${project} belongs to ${o.owner}; the factory waits for Noam's approval` };
    }
    return null;
}
const missing = (store, project) => {
    const last = store.db.prepare("SELECT kind FROM events WHERE project=? AND kind IN ('missing','found') ORDER BY id DESC LIMIT 1").get(project);
    return !!last && last.kind === 'missing';
};

// Noam's one-time token lets the factory work on a repo that names another owner.
async function allowOwner(store, { project, repo, approval, consume }) {
    const o = ownerOf(store, repo);
    if (!o || o.owner === SELF) throw new Error(`${project} names no other owner; nothing to allow`);
    await require('./intake').approved({ project, task: '', action: 'owner', attempt: null, approval, consume }, store);
    for (const q of store.db.prepare("SELECT id FROM questions WHERE project=? AND kind='owner' AND status='open'").all(project)) store.answer(q.id, 'allowed');
    store.event(project, '', 'owner-allowed', JSON.stringify({ owner: o.owner }));
    return { project, owner: o.owner };
}

module.exports = { SELF, ownerOf, blocked, missing, allowOwner };
