import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const shadow = require('../../modules/factory/shadow.js');
const watch = require('../../modules/factory/watch.js');
const ledger = require('../../modules/factory/ledger.js');

// Work nobody registered, from anywhere (Noam 09.12.2026): every branch is watched, unregistered commits go to the
// hub as "seen" work, and what is live must be accounted for by a task or a release. Read-only toward the repo.
let root, repo, store;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const commit = (msg, file = 'a.txt') => {
    fs.appendFileSync(path.join(repo, file), `${msg}\n`);
    git('add', '-A');
    execFileSync('git', ['-c', 'user.name=Dot', '-c', 'user.email=d@d', 'commit', '-qm', msg], { cwd: repo });
    return git('rev-parse', 'HEAD');
};
const realState = () => [git('for-each-ref'), git('status', '--porcelain'), git('rev-parse', 'HEAD')].join('\n');
const hub = (answer = (body, n) => ({ status: 201, json: { id: `REQ-${n}`, status: 'seen' } })) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, auth: init.headers.Authorization, body });
        const a = answer(body, calls.length);
        if (a instanceof Error) throw a;
        return { ok: a.status < 300, status: a.status, json: async () => a.json };
    };
    return { calls, post: { url: 'https://hub.test/watchpost/', key: 'k', fetchImpl } };
};
const lines = [];
const tell = (st, kind, project, line) => { lines.push({ kind, project, line }); return true; };

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-watch-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    commit('start');
    store = new Store(path.join(root, 'home'));
    shadow.ensure(store);
    lines.length = 0;
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('commit catcher', () => {
    it('finds unregistered work on any branch, sends it to the hub once and queues it for shadow, without touching the repo', async () => {
        const p = { repo };
        expect(watch.catchCommits(store, 'demo', p)).toEqual({ new: 0, unregistered: 0 });     // first look: tips only
        commit('TASK-7: registered work on main');
        git('checkout', '-q', '-b', 'phone-fix');
        const stray = commit('quick fix from the phone');
        commit('REQ-12 follow-up');
        git('checkout', '-q', 'main');
        git('checkout', '-q', '-b', 'BUG-4-branch');
        commit('work on a branch named after its task');
        git('checkout', '-q', 'main');
        const before = realState();
        expect(watch.catchCommits(store, 'demo', p)).toEqual({ new: 4, unregistered: 1 });
        expect(realState()).toBe(before);
        // Seen and sent to the hub, but only the project's line joins the shadow queue (12.12.2026: 415 Desk items from
        // every branch); a branch is replayed once it lands on the line.
        expect(store.db.prepare("SELECT sha, task FROM shadow_tasks WHERE project='demo'").all()).toEqual([]);
        const onLine = commit('quick fix straight on main');
        expect(watch.catchCommits(store, 'demo', p)).toEqual({ new: 1, unregistered: 1 });
        expect(store.db.prepare("SELECT sha FROM shadow_tasks WHERE project='demo'").all()).toEqual([{ sha: onLine }]);
        store.db.prepare("DELETE FROM seen_commits WHERE sha=?").run(onLine);   // the rest of this test is about the branch commit

        const h = hub();
        expect(await watch.postSeen(store, h.post)).toEqual({ sent: 1, failed: 0 });
        expect(h.calls).toEqual([{ url: 'https://hub.test/watchpost/api/factory/inbox', auth: 'Bearer k',
            body: { project: 'demo', doing: 'seen', sha: stray, branch: 'phone-fix', words: expect.stringContaining('quick fix from the phone') } }]);
        expect(h.calls[0].body.sha).toMatch(/^[0-9a-f]{40}$/);
        // Nothing new: nothing sent again.
        expect(watch.catchCommits(store, 'demo', p)).toEqual({ new: 0, unregistered: 0 });
        expect(await watch.postSeen(store, h.post)).toEqual({ sent: 0, failed: 0 });
        expect(watch.report(store, 'demo').unregistered).toMatchObject({ seen: 1, on_hub: 1, waiting: 0, recent: [{ sha: stray, req: 'REQ-1', branch: 'phone-fix' }] });
    });

    it('a commit that landed on the remote line is on the line, even when the local branch of that name is behind', () => {
        // 12.12.2026: the Desk's local main stood 216 commits behind origin/main, and 115 commits on origin/main were
        // taken for branch work and pruned from the queue.
        const p = { repo };
        watch.catchCommits(store, 'demo', p);
        const landed = commit('merged on the server');
        git('update-ref', 'refs/remotes/origin/main', landed);
        git('reset', '-q', '--hard', 'HEAD~1');
        expect(watch.catchCommits(store, 'demo', p)).toEqual({ new: 1, unregistered: 1 });
        expect(store.db.prepare("SELECT sha FROM shadow_tasks WHERE project='demo'").all()).toEqual([{ sha: landed }]);
        expect(watch.onLine(repo, landed, 'main')).toBe(true);
    });

    it("uses the hub's own rule for a task id and skips merge commits", () => {
        for (const [msg, yes] of [['REQ-3 done', true], ['FEAT2-15 x', true], ['fix bug-3', false], ['A1-9', true], ['nothing', false]]) expect(watch.registered(msg, 'main')).toBe(yes);
        const p = { repo };
        watch.catchCommits(store, 'demo', p);
        git('checkout', '-q', '-b', 'side');
        commit('side work', 'b.txt');
        git('checkout', '-q', 'main');
        commit('main work');
        execFileSync('git', ['-c', 'user.name=Dot', '-c', 'user.email=d@d', 'merge', '-q', '--no-edit', 'side'], { cwd: repo });
        watch.catchCommits(store, 'demo', p);
        expect(store.db.prepare('SELECT message FROM seen_commits ORDER BY message').all().map(r => r.message)).toEqual(['main work', 'side work']);
    });

    it('a duplicate from the hub counts as registered; a hub that is down is tried again next pass', async () => {
        const p = { repo };
        watch.catchCommits(store, 'demo', p);
        commit('one'); commit('two');
        watch.catchCommits(store, 'demo', p);
        const down = hub(() => new Error('connect ECONNREFUSED'));
        expect(await watch.postSeen(store, down.post)).toEqual({ sent: 0, failed: 1 });   // stops at the first: one try a pass
        const u = watch.report(store, 'demo').unregistered;
        expect(u).toMatchObject({ waiting: 2, on_hub: 0 });
        expect(u.recent.filter(r => /unreachable/.test(r.error))).toHaveLength(1);
        const dup = hub(() => ({ status: 200, json: { id: 'REQ-40', status: 'seen', duplicate: true } }));
        expect(await watch.postSeen(store, dup.post)).toEqual({ sent: 2, failed: 0 });
        expect(watch.report(store, 'demo').unregistered).toMatchObject({ on_hub: 2, waiting: 0 });
        expect(await watch.postSeen(store, {})).toEqual({ sent: 0, failed: 0 });
    });
});

