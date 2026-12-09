import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { Inbox } = require('../../modules/factory/inbox.js');
const { floorData } = require('../../modules/factory/floor.js');

let root, store;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-floor-')); store = new Store(root); });
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('factory floor feed', () => {
    it('puts every registered request on its station and animates every task in build and marks whether its sign of life is fresh', () => {
        let t = Date.parse('2026-12-08T20:00:00Z');
        const inbox = new Inbox(store, { clock: () => t });
        const q = inbox.submit({ agent: 'claude-code', project: 'desk', words: 'Four swipeable screens on the phone. More detail.' });
        const w = inbox.submit({ agent: 'claude-code', project: 'desk', words: 'Fix the double message', doing: 'self', stall_minutes: 1440 });
        const old = inbox.submit({ agent: 'claude-code', project: 'watchpost', words: 'Turn on the runner', doing: 'self', stall_minutes: 1440 });
        const n = inbox.submit({ agent: 'claude-code', project: 'desk', words: 'Release the designs', doing: 'self' });
        inbox.finish(n.id, 'claude-code', { status: 'needs-noam', result: 'ok to release?', decision: { kind: 'release' } });
        const d = inbox.submit({ agent: 'claude-code', project: 'desk', words: 'Obsidian notes', doing: 'self' });
        inbox.finish(d.id, 'claude-code', { status: 'done', result: 'works' });
        t += 40 * 60000;
        inbox.heartbeat(w.id, 'claude-code', { note: 'checking' });
        const f = floorData(store, { now: t });
        expect(f).toMatchObject({ schema: 'factory-floor.v1', at: t });
        const by = Object.fromEntries(f.runs.filter(r => r.task).map(r => [r.task, r]));
        expect(by[q.id]).toMatchObject({ name: 'desk', station: 'inbox', motion: false, title: 'Four swipeable screens on the phone.' });
        expect(by[w.id]).toMatchObject({ station: 'build', motion: true, fresh: true, note: 'checking' });
        expect(by[old.id]).toMatchObject({ station: 'build', motion: true, fresh: false });
        expect(by[n.id]).toMatchObject({ station: 'waiting-approval' });
        expect(by[d.id]).toMatchObject({ station: 'published' });
        t += 2 * 86400000;
        const later = floorData(store, { now: t });
        expect(later.runs.some(r => r.task === d.id)).toBe(false);
    });

    it('is an empty floor, not an error, when nothing is registered', () => {
        expect(floorData(store).runs).toEqual([]);
    });
});

describe('unregistered work on the floor', () => {
    it('shows commits nobody registered for a week, with branch and commit', () => {
        let t = Date.parse('2026-12-09T10:00:00Z');
        const inbox = new Inbox(store, { clock: () => t });
        const s = inbox.submit({ agent: 'github-watch', project: 'desk', words: 'Fix login', doing: 'seen', sha: 'b'.repeat(40), branch: 'main' });
        const run = floorData(store, { now: t }).runs.find(r => r.task === s.id);
        expect(run).toMatchObject({ station: 'unregistered', motion: false, branch: 'main', sha: 'bbbbbbbbb', agent: 'github-watch' });
        t += 8 * 86400000;
        expect(floorData(store, { now: t }).runs.some(r => r.task === s.id)).toBe(false);
    });
});
