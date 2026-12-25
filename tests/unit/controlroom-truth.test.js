import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const apiPath = require.resolve('../../controlroom/api.js');
const routes = {};
const oldHome = process.env.HOME;
let home;
const covers = (...p) => path.join(home, '.watchpost', 'data', 'covers', ...p);

function call(route, { params = {}, query = {}, body = {} } = {}) {
    let result;
    const res = { status() { return res; }, json(o) { result = o; }, type() { return res; }, send(o) { result = o; } };
    routes[route]({ params, query, body }, res);
    return result;
}

beforeAll(() => {
    // The module reads HOME once, when it loads: a throwaway home keeps it away from the real one.
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-controlroom-'));
    process.env.HOME = home;
    const work = path.join(home, 'work');
    const plan = path.join(work, 'desk', 'MASTER_PLAN.md');
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, '| TASK-100 | Ordinary work | P1 | IN PROGRESS |\n');
    fs.mkdirSync(path.join(home, '.watchpost'), { recursive: true });
    fs.writeFileSync(path.join(home, '.watchpost', 'projects.json'), JSON.stringify([
        { name: 'broken', root: path.join(work, 'broken') },
        { name: 'desk', root: path.join(work, 'desk'), masterPlan: plan },
    ]));
    const sessions = path.join(home, '.claude', 'projects', 'x');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 's.jsonl'), ['desk', 'desk/src', 'desk-old'].map((dir, i) => JSON.stringify({
        type: 'assistant', timestamp: new Date().toISOString(), sessionId: `s${i}`, cwd: path.join(work, dir),
        message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: dir } }] } })).join('\n'));

    delete require.cache[apiPath];
    const add = (route, ...h) => { routes[route] = h.at(-1); };
    require(apiPath)({ get: add, post: add, delete() {}, put() {}, patch() {} },
        { getTaskEngine: p => { if (p.name === 'broken') throw new Error('plan tool is not on this machine'); return null; } });
});
afterAll(() => {
    process.env.HOME = oldHome;
    delete require.cache[apiPath];
    fs.rmSync(home, { recursive: true, force: true });
});

describe('controlroom', () => {
    it('the outlook lists the other projects when one cannot load', () => {
        const { projects } = call('/api/outlook');
        expect(projects.find(p => p.name === 'desk').taskStats.inProgress).toBe(1);
        expect(projects.find(p => p.name === 'broken').taskError).toMatch(/not on this machine/);
        const text = call('/api/outlook', { query: { format: 'markdown' } });
        expect(text).toContain('Tasks could not be read: plan tool is not on this machine');
        expect(text).toContain('- 1 in progress, 0 planned, 0 done');
    });

    it('work in desk-old is not counted as work in desk', () => {
        const { entries } = call('/api/changelog', { query: { days: '1' } });
        expect(Object.fromEntries(entries.map(e => [e.cmd, e.project]))).toEqual({ desk: 'desk', 'desk/src': 'desk', 'desk-old': 'desk-old' });
    });

    it('a restored cover is the one shown, also when its format differs, and the replaced one is kept', () => {
        fs.mkdirSync(covers('history'), { recursive: true });
        fs.writeFileSync(covers('desk.png'), 'new');
        fs.writeFileSync(covers('history', 'desk_1000.jpg'), 'old');
        expect(call('/api/projects/:name/cover/restore', { params: { name: 'desk' }, body: { url: '/api/projects/desk/covers/1000' } })).toMatchObject({ success: true });
        expect(fs.readdirSync(covers()).filter(f => f.startsWith('desk.'))).toEqual(['desk.jpg']);
        expect(fs.readFileSync(covers('desk.jpg'), 'utf8')).toBe('old');
        const kept = fs.readdirSync(covers('history')).find(f => f.endsWith('.png'));
        expect(fs.readFileSync(covers('history', kept), 'utf8')).toBe('new');
    });
});
