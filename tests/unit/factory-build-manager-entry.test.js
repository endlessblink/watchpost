import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// AI Work Factory: a project opened to the build manager through its settings file must be copyable for checks.
const require = createRequire(import.meta.url);
const { BuildManager } = require('../../modules/build-manager.js');
let root, repo, manager;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
function setup(files) {
    for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); }
    git('add', '-A', '-f', '--', ...Object.keys(files)); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
    const entry = { id: 'demo', mode: 'sandbox', repo, quick: [{ name: 'Quick', argv: ['/bin/true'], timeoutSeconds: 30 }], full: [{ name: 'Full', argv: ['/bin/true'], timeoutSeconds: 30 }] };
    fs.writeFileSync(path.join(root, 'bm', 'projects.json'), JSON.stringify({ projects: [entry] }));
    manager = new BuildManager({ stateDir: path.join(root, 'bm'), notifier: ['false'] });
    return git('rev-parse', 'HEAD');
}
const run = async sha => { const j = manager.submit({ project: 'demo', sha }); while (await manager.tick()) { /* serial */ } return manager.job(j.id); };

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bm-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo); fs.mkdirSync(path.join(root, 'bm'));
    git('init', '-q');
});
afterEach(() => { manager?.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('build manager copies of a factory project', () => {
    it('a settings template (.env.example) is not a secret and does not block checks', async () => {
        const job = await run(setup({ 'app.js': '1', '.env.example': 'API_KEY=\n' }));
        expect(job.status).toBe('passed');
    });

    it('a real .env file is still refused', async () => {
        const job = await run(setup({ 'app.js': '1', '.env': 'API_KEY=secret\n' }));
        expect(job.status).toBe('failed');
        expect(job.error).toMatch(/credential files/);
    });
});
