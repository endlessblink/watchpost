import { afterEach, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { dbProject, startApi, tmp, wpTask } = require('./claims-fixture');
const roots = [], servers = [];
afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('delivers the complete task context through a pipe before exiting', async () => {
    const root = dbProject(150), home = tmp('cli-output-');
    roots.push(root, home);
    const api = await startApi(root); servers.push(api);
    const result = await wpTask(api.url, ['context', '--project', root, '--agent', 'codex:output'], { WP_TASK_HOME: home });
    expect(result.code, result.err).toBe(0);
    expect(result.out.length).toBeGreaterThan(8192);
    expect(result.json?.tasks).toHaveLength(150);
    expect(result.json.tasks.at(-1).id).toBe('T-150');
});

it('does not report an invalid offline command as a successful update', async () => {
    const home = tmp('cli-output-'); roots.push(home);
    const result = await wpTask('http://127.0.0.1:1', ['offline', 'unknown'], { WP_TASK_HOME: home });
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: wp-task offline');
});
