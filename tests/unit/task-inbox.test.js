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
