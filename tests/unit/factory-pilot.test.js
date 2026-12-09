import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { readPilot } = require('../../modules/factory/pilot.js');
const { mountFactoryRoutes } = require('../../modules/factory/board.js');
const now = Date.parse('2026-11-25T00:00:00Z');
const observedAt = '2026-11-24T23:01:00+02:00';
let root, file;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-pilot-')); file = path.join(root, 'pilot.json'); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
    return {
        schema: 'factory-pilot-1', generated_at: new Date(now).toISOString(),
        inventory: { status: 'ok', projects_seen: 5, observed_at: observedAt },
        projects: [
            { id: 'flowstate', label: 'FlowState', status: 'failure', checks: [
                { id: 'flowstate-service', label: 'Service', status: 'failure', evidence: 'Service exited.', observed_at: observedAt },
            ] },
            { id: 'rough-cut', label: 'Rough Cut', status: 'unknown', checks: [] },
        ],
        findings: [{ id: 'flowstate-service', project: 'flowstate', change: 'new', evidence: 'Service exited.' }],
        repair: { mode: 'approval-required', max_jobs: 3, executor: 'unselected' },
    };
}
const put = d => fs.writeFileSync(file, JSON.stringify(d));
const state = reason => ({ status: 'unknown', reason, report: null });

describe('read-only Factory pilot evidence', () => {
    it('projects only the known schema fields and keeps per-project unknowns', () => {
        const d = fixture();
        put({ ...d, unwanted: 'fixture only', inventory: { ...d.inventory, internalPath: '/not-exposed' } });
        expect(readPilot(file, { now })).toEqual({ status: 'available', report: d });
    });

    it('returns unknown for missing, future, malformed date, or stale data', () => {
        expect(readPilot(file, { now })).toEqual(state('missing'));
        for (const [generated_at, reason] of [
            ['2026-11-24T03:00:00Z', null],
            ['2026-11-23T11:59:59Z', 'stale'],
            ['2026-11-25T00:05:01Z', 'invalid'],
            ['2026-02-30T00:00:00Z', 'invalid'],
        ]) {
            put({ ...fixture(), generated_at });
            if (reason) expect(readPilot(file, { now })).toEqual(state(reason));
            else expect(readPilot(file, { now }).status).toBe('available');
        }
    });

    it('rejects excess sizes, malformed UTF-8, symlinks, and unexpected input structure', () => {
        fs.writeFileSync(file, Buffer.alloc(64 * 1024 + 1, 0x20));
        expect(readPilot(file, { now })).toEqual(state('invalid'));
        fs.writeFileSync(file, Buffer.from([0xff]));
        expect(readPilot(file, { now })).toEqual(state('invalid'));
        const other = path.join(root, 'other.json');
        fs.renameSync(file, other);
        fs.symlinkSync(other, file);
        expect(readPilot(file, { now })).toEqual(state('invalid'));
        fs.unlinkSync(file);
        for (const mutate of [
            d => { d.projects[0].status = 'skipped'; },
            d => { d.projects[1].id = d.projects[0].id; },
            d => { d.projects[0].checks[0].evidence = 'x'.repeat(501); },
            d => { d.findings = Array.from({ length: 31 }, (_, i) => ({ ...d.findings[0], id: 'a-' + i })); },
            d => { d.repair.executor = 'live'; },
        ]) {
            const d = fixture();
            mutate(d);
            put(d);
            expect(readPilot(file, { now })).toEqual(state('invalid'));
        }
    });

    it('serves the Factory page and existing mounted route without a write action', async () => {
        const app = express();
        mountFactoryRoutes(app, { home: root, pilotFile: file, pilotNow: () => now });
        const server = await new Promise(resolve => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
            const page = await (await fetch(base + '/factory')).text();
            // The pilot section as the page really shows it (Hebrew, read-only: no action on it needs or takes approval).
            expect(page).toContain('<details class="factory-details" id="pilot-details">');
            expect(page).toContain('בדיקת תשתית');
            expect(page).toContain('דוח לקריאה בלבד. הוא לא מפעיל תיקונים');
            expect(page).toContain("fetch('/api/factory/pilot'");
            expect(page).not.toMatch(/fetch\('\/api\/factory\/pilot'[^)]*method/);
            expect(await (await fetch(base + '/api/factory/pilot')).json()).toEqual(state('missing'));
            const d = fixture();
            put(d);
            const before = fs.readFileSync(file);
            const resp = await fetch(base + '/api/factory/pilot?file=/etc/passwd');
            expect(resp.status).toBe(200);
            expect(resp.headers.get('cache-control')).toBe('no-store');
            expect(await resp.json()).toEqual({ status: 'available', report: d });
            expect((await fetch(base + '/api/factory/pilot', { method: 'POST', body: '{}' })).status).toBe(404);
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readdirSync(root)).toEqual(['pilot.json']);
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    });
});
