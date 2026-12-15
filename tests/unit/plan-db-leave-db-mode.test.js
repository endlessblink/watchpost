// 15.12.2026: ImagineBox keeps its tasks in its own plan tool, which renders MASTER_PLAN.md. A `plan-db init` on
// 1 Dec put its Watchpost DB in database mode, so Watchpost re-rendered the same file in its own format and the
// plan tool refused to work ("Markdown drift"). There was no supported way back: `init` only turns database mode on.
// `plan-db leave-db-mode` turns it off (DB backed up, data kept), so MASTER_PLAN.md is the source again.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const taskEngine = require('../../modules/task-engine');
const planDbWrite = require('../../modules/plan-db-write');

const BIN = path.join(__dirname, '../../bin/plan-db');
const PLAN = '# Plan\n\n| ID | Title | Priority | Status | Dependencies | Category |\n|---|---|---|---|---|---|\n'
    + '| TASK-1 | Kept in the plan file | P1 | PLANNED | — | a |\n';
let root;
const run = (args) => spawnSync('python3', [BIN, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, PLAN_DB_STALE_HOURS: '' } });
const dbFile = () => path.join(root, '.watchpost', 'db.sqlite');
const engineIsDbFirst = () => {
    const engine = taskEngine.createEngine();
    engine.initDb(dbFile());
    try { return engine.isDbFirst(); } finally { engine.closeDb(); }
};

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-db-leave-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan-db leave-db-mode', () => {
    it('makes MASTER_PLAN.md the source again for plan-db and both Watchpost readers', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        expect(run(['init', '--by', 'test']).status).toBe(0);
        expect(engineIsDbFirst()).toBe(true);
        expect(planDbWrite.isDbFirst(root)).toBe(true);
        const own = '<!-- written by the project plan tool -->\n' + PLAN;
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), own);

        const r = run(['leave-db-mode', '--by', 'test', '--why', 'project has its own plan tool']);
        expect(r.status, r.stderr).toBe(0);

        expect(engineIsDbFirst()).toBe(false);
        expect(planDbWrite.isDbFirst(root)).toBe(false);
        // plan-db now treats the file as the owner: writes are refused, reads work
        expect(run(['add', 'x', '--by', 'test']).status).toBe(2);
        expect(run(['list', '--status', 'all']).status).toBe(0);
        // the plan file is left exactly as the project wrote it
        expect(fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8')).toBe(own);
    });

    it('keeps a backup of the database with its tasks, and init turns database mode back on', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        run(['init', '--by', 'test']);
        const r = run(['leave-db-mode', '--by', 'test', '--why', 'x']);
        const out = JSON.parse(r.stdout);
        expect(fs.existsSync(out.backup)).toBe(true);
        expect(out.tasks_kept).toBeGreaterThan(0);
        expect(run(['init', '--by', 'test']).status).toBe(0);
        expect(planDbWrite.isDbFirst(root)).toBe(true);
    });

    it('refuses when the project is not in database mode, and asks for a reason', () => {
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), PLAN);
        run(['init', '--by', 'test']);
        expect(run(['leave-db-mode', '--by', 'test']).status).not.toBe(0);
        run(['leave-db-mode', '--by', 'test', '--why', 'x']);
        expect(run(['leave-db-mode', '--by', 'test', '--why', 'x']).status).toBe(2);
    });
});

describe('plan statuses written by a project plan tool', () => {
    const parse = (status) => {
        const md = '| ID | Title | Priority | Status | Dependencies | Category |\n|---|---|---|---|---|---|\n'
            + `| TASK-7 | Something | P1 | ${status} | — | a |\n`;
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), md);
        const engine = taskEngine.createEngine();
        engine.initDb(dbFile());
        try {
            engine.syncFromMarkdown(path.join(root, 'MASTER_PLAN.md'));
            return engine.getTasks().find(t => t.id === 'TASK-7').status;
        } finally { engine.closeDb(); }
    };
    it('READY (built, waiting for the owner) shows as review, not planned', () => expect(parse('READY')).toBe('review'));
    it('DROPPED and SUPERSEDED are closed, like plan-db dropped', () => {
        expect(parse('DROPPED')).toBe('done');
        expect(parse('SUPERSEDED')).toBe('done');
    });
    it('the existing words still read the same', () => {
        expect(parse('PLANNED')).toBe('planned');
        expect(parse('IN PROGRESS')).toBe('in_progress');
        expect(parse('DONE')).toBe('done');
    });
});
