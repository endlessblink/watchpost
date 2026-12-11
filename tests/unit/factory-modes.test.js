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

    it('a tap on the floor only asks; the switch moves after Noam taps yes on the phone, once', async () => {
        // Anyone on the tailnet (even with Noam's real login, e.g. an agent on his PC) only creates a question.
        const asked = await viaServe('POST', '/api/factory/mode', { 'Tailscale-User-Login': 'noam@example.com' }, { project: 'watchpost', mode: 'off', why: 'pause' });
        expect(asked.status).toBe(202);
        const { pending } = await asked.json();
        expect((await (await req('GET', '/api/factory/mode?project=watchpost')).json()).mode).toBe('shadow');
        const r = await (await req('GET', `/api/factory/inbox/${pending}`, { Authorization: `Bearer ${runnerKey}` })).json();
        expect(r).toMatchObject({ status: 'needs-noam', decision: { kind: 'mode', to: 'off', why: 'pause' } });
        const auth = { Authorization: `Bearer ${runnerKey}` };
        expect((await req('POST', '/api/factory/inbox/mode', auth, { request: pending, token: 'wpa_fake' })).status).toBe(409);
        const t = { card: 'c-m', task: pending, action: 'mode', attempt: null, at: new Date().toISOString() };
        const { token } = await (await req('POST', '/api/factory/approvals/mint', auth, { ...t, sig: signTap(SECRET, t) })).json();
        expect(await (await req('POST', '/api/factory/inbox/mode', auth, { request: pending, token })).json()).toMatchObject({ project: 'watchpost', mode: 'off' });
        expect((await (await req('GET', '/api/factory/mode')).json()).changes[0]).toMatchObject({ from_mode: 'shadow', to_mode: 'off', why: 'pause' });
        expect((await req('POST', '/api/factory/inbox/mode', auth, { request: pending, token })).status).toBe(404);
        expect((await req('POST', '/api/factory/mode', {}, { project: 'watchpost', mode: 'loud' })).status).toBe(400);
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
