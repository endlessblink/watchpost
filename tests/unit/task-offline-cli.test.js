import { afterEach, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { dbProject, startApi, tmp, WP_TASK } = require('./claims-fixture');
const roots = [], servers = [];
afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function cli(cwd, home, url, args) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [WP_TASK, ...args], { cwd, env: { ...process.env,
            WP_TASK_HOME: home, WATCHPOST_URL: url, WATCHPOST_WRITE_KEY: 'test', WP_AGENT_ID: 'codex:offline-cli',
            WP_TASK_REQUEST_TIMEOUT_MS: '10000', WP_TASK_CLAIM_TIMEOUT_MS: '20000' } });
        let out = '', err = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { err += chunk; });
        child.on('close', code => { let json; try { json = JSON.parse(out); } catch { /* human output */ } resolve({ code, out, err, json }); });
    });
}

it('continues across process restarts and reconciles saved progress with the actual API', async () => {
    const root = dbProject(1), home = tmp('offline-cli-state-'); roots.push(root, home);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
    fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\n.watchpost/\n');
    git('add', '.gitignore', 'MASTER_PLAN.md'); git('commit', '-m', 'baseline');
    const worktree = path.join(root, '.worktrees', 'offline'); git('worktree', 'add', '-b', 'offline/preparation', worktree);
    const first = await startApi(root);
    const context = await cli(worktree, home, first.url, ['context', '--project', root, '--id', 'T-001', '--json']);
    expect(context.code, context.err).toBe(0);
    await first.close();
    const begin = await cli(worktree, home, first.url, ['offline', 'begin', '--project', root, '--id', 'T-001', '--quiet']);
    expect(begin.code, begin.err).toBe(0);
    expect(begin.err).toContain('ownership unverified');
    fs.writeFileSync(path.join(worktree, 'prepared.txt'), 'local work remains');
    const record = await cli(worktree, home, first.url, ['offline', 'record', '--project', root, '--note', 'Prepared locally; review remains', '--json']);
    expect(record.code, record.err).toBe(0);
    const refused = await cli(worktree, home, first.url, ['done', '--project', root, '--id', 'T-001']);
    expect(refused.code).toBe(3);
    const api = await startApi(root); servers.push(api);
    const recovery = await cli(worktree, home, api.url, ['offline', 'recover', '--project', root, '--id', 'T-001', '--agent', 'codex:successor', '--from-agent', 'codex:offline-cli', '--json']);
    expect(recovery.code, recovery.err || recovery.out).toBe(0);
    expect(recovery.json.json.status).toBe('reconciled');
    expect(recovery.json.json.ownership.generation).toBe(1);
    const restored = await cli(worktree, home, api.url, ['context', '--project', root, '--id', 'T-001', '--json']);
    expect(restored.json.tasks[0].lease.holder).toBe('codex:successor');
    expect(recovery.json.json.agent).toBe('codex:offline-cli');
    expect(restored.json.tasks[0].last_note).toContain('Prepared locally');
    expect(restored.json.tasks[0].progress.worktree).toBe(worktree);
    expect(fs.readFileSync(path.join(worktree, 'prepared.txt'), 'utf8')).toBe('local work remains');
});
