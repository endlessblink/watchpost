import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const sync = require('../../lib/task-sync');
const servers = [];
const roots = [];
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise(r => s.close(r)); } for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
async function server(handler) {
    const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-errors-')); roots.push(home);
    return sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: `http://127.0.0.1:${s.address().port}`, WP_TASK_REQUEST_TIMEOUT_MS: '100', WP_TASK_CLAIM_TIMEOUT_MS: '100' });
}
describe('structured Watchpost failures', () => {
    it('never treats authorization, rate limits, bad registry or canonical failures as transport admission', async () => {
        for (const status of [401, 403, 409, 429, 500, 503]) {
            const cfg = await server((_q, r) => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify({ error: 'refused' })); });
            const got = await sync.contextOp(cfg, { project: '/fixture', agent: 'codex:test' });
            expect(got.failure.status).toBe(status); expect(got.failure.kind).not.toBe('transport_unavailable');
        }
        const cfg = await server((_q, r) => { r.end(JSON.stringify({ projects: [] })); });
        expect((await sync.contextOp(cfg, { project: '/fixture' })).failure.kind).toBe('invalid_response');
    });
    it('identifies an actual read timeout and distinguishes a lost write response', async () => {
        const cfg = await server((q, r) => {
            if (q.url === '/api/projects') { r.end(JSON.stringify({ projects: [{ name: 'fixture', root: '/fixture' }] })); return; }
            if (q.url.startsWith('/api/task/context')) { r.end(JSON.stringify({ tasks: [], candidates: [] })); return; }
            q.resume(); // Write can have happened; deliberately never reply.
        });
        const got = await sync.claimOp(cfg, { kind: 'claim', project: '/fixture', id: 'T-1', agent: 'codex:test' });
        expect(got.failure).toMatchObject({ kind: 'transport_unavailable', operation: 'write', outcomeUnknown: true });
        const slow = await server(() => {});
        expect((await sync.contextOp(slow, { project: '/fixture' })).failure).toMatchObject({ kind: 'transport_unavailable', operation: 'read', outcomeUnknown: false });
    });
});
