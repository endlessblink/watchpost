import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

// Noam 28.12.2026: what is written in a cloud chat and on this computer is one list. Master Plan keeps it on a server with a copy here,
// so plan-db must hand its writes over and never write into the copy.
const BIN = path.join(__dirname, '../../bin/plan-db');
const ME = 'claude:session-aaaa';
let home, root, env, said;
const run = (...a) => spawnSync('python3', [BIN, '--cwd', root, ...a], { encoding: 'utf8', env });
const share = entry => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ shared: { [root]: { project: 'shop', command: entry } } }));

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pdbs-home-'));
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pdbs-')));
    said = path.join(home, 'said.jsonl');
    env = { ...process.env, MASTER_PLAN_HOME: home };
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), '# MASTER PLAN\n');
    expect(run('init').status).toBe(0);
    fs.writeFileSync(path.join(home, 'entry.py'), 'import json, os, sys\n'
        + `open(${JSON.stringify(said)}, "a").write(json.dumps([sys.argv[1:], os.environ["PLAN_DB_HOST"], os.environ["PLAN_DB_CLOSERS"]]) + "\\n")\n`
        + 'print(json.dumps({"ok": True, "id": "T-007", "status": "open"}))\nsys.exit(3 if "claim" in sys.argv else 0)\n');
});
const heard = () => fs.readFileSync(said, 'utf8').trim().split('\n').map(l => JSON.parse(l));

describe('plan-db in a project whose list is shared with cloud conversations', () => {
    it('hands every write over, with its answer and exit code, and leaves the copy alone', () => {
        share(path.join(home, 'entry.py'));
        const added = run('add', 'Fix -- the lamp', '--priority', 'high', `--by=${ME}`, '--why=key:lamp x');
        expect(JSON.parse(added.stdout)).toMatchObject({ ok: true, id: 'T-007' });
        expect(run('claim', 'T-007', `--by=${ME}`).status).toBe(3);
        run('touch', 'T-007', `--by=${ME}`, '--note=half way', '--token=4.abc');
        run('done', 'T-007', '--by=assembly-line', '--why=live', '--no-plan-write');
        const [add, , touch, done] = heard();
        expect(add[0]).toEqual(['--cwd', root, 'add', 'Fix -- the lamp', '--lane=general', '--priority=high', '--status=open', `--by=${ME}`, '--why=key:lamp x']);
        expect(add.slice(1)).toEqual(['1', 'assembly-line,assembly-line:close-on-live,noam']);
        expect(touch[0]).toEqual(expect.arrayContaining(['touch', 'T-007', '--note=half way', '--token=4.abc']));
        expect(done[0]).toEqual(['--cwd', root, 'status', 'T-007', 'done', '--by=assembly-line', '--why=live']);
        expect(JSON.parse(run('list', '--json').stdout)).toEqual([]);
    });

    it('puts what shows a close in the reason, because Master Plan has its own rule for closing', () => {
        share(path.join(home, 'entry.py'));
        expect(run('done', 'T-007', '--by=noam', '--why=live', '--evidence=https://example.test/run  1', '--not-his-tap', '--unexplained').status).toBe(0);
        expect(heard()[0][0].slice(2)).toEqual(['status', 'T-007', 'done', '--by=noam', '--why=live | evidence: https://example.test/run 1']);
    });

    it('hands over a tap that is taken back', () => {
        share(path.join(home, 'entry.py'));
        expect(run('undo', 'T-007', '--by=noam').status).toBe(0);
        expect(heard()[0][0].slice(2)).toEqual(['undo', 'T-007', '--by=noam']);
    });

    it('hands over what a task says and what it waits for', () => {
        share(path.join(home, 'entry.py'));
        run('add', '--details=All of it\nin two lines', '--depends-on=T-001,T-002', '--by=factory:x-line', '--', 'Step');
        run('depend', 'T-007', '--on=T-001, T-002', '--by=factory:x-line');
        const [add, depend] = heard();
        expect(add[0]).toEqual(expect.arrayContaining(['--details=All of it\nin two lines', '--depends-on=T-001,T-002']));
        expect(depend[0].slice(2)).toEqual(['edit', '--why=what it waits for', '--after=T-001', '--after=T-002', 'T-007', '--by=factory:x-line']);
    });

    it('says who opened the task by the environment only, so a Master Plan that does not know it still adds the task', () => {
        share(path.join(home, 'entry.py'));
        expect(run('add', 'Opened', `--by=${ME}`, '--opener=codex:run-0001', '--opened-in=/tmp/r1').status).toBe(0);
        expect(heard()[0][0].join(' ')).not.toMatch(/opener|opened/);
    });

    it('refuses plainly when Master Plan is not there, and what would only change the copy', () => {
        share(path.join(home, 'gone.py'));
        const r = run('add', 'Lost', `--by=${ME}`);
        expect([r.status, r.stderr]).toEqual([4, expect.stringContaining('Nothing was changed')]);
        expect(run('import').status).toBe(2);
        expect(JSON.parse(run('list', '--json').stdout)).toEqual([]);
    });

    it('writes here, as always, in every other project', () => {
        fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ shared: { '/somewhere/else': { command: path.join(home, 'entry.py') } } }));
        expect(JSON.parse(run('add', 'Mine', `--by=${ME}`).stdout).id).toBe('T-001');
        fs.rmSync(path.join(home, 'config.json'));
        expect(JSON.parse(run('add', 'Mine too', `--by=${ME}`).stdout).id).toBe('T-002');
        expect(fs.existsSync(said)).toBe(false);
    });
});
