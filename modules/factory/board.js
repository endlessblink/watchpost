'use strict';
// AI Work Factory, stage 7: the one board (Noam picked mockup A on 11.11: a Factory tab beside Releases, four
// columns per project). Data only from factory state. Questions are batched on the board; answering one is the only
// write, and it only records his answer (the factory acts on it at its next step).
const path = require('path');
const { Store, factoryHome } = require('./store');
const { noamWriter, NEEDS_KEY } = require('./noam-writer');
const { metrics } = require('./metrics');
const { loadContract } = require('./contract');
const { readPilot } = require('./pilot');

function boardData(store, { now = Date.now() } = {}) {
    const db = store.db;
    const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
    const today = midnight.toISOString();
    const title = (project, task) => (task && loadContract(store, project, task)?.title) || task || '';
    const projects = db.prepare(`SELECT project FROM runs UNION SELECT project FROM events UNION SELECT project FROM questions ORDER BY project`).all().map(r => r.project);
    return {
        at: new Date(now).toISOString(),
        numbers: metrics(store, { now }),
        projects: projects.map(project => {
            const live = db.prepare("SELECT sha, at FROM releases WHERE project=? AND result='live' ORDER BY id DESC LIMIT 1").get(project) || null;
            const spentToday = db.prepare('SELECT COALESCE(SUM(spend),0) s FROM runs WHERE project=? AND started_at>=?').get(project, today).s;
            const waiting = store.openQuestions(project).map(q => ({ id: q.id, task: q.task, kind: q.kind, title: title(project, q.task), question: q.question, stop: !!q.safety, at: q.at,
                picks: q.kind === 'design' ? (q.question.match(/\b\d+\) /g) || []).length : 0 }));
            const building = db.prepare("SELECT * FROM runs WHERE project=? AND status='building' ORDER BY id").all(project)
                .map(r => ({ task: r.task, title: title(project, r.task), attempt: r.attempt, builder: r.builder, startedAt: r.started_at, spend: r.spend }));
            const checking = db.prepare("SELECT * FROM runs WHERE project=? AND status IN ('built','checked') ORDER BY id").all(project)
                .map(r => ({ task: r.task, title: title(project, r.task), builder: r.builder, state: r.status === 'built' ? 'waiting for the checker' : 'checked, waiting to join' }));
            const done = db.prepare("SELECT task, kind, detail, at FROM events WHERE project=? AND kind IN ('live','undone','finished') AND task!='' AND at>=? ORDER BY id DESC").all(project, today)
                .map(e => ({ task: e.task, title: title(project, e.task), state: e.kind, at: e.at,
                    touched: !!db.prepare('SELECT 1 FROM questions WHERE project=? AND task=?').get(project, e.task) }));
            const signins = db.prepare("SELECT detail FROM events WHERE project=? AND kind='signin' ORDER BY id DESC LIMIT 20").all(project).map(e => e.detail);
            const agentsOn = [...new Map(signins.map(d => [d.split(':')[0], d])).values()];
            return { project, live, spentToday, agentsOn, waiting, building, checking, done, numbers: metrics(store, { project, now }) };
        }),
    };
}

function mountFactoryRoutes(app, { home, pilotFile, pilotNow } = {}) {
    const open = () => new Store(home);
    app.get('/factory', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(path.resolve(__dirname, '../../factory.html')));
    app.get('/api/factory/pilot', (_req, res) => {
        res.set('Cache-Control', 'no-store').json(readPilot(pilotFile, { now: pilotNow?.() }));
    });
    app.get('/api/factory/board', (_req, res) => {
        const store = open();
        try { res.set('Cache-Control', 'no-store').json(boardData(store)); } catch (e) { res.status(500).json({ error: e.message }); } finally { store.close(); }
    });
    app.post('/api/factory/questions/:id', (req, res) => {
        if (!noamWriter(req, { dir: factoryHome(home) })) return res.status(401).json({ error: NEEDS_KEY });
        const answer = String(req.body?.answer || '').trim().toLowerCase();
        if (!['yes', 'no', 'later', 'seen'].includes(answer) && !/^pick:[1-9]$/.test(answer)) return res.status(400).json({ error: 'answer must be yes, no, later, seen or pick:N' });
        const store = open();
        try {
            const q = store.db.prepare("SELECT * FROM questions WHERE id=? AND status='open'").get(Number(req.params.id));
            if (!q) return res.status(404).json({ error: 'no such open question' });
            if (answer !== 'later') store.answer(q.id, answer);
            store.event(q.project, q.task, 'answered', `${q.kind}: ${answer} (from the board)`);
            res.json({ ok: true });
        } finally { store.close(); }
    });
}

module.exports = { boardData, mountFactoryRoutes };
