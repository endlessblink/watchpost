import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
const require = createRequire(import.meta.url);
const offline = require('../../lib/task-offline');
const sync = require('../../lib/task-sync');
const roots = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-offline-')); roots.push(root);
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git('init', '-b', 'main'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n'); git('add', '.gitignore'); git('commit', '-m', 'baseline');
    const worktree = path.join(repo, '.worktrees', 'offline-one'); git('worktree', 'add', '-b', 'offline/one', worktree);
    return { project: repo, worktree, agent: 'codex:offline-test', cfg: sync.config({ WP_TASK_HOME: path.join(root, 'state') }) };
}
const unavailable = async () => ({ code: 4, failure: { kind: 'transport_unavailable', operation: 'read' }, error: 'offline' });
function cached(f, task) {
    fs.mkdirSync(path.join(f.cfg.home, 'context'), { recursive: true });
    const name = crypto.createHash('sha256').update(f.project).digest('hex');
    fs.writeFileSync(path.join(f.cfg.home, 'context', name + '.json'), JSON.stringify({ project: 'fixture', context: { tasks: [task] } }));
}
describe('provisional offline work', () => {
    it('journals isolated preparation durably without queueing ownership', async () => {
        const f = fixture(), r = await offline.begin(f.cfg, f, { contextOp: unavailable });
        expect(r.code).toBe(0); expect(r.json.status).toBe('uncoordinated');
        expect(r.json.base).toMatch(/^[a-f0-9]{40}$/); expect(offline.activeForProject(f.cfg, f.project)).toHaveLength(1);
        expect(sync.queueFiles(f.cfg)).toEqual([]);
        expect(offline.record(f.cfg, { ...f, note: 'local progress' }).code).toBe(0);
        expect(offline.inspect(f.cfg, f).events.at(-1).note).toBe('local progress');
    });
    it('refuses auth, semantic failures, write uncertainty and healthy service', async () => {
        const f = fixture();
        for (const failure of [{ kind: 'authorization', status: 401 }, { kind: 'refused', status: 409 }, { kind: 'server_error', status: 500 }, { kind: 'transport_unavailable', operation: 'write', outcomeUnknown: true }]) {
            expect((await offline.begin(f.cfg, f, { contextOp: async () => ({ code: 4, failure }) })).code).not.toBe(0);
        }
        expect((await offline.begin(f.cfg, f, { contextOp: async () => ({ code: 0, json: { tasks: [], candidates: [] } }) })).code).not.toBe(0);
        expect(offline.inspect(f.cfg, f)).toBeNull();
    });
    it('refuses main, dirty admission, and another agent using the same worktree', async () => {
        const f = fixture();
        expect((await offline.begin(f.cfg, { ...f, worktree: f.project }, { contextOp: unavailable })).code).not.toBe(0);
        fs.writeFileSync(path.join(f.worktree, 'dirty'), 'preserve');
        expect((await offline.begin(f.cfg, f, { contextOp: unavailable })).code).not.toBe(0);
        fs.unlinkSync(path.join(f.worktree, 'dirty'));
        expect((await offline.begin(f.cfg, f, { contextOp: unavailable })).code).toBe(0);
        expect((await offline.begin(f.cfg, { ...f, agent: 'claude:other' }, { contextOp: unavailable })).code).not.toBe(0);
        expect(offline.isProvisional(f.cfg, { project: f.project, agent: 'claude:other', worktree: f.worktree })).toBe(true);
    });
    it('preserves conflicts and only reconciles with a confirmed real claim', async () => {
        const f = fixture(); await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable });
        fs.writeFileSync(path.join(f.worktree, 'work'), 'keep');
        const contextOp = async () => ({ code: 0, json: { tasks: [{ id: 'T-1', blockers: [] }], candidates: [] } });
        expect((await offline.recover(f.cfg, f, { contextOp, claimOp: async () => ({ code: 3, error: 'held' }) })).code).toBe(3);
        expect(offline.inspect(f.cfg, f).status).toBe('conflict');
        expect((await offline.begin(f.cfg, f, { contextOp: unavailable })).code).toBe(3);
        expect(fs.readFileSync(path.join(f.worktree, 'work'), 'utf8')).toBe('keep');
        const good = await offline.recover(f.cfg, f, { contextOp, claimOp: async () => ({ code: 0, json: { id: 'T-1', holder: f.agent, generation: 2, token: 'private' } }) });
        expect(good.code).toBe(0); expect(offline.activeForProject(f.cfg, f.project)).toEqual([]);
        expect(JSON.stringify(offline.inspect(f.cfg, f))).not.toContain('private');
    });
    it('rejects prior known ownership and changed canonical scopes, including a race after claim', async () => {
        const f = fixture(), scope = { id: 'T-1', scope_sha256: 'a'.repeat(64), scope_revision: 1, blockers: [] };
        cached(f, { ...scope, lease: { holder: 'claude:other' } });
        expect((await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable })).code).not.toBe(0);
        cached(f, scope);
        await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable });
        let claims = 0;
        const claimOp = async () => { claims++; return { code: 0, json: { id: 'T-1', holder: f.agent, generation: 2, token: 'secret' } }; };
        const changed = { ...scope, scope_revision: 2 };
        expect((await offline.recover(f.cfg, f, { contextOp: async () => ({ code: 0, json: { tasks: [changed] } }), claimOp })).code).toBe(3);
        expect(claims).toBe(0);
        let reads = 0;
        expect((await offline.recover(f.cfg, f, { contextOp: async () => ({ code: 0, json: { tasks: [reads++ ? changed : scope] } }), claimOp })).code).toBe(3);
        expect(claims).toBe(1); expect(offline.inspect(f.cfg, f).status).toBe('conflict');
    });
    it('adopts an abandoned journal using the new agent identity without inheriting old ownership', async () => {
        const f = fixture(); await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable });
        fs.writeFileSync(path.join(f.worktree, 'saved-work'), 'preserve');
        const actor = 'claude:continuation', op = { ...f, agent: actor, fromAgent: f.agent };
        const calls = [], contextOp = async (_cfg, request) => { calls.push(request); return { code: 0, project: 'fixture', json: { tasks: [{ id: 'T-1', blockers: [] }] } }; };
        const refused = await offline.recover(f.cfg, op, { contextOp, claimOp: async (_cfg, request) => { calls.push(request); return { code: 3, error: 'held elsewhere' }; } });
        expect(refused.code).toBe(3);
        expect(offline.inspect(f.cfg, f)).toMatchObject({ agent: f.agent, status: 'conflict' });
        expect(offline.inspect(f.cfg, op)).toBeNull();
        expect(calls.every(request => request.agent === actor && !request.token)).toBe(true);
        calls.length = 0;
        const recovered = await offline.recover(f.cfg, op, { contextOp, claimOp: async (_cfg, request) => {
            calls.push(request);
            return request.kind === 'claim' ? { code: 0, project: 'fixture', json: { id: 'T-1', holder: actor, generation: 4, token: 'new-owner-receipt' } } : { code: 0, json: { ok: true } };
        } });
        expect(recovered.code).toBe(0);
        expect(offline.inspect(f.cfg, f)).toMatchObject({ agent: f.agent, recoveredBy: actor, status: 'reconciled', ownership: { holder: actor, generation: 4 } });
        expect(calls.every(request => request.agent === actor)).toBe(true);
        expect(calls.find(request => request.kind === 'claim').token).toBeUndefined();
        expect(calls.find(request => request.kind === 'touch').token).toBe('new-owner-receipt');
        expect(fs.readFileSync(path.join(f.worktree, 'saved-work'), 'utf8')).toBe('preserve');
    });
    it('retains provisional state until the real location and progress are confirmed centrally', async () => {
        const f = fixture(); await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable });
        const calls = [], contextOp = async () => ({ code: 0, project: 'fixture', json: { tasks: [{ id: 'T-1', blockers: [] }] } });
        const r = await offline.recover(f.cfg, f, { contextOp, claimOp: async (_cfg, op) => {
            calls.push(op);
            return op.kind === 'claim' ? { code: 0, json: { id: 'T-1', holder: f.agent, generation: 1, token: 'receipt' } } : { code: 4, failure: { kind: 'transport_unavailable', operation: 'write', outcomeUnknown: true } };
        } });
        expect(r.code).toBe(4); expect(offline.inspect(f.cfg, f).status).toBe('uncoordinated');
        expect(calls[1]).toMatchObject({ kind: 'touch', branch: 'offline/one', worktree: f.worktree, token: 'receipt' });
        expect(JSON.stringify(offline.inspect(f.cfg, f))).not.toContain('receipt');
    });
    it('does not let a corrupt journal for another repository block this repository', async () => {
        const a = fixture(), b = fixture(); b.cfg = a.cfg;
        await offline.begin(a.cfg, a, { contextOp: unavailable });
        const file = fs.readdirSync(path.join(a.cfg.home, 'offline')).find(n => n.endsWith('.json'));
        fs.writeFileSync(path.join(a.cfg.home, 'offline', file), '{invalid');
        expect(() => offline.activeForProject(a.cfg, a.project)).toThrow();
        expect(offline.activeForProject(b.cfg, b.project)).toEqual([]);
        expect((await offline.begin(b.cfg, b, { contextOp: unavailable })).code).toBe(0);
    });
    it('holds an OS lock during recovery and releases it when the writer is killed', async () => {
        const f = fixture(); await offline.begin(f.cfg, { ...f, id: 'T-1' }, { contextOp: unavailable });
        const script = `const o=require(${JSON.stringify(require.resolve('../../lib/task-offline'))}); const f=${JSON.stringify(f)}; o.recover(f.cfg,f,{contextOp:()=>{process.stdout.write('locked');setInterval(()=>{},1000);return new Promise(()=>{});}});`;
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        try {
            await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', code => reject(Error('writer exited ' + code))); });
            expect(offline.record(f.cfg, { ...f, note: 'must wait' }).code).toBe(2);
        } finally { child.kill('SIGKILL'); await new Promise(resolve => child.once('close', resolve)); }
        expect(offline.record(f.cfg, { ...f, note: 'resumed after process death' }).code).toBe(0);
    });
    it('defers queued shared writes without replaying or deleting them', async () => {
        const f = fixture(); await offline.begin(f.cfg, f, { contextOp: unavailable });
        const op = { kind: 'status', project: f.project, key: 'offline-task', to: 'done' };
        sync.enqueue(f.cfg, op);
        await expect(sync.applyOp(f.cfg, op, {})).rejects.toMatchObject({ deferredOffline: true });
        expect(sync.queueFiles(f.cfg)).toHaveLength(1);
    });
});
