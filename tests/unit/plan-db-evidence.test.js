// A list whose "proof" rule is on closes a task only with what shows it (Noam 27.12.2026: "a task closes after a real check").
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const claims = require('../../modules/task-claims');

const bin = path.join(__dirname, '../../bin/plan-db');
const env = { ...process.env, PLAN_DB_PATH: bin, PLAN_DB_STALE_HOURS: '' };
const AGENT = 'claude:evidence-0001';
// Master Plan's own table and guard, as it writes them in a project's list.
const MASTER_PLAN = `
create table receipts (id integer primary key autoincrement, task_id text not null, scope_sha256 text not null, checked text not null, result text not null,
  commit_sha text, no_code_why text, visible text, actor text not null, at text not null, void_at text, void_reason text);
create trigger done_needs_proof before update of status on tasks
when new.status = 'done' and old.status != 'done' and (select value from plan_meta where key = 'rules') = 'on'
  and coalesce((select value from plan_meta where key = 'rule.proof'), 'on') != 'off'
  and not exists (select 1 from receipts where task_id = new.id and void_at is null)
begin select raise(abort, 'a task closes only with what was checked and what came out: use done'); end;
insert or replace into plan_meta (key, value) values ('rules', 'on'), ('rule.proof', 'on');`;

describe('closing with evidence', () => {
    let root, id;
    const sql = (fn) => { const db = new Database(path.join(root, '.watchpost', 'db.sqlite')); try { return fn(db); } finally { db.close(); } };
    const status = () => sql(db => db.prepare('select status from tasks where id = ?').get(id).status);
    const receipts = () => sql(db => db.prepare('select checked, actor, void_at from receipts where task_id = ? order by id').all(id));
    const run = (...a) => { const r = spawnSync('python3', [bin, '--cwd', root, ...a], { encoding: 'utf8', env }); return { code: r.status, out: r.stdout + r.stderr }; };
    // `who` is what the write guard says of the request; an agent's own name comes in the body, as agents send it.
    const close = (body, agent, who = 'agent') => claims.checkStatus(root, id, 'done', { body: { ...body, agent } }, () => who, { env });
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
        execFileSync('git', ['init', '-q', root]);
        execFileSync('python3', [bin, '--cwd', root, 'init'], { env });
        id = JSON.parse(run('add', 'Something', '--by', AGENT).out.trim().split('\n').pop()).id;
        sql(db => db.exec(MASTER_PLAN));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('refuses a close that shows nothing, says what is missing, and leaves the task open', () => {
        for (const body of [{}, { reason: 'done' }, { reason: 'The page opens on the phone' }, { reason: 'Built and pushed', evidence: 'ok' },
            { reason: 'Built and pushed', evidence: 'abcdef1234' }, { reason: 'The picture is there', evidence: 'shots/none.png' }]) {
            const r = close(body, AGENT);
            expect(r.ok, JSON.stringify(body)).toBe(false);
            expect(r.body.error).toMatch(/closes only with evidence/);
            expect(r.body.error).toMatch(/--evidence/);
        }
        expect(status()).toBe('open');
        expect(receipts()).toEqual([]);
        expect(sql(db => db.prepare("select count(*) n from plan_events where action = 'refused'").get().n)).toBe(6);
    });

    it('closes with a link, a commit, a file or the lines of a check, and keeps them', () => {
        fs.writeFileSync(path.join(root, 'shot.png'), 'x');
        execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x']);
        const sha = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
        for (const evidence of ['https://example.com/pull/7', sha, 'shot.png', '12 tests passed, 0 failed']) {
            expect(close({ reason: 'The page opens and saves', evidence }, AGENT), evidence).toMatchObject({ ok: true });
            expect(status()).toBe('done');
            const last = receipts().pop();
            expect(last.checked).toContain(evidence);
            expect(last.actor).toBe(AGENT);
            expect(claims.checkStatus(root, id, 'planned', { body: { reason: 'It happened again', agent: AGENT } }, () => 'agent', { env }).ok).toBe(true);
            expect(receipts().every(x => x.void_at)).toBe(true); // open again: the old one no longer counts
        }
        expect(receipts().length).toBe(4);
    });

    it("Assembly Line's close needs only its reason, and Noam's own tap nothing", () => {
        expect(close({}, 'assembly-line:close-on-live').ok).toBe(false);
        expect(close({ reason: 'live in 1.2.3' }, 'assembly-line:close-on-live')).toMatchObject({ ok: true });
        expect(status()).toBe('done');
        run('status', id, 'open', '--by', 'noam', '--why', 'again');
        expect(close({ reason: 'Noam said it works' }, 'noam').ok).toBe(false); // an agent that writes his name
        expect(status()).toBe('open');
        expect(close({}, undefined, 'page')).toMatchObject({ ok: true });
        expect(status()).toBe('done');
    });

    it('asks for nothing while the rule is off, and in a project whose tasks stand in the plan file', () => {
        sql(db => db.prepare("update plan_meta set value = 'off' where key = 'rule.proof'").run());
        expect(close({}).ok).toBe(true);
        expect(status()).toBe('done');
        expect(receipts()).toEqual([]);
    });
});
