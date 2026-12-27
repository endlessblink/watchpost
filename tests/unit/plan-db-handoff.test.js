// Agents hand tasks to each other through plan-db (Noam 13.12.2026: "צריכה להיות דרך בין סוכנים להתמסר"), on leases
// since 15.12.2026 (watchpost-reliable-claiming): one agent session per holder, a token per claim, notes on the state of
// the work. The acceptance tests A-J are in reliable-claiming.test.js; these keep the details.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';

const Database = createRequire(import.meta.url)('better-sqlite3');

const BIN = path.join(__dirname, '../../bin/plan-db');
let root;

function run(args, env = {}) {
    const r = spawnSync('python3', [BIN, '--cwd', root, ...args], {
        encoding: 'utf8', env: { ...process.env, PLAN_DB_LEASE_SECONDS: '', PLAN_DB_TOKEN: '', ...env },
    });
    const last = (r.stdout || '').trim().split('\n').pop();
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { try { json = JSON.parse(last); } catch { /* not json */ } }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
}
const ok = (args, env) => { const r = run(args, env); expect(r.code, r.err).toBe(0); return r; };
const DOT = 'claude:dot-0001';
const DESK = 'codex:desk-0002';

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-db-handoff-'));
    ok(['init']);
    ok(['add', 'Fix the sorting screen', '--by', 'noam']); // T-001
    ok(['add', 'Second task', '--by', 'noam']);            // T-002
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan-db: holding and handing over tasks', () => {
    it('the same session in another letter case is the same holder, and gets its own token back', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]).json;
        const again = ok(['claim', 'T-001', '--by', DOT.toUpperCase().replace('CLAUDE', 'claude')]).json;
        expect(again).toMatchObject({ already_yours: true, token: a.token });
    });

    it('a handoff or release needs a note on the state of the work', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]).json;
        expect(run(['handoff', 'T-001', '--by', DOT, '--token', a.token]).code).toBe(2);
        expect(run(['release', 'T-001', '--by', DOT, '--token', a.token]).code).toBe(2);
    });

    it('notes join the branch, PR and next step; release gives it back open and the next claimer reads them', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]).json;
        const r = ok(['release', 'T-001', '--by', DOT, '--token', a.token, '--note', 'out of budget', '--branch', 'dot/t-001',
            '--pr', '#171', '--next', 'finish the filter']).json;
        expect(r.note).toBe('out of budget | branch: dot/t-001 | PR: #171 | next: finish the filter');
        expect(ok(['list', '--status', 'open', '--json']).out).toContain('T-001');
        const c = ok(['claim', 'T-001', '--by', DESK]).json;
        expect(c.last_note).toContain('out of budget | branch: dot/t-001');
        expect(c.generation).toBe(2);
    });

    it('handoff to a named session: only that session may claim it until a lease time passes', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]).json;
        ok(['handoff', 'T-001', '--by', DOT, '--token', a.token, '--to', DESK, '--note', 'half done']);
        expect(run(['claim', 'T-001', '--by', 'claude:someone-3']).code).toBe(3);
        expect(ok(['claim', 'T-001', '--by', DESK]).json.last_note).toContain('half done');
    });

    it('--force takes a live claim and the reason is logged', () => {
        ok(['claim', 'T-001', '--by', DOT]);
        ok(['claim', 'T-001', '--by', DESK, '--force', '--why', "Noam's card 13.12: hand it back"]);
        const take = ok(['show', 'T-001']).json.events.find(e => e.action === 'take');
        expect(take.agent).toBe(DESK);
        expect(take.reason).toContain("forced: Noam's card");
    });

    it('done with the token ends the hold; add --status in_progress by a session makes it the holder', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]).json;
        ok(['done', 'T-001', '--by', DOT, '--token', a.token, '--why', 'live']);
        ok(['add', 'Third', '--by', DOT, '--status', 'in_progress']); // T-003
        ok(['add', 'Fourth', '--by', 'noam', '--status', 'in_progress']); // T-004: Noam's own write holds nothing
        expect(ok(['holders', '--json']).json.holders.map(h => [h.id, h.holder])).toEqual([['T-003', DOT]]);
    });

    it('the plan shows the holder and the lease time left', () => {
        ok(['claim', 'T-002', '--by', DOT]);
        const md = fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8');
        expect(md).toMatch(/\| T-002 \| in_progress \| Second task \|.*\| claude:dot-0001 \(\d+ min left\) \|/);
    });

    it('lease-seconds sets the lease of the project (stale-hours is its old name, in hours)', () => {
        ok(['lease-seconds', '600']);
        expect(ok(['holders', '--json']).json.lease_seconds).toBe(600);
        ok(['stale-hours', '1']);
        expect(ok(['holders', '--json']).json.lease_seconds).toBe(3600);
        expect(ok(['claim', 'T-001', '--by', DOT]).json.lease_seconds).toBe(3600);
    });

    it('a task closed by another writer straight in the DB is no longer held', () => {
        ok(['claim', 'T-001', '--by', DOT]);
        const db = path.join(root, '.watchpost', 'db.sqlite');
        const py = `import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("update tasks set status='done' where id='T-001'");c.commit()`;
        expect(spawnSync('python3', ['-', db], { input: py }).status).toBe(0);
        expect(ok(['holders', '--json']).json.holders).toHaveLength(0);
        ok(['status', 'T-001', 'open', '--by', 'noam', '--why', 'reopen']);
        ok(['claim', 'T-001', '--by', DESK]);
    });

    it('a refusal also prints a JSON line for callers that read the last line', () => {
        ok(['claim', 'T-001', '--by', DOT]);
        const r = run(['status', 'T-001', 'open', '--by', 'watchpost-api', '--why', 'x']);
        expect(r.code).toBe(3);
        expect(r.json).toMatchObject({ ok: false, refused: 'held', holder: DOT });
    });

    it('handoff to a name that is not a session (and not any or a tool) is refused', () => {
        const a = ok(['claim', 'T-001', '--by', DOT]);
        expect(run(['handoff', 'T-001', '--by', DOT, '--token', a.json.token, '--to', 'claude:x', '--note', 'n']).code).toBe(2);
    });

    it('Noam may close or reopen a held task; it is logged as an override', () => {
        ok(['claim', 'T-001', '--by', DOT]);
        ok(['status', 'T-001', 'open', '--by', 'noam', '--why', 'not now']);
        expect(ok(['show', 'T-001']).json.events.map(e => e.action)).toContain('override');
    });
});

