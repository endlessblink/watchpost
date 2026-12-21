// Watchpost home redesign (approved by Noam 19.12.2026): the rules behind each new screen.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  ageText, columnOf, buildBoard, boardProjects, trustedTimes, shortPath, workingView, systemView, detailHe,
  todayView, route, OLD_SCREENS, SCREENS,
} from '../../home/model.mjs';

const ROOT = path.resolve(__dirname, '../..');
const NOW = Date.parse('2026-12-19T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();

describe('tasks board across projects', () => {
  const blocks = [
    { project: 'desk', tasks: [
      { id: 'T-1', title: 'בבדיקה', status: 'review', priority: 'P1', updated_at: daysAgo(1) },
      { id: 'T-2', title: 'בעבודה', status: 'in-progress', priority: 'P0', updated_at: daysAgo(2) },
      { id: 'T-3', title: 'פתוחה', status: 'todo', priority: 'P2', updated_at: daysAgo(3) },
      { id: 'T-4', title: 'מושהית', status: 'paused', priority: 'P2', updated_at: daysAgo(3) },
      { id: 'T-5', title: 'נגמרה השבוע', status: 'done', updated_at: daysAgo(2) },
      { id: 'T-6', title: 'נגמרה מזמן', status: 'done', updated_at: daysAgo(30) },
    ] },
    { project: 'termfleet', tasks: [{ id: 'TF-1', title: 'English title', status: 'in-progress', priority: 'P1', updated_at: null }] },
  ];

  it('puts each task in one of the four columns: waiting for Noam, working, open, done this week', () => {
    expect(columnOf('review')).toBe('waiting');
    expect(columnOf('in-progress')).toBe('working');
    expect(columnOf('todo')).toBe('open');
    expect(columnOf('paused')).toBe('open');
    expect(columnOf('done')).toBe('done');
    const board = buildBoard(blocks, { now: NOW });
    expect(board.map((c) => c.label)).toEqual(['מחכה לך', 'בעבודה', 'פתוחות', 'נגמרו השבוע']);
    const ids = Object.fromEntries(board.map((c) => [c.key, c.cards.map((x) => x.id)]));
    expect(ids).toEqual({ waiting: ['T-1'], working: ['T-2', 'TF-1'], open: ['T-3', 'T-4'], done: ['T-5'] });
  });

  it('a card shows title, project, holder only when someone holds it, and an age only when the time is known', () => {
    const board = buildBoard(blocks, { now: NOW, claims: { claims: [{ task_id: 'T-2', project: 'desk', holder: { name: 'codex/t2', kind: 'codex' } }] } });
    const working = board[1].cards;
    expect(working[0]).toMatchObject({ title: 'בעבודה', project: 'desk', holder: 'Codex', age: 'לפני 2 ימים' });
    expect(working[1]).toMatchObject({ title: 'English title', project: 'termfleet', holder: null, age: '' });
    expect(JSON.stringify(board)).not.toMatch(/no holder|50%/);
  });

  it('filters to one project from the picker', () => {
    const board = buildBoard(blocks, { now: NOW, project: 'termfleet' });
    expect(board.flatMap((c) => c.cards).map((c) => c.id)).toEqual(['TF-1']);
  });

  it('pending decisions wait for Noam too, first in the column', () => {
    const board = buildBoard(blocks, { now: NOW, decisions: [{ id: 'factory_question:7', project: 'desk', title: 'לשחרר?', created_at: daysAgo(0) }] });
    expect(board[0].cards.map((c) => [c.kind, c.title])).toEqual([['decision', 'לשחרר?'], ['task', 'בבדיקה']]);
  });

  it('ignores the time a plan file was re-read (one stamp on many tasks), so old work is not "done this week"', () => {
    const stamp = '2026-12-19T09:42:17.097Z';
    const eer = { project: 'EER', tasks: Array.from({ length: 10 }, (_, i) => ({ id: `E-${i}`, title: `t${i}`, status: i < 6 ? 'done' : 'todo', updated_at: stamp })) };
    const timeOf = trustedTimes(eer.tasks);
    expect(timeOf(eer.tasks[0])).toBeNull();
    const board = buildBoard([eer], { now: NOW });
    expect(board[3].cards).toHaveLength(0);
    expect(board[2].cards.every((c) => c.age === '')).toBe(true);
  });

  it('done this week also comes from the closing times the task databases record, once per task', () => {
    const feed = [
      { kind: 'task_done', project: 'desk', task_id: 'T-5', title: 'נגמרה השבוע', at: daysAgo(2) },
      { kind: 'task_done', project: 'EER', task_id: 'E-1', title: 'נסגרה במסד', at: daysAgo(1) },
      { kind: 'task_new', project: 'EER', task_id: 'E-9', title: 'חדשה', at: daysAgo(1) },
      { kind: 'task_done', project: 'EER', task_id: 'E-2', title: 'לפני חודש', at: daysAgo(31) },
    ];
    const done = buildBoard(blocks, { now: NOW, doneFeed: feed })[3].cards;
    expect(done.map((c) => c.id)).toEqual(['E-1', 'T-5']);
  });

  it('the picker lists active projects that have tasks, most open work first', () => {
    const list = boardProjects([
      { name: 'a', taskStats: { total: 5, done: 5 } },
      { name: 'b', taskStats: { total: 9, done: 1 } },
      { name: 'old', archived: true, taskStats: { total: 9, done: 0 } },
      { name: 'empty', taskStats: { total: 0, done: 0 } },
    ]);
    expect(list).toEqual([{ name: 'b', open: 8 }, { name: 'a', open: 0 }]);
  });
});

describe('who works where (Hey, I\'m Working Here)', () => {
  it('says the tool is not connected (null) instead of showing made-up rows', () => {
    expect(workingView(null)).toBeNull();
    expect(workingView({})).toBeNull();
  });

  it('shows task, holder with last seen, short file names, since; stale claims first and only they can be taken', () => {
    const v = workingView({
      claims: [
        { claim_id: 'C-1', task_id: 'TF-1', title_he: 'פעילה', project: 'termfleet', holder: { name: 'claude/a' }, claimed_at: '2026-12-19T11:00:00Z', last_seen_at: '2026-12-19T11:55:00Z', state: 'active', paths: ['termcontrol/bridge/server.mjs', 'termcontrol/app/'] },
        { claim_id: 'C-2', task_id: 'TF-2', title_he: 'ישנה', project: 'termfleet', holder: { name: 'codex/b' }, claimed_at: '2026-12-19T09:00:00Z', last_seen_at: '2026-12-19T10:00:00Z', state: 'stale', paths: [] },
      ],
      issues: [{ tf_id: 'TF-1', title_he: 'פעילה', holder: 'claude/a' }, { tf_id: 'TF-9', title_he: 'אין לה אף אחד', holder: null }],
    }, NOW);
    expect(v.active).toBe(1);
    expect(v.claims.map((c) => [c.claimId, c.stale])).toEqual([['C-2', true], ['C-1', false]]);
    expect(v.claims[1]).toMatchObject({ files: ['server.mjs', 'app/'], lastSeen: 'לפני 5 דק׳', since: 'לפני שעה' });
    expect(v.issues).toEqual([
      { id: 'TF-9', title: 'אין לה אף אחד', holder: null },
      { id: 'TF-1', title: 'פעילה', holder: 'claude/a' },
    ]);
  });

  it('short file names keep a folder\'s slash', () => {
    expect(shortPath('a/b/c.js')).toBe('c.js');
    expect(shortPath('a/b/')).toBe('b/');
  });
});

describe('system: Health + Server + Bots in one list', () => {
  const services = [
    { id: 'paper-bot', name: 'Paper Bot', category: 'bots', status: 'green', detail: 'Bot: active / Dashboard: active' },
    { id: 'botty', name: 'Botty', category: 'bots', status: 'red', detail: 'Main: exited / Gateway: running' },
    { id: 'botson', name: 'Telegram Bot', category: 'bots', status: 'amber', detail: 'Running but not responding' },
    { id: 'claude-and-conquer', name: 'Claude & Conquer', category: 'bots', status: 'red', detail: 'exited' },
    { id: 'caddy', name: 'Web Server', category: 'infrastructure', status: 'green', detail: 'active' },
  ];
  const bots = [
    { id: 'botty', name: 'Botty', lifecycle: 'active', status: 'red' },
    { id: 'claude-and-conquer', name: 'Claude & Conquer', lifecycle: 'retired', status: 'retired' },
    { id: 'claude-and-conquer', name: 'Claude & Conquer', lifecycle: 'retired', status: 'retired' },
    { id: 'hermes', name: 'Hermes', lifecycle: 'active', status: 'green', statusDetail: 'running' },
    { id: 'hermes', name: 'Hermes', lifecycle: 'active', status: 'green', statusDetail: 'running' },
  ];

  it('lists what is broken first (red, then amber), then the rest folded as fine; each thing once', () => {
    const v = systemView({ services, bots });
    expect(v.broken.map((i) => [i.name, i.state])).toEqual([['Botty', 'red'], ['Telegram Bot', 'amber']]);
    expect(v.fine.map((i) => i.name)).toEqual(['Hermes', 'Paper Bot', 'Web Server']);
    expect(v.summary).toBe('2 לא תקינים');
  });

  it('a retired or paused bot is not "broken", also where the server still lists it', () => {
    expect(systemView({ services, bots }).broken.some((i) => i.id === 'claude-and-conquer')).toBe(false);
  });

  it('says "תקין" when nothing is broken, and speaks Hebrew for the usual service words', () => {
    expect(systemView({ services: [services[0]] }).summary).toBe('תקין');
    expect(detailHe('Running but not responding')).toBe('פועל אבל לא עונה');
    expect(detailHe('Main: exited / Gateway: running')).toBe('ראשי: נעצר / שער: פועל');
  });
});

describe('what happened today', () => {
  it('marks a nightly check that did not run last night instead of showing an old one as today\'s', () => {
    const v = todayView({ audit: { at: '2026-12-16T02:14:40Z', summary: 'בדיקה לילית 16.12' }, items: [{ id: 'a', kind: 'task_done', title: 'x', project: 'desk', at: '2026-12-19T06:26:56Z' }] }, NOW);
    expect(v.audit).toMatchObject({ stale: true, age: 'לפני 3 ימים' });
    expect(v.items[0]).toMatchObject({ kindHe: 'נגמר', project: 'desk' });
  });
});

describe('menu and the old addresses', () => {
  it('unknown times give no age, never a guess', () => {
    expect(ageText(null, NOW)).toBe('');
    expect(ageText('not a date', NOW)).toBe('');
  });

  it('old tab addresses open the old screen; new ones open the new screens', () => {
    expect(route('#kanban')).toEqual({ old: 'kanban' });
    expect(route('#factory')).toEqual({ old: 'factory' });
    expect(route('#tasks')).toEqual({ screen: 'tasks' });
    expect(route('')).toEqual({ screen: 'waiting' });
  });

  it('the new home has no old tabs and no frames; the old page still has every tab and unloads hidden ones', () => {
    const home = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(ROOT, 'home/app.js'), 'utf8');
    expect(home).not.toMatch(/<iframe/);
    expect(home).not.toMatch(/data-panel=/);
    for (const label of ['מחכה לך', 'משימות', 'מי עובד איפה', 'מה קרה היום', 'מערכת', 'הגדרות']) expect(app).toContain(`'${label}'`);
    expect(SCREENS).toEqual(['waiting', 'line', 'tasks', 'working', 'today', 'system', 'settings']);
    const classic = fs.readFileSync(path.join(ROOT, 'classic.html'), 'utf8');
    for (const [key] of OLD_SCREENS) expect(classic).toContain(`data-panel="${key}"`);
    expect(classic).toContain("other.src = 'about:blank'");
  });

  it('the open screen refreshes only while the page is visible', () => {
    const app = fs.readFileSync(path.join(ROOT, 'home/app.js'), 'utf8');
    expect(app).toMatch(/if \(document\.hidden \|\| current === 'settings' \|\| current === 'line'\) return;/);
  });
});

