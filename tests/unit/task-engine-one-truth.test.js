import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Factory stage 0: every view of the engine must say what the plan file says.
const { createEngine } = createRequire(import.meta.url)('../../modules/task-engine.js');
let engine, folder, plan;

beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watchpost-one-truth-'));
    plan = path.join(folder, 'MASTER_PLAN.md');
    engine = createEngine();
    engine.initDb(path.join(folder, 'db.sqlite'));
    fs.writeFileSync(plan, [
        '## Work', '',
        '### TASK-1: First step', '', '**Priority**: P1', '**Status**: Done', '**Lane**: AI Work Factory', '',
        '### TASK-2: Second step', '', '**Priority**: P1', '**Status**: Backlog', '**Lane**: AI Work Factory', '',
        '**Dependencies**: TASK-1', '',
    ].join('\n'));
    engine.syncFromMarkdown(plan);
});
afterEach(() => {
    engine.closeDb();
    fs.rmSync(folder, { recursive: true, force: true });
});

describe('the plan file is the one truth', () => {
    it('reads the Lane line of a task section', () => {
        expect(engine.getTask('TASK-2').lane).toBe('AI Work Factory');
        expect(engine.getTasks().find(t => t.id === 'TASK-1').lane).toBe('AI Work Factory');
    });

    it('lists carry dependency counts that match the graph', () => {
        const all = engine.getTasks();
        expect(all.find(t => t.id === 'TASK-2').dep_count).toBe(1);
        expect(all.find(t => t.id === 'TASK-1').dependent_count).toBe(1);
        expect(engine.getReady().find(t => t.id === 'TASK-2').dep_count).toBe(1);
    });
});
