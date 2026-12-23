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

const UNITS = ['watchpost-hub.service', 'watchpost-hub-check.service', 'watchpost-hub-check.timer', 'watchpost-hub-backup.service', 'watchpost-hub-backup.timer', 'watchpost-github-watch.service', 'watchpost-github-watch.timer'];
function commit(name) {
    for (const u of UNITS) put(`repo/deploy/vps/${u}`, `# ${u} of ${name}\n`);
    fs.copyFileSync(path.join(ROOT, 'deploy/vps/deploy.sh'), path.join(repo, 'deploy/vps/deploy.sh'));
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
    put('sick', ''); put('calls', ''); put('state/factory/x', '');
    // ssh <options> host cmd...: run it here, with the server's paths turned into the test's
    put('bin/ssh', `#!/bin/bash
while [ "$1" != srv ]; do shift; done; shift
fix() { sed -e "s#/etc/systemd/system/#${T}/units/#g" -e "s#/proc/[^ ]*/cwd#${T}/srv/current#g"; }
if [ "$1" = bash ]; then fix | sed 's#readlink "[^"]*"#readlink "${T}/srv/current"#; s#^cwd=.*#cwd=$(readlink -f ${T}/srv/current)#' | bash -s; else exec bash -c "$*"; fi
`, 0o755);
    // the hub: its answers depend on the version that is live
    put('bin/curl', `#!/bin/bash
v=$(cat ${T}/srv/current/version); grep -qx "$v" ${T}/sick && exit 22
case "$*" in *enriched*) echo '[1]';; *) echo '<nav class="rail">';; esac
`, 0o755);
    put('bin/systemctl', `#!/bin/bash
echo "$* @$(cat ${T}/srv/current/version)" >> ${T}/calls
case "$*" in *MainPID*) echo 4242;; "start watchpost-hub-backup.service") [ ! -e ${T}/no-backup ];; esac
`, 0o755);
    for (const n of ['chown', 'journalctl', 'npm', 'sleep']) put(`bin/${n}`, '#!/bin/bash\nexit 0\n', 0o755);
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
        expect(calls).toContain('start watchpost-hub-backup.service @one');
        expect(calls.indexOf('start watchpost-hub-backup.service')).toBeLessThan(calls.indexOf('restart watchpost-hub'));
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

    it('--check only reads', () => {
        const two = commit('two');
        const r = release(two, '--check');
        expect(r.code).toBe(0);
        expect(r.out).toContain('may go out');
        expect(live()).toBe('one');
        expect(read('calls')).not.toMatch(/restart|start /);
    });

    it('--only refuses every commit but the approved one, before touching the server', () => {
        const two = commit('two');
        const r = release(two, '--only', first);
        expect(r.code).toBe(1);
        expect(r.out).toContain('REFUSED: only');
        expect(read('calls')).toBe('');
        expect(release(two, '--only', two).code).toBe(0);
        expect(live()).toBe('two');
    });

    it('releases only the commit that is checked out', () => {
        commit('two');
        expect(release(first).code).toBe(2);
    });
});
