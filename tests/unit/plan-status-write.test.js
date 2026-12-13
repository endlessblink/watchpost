// BUG-1718 (13.12.2026): tasks the plan already marks done stayed open on the board, and closing them from the
// board answered "Task not found or format not supported". Each shape below is copied from a real plan where
// that happened (rough-cut-mvp, bina-meatzevet-courses, botson, arthouse, bina-ve-ze).
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createEngine } = require('../../modules/task-engine.js');
const { setPlanStatus } = require('../../modules/plan-status-write.js');

let engine, dir;
afterEach(() => { engine?.closeDb(); engine = null; if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = null; });

function board(markdown) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-1718-'));
  engine = createEngine();
  engine.initDb(path.join(dir, 'db.sqlite'));
  const file = path.join(dir, 'MASTER_PLAN.md');
  fs.writeFileSync(file, markdown);
  engine.syncFromMarkdown(file);
  return { file, status: id => engine.getTask(id)?.status, resync: () => engine.syncFromMarkdown(file) };
}

const SHAPES = {
  // Summary row in a P-column table with an unknown status word, detail header without a colon.
  'TASK-055': '| TASK-055 | Add audio and camera preflight controls | P1 | EXTERNAL |\n\n## Details\n\n### TASK-055 Add audio and camera preflight controls\n\nSome context.\n',
  // Summary row struck through and DONE, detail section still says PLANNED.
  'TASK-216': '| ~~TASK-216~~ | ✅ NLE rebuild lane 3: timeline playback resolver | P0 | ✅ DONE (2026-05-19) |\n\n## Details\n\n### TASK-216 NLE rebuild lane 3: timeline playback resolver\n\n**Priority:** P0\n**Status:** PLANNED\n**Lane:** P-AI-I / Rebuild Lane 3\n\n#### Context\n\nText.\n',
  // A decision row: status word the board does not know.
  'TASK-263': '| TASK-263 | Release direction: whole app free (AGPL) | P1 | DECIDED (2026-09-30) |\n',
  // Bold id in a headed table whose title holds a pipe inside `code`.
  'TASK-283': "| ID | Title | Priority | Status | Dependencies |\n| --- | --- | --- | --- | --- |\n| **TASK-283** | **API: update audience_type** — Accepts `{ audience_type: 'student' | 'professional' }`. | **P0** | ✅ DONE | TASK-278 |\n",
  // Six-column table with a phase column and a long status sentence.
  'T-171': '| ID | Phase | Task | Status | Priority | Deps |\n|---|---|---|---|---|---|\n| T-171 | 30 | Discussion pool validator + CLI + guardian test | CODE ALREADY DEPLOYED; CLI/GUARDIAN VERIFIED OFFLINE | P0 | T-169 |\n',
  // Em-dash header with a (PLANNED) suffix and no Status field.
  'ARTH-132': '## Lane\n\n### ARTH-132 — Profile facts editor on /me/profile (PLANNED)\n`profile_facts` can only be written by the extension.\n- **Done when:** user can edit facts.\n\n### ARTH-133 — CV handling (PLANNED)\nNext task.\n',
  // Level-4 header, fields joined on one line with " | ".
  'T-074': '## Power-on\n\n#### T-074 — Strictly sequential reveal (one element at a time)\n- **Type:** FEATURE | **Priority:** P1 | **Status:** IN PROGRESS | **Lane:** power-on\n- **Open:** confirm pacing.\n\n#### T-075 — Next\n- **Type:** FEATURE | **Priority:** P1 | **Status:** TODO | **Lane:** power-on\n',
  // A later two-column "ID | Update" log row whose free text starts with an old status word (brainiac).
  'BRN-001': '| ID | Task | P | Size | Status | Deps |\n|---|---|---|---|---|---|\n| BRN-001 | Nightly read-only sweep script | P0 | M | REVIEW | - |\n\n### BRN-001: Nightly read-only sweep (REVIEW)\nText.\n\n## 2026-10-02 — Status updates\n\n| ID | Update |\n|----|--------|\n| BRN-001 | REVIEW — **implemented, awaiting install/approval.** Not installed. |\n',
};

