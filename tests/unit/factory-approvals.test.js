import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { addKey } = require('../../modules/factory/inbox.js');
const { Approvals, signTap } = require('../../modules/factory/approvals.js');
const { mountInboxRoutes } = require('../../modules/factory/inbox-api.js');
const { consumeApproval } = require('../../modules/factory/approval-client.js');

const SECRET = 'termfleet-test-secret';
let root, store, server, base, runnerKey, agentKey;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-approvals-'));
    store = new Store(root);
    runnerKey = addKey(root, { name: 'pc', role: 'runner' });
    agentKey = addKey(root, { name: 'phone', role: 'agent' });
    const app = express(); app.use(express.json());
    mountInboxRoutes(app, { home: root, tapSecret: () => SECRET });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const tap = (o = {}) => { const t = { card: 'card-1', request: 'REQ-4', task: 'TASK-7', action: 'release', attempt: 2, at: new Date().toISOString(), ...o }; return { ...t, sig: signTap(SECRET, t) }; };
const post = (route, key, body) => fetch(`${base}${route}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe("Noam's one-time approvals", () => {
    it('mints only from a TermFleet-signed tap, once per card, and is used once for exactly what it was given', async () => {
        expect((await post('/api/factory/approvals/mint', runnerKey, { ...tap(), sig: 'f'.repeat(64) })).status).toBe(403);
        expect((await post('/api/factory/approvals/mint', agentKey, tap())).status).toBe(403);
        const minted = await (await post('/api/factory/approvals/mint', runnerKey, tap())).json();
        expect(minted.token).toMatch(/^wpa_/);
        expect((await post('/api/factory/approvals/mint', runnerKey, tap())).status).toBe(409);
        const opts = { url: base, key: runnerKey };
        expect(await consumeApproval({ token: minted.token, task: 'TASK-7', action: 'release', attempt: 3 }, opts)).toMatchObject({ ok: false, reason: /given for TASK-7 release attempt 2/ });
        expect(await consumeApproval({ token: minted.token, task: 'TASK-7', action: 'release', attempt: 2 }, opts)).toEqual({ ok: true });
        expect(await consumeApproval({ token: minted.token, task: 'TASK-7', action: 'release', attempt: 2 }, opts)).toMatchObject({ ok: false, reason: /already used/ });
        expect(await consumeApproval({ token: 'wpa_made_up', task: 'TASK-7', action: 'release', attempt: 2 }, opts)).toMatchObject({ ok: false, reason: /unknown/ });
    });

    it('expires after 24 hours and refuses old taps', () => {
        let t = Date.parse('2026-12-09T08:00:00Z');
        const ap = new Approvals(store, { clock: () => t });
        expect(() => ap.mint(SECRET, tap({ at: '2026-12-09T07:00:00Z' }))).toThrow(/within 15 minutes/);
        const m = ap.mint(SECRET, tap({ at: '2026-12-09T08:00:00Z', attempt: null, action: 'retry' }));
        t += 24 * 3600e3 + 1000;
        expect(ap.consume({ token: m.token, task: 'TASK-7', action: 'retry' })).toMatchObject({ ok: false, reason: /expired/ });
    });

    it('fails closed: no secret on the hub, no hub, or no key means refused', async () => {
        expect(() => new Approvals(store).mint('', tap())).toThrow(/approvals are off/);
        expect(await consumeApproval({ token: 'x', task: 'T', action: 'release' }, { url: '', key: '' })).toMatchObject({ ok: false });
        expect(await consumeApproval({ token: 'x', task: 'T', action: 'release' }, { url: 'http://127.0.0.1:1', key: 'k', timeoutMs: 2000 })).toMatchObject({ ok: false, reason: /unreachable/ });
    });
});
