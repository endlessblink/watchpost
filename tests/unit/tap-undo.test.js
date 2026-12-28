// Noam's own tap closes or cancels a task, and his own tap takes it back (27.12.2026).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { liveServer } = require('./live-server');

const bin = path.join(__dirname, '../../bin/plan-db');
const ME = 'claude:tap-undo-1', OTHER = 'codex:tap-undo-2';
let s, token;
const root = () => s.roots.one;
const db = (...a) => JSON.parse(execFileSync('python3', [bin, '--cwd', root(), ...a], { encoding: 'utf8' }).trim().split('\n').pop());
const add = title => db('add', title, '--by', ME).id;
const status = id => { const d = new Database(path.join(root(), '.watchpost', 'db.sqlite'), { readonly: true }); try { return d.prepare('select status from tasks where id = ?').get(id).status; } finally { d.close(); } };
const send = async (route, body = {}, page = true) => {
    const r = await fetch(`${s.url}${route}?project=one`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(page ? { 'x-watchpost-page': token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
};
const tap = (id, to) => send(`/api/task/${id}/status`, { status: to }), undo = (id, body, page) => send(`/api/task/${id}/undo`, body, page);

beforeAll(async () => {
    s = await liveServer({ one: '# one\n' });
    execFileSync('git', ['init', '-q', root()]);
    execFileSync('python3', [bin, '--cwd', root(), 'init']);
    token = (await (await fetch(`${s.url}/api/write-guard/page-token`)).json()).token;
}, 60000);
afterAll(() => s?.stop());

describe('a tap that is taken back', () => {
    it('puts an open or a blocked task back as it was', async () => {
        const a = add('Something'), b = add('Waiting');
        db('status', b, 'blocked', '--by', ME, '--why', 'waits for an answer');
        for (const [id, to, was] of [[a, 'done', 'open'], [a, 'dropped', 'open'], [b, 'done', 'blocked']]) {
            expect((await tap(id, to)).status).toBe(200);
            expect(status(id)).toBe(to);
            expect((await undo(id)).body).toMatchObject({ ok: true, status: was });
            expect(status(id)).toBe(was);
        }
        expect((await undo(a)).status).toBe(409); // once only
    });

    it('keeps a task that was in work for the agent that had it', async () => {
        const id = add('In work');
        db('claim', id, '--by', ME, '--why', 'mine');
        expect((await tap(id, 'done')).status).toBe(200);
        expect((await undo(id)).body).toMatchObject({ status: 'open', kept_for: ME });
        expect(() => db('claim', id, '--by', OTHER, '--why', 'x')).toThrow();
        expect(db('claim', id, '--by', ME, '--why', 'again').ok).toBe(true);
    });

    it('is refused once something else happened, for an agent\'s close, and to anyone but his own tap', async () => {
        const moved = add('Moved on'), agents = add('Closed by its agent'), mine = add('Mine');
        await tap(moved, 'done');
        db('status', moved, 'open', '--by', ME, '--why', 'it is not fixed on the phone');
        expect((await undo(moved)).status).toBe(409);
        db('done', agents, '--by', ME, '--why', 'checked on the phone');
        expect((await undo(agents)).status).toBe(409);
        await tap(mine, 'done');
        expect((await undo(mine, {}, false)).status).toBe(403);
        expect((await undo(mine, { agent: ME })).status).toBe(403);
        expect([status(moved), status(agents), status(mine)]).toEqual(['open', 'done', 'done']);
    });
});
