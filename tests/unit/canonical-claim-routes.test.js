import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const express = require('express');
const { createCanonicalPlan } = require('../fixtures/canonical-claim-plan.cjs');
const { createCanonicalTaskWriteGuard } = require('../../modules/canonical-task-write-guard');
const taskClaims = require('../../modules/task-claims');
const { http, wpTask, run, WP_TASK, baseEnv } = (() => {
    const fixture = require('./claims-fixture');
    return { ...fixture, baseEnv: { ...process.env, PLAN_DB_CANONICAL_ROOT: '', PLAN_DB_CANONICAL_DB: '' } };
})();

describe('canonical ownership through production middleware and wp-task', () => {
    let root, fixture, server, url;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-route-'));
        fixture = createCanonicalPlan(root);
        const app = express();
        app.use(express.json());
        const project = { name: 'termfleet', root, masterPlan: fixture.planPath };
        const bindings = {
            app, createCanonicalTaskWriteGuard, taskClaims, tfTaskRoot: root, tfTaskDb: fixture.dbPath,
            process: { env: baseEnv }, writeGuard: { who: () => null }, gateMessage: 'evidence required',
            projectForRequest: () => project, hasTermFleetPlan: p => p === project,
            resolvePlanForRequest: () => fixture.planPath, isTermFleetPlanPath: p => p === fixture.planPath,
            claimRootFor: () => root,
        };
        // Mount the actual production gate and claim wiring, not a gate-free test API.
        const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
        const gateStart = source.indexOf('// Legacy quick edits');
        vm.runInNewContext(source.slice(gateStart, source.indexOf('// Helper: Write projects.json', gateStart)), bindings);
        const claimStart = source.indexOf('taskClaims.mountClaimRoutes(app,');
        vm.runInNewContext(source.slice(claimStart, source.indexOf('\n});', claimStart) + 4), bindings);
        app.get('/api/projects', (_req, res) => res.json({ projects: [project] }));
        app.get('/api/master-plan', (_req, res) => res.json({ content: fs.readFileSync(fixture.planPath, 'utf8') }));
        server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        url = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        fixture?.close();
        if (root) fs.rmSync(root, { recursive: true, force: true });
    });
    const claim = (url, id, agent) => http(url, 'POST', `/api/task/${id}/claim`, { project: 'termfleet', agent });

    it('gives one holder to competing aliases without changing canonical task data', async () => {
        const dbBefore = fs.readFileSync(fixture.dbPath), planBefore = fs.readFileSync(fixture.planPath);
        const results = await Promise.all([claim(url, 'REC.1', 'codex:session-one'), claim(url, 'REC-1', 'claude:session-two')]);
        expect(results.map(r => r.status).sort(), JSON.stringify(results)).toEqual([200, 409]);
        const winner = results.find(r => r.status === 200).json;
        expect(winner.id).toBe('REC.1');
        expect(winner.status).toBe('open');
        expect(results.find(r => r.status === 409).json.refused).toBe('held');
        const read = await http(url, 'GET', '/api/task/REC-1/lease?project=termfleet');
        expect(read.json.lease.holder).toBe(winner.holder);
        expect(read.json.id).toBe('REC.1');
        expect(read.json.lease.token).toBeUndefined();
        expect(fs.readFileSync(fixture.dbPath)).toEqual(dbBefore);
        expect(fs.readFileSync(fixture.planPath)).toEqual(planBefore);
    });

    it('wp-task renews the canonical id printed after an alias claim, then releases through either alias', async () => {
        const env = { WP_TASK_HOME: path.join(root, 'client') };
        const call = (...args) => wpTask(url, [...args, '--project', root, '--agent', 'codex:client'], env);
        const got = await call('claim', '--id', 'REC-1');
        expect(got.code, got.err).toBe(0);
        expect(got.json.id).toBe('REC.1');
        const human = await run('node', [WP_TASK, 'claim', '--id', 'REC.1', '--project', root, '--agent', 'codex:client'], {
            ...env, WATCHPOST_URL: url, WATCHPOST_WRITE_KEY: 'test',
        });
        expect(human.code, human.err).toBe(0);
        expect(human.out).toContain(`renew: wp-task touch --project ${root} --id REC.1`);
        expect(human.out).toContain(`PR body line: Watchpost: termfleet#REC-1 gen ${got.json.generation}`);
        expect(human.out).toContain('Closes REC-1:');   // Assembly Line closes a live task only on this line (test L, 24.12)
        const renewed = await call('touch', '--id', got.json.id);
        expect(renewed.code, renewed.err).toBe(0);
        const released = await call('release', '--id', 'REC-1', '--note', 'Ready for another worker');
        expect(released.code, released.err).toBe(0);
        expect((await claim(url, 'REC.1', 'claude:next')).status).toBe(200);
    });

    it('continues refusing status/add/completion writes, including requests carrying a valid lease', async () => {
        const got = await claim(url, 'REC.1', 'codex:session-one');
        expect(got.status).toBe(200);
        for (const route of ['/api/task/REC.1/status', '/api/task/REC.1/done', '/api/task/add']) {
            const result = await http(url, 'POST', route, { project: 'termfleet', agent: 'codex:session-one', token: got.json.token, status: 'done' });
            expect(result.status).toBe(409);
            expect(result.json.code).toBe('CANONICAL_PLAN_WRITE_REQUIRED');
        }
    });

    it.each(['claim', 'next'])('retains both ID spellings after a source-first %s', async verb => {
        const env = { WP_TASK_HOME: path.join(root, 'client-source') };
        const call = (...args) => wpTask(url, [...args, '--project', root, '--agent', 'codex:source-client'], env);
        const got = verb === 'claim' ? await call('claim', '--id', 'REC.1') : await call('next');
        expect(got.code, got.err).toBe(0);
        expect(got.json.id).toBe('REC.1');
        expect((await call('touch', '--id', 'REC-1')).code).toBe(0);
        expect((await call('release', '--id', 'REC-1', '--note', 'Finished ownership check')).code).toBe(0);
    });

    it('board readback stops reporting live ownership when canonical scope or completion changes', async () => {
        expect((await claim(url, 'REC.1', 'codex:board-reader')).status).toBe(200);
        const read = () => taskClaims.readLeases(root, Date.now() / 1000, { canonicalPath: fixture.dbPath });
        expect(read()['REC.1'].state).toBe('live');
        fixture.tasks[1].title = 'Unrelated edit';
        fixture.publish();
        expect(read()['REC.1'].state).toBe('live');
        fixture.tasks[0].revision = 2;
        fixture.publish();
        expect(read()['REC.1']).toBeUndefined();
        const stale = await http(url, 'GET', '/api/task/REC.1/lease?project=termfleet');
        expect(stale.json.lease).toBeNull();
        expect((await claim(url, 'REC.1', 'codex:board-reader')).status).toBe(200);
        fixture.tasks[0].status = 'Done';
        fixture.publish();
        expect(read()['REC.1']).toBeUndefined();
    });
});
