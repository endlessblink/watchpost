// Agents hand tasks to each other through plan-db (Noam 13.12.2026: "צריכה להיות דרך בין סוכנים להתמסר"):
// one holder per task, release and handoff carry a note on the state of the work, a claim with no sign of life
// for N hours can be taken by the next agent (who gets the last note), and `holders` shows who holds what.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const BIN = path.join(__dirname, '../../bin/plan-db');
let root;

function run(args, env = {}) {
    const r = spawnSync('python3', [BIN, '--cwd', root, ...args], {
        encoding: 'utf8', env: { ...process.env, PLAN_DB_STALE_HOURS: '', ...env },
    });
    const last = (r.stdout || '').trim().split('\n').pop();
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { try { json = JSON.parse(last); } catch { /* not json */ } }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
}
const ok = (args, env) => { const r = run(args, env); expect(r.code, r.err).toBe(0); return r; };

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-db-handoff-'));
    ok(['init']);
    ok(['add', 'Fix the sorting screen', '--by', 'noam']); // T-001
    ok(['add', 'Second task', '--by', 'noam']);            // T-002
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('plan-db: holding and handing over tasks', () => {
    it('one holder: a second agent is refused while the claim is alive, and is told who holds it', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        const r = run(['claim', 'T-001', '--by', 'claude-desk']);
        expect(r.code).toBe(2);
        expect(r.err).toContain('held by dot');
        // the same agent under another case is the same agent
        ok(['claim', 'T-001', '--by', 'Dot']);
    });

    it('another agent cannot move a held task to in_progress or open with a plain status either', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        expect(run(['status', 'T-001', 'in_progress', '--by', 'claude', '--why', 'x']).code).toBe(2);
        expect(run(['status', 'T-001', 'open', '--by', 'claude', '--why', 'x']).code).toBe(2);
    });

    it('handoff moves the task to the new agent with the note; the old holder can no longer act on it', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        const h = ok(['handoff', 'T-001', '--by', 'dot', '--to', 'claude-desk', '--note', 'test written, fix half done',
            '--branch', 'fix/sorting', '--pr', '#171', '--next', 'finish the filter']).json;
        expect(h).toMatchObject({ from: 'dot', to: 'claude-desk' });
        expect(h.note).toBe('test written, fix half done | branch: fix/sorting | PR: #171 | next: finish the filter');

        const holders = ok(['holders', '--json']).json;
        expect(holders.holders).toHaveLength(1);
        expect(holders.holders[0]).toMatchObject({ id: 'T-001', holder: 'claude-desk', stale: false, status: 'in_progress' });
        expect(holders.holders[0].note).toContain('fix half done');

        expect(run(['claim', 'T-001', '--by', 'dot']).code).toBe(2);
        expect(run(['handoff', 'T-001', '--by', 'dot', '--to', 'x', '--note', 'n']).code).toBe(2);
        // the receiver claims it (keeps the note in the answer)
        expect(ok(['claim', 'T-001', '--by', 'claude-desk']).json.last_note).toContain('fix half done');
    });

    it('a handoff or release needs a note on the state of the work', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        expect(run(['handoff', 'T-001', '--by', 'dot', '--to', 'claude']).code).toBe(2);
        expect(run(['release', 'T-001', '--by', 'dot']).code).toBe(2);
    });

    it('release gives the task back to open with the note, and anyone can claim it and read the note', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['release', 'T-001', '--by', 'dot', '--note', 'out of budget; branch pushed', '--branch', 'dot/t-001']);
        expect(ok(['list', '--status', 'open', '--json']).out).toContain('T-001');
        expect(ok(['holders', '--json']).json.holders).toHaveLength(0);
        const c = ok(['claim', 'T-001', '--by', 'claude-desk']).json;
        expect(c.last_note).toContain('out of budget; branch pushed | branch: dot/t-001');
    });

    it('a claim with no sign of life past the limit can be taken, and the taker gets the last note', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['touch', 'T-001', '--by', 'dot', '--note', 'half way, on branch dot/x']);
        // limit 0 hours: every claim is stale
        const h = ok(['holders', '--json'], { PLAN_DB_STALE_HOURS: '0' }).json;
        expect(h.holders[0].stale).toBe(true);
        const c = ok(['claim', 'T-001', '--by', 'claude-desk'], { PLAN_DB_STALE_HOURS: '0' }).json;
        expect(c.took_from).toBe('dot');
        expect(c.last_note).toContain('half way');
        const show = ok(['show', 'T-001']).json;
        expect(show.holder.holder).toBe('claude-desk');
        expect(show.events.map(e => e.action)).toContain('take');
        expect(show.events.find(e => e.action === 'take').reason).toContain('half way');
    });

    it('a sign of life keeps the claim; touch by a non-holder is refused', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['touch', 'T-001', '--by', 'dot']);
        expect(run(['touch', 'T-001', '--by', 'claude']).code).toBe(2);
        expect(ok(['holders', '--json'], { PLAN_DB_STALE_HOURS: '8' }).json.holders[0].stale).toBe(false);
    });

    it('--force takes a live claim and the reason is logged', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['claim', 'T-001', '--by', 'claude-desk', '--force', '--why', "Noam's card 13.12: hand it back"]);
        const take = ok(['show', 'T-001']).json.events.find(e => e.action === 'take');
        expect(take.agent).toBe('claude-desk');
        expect(take.reason).toContain("forced: Noam's card");
    });

    it('done or dropped ends the hold; add --status in_progress makes the adder the holder', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['done', 'T-001', '--by', 'dot', '--why', 'live']);
        ok(['add', 'Third', '--by', 'dot', '--status', 'in_progress']); // T-003
        const hs = ok(['holders', '--json']).json.holders;
        expect(hs.map(h => [h.id, h.holder])).toEqual([['T-003', 'dot']]);
    });

    it('the plan shows the holder and how long since its sign of life', () => {
        ok(['claim', 'T-002', '--by', 'dot']);
        const md = fs.readFileSync(path.join(root, 'MASTER_PLAN.md'), 'utf8');
        expect(md).toMatch(/\| T-002 \| in_progress \| Second task \|.*\| dot \(0h\) \|/);
    });

    it('stale-hours sets the limit for the project', () => {
        ok(['stale-hours', '4']);
        expect(ok(['holders', '--json']).json.stale_after_hours).toBe(4);
    });

    it('tasks already in progress before this change get their holder from the last agent that wrote them', () => {
        // an old DB: a task in progress written by Dot, no claims table yet
        const old = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-db-old-'));
        try {
            fs.mkdirSync(path.join(old, '.watchpost'));
            const py = `
import sqlite3; c=sqlite3.connect(${JSON.stringify(path.join(old, '.watchpost', 'db.sqlite'))})
c.executescript("""create table tasks (id text primary key, title text not null, status text not null default 'open', priority text not null default 'normal', lane text not null default 'general', created_at text not null, updated_at text not null, closed_at text, archived_at text, archive_reason text, archive_status text, archive_disposition text);
create table plan_meta (key text primary key, value text not null);
create table plan_events (id integer primary key autoincrement, task_id text not null, action text not null, old_status text, new_status text, agent text not null, reason text not null, at text not null);
insert into tasks values ('T-240','Sorting empty state','in_progress','normal','g','2026-12-12T19:48:23Z','2026-12-12T19:48:40Z',null,null,null,null,null);
insert into plan_events (task_id,action,old_status,new_status,agent,reason,at) values ('T-240','add',null,'in_progress','Dot','x','2026-12-12T19:48:23Z');""")
c.commit()`;
            expect(spawnSync('python3', ['-c', py]).status).toBe(0);
            const r = spawnSync('python3', [BIN, '--cwd', old, 'holders', '--json'], { encoding: 'utf8' });
            const h = JSON.parse(r.stdout).holders;
            expect(h).toHaveLength(1);
            expect(h[0]).toMatchObject({ id: 'T-240', holder: 'Dot' });
            const c = spawnSync('python3', [BIN, '--cwd', old, 'claim', 'T-240', '--by', 'claude'], { encoding: 'utf8', env: { ...process.env, PLAN_DB_STALE_HOURS: '100000' } });
            expect(c.status).toBe(2);
            expect(c.stderr).toContain('held by Dot');
        } finally { fs.rmSync(old, { recursive: true, force: true }); }
    });
    it('a stale hold taken through a plain status is logged as a take and keeps the old note', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['touch', 'T-001', '--by', 'dot', '--note', 'branch dot/x pushed']);
        ok(['status', 'T-001', 'in_progress', '--by', 'claude', '--why', 'go'], { PLAN_DB_STALE_HOURS: '0' });
        const take = ok(['show', 'T-001']).json.events.find(e => e.action === 'take');
        expect(take.reason).toContain('dot');
        expect(take.reason).toContain('branch dot/x pushed');
    });

    it('a note left with touch reaches the next agent after the holder gives the task back', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        ok(['touch', 'T-001', '--by', 'dot', '--note', 'half done']);
        ok(['status', 'T-001', 'open', '--by', 'dot', '--why', 'out of budget']);
        expect(ok(['claim', 'T-001', '--by', 'claude']).json.last_note).toContain('half done');
    });

    it('a task closed by another writer straight in the DB is no longer held', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        const db = path.join(root, '.watchpost', 'db.sqlite');
        expect(spawnSync('python3', ['-c', `import sqlite3;c=sqlite3.connect(${JSON.stringify(db)});c.execute("update tasks set status='done' where id='T-001'");c.commit()`]).status).toBe(0);
        expect(ok(['holders', '--json']).json.holders).toHaveLength(0);
        ok(['claim', 'T-001', '--by', 'claude']);
    });

    it('a time written with a space (another writer) does not break the commands', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        const db = path.join(root, '.watchpost', 'db.sqlite');
        expect(spawnSync('python3', ['-c', `import sqlite3;c=sqlite3.connect(${JSON.stringify(db)});c.execute("update claims set seen_at='2026-12-13 07:00:00.123'");c.commit()`]).status).toBe(0);
        expect(ok(['holders', '--json']).json.holders[0].holder).toBe('dot');
    });

    it('a refusal also prints a JSON line for callers that read the last line', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        const r = run(['status', 'T-001', 'open', '--by', 'watchpost-api', '--why', 'x']);
        expect(r.code).toBe(2);
        expect(r.json).toMatchObject({ ok: false, refused: 'held', holder: 'dot' });
    });

    it('handoff to an empty name is refused', () => {
        ok(['claim', 'T-001', '--by', 'dot']);
        expect(run(['handoff', 'T-001', '--by', 'dot', '--to', ' ', '--note', 'n']).code).toBe(2);
    });
});
