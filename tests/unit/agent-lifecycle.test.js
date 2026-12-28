import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
const f = require('./claims-fixture');
const CLI = path.join(f.REPO, 'bin/wp-agent');
const roots = [], servers = [];
function temporary() { const p = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-lifecycle-')); roots.push(p); return p; }
async function fixture(mode = 'ok') {
    const root = temporary(), home = path.join(root, 'state'), requests = [];
    const server = http.createServer((req, res) => {
        let data = ''; req.on('data', chunk => { data += chunk; });
        req.on('end', () => {
            const body = data ? JSON.parse(data) : null; requests.push({ url: req.url, body });
            if (mode === 'hang') return;
            res.setHeader('content-type', 'application/json');
            if (mode === 'refused') { res.writeHead(403); return res.end(JSON.stringify({ error: 'SECRET-SERVER-TEXT' })); }
            if (req.url === '/api/projects') return res.end(JSON.stringify({ projects: [{ name: 'fixture', root }] }));
            if (req.url.startsWith('/api/task/context')) return res.end(JSON.stringify({ ok: true, tasks: [], candidates: [] }));
            if (req.url.endsWith('/lease')) {
                if (mode === 'slow-renew') return;
                if (Number.isInteger(mode)) { res.writeHead(mode); return res.end(JSON.stringify({ error: 'SECRET-SERVER-TEXT' })); }
                if (body.token === 'stale-secret') { res.writeHead(409); return res.end(JSON.stringify({ error: 'held by another' })); }
                if (mode === 'bad-renew') return res.end('{}');
                return res.end(JSON.stringify({ ok: true, id: req.url.split('/')[3], holder: body.agent, generation: mode === 'wrong-generation' ? 2 : 1, expires_at: '2099-01-01T00:00:00Z' }));
            }
            res.end(mode === 'bad-ack' ? '<html>Proxy</html>' : JSON.stringify({ ok: true, sid: body.sid, lastSeenMs: Date.now() }));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server);
    const env = { HOME: root, WP_TASK_HOME: home, WATCHPOST_URL: `http://127.0.0.1:${server.address().port}`, WP_AGENT_ID: 'claude:parent' };
    const run = (phase, agent = 'codex:child') => f.run('node', [CLI, phase, '--project', root, '--agent', agent, '--json'], env);
    const receipt = (agent, id, token = 'private-token') => {
        const dir = path.join(home, 'leases', agent.replace(/:/g, '__')); fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `fixture__${id}.json`), JSON.stringify({ agent, project: 'fixture', id, token, generation: 1 }));
    };
    return { root, home, requests, run, receipt };
}
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } for (const p of roots.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });

