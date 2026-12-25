import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const express = require('express');
const { createTrackerProject } = require('../fixtures/plan-tracker-project.cjs');
const guard = require('../../modules/canonical-task-write-guard');
const { gateMessage, resolveProject } = require('../../modules/plan-door-engine');
const taskClaims = require('../../modules/task-claims');
const { http, wpTask, run, WP_TASK } = require('./claims-fixture');

// 24.12.2026: ImagineBox's repo owns its plan (tools/plan_tracker.py), and Watchpost refused every claim there, so
// Assembly Line, which merges only a pull request whose task is held, could merge nothing in that project.
describe('leases for a project whose repo owns its plan', () => {
    let root, fixture, server, url, before;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-tracker-'));
        fixture = createTrackerProject(root);
        before = fixture.plan();
        const app = express();
        app.use(express.json());
        const shared = { masterPlan: fixture.planPath, planDoor: true };
        const projects = [{ ...shared, root, name: 'product', planCategory: 'product' },
            { ...shared, root: '/nowhere/film', name: 'film', planCategory: 'film' }];
        const env = { ...process.env, PLAN_DB_CANONICAL_ROOT: '', PLAN_DB_CANONICAL_DB: '' };
        const bindings = {
            app, ...guard, taskClaims, path, tfTaskRoot: '/nowhere', tfTaskDb: '/nowhere/db', process: { env },
            writeGuard: { who: () => null }, gateMessage, projectForRequest: req => resolveProject(projects, req, fixture.planPath, 'product'),
            hasTermFleetPlan: () => false, isTermFleetPlanPath: () => false, resolvePlanForRequest: () => fixture.planPath,
            claimRootFor: () => root,
        };
        // Mount the actual production gate and claim wiring, not a gate-free test API.
        const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
        const gateStart = source.indexOf('// Legacy quick edits');
        vm.runInNewContext(source.slice(gateStart, source.indexOf('// Helper: Write projects.json', gateStart)), bindings);
        const claimStart = source.indexOf('taskClaims.mountClaimRoutes(app,');
        vm.runInNewContext(source.slice(claimStart, source.indexOf('\n});', claimStart) + 4), bindings);
        app.get('/api/projects', (_req, res) => res.json({ projects }));
        app.get('/api/master-plan', (_req, res) => res.json({ content: fs.readFileSync(fixture.planPath, 'utf8') }));
        app.all('/api/*', (_req, res) => res.json({ reached: true }));
        server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        url = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        if (root) fs.rmSync(root, { recursive: true, force: true });
    });
    const claim = (id, agent, project = 'product') => http(url, 'POST', `/api/task/${id}/claim`, { project, agent });
    const lease = (id, body) => http(url, 'POST', `/api/task/${id}/lease`, { project: 'product', ...body });
    const read = id => http(url, 'GET', `/api/task/${id}/lease?project=product`);
    const planUntouched = () => { expect(fixture.plan()).toEqual(before); expect(fixture.wrote()).toBe(false); };

    it('claims, renews, releases and hands over without writing the plan', async () => {
        const got = await claim('FEATURE-1', 'claude:session-one');
        expect(got.status, JSON.stringify(got.json)).toBe(200);
        expect(got.json).toMatchObject({ id: 'FEATURE-1', status: 'open', generation: 1 });
        expect(got.json.plan_file_not_written).toBeUndefined();
        const { token } = got.json;
        expect((await claim('FEATURE-1', 'codex:session-two')).json.refused).toBe('held');
        expect((await read('FEATURE-1')).json).toMatchObject({ status: 'open', lease: { holder: 'claude:session-one', generation: 1 } });

        const by = { agent: 'claude:session-one', token };
        expect((await lease('FEATURE-1', { ...by, action: 'touch', note: 'half way' })).status).toBe(200);
        const freed = await lease('FEATURE-1', { ...by, action: 'release', note: 'stopping' });
        expect(freed.json).toMatchObject({ ok: true, status: 'open' });
        expect((await read('FEATURE-1')).json.lease.holder).toBeFalsy();

        const again = await claim('FEATURE-1', 'claude:session-one');
        expect(again.json).toMatchObject({ generation: 2, last_note: expect.stringContaining('stopping') });
        const handed = await lease('FEATURE-1', { agent: 'claude:session-one', token: again.json.token, action: 'handoff', to: 'codex', reason: 'quota', note: 'yours' });
        expect(handed.status, JSON.stringify(handed.json)).toBe(200);
        expect((await claim('FEATURE-1', 'claude:session-three')).json.refused).toBe('reserved');
        expect((await claim('FEATURE-1', 'codex:session-two')).json.generation).toBe(3);
        planUntouched();
    });

    it('keeps the plan status of work under way through claim and release', async () => {
        const got = await claim('FEATURE-5', 'claude:session-one');
        expect(got.json.status).toBe('in_progress');
        const freed = await lease('FEATURE-5', { agent: 'claude:session-one', token: got.json.token, action: 'release', note: 'later' });
        expect(freed.json.status).toBe('in_progress');
        planUntouched();
    });

    it('keeps the lease when the holder edits the task in the plan, and ends it when the plan closes the task', async () => {
        await claim('FEATURE-1', 'claude:session-one');
        Object.assign(fixture.state.tasks['FEATURE-1'], { status: 'IN PROGRESS', title: 'Free work, clearer' });
        fixture.state.revision = 2;
        fixture.publish();
        expect((await read('FEATURE-1')).json.lease.holder).toBe('claude:session-one');
        fixture.state.tasks['FEATURE-1'].status = 'DONE';
        fixture.publish();
        expect((await read('FEATURE-1')).json.lease).toBeNull();
    });

    it('refuses closed work, unfinished or dropped dependencies, unknown tasks and tasks of the other project', async () => {
        for (const id of ['FEATURE-2', 'FEATURE-3', 'FEATURE-4']) expect((await claim(id, 'claude:session-one')).status, id).toBe(400);
        expect((await claim('FEATURE-99', 'claude:session-one')).status).toBe(404);
        expect((await claim('TASK-8', 'claude:session-one')).status).toBe(404);
        expect((await claim('TASK-8', 'claude:session-one', 'film')).status).toBe(200);
        expect((await claim('FEATURE-6', 'claude:session-one')).status).toBe(200); // its dependency is done, in the other project
        planUntouched();
    });

    it('next offers only free, ready work of the project', async () => {
        const next = agent => http(url, 'POST', '/api/task/next', { project: 'product', agent });
        expect((await next('claude:session-one')).json.id).toBe('FEATURE-1');
        expect((await next('codex:session-two')).json.id).toBe('FEATURE-6');
        expect((await next('codex:session-six')).json.none_free).toBe(true);
        planUntouched();
    });

    it('still refuses every status, completion, add and edit write, with or without a lease', async () => {
        const { json } = await claim('FEATURE-1', 'claude:session-one');
        const body = { project: 'product', agent: 'claude:session-one', token: json.token, status: 'done' };
        for (const [method, route] of [['POST', '/api/task/FEATURE-1/status'], ['POST', '/api/task/FEATURE-1/done'], ['POST', '/api/task/add'],
            ['POST', '/api/task/FEATURE-1'], ['PATCH', '/api/tasks/FEATURE-1'], ['DELETE', '/api/task/FEATURE-1/claim'], ['POST', '/api/beads/close/FEATURE-1']]) {
            const r = await http(url, method, route, body);
            expect([r.status, r.json.code], route).toEqual([409, 'PLAN_EVIDENCE_REQUIRED']);
        }
        const toBlocked = await lease('FEATURE-1', { agent: body.agent, token: body.token, action: 'release', to: 'blocked', note: 'x' });
        expect(toBlocked.status).toBe(400);
        planUntouched();
    });

    it('wp-task prints the pull request line Assembly Line asks for', async () => {
        const env = { WP_TASK_HOME: path.join(root, 'client') };
        const args = ['--id', 'FEATURE-1', '--project', root, '--agent', 'claude:client'];
        const got = await run('node', [WP_TASK, 'claim', ...args], { ...env, WATCHPOST_URL: url, WATCHPOST_WRITE_KEY: 'test' });
        expect(got.code, got.err).toBe(0);
        expect(got.out).toContain('PR body line: Watchpost: product#FEATURE-1 gen 1');
        expect((await wpTask(url, ['touch', ...args], env)).code).toBe(0);
        expect((await wpTask(url, ['release', ...args, '--note', 'done for now'], env)).code).toBe(0);
        planUntouched();
    });
});
