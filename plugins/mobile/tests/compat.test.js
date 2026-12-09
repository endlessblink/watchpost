import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { loadPlugins } = require('../../../lib/plugins/index.js');
const { createServices } = require('../../../lib/plugins/services.js');
const { Store } = require('../../../modules/factory/store.js');
const { Inbox, addKey } = require('../../../modules/factory/inbox.js');
const { mountFactoryRoutes } = require('../../../modules/factory/board.js');
const quiet = { log() {}, warn() {}, error() {} };

let root, env, server, base, tasks, factoryHome, store, termfleetKey, codexKey, comments;
const projects = () => ({ projects: [{ name: 'alpha', root: path.join(root, 'alpha') }, { name: 'eat', root: path.join(root, 'eat-train-repeat') }] });

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-compat-'));
    env = { WATCHPOST_PLUGINS_CONFIG: path.join(root, 'plugins.json'), WATCHPOST_PLUGINS_DATA: path.join(root, 'data') };
    factoryHome = path.join(root, 'factory');
    store = new Store(factoryHome);
    termfleetKey = addKey(store.home, { name: 'termfleet' });
    codexKey = addKey(store.home, { name: 'codex' });
    comments = [];
    tasks = { alpha: [
        { id: 'TASK-1', title: 'one', status: 'todo' },
        { id: 'TASK-2', title: 'two', status: 'done' },
        { id: 'TASK-3', title: 'three', status: 'review' },
    ] };
    fs.mkdirSync(path.join(root, 'eat-train-repeat', 'health-app', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(root, 'eat-train-repeat', 'health-app', 'reports', 'deep-audit-summary.txt'), 'הלילה: 3 נסגרו, 1 תקועה\nclosed: 3\nstuck: 1\ncreated: 2\nproblems: 0\n');
    const app = express();
    app.use(express.json());
    mountFactoryRoutes(app, { home: factoryHome });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    const real = createServices({ baseUrl: base, readProjects: projects, planPathForProject: p => p.root, getEngineForPlan: () => null, factoryHome });
    const services = { ...real, tasks: { list: async n => tasks[n] || [], setStatus: async () => ({}), comment: (p, id, text) => { comments.push({ p, id, text }); return { stored: 'board' }; } } };
    fs.writeFileSync(env.WATCHPOST_PLUGINS_CONFIG, JSON.stringify({ mobile: { enabled: true, watchEveryMin: 0 } }));
    loadPlugins(app, { dir: path.resolve(__dirname, '../..'), env, log: quiet, services });
});
afterEach(() => { server?.close(); store?.close(); fs.rmSync(root, { recursive: true, force: true }); });

// Requests from this test come from 127.0.0.1; a proxy header makes them "not local" like Tailscale Serve does.
const remote = { 'x-forwarded-for': '100.64.0.9' };
const get = p => fetch(base + p).then(async r => ({ status: r.status, body: await r.json() }));
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, body: await r.json() }));

function needsNoam(words = 'please release') {
    const inbox = new Inbox(store);
    const r = inbox.submit({ agent: 'claude-code', project: 'alpha', words, doing: 'self' });
    inbox.finish(r.id, 'claude-code', { status: 'needs-noam', result: 'ready to release', decision: { kind: 'release' } });
    return r.id;
}

