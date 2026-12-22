import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const inbox = require('../../lib/task-inbox');

const v = (key, when, status, ref = 'refs/remotes/origin/main') => ({ key, when, ref, file: `${key}.json`, item: { key, title: key, status } });

describe('pickToApply', () => {
    it('sends the newest version of each key across branches', () => {
        const out = inbox.pickToApply([v('a', 10, 'todo', 'old'), v('a', 20, 'done', 'new'), v('b', 5, 'todo')], {});
        expect(out.map(x => [x.key, x.item.status])).toEqual([['a', 'done'], ['b', 'todo']]);
    });

    it('never lets a stale copy bring back an older status, also after the newer file was cleaned away', () => {
        const state = { a: { when: 20, sig: inbox.sigOf({ title: 'a', status: 'done' }) } };
        // the done file was removed from main; only an old branch still has the in-progress copy
        expect(inbox.pickToApply([v('a', 10, 'in-progress', 'old-branch')], state)).toEqual([]);
    });

    it('a version applied before 13.12 (4-field signature) is not sent again', () => {
        const state = { a: { when: 20, sig: JSON.stringify(['a', 'in-progress', undefined, undefined]) } };
        expect(inbox.pickToApply([v('a', 20, 'in-progress')], state)).toEqual([]);
    });

    it('the agent name is part of a version: a new holder in the same commit time is sent', () => {
        const state = { a: { when: 20, sig: inbox.sigOf({ title: 'a', status: 'in-progress' }) } };
        const named = { ...v('a', 20, 'in-progress'), item: { key: 'a', title: 'a', status: 'in-progress', agent: 'thread x' } };
        expect(inbox.pickToApply([named], state)).toHaveLength(1);
    });

    it('skips what was already applied and sends a real change', () => {
        const state = { a: { when: 20, sig: inbox.sigOf({ title: 'a', status: 'todo' }) } };
        expect(inbox.pickToApply([v('a', 20, 'todo')], state)).toEqual([]);
        expect(inbox.pickToApply([v('a', 30, 'done')], state).map(x => x.item.status)).toEqual(['done']);
    });

    it('a missing file changes nothing (no version, nothing sent)', () => {
        expect(inbox.pickToApply([], { a: { when: 20, sig: 'x' } })).toEqual([]);
    });
});

describe('cleanupCandidates', () => {
    it('removes only files whose task Watchpost reports done and that were applied', () => {
        const files = [v('done-one', 1, 'done'), v('open-one', 1, 'todo'), v('never-applied', 1, 'done'), v('unknown', 1, 'done')];
        const state = { 'done-one': { when: 1 }, 'open-one': { when: 1 }, unknown: { when: 1 } };
        const status = { 'done-one': 'done', 'open-one': 'in-progress', 'never-applied': 'done', unknown: null };
        expect(inbox.cleanupCandidates(files, state, k => status[k])).toEqual(['done-one.json']);
    });
});

describe('commitWithout', () => {
    it('builds a commit without the given inbox files and leaves the working copy alone', () => {
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-inbox-test-'));
        const g = a => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
        g(['init', '-q', '-b', 'main']);
        g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']);
        fs.mkdirSync(path.join(repo, inbox.DIR));
        for (const k of ['a', 'b']) fs.writeFileSync(path.join(repo, inbox.DIR, `${k}.json`), JSON.stringify({ key: k }));
        fs.writeFileSync(path.join(repo, 'code.txt'), 'x');
        g(['add', '.']); g(['commit', '-q', '-m', 'init']);
        const base = g(['rev-parse', 'HEAD']).trim();
        const git = inbox.gitRunner(repo);
        const c = inbox.commitWithout(git, base, ['a.json'], 'clean');
        expect(g(['ls-tree', '-r', '--name-only', c]).split('\n').filter(Boolean).sort()).toEqual([`${inbox.DIR}/b.json`, 'code.txt']);
        expect(g(['rev-parse', `${c}^`]).trim()).toBe(base);
        expect(fs.existsSync(path.join(repo, inbox.DIR, 'a.json'))).toBe(true); // working copy untouched
        expect(g(['status', '--porcelain'])).toBe('');
        expect(inbox.collect(git, [c]).map(x => x.key)).toEqual(['b']);
    });
});

