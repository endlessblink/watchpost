import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { addKey } = require('../../modules/factory/inbox.js');
const { Monitor } = require('../../modules/monitor/monitor.js');
const { mountMonitorRoutes } = require('../../modules/monitor/monitor-api.js');

let root, store, clock, m;
const at = iso => { clock.t = Date.parse(iso); };
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-'));
    store = new Store(root);
    clock = { t: Date.parse('2026-12-15T06:00:00Z') };
    m = new Monitor(store, { now: () => new Date(clock.t) });
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const rep = (findings, extra = {}) => m.report('desk-cloud', { monitor: 'waiting-email', project: 'desk', expect_minutes: 60, findings, ...extra });
const f = (key, what = `item ${key}`, more = {}) => ({ key, what, ...more });

describe('monitor reports', () => {
    it('keeps first seen, closes what a good report leaves out', () => {
        rep([f('a'), f('b')]);
        at('2026-12-15T07:00:00Z');
        rep([f('a', 'item a, still')]);
        const open = m.open();
        expect(open.map(x => x.key)).toEqual(['a']);
        expect(open[0].first_seen).toBe('2026-12-15T06:00:00.000Z');
        expect(open[0].what).toBe('item a, still');
        expect(store.db.prepare("SELECT closed_at FROM monitor_findings WHERE key='b'").get().closed_at).toBe('2026-12-15T07:00:00.000Z');
    });

    it('a failed run closes nothing and is a finding of its own', () => {
        rep([f('a')]);
        at('2026-12-15T07:00:00Z');
        const out = rep([], { ok: false, error: 'could not read the threads' });
        expect(out.open).toBe(2);
        const keys = m.open().map(x => x.key).sort();
        expect(keys).toEqual(['_run-failed', 'a']);
        at('2026-12-15T08:00:00Z');
        rep([f('a')]);
        expect(m.open().map(x => x.key)).toEqual(['a']);
    });

    it('a monitor that stops reporting shows on the board and in the summary', () => {
        rep([]);
        at('2026-12-15T07:59:00Z');
        expect(m.board().findings).toHaveLength(0);
        at('2026-12-15T08:01:00Z');
        const b = m.board();
        expect(b.monitors[0].silent).toBe(true);
        expect(b.findings[0].kind).toBe('monitor-silent');
        expect(m.summary().text).toContain('waiting-email');
    });

    it('refuses bad input', () => {
        expect(() => rep([f('_x')])).toThrow(/key/);
        expect(() => rep([{ key: 'a' }])).toThrow(/what/);
        expect(() => m.report('x', { monitor: 'Bad Name', project: 'desk', expect_minutes: 60 })).toThrow(/monitor/);
        expect(() => m.report('x', { monitor: 'ok', project: 'desk', expect_minutes: 1 })).toThrow(/expect_minutes/);
    });
});

describe('morning summary', () => {
    it('splits new, closed and still open, and holds findings until hold_hours pass', () => {
        rep([f('old'), f('gone'), f('hyg', 'thread open 2 days', { hold_hours: 12 })]);
        at('2026-12-15T07:00:00Z');
        m.summary({ record: true });
        at('2026-12-16T05:00:00Z');
        rep([f('old'), f('new'), f('hyg', 'thread open 2 days', { hold_hours: 12 }), f('hyg2', 'fresh dup', { hold_hours: 12 })]);
        const s = m.summary({ record: true, link: 'https://example.test/monitor' });
        expect(s.new).toBe(1);
        expect(s.closed).toBe(1);
        expect(s.open).toBe(3); // old, new, hyg (hyg2 has not held 12h)
        expect(s.text).toContain('item new');
        expect(s.text).not.toContain('fresh dup');
        expect(s.text).toContain('https://example.test/monitor');
        at('2026-12-16T18:00:00Z');
        expect(m.summary().text).toContain('fresh dup');
    });

    it('says plainly when no monitor reported yet', () => {
        expect(m.summary().text).toContain('אף שומר עוד לא דיווח');
    });
});

describe('monitor HTTP door', () => {
    let server, base, key;
    beforeEach(async () => {
        key = addKey(root, { name: 'desk-cloud' });
        const app = express();
        mountMonitorRoutes(app, { home: root, now: () => new Date(clock.t) });
        await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(() => server.close());

    it('needs a key, then records and shows the report', async () => {
        const body = { monitor: 'morning-scan', project: 'desk', expect_minutes: 1440, findings: [f('pr:12', 'PR 12 open 3 days')] };
        const no = await fetch(`${base}/api/factory/inbox/monitor/report`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect(no.status).toBe(401);
        const yes = await fetch(`${base}/api/factory/inbox/monitor/report`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
        expect(yes.status).toBe(200);
        const board = await (await fetch(`${base}/api/factory/inbox/monitor/board`, { headers: { Authorization: `Bearer ${key}` } })).json();
        expect(board.monitors[0]).toMatchObject({ monitor: 'morning-scan', agent: 'desk-cloud', silent: false });
        expect(board.findings[0].what).toBe('PR 12 open 3 days');
        const bad = await fetch(`${base}/api/factory/inbox/monitor/report`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: '{"monitor":"x"}' });
        expect(bad.status).toBe(400);
        const sent = await (await fetch(`${base}/api/factory/inbox/monitor/summary/sent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: '{}' })).json();
        expect(sent.new).toBe(1);
        const next = await (await fetch(`${base}/api/factory/inbox/monitor/summary`, { headers: { Authorization: `Bearer ${key}` } })).json();
        expect(next.new).toBe(0);
        expect(next.open).toBe(1);
        const how = await fetch(`${base}/api/factory/inbox/monitor/how`);
        expect(await how.text()).toContain('monitor/report');
    });
});
