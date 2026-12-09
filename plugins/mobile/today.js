'use strict';
// Pure helpers for the phone views: what changed today, the nightly audit, and the push-worthy events.
const fs = require('fs');
const path = require('path');

const DAY_MS = 86400000;
const t = v => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : 0; };

function slim(task) {
    return { id: task.id, title: task.title, status: task.status, priority: task.priority || null, lane: task.lane || null };
}

// Group the plugin's own change lines (see history.js) by project, with each task's current details.
function changesToday(changes, tasksByProject) {
    const groups = new Map();
    for (const c of changes) {
        const task = (tasksByProject[c.project] || []).find(x => x.id === c.id);
        if (!task) continue;
        if (!groups.has(c.project)) groups.set(c.project, { project: c.project, created: [], reopened: [], changed: [] });
        groups.get(c.project)[c.kind].push({ ...slim(task), at: c.at, from: c.from });
    }
    return [...groups.values()].sort((a, b) => a.project.localeCompare(b.project));
}

function auditDefaults(projects, options = {}) {
    const a = options.audit || {};
    const project = a.project ? projects.find(p => p.name === a.project) : projects.find(p => /eat-(train|exercise)-repeat\/?$/i.test(p.root || ''));
    return {
        project: project ? project.name : null,
        root: project ? project.root : null,
        summaryFile: a.summaryFile || (project ? path.join(project.root, 'health-app', 'reports', 'deep-audit-summary.txt') : null),
        keyPrefix: a.keyPrefix || 'coach-audit-',
    };
}

function auditSummary(readText, file) {
    if (!file) return null;
    const r = readText(file);
    if (!r) return null;
    const line = r.text.split('\n').map(s => s.trim()).find(Boolean) || '';
    return { line: line.slice(0, 300), at: r.mtime };
}

// New audit findings = tasks added in the last 24h with a key that starts with the audit prefix
// (database-mode projects record the key in plan_events as "key:<key>").
function auditFindings(root, keyPrefix, now = Date.now(), Database = require('better-sqlite3')) {
    const file = root && path.join(root, '.watchpost', 'db.sqlite');
    if (!file || !fs.existsSync(file)) return [];
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
        const rows = db.prepare("SELECT e.*, t.id AS task_id_, t.title AS title_, t.status AS status_ FROM plan_events e JOIN tasks t ON t.id = e.task_id WHERE e.action = 'add' AND e.reason LIKE ? ORDER BY e.id DESC LIMIT 200")
            .all(`key:${keyPrefix}%`);
        return rows.map(r => ({ id: r.task_id_, title: r.title_, status: r.status_, key: String(r.reason).slice(4).split(' ')[0],
            at: r.at || r.created_at || r.ts || r.timestamp || null }))
            .filter(r => !r.at || t(r.at) >= now - DAY_MS);
    } catch { return []; } finally { db.close(); }
}

// Local wall-clock parts in a time zone.
function zoned(now, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(now)).map(p => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

// Push-worthy events with stable ids, so the phone app can push each one once.
// - morning-digest:<date>  once a day from digestAt (default 08:00, Israel time)
// - decision:<question id> an open factory question; factoryCardId = the id the factory uses for its own
//   TermFleet card (REQ-n), so the app can skip a push it already showed as a factory card
// - review:<project>:<task> a task built and waiting for Noam's review
function buildEvents({ now = Date.now(), options = {}, today = null, questions = [], reviews = [] }) {
    const timeZone = options.timeZone || 'Asia/Jerusalem';
    const [h, m] = String(options.digestAt || '08:00').split(':').map(Number);
    const z = zoned(now, timeZone);
    const events = [];
    if (z.minutes >= h * 60 + (m || 0) && today) {
        const counts = today.projects.reduce((a, p) => ({ created: a.created + p.created.length, reopened: a.reopened + p.reopened.length, changed: a.changed + p.changed.length }), { created: 0, reopened: 0, changed: 0 });
        events.push({ id: `morning-digest:${z.date}`, kind: 'morning-digest', push: true, title: 'Watchpost: what is new today',
            counts: { ...counts, decisions: questions.length, reviews: reviews.length, auditFindings: (today.audit?.newFindings || []).length },
            audit: today.audit?.summary?.line || null });
    }
    for (const q of questions) events.push({ id: `decision:${q.id}`, kind: 'decision', push: options.pushDecisions !== false,
        project: q.project, task: q.task || null, title: q.title || q.task || 'Decision', text: q.question, stop: !!q.stop, at: q.at || null,
        factoryCardId: /^REQ-\d+$/.test(q.task || '') ? q.task : null });
    for (const r of reviews) events.push({ id: `review:${r.project}:${r.id}`, kind: 'review', push: options.pushReviews === true,
        project: r.project, task: r.id, title: r.title, at: r.updatedAt || null });
    return events;
}

module.exports = { changesToday, auditDefaults, auditSummary, auditFindings, buildEvents, zoned, DAY_MS };
