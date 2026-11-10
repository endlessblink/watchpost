import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import view from '../../modules/build-manager-view.js';

const { buildView, parseMessage, readReleaseLog, agentNamer } = view;

const BODY = [
    "What he says is filed before any answer, and a message that names a task can never be dropped. Plan 6.10",
    '',
    'Root cause: the one-line ack returned before the step that files his words was reached.',
    "Noam 10.11 (N-10000): 'how do we build this reliably? ... this won't fail'.",
    '',
    'Co-Authored-By: Someone <x@example.com>'
].join('\n');

const sha = letter => letter.repeat(40);
const job = (id, letter, status, extra = {}) => ({ id, project: 'freelance-desk-watch', sha: sha(letter), status, terminal: '', error: '', attribution: 'candidate only',
    flaky: [], created_at: '2026-11-10T10:00:00.000Z', finished_at: null, kind: 'change', subject: `subject ${letter}`, phases: [], ...extra });

describe('a saved change read as a piece of work', () => {
    it('takes the plain sentence, the plan item, his own words and the cause from the message', () => {
        const parsed = parseMessage(BODY);
        expect(parsed.what).toBe('What he says is filed before any answer, and a message that names a task can never be dropped.');
        expect(parsed.plan).toBe('6.10');
        expect(parsed.askedIds).toEqual(['N-10000']);
        expect(parsed.asked).toBe("how do we build this reliably? ... this won't fail");
        expect(parsed.wrong).toMatch(/^the one-line ack returned/);
    });

    it('takes the first of two quoted sentences and survives a message with nothing but a title', () => {
        expect(parseMessage("Title\n\nNoam 10.11 (N-1, N-2): 'stop all builds now', 'Yes, freeze now'.").asked).toBe('stop all builds now');
        expect(parseMessage('Only a title')).toEqual({ what: 'Only a title', plan: '', asked: '', askedIds: [], wrong: '' });
        expect(parseMessage('')).toMatchObject({ what: '', asked: '' });
    });
});

