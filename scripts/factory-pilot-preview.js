'use strict';

// Loopback-only, read-only preview of the existing Factory routes.
// No production Factory DB, worker, credentials or release route is used.
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mountFactoryRoutes } = require('../modules/factory/board');

const port = Number(process.argv[2] || 8825);
if (!Number.isInteger(port) || port < 1024 || port > 65535) process.exit(2);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watchpost-pilot-preview-'));
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method)) return res.sendStatus(405);
    next();
});
app.get('/', (_req, res) => res.redirect('/factory'));
app.get('/dusk-tokens.css', (_req, res) => res.sendFile(path.join(__dirname, '../dusk-tokens.css')));
mountFactoryRoutes(app, { home });
let cleaned = false;
function cleanup() {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(home, { recursive: true, force: true });
}
const server = app.listen(port, '127.0.0.1', () => console.log('Factory pilot preview listening on loopback'));
server.once('error', err => { console.error(err.code || err.name); cleanup(); process.exit(1); });
process.once('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => server.close(() => process.exit(0)));
