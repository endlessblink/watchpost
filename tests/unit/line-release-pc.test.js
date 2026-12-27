// The Assembly Line's release of the Watchpost on the owner's PC (deploy/line/watchpost-pc.sh), with a stand-in service:
// systemctl starts a real little process in the folder the drop-in names, so the commit is read from it as in real life.
// npm and curl are stand-ins too. No real service, network or data.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
let T, repo, shared, env, first;
const gitIn = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const read = f => fs.readFileSync(path.join(T, f), 'utf8');
const has = f => fs.existsSync(path.join(T, f));
const put = (f, text, mode) => { const p = path.join(T, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); if (mode) fs.chmodSync(p, mode); };
function commit(name) {
    put('repo/server.js', `// ${name}\n`);
    gitIn(repo, 'add', '-A'); gitIn(repo, 'commit', '-qm', name);
    return gitIn(repo, 'rev-parse', 'HEAD');
}
const later = () => execFileSync('sleep', ['1.1']);   // start times are whole seconds

beforeEach(() => {
    T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-pc-line-')));
    repo = path.join(T, 'repo'); shared = path.join(T, 'shared');
    fs.mkdirSync(repo); gitIn(repo, 'init', '-q', '-b', 'main');
    put('repo/projects.json', '{"projects":[]}'); put('repo/data/.gitkeep', ''); put('repo/README.md', 'x');
    put('repo/.gitignore', '.env\ndata/\nlocal/\nnode_modules/\n');
    put('repo/scripts/factory/watchpost-smoke.js', `const fs=require('fs');
if (fs.readFileSync('projects.json','utf8').includes('/')) { console.log('trial start saw real projects'); process.exit(1); }
process.exit(fs.existsSync(${JSON.stringify(path.join(T, 'no-start'))}) ? 1 : 0);`);
    gitIn(repo, 'add', '-Af'); first = commit('one');
    // the working folder as it is before: one project, settings and data
    execFileSync('git', ['clone', '-q', repo, shared]);
    put('proj/x', '');
    execFileSync('python3', ['-c', `import sqlite3,os
os.makedirs('${T}/proj/.watchpost')
for f in ('${T}/proj/.watchpost/db.sqlite','${shared}/data/changelog.db'):
    c=sqlite3.connect(f); c.execute('create table t(a)'); c.execute("insert into t values('kept')"); c.commit()`]);
    put('shared/projects.json', JSON.stringify({ projects: [{ name: 'p', root: path.join(T, 'proj') }] }));
    put('shared/.env', 'A=1\n'); put('shared/local/config.json', '{}'); put('shared/.bot-registry/bot-registry.yaml', 'bots');
    put('shared/.bot-registry/tools/list_registry.py', `import pathlib,sys
sys.exit(1) if pathlib.Path(__file__).parents[1].joinpath('bot-registry.yaml').read_text() != 'bots' else print('{"entries":[{},{}]}')\n`);
    put('calls', ''); put('sick', '');
    put('bin/systemctl', `#!/bin/bash
echo "$*" >> ${T}/calls
start() {
  [ ! -s ${T}/pid ] || kill $(cat ${T}/pid) 2>/dev/null
  d=$(sed -n 's/^WorkingDirectory=//p' ${T}/units/zz.conf 2>/dev/null); cd "\${d:-${shared}}" || exit 1
  setsid sleep 600 > /dev/null 2>&1 < /dev/null & echo $! > ${T}/pid
}
case "$*" in *MainPID*) cat ${T}/pid;; *restart*|start) start;; esac
`, 0o755);
    put('bin/curl', `#!/bin/bash
cwd=$(readlink /proc/$(cat ${T}/pid)/cwd); grep -qxF "$(cat "$cwd/server.js")" ${T}/sick && exit 22
case "$*" in *api/status*) echo '{"running":true}';; *api/projects*) cat "$cwd/projects.json";; *api/bots/registry*) python3 -B "$cwd/.bot-registry/tools/list_registry.py";; *) echo page;; esac
`, 0o755);
    put('bin/npm', `#!/bin/bash\nmkdir node_modules; [ ! -e ${T}/during ] || . ${T}/during; [ ! -e ${T}/no-npm ]\n`, 0o755);
    env = { ...process.env, PATH: `${T}/bin:${process.env.PATH}`, HOME: T, WATCHPOST_PC_DIR: `${T}/pc`, WATCHPOST_PC_SHARED: shared,
        WATCHPOST_PC_DROPIN: `${T}/units/zz.conf`, WATCHPOST_RELEASE_STATE: `${T}/state`, WATCHPOST_PC_NAP: '0' };
    later(); execFileSync(path.join(T, 'bin/systemctl'), ['start'], { env }); put('calls', '');
});
afterEach(() => { try { process.kill(Number(read('pid'))); } catch { /* gone */ } fs.rmSync(T, { recursive: true, force: true }); });

