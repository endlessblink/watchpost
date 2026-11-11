// Stage 12: outside-world checks. Known records, budgets and source signals.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { missing, runCanary, signalsHealthy } = require('../../modules/factory/outside.js');
const { Store } = require('../../modules/factory/store.js');

let root, store, counts;
const settings = (extra = {}) => ({ plan: 'MASTER_PLAN.md', outside: { sources: [{ name: 'risky', parse: 'cat {file}', accountRisk: true, canary: { fetch: 'echo x', known: [{ a: 1 }] } }],
    signals: { command: `cat ${counts}`, dropBelow: 0.5 } }, ...extra });
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-outside-')); store = new Store(path.join(root, 'home')); counts = path.join(root, 'counts.json'); });
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('outside checks', () => {
    it('a known record must match a parsed one on every field it names', () => {
        expect(missing([{ title: 'A' }], [{ title: 'A', company: 'X' }])).toEqual([]);
        expect(missing([{ title: 'A', company: 'Y' }], [{ title: 'A', company: 'X' }])).toHaveLength(1);
    });
    it('never fetches a source with account risk', () => {
        expect(runCanary(store, { project: 'p', repo: root, settings: settings(), source: 'risky' })).toMatchObject({ result: 'refused' });
    });
    it('a source that falls far below its recent average is unhealthy, and the low sample is not learned as normal', () => {
        const at = n => { fs.writeFileSync(counts, JSON.stringify({ jobs: { records: n } })); return signalsHealthy(store, { project: 'p', repo: root, settings: settings() }); };
        expect(at(10).ok).toBe(true); expect(at(12).ok).toBe(true); expect(at(11).ok).toBe(true);
        expect(at(2)).toMatchObject({ ok: false });
        expect(at(0)).toMatchObject({ ok: false });
        expect(at(9).ok).toBe(true);
    });
});
