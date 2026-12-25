// A settings file that was there but could not be read was taken as empty, and the next save deleted everything in it:
// Assembly Line's switches, the task reminders, the agents' keys, the paired phones (found 25.12.2026).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const HALF = '{"projects":{"desk":{"on":true';
let dir, server;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-stores-')); });
afterEach(async () => { if (server) await new Promise(r => server.close(r)); server = null; fs.rmSync(dir, { recursive: true, force: true }); });
const serve = async mount => {
    const app = express(); mount(app);
    server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    return async (route, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
};
const half = name => { const file = path.join(dir, name); fs.writeFileSync(file, HALF); return file; };
const untouched = file => expect(fs.readFileSync(file, 'utf8')).toBe(HALF);

describe('a file that cannot be read is never saved over', () => {
    it('Assembly Line switches and suggestions', async () => {
        const file = half('assembly-line.json'), coverage = path.join(dir, 'coverage.json');
        fs.writeFileSync(coverage, JSON.stringify({ at: Date.now() / 1000, projects: [{ project: 'desk', repo: 'o/desk', root: '/p', gaps: [{ code: 'off', text: 'off' }] }] }));
        const added = [];
        const post = await serve(app => require('../../modules/assembly-line').mountAssemblyLineRoutes(app, { file, coverage, repoOf: () => 'o/desk',
            readProjects: () => ({ projects: [{ name: 'desk', root: '/p' }] }), who: () => 'noam', addTask: t => { added.push(t); return { id: 'T-1' }; } }));
        const answers = [await post('/api/assembly-line/projects/desk', { on: false }), await post('/api/assembly-line/suggestions/desk', { action: 'later' }),
            await post('/api/assembly-line/suggestions/desk', { action: 'add' })];
        for (const a of answers) expect(a).toMatchObject({ status: 500, body: { error: expect.stringContaining('nothing was saved') } });
        expect(added).toEqual([]);
        untouched(file);
    });
    it('task reminders', async () => {
        const file = half('task-reminders.json');
        const post = await serve(app => require('../../modules/task-reminders').mountTaskReminders(app, { env: { TERMFLEET_TASK_REMINDERS_FILE: file } }));
        expect((await post('/api/task-reminders', { project: 'desk', taskId: 'T-1', remindAt: '2026-12-26T08:00:00Z' })).status).toBe(500);
        untouched(file);
    });
    it('the factory\'s keys, the board door\'s keys and the paired phones', () => {
        const inbox = require('../../modules/factory/inbox'), door = require('../../modules/board-door');
        const { Devices } = require('../../plugins/mobile/devices');
        const files = ['inbox-keys.json', 'board-keys.json', 'devices.json'].map(half);
        expect(() => inbox.addKey(dir, { name: 'new' })).toThrow(/nothing was saved/);
        expect(() => inbox.removeKey(dir, 'old')).toThrow(/nothing was saved/);
        expect(() => door.addKey(dir, { project: 'desk' })).toThrow(/nothing was saved/);
        expect(() => door.removeKey(dir, 'desk')).toThrow(/nothing was saved/);
        expect(() => new Devices(dir).newCode()).toThrow(/nothing was saved/);
        files.forEach(untouched);
    });
    it('a missing or empty file still starts a new one', () => {
        const inbox = require('../../modules/factory/inbox');
        fs.writeFileSync(path.join(dir, 'inbox-keys.json'), '');
        const key = inbox.addKey(dir, { name: 'first' });
        inbox.addKey(dir, { name: 'second' });
        expect(inbox.whoIs(dir, key)).toMatchObject({ name: 'first' });
        expect(inbox.readKeys(dir).map(k => k.name)).toEqual(['first', 'second']);
    });
});
