// wp-task: non-blocking, queued, idempotent task sync to Watchpost (Noam, 2026-12-08).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const sync = require('../../lib/task-sync');
const CLI = path.join(__dirname, '../../bin/wp-task');

const PROJECT = '/tmp/fake-project';

// A small stand-in for Watchpost's three task endpoints, writing the same plan format.
function fakeWatchpost({ hang = false } = {}) {
    const state = { md: '# Plan\n\n## Roadmap\n\n### TASK-001: Old task\n\n**Status**: Todo\n', calls: [], refuseAdd: false,
        failTitles: new Set(), extraProjects: [], noPlan: new Set() };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            state.calls.push(`${req.method} ${req.url.split('?')[0]}`);
            if (body) (state.bodies = state.bodies || []).push({ url: req.url.split('?')[0], ...JSON.parse(body) });
            if (hang) return; // never answers
            const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            const b = body ? JSON.parse(body) : {};
            if (req.method === 'GET' && req.url === '/api/projects') return send(200, { projects: [{ name: 'fake', root: PROJECT }, { name: 'other', root: '/tmp/other' }, ...state.extraProjects] });
            if (req.method === 'GET' && req.url.startsWith('/api/master-plan')) {
                const asked = new URL(req.url, 'http://x').searchParams.get('project');
                // Express's default page when a route throws: a 500 that is not JSON.
                if (state.throwsFor && state.throwsFor.has(asked)) { res.writeHead(500, { 'content-type': 'text/html' }); return res.end('<pre>TypeError: boom</pre>'); }
                if (state.slowFor && state.slowFor.has(asked)) return; // never answers for that project
                // Watchpost's real answer when the project's plan file does not exist (server.js /api/master-plan).
                if (state.noPlan.has(asked)) return send(500, { error: 'Failed to read MASTER_PLAN.md', details: `ENOENT: no such file or directory, open '/tmp/${asked}/MASTER_PLAN.md'` });
                if (!req.url.includes('project=fake')) return send(200, { content: 'WRONG PLAN' });
                return send(200, { content: state.md });
            }
            if (req.method === 'POST' && b.project !== 'fake') return send(500, { error: 'wrote to the wrong project' });
            if (req.method === 'POST' && req.url === '/api/task/add') {
                if (state.refuseAdd) return send(400, { error: 'Title too long' });
                if (state.failTitles.has(b.title)) return send(500, { error: 'Internal error' });
                if (state.htmlFailTitles && state.htmlFailTitles.has(b.title)) { res.writeHead(500, { 'content-type': 'text/html' }); return res.end('<pre>TypeError</pre>'); }
                if (state.onAdd) state.onAdd(b);
                const ids = [...state.md.matchAll(/TASK-(\d+)/g)].map(m => Number(m[1]));
                const id = `TASK-${String(Math.max(0, ...ids) + 1).padStart(3, '0')}`;
                state.md += `\n### ${id}: ${b.title}\n\n**Priority**: ${b.priority}\n**Status**: Backlog\n\n${b.description}\n`;
                return send(200, { success: true, task: { id } });
            }
            const m = req.url.match(/^\/api\/task\/([A-Z]+-\d+)\/status$/);
            if (req.method === 'POST' && m) {
                const id = m[1];
                const word = { 'todo': '', 'in-progress': '(🔄 IN PROGRESS)', paused: '(⏸️ PAUSED)', review: '(👀 REVIEW)', done: '(✅ DONE)' }[b.status];
                const human = { 'todo': 'Todo', 'in-progress': 'In Progress', paused: 'Paused', review: 'Review', done: 'Done' }[b.status];
                const re = new RegExp(`^### (?:~~)?${id}(?:~~)?: (.+?)(?: \\([^)]*\\))?$`, 'm');
                if (!re.test(state.md)) return send(404, { error: 'Task not found' });
                state.md = state.md.replace(re, (_, t) => `### ${b.status === 'done' ? `~~${id}~~` : id}: ${t} ${word}`.trim());
                const blockStart = state.md.search(new RegExp(`^### (?:~~)?${id}`, 'm'));
                const rest = state.md.slice(blockStart);
                const next = rest.slice(4).search(/^### /m);
                const block = next === -1 ? rest : rest.slice(0, next + 4);
                state.md = state.md.slice(0, blockStart) + block.replace(/^\*\*Status\*\*:.*$/m, `**Status**: ${human}`) + (next === -1 ? '' : rest.slice(next + 4));
                return send(200, { success: true });
            }
            send(404, { error: 'no route' });
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

let home, servers;
function cfgFor(url, extra = {}) {
    return sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: url, WP_TASK_REQUEST_TIMEOUT_MS: '800', ...extra });
}
const DOWN = 'http://127.0.0.1:9'; // nothing listens on the discard port

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-task-')); servers = []; });
afterEach(() => { for (const s of servers) s.server.close(); fs.rmSync(home, { recursive: true, force: true }); });
async function up(opts) { const s = await fakeWatchpost(opts); servers.push(s); return s; }

