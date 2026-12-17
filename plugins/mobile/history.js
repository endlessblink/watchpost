'use strict';
// What changed, seen by the plugin itself. The board's own timestamps can't be trusted for this: a markdown
// plan re-sync stamps every task's updated_at and clears closed_at. So the plugin keeps a snapshot per project
// (status, title, priority per task) and records a change line whenever a later look differs:
// created (a new task id), reopened (was done, now open again), changed (status, title or priority moved).
// The first look at a project is only the baseline and records nothing.
const fs = require('fs');
const path = require('path');

const DAY_MS = 86400000;
const KEEP_MS = 7 * DAY_MS;
const RANK = { created: 3, reopened: 2, changed: 1 };
const isDone = s => /^(done|dropped|closed)$/i.test(String(s || ''));
const pick = t => ({ s: String(t.status || ''), t: String(t.title || ''), p: String(t.priority || '') });

class History {
    constructor(dataDir, { now = () => Date.now() } = {}) {
        this.snapFile = path.join(dataDir, 'snapshot.json');
        this.logFile = path.join(dataDir, 'changes.jsonl');
        this.now = now;
    }
    readSnap() { try { return JSON.parse(fs.readFileSync(this.snapFile, 'utf8')); } catch { return { projects: {} }; } }
    writeSnap(s) { const tmp = this.snapFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, this.snapFile); }

    // Compare the project's current tasks with the last look; returns the change lines written.
    observe(project, tasks) {
        const snap = this.readSnap();
        const before = snap.projects[project];
        const after = {};
        for (const t of tasks || []) if (t && t.id) after[t.id] = pick(t);
        const at = new Date(this.now()).toISOString();
        const lines = [];
        if (before) {
            for (const [id, cur] of Object.entries(after)) {
                const old = before[id];
                let kind = null;
                if (!old) kind = 'created';
                else if (isDone(old.s) && !isDone(cur.s)) kind = 'reopened';
                else if (old.s !== cur.s || old.t !== cur.t || old.p !== cur.p) kind = 'changed';
                if (kind) lines.push({ at, project, id, kind, from: old ? old.s : null, to: cur.s });
            }
        }
        snap.projects[project] = after;
        this.writeSnap(snap);
        if (lines.length) fs.appendFileSync(this.logFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
        return lines;
    }

    // Change lines since a time, one per task (strongest kind wins: created > reopened > changed).
    recent(sinceMs = this.now() - DAY_MS) {
        let raw = '';
        try { raw = fs.readFileSync(this.logFile, 'utf8'); } catch { return []; }
        const all = raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        const keepFrom = this.now() - KEEP_MS;
        if (all.length && Date.parse(all[0].at) < keepFrom) {
            const kept = all.filter(l => Date.parse(l.at) >= keepFrom);
            fs.writeFileSync(this.logFile, kept.map(l => JSON.stringify(l)).join('\n') + (kept.length ? '\n' : ''));
        }
        const byTask = new Map();
        for (const l of all) {
            if (Date.parse(l.at) < sinceMs) continue;
            const key = `${l.project}\u0000${l.id}`;
            const prev = byTask.get(key);
            if (!prev || RANK[l.kind] > RANK[prev.kind] || (RANK[l.kind] === RANK[prev.kind] && l.at > prev.at)) byTask.set(key, l);
        }
        return [...byTask.values()];
    }
}

module.exports = { History, DAY_MS };
