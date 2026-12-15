// 14.12.2026: two tasks added with plan-db to the watchpost project vanished. That project is not in database mode:
// its tasks live in MASTER_PLAN.md, and Watchpost refills .watchpost/db.sqlite from that file and deletes every row
// the file does not have. plan-db wrote there anyway and said "ok", so the task was lost on the next sync.
// plan-db now refuses a write in such a project and says where the task belongs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const taskEngine = require('../../modules/task-engine');

const BIN = path.join(__dirname, '../../bin/plan-db');
const PLAN = '# Plan\n\n| ID | Task | Status |\n|---|---|---|\n| TASK-1 | Written in the plan | planned |\n';
let root;

const run = (args) => spawnSync('python3', [BIN, '--cwd', root, ...args], {
    encoding: 'utf8', env: { ...process.env, PLAN_DB_STALE_HOURS: '' },
});
// What Watchpost does with a project: open its db and, unless it is in database mode, refill it from the plan file.
const watchpost = (fn) => {
    const engine = taskEngine.createEngine();
    engine.initDb(path.join(root, '.watchpost', 'db.sqlite'));
    try {
        if (!engine.isDbFirst()) engine.syncFromMarkdown(path.join(root, 'MASTER_PLAN.md'));
        return fn ? fn(engine) : undefined;
    } finally { engine.closeDb(); }
};
const boardIds = () => watchpost(e => e.getTasks().map(t => t.id));

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-db-planfile-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan-db in a project whose tasks live in MASTER_PLAN.md', () => {
    it('refuses to add a task Watchpost would delete, and says where it belongs', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        watchpost();
        const r = run(['add', 'Assembly Line switch', '--by', 'claude']);
        expect(r.status, r.stdout).toBe(2);
        expect(r.stderr).toMatch(/MASTER_PLAN\.md/);
        expect(r.stderr).toMatch(/plan-db init/);
        expect(boardIds()).toEqual(['TASK-1']);
    });

    // 15.12.2026 (reliable claiming, test I): a claim in such a project is kept in the project's claims store and its
    // status is written into MASTER_PLAN.md, so Watchpost's refill keeps it instead of undoing it.
    it('claims and status changes go into the plan file and survive Watchpost refilling its copy', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        watchpost();
        expect(run(['claim', 'TASK-1', '--by', 'claude']).status).toBe(2); // a shared name holds nothing
        const c = run(['claim', 'TASK-1', '--by', 'claude:planfile-01']);
        expect(c.status, c.stderr).toBe(0);
        const token = JSON.parse(c.stdout).token;
        expect(watchpost(e => e.getTask('TASK-1').status)).toBe('in_progress');
        expect(run(['claim', 'TASK-1', '--by', 'codex:planfile-02']).status).toBe(3);
        expect(run(['done', 'TASK-1', '--by', 'claude:planfile-01', '--token', token, '--why', 'live']).status).toBe(0);
        expect(watchpost(e => e.getTask('TASK-1').status)).toBe('done');
    });

    it('reading still works', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        watchpost();
        expect(run(['list', '--status', 'all']).status).toBe(0);
    });

    it('in database mode (plan-db init) a task is kept, also through Watchpost opening the project', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        expect(run(['init', '--by', 'test']).status).toBe(0);
        const r = run(['add', 'Kept task', '--by', 'claude']);
        expect(r.status, r.stderr).toBe(0);
        expect(boardIds()).toContain(JSON.parse(r.stdout).id);
    });

    it('a folder with no plan file keeps working as before', () => {
        expect(run(['add', 'No plan here', '--by', 'claude']).status).toBe(0);
    });
});
