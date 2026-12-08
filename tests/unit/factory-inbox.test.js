import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { Inbox, addKey, whoIs, readKeys, removeKey } = require('../../modules/factory/inbox.js');
const { mountInboxRoutes, watchOnce, callBack } = require('../../modules/factory/inbox-api.js');
const { InboxClient, handle, runLoop } = require('../../modules/factory/inbox-runner.js');

let root, store, server, base, agentKey, runnerKey, otherKey, clock;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-inbox-'));
    store = new Store(root);
    clock = { t: Date.parse('2026-12-08T10:00:00Z') };
    agentKey = addKey(root, { name: 'phone-chat' });
    otherKey = addKey(root, { name: 'laptop-codex' });
    runnerKey = addKey(root, { name: 'vps', role: 'runner' });
    const app = express();
    app.use(express.json());
    mountInboxRoutes(app, { home: root });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const call = (method, route, key, body) => fetch(`${base}/api/factory/inbox${route}`, {
    method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
});

describe('factory inbox keys', () => {
    it('keeps only hashes and knows who holds a key', () => {
        const file = fs.readFileSync(path.join(root, 'inbox-keys.json'), 'utf8');
        expect(file).not.toContain(agentKey);
        expect(whoIs(root, agentKey)).toEqual({ name: 'phone-chat', role: 'agent' });
        expect(whoIs(root, runnerKey)).toEqual({ name: 'vps', role: 'runner' });
        expect(whoIs(root, 'wpf_nope')).toBeNull();
        expect(removeKey(root, 'laptop-codex')).toBe(1);
        expect(whoIs(root, otherKey)).toBeNull();
        expect(readKeys(root).map(k => k.name)).toEqual(['phone-chat', 'vps']);
    });
});

describe('factory inbox queue', () => {
    it('gives a stalled request back to the queue, then stops and asks Noam after the attempt limit', () => {
        const inbox = new Inbox(store, { clock: () => clock.t, stallMinutes: 60, attempts: 2 });
        const r = inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'typed messages show twice' });
        expect(inbox.claim({ runner: 'pc', projects: ['watchpost'] })).toBeNull();
        expect(inbox.claim({ runner: 'pc', projects: ['desk'] })).toMatchObject({ id: r.id, status: 'working', attempts: 1 });
        clock.t += 61 * 60000;
        expect(inbox.sweep()).toEqual([r.id]);
        expect(inbox.get(r.id)).toMatchObject({ status: 'queued', runner: '' });
        inbox.claim({ runner: 'vps', projects: ['*'] });
        clock.t += 30 * 60000;
        inbox.heartbeat(r.id, 'vps', { note: 'building' });
        clock.t += 45 * 60000;
        expect(inbox.sweep()).toEqual([]);
        clock.t += 20 * 60000;
        inbox.sweep();
        expect(inbox.get(r.id).status).toBe('needs-noam');
        expect(store.openQuestions('desk')).toMatchObject([{ task: r.id, kind: 'request' }]);
    });

    it('retries a failed attempt and only the owning runner may report', () => {
        const inbox = new Inbox(store, { attempts: 3 });
        const r = inbox.submit({ agent: 'a', project: 'desk', words: 'x' });
        inbox.claim({ runner: 'pc' });
        expect(() => inbox.finish(r.id, 'vps', { status: 'done' })).toThrow(/not working with vps/);
        expect(inbox.finish(r.id, 'pc', { status: 'failed', result: 'tests red' }).status).toBe('queued');
        inbox.claim({ runner: 'pc' });
        expect(inbox.finish(r.id, 'pc', { status: 'done', result: 'live' })).toMatchObject({ status: 'done', result: 'live' });
        expect(inbox.unreported().map(x => x.id)).toEqual([r.id]);
    });
});