const add = (key, title, extra = {}) => ({ kind: 'add', project: PROJECT, key, title, ...extra });

describe('wp-task sync', () => {
    it('adds a task once; repeating the same add never creates a duplicate', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        const r1 = await sync.submit(cfg, add('bug-audit', 'Bug audit to 100 findings', { status: 'in-progress' }));
        const r2 = await sync.submit(cfg, add('bug-audit', 'Bug audit to 100 findings', { status: 'in-progress' }));
        expect(r1.result.existed).toBe(false);
        expect(r2.result).toEqual({ id: r1.result.id, existed: true });
        const tasks = sync.parseTasks(wp.state.md).filter(t => t.key === 'bug-audit');
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status).toBe('in-progress');
        expect(sync.queueFiles(cfg)).toHaveLength(0);
    });

    it('the command sends which session opened the task and where, not as its name', async () => {
        const wp = await up();
        await sync.submit(cfgFor(wp.url), add('opened', 'Opened by a run', { opener: 'codex:run-0001', openedIn: '/tmp/r1' }));
        const sent = wp.state.bodies.find(b => b.url === '/api/task/add');
        expect(sent).toMatchObject({ opener: 'codex:run-0001', openedIn: '/tmp/r1' });
        expect(sent.agent).toBeUndefined();
    });

    it('a named agent writes under its own name, and saying in-progress again is its sign of life', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        await sync.submit(cfg, add('handoff', 'Hand tasks between agents', { status: 'in-progress', agent: 'thread: agents hand over', why: 'branch x' }));
        const sent = wp.state.bodies.filter(b => b.url !== '/api/projects');
        expect(sent.find(b => b.url === '/api/task/add').agent).toBe('thread: agents hand over');
        expect(sent.filter(b => b.url.endsWith('/status')).map(b => [b.status, b.agent, b.why])).toEqual([['in-progress', 'thread: agents hand over', 'branch x']]);
        // the board already says in progress: a named agent's repeat is still sent (sign of life), an unnamed one is not
        await sync.submit(cfg, add('handoff', 'Hand tasks between agents', { status: 'in-progress', agent: 'thread: agents hand over' }));
        await sync.submit(cfg, add('handoff', 'Hand tasks between agents', { status: 'in-progress' }));
        expect(wp.state.bodies.filter(b => b.url.endsWith('/status'))).toHaveLength(2);
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'handoff', to: 'done', agent: 'thread: agents hand over' });
        expect(wp.state.bodies.filter(b => b.url.endsWith('/status')).pop()).toMatchObject({ status: 'done', agent: 'thread: agents hand over' });
    });

    it('refuses an agent name with characters plan-db would not take', async () => {
        const wp = await up();
        await expect(sync.submit(cfgFor(wp.url), add('bad-agent', 'x', { agent: '$(rm -rf)' }))).rejects.toThrow(/--agent/);
    });

    it('does not block when Watchpost is down: queues fast, sends later in order', async () => {
        const cfg = cfgFor(DOWN);
        const t0 = Date.now();
        const r = await sync.submit(cfg, add('steps', 'Step counter UI'));
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'steps', to: 'done' });
        expect(Date.now() - t0).toBeLessThan(3000);
        expect(r.queued).toBe(true);
        expect(sync.queueFiles(cfg)).toHaveLength(2);
        expect(fs.readFileSync(cfg.logFile, 'utf8')).toMatch(/will retry: Watchpost unreachable/);

        const wp = await up();
        const f = await sync.flush(cfgFor(wp.url));
        expect(f).toMatchObject({ sent: 2, dead: 0, pending: 0 });
        expect(sync.findTask(wp.state.md, 'steps').status).toBe('done');
    });

    it('gives up within the deadline when Watchpost hangs', async () => {
        const wp = await up({ hang: true });
        const t0 = Date.now();
        const r = await sync.submit(cfgFor(wp.url), add('hang', 'Hanging server'), { deadlineMs: 1500 });
        // The server never answers. What proves "gives up" is that the one call was cut off by its own timeout
        // (800 ms here) and the change stayed queued. A tight wall-clock bound only measured how loaded the machine
        // was (13.12: 3.2 s on the PC checker running every test file at once); the generous bound below still
        // fails on a real hang, which would never return.
        expect(r.queued).toBe(true);
        expect(r.error).toMatch(/Watchpost unreachable \(timeout\)/);
        expect(wp.state.calls).toHaveLength(1);
        expect(Date.now() - t0).toBeLessThan(10000);
    });

    it('moves refused changes to dead-letter and logs them, without stopping the rest', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        const r = await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'never-added', to: 'done' });
        expect(r.refused).toBe(true);
        wp.state.refuseAdd = true;
        await sync.submit(cfg, add('refused', 'Refused task'));
        wp.state.refuseAdd = false;
        const ok = await sync.submit(cfg, add('fine', 'Fine task'));
        expect(ok.result.id).toMatch(/TASK-/);
        expect(sync.deadFiles(cfg)).toHaveLength(2);
        expect(fs.readFileSync(cfg.logFile, 'utf8').match(/"level":"error"/g)).toHaveLength(2);
    });

    it('refuses a folder Watchpost does not know instead of writing to the active project', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        const r = await sync.submit(cfg, { kind: 'add', project: '/tmp/not-registered', key: 'stray', title: 'Stray' });
        expect(r.refused).toBe(true);
        expect(wp.state.calls.filter(c => c.startsWith('POST'))).toHaveLength(0);
        const sub = await sync.submit(cfg, add('sub-folder', 'From a sub folder', { project: PROJECT + '/health-app' }));
        expect(sub.result.id).toMatch(/TASK-/);
    });

    it('has no address in code: without WATCHPOST_URL it queues and logs, then uses the url file', async () => {
        const urlFile = path.join(home, 'url');
        const none = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL_FILE: urlFile });
        expect(none.baseUrl).toBeNull();
        const r = await sync.submit(none, add('no-url', 'No url yet'));
        expect(r.queued).toBe(true);
        expect(fs.readFileSync(none.logFile, 'utf8')).toMatch(/WATCHPOST_URL is not set/);
        const wp = await up();
        fs.writeFileSync(urlFile, wp.url + '/\n');
        const withFile = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL_FILE: urlFile });
        expect(withFile.baseUrl).toBe(wp.url);
        expect((await sync.flush(withFile)).sent).toBe(1);
    });

    it('rejects bad input before queueing it', async () => {
        const cfg = cfgFor(DOWN);
        await expect(sync.submit(cfg, add('x'.repeat(3), 'y'.repeat(81)))).rejects.toThrow(/max 80/);
        await expect(sync.submit(cfg, add('Bad Key', 'ok'))).rejects.toThrow(/--key/);
        await expect(sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'ok-key', to: 'finished' })).rejects.toThrow(/--to/);
        expect(sync.queueFiles(cfg)).toHaveLength(0);
    });

    it('a second flusher never loses a change: it leaves it for the one holding the lock', async () => {
        const cfg = cfgFor(DOWN);
        fs.mkdirSync(cfg.home, { recursive: true });
        fs.writeFileSync(cfg.lockFile, '1');
        const r = await sync.submit(cfg, add('locked', 'Locked'));
        expect(r.busy).toBe(true);
        expect(r.queued).toBe(true);
        fs.unlinkSync(cfg.lockFile);
        const wp = await up();
        expect((await sync.flush(cfgFor(wp.url))).sent).toBe(1);
    });

    it('reconcile flags hand edits, missing tasks, stuck queue and refusals, then clears its own flag', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        await sync.submit(cfg, add('a-task', 'A task', { status: 'in-progress' }));
        await sync.submit(cfg, add('b-task', 'B task'));
        // someone marks A done by hand, B disappears from the plan
        wp.state.md = wp.state.md.replace(/### (TASK-\d+): A task \(🔄 IN PROGRESS\)/, '### ~~$1~~: A task (✅ DONE)');
        wp.state.md = wp.state.md.replace(/\n### TASK-\d+: B task[\s\S]*$/, '\n');
        const later = Date.now() + 8 * 86400000;
        const r = await sync.reconcile(cfg, { now: later, flagProject: PROJECT });
        expect(r.issues.join('\n')).toMatch(/"a-task".*shows done on the board, last reported in-progress/);
        expect(r.issues.join('\n')).toMatch(/"b-task".*missing/);
        expect(r.issues.join('\n')).toMatch(/no update for 8 days/);
        expect(fs.readFileSync(cfg.reportFile, 'utf8')).toMatch(/issue\(s\)/);
        const flag = sync.findTask(wp.state.md, sync.DRIFT_KEY);
        expect(flag.status).toBe('todo');

        // fix the drift: report A as done, re-add B
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'a-task', to: 'done' });
        await sync.submit(cfg, add('b-task', 'B task'));
        fs.writeFileSync(cfg.logFile, '');
        const clean = await sync.reconcile(cfg, { flagProject: PROJECT });
        expect(clean.issues).toEqual([]);
        expect(sync.findTask(wp.state.md, sync.DRIFT_KEY).status).toBe('done');
        // still only one drift task after a second run
        await sync.reconcile(cfg, { flagProject: PROJECT });
        expect(sync.parseTasks(wp.state.md).filter(t => t.key === sync.DRIFT_KEY)).toHaveLength(1);
    });

    it('reconcile reports changes stuck in the queue', async () => {
        const cfg = cfgFor(DOWN);
        await sync.submit(cfg, add('stuck', 'Stuck'));
        const r = await sync.reconcile(cfg, { now: Date.now() + 3600000 });
        expect(r.issues.join('\n')).toMatch(/Waiting in queue \d+ min: add "stuck"/);
    });

    // 14.12: the queue is shared by every project. One change that kept failing (139 times) held 54 changes
    // of all projects for 14 hours, because flush stopped at the first failure.
    it('one change that keeps failing never holds the changes of other tasks', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.failTitles.add('Stuck task');
        await sync.submit(cfg, add('stuck', 'Stuck task'));
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'stuck', to: 'done' });
        const r = await sync.submit(cfg, add('behind', 'Behind it'));
        expect(r.result && r.result.id).toMatch(/TASK-/);
        expect(sync.findTask(wp.state.md, 'behind')).not.toBeNull();
        // Order still holds within the stuck task: its status change waits behind its add.
        expect(sync.queueFiles(cfg)).toHaveLength(2);
        expect(wp.state.calls.filter(c => c.startsWith('POST /api/task/TASK'))).toHaveLength(0);
        wp.state.failTitles.clear();
        const f = await sync.flush(cfg);
        expect(f).toMatchObject({ sent: 2, pending: 0 });
        expect(sync.findTask(wp.state.md, 'stuck').status).toBe('done');
    });

    it('stops at once when Watchpost does not answer, since every change would fail alike', async () => {
        const cfg = cfgFor(DOWN);
        await sync.submit(cfg, add('a-down', 'A'));
        await sync.submit(cfg, add('b-down', 'B'));
        const log = fs.readFileSync(cfg.logFile, 'utf8').split('\n').filter(l => /will retry/.test(l));
        // Each submit tried only the first change, never walked the whole queue against a dead address.
        expect(log).toHaveLength(2);
        expect(log.every(l => l.includes('"key":"a-down"'))).toBe(true);
    });

    it('a change filed under a folder with no plan is refused at once, naming the projects inside it', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.extraProjects.push({ name: 'umbrella', root: '/tmp/umbrella' }, { name: 'paper-bot', root: '/tmp/umbrella/paper-bot' });
        wp.state.noPlan.add('umbrella');
        const r = await sync.submit(cfg, { kind: 'status', project: '/tmp/umbrella', key: 'paperbot-voice-writer', to: 'done' });
        expect(r.refused).toBe(true);
        const dead = JSON.parse(fs.readFileSync(path.join(cfg.deadDir, sync.deadFiles(cfg)[0]), 'utf8'));
        expect(dead.error).toMatch(/no MASTER_PLAN\.md.*wrong --project folder.*paper-bot/);
        const rep = await sync.reconcile(cfg);
        expect(rep.report).toMatch(/Refused by Watchpost: status "paperbot-voice-writer"/);
    });

    it('parks a change that failed again and again for hours, with the later changes of that task, and raises it', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.failTitles.add('Never lands');
        await sync.submit(cfg, add('never', 'Never lands'));
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'never', to: 'done' });
        // Same failure, but not yet long enough: it stays queued.
        const [first] = sync.queueFiles(cfg);
        const f1 = path.join(cfg.queueDir, first);
        fs.writeFileSync(f1, JSON.stringify({ ...JSON.parse(fs.readFileSync(f1, 'utf8')), failedAnswers: sync.PARK_ATTEMPTS + 5 }));
        await sync.flush(cfg);
        expect(sync.queueFiles(cfg)).toHaveLength(2);
        // Hours later it is parked, and the status change behind it goes with it.
        const later = Date.now() + sync.PARK_AGE_MS + 60000;
        const f = await sync.flush(cfg, { now: () => later });
        expect(f).toMatchObject({ parked: 2, pending: 0 });
        expect(sync.deadFiles(cfg)).toHaveLength(2);
        const rep = await sync.reconcile(cfg);
        expect(rep.report).toMatch(/Parked after failing again and again: add "never": Watchpost failed it \d+ times over \d+ min/);
        expect(rep.report).toMatch(/Parked after failing again and again: status "never": an earlier change of this task was parked/);
        expect(fs.readFileSync(cfg.logFile, 'utf8')).toMatch(/"level":"error","msg":"parked in dead-letter/);
    });

    it('a proxy answering 502 while Watchpost is down parks nothing, however long it lasts', async () => {
        const proxy = http.createServer((req, res) => { req.resume(); res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>Bad Gateway</html>'); });
        await new Promise(r => proxy.listen(0, '127.0.0.1', r));
        servers.push({ server: proxy });
        const cfg = cfgFor(`http://127.0.0.1:${proxy.address().port}`);
        await sync.submit(cfg, add('p-one', 'One'));
        await sync.submit(cfg, add('p-two', 'Two', { project: '/tmp/other' }));
        const later = Date.now() + 10 * sync.PARK_AGE_MS;
        for (let i = 0; i < sync.PARK_ATTEMPTS + 5; i++) await sync.flush(cfg, { now: () => later });
        expect(sync.deadFiles(cfg)).toHaveLength(0);
        expect(sync.queueFiles(cfg)).toHaveLength(2);
        expect(fs.readFileSync(cfg.logFile, 'utf8')).toMatch(/Watchpost unreachable \(502/);
    });

    it('a project whose route throws (a 500 that is not JSON) or never answers holds only its own changes, then parks', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.extraProjects.push({ name: 'broken', root: '/tmp/broken' }, { name: 'slow', root: '/tmp/slow' });
        wp.state.throwsFor = new Set(['broken']);
        wp.state.slowFor = new Set(['slow']);
        await sync.submit(cfg, add('b-1', 'B', { project: '/tmp/broken' }));
        await sync.submit(cfg, add('s-1', 'S', { project: '/tmp/slow' }));
        const r = await sync.submit(cfg, add('fine-1', 'Fine'), { deadlineMs: 8000 });
        expect(r.result && r.result.id).toMatch(/TASK-/);
        const t0 = Date.now();
        // One flush every 7 minutes: 20 counted failures over 2 h 13 min.
        for (let i = 0; i <= sync.PARK_ATTEMPTS; i++) await sync.flush(cfg, { deadlineMs: 8000, now: () => t0 + i * 7 * 60000 });
        expect(sync.queueFiles(cfg)).toHaveLength(0);
        expect(sync.deadFiles(cfg)).toHaveLength(2);
    }, 60000);

    it('parking a change never parks another project\'s change with the same key', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.failTitles.add('Same key here');
        await sync.submit(cfg, add('same-key', 'Same key here'));
        const [first] = sync.queueFiles(cfg);
        const f1 = path.join(cfg.queueDir, first);
        fs.writeFileSync(f1, JSON.stringify({ ...JSON.parse(fs.readFileSync(f1, 'utf8')), failedAnswers: sync.PARK_ATTEMPTS, firstFailedAt: new Date(0).toISOString() }));
        const otherItem = path.join(cfg.queueDir, '999999999999999-other.json');
        fs.writeFileSync(otherItem, JSON.stringify({ ...add('same-key', 'Other', { project: '/tmp/other' }), queuedAt: new Date().toISOString(), attempts: 0 }));
        wp.state.failTitles.add('Other'); // keep it queued; it must not be parked with the first
        await sync.flush(cfg);
        expect(sync.deadFiles(cfg)).toEqual([first]);
        expect(fs.existsSync(otherItem)).toBe(true);
    });

    it('a refused write key (401) holds the queue as it is and never parks anything', async () => {
        const wp = await up();
        const keyless = http.createServer((req, res) => {
            if (req.method === 'GET') { req.pipe(http.request(wp.url + req.url, { method: 'GET' }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); })); return; }
            req.resume(); res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'write key required' }));
        });
        await new Promise(r => keyless.listen(0, '127.0.0.1', r));
        servers.push({ server: keyless });
        const cfg = cfgFor(`http://127.0.0.1:${keyless.address().port}`);
        for (const k of ['k-one', 'k-two', 'k-three']) sync.enqueue(cfg, add(k, k));
        const later = Date.now() + 3 * sync.PARK_AGE_MS;
        for (let i = 0; i < sync.PARK_ATTEMPTS + 2; i++) await sync.flush(cfg, { now: () => (i ? later : Date.now()) });
        expect(sync.deadFiles(cfg)).toHaveLength(0);
        expect(sync.queueFiles(cfg)).toHaveLength(3);
    });

    it('with the real timeouts, a slow project at the head of the queue does not stop the others', async () => {
        const wp = await up();
        const cfg = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: wp.url }); // production defaults: 2 s per call
        wp.state.extraProjects.push({ name: 'slow', root: '/tmp/slow' });
        wp.state.slowFor = new Set(['slow']);
        for (const k of ['s-a', 's-b', 's-c']) sync.enqueue(cfg, add(k, k, { project: '/tmp/slow' }));
        await sync.flush(cfg); // the slow project fails once and is known as troubled from now on
        const t0 = Date.now();
        const r = await sync.submit(cfg, add('healthy', 'Healthy')); // default 4 s deadline
        expect(r.result && r.result.id).toMatch(/TASK-/);
        expect(Date.now() - t0).toBeLessThan(4000);
    }, 30000);

    it('one task whose route throws holds only that task, not the rest of its project', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.htmlFailTitles = new Set(['Throws']);
        sync.enqueue(cfg, add('throws', 'Throws'));
        const second = sync.enqueue(cfg, add('innocent', 'Innocent'));
        const f2 = path.join(cfg.queueDir, second);
        fs.writeFileSync(f2, JSON.stringify({ ...JSON.parse(fs.readFileSync(f2, 'utf8')), failedAnswers: 1, firstFailedAt: new Date().toISOString() }));
        const f = await sync.flush(cfg);
        expect(f.sent).toBe(1);
        expect(sync.findTask(wp.state.md, 'innocent')).not.toBeNull();
    });

    it('an outage leaves the change at the head of the queue untouched as to failures', async () => {
        const cfg = cfgFor(DOWN);
        await sync.submit(cfg, add('head', 'Head'));
        const it = JSON.parse(fs.readFileSync(path.join(cfg.queueDir, sync.queueFiles(cfg)[0]), 'utf8'));
        expect(it.failedAnswers || 0).toBe(0);
    });

    it('many flushes in a few minutes count as one failure, so parking really takes hours', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.failTitles.add('Burst');
        sync.enqueue(cfg, add('burst', 'Burst'));
        const t0 = Date.now();
        for (let i = 0; i < sync.PARK_ATTEMPTS + 10; i++) await sync.flush(cfg, { now: () => t0 + i * 1000 });
        await sync.flush(cfg, { now: () => t0 + sync.PARK_AGE_MS + 60000 });
        expect(sync.deadFiles(cfg)).toHaveLength(0);
        const it = JSON.parse(fs.readFileSync(path.join(cfg.queueDir, sync.queueFiles(cfg)[0]), 'utf8'));
        expect(it.failedAnswers).toBe(2);
    });

    it('a flush never runs past its own deadline, even when one call would take longer', async () => {
        const wp = await up();
        const cfg = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: wp.url, WP_TASK_REQUEST_TIMEOUT_MS: '2000' });
        wp.state.extraProjects.push({ name: 'slow', root: '/tmp/slow' }, { name: 'slow2', root: '/tmp/slow2' });
        wp.state.slowFor = new Set(['slow', 'slow2']);
        sync.enqueue(cfg, add('slow-1', 'Slow', { project: '/tmp/slow' }));
        sync.enqueue(cfg, add('slow-2', 'Slow too', { project: '/tmp/slow2' }));
        const t0 = Date.now();
        // The first change gets its full 2 s; the second is cut at the 2.5 s deadline (else 4 s).
        await sync.flush(cfg, { deadlineMs: 2500 });
        expect(Date.now() - t0).toBeLessThan(3300);
    });

    it('slow projects that never answer go behind a healthy change within a few runs', async () => {
        const wp = await up();
        const cfg = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: wp.url }); // production: 2 s per call, 4 s per run
        wp.state.slowFor = new Set(['s1', 's2', 's3']);
        for (const n of ['s1', 's2', 's3']) {
            wp.state.extraProjects.push({ name: n, root: `/tmp/${n}` });
            sync.enqueue(cfg, add(`k-${n}`, n, { project: `/tmp/${n}` }));
        }
        sync.enqueue(cfg, add('healthy-late', 'Healthy late'));
        for (let i = 0; i < 4 && !sync.findTask(wp.state.md, 'healthy-late'); i++) await sync.flush(cfg);
        expect(sync.findTask(wp.state.md, 'healthy-late')).not.toBeNull();
    }, 40000);

    it('tries while Watchpost gave no answer do not count toward parking', async () => {
        const down = cfgFor(DOWN);
        await sync.submit(down, add('after-outage', 'After outage'));
        for (let i = 0; i < sync.PARK_ATTEMPTS + 2; i++) await sync.flush(down);
        const wp = await up();
        wp.state.failTitles.add('After outage');
        const cfg = cfgFor(wp.url);
        const f = await sync.flush(cfg, { now: () => Date.now() + 3 * sync.PARK_AGE_MS });
        expect(f.parked).toBe(0);
        expect(sync.queueFiles(cfg)).toHaveLength(1);
    });

    it('a change queued while a flush runs is still sent in that run', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        sync.enqueue(cfg, add('first', 'First'));
        wp.state.onAdd = b => { if (b.title === 'First') sync.enqueue(cfg, add('meanwhile', 'Meanwhile')); };
        const f = await sync.flush(cfg);
        expect(f).toMatchObject({ sent: 2, pending: 0 });
        expect(sync.findTask(wp.state.md, 'meanwhile')).not.toBeNull();
    });

    it('order holds per Watchpost project, also when two folders of it file the same task', async () => {
        const wp = await up();
        const cfg = cfgFor(wp.url);
        wp.state.failTitles.add('Sub add');
        await sync.submit(cfg, add('shared', 'Sub add', { project: PROJECT + '/health-app' }));
        await sync.submit(cfg, { kind: 'status', project: PROJECT, key: 'shared', to: 'done' });
        expect(sync.deadFiles(cfg)).toHaveLength(0); // the status change waited instead of being refused
        expect(sync.queueFiles(cfg)).toHaveLength(2);
    });

    it('CLI: exit 0 and "queued" when Watchpost is down, exit 2 on a bad call', () => {
        const env = { ...process.env, WP_TASK_HOME: home, WATCHPOST_URL: DOWN, WP_TASK_REQUEST_TIMEOUT_MS: '500' };
        const ok = spawnSync('node', [CLI, 'add', '--project', PROJECT, '--key', 'cli-task', '--title', 'From CLI', '--deadline', '1'], { env, encoding: 'utf8', timeout: 10000 });
        expect(ok.status).toBe(0);
        expect(ok.stdout).toMatch(/queued/);
        const bad = spawnSync('node', [CLI, 'status', '--project', PROJECT, '--key', 'cli-task', '--to', 'nope'], { env, encoding: 'utf8', timeout: 10000 });
        expect(bad.status).toBe(2);
    });

    it('hook returns at once even when Watchpost hangs, and applies "Task:" lines from a commit', async () => {
        const HOOK = path.join(__dirname, '../../bin/wp-task-hook');
        const hung = await up({ hang: true });
        const env = { ...process.env, WP_TASK_HOME: home, WATCHPOST_URL: hung.url, WP_TASK_REQUEST_TIMEOUT_MS: '500' };
        const t0 = Date.now();
        const r = spawnSync(HOOK, ['flush'], { env, input: '{"hook":"Stop"}', encoding: 'utf8', timeout: 5000 });
        expect(r.status).toBe(0);
        expect(Date.now() - t0).toBeLessThan(1500);

        const wp = await up();
        const cfg = cfgFor(wp.url);
        await sync.submit(cfg, add('hook-task', 'Hook task'));
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-repo-'));
        const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
        git('init', '-q');
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'Fix thing\n\nTask: hook-task done\nTask: Not A Key done');
        // the fake registry knows PROJECT only, so point the hook at it through a symlinked root
        const env2 = { ...process.env, WP_TASK_HOME: home, WATCHPOST_URL: wp.url };
        const t1 = Date.now();
        spawnSync(HOOK, ['commit', repo], { env: env2, encoding: 'utf8', timeout: 5000 });
        expect(Date.now() - t1).toBeLessThan(1500);
        // repo is not registered in the fake: the change must be refused, never written elsewhere
        for (let i = 0; i < 50 && sync.deadFiles(cfg).length === 0; i++) await new Promise(r2 => setTimeout(r2, 100));
        expect(sync.deadFiles(cfg)).toHaveLength(1);
        expect(sync.findTask(wp.state.md, 'hook-task').status).toBe('todo');
        fs.rmSync(repo, { recursive: true, force: true });
    });
});
