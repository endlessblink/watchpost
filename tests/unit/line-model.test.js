// Assembly Line screen, calm layout (21.12.2026): what waits on Noam is one row per project, not one per pull request.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const M = require('../../line/model.js');
const { readReviver } = require('../../modules/assembly-line.js');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('what waits on Noam, grouped per project', () => {
  const waiting = [
    { repo: 'termfleet-private', slug: 'endlessblink/termfleet-private', pr: 50, class: 'red', stalledMin: 795 },
    { repo: 'master-plan', slug: 'endlessblink/master-plan', pr: 4, class: 'owner-gone', stalledMin: 5330 },
    { repo: 'termfleet-private', slug: 'endlessblink/termfleet-private', pr: 30, class: 'red', stalledMin: 60 },
    { repo: 'termfleet-private', slug: 'endlessblink/termfleet-private', pr: 32, class: 'owner-gone', stalledMin: 10 },
  ];
  const groups = M.groupWaiting(waiting);
  it('one row per repo, most pull requests first', () => {
    expect(groups.map(g => g.repo)).toEqual(['termfleet-private', 'master-plan']);
    expect(groups[0].count).toBe(3);
  });
  it('pull requests sorted, reasons counted, the longest stall kept', () => {
    expect(groups[0].prs).toEqual([30, 32, 50]);
    expect(groups[0].reasons).toBe('2 אדום, אין מי שמטפל');
    expect(groups[0].stalledMin).toBe(795);
    expect(M.prUrl(groups[0], 30)).toBe('https://github.com/endlessblink/termfleet-private/pull/30');
  });
  it('nothing waiting is an empty list', () => { expect(M.groupWaiting([])).toEqual([]); });
  it('ages read calmly', () => {
    expect(M.age(5)).toBe('5 דק׳');
    expect(M.age(795)).toBe('13 שעות');
    expect(M.age(5330)).toBe('4 ימים');
  });
});

describe('the reviver pill and history rows', () => {
  it('green, amber, red, grey', () => {
    expect(M.reviverState({ running: true, mode: 'act' }).tone).toBe('ok');
    expect(M.reviverState({ running: true, mode: 'observe' }).tone).toBe('warn');
    expect(M.reviverState({ running: false, mode: 'act' }).tone).toBe('bad');
    expect(M.reviverState({ running: true, mode: 'off' }).tone).toBe('off');
  });
  it('a failed action says so, observe says it only would have', () => {
    expect(M.recentRow({ repo: 'watchpost', pr: 40, action: 'session', outcome: 'failed: no agent', time: '2026-12-20T22:48:00+0200' }))
      .toMatchObject({ tone: 'bad', name: 'watchpost #40', text: 'סוכן על הענף · לא הצליח', time: '22:48' });
    expect(M.recentRow({ repo: 'x', pr: 1, action: 'recheck', mode: 'observe' }).text).toBe('הרצה חוזרת של הבדיקות (היה עושה)');
    expect(M.recentRow({ repo: 'x', pr: 1, action: 'resolved' }).tone).toBe('ok');
  });
});

describe('the server gives the screen what it groups', () => {
  it('a full owner/repo slug, and every waiting item (not only 10)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-'));
    const file = path.join(dir, 'reviver-status.json');
    const watching = Array.from({ length: 14 }, (_, i) => ({ repo: 'endlessblink/termfleet-private', pr: i + 1, class: 'red', waits_on_noam: true, stalled_min: i }));
    fs.writeFileSync(file, JSON.stringify({ at: Date.now() / 1000, mode: 'act', watching, recent: [] }));
    const r = readReviver(file);
    expect(r.waiting).toHaveLength(14);
    expect(r.waiting[0]).toMatchObject({ repo: 'termfleet-private', slug: 'endlessblink/termfleet-private', pr: 1 });
  });
});

// v2 (Noam 21.12.2026: "מחולקים לפי קטגוריות, שיהיה אפשר להסתיר חלק", "לא ייפתח כולו במכה אחת")
describe('switches in category tiles', () => {
  const AI = '/media/endlessblink/data/my-projects/ai-development/';
  const items = [
    { project: 'paper-bot', on: true, root: AI + 'bots+automation/paper-bot' },
    { project: 'botson', on: true, root: AI + 'bots+automation/botson' },
    { project: 'watchpost', on: true, root: AI + 'devops/watchpost' },
    { project: 'interactive-book', on: true, root: '/home/x/TermFleet/bots/interactive-book' },
    { project: 'bina-ve-ze', on: false, root: AI + 'freelance/bina-ve-ze' },
  ];
  it('uses the Projects page categories, in its order, only ON projects, sorted by name', () => {
    const g = M.groupByCategory(items);
    expect(g.map(x => x.name)).toEqual(['Bots & Automation', 'DevOps', 'Uncategorized']);
    expect(g[0].projects.map(p => p.project)).toEqual(['botson', 'paper-bot']);
    expect(g[0].color).toBe('#D58E8E');
    expect(g.some(x => x.name === 'Freelance')).toBe(false); // its only project is off: no tile
  });
  it('maps folders exactly like the Projects page', () => {
    expect(M.categoryOf(AI + 'cc-linux-enhancments/x')).toBe('Linux Tools');
    expect(M.categoryOf(AI + 'content-creation/rough-cut')).toBe('Content Creation');
    expect(M.categoryOf('/somewhere/else')).toBe('Uncategorized');
  });
  it('a hidden category is remembered, and comes back on a second tap', () => {
    const m = new Map(); const store = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
    expect(M.hiddenCategories(store)).toEqual([]);
    expect(M.toggleHidden(store, 'DevOps')).toEqual(['DevOps']);
    expect(M.hiddenCategories(store)).toEqual(['DevOps']);
    expect(M.toggleHidden(store, 'DevOps')).toEqual([]);
    m.set('line-hidden-categories', 'not json');
    expect(M.hiddenCategories(store)).toEqual([]);
  });
  it('the placeholder cover is the Projects page gradient for the same name', () => {
    expect(M.projectGradient('watchpost')).toMatch(/^linear-gradient\(135deg, hsl\(\d+, 26%, 30%\), hsl\(\d+, 22%, 21%\)\)$/);
    expect(M.projectGradient('watchpost')).toBe(M.projectGradient('watchpost'));
  });
});
