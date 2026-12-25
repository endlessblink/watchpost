import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { Inbox } = require('../../modules/factory/inbox.js');
const { watchOnce, registered } = require('../../modules/factory/github-watch.js');

let root, store;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ghw-')); store = new Store(root); });
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const sha = c => c.repeat(40);
const commit = (s, message, parents = 1) => ({ sha: s, commit: { message }, parents: Array(parents).fill({}) });
function fakeGitHub(world) {
    const seen = [];
    const fetchImpl = async (url, { headers }) => {
        const route = url.replace('https://api.github.com', '');
        seen.push({ route, headers });
        const reply = (status, body, extra = {}) => ({ status, ok: status < 300, headers: new Map(Object.entries({ 'x-ratelimit-remaining': '50', ...extra })), json: async () => body });
        if (route.startsWith('/users/endlessblink/repos')) return reply(200, world.repos);
        const m = route.match(/^\/repos\/([^/]+\/[^/]+)\/(branches|commits)/);
        if (m && m[2] === 'branches') {
            const etag = `"${JSON.stringify(world.branches[m[1]])}"`;
            if (headers['If-None-Match'] === etag) return reply(304, null);
            return reply(200, world.branches[m[1]], { etag });
        }
        if (m) { const b = new URL(url).searchParams.get('sha'); return reply(200, world.commits[`${m[1]}#${b}`] || []); }
        return reply(404, {});
    };
    fetchImpl.seen = seen;
    return fetchImpl;
}

describe('github watch', () => {
    it('knows a commit that names a task', () => {
        expect(registered('Fix login (REQ-12)')).toBe(true);
        expect(registered('T-142: vault notes')).toBe(true);
        expect(registered('fix typo')).toBe(false);
    });

    it('records each unregistered commit once, skips tasks and merges, and asks GitHub nothing when nothing moved', async () => {
        const world = {
            repos: [{ name: 'desk', full_name: 'endlessblink/desk', owner: { login: 'endlessblink' } },
                    { name: 'old', full_name: 'endlessblink/old', owner: { login: 'endlessblink' }, archived: true }],
            branches: { 'endlessblink/desk': [{ name: 'main', commit: { sha: sha('c') } }] },
            commits: { 'endlessblink/desk#main': [commit(sha('c'), 'Merge branch x', 2), commit(sha('b'), 'Fix login\n\nmore'), commit(sha('a'), 'T-7 vault')] },
        };
        const state = {}, config = { owners: ['endlessblink'] };
        const fetchImpl = fakeGitHub(world);
        const first = await watchOnce({ store, config, state, fetchImpl });
        expect(first).toMatchObject({ repos: 1, seen: 1, skipped: 2, errors: [] });
        const rows = new Inbox(store).list({ status: 'seen' });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ project: 'desk', words: 'Fix login', sha: sha('b'), branch: 'main', agent: 'github-watch' });

        const again = await watchOnce({ store, config, state, fetchImpl });
        expect(again.seen).toBe(0);
        expect(fetchImpl.seen.filter(s => s.route.includes('/commits')).length).toBe(1);   // branches answered 304

        world.branches['endlessblink/desk'] = [{ name: 'main', commit: { sha: sha('e') } }, { name: 'feat', commit: { sha: sha('b') } }];
        world.commits['endlessblink/desk#main'] = [commit(sha('e'), 'Add dark mode'), commit(sha('d'), 'Tweak'), commit(sha('c'), 'Merge', 2), commit(sha('b'), 'Fix login')];
        world.commits['endlessblink/desk#feat'] = [commit(sha('b'), 'Fix login')];
        const third = await watchOnce({ store, config, state, fetchImpl });
        expect(third.seen).toBe(2);   // e and d; b is already known on any branch
        expect(new Inbox(store).list({ status: 'seen' }).map(r => r.sha).sort()).toEqual([sha('b'), sha('d'), sha('e')]);
    });

    it('comes back for the branches it did not reach when GitHub cut it off', async () => {
        const world = {
            repos: [],
            branches: { 'endlessblink/w': [{ name: 'main', commit: { sha: sha('a') } }, { name: 'feat', commit: { sha: sha('b') } }] },
            commits: { 'endlessblink/w#main': [commit(sha('a'), 'One')], 'endlessblink/w#feat': [commit(sha('b'), 'Two')] },
        };
        const state = {}, config = { repos: [{ repo: 'endlessblink/w' }] };
        const github = fakeGitHub(world);
        const cutOff = async (url, o) => (url.includes('sha=feat')
            ? { status: 403, ok: false, headers: new Map([['x-ratelimit-remaining', '0']]), json: async () => ({}) } : github(url, o));
        const first = await watchOnce({ store, config, state, fetchImpl: cutOff });
        expect(first.errors[0]).toMatch(/allowance used up/);
        expect(first.seen).toBe(1);

        const next = await watchOnce({ store, config, state, fetchImpl: github });
        expect(next.seen).toBe(1);
        expect(new Inbox(store).list({ status: 'seen' }).map(r => r.sha).sort()).toEqual([sha('a'), sha('b')]);

        // Everything was reached now, so the next look is the cheap "unchanged" one again.
        const quiet = fakeGitHub(world);
        await watchOnce({ store, config, state, fetchImpl: quiet });
        expect(quiet.seen).toHaveLength(1);
    });

    it('looks only at the last week the first time it meets a branch', async () => {
        const world = { repos: [], branches: { 'endlessblink/w': [{ name: 'main', commit: { sha: sha('a') } }] }, commits: {} };
        const fetchImpl = fakeGitHub(world);
        await watchOnce({ store, config: { repos: [{ project: 'watchpost', repo: 'endlessblink/w' }] }, state: {}, fetchImpl, now: Date.parse('2026-12-09T10:00:00Z') });
        const c = fetchImpl.seen.find(s => s.route.includes('/commits'));
        expect(new URL('https://x' + c.route).searchParams.get('since')).toBe('2026-12-02T10:00:00.000Z');
    });
});
