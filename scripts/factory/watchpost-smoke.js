#!/usr/bin/env node
// Watchpost smoke check for the factory: start this copy of Watchpost on a free port with a private home folder
// (so it never touches the live install or the live build manager), and prove it answers. Exit 0 = it responds.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const dir = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const free = () => new Promise((resolve, reject) => {
    const s = net.createServer(); s.unref(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

(async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'watchpost-smoke-'));
    const port = await free();
    const child = spawn(process.execPath, ['server.js'], { cwd: dir, stdio: 'ignore', detached: true,
        env: { ...process.env, HOME: home, PORT: String(port), INVOCATION_ID: '', MASTER_PLAN_PATH: path.join(dir, 'MASTER_PLAN.md') } });
    let ok = false, body = '';
    for (let i = 0; i < 150 && !ok; i++) {
        await new Promise(r => setTimeout(r, 200));
        try {
            const r = await fetch(`http://127.0.0.1:${port}/api/status`);
            body = await r.text();
            ok = r.ok && JSON.parse(body).running === true;
        } catch { /* not up yet */ }
    }
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
    fs.rmSync(home, { recursive: true, force: true });
    console.log(ok ? `smoke ok: Watchpost answered on port ${port}` : `smoke FAILED: no answer on port ${port} ${body.slice(0, 200)}`);
    process.exit(ok ? 0 : 1);
})();