describe('collect', () => {
    function repoWith(branches) { // [[branch, from, { file: content }, time]]
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-inbox-test-'));
        const g = (a, env) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });
        g(['init', '-q', '-b', 'main']);
        g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']);
        g(['commit', '-q', '--allow-empty', '-m', 'init']);
        for (const [branch, from, files, time] of branches) {
            g(['checkout', '-q', ...(from ? ['-b', branch, from] : [branch])]);
            for (const [f, content] of Object.entries(files)) {
                const file = path.join(repo, inbox.DIR, f);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
            }
            g(['add', '-A']);
            g(['commit', '-q', '--allow-empty', '-m', branch], { GIT_COMMITTER_DATE: `${time} +0000` });
        }
        const refs = g(['for-each-ref', '--format=%(refname)', 'refs/heads']).split('\n').filter(Boolean);
        return { repo, g, refs };
    }

    it('gives each branch its own version, with the commit time of that content', () => {
        const { repo, refs } = repoWith([
            ['main', null, { 'a.json': { key: 'a', title: 'א', status: 'todo' } }, 1700000000],
            ['old', 'main', {}, 1700000900],
            ['new', 'main', { 'a.json': { key: 'a', title: 'א', status: 'done' }, 'bad.json': '{' }, 1700000500],
            ['empty', 'main~1', {}, 1700000100],
        ]);
        const got = inbox.collect(inbox.gitRunner(repo), refs);
        expect(got.map(x => [x.ref.slice(11), x.key, x.item && x.item.status, x.when, !!x.unreadable])).toEqual([
            ['main', 'a', 'todo', 1700000000, false],
            ['new', 'a', 'done', 1700000500, false],
            ['new', 'bad', null, 0, true],
            ['old', 'a', 'todo', 1700000000, false],
        ]);
        expect(inbox.pickToApply(got, {}).map(x => [x.item.title, x.item.status])).toEqual([['א', 'done']]);
    });

    it('content written only in a merge commit gets the time of the merge', () => {
        const { repo, g } = repoWith([
            ['main', null, { 'a.json': { key: 'a', status: 'todo' } }, 1700000000],
            ['side', 'main', { 'a.json': { key: 'a', status: 'review' } }, 1700000100],
            ['main', null, { 'a.json': { key: 'a', status: 'blocked' } }, 1700000200],
        ]);
        try { g(['merge', '-q', 'side']); } catch { /* the conflict is the point */ }
        fs.writeFileSync(path.join(repo, inbox.DIR, 'a.json'), JSON.stringify({ key: 'a', status: 'done' }));
        g(['add', '-A']); g(['commit', '-q', '-m', 'merge'], { GIT_COMMITTER_DATE: '1700000300 +0000' });
        expect(inbox.collect(inbox.gitRunner(repo), ['refs/heads/main']).map(x => [x.item.status, x.when])).toEqual([['done', 1700000300]]);
    });

    it('the number of git calls does not grow with branches x files (the Desk intake timed out on every run, 22.12)', () => {
        const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`t${i}.json`, { key: `t${i}`, status: 'todo' }]));
        const { repo, g } = repoWith([['main', null, files, 1700000000]]);
        for (let i = 0; i < 15; i++) g(['branch', `b${i}`]);
        const refs = g(['for-each-ref', '--format=%(refname)', 'refs/heads']).split('\n').filter(Boolean);
        const real = inbox.gitRunner(repo);
        let calls = 0;
        const got = inbox.collect((...a) => { calls++; return real(...a); }, refs);
        expect(got).toHaveLength(16 * 12);
        expect(calls).toBeLessThan(10);
    });
});
