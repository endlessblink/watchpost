// The server copy (hub) without the PC's data (24.12.2026): TermFleet's board loads from its plan file, as it did before,
// and what only the PC has says so and refuses changes. On the PC nothing of this applies.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const express = require('express');
const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const cut = (from, to) => { const a = source.indexOf(from); const b = source.indexOf(to, a); if (a < 0 || b < 0) throw new Error(`server.js no longer has: ${a < 0 ? from : to}`); return source.slice(a, b); };
let T, server;
beforeEach(() => { T = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-hub-')); });
afterEach(async () => { if (server) await new Promise(r => server.close(r)); server = null; fs.rmSync(T, { recursive: true, force: true }); });

// The board's own engine choice and list route, cut out of server.js, for a TermFleet plan file with no database beside it.
async function board(env) {
    const plan = path.join(T, 'MASTER_PLAN.md'); const db = path.join(T, 'home/plan-tasks.db');
    fs.writeFileSync(plan, '| ID | Task | Priority | Status |\n|---|---|---|---|\n| **TASK-1** | Build it | P1 | Planned |\n| **TASK-2** | Built | P1 | ✅ DONE |\n');
    const project = { name: 'termfleet', root: T, masterPlan: plan };
    const app = express();
    const pcOnly = fs.existsSync(new URL('../../modules/pc-only.js', import.meta.url)) ? require('../../modules/pc-only') : {};
    const box = { app, fs, path, console: { error() {}, log() {} }, process: { env }, Error, Date, Object, Map, taskServiceError: null, tfTaskDb: db,
        taskEngine: require('../../modules/task-engine'), createTermFleetEngine: require('../../modules/termfleet-canonical-plan').createTermFleetEngine,
        taskClaims: require('../../modules/task-claims'), onHub: () => pcOnly.onHub?.(env), projectForRequest: () => project,
        hasTermFleetPlan: () => true, isTermFleetPlanPath: p => p === plan, resolvePlanForRequest: () => plan, getProjectRoot: () => T,
        readProjects: () => ({ projects: [project] }), readTermFleetTaskRuntime: async t => t, termFleetOwnerNoteVisibility: async t => t, createPlanDoorEngine() {} };
    vm.createContext(box);
    const uses = /^const usesTermFleetDb = .*$/m.exec(source);
    vm.runInContext([uses ? uses[0] : '', cut('const taskEngines = new Map()', '// Which plan file does this request mean?'),
        cut('function engineFor(req)', '\n}\n') + '\n}\n', cut('const requireTaskEngine =', '\n};\n') + '\n};\n',
        cut("app.get('/api/tasks/list'", "require('./modules/task-archive-api')")].join('\n'), box);
    server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/list?project=termfleet`);
    return { status: res.status, body: await res.json() };
}

describe('TermFleet\'s board without its database', () => {
    it('loads on the hub, from the plan file', async () => {
        const r = await board({ WATCHPOST_HUB: '1' });
        expect(r.status).toBe(200);
        expect(r.body.tasks.map(t => [t.id, t.status]).sort()).toEqual([['TASK-1', 'planned'], ['TASK-2', 'done']]);
    });
    it('stays an error on the PC, where the database must be there', async () => {
        expect((await board({})).status).toBe(503);
    });
    it('the hub\'s service file is what says it is the hub', () => {
        expect(fs.readFileSync(new URL('../../deploy/vps/watchpost-hub.service', import.meta.url), 'utf8')).toMatch(/^Environment=WATCHPOST_HUB=1$/m);
    });
});

describe('what only the PC has, on the hub', () => {
    const open = async (env) => {
        const { mountPcOnly } = require('../../modules/pc-only');
        const app = express(); app.use(express.json());
        mountPcOnly(app, { env });
        app.use((_req, res) => res.status(299).end());   // whatever Watchpost would have answered
        server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        const url = `http://127.0.0.1:${server.address().port}`;
        return (method, p) => fetch(url + p, { method, redirect: 'manual' });
    };
    const writes = ['/api/assembly-line/projects/desk', '/api/assembly-line/suggestions/desk', '/api/task-reminders', '/api/task-reminders/clear',
        '/api/working-here/takeover', '/api/task/next', '/api/task/TASK-1/claim', '/api/task/TASK-1/lease', '/API/Task-Reminders/'];

    it('refuses every switch, reminder and claim, and says where it lives', async () => {
        const ask = await open({ WATCHPOST_HUB: '1' });
        for (const p of writes) { const r = await ask('POST', p); expect(r.status, p).toBe(409); expect((await r.json()).message_he).toContain('במחשב'); }
    });
    it('does not show projects as off: the list says it is on the PC', async () => {
        const ask = await open({ WATCHPOST_HUB: '1' });
        expect(await (await ask('GET', '/api/assembly-line/projects')).json()).toMatchObject({ projects: [], pcOnly: true });
        expect(await (await ask('GET', '/api/task-reminders')).json()).toMatchObject({ reminders: [], pcOnly: true });
        expect(fs.readFileSync(new URL('../../line/line.js', import.meta.url), 'utf8')).toContain('data.pcOnly');
        expect((await ask('GET', '/home.html')).headers.get('location')).toBe('/');
    });
    it('leaves task status and everything else alone', async () => {
        const ask = await open({ WATCHPOST_HUB: '1' });
        for (const p of ['/api/task/TASK-1/status', '/api/task/add', '/api/board/tasks']) expect((await ask('POST', p)).status, p).toBe(299);
    });
    it('changes nothing on the PC', async () => {
        const ask = await open({});
        for (const p of writes) expect((await ask('POST', p)).status, p).toBe(299);
        for (const p of ['/home.html', '/api/assembly-line/projects', '/api/task-reminders']) expect((await ask('GET', p)).status, p).toBe(299);
    });
});