describe('BUG-1718: a task can be closed from the board in every plan shape the board reads', () => {
  it.each(Object.entries(SHAPES))('%s: close from the board, then the board shows it done', (id, plan) => {
    const b = board(plan);
    if (id !== 'TASK-283') expect(b.status(id)).not.toBe('done'); // TASK-283 is the parse case, below
    engine.writeBackStatus(b.file, id, 'done'); // what the board's close action does
    b.resync();
    expect(b.status(id)).toBe('done');
  });

  it('the status endpoint finds every shape (no "format not supported")', () => {
    for (const [id, plan] of Object.entries(SHAPES)) {
      const r = setPlanStatus(plan, id, 'done');
      expect(r.found, id).toBe(true);
      expect(r.changed, id).toBeGreaterThan(0);
    }
  });

  it('only the target task changes: neighbours keep their status', () => {
    const b = board(SHAPES['ARTH-132'] + '\n' + SHAPES['T-074']);
    engine.writeBackStatus(b.file, 'ARTH-132', 'done');
    engine.writeBackStatus(b.file, 'T-074', 'done');
    b.resync();
    expect(b.status('ARTH-133')).toBe('planned');
    expect(b.status('T-075')).toBe('planned');
    expect(fs.readFileSync(b.file, 'utf8')).toContain('**Status:** TODO | **Lane:** power-on');
  });

  it('reopening a struck-through done row brings it back', () => {
    const b = board('| ~~TASK-216~~ | ✅ Resolver | P0 | ✅ DONE (2026-05-19) |\n');
    expect(b.status('TASK-216')).toBe('done');
    engine.writeBackStatus(b.file, 'TASK-216', 'review');
    b.resync();
    expect(b.status('TASK-216')).toBe('review');
  });

  it('a table pipe inside code no longer shifts the status column', () => {
    const b = board(SHAPES['TASK-283']);
    expect(b.status('TASK-283')).toBe('done');
  });

  // Review of the first fix: moving a task to any other status could answer "updated" while the board kept the old one.
  it('BRN-001: a free-text log row that opens with a status sentence can be closed; reopening is refused, not done by rewriting the sentence', () => {
    const b = board(SHAPES['BRN-001']);
    expect(engine.writeBackStatus(b.file, 'BRN-001', 'done').ok).toBe(true);
    const closed = fs.readFileSync(b.file, 'utf8');
    expect(closed).toContain('| ~~BRN-001~~ | REVIEW — **implemented, awaiting install/approval.** Not installed. |');
    const r = engine.writeBackStatus(b.file, 'BRN-001', 'in_progress');
    expect(r.ok).toBe(false);
    expect(fs.readFileSync(b.file, 'utf8')).toBe(closed);
  });

  it.each(Object.entries(SHAPES).filter(([id]) => id !== 'BRN-001'))('%s: every status, in a row, is what the board then shows', (id, plan) => {
    const b = board(plan);
    for (const status of ['done', 'in_progress', 'review', 'paused', 'done', 'planned', 'review']) {
      const r = engine.writeBackStatus(b.file, id, status);
      expect(r.ok, `${id} -> ${status}`).toBe(true);
      b.resync();
      expect(b.status(id), `${id} -> ${status}`).toBe(status);
    }
  });

  it.each([
    ['| T-1 | Title | ✅ DONE |\n', 'review'],
    ['| ~~T-1~~ | Title | ✅ DONE |\n', 'in_progress'],
    ['| ~~T-1~~ | Title | DONE (2026-05-19) |\n', 'planned'],
  ])('a status word in a free-text cell changes too: %s -> %s', (plan, status) => {
    const b = board(plan);
    expect(engine.writeBackStatus(b.file, 'T-1', status).ok).toBe(true);
    b.resync();
    expect(b.status('T-1')).toBe(status);
  });

  it('when the board would not show the new status, nothing is written and it is not reported as done', () => {
    // The board reads "done" out of this title's words; there is no status cell to change.
    const plan = '| T-1 | Mark done tasks grey | P1 |\n';
    const b = board(plan);
    expect(b.status('T-1')).toBe('done');
    const r = engine.writeBackStatus(b.file, 'T-1', 'review');
    expect(r.found).toBe(true);
    expect(r.ok).toBe(false);
    expect(fs.readFileSync(b.file, 'utf8')).toBe(plan);
  });

  // Second review: a title word that looks like a status is not the status, and nothing else in the row is lost.
  it.each([
    ['| T-1 | Review the onboarding copy |\n', 'done', 'Review the onboarding copy'],
    ['| ID | Priority | Title |\n|---|---|---|\n| T-1 | P1 | Review queue redesign |\n', 'done', 'Review queue redesign'],
    ['| T-1 | P1 | Done-ness check |\n', 'done', 'Done-ness check'],
    // Third review: the board does not read these as a status either.
    ['| T-1 | Review 2 widgets |\n', 'done', 'Review 2 widgets'],
    ['| T-1 | Review – onboarding copy |\n', 'done', 'Review – onboarding copy'],
    ['| T-1 | P1 | Pending 3 invoices |\n', 'done', 'Pending 3 invoices'],
    ['| ~~T-1~~ | P1 | Review 2 widgets |\n', 'planned', 'Review 2 widgets'],
    // Fourth review.
    ['| T-1 | Review – onboarding copy | P1 |\n', 'in_progress', 'Review – onboarding copy'],
    ['| T-1 | Review (draft) of widgets | P1 |\n', 'done', 'Review (draft) of widgets'],
    ['| T-1 | Review (draft) of widgets |\n', 'todo', 'Review (draft) of widgets'],
    ['| T-1 | Review: onboarding copy |\n', 'done', 'Review: onboarding copy'],
    ['| T-1 | Review — onboarding copy |\n', 'done', 'Review — onboarding copy'],
  ])('a title word is kept: %s -> %s', (plan, status, title) => {
    expect(setPlanStatus(plan, 'T-1', status).text).toContain(title);
  });

  it('when only a title word could carry the new status, the change is refused, not made by editing the title', () => {
    // The board reads "Review" in this title as the status, so "planned" cannot be shown without rewriting the title.
    const b = board('| ~~T-1~~ | P1 | Review 2 widgets |\n');
    const r = engine.writeBackStatus(b.file, 'T-1', 'planned');
    expect(r.ok).toBe(false);
    expect(fs.readFileSync(b.file, 'utf8')).toBe('| ~~T-1~~ | P1 | Review 2 widgets |\n');
  });

  it("a ## task's ### sub-sections keep their own Status lines", () => {
    const plan = '## T-1: Parent\n**Status**: Todo\n\n### Phase A\n**Status**: Done\n\n### Phase B\n**Status**: Blocked on vendor\n';
    const text = setPlanStatus(plan, 'T-1', 'in_progress').text;
    expect(text).toContain('## T-1: Parent (🔄 IN PROGRESS)\n**Status**: In Progress');
    expect(text).toContain('### Phase A\n**Status**: Done');
    expect(text).toContain('**Status**: Blocked on vendor');
  });

  it("a line after another task's row is not this task's Status field; a bold id stays bold", () => {
    const plan = '### T-1: Foo\n**Status**: Planned\n\n| T-2 | Bar |\n\nStatus: blocked on vendor, ask Dana\n';
    expect(setPlanStatus(plan, 'T-1', 'done').text).toContain('Status: blocked on vendor, ask Dana');
    expect(setPlanStatus('| **T-1** | Title |\n', 'T-1', 'done').text).toBe('| **~~T-1~~** | Title |\n');
  });

  // Fifth review: notes and one-word titles the board does not read as a status are kept.
  it.each([
    ['### T-1: Billing (Blocked/waiting on vendor)\n', 'done', '(Blocked/waiting on vendor)'],
    ['### T-1: Legal (Review 2 contracts)\n', 'in_progress', '(Review 2 contracts)'],
    ['### T-1: A (TODO, ask Dana)\n', 'done', '(TODO, ask Dana)'],
    ['| T-1 | P1 | Review (security audit) |\n', 'in_progress', 'Review (security audit)'],
    ['| T-1 | Review |\n', 'in_progress', '| T-1 | Review |'],
    ['### T-1: Billing\nSee table | Status: owner decides later\n', 'done', 'See table | Status: owner decides later'],
  ])('kept: %s -> %s', (plan, status, kept) => {
    expect(setPlanStatus(plan, 'T-1', status).text).toContain(kept);
  });

  // Sixth review: a note in a header's last "( ... )" is the board's priority slot; changing the status keeps
  // the board's title and priority as they were.
  it.each([
    ['### T-1: Foo (P1)\n', 'in_progress'],
    ['### T-1: Food-photo eval set (P1, M)\n**Status**: Todo\n', 'done'],
    ['### T-1: Foo (Blocked/waiting on vendor)\n**Status**: Done\n', 'in_progress'],
  ])('title and priority unchanged on the board: %s -> %s', (plan, status) => {
    const b = board(plan);
    const before = engine.getTask('T-1');
    expect(engine.writeBackStatus(b.file, 'T-1', status).ok).toBe(true);
    b.resync();
    const after = engine.getTask('T-1');
    expect(after.status).toBe(status);
    expect([after.title, after.priority]).toEqual([before.title, before.priority]);
  });

  it('a Status line added at the end of the file goes right under the header and keeps the final newline', () => {
    expect(setPlanStatus('### T-1: Ship\n', 'T-1', 'done').text).toBe('### ~~T-1~~: Ship (✅ DONE)\n**Status**: Done\n');
  });

  it('text after the last pipe is kept', () => {
    expect(setPlanStatus('| T-1 | Title | P1 | TODO | deps | <!-- x -->\n', 'T-1', 'done').text).toBe('| T-1 | Title | P1 | DONE | deps | <!-- x -->\n');
    expect(setPlanStatus('| T-1 | Title | P1 | TODO | - |  trailing\n', 'T-1', 'done').text).toContain('|  trailing');
  });

  it("a later table without an ID header does not borrow the first table's columns", () => {
    const plan = '| ID | Title | Priority | Status | Deps |\n|---|---|---|---|---|\n| T-9 | Other | P2 | TODO | - |\n\n| T-1 | P1 | `a|b` title |\n';
    const r = setPlanStatus(plan, 'T-1', 'done');
    expect(r.text).toContain('| ~~T-1~~ | P1 | `a|b` title |');
    expect(r.text).toContain('| T-9 | Other | P2 | TODO | - |');
  });

  it('only real status names are accepted', () => {
    for (const bad of ['constructor', '__proto__', 'toString', 'shipped']) expect(() => setPlanStatus('| T-1 | t | P1 | DONE |\n', 'T-1', bad)).toThrow(/Unknown status/);
  });

  it('keeps what is not the status: table headers inside the section, \\r\\n endings, a title ending in (words)', () => {
    const table = '### T-1: A\n| Item | **Status** | **Owner** |\n|---|---|---|\n';
    expect(setPlanStatus(table, 'T-1', 'done').text).toContain('| Item | **Status** | **Owner** |');
    const crlf = setPlanStatus('| T-1 | t | P1 | TODO |\r\n### T-1: A\r\n**Status**: Todo\r\n', 'T-1', 'done').text;
    expect(crlf.split('\n').slice(0, -1).every(l => l.endsWith('\r'))).toBe(true);
    expect(setPlanStatus('### T-1: Clean up the (Review flow)\n', 'T-1', 'done').text).toBe('### ~~T-1~~: Clean up the (Review flow)\n**Status**: Done\n');
  });

  it('the task with no table row and no status field gets one written under its header', () => {
    const r = setPlanStatus('### ARTH-140 — Close button does nothing\nText.\n', 'ARTH-140', 'done');
    expect(r.text).toBe('### ~~ARTH-140~~ — Close button does nothing (✅ DONE)\n**Status**: Done\nText.\n');
  });
});
