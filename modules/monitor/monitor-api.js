'use strict';
// HTTP door of the monitoring board (monitor.js), under /api/factory/inbox/monitor/ so it rides the hub's one public door
// (Caddy forwards only /api/factory/inbox* to the hub). Same keys as the factory inbox. .../monitor/how needs no key.
const fs = require('fs');
const path = require('path');
const { Store, factoryHome } = require('../factory/store');
const { whoIs } = require('../factory/inbox');
const { express_json } = require('../factory/inbox-api');
const { Monitor, MonitorError } = require('./monitor');

const HOW = path.resolve(__dirname, '../../docs/monitoring.md');

function mountMonitorRoutes(app, { home, now } = {}) {
    const dir = factoryHome(home);
    const door = fn => (req, res) => {
        const who = whoIs(dir, String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim());
        if (!who) return res.status(401).json({ error: 'a key is needed: Authorization: Bearer <key> (ask Noam for one)', how: '/api/factory/inbox/monitor/how' });
        const store = new Store(home);
        try {
            res.set('Cache-Control', 'no-store').json(fn(new Monitor(store, now ? { now } : {}), who, req));
        } catch (e) {
            res.status(e instanceof MonitorError ? e.code : 500).json({ error: e.message });
        } finally { store.close(); }
    };
    app.get('/api/factory/inbox/monitor/how', (_req, res) => res.type('text/markdown; charset=utf-8').send(fs.readFileSync(HOW, 'utf8')));
    app.post('/api/factory/inbox/monitor/report', express_json, door((m, who, req) => m.report(who.name, req.body || {})));
    app.get('/api/factory/inbox/monitor/board', door(m => m.board()));
    app.get('/api/factory/inbox/monitor/summary', door((m, _who, req) => m.summary({ link: String(req.query.link || '') })));
    // Called only after the summary reached Noam: the next one counts "new" and "closed" from here.
    app.post('/api/factory/inbox/monitor/summary/sent', express_json, door((m, _who, req) => m.summary({ record: true, link: String(req.body?.link || '') })));
}

module.exports = { mountMonitorRoutes };
