import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
const f = require('./claims-fixture');
const AGENT = path.join(f.REPO, 'bin/wp-agent');
const SETUP = path.join(f.REPO, 'bin/wp-agent-setup');
const HOOK = path.join(f.REPO, 'bin/wp-task-hook');
const roots = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-provider-')); roots.push(dir); return dir; };
function ruleBundle() {
    const root = tmp();
    for (const relative of ['docs/agent-rules/claiming.md', 'skills/watchpost-connect/SKILL.md']) {
        const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(path.join(f.REPO, relative), file);
    }
    return path.join(root, 'docs/agent-rules/claiming.md');
}
async function unavailableUrl() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    await new Promise(resolve => server.close(resolve));
    return url;
}
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('provider-neutral managed entrypoint', () => {
    it('reports five supported providers without pretending raw sessions are covered', async () => {
        const result = await f.run('node', [AGENT, 'coverage', '--json']);
        expect(result.code, result.err).toBe(0);
        expect(result.json.providers.map(p => p.provider)).toEqual(['claude', 'codex', 'opencode', 'aider', 'gemini']);
        expect(result.json.providers.every(p => p.unmanaged === 'unverified')).toBe(true);
    });

    it('dry-run preserves files and quotes the exact provider argv without launching', async () => {
        const root = tmp(), args = ['--model', 'name with spaces', 'literal; no shell'];
        const r = await f.run('node', [AGENT, 'codex', '--project', root, '--dry-run', '--', ...args]);
        expect(r.code, r.err).toBe(0);
        expect(r.json.command).toBe('codex');
        expect(r.json.args).toEqual(args);
        expect(fs.readdirSync(root)).toEqual([]);
    });

    it('continues launching during outage with visible warning and fresh identity, preserving argv', async () => {
        const root = tmp(), bins = path.join(root, 'bin'); fs.mkdirSync(bins);
        fs.writeFileSync(path.join(bins, 'codex'), '#!/bin/sh\nprintf "agent=%s\\narg=%s\\nparent=%s%s\\n" "$WP_AGENT_ID" "$1" "$CLAUDECODE" "$CODEX_SESSION_ID"\n', { mode: 0o755 });
        const r = await f.run('node', [AGENT, 'codex', '--project', root, '--', 'literal; no shell'], {
            PATH: `${bins}:${process.env.PATH}`, WATCHPOST_URL: await unavailableUrl(), WP_AGENT_ID: 'claude:parent-session', WP_TASK_HOME: path.join(root, 'state'), CLAUDECODE: '1', CODEX_SESSION_ID: 'parent-codex',
        });
        expect(r.code, r.err).toBe(0);
        expect(r.out).toMatch(/agent=codex:[a-f0-9-]+/);
        expect(r.out).not.toContain('claude:parent-session');
        expect(r.out).toContain('arg=literal; no shell');
        expect(r.out).toContain('parent=\n');
        expect(r.err).toMatch(/Watchpost.*unavailable/i);
        expect(r.err).toMatch(/unverified|uncoordinated/i);
    });

    it('does not describe authentication refusal as offline admission', async () => {
        const root = tmp(), bins = path.join(root, 'bin'); fs.mkdirSync(bins);
        fs.writeFileSync(path.join(bins, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const server = http.createServer((_req, res) => { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":"denied"}'); });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const r = await f.run('node', [AGENT, 'codex', '--project', root], { PATH: `${bins}:${process.env.PATH}`, WATCHPOST_URL: `http://127.0.0.1:${server.address().port}`, WP_TASK_HOME: path.join(root, 'state') });
            expect(r.code).toBe(0);
            expect(r.err).toContain('not offline admission');
            expect(r.err).not.toContain('run the documented offline begin');
        } finally { await new Promise(resolve => server.close(resolve)); }
    });

    it('blocks publication and commit status only for the provisional worktree, including corrupt records', async () => {
        const root = tmp(), home = tmp();
        const git = (...args) => { const r = spawnSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], { encoding: 'utf8' }); expect(r.status, r.stderr).toBe(0); };
        git('init', '-q'); fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\n'); git('add', '.gitignore'); git('commit', '-qm', 'fixture');
        const worktree = path.join(root, '.worktrees/offline'); git('worktree', 'add', '-q', '-b', 'offline/test', worktree);
        const sync = require('../../lib/task-sync'), offline = require('../../lib/task-offline');
        const cfg = sync.config({ ...process.env, WP_TASK_HOME: home });
        const begun = await offline.begin(cfg, { project: root, worktree, agent: 'codex:offline-test', note: 'fixture' }, {
            contextOp: async () => ({ code: 4, failure: { kind: 'transport_unavailable', operation: 'read', outcomeUnknown: false } }),
        });
        expect(begun.code, begun.error).toBe(0);
        const env = { WP_TASK_HOME: home };
        expect((await f.run('node', [AGENT, 'guard', worktree], env)).code).toBe(1);
        fs.mkdirSync(path.join(worktree, 'nested'));
        expect((await f.run('node', [AGENT, 'guard', path.join(worktree, 'nested')], env)).code).toBe(1);
        expect((await f.run('node', [AGENT, 'guard', root], env)).code).toBe(0);
        const commit = await f.run('bash', [HOOK, 'commit', worktree], env);
        expect(commit.code).toBe(0);
        expect(commit.err).toContain('automatic task status update skipped');
        const file = fs.readdirSync(path.join(home, 'offline')).find(p => p.endsWith('.json'));
        fs.writeFileSync(path.join(home, 'offline', file), '{broken');
        expect((await f.run('node', [AGENT, 'guard', worktree], env)).code).toBe(1);
    });

    it('scoped installation dry-run does not write rules or hooks', async () => {
        const root = tmp(); spawnSync('git', ['init', '-q', root]);
        const r = await f.run('bash', [SETUP, 'install', root, '--dry-run']);
        expect(r.code, r.err).toBe(0);
        expect(r.out).toContain('GEMINI.md');
        expect(r.out).toContain('unmanaged');
        expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
        expect(fs.existsSync(path.join(root, '.git/hooks/pre-push'))).toBe(false);
    });

    it('refuses missing canonical onboarding before changing any global instructions', async () => {
        const home = tmp(), bundle = tmp(), rule = path.join(bundle, 'docs/agent-rules/claiming.md');
        fs.mkdirSync(path.dirname(rule), { recursive: true }); fs.writeFileSync(rule, '# Canonical rules\n');
        fs.mkdirSync(path.join(home, '.codex')); const file = path.join(home, '.codex/AGENTS.md');
        fs.writeFileSync(file, 'Keep this intact\n');
        const r = await f.run('bash', [SETUP, 'install-global', '--apply'], { HOME: home, WP_AGENT_RULES: rule });
        expect(r.code).not.toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep this intact\n');
        expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
    });

    it('installs global instruction pointers idempotently while preserving surrounding text', async () => {
        const home = tmp(); fs.mkdirSync(path.join(home, '.codex'));
        const file = path.join(home, '.codex/AGENTS.md'); fs.writeFileSync(file, '# Existing rules\nKeep me.\n');
        const env = { HOME: home, WP_AGENT_RULES: ruleBundle() };
        const dry = await f.run('bash', [SETUP, 'install-global', '--dry-run'], env);
        expect(dry.code, dry.err).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe('# Existing rules\nKeep me.\n');
        expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
        for (let i = 0; i < 2; i++) expect((await f.run('bash', [SETUP, 'install-global', '--apply'], env)).code).toBe(0);
        const result = fs.readFileSync(file, 'utf8');
        expect(result).toContain('# Existing rules\nKeep me.\n');
        expect(result.split('watchpost-provider-rule:start')).toHaveLength(2);
        expect(result).toContain('wp-task context');
        expect(result).toContain('connect to Watchpost');
        expect(result).toContain('תתחבר ל-Watchpost');
        expect(result).toContain('/skills/watchpost-connect/SKILL.md');
        expect(result).toContain('Connect this existing session');
        expect(result).not.toContain('.worktrees/');
        expect(fs.readFileSync(`${file}.before-watchpost-pointer`, 'utf8')).toBe('# Existing rules\nKeep me.\n');
        expect(fs.readFileSync(path.join(home, '.gemini/GEMINI.md'), 'utf8')).toContain('docs/agent-rules/claiming.md');
        expect(fs.existsSync(path.join(home, '.aider.conf.yml'))).toBe(false);
    });

    it('persists commit status before detached delivery and handles a slow registry', async () => {
        const root = tmp(), home = path.join(root, 'state');
        spawnSync('git', ['-C', root, 'init', '-q']);
        const commit = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'Work\n\nTask: slow-task done'], { encoding: 'utf8' });
        expect(commit.status, commit.stderr).toBe(0);
        const server = http.createServer((req, res) => setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ projects: [{ name: 'other', root: path.join(root, 'other') }] })); }, 750));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const sync = require('../../lib/task-sync');
            const cfg = sync.config({ WP_TASK_HOME: home, WATCHPOST_URL: `http://127.0.0.1:${server.address().port}` });
            const start = Date.now();
            const r = await f.run(HOOK, ['commit', root], { WP_TASK_HOME: home, WATCHPOST_URL: cfg.baseUrl, CODEX_THREAD_ID: '', CODEX_CONVERSATION_ID: '' });
            expect(r.code, r.err).toBe(0);
            expect(Date.now() - start).toBeLessThan(1500);
            expect(sync.queueFiles(cfg), r.err).toHaveLength(1);
            for (let i = 0; i < 50 && !sync.deadFiles(cfg).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
            expect(sync.deadFiles(cfg)).toHaveLength(1);
            expect(sync.queueFiles(cfg)).toHaveLength(0);
        } finally { await new Promise(resolve => server.close(resolve)); }
    });

    it('resolves instructions in a checkout attached to a bare repository', async () => {
        const root = tmp(), source = path.join(root, 'source'), bare = path.join(root, 'mirror.git'), checkout = path.join(root, 'checkout');
        fs.mkdirSync(source);
        for (const dir of ['bin', 'lib', 'docs', 'skills']) fs.cpSync(path.join(f.REPO, dir), path.join(source, dir), { recursive: true });
        const git = (...args) => { const r = spawnSync('git', args, { encoding: 'utf8' }); expect(r.status, r.stderr).toBe(0); };
        git('-C', source, 'init', '-q');
        git('-C', source, 'add', '.');
        git('-C', source, '-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'fixture');
        git('clone', '-q', '--bare', source, bare);
        git('--git-dir', bare, 'worktree', 'add', '-q', '--detach', checkout);
        const r = await f.run('node', [path.join(checkout, 'bin/wp-agent'), 'instructions', '--dry-run'], { HOME: path.join(root, 'home') });
        expect(r.code, r.err).toBe(0);
        expect(fs.existsSync(path.join(root, 'home'))).toBe(false);
    });

    it('refuses symlink instruction destinations before changing other instructions', async () => {
        const home = tmp(), outside = tmp();
        fs.mkdirSync(path.join(home, '.claude'));
        fs.writeFileSync(path.join(outside, 'rules.md'), 'Leave this alone');
        fs.symlinkSync(path.join(outside, 'rules.md'), path.join(home, '.claude/CLAUDE.md'));
        const r = await f.run('bash', [SETUP, 'install-global', '--apply'], { HOME: home, WP_AGENT_RULES: ruleBundle() });
        expect(r.code).not.toBe(0);
        expect(fs.readFileSync(path.join(outside, 'rules.md'), 'utf8')).toBe('Leave this alone');
        expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
    });

    it('loads Aider instructions only through its explicit read argument', async () => {
        const root = tmp();
        const r = await f.run('node', [AGENT, 'aider', '--project', root, '--dry-run', '--', '--model', 'fixture']);
        expect(r.code).toBe(0);
        expect(r.json.args).toEqual(['--read', path.join(f.REPO, 'docs/agent-rules/claiming.md'), '--model', 'fixture']);
    });

    it('recognizes Codex thread identity and does not stamp failed renewal', async () => {
        const root = tmp(), receipts = path.join(root, 'leases/codex__thread-1234'); fs.mkdirSync(receipts, { recursive: true });
        fs.writeFileSync(path.join(receipts, 'proj__T-001.json'), JSON.stringify({ project: 'proj', id: 'T-001', agent: 'codex:thread-1234', token: 'fixture-token' }));
        const r = await f.run('bash', [HOOK, 'touch'], { WP_AGENT_ID: '', CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '', CODEX_THREAD_ID: 'thread-1234', WP_TASK_HOME: root, WATCHPOST_URL: 'http://127.0.0.1:9' });
        expect(r.code).toBe(0);
        expect(r.err).toMatch(/Watchpost.*unavailable|renewal.*failed/i);
        expect(fs.existsSync(path.join(receipts, '.touched'))).toBe(false);
    });
});
