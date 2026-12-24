import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { mountBoardDoor, Board, addKey, removeKey, readKeys, whoIs, LIMITS } = require('../../modules/board-door.js');
const { pullOnce, boardOp } = require('../../modules/board-pull.js');

// In memory where there is a memory folder (BUG-1727): the door writes every call to disk before it answers, so on a disk
// busy with other checks the 133 calls of the limits test took longer than the test may (and than the limits' one minute).
const TMP = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
let root, server, base, research, desk, sync;
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(TMP, 'board-door-'));
    research = addKey(root, { project: 'Research' });
    desk = addKey(root, { project: 'desk' });
    sync = addKey(root, { role: 'sync' });
    const app = express();
    app.use(express.json());               // as server.js does before mounting the door
    mountBoardDoor(app, { home: root });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

const call = async (method, route, key, body, headers = {}) => {
    const res = await fetch(`${base}/api/board${route}`, {
        method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
};

describe('keys', () => {
    it('stores only hashes, binds each key to one project, and revokes at once', async () => {
        const file = fs.readFileSync(path.join(root, 'board-keys.json'), 'utf8');
        expect(file).not.toContain(research);
        expect(fs.statSync(path.join(root, 'board-keys.json')).mode & 0o777).toBe(0o600);
        expect(whoIs(root, research)).toEqual({ name: 'research', role: 'project', project: 'research' });
        expect(whoIs(root, 'wpb_nope')).toBeNull();
        expect(whoIs(root, '')).toBeNull();
        expect(removeKey(root, 'research')).toBe(1);
        expect((await call('GET', '/tasks', research)).status).toBe(401);
    });
    it('rotating a project key makes the old one stop working', () => {
        const again = addKey(root, { project: 'research' });
        expect(whoIs(root, research)).toBeNull();
        expect(whoIs(root, again).project).toBe('research');
        expect(readKeys(root).filter(k => k.project === 'research')).toHaveLength(1);
    });
    it('gives one agent its own key on a project, revoked without touching the project key', () => {
        const dot = addKey(root, { project: 'research', name: 'dot' });
        expect(whoIs(root, dot)).toEqual({ name: 'dot', role: 'project', project: 'research' });
        expect(whoIs(root, research).project).toBe('research');
        expect(() => addKey(root, { project: 'desk', name: 'dot' })).toThrow(/already exists/);
        expect(whoIs(root, dot).project).toBe('research');
        removeKey(root, 'dot');
        expect(whoIs(root, dot)).toBeNull();
        expect(whoIs(root, research).project).toBe('research');
    });
    it('refuses a project name that is not plain', () => {
        expect(() => addKey(root, { project: '../etc' })).toThrow();
        expect(() => addKey(root, { project: '' })).toThrow();
    });
});

describe('the door', () => {
    it('needs a key, and its help page does not', async () => {
        expect((await call('GET', '/tasks')).status).toBe(401);
        expect((await call('GET', '/tasks', 'Bearer-less-garbage')).status).toBe(401);
        const how = await fetch(`${base}/api/board/how`);
        expect(how.status).toBe(200);
        expect(await how.text()).toContain('board door');
    });

    it('add, status, done, cancel with superseded, and list open only', async () => {
        let r = await call('POST', '/tasks', research, { key: 'compare-tools', title: 'Compare note tools', status: 'in-progress', note: 'Noam: compare them' });
        expect(r.status).toBe(200);
        expect(r.json.created).toBe(true);
        expect(r.json.task).toMatchObject({ key: 'compare-tools', status: 'in-progress', board: { state: 'waiting for the PC' } });
        r = await call('POST', '/tasks', research, { key: 'compare-tools', title: 'Compare note tools' });
        expect(r.json.created).toBe(false);                                 // same key, no second task
        await call('POST', '/tasks', research, { key: 'old-plan', title: 'Old plan' });
        await call('POST', '/tasks', research, { key: 'new-plan', title: 'New plan' });
        r = await call('POST', '/tasks/old-plan/cancel', research, { note: 'replaced', superseded_by: 'new-plan' });
        expect(r.json.task).toMatchObject({ status: 'cancelled', superseded_by: 'new-plan' });
        r = await call('POST', '/tasks/compare-tools/status', research, { status: 'review' });
        expect(r.json.task.status).toBe('review');
        r = await call('POST', '/tasks/new-plan/done', research, { note: 'delivered: https://example.com/doc' });
        expect(r.json.task.status).toBe('done');
        r = await call('GET', '/tasks', research);
        expect(r.json.project).toBe('research');
        expect(r.json.tasks.map(t => t.key)).toEqual(['compare-tools']);
        expect((await call('GET', '/tasks?state=all', research)).json.tasks).toHaveLength(3);
    });

    it('a key sees and changes only its own project', async () => {
        await call('POST', '/tasks', research, { key: 'secret-plan', title: 'Research only' });
        expect((await call('GET', '/tasks', desk)).json.tasks).toEqual([]);
        expect((await call('GET', '/tasks/secret-plan', desk)).status).toBe(404);
        expect((await call('POST', '/tasks/secret-plan/done', desk, {})).status).toBe(404);
        // naming another project in the body is refused, not obeyed
        expect((await call('POST', '/tasks', desk, { key: 'x1', title: 't', project: 'research' })).status).toBe(400);
        const b = new Board(root);
        try { expect(b.get('research', 'secret-plan').status).toBe('todo'); } finally { b.close(); }
    });

    it('project keys cannot use the sync calls and the sync key cannot touch tasks', async () => {
        expect((await call('GET', '/sync/pending', research)).status).toBe(403);
        expect((await call('POST', '/sync/applied', research, { project: 'research', key: 'a1', version: 1 })).status).toBe(403);
        expect((await call('GET', '/tasks', sync)).status).toBe(403);
    });

    it('checks every field', async () => {
        const bad = [
            { key: 'A B', title: 't' },
            { key: 'ok-key', title: 'x'.repeat(81) },
            { key: 'ok-key', title: '' },
            { key: 'ok-key', title: 't', status: 'deleted' },
            { key: 'ok-key', title: 't', priority: 'Urgent!!' },
            { key: 'ok-key', title: 't', note: 'n'.repeat(6001) },
            { key: 'ok-key', title: 't', run: 'rm -rf /' },
            { key: 'ok-key', title: { $gt: '' } },
        ];
        for (const body of bad) expect((await call('POST', '/tasks', research, body)).status, JSON.stringify(body)).toBe(400);
        expect((await call('POST', '/tasks', research, '[1,2]')).status).toBe(400);
        expect((await call('POST', '/tasks/no-such/status', research, { status: 'done' })).status).toBe(404);
        expect((await call('POST', '/tasks', research, { key: 'big', title: 't', note: 'n'.repeat(40000) })).status).toBe(413);
        expect((await call('POST', '/tasks', research, { key: 'ctl', title: 'a\u0000b\u0007c' })).json.task.title).toBe('abc');
    });

    it('has no way to delete a task', async () => {
        await call('POST', '/tasks', research, { key: 'keep-me', title: 'Stays' });
        expect((await call('DELETE', '/tasks/keep-me', research)).status).toBe(404);
        expect((await call('GET', '/tasks/keep-me', research)).status).toBe(200);
    });

    it('limits bad keys per address and calls per key, and writes everything to the audit log', async () => {
        const codes = [];
        for (let i = 0; i < LIMITS.badPerIpPerMin + 2; i++) codes.push((await call('GET', '/tasks', 'wpb_wrong')).status);
        expect(codes.slice(0, LIMITS.badPerIpPerMin).every(c => c === 401)).toBe(true);
        expect(codes.at(-1)).toBe(429);
        let last = 0;
        for (let i = 0; i < LIMITS.perKeyPerMin + 1; i++) last = (await call('GET', '/tasks', desk)).status;
        expect(last).toBe(429);
        const b = new Board(root);
        try {
            const log = b.auditLog({ limit: 500 });
            expect(log.some(a => a.outcome === '401 unknown key')).toBe(true);
            expect(log.some(a => a.who === 'desk' && a.outcome === '429 rate limit')).toBe(true);
            expect(JSON.stringify(log)).not.toContain(desk);                  // keys never land in the log
        } finally { b.close(); }
    });
});

describe('the PC pull', () => {
    const hubFor = key => ({
        pending: async () => (await call('GET', '/sync/pending', key)).json,
        applied: async b => (await call('POST', '/sync/applied', key, b)).json,
        boardStatus: async b => (await call('POST', '/sync/board-status', key, b)).json,
    });
    const fakeBoard = (projects = { research: '/boards/research' }) => {
        const tasks = new Map(); const ops = [];
        return {
            ops, tasks,
            projectRoot: async n => projects[n] || null,
            apply: async op => { ops.push(op); const t = tasks.get(op.key) || { id: `T-${tasks.size + 1}` }; t.status = op.status; tasks.set(op.key, t); return { id: t.id }; },
            statuses: async (name, keys) => Object.fromEntries(keys.filter(k => tasks.has(k)).map(k => [k, tasks.get(k).status])),
        };
    };

    it('brings changes onto the board once, and reports where each one is', async () => {
        await call('POST', '/tasks', research, { key: 'r1', title: 'Read the papers', status: 'in-progress' });
        const board = fakeBoard();
        expect(await pullOnce({ hub: hubFor(sync), board })).toMatchObject({ applied: 1, refused: 0 });
        expect(board.ops[0]).toMatchObject({ kind: 'add', project: '/boards/research', key: 'r1', status: 'in-progress' });
        expect((await call('GET', '/tasks/r1', research)).json.task.board).toMatchObject({ state: 'on the board', id: 'T-1' });
        expect(await pullOnce({ hub: hubFor(sync), board })).toMatchObject({ applied: 0 });   // nothing new, nothing resent
        await call('POST', '/tasks/r1/done', research, { note: 'summary posted' });
        await pullOnce({ hub: hubFor(sync), board });
        expect(board.ops.at(-1).status).toBe('done');
    });

    it("carries a long Hebrew note (Noam's words and the context) to the board whole", async () => {
        const note = 'מילה '.repeat(1100).trim() + '\nContext: what a fresh agent needs';
        expect((await call('POST', '/tasks', research, { key: 'long-note', title: 'Long note', note })).status).toBe(200);
        const board = fakeBoard();
        await pullOnce({ hub: hubFor(sync), board });
        expect(board.ops[0].why).toContain(note);
    });

    it('shows a cancelled task as done on the board, naming what replaced it', () => {
        const op = boardOp({ key: 'a1', title: 'A', status: 'cancelled', superseded_by: 'b2', note: '', priority: 'Medium', updated_by: 'research' }, '/r');
        expect(op.status).toBe('done');
        expect(op.why).toContain('superseded by b2');
    });

    it('refuses a project the board does not have, so the agent sees why', async () => {
        await call('POST', '/tasks', desk, { key: 'd1', title: 'Desk thing' });
        const r = await pullOnce({ hub: hubFor(sync), board: fakeBoard({}) });
        expect(r.refused).toBe(1);
        expect((await call('GET', '/tasks/d1', desk)).json.task.board.state).toMatch(/^refused: "desk" is not a project/);
        await call('POST', '/tasks/d1/status', desk, { status: 'in-progress' });   // a newer change tries again
        expect((await call('GET', '/tasks/d1', desk)).json.task.board.state).toBe('waiting for the PC');
    });

    it('leaves a change waiting when the board does not answer', async () => {
        await call('POST', '/tasks', research, { key: 'r2', title: 'Later' });
        const board = { ...fakeBoard(), apply: async () => { throw new Error('ECONNREFUSED'); } };
        const r = await pullOnce({ hub: hubFor(sync), board, isTransient: () => true });
        expect(r).toMatchObject({ applied: 0, waiting: 1 });
        expect((await call('GET', '/tasks/r2', research)).json.task.board.state).toBe('waiting for the PC');
    });

    it('a status Noam changes on the board shows up for the agent, unless the agent has a newer change waiting', async () => {
        await call('POST', '/tasks', research, { key: 'r3', title: 'Board wins' });
        const board = fakeBoard();
        await pullOnce({ hub: hubFor(sync), board });
        board.tasks.get('r3').status = 'done';                                    // Noam closed it on the board
        expect((await pullOnce({ hub: hubFor(sync), board })).boardChanges).toBe(1);
        expect((await call('GET', '/tasks/r3', research)).json.task.status).toBe('done');

        await call('POST', '/tasks', research, { key: 'r4', title: 'Agent wins' });
        await pullOnce({ hub: hubFor(sync), board });
        await call('POST', '/tasks/r4/status', research, { status: 'review' });   // agent's change not applied yet
        board.tasks.get('r4').status = 'paused';
        await hubFor(sync).boardStatus({ project: 'research', statuses: { r4: 'paused' } });
        expect((await call('GET', '/tasks/r4', research)).json.task.status).toBe('review');
    });
});