describe('the Releases view', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-view-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const reader = (bodies = {}, order = 'abcdefgh') => ({
        message: (_repo, value) => bodies[value[0]] ?? `Work ${value[0]}`,
        contains: (_repo, older, newer) => order.indexOf(older[0]) <= order.indexOf(newer[0])
    });
    const projects = new Map([['freelance-desk-watch', { repo: '/repo' }], ['desk-sandbox', { repo: '/practice' }]]);
    const base = (jobs, extra = {}) => ({
        status: { projects: [{ id: 'desk-sandbox', mode: 'sandbox', live: null }, { id: 'freelance-desk-watch', mode: 'sandbox', live: null }], jobs },
        projects, reader: reader(), now: () => Date.parse('2026-11-10T10:05:00.000Z'), ...extra
    });

    it('keeps the practice copy off the page and names the project once', () => {
        const out = buildView(base([job(1, 'a', 'passed', { project: 'desk-sandbox' }), job(2, 'b', 'passed')],
            { settings: { projects: { 'freelance-desk-watch': { title: 'Freelance Desk' } } } }));
        expect(out.projects.map(p => p.title)).toEqual(['Freelance Desk']);
        expect(out.practiceHidden).toBe(1);
        expect(out.projects[0].rest).toHaveLength(1);
    });

    it('says what is really live from the project\'s own release record, not from the last check', () => {
        const log = path.join(dir, 'releases.jsonl');
        fs.writeFileSync(log, `${JSON.stringify({ commit: sha('b').slice(0, 8), result: 'live', end: '2026-11-10T11:00:00+02:00' })}\n{"half":`);
        const out = buildView(base([job(3, 'c', 'passed'), job(2, 'b', 'passed'), job(1, 'a', 'superseded')],
            { settings: { projects: { 'freelance-desk-watch': { releaseLog: log } } } }));
        const [project] = out.projects;
        expect(project.liveNow).toEqual({ title: 'Work b', at: '2026-11-10T11:00:00+02:00' });
        expect(project.rest.map(work => [work.title, work.state])).toEqual([['Work c', 'ready'], ['Work b', 'live'], ['Work a', 'live']]);
        expect(project.headline.text).toBe('Nothing is broken. 1 change is checked and waiting to go live.');
        expect(project.rest[0].stops).toEqual(['done', 'done', 'done', 'waiting']);
    });

    it('puts a failed check on top in plain words, with the failing tests and a note an agent can act on', () => {
        const failed = job(4, 'd', 'failed', { error: 'full checks failed: Core suite (exit 1)', terminal: 'terminal-abc',
            phases: [{ phase: 'quick', name: 'Desk parity', result: 'passed', seconds: 1, detail: [] },
                { phase: 'full', name: 'Core suite', result: 'failed', seconds: 9, detail: ['test_layout (tests.core.test_layout)'], log: '/logs/core.log' }] });
        const out = buildView(base([failed, job(3, 'c', 'passed')], { reader: reader({ d: BODY }), agentName: id => id === 'terminal-abc' ? 'Desk day plan agent' : '' }));
        const [project] = out.projects;
        expect(project.headline).toEqual({ tone: 'bad', text: '1 thing needs attention.' });
        const [work] = project.attention;
        expect(work.title).toMatch(/^What he says is filed/);
        expect(work.asked).toMatch(/^how do we build this reliably/);
        expect(work.by).toBe('Desk day plan agent');
        expect(work.say).toBe('The check “Core suite” did not pass. Nothing shows yet whether this change is the cause.');
        expect(work.advice).toMatch(/^Worth running again/);
        expect(work.failed).toEqual([{ check: 'Core suite', tests: ['test_layout (tests.core.test_layout)'] }]);
        expect(work.stops).toEqual(['done', 'done', 'failed', 'todo']);
        expect(work.copy).toContain(sha('d'));
        expect(work.copy).toContain('Made by: Desk day plan agent');
        expect(work.copy).toContain('test_layout');
        expect(work.copy).toContain('watchpost-build retry 4');
    });

    it('tells a change that broke it from one that only inherited the break', () => {
        const culprit = job(5, 'e', 'failed', { error: 'quick checks failed: Desk parity (exit 1)', attribution: 'first failing change',
            phases: [{ phase: 'quick', name: 'Desk parity', result: 'failed', seconds: 1, detail: [] }] });
        const victim = job(6, 'f', 'failed', { error: 'quick checks failed: Desk parity (exit 1)', attribution: `broken earlier by ${sha('e')}; told`,
            phases: [{ phase: 'quick', name: 'Desk parity', result: 'failed', seconds: 1, detail: [] }] });
        const [first, second] = buildView(base([victim, culprit])).projects[0].attention;
        expect(first.say).toBe('The check “Desk parity” did not pass. Not because of this change: it broke earlier, at “Work e”.');
        expect(first.advice).toMatch(/^Nothing to do here/);
        expect(second.say).toMatch(/This change is the one that broke it\.$/);
        expect(second.advice).toBe('It needs a fix. Running it again will not help.');
    });

    it('shows one row for a change that failed once and passed when run again', () => {
        const out = buildView(base([job(8, 'g', 'passed'), job(7, 'g', 'failed', { error: 'full checks failed: Core suite (exit 1)' })]));
        const [project] = out.projects;
        expect(project.attention).toHaveLength(0);
        expect(project.rest).toHaveLength(1);
        expect(project.rest[0].runs).toBe(2);
    });

    it('groups the changes that answer one request of his into one piece of work', () => {
        const same = "Noam 10.11 (N-77): 'make the plan reliable'.";
        const out = buildView(base([job(2, 'b', 'building'), job(1, 'a', 'passed')], { reader: reader({ a: `First part\n\n${same}`, b: `Second part\n\n${same}` }) }));
        const [project] = out.projects;
        expect(project.moving).toHaveLength(1);
        expect(project.moving[0].title).toBe('Second part');
        expect(project.moving[0].say).toBe('The full check is running.');
        expect(project.moving[0].more).toEqual([{ title: 'First part', state: 'ready' }]);
        expect(project.rest).toHaveLength(0);
        expect(project.headline.tone).toBe('moving');
    });

    it('reads a release record that is missing or damaged as empty', () => {
        expect(readReleaseLog(path.join(dir, 'none.jsonl'))).toEqual([]);
        expect(readReleaseLog(undefined)).toEqual([]);
    });

    it('names the agent behind a terminal, never makes the page wait, and still knows it after that terminal closed', async () => {
        const open = [{ id: 'terminal-1', name: 'Desk prompt build manager agent', project: 'freelance-desk', provider: 'claude' }, { id: 'terminal-2', name: null, project: 'watchpost', provider: 'codex' }];
        let release;
        const slow = new Promise(resolve => { release = resolve; });
        const name = agentNamer(dir, { list: () => slow.then(() => JSON.stringify(open)), now: () => 40000 });
        expect(name('terminal-1')).toBe('');            // TermFleet has not answered yet: the page is not held up
        release();
        await name.settled;
        expect(name('terminal-1')).toBe('Desk prompt build manager agent');
        expect(name('terminal-2')).toBe('watchpost codex agent');
        expect(name('')).toBe('');
        const later = agentNamer(dir, { list: () => { throw new Error('TermFleet is down'); }, now: () => 90000 });
        expect(later('terminal-1')).toBe('Desk prompt build manager agent');
        await later.settled;
        expect(later('terminal-9')).toBe('');
    });
});
