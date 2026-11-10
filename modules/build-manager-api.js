'use strict';

const path = require('node:path');
const { buildView, loadSettings, agentNamer } = require('./build-manager-view');

function submissionError(req, working = false) {
    if (!['127.0.0.1', 'localhost', '::1', '[::1]', 'endlessblink.tail07658e.ts.net'].includes(req.hostname)) return 'Unrecognized Watchpost host';
    if (req.get('Sec-Fetch-Site') === 'cross-site') return 'Cross-site submissions are not allowed';
    const origin = req.get('Origin');
    if (origin) {
        try {
            const parsed = new URL(origin);
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host !== req.get('host') ||
                parsed.username || parsed.password || parsed.origin !== origin) {
                return 'Origin must match this Watchpost host';
            }
        } catch {
            return 'Invalid origin';
        }
    }
    if (!req.is('application/json')) return 'Submission requires application/json';
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Submission must be an object';
    if (working) {
        const fields = new Set(['project', 'agent', 'title', 'plan', 'done']);
        if (Object.keys(body).some(key => !fields.has(key))) return 'Only project, agent, title, plan and done are accepted';
        if (['project', 'agent'].some(key => typeof body[key] !== 'string') || ['title', 'plan'].some(key => body[key] !== undefined && typeof body[key] !== 'string') ||
            (body.done !== undefined && typeof body.done !== 'boolean')) return 'Project and agent are required; title and plan must be text';
        return null;
    }
    const allowed = new Set(['project', 'sha', 'terminal', 'agent', 'title']);
    if (Object.keys(body).some(key => !allowed.has(key))) return 'Only project, sha, terminal, agent and title are accepted';
    if (typeof body.project !== 'string' || typeof body.sha !== 'string' ||
        ['terminal', 'agent', 'title'].some(key => body[key] !== undefined && typeof body[key] !== 'string')) {
        return 'Project and commit are required; terminal, agent and title must be text';
    }
    return null;
}

function mountBuildManagerRoutes(app, manager) {
    app.get('/api/builds', (_req, res) => {
        res.set('Cache-Control', 'no-store').json(manager.status());
    });
    // The same records as pieces of work in plain words, for the Releases page (modules/build-manager-view.js).
    let agentName = null;
    app.get('/api/builds/view', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            if (!agentName && manager.stateDir) agentName = agentNamer(manager.stateDir);
            return res.json(buildView({ status: manager.status(), projects: manager.projects, agentName: agentName || undefined,
                settings: manager.stateDir ? loadSettings(manager.stateDir) : undefined,
                retryCommand: `${process.execPath} ${path.resolve(__dirname, '..', 'bin', 'watchpost-build')} retry` }));
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
    });
    // "Try again" on the Releases page: repeats the checks of one failed change (the manager refuses anything else).
    app.post('/api/builds/:id/retry', (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!/^\d{1,9}$/.test(req.params.id)) return res.status(400).json({ error: 'A check run number is required' });
        try {
            return res.status(202).json(manager.retry(Number(req.params.id)));
        } catch (err) {
            return res.status(409).json({ error: err.message });
        }
    });
    app.post('/api/builds', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const error = submissionError(req);
        if (error) return res.status(400).json({ error });
        try {
            return res.status(202).json(manager.submit(req.body));
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }
    });
    // An agent says what it is working on, before anything is saved; { done: true } takes it back.
    app.post('/api/builds/working', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const error = submissionError(req, true);
        if (error) return res.status(400).json({ error });
        try { return res.status(202).json(manager.working(req.body)); }
        catch (err) { return res.status(400).json({ error: err.message }); }
    });
    // A terminal reads its own messages here (its hook, or a person); ack=1 marks them read.
    app.get('/api/builds/inbox', (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            return res.json({ messages: manager.inbox(req.query.terminal, { ack: req.query.ack === '1' }) });
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }
    });
    app.get('/builds', (_req, res) => {
        res.set('Cache-Control', 'no-store').sendFile(path.resolve(__dirname, '..', 'build-manager.html'));
    });
}

module.exports = { mountBuildManagerRoutes };
