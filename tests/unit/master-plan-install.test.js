// Master Plan is installed in a project from the board, by Noam's own tap (27.12.2026). Master Plan itself is a stand-in here.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');
const { install, masterPlanCommand } = require('../../modules/master-plan-install.js');

const STAND_IN = `import json, os, sys
root = sys.argv[sys.argv.index("--cwd") + 1]
plan, called = os.path.join(root, "MASTER_PLAN.md"), os.path.join(os.path.dirname(__file__), "called")
open(called, "a").write(" ".join(sys.argv[3:]) + "|" + ",".join(k for k in os.environ if k.startswith("CLAUDE")) + "\\n")
if os.path.exists(plan):
    if "--check" in sys.argv: print(json.dumps({"ok": True, "state": "has_list", "why": "There is a list."})); sys.exit()
    print("something\\nrefused: There is a list.", file=sys.stderr); sys.exit(2)
if "--check" not in sys.argv: open(plan, "w").write("# new\\n")
print(json.dumps({"ok": True, "state": "ready" if "--check" in sys.argv else "installed", "new": True, "note": "open it again"}))
`;
let s, token, command;
const url = name => `/api/projects/${name}/master-plan`;
const call = async (method, name, { page = true, body } = {}) => {
    const r = await fetch(s.url + url(name), { method, headers: { 'Content-Type': 'application/json', ...(page ? { 'x-watchpost-page': token } : {}) }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    return { status: r.status, body: await r.json() };
};
const known = name => JSON.parse(fs.readFileSync(s.registry, 'utf8')).projects.find(p => p.name === name).masterPlan;

beforeAll(async () => {
    s = await liveServer({ one: '# one\n', two: '# two\n' });
    fs.rmSync(path.join(s.roots.two, 'MASTER_PLAN.md'));
    const reg = JSON.parse(fs.readFileSync(s.registry, 'utf8'));
    reg.projects[1].masterPlan = null;
    fs.writeFileSync(s.registry, JSON.stringify(reg));
    token = (await (await fetch(`${s.url}/api/write-guard/page-token`)).json()).token;
}, 60000);
afterAll(() => s?.stop());

describe('installing Master Plan from the board', () => {
    it('offers nothing when Master Plan is not on this computer', async () => {
        expect((await call('GET', 'two')).body).toMatchObject({ available: false });
        expect((await call('POST', 'two')).status).toBe(409);
        const home = path.join(s.home, '.local', 'share', 'master-plan');
        fs.mkdirSync(home, { recursive: true });
        command = path.join(home, 'mp.py');
        fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ command }));
        expect(masterPlanCommand({ HOME: s.home })).toBe(null); // named, and gone
        fs.writeFileSync(command, STAND_IN);
        expect(masterPlanCommand({ HOME: s.home })).toBe(command);
    });

    it('is not for agents: only his own tap installs', async () => {
        expect((await call('GET', 'two')).body).toMatchObject({ available: true, state: 'ready' });
        expect((await call('POST', 'two', { page: false })).status).toBe(403);
        expect((await call('POST', 'two', { body: { agent: 'claude:some-agent' } })).status).toBe(403);
        expect(fs.existsSync(path.join(s.roots.two, 'MASTER_PLAN.md'))).toBe(false);
    });

    it('installs, and the project has its list from then on', async () => {
        expect(await call('POST', 'two')).toMatchObject({ status: 200, body: { state: 'installed', new: true } });
        expect(known('two')).toBe(path.join(s.roots.two, 'MASTER_PLAN.md'));
        expect(fs.readFileSync(path.join(path.dirname(command), 'called'), 'utf8').trim().split('\n').pop()).toBe('install --by noam|');
    });

    it('passes on why it cannot, in Master Plan\'s own words, and changes nothing', async () => {
        expect((await call('GET', 'one')).body).toMatchObject({ state: 'has_list', why: 'There is a list.' });
        expect(await call('POST', 'one')).toMatchObject({ status: 409, body: { error: 'There is a list.' } });
        expect((await call('GET', 'nobody')).status).toBe(404);
        expect(fs.readFileSync(path.join(s.roots.one, 'MASTER_PLAN.md'), 'utf8')).toBe('# one\n');
    });

    it('says so when that Master Plan does not know the command yet', async () => {
        fs.writeFileSync(command, 'import sys\nprint("mp: error: argument cmd: invalid choice: \'install\'", file=sys.stderr)\nsys.exit(2)\n');
        expect(await install(s.roots.two, [], { ...process.env, HOME: s.home, MASTER_PLAN_HOME: '' })).toMatchObject({ ok: false, error: expect.stringMatching(/too old/) });
    });
});
