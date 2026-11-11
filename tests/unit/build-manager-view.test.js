import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import view from '../../modules/build-manager-view.js';

const { buildView, parseMessage, readReleaseLog, agentNamer, shortName } = view;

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
        expect(parseMessage('Only a title')).toEqual({ what: 'Only a title', plan: '', asked: '', askedIds: [], wrong: '', title: '', agent: '', cited: [], built: [] });
        expect(parseMessage('A long sentence about the day plan.\n\nTitle: Day plan at any hour\nAgent: Desk day plan agent')).toMatchObject({ title: 'Day plan at any hour', agent: 'Desk day plan agent' });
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

    it('shows the name the agent gave itself and its short name for the change, from the submission or from the saved message', () => {
        const out = buildView(base([job(3, 'c', 'passed', { agent: 'Desk prompt build manager', title: 'Exact version release' }), job(2, 'b', 'passed')],
            { reader: reader({ b: 'A long sentence about the day plan, with detail.\n\nTitle: Day plan at any hour\nAgent: Desk day plan agent' }) }));
        const found = JSON.stringify(out);
        for (const text of ['"by":"Desk prompt build manager"', '"name":"Exact version release"', '"by":"Desk day plan agent"', '"name":"Day plan at any hour"']) expect(found).toContain(text);
    });

    it('counts the whole plan by lane from the generated table (built, being built, not built) and names each item in a few words', () => {
        const file = path.join(dir, 'MASTER_PLAN.md');
        fs.writeFileSync(file, ['| PLAN-0001 | 1. Outside | 1.1 before the table | Planned | P1 | - |', '<!-- one-source-plan:begin (generated) -->', '(synced 2026-11-10 17:14)',
            '| ID | Lane | Task | Status | Priority | Deps |', '|----|------|------|--------|----------|------|',
            '| PLAN-0101 | 1. Inventory (read-only; nothing is moved) | 1.1 scan | Done | P3 | - |',
            '| PLAN-0801 | 8. One complete picture of what he carries, with real next steps (Noam 02.11: "a total") | 8.1 a | b | Review | P1 | - |',
            '| PLAN-0802 | 8. One complete picture of what he carries, with real next steps (Noam 02.11: "a total") | 8.2 x | In Progress | P1 | - |',
            '| PLAN-0820 | 8.20. | 8.20 y | Done | P3 | - |',
            '| PLAN-1001 | 10. | 10.1 10.1 THIN LIST (Noam 02.11: "more sources") and more | Planned | P2 | - |', '| PLAN-1002 | 10. | 10.2 z | Planned | P2 | - |', '| PLAN-1003 | 10. | 10.3 gone | Dropped | P2 | - |',
            '<!-- one-source-plan:end -->', '| PLAN-9999 | 9. After | 9.9 after the table | Planned | P1 | - |'].join('\n'));
        const plan = view.readPlan(file, { 10: 'Leads backlog' });
        expect(plan).toEqual({ names: { 1: 'Inventory', 8: 'One complete picture of what he…', 10: 'Leads backlog' }, items: 6, total: { done: 3, building: 1, open: 2 }, finished: 1, synced: '2026-11-10 17:14', lanes: [
            { key: '10', name: 'Leads backlog', done: 0, building: 0, open: 2, items: { done: [], building: [], open: ['Thin list', 'z'] }, numbers: { done: [], building: [], open: ['10.1', '10.2'] } },
            { key: '8', name: 'One complete picture of what he…', done: 2, building: 1, open: 0, items: { done: ['a | b', 'y'], building: ['x'], open: [] }, numbers: { done: ['8.1', '8.20'], building: ['8.2'], open: [] } }] });
        expect(view.readPlan(path.join(dir, 'missing.md'))).toBeNull();
        const out = buildView(base([job(2, 'b', 'passed')], { settings: { projects: { 'freelance-desk-watch': { plan: file } } } }));
        expect(out.projects[0].plan.items).toBe(6);
        // a change names its plan item: its card carries the lane, and the lane lists today's live, testing and stuck changes
        const log = path.join(dir, 'rel.jsonl');
        fs.writeFileSync(log, JSON.stringify({ commit: sha('b').slice(0, 8), result: 'live', end: '2026-11-10T10:01:00.000Z' }) + '\n');
        const tied = buildView(base([job(4, 'd', 'failed', { error: 'quick checks failed: Desk parity (exit 1)' }), job(3, 'c', 'checking'), job(2, 'b', 'passed'), job(1, 'a', 'passed')],
            { reader: reader({ a: 'No plan item here', b: 'Went live today. Plan 8.2\n\nTitle: Live one', c: 'Being tested. Plan 8.1\n\nTitle: Testing one', d: 'Broke. Plan 10.1\n\nTitle: Stuck one' }),
                settings: { projects: { 'freelance-desk-watch': { plan: file, laneNames: { 8: 'Picture', 10: 'Leads backlog' }, releaseLog: log } } } })).projects[0];
        const cards = [...tied.attention, ...tied.moving, ...tied.rest];
        expect(cards.every(card => Array.isArray(card.items) && card.items.every(item => /^\d+\.\d+$/.test(item)))).toBe(true);
        expect(cards.find(card => card.lane === 'Leads backlog').items.length).toBeGreaterThan(0);   // its numbers show on the card (Noam 11.11)
        expect(cards.map(card => [card.name, card.lane || ''])).toEqual([['Stuck one', 'Leads backlog'], ['Testing one', 'Picture'], ['Live one', 'Picture'], ['No plan item here', '']]);
        expect(tied.plan.lanes.map(lane => [lane.name, lane.today.map(t => `${t.name}:${t.state}`)])).toEqual([['Leads backlog', ['Stuck one:stuck']], ['Picture', ['Testing one:testing', 'Live one:live']]]);
        expect(tied.plan.names).toBeUndefined();
        // a live change that only mentions "Plan 8.2" is not proof it finished 8.2 (Desk P-0145: 8.131 and 9.63 were false hits)
        expect(tied.plan.lagging).toEqual([]);
        const said = buildView(base([job(3, 'c', 'checking'), job(2, 'b', 'passed')],
            { reader: reader({ b: 'Went live today. Plan 8.2\n\nBuilt: 8.2, 8.1', c: 'Not live yet\n\nBuilt: 10.1' }),
                settings: { projects: { 'freelance-desk-watch': { plan: file, releaseLog: log } } } })).projects[0];
        // 8.2 is said built by a live change and still in progress; 8.1 is already built; 10.1's change is not live
        expect(said.plan.lagging).toEqual([{ item: '8.2', name: 'x', kind: 'building' }]);
        expect(parseMessage('Fix it\n\nBuilt: 13.5, 13.6\nAlso touches Plan 13.2').cited).toEqual(['13.2', '13.5', '13.6']);
        // work an agent announced before saving anything is shown too, with its lane
        const announced = buildView({ ...base([job(2, 'b', 'passed')], { settings: { projects: { 'freelance-desk-watch': { plan: file, laneNames: { 8: 'Picture' } } } } }),
            status: { projects: [{ id: 'freelance-desk-watch', mode: 'sandbox', live: null }], jobs: [], working: [{ project: 'freelance-desk-watch', agent: 'Desk goal agent', title: 'Quick messages', plan: '8.2', started_at: '2026-11-10T10:00:00.000Z' }, { project: 'other', agent: 'X', title: 'Y', plan: '', started_at: '2026-11-10T10:00:00.000Z' }] } }).projects[0];
        expect(announced.building).toEqual([{ key: 'working Desk goal agent', name: 'Quick messages', by: 'Desk goal agent', startedAt: '2026-11-10T10:00:00.000Z', items: ['8.2'], lane: 'Picture' }]);
        expect(buildView(base([job(2, 'b', 'passed')])).projects[0].plan).toBeNull();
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
        expect(project.liveNow).toEqual({ title: 'Work b', name: 'Work b', at: '2026-11-10T11:00:00+02:00' });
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
        expect(work.name).toBe('What he says is filed before any answer');
        expect(work.why).toBe('1 test failed · tried once');
        expect(work.retryJob).toBeNull();               // not the newest saved change: the manager would refuse
    });

    it('offers "Try again" only for the newest saved change, and gives every card a short name', () => {
        const failed = job(9, 'h', 'failed', { error: 'quick checks failed: Desk parity (exit 1)', phases: [{ phase: 'quick', name: 'Desk parity', result: 'failed', seconds: 1, detail: [] }] });
        const input = base([failed]);
        input.status.projects[1].latest = sha('h');
        const [work] = buildView(input).projects[0].attention;
        expect(work.retryJob).toBe(9);
        expect(work.why).toBe('“Desk parity” failed · tried once');
        expect(shortName("The one-line sign says what is true, 'kept as a note', never 'noted'.")).toBe('The one-line sign says what is true');
        expect(shortName('Short. ')).toBe('Short');
        const long = shortName('The same long text pasted into the composer directly after itself is kept once and one quiet line says so');
        expect(long.length).toBeLessThanOrEqual(61);
        expect(long.endsWith('…')).toBe(true);
        expect(long).not.toMatch(/\s…$/);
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

    it('takes an old failed change off "Stuck" once a newer live version contains its fix (Noam 10.11: "what happens to old stuck tasks?")', () => {
        const log = path.join(dir, 'releases.jsonl');
        fs.writeFileSync(log, `${JSON.stringify({ commit: sha('b').slice(0, 8), result: 'live', end: '2026-11-10T11:00:00+02:00' })}\n`);
        const settings = { projects: { 'freelance-desk-watch': { releaseLog: log } } };
        const fixed = buildView(base([job(2, 'b', 'passed'), job(1, 'a', 'failed', { error: 'full checks failed: Core suite (exit 1)' })], { settings })).projects[0];
        expect(fixed.attention).toHaveLength(0);
        expect(fixed.headline.text).toBe('Nothing is broken. Everything that was saved is live.');
        const after = buildView(base([job(2, 'b', 'failed', { error: 'full checks failed: Core suite (exit 1)' }), job(1, 'a', 'passed')],
            { settings: { projects: { 'freelance-desk-watch': { releaseLog: path.join(dir, 'none.jsonl') } } } })).projects[0];
        expect(after.attention.map(work => work.title)).toEqual(['Work b']);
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
