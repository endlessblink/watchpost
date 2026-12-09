import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { loadPlugins } = require('../../../lib/plugins/index.js');
const { loopback } = require('../../../lib/plugins/services.js');
const { Devices } = require('../devices.js');
const { buildEvents } = require('../today.js');
const { History } = require('../history.js');
const { Store } = require('../../../modules/factory/store.js');
const { mountFactoryRoutes } = require('../../../modules/factory/board.js');
const quiet = { log() {}, warn() {}, error() {} };

const HOUR = 3600000;
const NOW = Date.parse('2026-12-09T09:00:00Z'); // 11:00 in Israel
const iso = ms => new Date(ms).toISOString();

let root, env, server, base, calls, tasks, factoryHome, store, clock;
async function start() {
    const app = express();
    app.use(express.json());
    mountFactoryRoutes(app, { home: factoryHome });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    const call = loopback(base);
    const services = {
        now: () => clock,
        projects: () => [{ name: 'alpha', root: path.join(root, 'alpha') }, { name: 'eat', root: path.join(root, 'eat-train-repeat') }, { name: 'old', root: '/x', archived: true }],
        tasks: {
            list: async name => tasks[name] || [],
            setStatus: async (project, id, status, why) => { calls.push({ project, id, status, why }); return { success: true }; },
            comment: (project, id, text) => { calls.push({ comment: text, project, id }); return { stored: 'board' }; },
        },
        factory: {
            board: () => call('GET', '/api/factory/board'),
            floor: async () => ({ schema: 'factory-floor.v1', runs: [] }),
            answer: (id, answer) => call('POST', `/api/factory/questions/${id}`, { answer }),
        },
        factoryHome,
        readText: file => { try { return { text: fs.readFileSync(file, 'utf8'), mtime: iso(NOW) }; } catch { return null; } },
    };
    fs.writeFileSync(env.WATCHPOST_PLUGINS_CONFIG, JSON.stringify({ mobile: { enabled: true, watchEveryMin: 0 } }));
    loadPlugins(app, { dir: path.resolve(__dirname, '../..'), env, log: quiet, services });
}
const api = (p, { token, method = 'GET', body } = {}) => fetch(`${base}/api/plugins/mobile/v1${p}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
async function paired() {
    const { code } = new Devices(path.join(env.WATCHPOST_PLUGINS_DATA, 'mobile'), { now: () => NOW }).newCode();
    const r = await api('/pair', { method: 'POST', body: { code, deviceName: 'Pixel' } });
    return (await r.json()).token;
}

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-mobile-'));
    env = { WATCHPOST_PLUGINS_CONFIG: path.join(root, 'plugins.json'), WATCHPOST_PLUGINS_DATA: path.join(root, 'data') };
    factoryHome = path.join(root, 'factory');
    store = new Store(factoryHome);
    calls = [];
    clock = NOW;
    tasks = {
        alpha: [
            { id: 'TASK-1', title: 'new one', status: 'todo', created_at: iso(NOW - 2 * HOUR), updated_at: iso(NOW - 2 * HOUR) },
            { id: 'TASK-2', title: 'back again', status: 'in-progress', created_at: iso(NOW - 9 * 24 * HOUR), updated_at: iso(NOW - HOUR), closed_at: iso(NOW - 3 * 24 * HOUR) },
            { id: 'TASK-3', title: 'moved', status: 'review', created_at: iso(NOW - 9 * 24 * HOUR), updated_at: iso(NOW - 3 * HOUR) },
            { id: 'TASK-4', title: 'quiet', status: 'todo', created_at: iso(NOW - 9 * 24 * HOUR), updated_at: iso(NOW - 5 * 24 * HOUR) },
            { id: 'TASK-5', title: 'finished', status: 'done', created_at: iso(NOW - 9 * 24 * HOUR), updated_at: iso(NOW - 5 * 24 * HOUR) },
        ],
    };
    fs.mkdirSync(path.join(root, 'eat-train-repeat', 'health-app', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(root, 'eat-train-repeat', 'health-app', 'reports', 'deep-audit-summary.txt'), '\nNightly audit: 2 new findings, 0 critical\nmore\n');
    await start();
});
afterEach(() => { server?.close(); store?.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('pairing and auth', () => {
    it('refuses every route without a paired token', async () => {
        expect((await api('/today')).status).toBe(401);
        expect((await api('/today', { token: 'made-up' })).status).toBe(401);
    });
    it('a pairing code works once and gives a working token', async () => {
        const devices = new Devices(path.join(env.WATCHPOST_PLUGINS_DATA, 'mobile'), { now: () => NOW });
        const { code } = devices.newCode();
        const first = await api('/pair', { method: 'POST', body: { code, deviceName: 'Pixel' } });
        expect(first.status).toBe(200);
        const { token, device } = await first.json();
        expect(device.name).toBe('Pixel');
        expect((await api('/pair', { method: 'POST', body: { code } })).status).toBe(401);
        expect((await (await api('/me', { token })).json()).device.name).toBe('Pixel');
        expect(fs.readFileSync(devices.file, 'utf8')).not.toContain(token);
    });
    it('locks pairing after 5 wrong codes', async () => {
        for (let i = 0; i < 5; i++) expect((await api('/pair', { method: 'POST', body: { code: '00000000' } })).status).toBe(401);
        expect((await api('/pair', { method: 'POST', body: { code: '11111111' } })).status).toBe(429);
    });
    it('a revoked device is refused', async () => {
        const token = await paired();
        const { device } = await (await api('/me', { token })).json();
        expect((await api(`/devices/${device.id}`, { token, method: 'DELETE' })).status).toBe(200);
        expect((await api('/me', { token })).status).toBe(401);
    });
});

describe('today', () => {
    it('the first look is only a baseline; later looks record created / reopened / changed', () => {
        let now = NOW;
        const h = new History(root, { now: () => now });
        const base = [{ id: 'A', status: 'todo', title: 'a' }, { id: 'B', status: 'done', title: 'b' }, { id: 'C', status: 'todo', title: 'c' }, { id: 'D', status: 'todo', title: 'd' }];
        expect(h.observe('p', base)).toEqual([]);
        now += HOUR;
        const lines = h.observe('p', [{ id: 'A', status: 'todo', title: 'a' }, { id: 'B', status: 'todo', title: 'b' }, { id: 'C', status: 'review', title: 'c' }, { id: 'D', status: 'todo', title: 'd' }, { id: 'E', status: 'todo', title: 'e' }]);
        expect(lines.map(l => [l.id, l.kind])).toEqual([['B', 'reopened'], ['C', 'changed'], ['E', 'created']]);
        now += HOUR;
        h.observe('p', [{ id: 'E', status: 'review', title: 'e' }]);
        expect(h.recent(NOW).map(l => [l.id, l.kind]).sort()).toEqual([['B', 'reopened'], ['C', 'changed'], ['E', 'created']]);
        now += 2 * 24 * HOUR;
        expect(h.recent()).toEqual([]);
    });
    it('groups by project and adds the nightly audit line', async () => {
        const token = await paired();
        expect((await (await api('/today', { token })).json()).projects).toEqual([]);
        tasks.alpha[0].status = 'in-progress';
        tasks.alpha[4].status = 'todo';
        tasks.alpha.push({ id: 'TASK-6', title: 'brand new', status: 'todo' });
        clock += 60000;
        const body = await (await api('/today', { token })).json();
        expect(body.projects).toHaveLength(1);
        expect(body.projects[0].project).toBe('alpha');
        expect(body.projects[0].created.map(t => t.id)).toEqual(['TASK-6']);
        expect(body.projects[0].reopened.map(t => t.id)).toEqual(['TASK-5']);
        expect(body.projects[0].changed.map(t => t.id)).toEqual(['TASK-1']);
        expect(body.audit.project).toBe('eat');
        expect(body.audit.summary.line).toBe('Nightly audit: 2 new findings, 0 critical');
    });
    it('lists projects with counts and hides archived ones', async () => {
        const token = await paired();
        const body = await (await api('/projects', { token })).json();
        expect(body.projects.map(p => p.name)).toEqual(['alpha', 'eat']);
        expect(body.projects[0]).toMatchObject({ open: 4, review: 1 });
        const list = await (await api('/projects/alpha/tasks', { token })).json();
        expect(list.tasks.map(t => t.id)).toEqual(['TASK-1', 'TASK-2', 'TASK-3', 'TASK-4']);
    });
});

describe('task actions', () => {
    it('approve, reject and status go through Watchpost with who did it', async () => {
        const token = await paired();
        const ok = b => api('/tasks/TASK-3/action', { token, method: 'POST', body: { project: 'alpha', ...b } });
        expect((await ok({ action: 'approve' })).status).toBe(200);
        expect((await ok({ action: 'reject', text: 'button is off' })).status).toBe(200);
        expect((await ok({ action: 'status', value: 'paused' })).status).toBe(200);
        expect(calls.filter(c => c.status).map(c => c.status)).toEqual(['done', 'todo', 'paused']);
        expect(calls[0].why).toContain('Approved by Noam from phone (Pixel)');
        expect(calls.find(c => c.comment).comment).toContain('button is off');
        const log = fs.readFileSync(path.join(env.WATCHPOST_PLUGINS_DATA, 'mobile', 'actions.jsonl'), 'utf8').trim().split('\n');
        expect(log).toHaveLength(3);
        expect(JSON.parse(log[0])).toMatchObject({ device: 'Pixel', action: 'approve', task: 'TASK-3' });
    });
    it('refuses unknown actions, statuses and projects', async () => {
        const token = await paired();
        const post = b => api('/tasks/TASK-3/action', { token, method: 'POST', body: b });
        expect((await post({ project: 'alpha', action: 'delete' })).status).toBe(400);
        expect((await post({ project: 'alpha', action: 'status', value: 'gone' })).status).toBe(400);
        expect((await post({ project: 'nope', action: 'approve' })).status).toBe(400);
        expect((await post({ project: 'alpha', action: 'comment' })).status).toBe(400);
        expect(calls).toHaveLength(0);
    });
});

describe('factory decisions (real factory store and board routes)', () => {
    it('lists an open question and answers it once', async () => {
        const id = store.ask('alpha', 'REQ-12', 'release', 'Release REQ-12?');
        const token = await paired();
        const list = await (await api('/decisions', { token })).json();
        expect(list.decisions).toHaveLength(1);
        expect(list.decisions[0]).toMatchObject({ id: Number(id), project: 'alpha', task: 'REQ-12', answers: ['yes', 'no', 'later'] });
        expect((await api(`/decisions/${id}/answer`, { token, method: 'POST', body: { answer: 'maybe' } })).status).toBe(400);
        expect((await api(`/decisions/${id}/answer`, { token, method: 'POST', body: { answer: 'yes' } })).status).toBe(200);
        expect(store.db.prepare('SELECT status, answer FROM questions WHERE id=?').get(id)).toEqual({ status: 'answered', answer: 'yes' });
        expect((await api(`/decisions/${id}/answer`, { token, method: 'POST', body: { answer: 'no' } })).status).toBe(404);
    });
});

describe('TermFleet contract paths through the plugin', () => {
    it('serves /api/task-statuses and /api/decisions from the mobile plugin', async () => {
        store.ask('alpha', 'REQ-12', 'release', 'Release REQ-12?');
        const s = await (await fetch(`${base}/api/task-statuses`)).json();
        expect(s.statuses.map(x => x.value)).toContain('review');
        const d = await (await fetch(`${base}/api/decisions?state=pending`)).json();
        expect(d.pending).toBe(1);
        expect(d.decisions[0].id).toMatch(/^factory_question:\d+$/);
    });
});

describe('events (push once each)', () => {
    it('morning digest appears from 08:00 Israel time with a stable id', () => {
        const today = { projects: [], audit: {} };
        const before = Date.parse('2026-12-09T05:59:00Z'); // 07:59 Israel
        const after = Date.parse('2026-12-09T06:00:00Z');  // 08:00 Israel
        expect(buildEvents({ now: before, today })).toHaveLength(0);
        expect(buildEvents({ now: after, today })[0].id).toBe('morning-digest:2026-12-09');
    });
    it('decisions carry the factory card id so the phone does not push twice', async () => {
        store.ask('alpha', 'REQ-12', 'release', 'Release REQ-12?');
        const token = await paired();
        const { events } = await (await api('/events', { token })).json();
        const ids = events.map(e => e.id);
        expect(ids[0]).toBe('morning-digest:2026-12-09');
        const decision = events.find(e => e.kind === 'decision');
        expect(decision).toMatchObject({ factoryCardId: 'REQ-12', push: true });
        const review = events.find(e => e.kind === 'review');
        expect(review).toMatchObject({ id: 'review:alpha:TASK-3', push: false });
        const again = await (await api('/events', { token })).json();
        expect(again.events.map(e => e.id)).toEqual(ids);
    });
});