describe('TermFleet contract', () => {
    it('task statuses and project tasks (open first)', async () => {
        expect((await get('/api/task-statuses')).body.statuses.map(s => [s.value, s.open])).toEqual([['todo', true], ['in-progress', true], ['paused', true], ['review', true], ['done', false]]);
        const r = await get('/api/project-tasks?project=alpha');
        expect(r.body.tasks.map(t => t.id)).toEqual(['TASK-1', 'TASK-3', 'TASK-2']);
        expect(Object.keys(r.body.tasks[0])).toEqual(['id', 'title', 'status', 'priority', 'updated_at']);
        expect((await get('/api/project-tasks')).status).toBe(400);
    });

    it('decisions list factory questions and inbox requests once each, newest first', async () => {
        store.ask('alpha', 'TASK-3', 'release', 'Release TASK-3?');
        const req = needsNoam();
        const r = await get('/api/decisions?state=pending');
        expect(r.body.pending).toBe(2);
        expect(r.body.decisions.map(d => d.source).sort()).toEqual(['factory_question', 'inbox']);
        const q = r.body.decisions.find(d => d.source === 'factory_question');
        expect(q).toMatchObject({ project: 'alpha', task_id: 'TASK-3', body: 'Release TASK-3?' });
        expect(q.options.map(o => o.value)).toEqual(['approve', 'reject', 'later']);
        expect(r.body.decisions.find(d => d.source === 'inbox').id).toBe(`inbox:${req}`);
    });

    it('answers a factory question once; the second answer is 409 with the recorded answer', async () => {
        const id = store.ask('alpha', 'TASK-3', 'release', 'Release TASK-3?');
        expect((await post(`/api/decisions/q:${id}/answer`, { value: 'approve' })).body).toEqual({ ok: true, state: 'answered' });
        expect(store.db.prepare('SELECT answer FROM questions WHERE id=?').get(id).answer).toBe('yes');
        const again = await post(`/api/decisions/q:${id}/answer`, { value: 'reject' });
        expect(again.status).toBe(409);
        expect(again.body.answer).toBe('yes');
    });

    it('answers an inbox request (reject closes it) and refuses a second answer', async () => {
        const req = needsNoam();
        expect((await post(`/api/decisions/inbox:${req}/answer`, { value: 'reject', text: 'not now' })).status).toBe(200);
        expect(new Inbox(store).get(req).status).toBe('cancelled');
        expect((await post(`/api/decisions/inbox:${req}/answer`, { value: 'approve' })).status).toBe(409);
    });

    it('writes from outside need the termfleet key; another agent key is refused', async () => {
        const id = store.ask('alpha', 'TASK-3', 'release', 'Release TASK-3?');
        expect((await post(`/api/decisions/q:${id}/answer`, { value: 'approve' }, remote)).status).toBe(401);
        expect((await post(`/api/decisions/q:${id}/answer`, { value: 'approve' }, { ...remote, authorization: `Bearer ${codexKey}` })).status).toBe(401);
        expect((await post('/api/task/TASK-1/comment?project=alpha', { text: 'hi' }, remote)).status).toBe(401);
        expect((await post(`/api/decisions/q:${id}/answer`, { value: 'approve' }, { ...remote, authorization: `Bearer ${termfleetKey}` })).status).toBe(200);
    });

    it('comments round-trip and are copied to the board', async () => {
        const r = await post('/api/task/TASK-1/comment?project=alpha', { text: 'נראה טוב', by: 'noam' }, { ...remote, authorization: `Bearer ${termfleetKey}` });
        expect(r.body.ok).toBe(true);
        expect(r.body.comment).toMatchObject({ text: 'נראה טוב', by: 'noam' });
        const list = await get('/api/task/TASK-1/comments?project=alpha');
        expect(list.body.comments.map(c => c.text)).toEqual(['נראה טוב']);
        expect(comments[0].text).toContain('נראה טוב');
        expect((await post('/api/task/TASK-1/comment?project=alpha', { text: '' })).status).toBe(400);
    });

    it('today has the audit numbers and items newest first', async () => {
        await get('/api/project-tasks?project=alpha'); // baseline look
        tasks.alpha[0].status = 'done';
        tasks.alpha.push({ id: 'TASK-4', title: 'four', status: 'todo' });
        await new Promise(r => setTimeout(r, 5));
        await get('/api/project-tasks?project=alpha');
        store.ask('alpha', 'TASK-3', 'release', 'Release TASK-3?');
        const r = await get('/api/today');
        expect(r.body.audit).toMatchObject({ summary: 'הלילה: 3 נסגרו, 1 תקועה', closed: 3, stuck: 1, created: 2, problems: 0 });
        const kinds = r.body.items.map(i => [i.kind, i.task_id]);
        expect(kinds).toEqual(expect.arrayContaining([['task_done', 'TASK-1'], ['task_new', 'TASK-4'], ['waiting', 'TASK-3']]));
        const ats = r.body.items.map(i => i.at);
        expect([...ats].sort().reverse()).toEqual(ats);
    });

    it('core routes still win: the plugin never shadows an existing path', async () => {
        const r = await get('/api/factory/board');
        expect(r.body.projects).toBeDefined();
    });
});