describe('native host lifecycle', () => {
    it('enrolls presence and reads context without acquiring ownership; saves token-free observation', async () => {
        const x = await fixture(), r = await x.run('enroll');
        expect(r.code, r.err).toBe(0);
        expect(r.json).toMatchObject({ version: 1, state: 'online', presence: 'registered', ownershipVerified: false, error: null });
        expect(r.json.lastVerifiedAt).toEqual(expect.any(String));
        expect(x.requests.some(r => /claim|next|lease/.test(r.url))).toBe(false);
        expect(x.requests.find(r => r.url.endsWith('/heartbeat')).body.sid).toBe('codex:child');
        const files = fs.readdirSync(path.join(x.home, 'lifecycle'));
        const saved = JSON.parse(fs.readFileSync(path.join(x.home, 'lifecycle', files[0]), 'utf8'));
        expect(saved).toMatchObject(r.json);
        expect(r.out).not.toContain('token');
    });
    it('renews only exact agent confirmed receipts, never claims or exposes tokens', async () => {
        const x = await fixture(); x.receipt('codex:child', 'T-1'); x.receipt('claude:parent', 'T-2');
        const r = await x.run('pulse');
        expect(r.code, r.err).toBe(0); expect(r.json.ownershipVerified).toBe(true);
        expect(x.requests.filter(r => r.url.endsWith('/lease')).map(r => r.body.agent)).toEqual(['codex:child']);
        expect(r.out).not.toContain('private-token');
    });
    it('reports stale ownership as refusal without renewing a different agent', async () => {
        const x = await fixture(); x.receipt('codex:child', 'T-1', 'stale-secret');
        const r = await x.run('pulse');
        expect(r.code).toBe(2); expect(r.json).toMatchObject({ state: 'refused', ownershipVerified: false });
        expect(r.out).not.toContain('stale-secret');
    });
    it('keeps refusal distinct from outage and omits server error bodies', async () => {
        const x = await fixture('refused'), r = await x.run('enroll');
        expect(r.code).toBe(2); expect(r.json.state).toBe('refused'); expect(r.out).not.toContain('SECRET-SERVER-TEXT');
    });
    it('returns bounded structured unavailable status for a hanging host', async () => {
        const x = await fixture('hang'), start = Date.now(), r = await x.run('enroll');
        expect(Date.now() - start).toBeLessThan(1200);
        expect(r.code).toBe(4); expect(r.json).toMatchObject({ state: 'unavailable', presence: 'unconfirmed', ownershipVerified: false });
    });
    it('ends locally without remote deletion or task release and preserves verification time', async () => {
        const x = await fixture(); const enrolled = await x.run('enroll'); x.requests.length = 0;
        const r = await x.run('exit');
        expect(r.code).toBe(0); expect(r.json).toMatchObject({ presence: 'ended', remotePresence: 'unconfirmed', ownershipVerified: false, lastVerifiedAt: enrolled.json.lastVerifiedAt });
        expect(x.requests).toEqual([]);
    });
    it('stops a batch of renewals at the shared deadline and keeps unconfirmed receipts', async () => {
        const x = await fixture('slow-renew'); x.receipt('codex:child', 'T-1'); x.receipt('codex:child', 'T-2');
        const sync = require('../../lib/task-sync');
        const server = servers.at(-1), cfg = sync.config({ WP_TASK_HOME: x.home, WATCHPOST_URL: `http://127.0.0.1:${server.address().port}` });
        // Shorter than one request may take (2 s), so the first uses it up; long enough for that one to arrive on a busy computer.
        const r = await sync.touchAll({ ...cfg, deadlineAt: Date.now() + 1500 }, 'codex:child');
        expect(r.leases.map(l => l.code)).toEqual([4, 4]);
        expect(x.requests.filter(r => r.url.endsWith('/lease'))).toHaveLength(1);
        expect(sync.myLeases(cfg, 'codex:child')).toHaveLength(2);
    });
    it('refuses malformed receipts instead of using unconfirmed ownership', async () => {
        const x = await fixture(); x.receipt('codex:child', 'T-1', '');
        const r = await x.run('pulse');
        expect(r.code).toBe(2); expect(r.json.ownershipVerified).toBe(false);
        expect(x.requests.filter(r => r.url.endsWith('/lease'))).toHaveLength(0);
    });
    it.each([401, 429, 500])('does not interpret lease HTTP %s as offline admission', async status => {
        const x = await fixture(status); x.receipt('codex:child', 'T-1');
        const r = await x.run('pulse');
        expect(r.code).toBe(2); expect(r.json).toMatchObject({ state: 'refused', ownershipVerified: false });
        expect(r.out).not.toContain('SECRET-SERVER-TEXT');
    });
    it('rejects an invalid successful heartbeat response', async () => {
        const x = await fixture('bad-ack'), r = await x.run('enroll');
        expect(r.code).toBe(2); expect(r.json).toMatchObject({ state: 'refused', presence: 'unconfirmed' });
    });
    it('refuses the whole renewal batch when one receipt cannot be parsed', async () => {
        const x = await fixture(); x.receipt('codex:child', 'T-1');
        fs.writeFileSync(path.join(x.home, 'leases/codex__child/fixture__T-2.json'), '{broken');
        const r = await x.run('pulse');
        expect(r.code).toBe(2); expect(r.json.ownershipVerified).toBe(false);
        expect(x.requests.filter(r => r.url.endsWith('/lease'))).toHaveLength(0);
    });
    it.each(['bad-renew', 'wrong-generation'])('does not verify ownership from %s acknowledgement', async mode => {
        const x = await fixture(mode); x.receipt('codex:child', 'T-1');
        const r = await x.run('pulse');
        expect(r.code).toBe(2); expect(r.json.ownershipVerified).toBe(false);
        expect(fs.existsSync(path.join(x.home, 'leases/codex__child/fixture__T-1.json'))).toBe(true);
    });
});
