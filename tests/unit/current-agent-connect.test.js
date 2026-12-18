import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
const f = require('./claims-fixture');
const CLI = path.join(f.REPO, 'bin/wp-agent');
const roots = [], servers = [];
async function fixture(mode = 'ok') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-connect-')); roots.push(root);
    const calls = [], bins = path.join(root, 'bin'); fs.mkdirSync(bins);
    for (const provider of ['codex', 'claude', 'gemini', 'opencode']) fs.writeFileSync(path.join(bins, provider), '#!/bin/sh\necho unexpected-model-launch >&2\nexit 99\n', { mode: 0o755 });
    const server = http.createServer((req, res) => {
        let data = ''; req.on('data', chunk => { data += chunk; }); req.on('end', () => {
            const body = data ? JSON.parse(data) : null; calls.push({ url: req.url, body });
            if (mode === 'hang') return;
            res.setHeader('content-type', 'application/json');
            if (mode === 'refused') { res.writeHead(403); return res.end('{"error":"not authorized"}'); }
            if (req.url === '/api/projects') return res.end(JSON.stringify({ projects: [{ name: 'fixture', root: mode === 'unknown' ? path.join(root, 'other') : root }] }));
            if (req.url.startsWith('/api/task/context')) {
                const send = () => res.end(JSON.stringify({ ok: true, tasks: [{ id: 'T-1', title: 'Saved work' }], candidates: [], observed_at: '2026-12-18T10:00:00Z' }));
                return mode === 'slow-context' ? setTimeout(send, 1100) : send();
            }
            res.end(JSON.stringify({ ok: true, sid: body.sid, lastSeenMs: Date.now() }));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server);
    const env = { HOME: root, WP_TASK_HOME: path.join(root, 'state'), WATCHPOST_URL: `http://127.0.0.1:${server.address().port}`, WP_AGENT_ID: '', CODEX_THREAD_ID: '', CODEX_CONVERSATION_ID: '', PATH: `${bins}:${process.env.PATH}` };
    const run = (args = [], overrides = {}) => f.run('node', [CLI, 'connect', '--project', root, '--json', ...args], { ...env, ...overrides });
    return { root, calls, run, env };
}
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
describe('connect an existing agent', () => {
    it('connects the current unique identity, verifies context, and never launches or claims', async () => {
        const x = await fixture(), r = await x.run([], { CODEX_THREAD_ID: 'existing-thread' });
        expect(r.code, r.err).toBe(0);
        expect(r.json).toMatchObject({ agent: 'codex:existing-thread', project: x.root, state: 'online', presence: 'registered', ownershipVerified: false, context: { project: 'fixture', tasks: 1, candidates: 0 } });
        expect(r.json.guidance.skill).toMatch(/skills\/watchpost-connect\/SKILL.md$/);
        expect(r.json.guidance.rules).toMatch(/docs\/agent-rules\/claiming.md$/);
        expect(x.calls.some(r => /claim|next|lease/.test(r.url))).toBe(false);
        expect(r.err).not.toContain('unexpected-model-launch');
    });
    it('reuses an explicitly supplied identity for repeat connections', async () => {
        const x = await fixture();
        for (let i = 0; i < 2; i++) expect((await x.run(['--agent', 'gemini:current-run'])).code).toBe(0);
        expect(x.calls.filter(r => r.url.endsWith('/heartbeat')).map(r => r.body.sid)).toEqual(['gemini:current-run', 'gemini:current-run']);
    });
    it('does not invent a shared identity when the current identity is unavailable', async () => {
        const x = await fixture(), r = await x.run();
        expect(r.code).toBe(2); expect(r.json.error).toMatch(/identity/i);
        expect(r.json.guidance.skill).toMatch(/SKILL.md$/); expect(x.calls).toEqual([]);
    });
    it.each(['unknown', 'refused'])('does not claim connection success for %s project context', async mode => {
        const x = await fixture(mode), r = await x.run(['--agent', 'opencode:run']);
        expect(r.code).toBe(2); expect(r.json.state).toBe('refused'); expect(r.json.ownershipVerified).toBe(false);
    });
    it('reports unavailable transport without granting ownership', async () => {
        const x = await fixture(); const server = servers.pop(); await new Promise(resolve => server.close(resolve));
        const r = await x.run(['--agent', 'claude:run']);
        expect(r.code).toBe(4); expect(r.json.state).toBe('unavailable'); expect(r.json.ownershipVerified).toBe(false);
    });
    it('mints once for an explicit provider without adopting an inherited different-provider identity', async () => {
        const x = await fixture(), r = await x.run(['--provider', 'antigravity'], { WP_AGENT_ID: 'claude:parent' });
        expect(r.code, r.err).toBe(0); expect(r.json.agent).toMatch(/^antigravity:[0-9a-f-]{36}$/);
        const repeat = await x.run(['--agent', r.json.agent]);
        expect(repeat.code).toBe(0); expect(repeat.json.agent).toBe(r.json.agent);
        expect(x.calls.filter(r => r.url.endsWith('/heartbeat')).map(r => r.body.sid)).toEqual([r.json.agent, r.json.agent]);
    });
    it('refuses an explicit identity from a different provider', async () => {
        const x = await fixture(), r = await x.run(['--provider', 'gemini', '--agent', 'claude:parent']);
        expect(r.code).toBe(2); expect(x.calls).toEqual([]);
    });
    it('uses the current directory without requiring the user to supply it', async () => {
        const x = await fixture();
        const r = await new Promise(resolve => {
            const child = spawn(process.execPath, [CLI, 'connect', '--agent', 'codex:cwd-session', '--json'], { cwd: x.root, env: { ...process.env, ...x.env } });
            let out = ''; child.stdout.on('data', data => { out += data; });
            child.on('close', code => resolve({ code, json: JSON.parse(out) }));
        });
        expect(r.code).toBe(0); expect(r.json.project).toBe(x.root);
    });
    it('waits for valid interactive context beyond the native host deadline', async () => {
        const x = await fixture('slow-context'), start = Date.now(), r = await x.run(['--agent', 'codex:slow-context']);
        expect(r.code, r.err).toBe(0);
        expect(r.json).toMatchObject({ state: 'online', presence: 'registered', context: { tasks: 1 }, ownershipVerified: false });
        expect(Date.now() - start).toBeGreaterThanOrEqual(1100);
        expect(Date.now() - start).toBeLessThan(5500);
    });
    it('still bounds an interactive connection to a hanging service', async () => {
        const x = await fixture('hang'), start = Date.now(), r = await x.run(['--agent', 'codex:hang']);
        expect(r.code).toBe(4); expect(r.json.state).toBe('unavailable');
        expect(Date.now() - start).toBeLessThan(5500);
    });
});
