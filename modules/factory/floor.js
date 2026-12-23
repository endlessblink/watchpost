'use strict';
// Factory floor feed (views/factory/floor-v1.html reads GET /api/factory/floor). One snapshot of what is really on the
// floor: the inbox requests (every agent's registered work) plus the factory's own runs. Every task in the build station
// moves (Noam 09.12); whether its last sign of life is recent is a separate field (fresh), for labels only. Unknown request states are left out, never an error.
const path = require('path');
const { Store } = require('./store');
const { Inbox } = require('./inbox');
const { boardData } = require('./board');

const TASK = /^[A-Z][A-Z0-9]{0,18}-[0-9]{1,12}$/;
const FRESH_MS = 30 * 60000;
const DAY_MS = 86400000;
const short = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 100);
const titleOf = words => {
    const t = short(String(words || '').split(/(?<=[.!?])\s|\n/)[0]);
    return t.length >= 3 ? t : '';
};

// Where an inbox request stands on the floor, or null to leave it off.
function stationOf(r, now) {
    const t = Date.parse(r.finished_at || r.heartbeat_at || r.created_at) || 0;
    switch (r.status) {
        case 'queued': return { station: 'inbox', motion: false };
        case 'seen': return now - t <= 7 * DAY_MS ? { station: 'unregistered', motion: false } : null;
        case 'working': return { station: 'build', motion: true, fresh: now - (Date.parse(r.heartbeat_at) || 0) <= FRESH_MS };
        case 'needs-noam': return { station: 'waiting-approval', motion: false };
        case 'failed': return now - t <= DAY_MS ? { station: 'needs-repair', motion: false } : null;
        case 'done': return now - t <= DAY_MS ? { station: 'published', motion: false } : null;
        default: return null;
    }
}

function floorData(store, { now = Date.now() } = {}) {
    const runs = [];
    let requests = [];
    try { requests = new Inbox(store).list({ limit: 200 }); } catch { requests = []; }
    for (const r of requests) {
        const s = stationOf(r, now);
        if (!s || !TASK.test(r.id) || !/^[A-Za-z0-9._-]{1,64}$/.test(r.project)) continue;
        runs.push({ name: r.project, task: r.id, ...s, title: titleOf(r.words), owner: r.runner || null, note: short(r.note),
            ...(r.sha ? { sha: r.sha.slice(0, 9), branch: r.branch, agent: r.agent } : {}) });
    }
    const board = boardData(store, { now });
    for (const p of board.projects) {
        for (const b of p.building) if (TASK.test(b.task)) runs.push({ name: p.project, task: b.task, station: 'build', motion: true, title: short(b.title) });
        for (const c of p.checking) if (TASK.test(c.task)) runs.push({ name: p.project, task: c.task, station: 'queued', motion: false, title: short(c.title) });
        if (p.waiting.some(q => q && q.kind !== 'undone' && !String(q.kind).startsWith('undone:') && !/^REQ-/.test(q.task))) runs.push({ name: p.project, station: 'waiting-approval', motion: false });
    }
    return { schema: 'factory-floor.v1', at: now, runs: runs.slice(0, 128), lastChecks: [], motionSource: 'inbox' };
}

function mountFloorRoutes(app, { home } = {}) {
    const views = path.resolve(__dirname, '../../views/factory');
    app.get('/factory/floor', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(views, 'floor-v1.html')));
    app.get('/api/factory/floor', (_req, res) => {
        const store = new Store(home);
        try { res.set('Cache-Control', 'no-store').json(floorData(store)); } catch (e) { res.status(500).json({ error: e.message }); } finally { store.close(); }
    });
}

module.exports = { floorData, stationOf, mountFloorRoutes };
