'use strict';
// What the shadow learner learned, in a form the factory's own agents read (12.12.2026: the learner's results changed
// nothing; every replay of the Desk failed for the same reason for three days and no planner or builder ever heard of it).
//   lessons    one row per (project, signature): a broken check, a release gate's debt, a quota stop, a change that
//              shipped a bug. Seen again = last_seen moves; the cause gone = expired (kept, never deleted).
//   file       lessons/<project>.md in the factory home, rewritten on every shadow pass: what is active, newest first.
//   prompts    forPrompt() is put into the planner's prompt and every builder's brief.
const fs = require('fs');
const path = require('path');
const { now } = require('./store');

const MAX_IN_PROMPT = 8;

function ensure(store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY, project TEXT NOT NULL, signature TEXT NOT NULL,
        kind TEXT NOT NULL, text TEXT NOT NULL, first_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        expired_at TEXT, expired_why TEXT NOT NULL DEFAULT '', UNIQUE(project, signature))`);
}

// Seen (again): active, with the newest wording. A lesson that had expired comes back.
function note(store, project, signature, kind, text) {
    ensure(store);
    const t = now();
    store.db.prepare(`INSERT INTO lessons(project,signature,kind,text,first_at,last_seen_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(project,signature) DO UPDATE SET kind=excluded.kind, text=excluded.text, last_seen_at=excluded.last_seen_at,
        active=1, expired_at=NULL, expired_why=''`).run(project, signature, kind, String(text).slice(0, 1500), t, t);
}

// The cause no longer reproduces: kept, but no agent is told it any more.
function expire(store, project, signature, why) {
    ensure(store);
    return store.db.prepare("UPDATE lessons SET active=0, expired_at=?, expired_why=? WHERE project=? AND signature=? AND active=1")
        .run(now(), String(why || '').slice(0, 500), project, signature).changes;
}
// Expire every active lesson of a kind that `keep(signature)` does not keep.
function expireWhere(store, project, kind, keep, why) {
    ensure(store);
    let n = 0;
    for (const r of store.db.prepare('SELECT signature FROM lessons WHERE project=? AND kind=? AND active=1').all(project, kind)) {
        if (!keep(r.signature)) n += expire(store, project, r.signature, why);
    }
    return n;
}

function active(store, project) {
    ensure(store);
    return store.db.prepare('SELECT * FROM lessons WHERE project=? AND active=1 ORDER BY last_seen_at DESC, id DESC').all(project);
}

function render(store, project) {
    const rows = active(store, project);
    const text = [`# What the factory learned about ${project}`, '',
        `Written by the shadow learner on every pass; ${rows.length} active. Planners and builders of ${project} are told these.`, '',
        ...(rows.length ? rows.map(r => `- [${r.kind}] ${r.text} (seen ${r.first_at.slice(0, 10)}..${r.last_seen_at.slice(0, 10)})`) : ['- nothing active']), ''].join('\n');
    const dir = path.join(store.home, 'lessons');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${project}.md`);
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    return { file, text };
}

// Lines for an agent's prompt: empty when nothing is active.
function forPrompt(store, project) {
    const rows = active(store, project).slice(0, MAX_IN_PROMPT);
    if (!rows.length) return [];
    return ['', `What the factory has learned about ${project} (from replaying real changes; act on it, do not repeat these):`,
        ...rows.map(r => `- ${r.text}`)];
}

module.exports = { ensure, note, expire, expireWhere, active, render, forPrompt };
