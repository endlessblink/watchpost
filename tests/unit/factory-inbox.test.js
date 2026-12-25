import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { Inbox, addKey, whoIs, readKeys, removeKey, codeVersion } = require('../../modules/factory/inbox.js');
const { mountInboxRoutes, watchOnce, callBack } = require('../../modules/factory/inbox-api.js');
const { InboxClient, handle, runLoop, syncDecisions, cardFor } = require('../../modules/factory/inbox-runner.js');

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
        // The notify command runs in the background; on a busy machine it can take a while (VPS deploy, 08.12).
        for (let i = 0; i < 100 && !(fs.existsSync(out) && fs.readFileSync(out, 'utf8').includes('REQ-1')); i++) await new Promise(res => setTimeout(res, 50));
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

    it('shows Noam one card per waiting request and brings his answer back; the runner then acts on it', async () => {
        const runner = new InboxClient({ url: base, key: runnerKey });
        await call('POST', '', agentKey, { project: 'desk', words: 'typed messages show twice' });
        await call('POST', '', agentKey, { project: 'desk', words: 'second thing' });
        // First: built, waits for release OK. Second: stuck.
        await runLoop({ client: runner, projects: { desk: '/d' }, once: true, log: () => {},
            work: async () => ({ status: 'needs-noam', result: 'built and passed every check', task: 'TASK-1', decision: { kind: 'release' } }) });
        const r2 = await runner.claim(['desk']);
        await runner.finish(r2.id, 'failed', 'tests red', undefined, null, r2.lease); // attempt 1 of 3 -> back in the queue
        expect((await runner.waiting()).map(r => [r.id, r.decision.kind])).toEqual([['REQ-1', 'release']]);
        expect(cardFor((await runner.waiting())[0]).options.map(o => o.value)).toEqual(['approve', 'reject', 'route:desk']);

        // A fake TermFleet: cards by id; Noam taps "approve" on REQ-1.
        const posted = new Map();
        const cards = { post: async c => { if (!posted.has(c.id)) posted.set(c.id, { ...c, state: 'pending', answer: null }); return posted.get(c.id); },
            get: async id => posted.get(id) };
        expect(await syncDecisions({ client: runner, cards })).toEqual([]);
        expect(await syncDecisions({ client: runner, cards })).toEqual([]);
        expect(posted.size).toBe(1);
        Object.assign(posted.get('REQ-1'), { state: 'answered', answer: { value: 'approve', label: 'שחרר לאוויר' } });
        expect(await syncDecisions({ client: runner, cards })).toEqual(['REQ-1']);
        const back = await (await call('GET', '/REQ-1', agentKey)).json();
        expect(back).toMatchObject({ status: 'queued', attempts: 0, answer: { value: 'approve', label: 'שחרר לאוויר' } });

        // The runner releases through the project's own step, with the request and task in its environment.
        const out = path.join(root, 'released.txt');
        const done = await runLoop({ client: runner, projects: { desk: root }, onApprove: { desk: `echo "$FACTORY_REQUEST $FACTORY_TASK $FACTORY_LEASE" > ${out}` }, once: true, log: () => {} });
        expect(done).toMatchObject([{ status: 'done' }]);
        expect(fs.readFileSync(out, 'utf8').trim()).toMatch(/^REQ-1 TASK-1 [1-9]\d*$/);   // the release step gets the live lease
        expect((await (await call('GET', '/REQ-1', agentKey)).json()).status).toBe('done');
    });

    it('route sends the work to that agent in TermFleet, retry runs again with his words, reject closes it', async () => {
        const runner = new InboxClient({ url: base, key: runnerKey });
        const inbox = new Inbox(store);
        for (const w of ['a', 'b', 'c']) {
            const r = inbox.submit({ agent: 'phone-chat', project: 'desk', words: w });
            inbox.claim({ runner: 'vps' }); inbox.finish(r.id, 'vps', { status: 'needs-noam', result: 'unclear', decision: { kind: 'question' } });
        }
        expect(() => inbox.answer('REQ-1', { value: 'rm -rf' })).toThrow(/value/);
        inbox.answer('REQ-1', { value: 'route:desk', label: 'העבר לסוכן של הפרויקט' });
        inbox.answer('REQ-2', { value: 'own', label: 'only the typed case' });
        inbox.answer('REQ-3', { value: 'reject', label: 'לא עכשיו' });
        expect(inbox.get('REQ-3').status).toBe('cancelled');
        const team = path.join(root, 'team.sh'), sent = path.join(root, 'sent.txt');
        fs.writeFileSync(team, `#!/bin/sh\nprintf '%s|%s' "$1" "$2" > ${sent}\n`, { mode: 0o755 });
        const seen = [];
        await runLoop({ client: runner, projects: { desk: root }, teamCli: team, once: true, log: () => {}, work: async () => ({ status: 'done', result: 'x' }) });
        expect(fs.readFileSync(sent, 'utf8')).toMatch(/^send\|desk/);
        expect(inbox.get('REQ-1')).toMatchObject({ status: 'done', result: 'sent to desk in TermFleet' });
        await runLoop({ client: runner, projects: { desk: root }, once: true, log: () => {}, work: async req => { seen.push(req.words); return { status: 'done', result: 'fixed' }; } });
        expect(seen[0]).toContain("Noam's answer after the last attempt: only the typed case");
        expect(inbox.get('REQ-2').status).toBe('done');
    });
});

