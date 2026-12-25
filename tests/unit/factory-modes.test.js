import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { addKey, Inbox } = require('../../modules/factory/inbox.js');
const { signTap } = require('../../modules/factory/approvals.js');
const { mountInboxRoutes } = require('../../modules/factory/inbox-api.js');
const { listenServe } = require('../../modules/serve-listener.js');
const http = require('node:http');

const SECRET = 's';
let root, store, server, serveServer, sock, base, runnerKey, agentKey;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-modes-'));
    store = new Store(root);
    runnerKey = addKey(root, { name: 'pc', role: 'runner' });
    agentKey = addKey(root, { name: 'phone', role: 'agent' });
    new Inbox(store).submit({ agent: 'phone', project: 'watchpost', words: 'x' });
    const app = express(); app.use(express.json());
    mountInboxRoutes(app, { home: root, tapSecret: () => SECRET, ownerLogins: () => ['noam@example.com'] });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    sock = path.join(root, 'serve.sock');
    serveServer = listenServe(app, sock, { log: () => {} });
    await new Promise(r => serveServer.on('listening', r));
});
afterEach(() => { server.close(); serveServer.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
// A request the way Tailscale Serve sends it: through the unix socket.
const viaServe = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ socketPath: sock, method, path: route, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
        let out = ''; res.on('data', d => { out += d; }); res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(out) }));
    });
    r.on('error', reject); r.end(data);
});
const req = (method, route, headers = {}, body) => fetch(`${base}${route}`, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });

describe('the factory switch per project', () => {
    it('reads shadow by default, for an agent key on the public door and openly on Tailscale', async () => {
        expect(await (await req('GET', '/api/factory/inbox/mode?project=desk', { Authorization: `Bearer ${agentKey}` })).json()).toMatchObject({ project: 'desk', mode: 'shadow', by: 'default' });
        expect((await req('GET', '/api/factory/inbox/mode?project=desk')).status).toBe(401);
        expect((await (await req('GET', '/api/factory/mode')).json()).projects).toEqual([expect.objectContaining({ project: 'watchpost', mode: 'shadow' })]);
        expect((await req('GET', '/api/factory/inbox/REQ-1', { Authorization: `Bearer ${agentKey}` })).status).toBe(200);
    });

    it('flips only for Noam on his tailnet login, and logs every change', async () => {
        expect((await req('POST', '/api/factory/mode', {}, { project: 'watchpost', mode: 'off' })).status).toBe(403);
        expect((await viaServe('POST', '/api/factory/mode', { 'Tailscale-User-Login': 'someone@else.com' }, { project: 'watchpost', mode: 'off' })).status).toBe(403);
        // A program on the machine writing Noam's login itself, straight to the TCP port, is refused.
        expect((await req('POST', '/api/factory/mode', { 'Tailscale-User-Login': 'noam@example.com' }, { project: 'watchpost', mode: 'off' })).status).toBe(403);
        const r = await viaServe('POST', '/api/factory/mode', { 'Tailscale-User-Login': 'Noam@example.com' }, { project: 'watchpost', mode: 'off', why: 'pause' });
        expect(await r.json()).toMatchObject({ project: 'watchpost', mode: 'off', by: 'noam (noam@example.com, floor)' });
        expect((await (await req('GET', '/api/factory/mode')).json()).changes[0]).toMatchObject({ from_mode: 'shadow', to_mode: 'off', why: 'pause' });
    });

    it('goes to enforce from a reconnect card only with its one-time approval', async () => {
        const auth = { Authorization: `Bearer ${runnerKey}` };
        expect((await req('POST', '/api/factory/inbox/mode', auth, { project: 'watchpost', token: 'wpa_fake' })).status).toBe(409);
        const t = { card: 'c-9', task: 'watchpost', action: 'reconnect', attempt: null, at: new Date().toISOString() };
        const { token } = await (await req('POST', '/api/factory/approvals/mint', auth, { ...t, sig: signTap(SECRET, t) })).json();
        expect(await (await req('POST', '/api/factory/inbox/mode', auth, { project: 'watchpost', token })).json()).toMatchObject({ mode: 'enforce' });
        expect((await req('POST', '/api/factory/inbox/mode', auth, { project: 'watchpost', token })).status).toBe(409);
    });
});

// On a new store the list answered 500: it read the inbox's table before the inbox had made it (25.12.2026).
describe('a new store', () => {
    it('lists no projects, and then the one whose switch was set', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-modes-new-'));
        const fresh = new Store(dir);
        try {
            const { Modes } = require('../../modules/factory/modes.js');
            const modes = new Modes(fresh);
            expect(modes.all()).toEqual([]);
            modes.set('desk', 'off', 'noam');
            expect(modes.all()).toMatchObject([{ project: 'desk', mode: 'off' }]);
        } finally { fresh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    });
});
