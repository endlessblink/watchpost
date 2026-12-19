import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createRequire } from 'module';
import { reminderKey, applyReminders, quickTimes, whenText } from '../../home/model.mjs';

const require = createRequire(import.meta.url);
const express = require('express');
const { mountTaskReminders, readReminders } = require('../../modules/task-reminders.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-reminders-'));
const file = path.join(dir, 'task-reminders.json');
const servers = [];
afterAll(() => servers.forEach((s) => s.close()));

const card = (project, id, extra = {}) => ({ key: `${project}:${id}`, id, project, title: id, kind: 'task', ...extra });
const board = () => [
  { key: 'waiting', cards: [card('termfleet', 'Q.74'), { key: 'decision:1', id: 'Q.74', project: 'termfleet', kind: 'decision' }] },
  { key: 'working', cards: [card('apps-and-tools/arthouse', 'T-1')] },
  { key: 'open', cards: [card('watchpost', 'W-2'), card('watchpost', 'W-3')] },
  { key: 'done', cards: [card('watchpost', 'W-9')] },
];

describe('"להזכיר לי" on the desktop board (Q-74)', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');

  it('uses the same key as TermFleet: folder name lower case, id upper case with dashes', () => {
    expect(reminderKey('TermFleet', 'q.74')).toBe('termfleet#Q-74');
    expect(reminderKey('apps-and-tools/arthouse', 't-1')).toBe('arthouse#T-1');
  });

  it('hides tasks with a reminder ahead, marks returned ones, never touches decisions or done', () => {
    const b = board();
    const waiting = applyReminders(b, [
      { project: 'termfleet', taskId: 'Q-74', remindAt: '2026-12-20T07:00:00Z' },
      { project: 'arthouse', taskId: 'T-1', remindAt: '2026-12-19T18:00:00Z' },
      { project: 'watchpost', taskId: 'W-2', remindAt: '2026-12-19T09:00:00Z' },
      { project: 'watchpost', taskId: 'W-9', remindAt: '2026-12-25T09:00:00Z' },
    ], now);
    expect(waiting.map((c) => c.id)).toEqual(['T-1', 'Q.74']);
    expect(b[0].cards.map((c) => c.kind)).toEqual(['decision']);
    expect(b[1].cards).toEqual([]);
    expect(b[2].cards.map((c) => [c.id, !!c.returned])).toEqual([['W-2', true], ['W-3', false]]);
    expect(b[3].cards).toHaveLength(1);
  });

  it('quick times: tonight only when more than 30 minutes away, then tomorrow, 3 days and next Sunday at 09:00', () => {
    const fri = new Date(2026, 11, 18, 15, 0);
    const q = quickTimes(fri);
    expect(q.map((x) => x.key)).toEqual(['tonight', 'tomorrow', 'in3', 'sunday']);
    expect(q[0].at.getHours()).toBe(20);
    expect([q[1].at.getDate(), q[1].at.getHours()]).toEqual([19, 9]);
    expect(q[2].at.getDate()).toBe(21);
    expect([q[3].at.getDay(), q[3].at.getDate()]).toEqual([0, 20]);
    expect(quickTimes(new Date(2026, 11, 18, 19, 45)).map((x) => x.key)).not.toContain('tonight');
    expect(quickTimes(new Date(2026, 11, 20, 10, 0))[3].at.getDate()).toBe(27);
  });

  it('says when in plain Hebrew', () => {
    const n = new Date(2026, 11, 18, 15, 0);
    expect(whenText(new Date(2026, 11, 18, 20, 0).toISOString(), n)).toBe('היום 20:00');
    expect(whenText(new Date(2026, 11, 19, 9, 0).toISOString(), n)).toBe('מחר 09:00');
    expect(whenText(new Date(2026, 11, 20, 9, 0).toISOString(), n)).toBe('יום ראשון 09:00');
    expect(whenText(new Date(2027, 0, 2, 9, 0).toISOString(), n)).toBe('2.1 09:00');
  });

  it('the server writes the shared file in TermFleet\'s format, setBy desktop, and clears it', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, reminders: [{ key: 'botson#B-1', project: 'botson', taskId: 'B-1', title: 'x', remindAt: '2026-12-30T07:00:00.000Z', setAt: 'y', setBy: 'cli', notifiedAt: null }] }));
    const app = express();
    mountTaskReminders(app, { env: { TERMFLEET_TASK_REMINDERS_FILE: file } });
    const srv = http.createServer(app); servers.push(srv);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    expect((await post('/api/task-reminders', { project: 'TermFleet', taskId: 'Q.74', title: 'תזכורות', remindAt: '2026-12-20T07:00:00Z' })).status).toBe(200);
    const saved = readReminders(file).reminders.find((r) => r.key === 'termfleet#Q-74');
    expect(saved).toMatchObject({ project: 'termfleet', taskId: 'Q-74', title: 'תזכורות', remindAt: '2026-12-20T07:00:00.000Z', setBy: 'desktop', notifiedAt: null });
    expect(readReminders(file).reminders).toHaveLength(2);
    expect((await post('/api/task-reminders', { project: 'x', taskId: 'y', remindAt: 'nonsense' })).status).toBe(400);
    expect(await (await post('/api/task-reminders/clear', { project: 'termfleet', taskId: 'Q-74' })).json()).toEqual({ ok: true, cleared: true });
    expect((await (await fetch(base + '/api/task-reminders')).json()).reminders.map((r) => r.key)).toEqual(['botson#B-1']);
  });

  it('the board opens a task sheet with "להזכיר לי" and a 6-second undo line', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../home/app.js'), 'utf8');
    expect(src).toMatch(/להזכיר לי/);
    expect(src).toMatch(/ממתינות לתזכורת/);
    expect(src).toMatch(/חזרה מתזכורת/);
    expect(src).toMatch(/setTimeout\(\(\) => bar\.remove\(\), 6000\)/);
    expect(src).toMatch(/if \(c\.returned\) post\('\/api\/task-reminders\/clear'/);
  });
});