// A request that asked Noam a second time (a release that failed after his yes) was never told to him and could not be
// answered in TermFleet, and the card of his first yes answered it again: a second release nobody approved (25.12.2026).
describe('a request that asks Noam again', () => {
    const { pendingDecisions, answerDecision } = require('../../plugins/mobile/termfleet-api.js');
    const ask = (inbox, result) => { inbox.claim({ runner: 'vps' }); return inbox.finish('REQ-1', 'vps', { status: 'needs-noam', result, decision: { kind: 'release' } }); };

    it('is told and listed again, and takes a new answer', () => {
        const inbox = new Inbox(store);
        inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'ship it' });
        ask(inbox, 'ready'); inbox.markReported('REQ-1');
        inbox.answer('REQ-1', { value: 'approve' });
        ask(inbox, 'release failed');
        expect(inbox.unreported().map(r => r.id)).toEqual(['REQ-1']);
        expect(pendingDecisions(store).map(d => d.id)).toEqual(['approval:1']);
        expect(answerDecision(store, 'approval:1', { value: 'approve' }, 'noam')).toMatchObject({ state: 'answered' });
        inbox.claim({ runner: 'vps' });
        inbox.finish('REQ-1', 'vps', { status: 'done', result: 'live' });
        expect(inbox.unreported().map(r => [r.id, r.status])).toEqual([['REQ-1', 'done']]);
    });
    it('one tap on a card releases once', async () => {
        const inbox = new Inbox(store), runner = new InboxClient({ url: base, key: runnerKey });
        const cards = { post: async () => {}, get: async id => ({ id, state: 'answered', answer: { value: 'approve', label: 'yes' } }) };
        const out = path.join(root, 'releases');
        inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'ship it' });
        ask(inbox, 'ready');
        for (let i = 0; i < 4; i++) await runLoop({ client: runner, cards, projects: { desk: root }, onApprove: { desk: `echo x >> ${out}; exit 1` }, once: true, log: () => {} });
        expect(fs.readFileSync(out, 'utf8')).toBe('x\n');
        expect(inbox.get('REQ-1').status).toBe('needs-noam');
        expect(() => inbox.answer('REQ-1', { value: 'approve', card: 'REQ-1' })).toThrow(/already used/);
        expect(inbox.answer('REQ-1', { value: 'approve', card: 'another-card' }).status).toBe('queued');
    });
});