// 28.12.2026: Watchpost was down for an hour, nobody could renew, and a second agent could have taken a task in work.
describe('plan-db: a hold that could not be renewed', () => {
    // Held by DOT, last renewed `renewed` minutes ago; the list last heard of its conversation `heard` minutes ago.
    const ranOut = (renewed, heard) => {
        ok(['claim', 'T-001', '--by', DOT]);
        const db = new Database(path.join(root, '.watchpost', 'db.sqlite'));
        const at = Date.now() / 1000 - renewed * 60;
        db.prepare('update leases set seen_at = ?, expires_at = ?').run(at, at + 1800);
        db.prepare('update plan_events set at = ?').run(new Date(Date.now() - heard * 60000).toISOString().slice(0, 19) + 'Z');
        db.close();
    };

    it('stays with its holder while that conversation is active, and says so', () => {
        ranOut(50, 5);
        const r = run(['claim', 'T-001', '--by', DESK]);
        expect(r.code).toBe(3);
        expect(r.out + r.err).toMatch(/held by claude:dot-0001.*still active.*free in 25 min/s);
        expect(ok(['next', '--by', DESK]).json.id).toBe('T-002');
    });

    it('is free after half an hour without a sign of that conversation', () => {
        ranOut(50, 31);
        expect(ok(['claim', 'T-001', '--by', DESK]).json.took_from).toBe(DOT);
    });

    it('never lasts more than twelve hours without a renewal', () => {
        ranOut(12 * 60 + 1, 0);
        expect(ok(['claim', 'T-001', '--by', DESK]).json.took_from).toBe(DOT);
    });
});
