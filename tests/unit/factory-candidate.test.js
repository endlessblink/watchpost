import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cli = path.resolve('bin/watchpost-factory');
const ref = 'refs/heads/main';
const file = 'src/format.mjs';
let root, repo, base, response, probe, args;
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding:'utf8' }).trim();
const run = (cmd, ...a) => spawnSync(process.execPath, [cli, cmd, ...a], { encoding:'utf8', timeout: 30000 });
const verify = () => run('candidate-verify', ...args, probe, response, file);
function put(copy, extra = {}) {
    const b = JSON.parse(run('candidate-brief', ...args, file).stdout);
    fs.writeFileSync(response, JSON.stringify({schema:'factory-agent-patch-1',base,edits:[{file,sha256:b.sources[0].sha256,text:copy,...extra}]}));
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-candidate-test-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo); fs.mkdirSync(path.join(repo, 'src'));
    git('init','-q','-b','main'); git('config','user.name','Test'); git('config','user.email','test@localhost'); git('config','core.hooksPath','/dev/null');
    fs.writeFileSync(path.join(repo,file), 'export const value = () => "problem";\n');
    fs.writeFileSync(path.join(repo,'outside.txt'), 'must never appear in a brief');
    git('add','--all'); git('commit','-qm','base');
    base = git('rev-parse','HEAD');
    args = [repo,ref,base,'src'];
    response = path.join(root,'response.json');
    probe = path.join(root,'probe.mjs');
    fs.writeFileSync(probe, `import { value } from '/workspace/src/format.mjs';
const ok = value() === 'fixed';
console.log(ok ? 'factory-probe:pass' : 'factory-probe:miss');
process.exitCode = ok ? 0 : 10;\n`);
});
afterEach(() => fs.rmSync(root,{recursive:true,force:true}));

it('brief scope is limited to exact pinned source, rejects escape and drift', () => {
    const r = run('candidate-brief', ...args, file);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).sources).toEqual([{file,sha256:expect.stringMatching(/^[a-f0-9]{64}$/),
        text:'export const value = () => "problem";\n'}]);
    expect(r.stdout).not.toContain('must never appear');
    expect(run('candidate-brief', ...args, 'src/../outside.txt').status).toBe(2);
    git('commit','--allow-empty','-qm','drift');
    expect(run('candidate-brief', ...args, file).stderr).toContain('destination drift');
});

it('candidate rejects traversal, forged hashes, or duplicate edits before test execution', () => {
    for (const e of [{file:'../outside.txt'}, {sha256:'0'.repeat(64)}]) {
        put('export const value = () => "fixed";\n',e);
        const r = verify();
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/out-of-scope|pinned original/);
    }
    put('export const value = () => "fixed";\n');
    const d = JSON.parse(fs.readFileSync(response,'utf8')); d.edits.push(d.edits[0]);
    fs.writeFileSync(response,JSON.stringify(d));
    expect(verify().stderr).toContain('edit count');
    expect(git('rev-parse',ref)).toBe(base);
    expect(git('status','--porcelain')).toBe('');
});

it.runIf(process.env.FACTORY_TEST_BWRAP === '1')('actual CLI verifies before/after in OS sandbox without host write, secret, git or network access', () => {
    const hostMarker = path.join(root,'private-marker');
    fs.writeFileSync(hostMarker,'not available');
    put(`import fs from 'node:fs';
import { networkInterfaces } from 'node:os';
export function value() {
  if (fs.existsSync(${JSON.stringify(hostMarker)}) || fs.existsSync('/workspace/.git') || fs.existsSync('/home') || process.env.PILOT_SECRET)
    return 'escape';
  if (Object.values(networkInterfaces()).flat().some(x => !x.internal)) return 'network available';
  try { fs.writeFileSync('/workspace/src/injected.mjs','escaped'); return 'writable'; } catch {}
  return 'fixed';
}
`);
    const r = verify();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({status:'verified-for-human-review',canAdvanceDestination:false,base,beforeExit:10,afterExit:0,
        patch:expect.stringContaining('src/format.mjs')});
    put('process.exit(0);\n');
    expect(verify().stderr).toContain('candidate success');
    expect(git('rev-parse',ref)).toBe(base);
    expect(git('status','--porcelain')).toBe('');
    expect(fs.readFileSync(hostMarker,'utf8')).toBe('not available');
});
