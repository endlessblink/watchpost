'use strict';
// "Hey, I'm Working Here" through Watchpost (Noam 19.12.2026): /api/working-here/* is forwarded to the service
// (devops/working-here/CONTRACT.md). Its address comes from WORKING_HERE_URL; the default is the service's own local
// port. Writes (takeover) pass the write guard first, because this is mounted after it.

const DEFAULT_TARGET = 'http://127.0.0.1:6021';
const DOWN_HE = 'הכלי "Hey, I\'m Working Here" לא עונה כרגע. בדקו שהשירות שלו רץ.';

function target(env = process.env) {
    return String(env.WORKING_HERE_URL || DEFAULT_TARGET).replace(/\/+$/, '');
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function mountWorkingHereProxy(app, { env = process.env, fetchImpl = (...a) => fetch(...a), timeoutMs = 8000 } = {}) {
    app.all(/^\/api\/working-here(\/.*)?$/, async (req, res) => {
        const url = target(env) + req.originalUrl;
        try {
            const init = { method: req.method, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) };
            if (!['GET', 'HEAD'].includes(req.method)) {
                // Body may already be parsed by a route-level parser; otherwise forward the raw bytes.
                init.body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length
                    ? JSON.stringify(req.body) : await readBody(req);
                init.headers['Content-Type'] = 'application/json';
            }
            const r = await fetchImpl(url, init);
            const buf = Buffer.from(await r.arrayBuffer());
            res.status(r.status).set('Content-Type', r.headers.get('content-type') || 'application/json').set('Cache-Control', 'no-store').send(buf);
        } catch {
            res.status(502).set('Cache-Control', 'no-store').json({ error: 'working_here_unreachable', message_he: DOWN_HE });
        }
    });
}

module.exports = { mountWorkingHereProxy, target, DOWN_HE, DEFAULT_TARGET };
