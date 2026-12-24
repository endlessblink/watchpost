'use strict';
// The hub on the VPS shows a copy of the projects' plans. What the PC's own programs keep (the Assembly Line's switches,
// task reminders, task claims, "Hey, I'm Working Here", TermFleet's task database) is not there (24.12.2026). On the hub
// these screens say so, and a write is refused: saved there, a switch or a reminder would never reach the program it is for.
// WATCHPOST_HUB=1 comes from deploy/vps/watchpost-hub.service only, so on the PC a missing database stays an error.
const PC_ONLY_HE = 'זה נמצא רק ב-Watchpost שבמחשב, לא בעותק שבשרת.';
const onHub = (env = process.env) => env.WATCHPOST_HUB === '1';

const refuse = (res) => res.status(409).set('Cache-Control', 'no-store')
    .json({ error: 'This lives only in the Watchpost on the PC; this server copy cannot change it.', message_he: PC_ONLY_HE, code: 'PC_ONLY' });

// Mounted before the pages and the routes it stands in for. Returns whether this is the hub.
function mountPcOnly(app, { env = process.env } = {}) {
    if (!onHub(env)) return false;
    // The Hebrew home is built on the phone plugin's answers, which the hub does not have: it would read as "nothing waits".
    app.get(['/home.html', '/index.html'], (_req, res) => res.redirect(302, '/'));
    const empty = (route, body) => app.get(route, (_req, res) => res.set('Cache-Control', 'no-store').json({ ...body, pcOnly: true, message_he: PC_ONLY_HE }));
    empty('/api/assembly-line/projects', { projects: [], changes: [], suggestions: [], coverageAt: null, reviver: null });
    empty('/api/task-reminders', { version: 1, reminders: [] });
    app.all(/^\/api\/(assembly-line|task-reminders)(\/|$)/i, (_req, res) => refuse(res));
    if (!env.WORKING_HERE_URL) app.all(/^\/api\/working-here(\/|$)/i, (_req, res) => refuse(res));
    app.post(/^\/api\/task\/(next|[^/]+\/(claim|lease))\/?$/i, (_req, res) => refuse(res));
    return true;
}

module.exports = { mountPcOnly, onHub, refuse, PC_ONLY_HE };
