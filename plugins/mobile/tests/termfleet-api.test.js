import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../../modules/factory/store.js');
const { Inbox, addKey } = require('../../../modules/factory/inbox.js');
const { createEngine } = require('../../../modules/task-engine.js');
const { mountTermfleetRoutes } = require('../termfleet-api.js');

let root, projRoot, store, engine, server, base, key;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'termfleet-api-'));
    projRoot = path.join(root, 'proj');
    store = new Store(path.join(root, 'factory'));
    key = addKey(path.join(root, 'factory'), { name: 'termfleet' });
    engine = createEngine();
    engine.initDb(path.join(projRoot, '.watchpost', 'db.sqlite'));
    const db = new (require('better-sqlite3'))(path.join(projRoot, '.watchpost', 'db.sqlite'));
    const at = new Date().toISOString();
    db.prepare("INSERT INTO tasks(id,title,status,priority,created_at,updated_at,closed_at) VALUES(?,?,?,?,?,?,?)").run('T-1', 'Done one', 'done', 'P1', at, at, at);
    db.prepare("INSERT INTO tasks(id,title,status,priority,created_at,updated_at) VALUES(?,?,?,?,?,?)").run('T-2', 'Open low', 'planned', 'P2', at, at);
    db.prepare("INSERT INTO tasks(id,title,status,priority,created_at,updated_at) VALUES(?,?,?,?,?,?)").run('T-3', 'Open high', 'in_progress', 'P0', at, at);
    db.close();
    const app = express();
    app.use(express.json());
    mountTermfleetRoutes(app, {
        home: path.join(root, 'factory'),
        listProjects: () => [{ name: 'proj', root: projRoot }],
        engineForProject: name => (name === 'proj' ? engine : undefined),
    });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); store.close(); engine.closeDb(); fs.rmSync(root, { recursive: true, force: true }); });

const get = route => fetch(base + route).then(async r => ({ status: r.status, body: await r.json() }));
const post = (route, body, auth = key) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json() }));

function needsNoam(kind = 'question') {
    const inbox = new Inbox(store);
    const r = inbox.submit({ agent: 'a', project: 'proj', words: 'please do X', doing: 'self' });
    inbox.finish(r.id, 'a', { status: 'needs-noam', result: 'should I?', decision: { kind }, lease: r.lease });
    return inbox.get(r.id);
}

describe('task statuses and project tasks', () => {
    it('lists every status with open/closed, and tasks open first by priority', async () => {
        const s = await get('/api/task-statuses');
        expect(s.body.statuses.map(x => x.value)).toEqual(['todo', 'in-progress', 'review', 'paused', 'done']);
        expect(s.body.statuses.find(x => x.value === 'done').open).toBe(false);
        const t = await get('/api/project-tasks?project=proj');
        expect(t.body.tasks.map(x => [x.id, x.status])).toEqual([['T-3', 'in-progress'], ['T-2', 'todo'], ['T-1', 'done']]);
        expect((await get('/api/project-tasks?project=nope')).status).toBe(404);
    });
});

describe('task comments', () => {
    it('adds a comment by noam and lists it back', async () => {
        const c = await post('/api/task/T-2/comment?project=proj', { text: 'looks good', by: 'noam' });
        expect(c.status).toBe(200);
        expect(c.body.comment).toMatchObject({ text: 'looks good', by: 'noam' });
        const list = await get('/api/task/T-2/comments?project=proj');
        expect(list.body.comments).toEqual([expect.objectContaining({ id: c.body.comment.id, text: 'looks good', by: 'noam' })]);
        expect((await post('/api/task/NOPE-1/comment?project=proj', { text: 'x' })).status).toBe(404);
    });
    it('needs a key, also from this machine itself', async () => {
        expect((await post('/api/task/T-2/comment?project=proj', { text: 'x' }, null)).status).toBe(401);
        expect((await post('/api/task/T-2/comment?project=proj', { text: 'x' }, 'wpf_wrong')).status).toBe(401);
        expect((await post('/api/task/T-2/comment?project=proj', { text: 'x', by: 'noam' }, key)).status).toBe(200);
        expect((await get('/api/project-tasks?project=proj')).status).toBe(200); // reads stay open
    });
    it('refuses any other agent key, so no agent answers in Noam\'s name', async () => {
        const codex = addKey(path.join(root, 'factory'), { name: 'codex' });
        expect((await post('/api/task/T-2/comment?project=proj', { text: 'x' }, codex)).status).toBe(401);
    });
});

describe('decisions', () => {
    it('wraps factory questions, approvals and inbox in one list, each once', async () => {
        store.ask('proj', 'T-2', 'release', 'Put T-2 live?');
        needsNoam('question');
        needsNoam('release');
        const d = await get('/api/decisions?state=pending');
        expect(d.body.pending).toBe(3);
        expect(d.body.decisions.map(x => x.source).sort()).toEqual(['approval', 'factory_question', 'inbox']);
        for (const x of d.body.decisions) expect(x.id).toMatch(/^(factory_question|approval|inbox):\d+$/);
    });
    it('refuses an answer from this machine without the key, and keeps the question open', async () => {
        const qid = store.ask('proj', 'T-2', 'release', 'Put T-2 live?');
        expect((await post(`/api/decisions/factory_question:${qid}/answer`, { value: 'approve' }, null)).status).toBe(401);
        expect((await get('/api/decisions')).body.pending).toBe(1);
    });
    it('records one answer and refuses a second with the recorded one', async () => {
        const qid = store.ask('proj', 'T-2', 'release', 'Put T-2 live?');
        const first = await post(`/api/decisions/factory_question:${qid}/answer`, { value: 'approve' });
        expect(first.body).toEqual({ ok: true, state: 'answered' });
        const second = await post(`/api/decisions/factory_question:${qid}/answer`, { value: 'reject' });
        expect(second.status).toBe(409);
        expect(second.body.answer.value).toBe('yes');

        const r = needsNoam('question');
        const id = `inbox:${r.id.slice(4)}`;
        expect((await post(`/api/decisions/${id}/answer`, { value: 'reject', text: 'no thanks' })).body.state).toBe('answered');
        const again = await post(`/api/decisions/${id}/answer`, { value: 'approve' });
        expect(again.status).toBe(409);
        expect(again.body.answer.value).toBe('reject');
        expect((await get('/api/decisions')).body.pending).toBe(0);
    });
    it('keeps a question open on later', async () => {
        const qid = store.ask('proj', 'T-2', 'release', 'Put T-2 live?');
        expect((await post(`/api/decisions/factory_question:${qid}/answer`, { value: 'later' })).body.state).toBe('later');
        expect((await get('/api/decisions')).body.pending).toBe(1);
    });
});

describe('today', () => {
    it('lists task and factory items newest first with the latest audit', async () => {
        store.event('proj', '', 'audit', JSON.stringify({ summary: 'הכל תקין', closed: 2, stuck: 0, created: 3, problems: 0 }));
        needsNoam('question');
        const t = await get('/api/today?since=' + encodeURIComponent(new Date(Date.now() - 3600e3).toISOString()));
        expect(t.body.audit).toMatchObject({ summary: 'הכל תקין', closed: 2, created: 3 });
        const kinds = t.body.items.map(i => i.kind);
        expect(kinds).toContain('task_done');
        expect(kinds).toContain('task_new');
        expect(kinds).toContain('waiting');
        const ats = t.body.items.map(i => i.at);
        expect([...ats].sort().reverse()).toEqual(ats);
        expect((await get('/api/today?since=bad')).status).toBe(400);
    });
});