describe('live watchdog', () => {
    it('one line per live commit the release ledger does not know; never changes anything', () => {
        const releases = path.join(root, 'releases'); fs.mkdirSync(releases);
        const receipts = path.join(root, 'receipts'); fs.mkdirSync(receipts);
        const current = path.join(root, 'current');
        const p = { repo, live: { pointer: current, receipts } };
        const stray = commit('DESK-9 hot fix straight to live');   // a task id is not a release
        fs.mkdirSync(path.join(releases, stray.slice(0, 7)));
        fs.symlinkSync(`releases/${stray.slice(0, 7)}`, current);
        const before = realState();
        expect(watch.watchLive(store, 'desk', p, { tell })).toMatchObject({ sha: stray, accounted: false });
        expect(watch.watchLive(store, 'desk', p, { tell })).toMatchObject({ sha: stray, accounted: false });
        expect(lines).toEqual([{ kind: `live:${stray}`, project: 'desk', line: expect.stringContaining(stray.slice(0, 7)) }]);
        expect(realState()).toBe(before);
        expect(fs.readlinkSync(current)).toBe(`releases/${stray.slice(0, 7)}`);

        // Recorded after the fact: accounted for from the next pass, with no second line.
        ledger.record(store, { project: 'desk', sha: stray, how: 'desk release.sh (recorded after the fact)', who: 'claude session' });
        expect(watch.watchLive(store, 'desk', p, { tell })).toMatchObject({ accounted: true, why: expect.stringContaining('recorded after the fact') });

        // A checked release (a receipt) is in the ledger.
        const checked = commit('checked release');
        fs.writeFileSync(path.join(receipts, `${checked}.json`), JSON.stringify({ commit: checked, at: 1796663353, by: 'scripts/check_list.sh' }));
        fs.rmSync(current); fs.symlinkSync(`releases/${checked.slice(0, 7)}`, current);
        expect(watch.watchLive(store, 'desk', p, { tell })).toMatchObject({ accounted: true, why: expect.stringContaining('receipt') });
        expect(lines).toHaveLength(1);
        expect(watch.report(store, 'desk').live).toMatchObject({ sha: checked, accounted: true, unaccounted_ever: 0 });
    });

    it("reads the Desk's release folders, release-watchpost.sh's record and the factory step's log into the ledger", () => {
        const releases = path.join(root, 'releases'); fs.mkdirSync(releases);
        const released = path.join(root, 'released');
        const a = commit('released by the Desk release.sh');
        fs.mkdirSync(path.join(releases, a.slice(0, 7)));
        const b = commit('released by the script');
        fs.writeFileSync(released, `${b} 2026-12-09T10:00:00+02:00 release-watchpost.sh_(hand) claude code agent\n`);
        const c = commit('released by the factory step');
        fs.writeFileSync(path.join(repo, '.git', 'factory-releases'), `${b} ${c} 2026-12-09T11:00:00+02:00 released\n`);
        const p = { repo, live: { checkout: true, releases, releasesHow: 'desk release.sh', released: [released, '{gitdir}/factory-releases'] } };
        expect(ledger.sync(store, 'demo', p)).toEqual({ added: 3 });
        expect(ledger.sync(store, 'demo', p)).toEqual({ added: 0 });
        expect(ledger.known(store, 'demo', a)).toMatchObject({ how: 'desk release.sh' });
        expect(ledger.known(store, 'demo', b)).toMatchObject({ how: 'release-watchpost.sh_(hand)', who: 'claude code agent' });
        expect(ledger.known(store, 'demo', c)).toMatchObject({ how: 'factory release step', who: 'factory' });
        expect(watch.watchLive(store, 'demo', p, { tell })).toMatchObject({ sha: c, accounted: true });
        const d = commit('saved, never released');
        expect(watch.watchLive(store, 'demo', p, { tell })).toMatchObject({ sha: d, accounted: false });
        expect(lines.map(l => l.kind)).toEqual([`live:${d}`]);
        expect(ledger.report(store, 'demo')).toMatchObject({ releases: 3, last: { sha: a, how: 'desk release.sh' } });   // the newest by time
    });

    it('a checkout service runs the commit its folder held when the service last started', () => {
        const a = commit('running');
        execFileSync('sleep', ['1.1']);
        const b = commit('saved after the restart');
        const p = { repo, live: { checkout: true, service: 'demo.service' } };
        // Started just before b was saved, read from the record itself: a clock guess (now - 1050 ms) failed under the
        // load of the full release checks (9.12.2026), when saving b took longer than that.
        const savedB = execFileSync('git', ['log', '-g', '-1', '--format=%gd', '--date=iso-strict', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim().match(/\{(.+)\}/)[1];
        expect(watch.liveSha(p, { startedAt: () => new Date(Date.parse(savedB) - 1).toISOString() }).sha).toBe(a);
        // Started after b was saved, also from b's record: a clock reading taken before b (now + 2 s) failed when the
        // machine was slow enough that b was stamped after it (13.12.2026, TASK-1849).
        const later = new Date(Date.parse(savedB) + 1000).toISOString();
        expect(watch.liveSha(p, { startedAt: () => later }).sha).toBe(b);
        expect(watch.liveSha(p, { startedAt: () => null }).sha).toBe(b);
    });

    it('the watch pass covers every followed project, leaves out projects on off, and shows in shadow-report', async () => {
        fs.writeFileSync(path.join(store.home, 'shadow.json'), JSON.stringify({ projects: {
            demo: { repo, checks: ['true'], live: { checkout: true } }, gone: { repo: path.join(root, 'nope'), checks: ['true'] },
            quiet: { repo, checks: ['true'], live: { checkout: true } } } }));
        const modeImpl = { readMode: async p => ({ project: p, mode: p === 'quiet' ? 'off' : 'shadow' }) };
        const h = hub();
        const first = await shadow.watchPass(store, { modeImpl, notify: 'cat >/dev/null', post: h.post });
        expect(Object.keys(first.commits)).toEqual(['demo', 'gone']);
        expect(first.commits.gone).toEqual({ skipped: 'missing folder' });
        commit('from another machine');
        const second = await shadow.watchPass(store, { modeImpl, notify: 'cat >/dev/null', post: h.post });
        expect(second.commits.demo).toEqual({ new: 1, unregistered: 1 });
        expect(second.hub).toEqual({ sent: 1, failed: 0 });
        expect(store.db.prepare("SELECT COUNT(*) n FROM shadow_lines WHERE kind LIKE 'live:%' AND told_at IS NOT NULL").get().n).toBe(2);
        const r = shadow.report(store, 'demo');
        expect(r.unregistered).toMatchObject({ seen: 1, on_hub: 1 });
        expect(r.live).toMatchObject({ accounted: false, unaccounted_ever: 2 });
    });
});