const run = (args, extra = {}) => {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy/line/watchpost-pc.sh'), ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
};
const release = (sha, ...args) => { later(); return run(args, { PC_CI_SHA: sha }); };
const goesOut = r => expect(r.code, r.out).toBe(0);
const live = () => spawnSync('bash', [path.join(ROOT, 'deploy/line/watchpost-pc-live.sh'), '--where'], { env, encoding: 'utf8' }).stdout.trim();
const untouched = () => { expect(read('calls')).not.toMatch(/restart|daemon-reload/); expect(has('units/zz.conf')).toBe(false); expect(live()).toBe(`${first} ${shared}`); };

describe('PC release through the line', () => {
    it('moves out of the working folder: own folder, linked data, a copy of the databases; and back', () => {
        const two = commit('two');
        const r = release(two, '--first');
        expect(r.out).toContain(`release: live is ${two}`);
        expect(r.code).toBe(0);
        const folder = live().split(' ')[1];
        expect(folder.startsWith(path.join(T, 'pc/releases/'))).toBe(true);
        for (const f of ['.env', 'local', 'data', 'projects.json', '.bot-registry']) expect(fs.readlinkSync(path.join(folder, f))).toBe(path.join(shared, f));
        expect(gitIn(folder, 'status', '--porcelain')).toBe('');
        const [backup] = fs.readdirSync(path.join(T, 'pc/backups'));
        expect(fs.readdirSync(path.join(T, 'pc/backups', backup, 'dbs'))).toHaveLength(2);
        expect(read(`pc/backups/${backup}/projects.json`)).toContain('proj');
        expect(gitIn(shared, 'rev-parse', 'HEAD')).toBe(first);
        expect(run(['--health']).code).toBe(0);

        later();
        const back = run(['--rollback']);
        expect(back.code).toBe(0);
        expect(live()).toBe(`${first} ${shared}`);
        expect(has('units/zz.conf')).toBe(false);
    }, 60000);

    it('a second release needs no --first, and an unhealthy one goes back to the first', () => {
        const two = commit('two'); goesOut(release(two, '--first'));
        const good = live();
        const three = commit('three'); put('sick', '// three\n');
        const r = release(three);
        expect(r.code).toBe(1);
        expect(r.out).toContain('back on');
        expect(live()).toBe(good);
        expect(release(three).code).toBe(1);
        expect(release(three).out).toContain('already failed twice');
        put('sick', '');
        const four = commit('four'); goesOut(release(four));
        expect(live()).toContain(four);
    }, 90000);

    it('an unhealthy first release goes back to the working folder', () => {
        const two = commit('two'); put('sick', '// two\n');
        const r = release(two, '--first');
        expect(r.code).toBe(1);
        expect(live()).toBe(`${first} ${shared}`);
        expect(has('units/zz.conf')).toBe(false);
    }, 60000);

    it('fewer projects than before is not healthy', () => {
        const two = commit('two');
        // the new version sees an empty list
        put('bin/curl', read('bin/curl').replace('*api/projects*) cat "$cwd/projects.json"', `*api/projects*) grep -q two "$cwd/server.js" && echo '{"projects":[]}' || cat "$cwd/projects.json"`), 0o755);
        const r = release(two, '--first');
        expect(r.code).toBe(1);
        expect(r.out).toContain('fewer than 1 projects');
        expect(live()).toBe(`${first} ${shared}`);
    }, 60000);

    it('refuses to leave behind unsaved code, and names it; data and notes do not count', () => {
        put('shared/server.js', '// unsaved\n'); put('shared/lib/new.js', 'new'); put('shared/README.md', 'note');
        const two = commit('two');
        const r = release(two, '--first');
        expect(r.code).toBe(1);
        expect(r.out).toMatch(/ {2}server\.js\n/); expect(r.out).toContain('lib/new.js');
        expect(r.out).not.toContain('projects.json\n'); expect(r.out).not.toContain('README');
        untouched();
        // once the same code is on main, it may go out
        put('repo/lib/new.js', 'new'); put('repo/server.js', '// unsaved\n');
        gitIn(repo, 'add', '-A'); gitIn(repo, 'commit', '-qm', 'three');
        expect(release(gitIn(repo, 'rev-parse', 'HEAD'), '--check').code).toBe(0);
    }, 60000);

    it('a timer that systemd runs from the working folder may differ there; one it does not run from there may not', () => {
        const unit = 'health/systemd/watchpost-x.service'; const link = path.join(T, '.config/systemd/user/watchpost-x.service');
        put(`shared/${unit}`, 'with a private address');
        put(`repo/${unit}`, 'address from a settings file');
        const two = commit('two');
        const r = release(two, '--check');
        expect(r.code).toBe(1);
        expect(r.out).toContain(unit);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.writeFileSync(link, 'a copy');
        expect(release(two, '--check').code).toBe(1);
        fs.unlinkSync(link); fs.symlinkSync(path.join(shared, unit), link);
        goesOut(release(two, '--first'));
        expect(fs.readFileSync(link, 'utf8')).toBe('with a private address');
    }, 60000);

    it('where the PaperBot timer is installed, it refuses without its settings, names the missing one and never prints a value', () => {
        const two = commit('two'); const settings = '.config/watchpost/paperbot.env';
        const refused = field => {
            const r = release(two, '--first');
            expect(r.code).toBe(1);
            expect(r.out).toContain(`REFUSED: ${field} is missing in ${path.join(T, settings)}`);
            expect(r.out).not.toContain('secret-place');
            untouched();
        };
        put('.config/systemd/user/watchpost-paperbot-collection.service', 'x');
        refused('PAPERBOT_HOST');
        put(settings, 'PAPERBOT_HOST=secret-place\n');
        refused('BRAINIAC_DIR');
        put(settings, 'PAPERBOT_HOST=\nBRAINIAC_DIR=/secret-place\n');
        refused('PAPERBOT_HOST');
        put(settings, 'PAPERBOT_HOST=secret-place\nBRAINIAC_DIR=/secret-place\n');
        goesOut(release(two, '--first'));
    }, 60000);

    it('refuses while the working folder has commits that are not on main', () => {
        later(); put('shared/server.js', '// local\n'); gitIn(shared, 'commit', '-qam', 'local');
        const r = release(commit('two'), '--first');
        expect(r.code).toBe(1);
        expect(r.out).toContain('put it on main first');
        untouched();
    }, 60000);

    it('without --first it stays in the working folder; --check and --only change nothing', () => {
        const two = commit('two');
        expect(release(two).out).toContain('needs --first');
        const check = release(two, '--check');
        expect(check.code).toBe(0); expect(check.out).toContain('may go out');
        const other = release(two, '--first', '--only', first);
        expect(other.code).toBe(75); expect(other.out).toContain('not now: only');
        expect(release(first, '--first').code).toBe(2);
        expect(has('pc')).toBe(false);
        untouched();
    }, 60000);

    it.each([['is missing', () => fs.rmSync(path.join(shared, '.bot-registry'), { recursive: true })],
        ['cannot be read', () => put('shared/.bot-registry/bot-registry.yaml', 'broken')]])('refuses when the private bot registry %s', (_what, breakIt) => {
        const two = commit('two'); breakIt();
        const r = release(two, '--first');
        expect(r.code).toBe(1); expect(r.out).toContain('bot registry');
        untouched();
    }, 60000);

    it('the bot registry stays where it is and is copied with the data; a version that does not show it goes back', () => {
        const two = commit('two');
        put('bin/curl', read('bin/curl').replace('*api/bots/registry*)', `*api/bots/registry*) grep -q two "$cwd/server.js" && exit 22;`), 0o755);
        const r = release(two, '--first');
        expect(r.code).toBe(1); expect(r.out).toContain('bot registry');
        expect(live()).toBe(`${first} ${shared}`);
        expect(read('shared/.bot-registry/bot-registry.yaml')).toBe('bots');
        const [backup] = fs.readdirSync(path.join(T, 'pc/backups'));
        expect(read(`pc/backups/${backup}/.bot-registry/bot-registry.yaml`)).toBe('bots');
    }, 60000);

    it('packages that do not install, or a version that does not start, never reach the service', () => {
        const two = commit('two'); put('no-npm', '');
        expect(release(two, '--first').code).toBe(1); untouched();
        fs.rmSync(path.join(T, 'no-npm')); put('no-start', '');
        expect(release(two, '--first').code).toBe(1); untouched();
        expect(fs.readdirSync(path.join(T, 'pc/releases'))).toEqual([]);
    }, 60000);

    it('refuses a release folder that was edited by hand', () => {
        const two = commit('two'); goesOut(release(two, '--first'));
        fs.appendFileSync(path.join(live().split(' ')[1], 'server.js'), 'edited');
        const r = release(commit('three'));
        expect(r.code).toBe(1); expect(r.out).toContain('edited by hand');
    }, 60000);

    it.each([['an edit', 'shared/server.js'], ['a new file', 'shared/lib/new.js']])('stops before the switch when %s is made while it gets ready', (_what, file) => {
        const two = commit('two'); fs.mkdirSync(path.join(shared, 'lib')); put('during', `echo BY_HAND >> ${T}/${file}\n`);
        const r = release(two, '--first');
        expect(r.code).toBe(1);
        expect(r.out).toContain('changed since the checks');
        expect(read(file)).toContain('BY_HAND');
        untouched();
        fs.rmSync(path.join(T, 'during')); gitIn(shared, 'checkout', '-q', 'server.js'); fs.rmSync(path.join(shared, 'lib'), { recursive: true });
        goesOut(release(two, '--first'));   // not counted as a failed version
    }, 60000);

    it('stops before the switch when the live release folder is edited, or a newer commit is made there, meanwhile', () => {
        goesOut(release(commit('two'), '--first')); const good = live(); const folder = good.split(' ')[1];
        const three = commit('three');
        put('during', `echo BY_HAND >> ${folder}/server.js\n`);
        expect(release(three).out).toContain('changed since the checks');
        expect(live()).toBe(good);
        gitIn(folder, 'checkout', '-q', '.');
        put('during', `git -C ${folder} -c user.name=t -c user.email=t@t commit -q --allow-empty -m newer\n`);
        expect(release(three).out).toContain('changed since the checks');
        expect(live()).toBe(good);
    }, 60000);

    it('refuses to go back: what runs is not part of the commit', () => {
        goesOut(release(commit('two'), '--first')); const good = live();
        gitIn(repo, 'reset', '-q', '--hard', first);
        const r = release(commit('three'));
        expect(r.code).toBe(1); expect(r.out).toContain('is not part of');
        expect(live()).toBe(good);
    }, 60000);

    it('waits (75) while another Watchpost release runs', async () => {
        fs.mkdirSync(path.join(T, 'state'));
        const r = spawnSync('flock', [path.join(T, 'state/release.lock'), 'bash', path.join(ROOT, 'deploy/line/watchpost-pc.sh'), '--first'],
            { cwd: repo, env: { ...env, PC_CI_SHA: commit('two') }, encoding: 'utf8' });
        expect(r.status).toBe(75);
        untouched();
    }, 60000);

    it('a merge into the working folder after the start is not what runs', () => {
        later(); commit('two'); gitIn(shared, 'pull', '-q');
        expect(live()).toBe(`${first} ${shared}`);
    }, 60000);

    it('the release by hand refuses once Watchpost has left the working folder', () => {
        put('units/zz.conf', '');
        const r = spawnSync('bash', [path.join(ROOT, 'scripts/release-watchpost.sh')], { env: { ...env, WATCHPOST_RELEASE_RESTART: '', WATCHPOST_LIVE_RESTART: '' }, encoding: 'utf8' });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('no longer runs from this folder');
    });
});
