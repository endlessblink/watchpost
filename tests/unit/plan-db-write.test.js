import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const w = require('../../modules/plan-db-write');

const bin = path.join(os.homedir(), '.local', 'bin', 'plan-db');
const hasPlanDb = fs.existsSync(bin);

describe.skipIf(!hasPlanDb)('plan-db-write (database-mode projects)', () => {
    let root;
    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdbw-'));
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), '# MASTER PLAN\n');
        execFileSync('python3', [bin, '--cwd', root, 'init'], { encoding: 'utf8' });
    });

    it('detects database mode', () => {
        expect(w.isDbFirst(root)).toBe(true);
        expect(w.isDbFirst(os.tmpdir())).toBe(false);
    });

    it('adds once per key, so a retry never duplicates', () => {
        const a = w.add(root, { title: 'Seed one', key: 'seed-one', lane: 'x', priority: 'High' });
        const b = w.add(root, { title: 'Seed one', key: 'seed-one' });
        expect(a.existed).toBe(false);
        expect(b.existed).toBe(true);
        expect(b.id).toBe(a.id);
        expect(w.findByKey(root, 'seed-one')).toMatchObject({ id: a.id, status: 'todo' });
        expect(w.findByKey(root, 'seed-on')).toBeNull();
    });

    it('sets status through plan-db and the plan file shows it', () => {
        const { id } = w.findByKey(root, 'seed-one');
        expect(w.setStatus(root, id, 'in-progress').status).toBe('in-progress');
        expect(w.setStatus(root, id, 'done').status).toBe('done');
        expect(w.findByKey(root, 'seed-one').status).toBe('done');
        expect(fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8')).toContain('Seed one');
    });
});