describe('factory inbox over HTTP', () => {
    it('refuses without a key and serves the contract without one', async () => {
        expect((await call('POST', '', null, { project: 'desk', words: 'x' })).status).toBe(401);
        const how = await fetch(`${base}/api/factory/inbox/how`);
        expect(how.status).toBe(200);
        expect(await how.text()).toContain('POST <factory address>/api/factory/inbox');
    });

    it('lets an agent hand in work and see only its own, and a runner take and finish it', async () => {
        const bad = await call('POST', '', agentKey, { project: 'desk' });
        expect(bad.status).toBe(400);
        const made = await (await call('POST', '', agentKey, { project: 'desk', words: 'typed messages show twice' })).json();
        expect(made).toMatchObject({ id: 'REQ-1', status: 'queued', agent: 'phone-chat' });
        expect((await call('GET', '/REQ-1', otherKey)).status).toBe(404);
        expect((await (await call('GET', '', otherKey)).json()).requests).toEqual([]);
        expect((await call('POST', '/claim', agentKey, { projects: ['desk'] })).status).toBe(403);
        expect((await call('POST', '', runnerKey, { project: 'desk', words: 'x' })).status).toBe(403);

        const client = new InboxClient({ url: base, key: runnerKey });
        const out = await runLoop({
            client, projects: { desk: '/nowhere' }, once: true, log: () => {},
            work: async (req, { note }) => { await note('planned TASK-9', 'TASK-8'); return { status: 'done', result: 'live: TASK-9' }; },
        });
        expect(out).toMatchObject([{ status: 'done' }]);
        const seen = await (await call('GET', '/REQ-1', agentKey)).json();
        expect(seen).toMatchObject({ status: 'done', result: 'live: TASK-9', runner: 'vps', task: 'TASK-8', note: 'planned TASK-9' });
    });

    it('a runner that crashes mid-work reports the failure so the request is tried again', async () => {
        await call('POST', '', agentKey, { project: 'desk', words: 'x' });
        const client = new InboxClient({ url: base, key: runnerKey });
        const req = await client.claim(['desk']);
        await handle(client, req, { projects: { desk: '/d' }, log: () => {}, work: async () => { throw new Error('disk full'); } });
        expect((await (await call('GET', '/REQ-1', agentKey)).json()).status).toBe('queued');
    });

    it('tells Noam once per finished request through the notify command', async () => {
        const inbox = new Inbox(store);
        const r = inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'x' });
        inbox.claim({ runner: 'vps' });
        inbox.finish(r.id, 'vps', { status: 'needs-noam', result: 'built; release waits for your OK' });
        const out = path.join(root, 'told.txt');
        expect(watchOnce({ home: root, notify: `cat >> ${out}` })).toEqual([r.id]);
        expect(watchOnce({ home: root, notify: `cat >> ${out}` })).toEqual([]);
        await new Promise(res => setTimeout(res, 200));
        expect(fs.readFileSync(out, 'utf8')).toContain('desk needs you: built; release waits for your OK (REQ-1, from phone-chat)');
    });

    it('sends the result straight back to the agent that asked, and keeps trying until it is delivered', async () => {
        expect((await call('POST', '', agentKey, { project: 'desk', words: 'x', callback: 'http://example.com/hook' })).status).toBe(400);
        const got = [];
        const hook = express(); hook.use(express.json());
        let up = false;
        hook.post('/hook', (req, res) => { if (!up) return res.status(503).end(); got.push(req.body); res.json({ ok: true }); });
        const hs = await new Promise(r => { const s = hook.listen(0, '127.0.0.1', () => r(s)); });
        const url = `http://127.0.0.1:${hs.address().port}/hook`;
        const made = await (await call('POST', '', agentKey, { project: 'desk', words: 'fix it', callback: url })).json();
        const inbox = new Inbox(store);
        inbox.claim({ runner: 'vps' });
        inbox.finish(made.id, 'vps', { status: 'done', result: 'live: TASK-4', task: 'TASK-3' });
        expect(await callBack({ home: root })).toEqual([]);
        up = true;
        expect(await callBack({ home: root })).toEqual([made.id]);
        expect(await callBack({ home: root })).toEqual([]);
        expect(got).toMatchObject([{ id: made.id, status: 'done', result: 'live: TASK-4', task: 'TASK-3', project: 'desk' }]);
        hs.close();
    });
});