describe('work an agent does itself', () => {
    it('is registered as working with the agent, kept alive by its own key, and taken over by the factory when it goes quiet', async () => {
        let res = await call('POST', '', agentKey, { project: 'desk', words: 'fix the double message', doing: 'self', stall_minutes: 240 });
        const r = await res.json();
        expect(r).toMatchObject({ status: 'working', runner: 'phone-chat', attempts: 1, stall_minutes: 240 });
        expect((await call('POST', '/claim', runnerKey, {})).status).toBe(409); // runner on unknown code takes no work
        expect((await call('POST', '/claim', runnerKey, { version: 'old' })).status).toBe(409);
        expect((await call('POST', '/claim', runnerKey, { version: codeVersion() })).status).toBe(200);
        expect((await call('GET', `/${r.id}`, agentKey)).status).toBe(200);
        expect((await call('POST', `/${r.id}/heartbeat`, otherKey, { note: 'x' })).status).toBe(403);
        expect(r.lease).toBe(1);
        res = await call('POST', `/${r.id}/heartbeat`, agentKey, { note: 'fix checked, waiting for release', stall_minutes: 5, lease: 1 });
        expect(res.status).toBe(400);
        expect((await call('POST', `/${r.id}/heartbeat`, agentKey, { note: 'no lease' })).status).toBe(400);
        res = await call('POST', `/${r.id}/heartbeat`, agentKey, { note: 'fix checked, waiting for release', lease: 1 });
        expect(await res.json()).toMatchObject({ status: 'working', note: 'fix checked, waiting for release' });
        res = await call('POST', `/${r.id}/finish`, agentKey, { status: 'done', result: 'live as abc123', lease: 1 });
        expect(await res.json()).toMatchObject({ status: 'done', result: 'live as abc123' });
        expect((await call('POST', `/${r.id}/heartbeat`, agentKey, { lease: 1 })).status).toBe(409);

        const inbox = new Inbox(store, { clock: () => clock.t, stallMinutes: 60 });
        const s = inbox.submit({ agent: 'laptop-codex', project: 'desk', words: 'build the loading screen', doing: 'self', stall_minutes: 180 });
        clock.t += 120 * 60000;
        expect(inbox.sweep()).toEqual([]);
        clock.t += 61 * 60000;
        expect(inbox.sweep()).toEqual([s.id]);
        expect(inbox.get(s.id)).toMatchObject({ status: 'queued', runner: '' });
        expect(inbox.claim({ runner: 'pc', projects: ['desk'] })).toMatchObject({ id: s.id, attempts: 2 });
        expect(() => inbox.submit({ agent: 'a', project: 'desk', words: 'x', doing: 'later' })).toThrow(/doing/);
    });
});

describe('review fixes 08.12', () => {
    it('refuses a stale holder with the same name once the work was taken over', () => {
        let t = Date.parse('2026-12-08T10:00:00Z');
        const inbox = new Inbox(store, { clock: () => t, stallMinutes: 60 });
        const r = inbox.submit({ agent: 'a', project: 'desk', words: 'x' });
        const first = inbox.claim({ runner: 'pc' });
        t += 61 * 60000; inbox.sweep();
        const second = inbox.claim({ runner: 'pc' });
        expect(second.lease).toBe(first.lease + 1);
        expect(() => inbox.heartbeat(r.id, 'pc', { lease: first.lease })).toThrow(/lease .* is old/);
        expect(inbox.heartbeat(r.id, 'pc', { lease: second.lease }).status).toBe('working');
    });

    it('takes who answered from the runner key and the card, never from the body', async () => {
        const inbox = new Inbox(store);
        const r = inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'x' });
        inbox.claim({ runner: 'vps' }); inbox.finish(r.id, 'vps', { status: 'needs-noam', result: 'ok?', decision: { kind: 'release' } });
        expect((await call('POST', `/${r.id}/answer`, runnerKey, { value: 'approve', by: 'noam' })).status).toBe(400);
        const res = await call('POST', `/${r.id}/answer`, runnerKey, { value: 'approve', by: 'noam', card: 'REQ-1' });
        expect((await res.json()).answer).toMatchObject({ value: 'approve', by: 'noam (card, via vps)', card: 'REQ-1' });
    });

    it('counts Noam as told only when the notify command succeeded', async () => {
        const inbox = new Inbox(store);
        const r = inbox.submit({ agent: 'a', project: 'desk', words: 'x' });
        inbox.claim({ runner: 'vps' }); inbox.finish(r.id, 'vps', { status: 'done', result: 'ok' });
        expect(watchOnce({ home: root, notify: 'cat >/dev/null; exit 3' })).toEqual([r.id]);
        await new Promise(res => setTimeout(res, 300));
        expect(new Inbox(store).unreported().map(x => x.id)).toEqual([r.id]);
        const out = path.join(root, 'told2.txt');
        watchOnce({ home: root, notify: `cat >> ${out}` });
        for (let i = 0; i < 100 && new Inbox(store).unreported().length; i++) await new Promise(res => setTimeout(res, 50));
        expect(new Inbox(store).unreported()).toEqual([]);
    });
});

