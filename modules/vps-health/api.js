'use strict';
// What the Server screen shows on top: the open problems of the server check and the weekly scan. Only the machine that
// runs the check has them; anywhere else "checked" is null and the screen shows nothing instead of a false "all fine".
const { Store } = require('../factory/store');
const { Monitor } = require('../monitor/monitor');
const { ripe } = require('./alerts');

const SHOWN = ['vps-health', 'vps-weekly'];

function problems({ home, now = () => new Date() } = {}) {
    const store = new Store(home);
    try {
        const m = new Monitor(store, { now }), b = m.board();
        const mine = x => x.project === 'vps' && SHOWN.includes(x.monitor);
        const check = b.monitors.find(x => mine(x) && x.monitor === 'vps-health');
        return { checked: check ? check.last_run : null,
            problems: ripe(b.findings.filter(mine), now()).map(f => ({ key: `${f.monitor}/${f.key}`, what: f.key === '_silent' ? 'הבדיקה של השרת הפסיקה לדווח' : f.key === '_run-failed' ? 'הבדיקה של השרת לא הצליחה לרוץ' : f.what, do: f.key.startsWith('_') ? 'לבדוק את הבדיקה עצמה' : f.do, since: f.first_seen })) };
    } finally { store.close(); }
}

function mountVpsHealthRoutes(app, opts = {}) {
    app.get('/api/vps/problems', (_req, res) => {
        try { res.set('Cache-Control', 'no-store').json(problems(opts)); } catch (e) { res.status(500).json({ error: e.message }); }
    });
}

module.exports = { mountVpsHealthRoutes, problems };
