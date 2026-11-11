import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { metrics } = require('../../modules/factory/metrics.js');

let root, store;
const run = (project, task, status, { spend = 0, seconds = 60, claimed = 1 } = {}) => store.db.prepare(
    `INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,seconds,spend,claimed_done) VALUES(?,?,1,'claude','b','c',?,?,?,?,?)`)
    .run(project, task, status, new Date().toISOString(), seconds, spend, claimed).lastInsertRowid;
const verdict = (runId, result) => store.db.prepare(`INSERT INTO verdicts(run,checker,result,reasons,at) VALUES(?,'codex',?,'[]',?)`).run(runId, result, new Date().toISOString());

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-metrics-'));
    store = new Store(root);
    // watchpost: T1 live untouched; T2 live after a question; T3 faked done once, then live; one undone release.
    verdict(run('watchpost', 'TASK-1', 'joined', { spend: 0.4, seconds: 120 }), 'passed');
    verdict(run('watchpost', 'TASK-2', 'joined', { spend: 0.6, seconds: 240 }), 'passed');
    verdict(run('watchpost', 'TASK-3', 'rejected', { spend: 0.2, seconds: 60 }), 'rejected');
    verdict(run('watchpost', 'TASK-3', 'joined', { spend: 0.2, seconds: 60 }), 'passed');
    for (const t of ['TASK-1', 'TASK-2', 'TASK-3']) store.event('watchpost', t, 'live', 'abc');
    store.ask('watchpost', 'TASK-2', 'owner-stop', 'May it go live?', { safety: true });
    store.db.prepare(`INSERT INTO releases(project,sha,result,at) VALUES('watchpost','a','live',?),('watchpost','b','undone',?)`).run(new Date().toISOString(), new Date().toISOString());
    // other project: one finished without release.
    run('other', 'TASK-9', 'joined', { spend: 1, seconds: 600 });
    store.event('other', 'TASK-9', 'finished', 'def');
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('board numbers', () => {
    it('per project', () => {
        expect(metrics(store, { project: 'watchpost' })).toMatchObject({
            tasksFinished: 3, noTouchShare: 0.67, doneClaims: 4, falseDoneRate: 0.25,
            releasesLive: 1, releasesUndone: 1, costPerTask: 0.47, minutesPerTask: 2.7, questionsPerDay: 0.1, openQuestions: 1,
        });
    });

    it('across all projects', () => {
        const m = metrics(store);
        expect(m.tasksFinished).toBe(4);
        expect(m.noTouchShare).toBe(0.75);
    });

    it('empty state gives no made-up numbers', () => {
        const empty = new Store(path.join(root, 'empty'));
        expect(metrics(empty)).toMatchObject({ tasksFinished: 0, noTouchShare: null, falseDoneRate: null, costPerTask: null });
        empty.close();
    });
});
