// Every write to Watchpost needs a key (11.12.2026): a task's status could be changed with none.
// Runs the real server.js on a throwaway copy: its own home, port, project and keys.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import vm from 'vm';
import { spawn } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../..');
const { addKey } = require('../../modules/factory/inbox');
const { writeHeaders } = require('../../lib/write-key');
const OWNER = 'owner@example.com';

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function startServer(mode, extraEnv = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-guard-')));
    const [app, home, proj, other] = ['app', 'home', 'proj', 'other'].map(n => path.join(dir, n));
    for (const d of [home, proj, other]) fs.mkdirSync(d, { recursive: true });
    const skip = new Set(['node_modules', '.git', '.worktrees', '.claude', 'data', 'local', '.env', 'supervisors', 'tests', '.watchpost', 'BlenderMCP', 'applications']);
    fs.cpSync(ROOT, app, { recursive: true, filter: src => !skip.has(path.relative(ROOT, src).split(path.sep)[0]) || src === ROOT });
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(app, 'node_modules'));
    fs.writeFileSync(path.join(app, 'scripts/build-manager-worker.js'), '');
    const plan = path.join(proj, 'MASTER_PLAN.md');
    fs.writeFileSync(plan, '# Plan\n\n### TASK-901: Throwaway\n**Status**: Todo\n');
    fs.writeFileSync(path.join(app, 'projects.json'), JSON.stringify({ projects: [{ name: 'scratch', root: proj, masterPlan: plan }] }));
    const factory = path.join(home, 'factory');
    const keys = { agent: addKey(factory, { name: 'local-agents' }), termfleet: addKey(factory, { name: 'termfleet' }) };
    fs.mkdirSync(path.join(home, '.config/watchpost'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/watchpost/plugins.json'), '{"mobile":{"enabled":true}}');
    fs.writeFileSync(path.join(home, '.config/watchpost/agent-write.key'), keys.agent + '\n', { mode: 0o600 });
    const port = await freePort();
    const child = spawn(process.execPath, ['server.js'], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, HOME: home, PORT: String(port), MASTER_PLAN_PATH: plan, WATCHPOST_PROJECT_NAME: 'scratch',
        WATCHPOST_FACTORY_HOME: factory, WATCHPOST_FACTORY_INBOX_WATCH: '0', WATCHPOST_WRITE_GUARD: mode, ...extraEnv } });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    // http, not fetch: fetch may not set Host or Origin.
    const call = (method, route, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
            let text = ''; res.on('data', d => { text += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
    });
    for (let i = 0; ; i++) {
        try { await call('GET', '/api/status'); break; } catch (e) { if (i > 100 || child.exitCode !== null) throw new Error(`server did not start: ${out.slice(-800)}`, { cause: e }); await new Promise(r => setTimeout(r, 200)); }
    }
    const bearer = key => ({ Authorization: `Bearer ${key}` });
    const page = async route => /let t="([0-9a-f]{64})"/.exec((await call('GET', route)).text)?.[1];
    const status = (headers, { to = 'review', query = 'project=scratch' } = {}) => call('POST', `/api/task/TASK-901/status?${query}`, { headers, body: { status: to } });
    const log = () => { try { return fs.readFileSync(path.join(home, '.local/state/watchpost/keyless-writes.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
    return { port, plan, home, other, keys, call, bearer, page, status, log, planText: () => fs.readFileSync(plan, 'utf8'),
        stop: () => new Promise(done => { child.on('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); done(); }); child.kill(); }) };
}

describe('write guard, enforce', () => {
    let s;
    beforeAll(async () => { s = await startServer('enforce', { WATCHPOST_PAGE_LOGINS: OWNER }); }, 60000);
    afterAll(() => s?.stop());

    it('refuses a status change without a key, and changes nothing', async () => {
        const before = s.planText();
        const r = await s.status({});
        expect(r.status).toBe(401);
        expect(JSON.parse(r.text)).toMatchObject({ error: 'write key required' });
        expect((await s.status(s.bearer('wpf_wrong'))).status).toBe(401);
        expect(s.planText()).toBe(before);
    });

    it('accepts the agent key and the TermFleet key', async () => {
        expect((await s.status(s.bearer(s.keys.agent))).status).toBe(200);
        expect(s.planText()).toContain('REVIEW');
        expect((await s.status(s.bearer(s.keys.termfleet), { to: 'done' })).status).toBe(200);
        expect(s.planText()).toContain('DONE');
    });

    it('the agent key still cannot answer in Noam\'s name', async () => {
        expect((await s.call('POST', '/api/decisions/inbox:1/answer', { headers: s.bearer(s.keys.agent), body: { value: 'later' } })).status).toBe(401);
        expect((await s.call('POST', '/api/decisions/inbox:1/answer', { headers: s.bearer(s.keys.termfleet), body: { value: 'later' } })).status).toBe(404);
        expect((await s.call('POST', '/api/task/TASK-901/comment?project=scratch', { headers: s.bearer(s.keys.agent), body: { text: 'x' } })).status).toBe(401);
    });

    it('every served page carries the token, and it is accepted', async () => {
        const token = await s.page('/kanban/');
        expect(token).toBeTruthy();
        for (const route of ['/', '/index.html', '/flow/', '/controlroom/', '/vps/', '/skills/', '/builds', '/factory', '/factory/floor', '/line/']) expect(await s.page(route), route).toBe(token);
        expect((await s.status({ 'X-Watchpost-Page': token, Origin: `http://localhost:${s.port}` })).status).toBe(200);
    });

    it('through Tailscale the page is not enough: it must be the owner', async () => {
        const token = await s.page('/kanban/');
        const page = { 'X-Watchpost-Page': token };
        expect((await s.status({ ...page, 'Tailscale-User-Login': 'someone@example.com' })).status).toBe(401);
        expect((await s.status({ ...page, 'X-Forwarded-For': '100.64.0.9' })).status).toBe(401); // a tagged device has no login
        expect((await s.status({ ...page, 'Tailscale-User-Login': OWNER })).status).toBe(200);
    });

    it('a login alone changes nothing, and never answers a decision or flips the switch', async () => {
        const login = { 'Tailscale-User-Login': OWNER };
        const withPage = { ...login, 'X-Watchpost-Page': await s.page('/kanban/') };
        expect((await s.status(login)).status).toBe(401);
        for (const headers of [login, withPage]) {
            expect((await s.call('POST', '/api/decisions/inbox:1/answer', { headers, body: { value: 'later' } })).status).toBe(401);
            expect((await s.call('POST', '/api/task/TASK-901/comment?project=scratch', { headers, body: { text: 'x' } })).status).toBe(401);
            expect((await s.call('POST', '/api/factory/mode', { headers, body: { project: 'scratch', mode: 'off' } })).status).toBe(503);
        }
    });

    it('another website gets no permission and cannot use a page token', async () => {
        const evil = await s.call('OPTIONS', '/api/task/TASK-901/status', { headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' } });
        expect(evil.headers['access-control-allow-origin']).toBeUndefined();
        expect((await s.call('GET', '/api/write-guard/page-token', { headers: { Origin: 'https://example.com' } })).headers['access-control-allow-origin']).toBeUndefined();
        expect((await s.call('GET', '/api/status', { headers: { Origin: 'https://other.example.ts.net' } })).headers['access-control-allow-origin']).toBeUndefined();
        const own = `http://localhost:${s.port}`;
        expect((await s.call('GET', '/api/status', { headers: { Origin: own } })).headers['access-control-allow-origin']).toBe(own);
        const token = await s.page('/kanban/');
        expect((await s.status({ 'X-Watchpost-Page': token, Origin: 'https://example.com' })).status).toBe(401);
        expect((await s.status({ 'X-Watchpost-Page': token, Host: `evil.example:${s.port}` })).status).toBe(401);
    });

    it('a write for an unknown folder or project is refused, never written to the active project', async () => {
        const before = s.planText();
        const key = s.bearer(s.keys.agent);
        expect((await s.status(key, { to: 'todo', query: `cwd=${encodeURIComponent(s.other)}` })).status).toBe(409);
        expect((await s.status(key, { to: 'todo', query: 'project=nobody' })).status).toBe(409);
        const inBody = await s.call('POST', '/api/task/add', { headers: key, body: { cwd: s.other, title: 'Lost task' } });
        expect(inBody.status).toBe(409);
        expect(s.planText()).toBe(before);
        expect((await s.status(key, { to: 'todo', query: `cwd=${encodeURIComponent(path.dirname(s.plan))}` })).status).toBe(200);
    });

    it('covers every write route the app has, in any spelling', async () => {
        for (const [method, route] of [['POST', '/API/Task/TASK-901/status/'], ['POST', '/api/beads/merge/x'], ['POST', '/api/vps/restart/x'], ['DELETE', '/api/projects/scratch'],
            ['PUT', '/api/settings'], ['PATCH', '/api/notes/1'], ['POST', '/api/builds/1/retry'], ['POST', '/api/happy/start'], ['GET', '/api/builds/inbox?agent=x&ack=1'], ['GET', '/api/bots/index.md']]) {
            expect((await s.call(method, route)).status, `${method} ${route}`).toBe(401);
        }
        expect((await s.call('GET', '/api/builds/inbox?agent=x')).status).toBe(200);
    });

    it('wp-task sends the key by itself, and a missing key waits in the queue', async () => {
        const sync = require('../../lib/task-sync');
        // The sender gives an answer 2 s and otherwise tries again later, which is right for real work. This test asks about the key, not
        // about speed: on a busy machine the answer came after 2 s and the change was still waiting (14.12 and 24.12.2026).
        const env = { HOME: s.home, WP_TASK_HOME: path.join(s.home, 'wp-task'), WATCHPOST_URL: `http://127.0.0.1:${s.port}`,
            WP_TASK_REQUEST_TIMEOUT_MS: '20000' };
        expect(writeHeaders(env)).toEqual(s.bearer(s.keys.agent));
        const cfg = sync.config(env), op = { kind: 'add', project: path.dirname(s.plan), key: 'guard-key', title: 'Sent with a key' };
        const was = process.env.WATCHPOST_WRITE_KEY;
        try {
            process.env.WATCHPOST_WRITE_KEY = 'wpf_wrong';
            expect(await sync.submit(cfg, op)).toMatchObject({ queued: true, refused: false });
            process.env.WATCHPOST_WRITE_KEY = s.keys.agent;
            expect(await sync.flush(cfg)).toMatchObject({ sent: 1, dead: 0, pending: 0 });
        } finally { if (was === undefined) delete process.env.WATCHPOST_WRITE_KEY; else process.env.WATCHPOST_WRITE_KEY = was; }
        expect(s.planText()).toContain('Sent with a key');
    });

    it('an open page gets the new token after a restart and sends the call again', async () => {
        const html = (await s.call('GET', '/kanban/')).text;
        const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1].replace(/let t="[0-9a-f]{64}"/, `let t="${'0'.repeat(64)}"`);
        const base = `http://127.0.0.1:${s.port}`;
        const window = { fetch: (i, o) => fetch(typeof i === 'string' ? base + i : i, o) };
        const AbsRequest = class extends Request { constructor(i, o) { super(typeof i === 'string' ? new URL(i, base) : i, o); } };
        vm.runInNewContext(script, { window, location: { origin: base, href: `${base}/kanban/` }, URL, Request: AbsRequest });
        const r = await window.fetch('/api/task/TASK-901/status?project=scratch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"status":"paused"}' });
        expect(r.status).toBe(200);
        expect(s.planText()).toContain('PAUSED');
    });
});

describe('write guard, warn (the default)', () => {
    let s;
    beforeAll(async () => { s = await startServer(''); }, 60000);
    afterAll(() => s?.stop());

    it('lets a keyless write through and notes it, without any key', async () => {
        expect((await s.status({ 'User-Agent': 'old-script' })).status).toBe(200);
        expect((await s.status(s.bearer('wpf_secret-looking'), { query: `project=scratch&key=wpf_in-the-address&cwd=${encodeURIComponent('/some/folder')}` })).status).toBe(200);
        expect((await s.status(s.bearer(s.keys.agent))).status).toBe(200);
        const lines = s.log();
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatchObject({ method: 'POST', path: '/api/task/TASK-901/status', why: 'no key', mode: 'warn', agent: 'old-script' });
        expect(lines[0].ip).toContain('127.0.0.1');
        expect(lines[1]).toMatchObject({ why: 'unknown key', cwd: '/some/folder' });
        expect(JSON.stringify(lines)).not.toContain('wpf_');
    });

    it('even in warn mode, an Assembly Line switch moves only for Noam or a page, never for an agent key or no key', async () => {
        const flip = (headers, on) => s.call('POST', '/api/assembly-line/projects/scratch', { headers, body: { on } });
        expect((await flip({}, true)).status).toBe(403);
        expect((await flip(s.bearer(s.keys.agent), true)).status).toBe(403);
        expect((await flip(s.bearer(s.keys.termfleet), true)).status).toBe(200);
        const token = await s.page('/controlroom/');
        expect((await flip({ 'X-Watchpost-Page': token, Origin: `http://localhost:${s.port}` }, false)).status).toBe(200);
        const stored = JSON.parse(fs.readFileSync(path.join(s.home, '.local/share/watchpost/assembly-line.json'), 'utf8'));
        expect(stored.projects.scratch).toMatchObject({ on: false, by: 'noam (Watchpost page)' });
    });
});