describe('detailHe unknown parts', () => {
  it('drops parts whose value is unknown', async () => {
    const { detailHe } = await import('../../home/model.mjs');
    expect(detailHe('Main: ? / Gateway: ?')).toBe('');
    expect(detailHe('Main: exited / Gateway: ?')).toBe('ראשי: נעצר');
  });
});

describe('coordinator review fixes (19.12)', () => {
  it('names holders the way a person reads them, branch apart', async () => {
    const { holderLabel, workingView } = await import('../../home/model.mjs');
    expect(holderLabel({ name: 'claude/claude/ship-through-line', kind: 'claude' })).toBe('Claude');
    expect(holderLabel({ name: 'codex/tf-071', kind: 'codex' })).toBe('Codex');
    expect(holderLabel({ name: 'Desk', kind: 'bot' })).toBe('בוט Desk');
    expect(holderLabel({ name: 'noam', kind: 'human' })).toBe('נועם');
    const v = workingView({ claims: [{ claim_id: 'C-1', holder: { name: 'claude/x', kind: 'claude' }, paths: [] }], issues: [] });
    expect(v.claims[0]).toMatchObject({ holder: 'Claude', branch: 'claude/x' });
  });

  it('locked files: the count and at most two names', async () => {
    const { filesText } = await import('../../home/model.mjs');
    expect(filesText([])).toBe('');
    expect(filesText(['a.md'])).toBe('a.md');
    expect(filesText(['a.md', 'b.md'])).toBe('2 קבצים: a.md, b.md');
    expect(filesText(['a', 'b', 'c', 'd'])).toBe('4 קבצים: a, b…');
  });

  it('issues: unheld first, then newest; no take button field', async () => {
    const { workingView } = await import('../../home/model.mjs');
    const v = workingView({ claims: [], issues: [
      { tf_id: 'TF-3', title_he: 'a', holder: 'x' }, { tf_id: 'TF-2', title_he: 'b', holder: null }, { tf_id: 'TF-10', title_he: 'c', holder: null }] });
    expect(v.issues.map((i) => i.id)).toEqual(['TF-10', 'TF-2', 'TF-3']);
    expect(v.issues[0]).not.toHaveProperty('canTake');
  });

  it('Hebrew titles come from the cache by the hash of the English title', async () => {
    const { titleHash, heTitle } = await import('../../home/model.mjs');
    const map = { [titleHash('Clean the server')]: 'ניקוי השרת' };
    expect(titleHash('Clean the server')).toMatch(/^[0-9a-f]{8}$/);
    expect(titleHash('Clean the server ')).toBe(titleHash('Clean the server'));
    expect(heTitle('Clean the server', map)).toBe('ניקוי השרת');
    expect(heTitle('Clean the server, again', map)).toBe('Clean the server, again');
    expect(heTitle('כבר בעברית', map)).toBe('כבר בעברית');
    expect(heTitle('x', null)).toBe('x');
  });

  it('the logo is the ship alone, no name beside it', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
    expect(html).toMatch(/<div class="nav-logo"><img src="home\/ship.svg"[^>]*><\/div>/);
  });

  it('waiting shows the 5 newest to review with an expand, and issues have no take button', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../home/app.js'), 'utf8');
    expect(src).toMatch(/const FIRST = 5;/);
    expect(src).toMatch(/הכול ›/);
    expect(src).not.toMatch(/data-take-issue/);
    expect(src).toMatch(/setCount\('tasks', String\(board\[1\]\.cards\.length \+ board\[2\]\.cards\.length\)\)/);
  });
});
