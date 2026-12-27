// 26.12.2026: no Paperbot task could be claimed. Its plan is docs/MASTER_PLAN.md: Watchpost finds a plan there, but
// plan-db read only the top folder, so `wp-task claim` failed and no pull request could get its "Watchpost: ..." line.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { pdbSync, startApi, run, WP_TASK, tmp } = require('./claims-fixture');

const PLAN = '# Plan\n\n| ID | Task | Priority | Status |\n|---|---|---|---|\n'
    + '| BUG-68 | Written in docs | P1 | planned |\n| BUG-69 | Another | P2 | planned |\n';
const ME = 'claude:docsplan-01';
let root;

const put = (folder, text = PLAN) => {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.writeFileSync(path.join(root, folder, 'MASTER_PLAN.md'), text);
};
const plan = (folder) => fs.readFileSync(path.join(root, folder, 'MASTER_PLAN.md'), 'utf8');
const row = (folder, id) => plan(folder).split('\n').find(l => l.includes(id));

beforeEach(() => {
    root = tmp('plan-db-docs-');
    spawnSync('git', ['init', '-q', root]);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan-db in a project whose plan is in a subfolder', () => {
    it.each(['docs', 'planning', '.github', 'doc'])('claims and finishes a task of %s/MASTER_PLAN.md, in that file', (folder) => {
        put(folder);
        const c = pdbSync(root, ['claim', 'BUG-68', `--by=${ME}`]);
        expect(c.code, c.err).toBe(0);
        expect(row(folder, 'BUG-68')).toMatch(/in.progress/i);
        expect(row(folder, 'BUG-69')).toMatch(/planned/);
        expect(pdbSync(root, ['claim', 'BUG-68', '--by=codex:docsplan-02']).code).toBe(3);
        const d = pdbSync(root, ['done', 'BUG-68', `--by=${ME}`, `--token=${c.json.token}`, '--why=live']);
        expect(d.code, d.err).toBe(0);
        expect(row(folder, 'BUG-68')).toMatch(/done/i);
        expect(fs.existsSync(path.join(root, 'MASTER_PLAN.md'))).toBe(false); // no second plan appears
    });

    it('refuses to add a task that Watchpost would delete on its next refill from the plan', () => {
        put('docs');
        const r = pdbSync(root, ['add', 'Lost task', '--by', 'claude']);
        expect(r.code, r.out).toBe(2);
        expect(r.err).toMatch(/MASTER_PLAN\.md/);
    });

    it('the plan in the top folder still comes first, as in Watchpost', () => {
        put('.');
        put('docs');
        expect(pdbSync(root, ['claim', 'BUG-68', `--by=${ME}`]).code).toBe(0);
        expect(row('.', 'BUG-68')).toMatch(/in.progress/i);
        expect(plan('docs')).toBe(PLAN);
    });

    it('database mode never writes over a plan in docs/', () => {
        put('docs');
        expect(pdbSync(root, ['init', '--by', 'test']).code).toBe(0);
        expect(pdbSync(root, ['add', 'Kept task', '--by', 'claude']).code).toBe(0);
        expect(plan('docs')).toBe(PLAN);
    });

    it('wp-task claim works and prints the line a pull request needs', async () => {
        put('docs');
        const api = await startApi(root, path.join(root, 'docs', 'MASTER_PLAN.md'));
        const home = tmp('wp-task-home-');
        try {
            const r = await run('node', [WP_TASK, 'claim', '--project', root, '--id', 'BUG-68', '--agent', ME],
                { WATCHPOST_URL: api.url, WP_TASK_HOME: home, WATCHPOST_WRITE_KEY: 'test' });
            expect(r.code, r.err + r.out).toBe(0);
            expect(r.err + r.out).toMatch(/Watchpost: proj#BUG-68 gen 1/);
        } finally { await api.close(); fs.rmSync(home, { recursive: true, force: true }); }
    });
});
