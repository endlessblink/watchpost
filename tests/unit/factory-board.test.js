import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { boardData, mountFactoryRoutes } = require('../../modules/factory/board.js');

let root, store, server, base;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-board-'));
    store = new Store(root);
    const now = new Date().toISOString();
    const run = (project, task, status) => store.db.prepare(`INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,spend,claimed_done) VALUES(?,?,1,'claude','b','c',?,?,0.25,1)`).run(project, task, status, now);
    run('watchpost', 'TASK-1', 'building');
    run('watchpost', 'TASK-2', 'built');
    run('jellyfin-worker', 'TASK-7', 'joined');
    store.event('jellyfin-worker', 'TASK-7', 'live', 'abc');
    store.db.prepare(`INSERT INTO releases(project,sha,result,at) VALUES('jellyfin-worker','abcdef1234','live',?)`).run(now);
    store.ask('watchpost', 'TASK-2', 'owner-stop', 'TASK-2 touches the build manager. May it go live?', { safety: true });
    const app = express(); app.use(express.json()); mountFactoryRoutes(app, { home: root });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('factory board', () => {
    it('shows both projects in one place with what waits for Noam, what is built, checked and live', () => {
        const d = boardData(store);
        expect(d.projects.map(p => p.project)).toEqual(['jellyfin-worker', 'watchpost']);
        const wp = d.projects[1], jf = d.projects[0];
        expect(wp.waiting).toMatchObject([{ task: 'TASK-2', stop: true }]);
        expect(wp.building.map(b => b.task)).toEqual(['TASK-1']);
        expect(wp.checking.map(c => c.task)).toEqual(['TASK-2']);
        expect(jf.done).toMatchObject([{ task: 'TASK-7', state: 'live', touched: false }]);
        expect(jf.live.sha).toBe('abcdef1234');
        expect(d.numbers).toMatchObject({ tasksFinished: 1, noTouchShare: 1 });
    });

    it('serves the page and the data, and records an answer', async () => {
        expect((await fetch(`${base}/factory`)).status).toBe(200);
        const d = await (await fetch(`${base}/api/factory/board`)).json();
        const q = d.projects.find(p => p.project === 'watchpost').waiting[0];
        expect((await fetch(`${base}/api/factory/questions/${q.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"answer":"maybe"}' })).status).toBe(400);
        expect((await fetch(`${base}/api/factory/questions/${q.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"answer":"yes"}' })).status).toBe(200);
        expect(store.openQuestions('watchpost')).toEqual([]);
        expect(store.db.prepare("SELECT answer FROM questions WHERE id=?").get(q.id).answer).toBe('yes');
    });
});