describe('work found in git that nobody registered', () => {
    const sha = 'a'.repeat(40);
    it('is kept as seen once per project and commit, and never handed to a runner', () => {
        const inbox = new Inbox(store, { clock: () => clock.t });
        const s = inbox.submit({ agent: 'github-watch', project: 'desk', words: 'Fix login', doing: 'seen', sha: sha.toUpperCase(), branch: 'main' });
        expect(s).toMatchObject({ status: 'seen', sha, branch: 'main' });
        const again = inbox.submit({ agent: 'pc-watch', project: 'desk', words: 'Fix login', doing: 'seen', sha });
        expect(again).toMatchObject({ id: s.id, duplicate: true });
        expect(inbox.submit({ agent: 'github-watch', project: 'watchpost', words: 'x', doing: 'seen', sha }).id).not.toBe(s.id);
        expect(inbox.claim({ runner: 'vps', projects: ['*'] })).toBeNull();
        expect(() => inbox.submit({ agent: 'a', project: 'desk', words: 'x', doing: 'seen', sha: 'abc' })).toThrow(/sha/);
    });
    it('can be handed in over HTTP with an agent key', async () => {
        const r = await call('POST', '', agentKey, { project: 'desk', words: 'Fix login', doing: 'seen', sha, branch: 'feat/x' });
        expect(r.status).toBeLessThan(300);
        expect(await r.json()).toMatchObject({ status: 'seen', sha, branch: 'feat/x' });
        const d = await call('POST', '', agentKey, { project: 'desk', words: 'Fix login', doing: 'seen', sha });
        expect(await d.json()).toMatchObject({ duplicate: true });
        const pc = await call('POST', '', runnerKey, { project: 'desk', words: 'From the PC', doing: 'seen', sha: 'c'.repeat(40), branch: 'main' });
        expect(await pc.json()).toMatchObject({ status: 'seen', agent: 'vps' });
        expect((await call('POST', '', runnerKey, { project: 'desk', words: 'do it' })).status).toBe(403);
    });
});

describe('hub health for watchers', () => {
    it('answers with a key and says what waits, without one it refuses', async () => {
        const inbox = new Inbox(store, { clock: () => clock.t });
        const r = inbox.submit({ agent: 'phone-chat', project: 'desk', words: 'x', doing: 'self' });
        inbox.finish(r.id, 'phone-chat', { status: 'needs-noam', result: 'ok?', decision: { kind: 'release' } });
        expect((await call('GET', '/health')).status).toBe(401);
        const h = await (await call('GET', '/health', runnerKey)).json();
        expect(h).toMatchObject({ schema: 'factory-health.v1', waiting_for_noam: 1, requests: { 'needs-noam': 1 } });
        expect(Array.isArray(h.modes)).toBe(true);
        expect((await call('GET', '/health', agentKey)).status).toBe(200);
    });
});
