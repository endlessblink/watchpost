// The Assembly Line's release of the hub (deploy/line) and the server half it runs (deploy/vps/deploy.sh), against a fake
// server: ssh runs the command here, and systemctl, curl and friends are stand-ins on PATH. No network, no real server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
let T, repo, env, first;
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const read = (f) => fs.readFileSync(path.join(T, f), 'utf8');
const put = (f, text, mode) => { const p = path.join(T, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); if (mode) fs.chmodSync(p, mode); };

const UNITS = ['watchpost-hub.service', 'watchpost-hub-check.service', 'watchpost-hub-check.timer', 'watchpost-hub-backup.service', 'watchpost-hub-backup.timer', 'watchpost-hub-health.service', 'watchpost-hub-health.timer', 'watchpost-hub-weekly-scan.service', 'watchpost-hub-weekly-scan.timer', 'watchpost-github-watch.service', 'watchpost-github-watch.timer'];
function commit(name) {
    for (const u of UNITS) put(`repo/deploy/vps/${u}`, `# ${u} of ${name}\n`);
    fs.copyFileSync(path.join(ROOT, 'deploy/vps/deploy.sh'), path.join(repo, 'deploy/vps/deploy.sh'));
    // the backup each version brings: logs itself, and fails when the test says so (the real one: hub-backup.test.js)
    put('repo/deploy/vps/backup.sh', `#!/bin/sh\n[ ! -e ${T}/no-backup ] && echo "backup of ${name} @$(cat ${T}/srv/current/version)" >> ${T}/calls\n`);
    put('repo/version', name);
    git('add', '-A'); git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
}

beforeEach(() => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-line-')); repo = path.join(T, 'repo');
    fs.mkdirSync(repo); git('init', '-q', '-b', 'main');
    first = commit('one');
    // the server as it is before: release one live, its units installed
    const live = path.join(T, 'srv/releases', first.slice(0, 12));
    fs.mkdirSync(path.dirname(live), { recursive: true });
    execFileSync('git', ['clone', '-q', repo, live]);
    fs.symlinkSync(live, path.join(T, 'srv/current'));
    for (const u of UNITS) put(`units/${u}`, `# ${u} of one\n`);
    put('sick', ''); put('broken', ''); put('calls', ''); put('state/factory/x', '');
    // ssh <options> host cmd...: run it here, with the server's paths turned into the test's
    put('bin/ssh', `#!/bin/bash
while [ "$1" != srv ]; do shift; done; shift
fix() { sed -e "s#/etc/systemd/system/#${T}/units/#g" -e "s#/proc/[^ ]*/cwd#${T}/srv/current#g"; }
if [ "$1" = bash ]; then fix | sed 's#readlink "[^"]*"#readlink "${T}/srv/current"#; s#^cwd=.*#cwd=$(readlink -f ${T}/srv/current)#' | bash -s; else exec bash -c "$*"; fi
`, 0o755);
    // the hub: its answers depend on the version that is live. broken: "<version> <part of an address>" fails there
    put('bin/curl', `#!/bin/bash
v=$(cat ${T}/srv/current/version); grep -qx "$v" ${T}/sick && exit 22
while read -r w a; do if [ "$w" = "$v" ] && [ -n "$a" ]; then case "$*" in *"$a"*) exit 22;; esac; fi; done < ${T}/broken
case "$*" in *enriched*) echo '[{"name":"termfleet"},{"name":"a b"},{"name":"empty"}]';; *project=empty*) echo '{"tasks":[]}';; */api/tasks/list*) echo '{"tasks":[{"id":"T-1"}]}';; *) echo '<nav class="rail">';; esac
`, 0o755);
    put('bin/systemctl', `#!/bin/bash
echo "$* @$(cat ${T}/srv/current/version)" >> ${T}/calls
case "$*" in *MainPID*) echo 4242;; esac
`, 0o755);
    put('bin/npm', `#!/bin/bash\n[ ! -e ${T}/during ] || . ${T}/during\n`, 0o755);   // during: somebody edits while it installs
    for (const n of ['chown', 'journalctl', 'sleep']) put(`bin/${n}`, '#!/bin/bash\nexit 0\n', 0o755);
    put('srv/node/bin/node', `#!/bin/bash
case "$1" in -v) echo v24.0.0;; -e) exec ${process.execPath} "$@";; *) [ ! -e ${T}/red ];; esac
`, 0o755);
    env = { ...process.env, PATH: `${T}/bin:${process.env.PATH}`, WATCHPOST_ROOT_DIR: `${T}/srv`, WATCHPOST_STATE_DIR: `${T}/state`, WATCHPOST_ETC_DIR: `${T}/etc`,
        WATCHPOST_UNITS_DIR: `${T}/units`, WATCHPOST_REPO: repo, WATCHPOST_RUN_BASE: T, WATCHPOST_WAIT_TRIES: '3000', WATCHPOST_WAIT_SECONDS: '0' };
    execFileSync('git', ['-C', repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const release = (sha, ...args) => {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy/line/watchpost.sh'), '--host', 'srv', ...args], { cwd: repo, env: { ...env, PC_CI_SHA: sha }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
};
const live = () => read('srv/current/version');

describe('hub release through the line', () => {
    it('puts the exact commit live, with its units, after a backup of the old one', () => {
        const two = commit('two');
        const r = release(two);
        expect(r.out).toContain(`release: live is ${two}`);
        expect(r.code).toBe(0);
        expect(live()).toBe('two');
        expect(read('units/watchpost-hub.service')).toContain('of two');
        const calls = read('calls');
        // the new version's own backup, so what it adds is copied before its first release
        expect(calls).toContain('backup of two @one');
        expect(calls.indexOf('backup of two')).toBeLessThan(calls.indexOf('restart watchpost-hub'));
        expect(r.out).toContain('boards and screens that worked still work');
        for (const t of ['health', 'weekly-scan']) expect(calls).toMatch(new RegExp(`start .*watchpost-hub-${t}\\.timer`));
    });

    it('goes back, with the old units, when the new version is not healthy', () => {
        const two = commit('two'); put('sick', 'two\n');
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('healthy');
        expect(r.out).toContain('went back to');
        expect(live()).toBe('one');
        expect(read('units/watchpost-hub.service')).toContain('of one');
    });

    // 24.12.2026: TermFleet's board loaded on the server's version and answered 503 on the next one; every other check passed.
    it.each([['a board', '/api/tasks/list?project=termfleet'], ['a board with a space in its name', '/api/tasks/list?project=a%20b'],
        ['a screen', '/kanban/index.html'], ['the cloud agents\' door', '/api/board/how']])('goes back when %s that worked stops loading, and names it', (_what, address) => {
        const two = commit('two'); put('broken', `two ${address}\n`);
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain(`worked before the switch and not now:\n${address}`);
        expect(r.out).toMatch(/went back to .*, healthy/);
        expect(live()).toBe('one');
        expect(read('units/watchpost-hub.service')).toContain('of one');
    });

    it('a board that already failed before the switch does not hold a release back', () => {
        const two = commit('two'); put('broken', 'one /api/tasks/list?project=termfleet\ntwo /api/tasks/list?project=termfleet\n');
        expect(release(two).code).toBe(0);
        expect(live()).toBe('two');
    });

    it('a live version whose projects list is broken can still be repaired', () => {
        const two = commit('two'); put('broken', 'one /api/projects/enriched\n');
        expect(release(two).code).toBe(0);
        expect(live()).toBe('two');
    });

    it('changes nothing when the tests on the server fail, or the backup does', () => {
        const two = commit('two');
        put('red', ''); expect(release(two).code).toBe(1);
        fs.rmSync(path.join(T, 'red')); put('no-backup', '');
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('backup before the switch failed');
        expect(live()).toBe('one');
        expect(read('units/watchpost-hub.service')).toContain('of one');
        expect(read('calls')).not.toContain('restart');
    });

    it('refuses hand-edited code on the server, and names the file', () => {
        const two = commit('two');
        fs.appendFileSync(path.join(T, 'srv/current/version'), ' edited');
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('REFUSED'); expect(r.out).toContain('version');
        expect(read('calls')).not.toContain('restart');
    });

    it('refuses units edited on the server', () => {
        const two = commit('two');
        put('units/watchpost-hub.service', '# by hand\n');
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('watchpost-hub.service');
    });

    it.each([['a new file', 'extra.js'], ['a new file git is told to ignore', 'local/extra.js']])('refuses %s only the server has', (_what, file) => {
        put('repo/.gitignore', 'local/\nnode_modules/\n'); const two = commit('two');
        put('srv/current/.git/info/exclude', 'local/\nnode_modules/\n');
        put(`srv/current/${file}`, 'mine'); put('srv/current/node_modules/x', '');
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('REFUSED'); expect(r.out).toContain(file.split('/')[0]);
        expect(live()).toBe('one');
    });

    it('refuses to go back: the server runs a commit this one does not contain', () => {
        expect(release(commit('two')).code).toBe(0);
        git('reset', '-q', '--hard', first);
        const r = release(commit('three'));
        expect(r.code).toBe(1);
        expect(r.out).toContain('is not part of');
        expect(live()).toBe('two');
    });

    it.each([['the live code', 'srv/current/version'], ['a new file', 'srv/current/extra.js'], ['a unit', 'units/watchpost-hub.service']])('stops before the switch when somebody edits %s while it installs', (_what, file) => {
        const two = commit('two'); put('during', `echo BY_HAND >> ${T}/${file}\n`);
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('changed since the checks');
        expect(read(file)).toContain('BY_HAND');
        expect(live()).toContain('one');
        expect(read('calls')).not.toContain('restart');
    });

    it('stops before the switch when another version went live meanwhile', () => {
        const two = commit('two'); const other = commit('other');
        const dir = path.join(T, 'srv/releases/other'); execFileSync('git', ['clone', '-q', repo, dir]);
        execFileSync('git', ['-C', dir, 'checkout', '-q', other]); git('checkout', '-q', two);
        put('during', `ln -sfn ${dir} ${T}/srv/current\n`);
        const r = release(two);
        expect(r.code).toBe(1);
        expect(r.out).toContain('changed since the checks');
        expect(live()).toBe('other');
    });

    it('--check only reads', () => {
        const two = commit('two');
        const r = release(two, '--check');
        expect(r.code).toBe(0);
        expect(r.out).toContain('may go out');
        expect(live()).toBe('one');
        expect(read('calls')).not.toMatch(/restart|start /);
    });

    it('--only says "not now" (75) to every commit but the approved one, before touching the server', () => {
        const two = commit('two');
        const r = release(two, '--only', first);
        expect(r.code).toBe(75);
        expect(r.out).toContain('not now: only');
        expect(read('calls')).toBe('');
        expect(release(two, '--only', two).code).toBe(0);
        expect(live()).toBe('two');
    });

    it('releases only the commit that is checked out', () => {
        commit('two');
        expect(release(first).code).toBe(2);
    });
});

// deploy/vps/deploy.sh run by hand on the server, as deploy/vps/README.md describes it: it may only add to what is live.
describe('hub release by hand', () => {
    const byHand = (...args) => {
        const r = spawnSync('bash', [path.join(ROOT, 'deploy/vps/deploy.sh'), ...args], { cwd: T, env, encoding: 'utf8' });
        return { code: r.status, out: r.stdout + r.stderr };
    };
    const refused = (r, why) => {
        expect(r.out).toContain(why); expect(r.out).toContain('Assembly Line');
        expect(r.code).toBe(1);
        expect(live()).toBe('one');
        expect(read('calls')).toBe('');   // no backup, no restart
        expect(fs.readdirSync(path.join(T, 'srv/releases'))).toEqual([first.slice(0, 12)]);
    };

    it('goes out when everything live is in it', () => {
        commit('two');
        const r = byHand('main');
        expect(r.code, r.out).toBe(0);
        expect(live()).toBe('two');
    });

    it('refuses a version without the live commit', () => {
        git('checkout', '-q', '--orphan', 'old'); commit('two');
        refused(byHand('old'), `live ${first.slice(0, 8)} is not part of`);
    });

    it('refuses when it cannot tell what is live, or the version cannot be fetched', () => {
        commit('two');
        refused(byHand('no-such-branch'), 'could not be fetched');
        fs.rmSync(path.join(T, 'srv/releases', first.slice(0, 12), '.git'), { recursive: true });
        refused(byHand('main'), 'does not say which commit is live');
    });

    it('refuses when the live folder or its units were edited by hand, before it installs anything', () => {
        commit('two');
        put('units/watchpost-hub.service', 'BY_HAND\n');
        refused(byHand('main'), 'watchpost-hub.service');
    });

    it('--rollback and the same version again are never stopped by this', () => {
        commit('two');
        expect(byHand('main').code).toBe(0);
        expect(byHand('main').code).toBe(0);
        fs.rmSync(path.join(T, 'srv/releases', git('rev-parse', '--short=12', 'HEAD'), '.git'), { recursive: true });
        const r = byHand('--rollback');
        expect(r.code, r.out).toBe(0);
        expect(live()).toBe('one');
    });
});
