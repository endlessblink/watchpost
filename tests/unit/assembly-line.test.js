// Assembly Line switches (Noam 14.12.2026): which projects the PC runner works on, picked in Watchpost.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const al = require('../../modules/assembly-line');

const repos = { '/p/coach': 'endlessblink/claude---conquer', '/p/box': 'endlessblink/imaginebox', '/p/old': 'endlessblink/old', '/p/none': null };
const repoOf = root => repos[root] ?? null;
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-al-')), 'assembly-line.json');

function fakeApp() {
    const routes = {};
    const app = { get: (u, ...h) => { routes[`GET ${u}`] = h.at(-1); }, post: (u, ...h) => { routes[`POST ${u}`] = h.at(-1); } };
    const call = (key, req) => new Promise(resolve => {
        let status = 200;
        const res = { set: () => res, status: n => { status = n; return res; }, json: body => resolve({ status, body }) };
        routes[key]({ params: {}, body: {}, ...req }, res);
    });
    return { app, call };
}

describe('Assembly Line selection', () => {
    it('reads GitHub owner/name from every remote spelling', () => {
        expect(al.githubRepo('https://github.com/endlessblink/claude---conquer.git\n')).toBe('endlessblink/claude---conquer');
        expect(al.githubRepo('git@github.com:endlessblink/desk.git')).toBe('endlessblink/desk');
        expect(al.githubRepo('/media/x/repo')).toBeNull();
    });

    it('a project not in the file is off; nothing defaults to on', () => {
        const projects = [{ name: 'imaginebox', root: '/p/box' }, { name: 'no-repo', root: '/p/none' }];
        const list = al.listSelection(projects, { projects: {}, changes: [] }, repoOf);
        expect(list).toEqual([expect.objectContaining({ project: 'imaginebox', on: false, repo: 'endlessblink/imaginebox' })]);
    });

    it('a renamed project stays on: found by alias, then by folder', () => {
        const store = { projects: { 'claude-and-conquer': { on: true, root: '/p/coach', label: 'Health Coach' } }, changes: [] };
        const byAlias = al.listSelection([{ name: 'health-coach', aliases: ['claude-and-conquer'], root: '/p/coach' }], store, repoOf);
        expect(byAlias[0]).toMatchObject({ project: 'health-coach', on: true, label: 'Health Coach' });
        const byRoot = al.listSelection([{ name: 'health-coach', root: '/p/coach' }], store, repoOf);
        expect(byRoot[0]).toMatchObject({ project: 'health-coach', on: true });
    });

    it('gives the runner previous repo names too, so a half-done GitHub rename never reads as off', () => {
        const store = { projects: { coach: { on: true, root: '/p/coach', previousRepos: ['endlessblink/claude---conquer', 'endlessblink/health-coach'] } }, changes: [] };
        const [row] = al.listSelection([{ name: 'coach', root: '/p/coach' }], store, repoOf);
        expect(row.repos).toEqual(['endlessblink/claude---conquer', 'endlessblink/health-coach']);
    });

    it('lists archived or repo-less projects only while on, on ones first', () => {
        const store = { projects: { old: { on: true, root: '/p/old' } }, changes: [] };
        const projects = [{ name: 'imaginebox', root: '/p/box' }, { name: 'old', root: '/p/old', archived: true }, { name: 'gone', root: '/p/x', archived: true }];
        expect(al.listSelection(projects, store, repoOf).map(p => p.project)).toEqual(['old', 'imaginebox']);
    });

    it('one row per repo (the one on, else the top folder), and only the owner\'s own repos', () => {
        const map = { '/r': 'me/tool', '/r/sub': 'me/tool', '/r/sub2': 'me/tool', '/c': 'someone/comfy-node' };
        const projects = [{ name: 'sub', root: '/r/sub' }, { name: 'top', root: '/r' }, { name: 'comfy', root: '/c' }, { name: 'sub2', root: '/r/sub2' }];
        const none = al.listSelection(projects, { projects: {}, changes: [] }, r => map[r], { owner: 'Me' });
        expect(none.map(p => p.project)).toEqual(['top']);
        const sub2On = al.listSelection(projects, { projects: { sub2: { on: true } }, changes: [] }, r => map[r], { owner: 'me' });
        expect(sub2On.map(p => [p.project, p.on])).toEqual([['sub2', true]]);
    });

    it('the owner is Watchpost\'s own, else the one most switched-on projects share', () => {
        const map = { '/wp': 'me/watchpost', '/a': 'me/a', '/b': 'me/b', '/c': 'them/c' };
        expect(al.ownOwner(r => map[r], { dir: '/wp' })).toBe('me');
        const store = { projects: { a: { on: true }, b: { on: true }, c: { on: true } } };
        const projects = [{ name: 'a', root: '/a' }, { name: 'b', root: '/b' }, { name: 'c', root: '/c' }];
        expect(al.ownOwner(r => map[r], { dir: '/nogit', projects, store })).toBe('me');
        expect(al.ownOwner(() => null, { dir: '/nogit' })).toBeNull();
    });

    it('moves an entry to the new name when it is switched after a rename', () => {
        const store = { projects: { 'claude-and-conquer': { on: true, root: '/p/coach', label: 'Health Coach' } }, changes: [] };
        al.setOn(store, { name: 'health-coach', aliases: ['claude-and-conquer'], root: '/p/coach' }, false, 'noam', 'T');
        expect(store.projects).toEqual({ 'health-coach': { on: false, root: '/p/coach', label: 'Health Coach', at: 'T', by: 'noam' } });
        expect(store.changes[0]).toEqual({ project: 'health-coach', on: false, at: 'T', by: 'noam' });
    });
});

describe('Assembly Line routes', () => {
    const projects = { projects: [{ name: 'imaginebox', root: '/p/box' }] };

    it('only Noam or a Watchpost page can switch; an agent key and no key are refused', async () => {
        const file = tmpFile();
        for (const [by, status] of [['agent', 403], [null, 403], ['page', 200], ['noam', 200]]) {
            const { app, call } = fakeApp();
            al.mountAssemblyLineRoutes(app, { readProjects: () => projects, who: () => by, file, repoOf, express: { json: () => null } });
            const r = await call('POST /api/assembly-line/projects/:name', { params: { name: 'imaginebox' }, body: { on: by === 'page' } });
            expect(r.status).toBe(status);
        }
        expect(al.readStore(file).projects.imaginebox).toMatchObject({ on: false, by: 'noam' });
        expect(al.readStore(file).changes.map(c => c.on)).toEqual([false, true]);
    });

    it('refuses a body that is not on/off and a project Watchpost does not know, and writes nothing', async () => {
        const file = tmpFile();
        const { app, call } = fakeApp();
        al.mountAssemblyLineRoutes(app, { readProjects: () => projects, who: () => 'noam', file, repoOf, express: { json: () => null } });
        expect((await call('POST /api/assembly-line/projects/:name', { params: { name: 'imaginebox' }, body: { on: 'yes' } })).status).toBe(400);
        expect((await call('POST /api/assembly-line/projects/:name', { params: { name: 'nope' }, body: { on: true } })).status).toBe(404);
        expect(fs.existsSync(file)).toBe(false);
    });

    it('GET lists what is stored', async () => {
        const file = tmpFile();
        al.writeStore(file, { projects: { imaginebox: { on: true, root: '/p/box' } }, changes: [] });
        const { app, call } = fakeApp();
        al.mountAssemblyLineRoutes(app, { readProjects: () => projects, who: () => null, file, repoOf, express: { json: () => null } });
        const r = await call('GET /api/assembly-line/projects', {});
        expect(r.body.projects).toEqual([expect.objectContaining({ project: 'imaginebox', on: true, repos: ['endlessblink/imaginebox'] })]);
    });
});

// Noam 14.12.2026, after life-boat was on but never ran (never pushed, the live bot ran from an old August copy):
// "זה משהו שאנחנו צריכים לזהות. אם אני פעיל בפרויקט, אז אולי אסמבלי ... צריך להציע לי להוסיף אותו".
describe('Assembly Line suggestions: active projects the line does not cover', () => {
    const NOW = Date.parse('2026-12-14T22:00:00Z');
    const covFile = data => { const f = tmpFile().replace('assembly-line.json', 'coverage.json'); fs.writeFileSync(f, JSON.stringify(data)); return f; };
    const lifeBoat = { project: 'life-boat', root: '/p/lb', repo: 'endlessblink/life-boat', active_at: NOW / 1000 - 60,
        gaps: [{ code: 'unpushed', text: '1 שמירות לא עלו לגיטהאב' }, { code: 'runs_elsewhere', text: 'מה שרץ חי רץ מעותק ישן אחר' }] };
    const coverage = { at: NOW / 1000 - 600, projects: [lifeBoat, { project: 'imaginebox', root: '/p/box', gaps: [] },
        { project: 'income-zen', root: '/p/iz', repo: null, gaps: [{ code: 'no_git', text: 'אין לו git' }] }] };
    const projects = { projects: [{ name: 'life-boat', root: '/p/lb' }, { name: 'imaginebox', root: '/p/box' }, { name: 'income-zen', root: '/p/iz' }] };
    const mount = (opts) => {
        const { app, call } = fakeApp();
        al.mountAssemblyLineRoutes(app, { readProjects: () => projects, repoOf, now: () => NOW, express: { json: () => null }, ...opts });
        return call;
    };

    it('lists only projects with a gap; nothing from an old answer', () => {
        expect(al.listSuggestions(coverage, al.readStore('/none'), NOW).map(s => s.project)).toEqual(['life-boat', 'income-zen']);
        expect(al.listSuggestions({ ...coverage, at: NOW / 1000 - 4 * 3600 }, al.readStore('/none'), NOW)).toEqual([]);
        expect(al.listSuggestions(null, al.readStore('/none'), NOW)).toEqual([]);
    });

    it('GET returns the suggestions beside the switches', async () => {
        const call = mount({ who: () => null, file: tmpFile(), coverage: covFile(coverage) });
        const r = await call('GET /api/assembly-line/projects', {});
        expect(r.body.suggestions.map(s => [s.project, s.gaps.length])).toEqual([['life-boat', 2], ['income-zen', 1]]);
        expect(r.body.coverageAt).toBe(coverage.at);
    });

    it('"add" turns the switch on, opens one connect task with the reasons, and keeps showing it as added', async () => {
        const file = tmpFile();
        const tasks = [];
        const call = mount({ who: () => 'page', file, coverage: covFile(coverage), addTask: t => { tasks.push(t); return { id: 'T-011', title: t.title }; } });
        const r = await call('POST /api/assembly-line/suggestions/:name', { params: { name: 'life-boat' }, body: { action: 'add' } });
        expect(r.body).toEqual({ project: 'life-boat', on: true, task: { id: 'T-011', title: 'לחבר את life-boat לפס הייצור' } });
        expect(tasks[0].key).toBe('assembly-line-connect-life-boat');
        expect(tasks[0].why).toContain('1 שמירות לא עלו לגיטהאב; מה שרץ חי רץ מעותק ישן אחר');
        const store = al.readStore(file);
        expect(store.projects['life-boat']).toMatchObject({ on: true, by: 'noam (Watchpost page)' });
        const get = await call('GET /api/assembly-line/projects', {});
        expect(get.body.suggestions[0].added).toMatchObject({ task: { id: 'T-011' }, switchedOn: true });
    });

    it('"add" for a project with no repo opens the task but switches nothing', async () => {
        const file = tmpFile();
        const call = mount({ who: () => 'noam', file, coverage: covFile(coverage), addTask: t => ({ id: 'T-012', title: t.title }) });
        const r = await call('POST /api/assembly-line/suggestions/:name', { params: { name: 'income-zen' }, body: { action: 'add' } });
        expect(r.body.on).toBe(false);
        expect(al.readStore(file).projects).toEqual({});
    });

    it('"later" hides it for 30 days', async () => {
        const file = tmpFile();
        const cov = covFile(coverage);
        const call = mount({ who: () => 'noam', file, coverage: cov });
        await call('POST /api/assembly-line/suggestions/:name', { params: { name: 'life-boat' }, body: { action: 'later' } });
        const at = ms => ({ ...coverage, at: ms / 1000 });
        expect(al.listSuggestions(at(NOW + 29 * 864e5), al.readStore(file), NOW + 29 * 864e5).map(s => s.project)).toEqual(['income-zen']);
        expect(al.listSuggestions(at(NOW + 31 * 864e5), al.readStore(file), NOW + 31 * 864e5).map(s => s.project)).toEqual(['life-boat', 'income-zen']);
    });

    it('an agent cannot act on a suggestion; a failed task writes nothing; unknown names and actions are refused', async () => {
        const file = tmpFile();
        const cov = covFile(coverage);
        const agent = mount({ who: () => 'agent', file, coverage: cov });
        expect((await agent('POST /api/assembly-line/suggestions/:name', { params: { name: 'life-boat' }, body: { action: 'add' } })).status).toBe(403);
        const noam = mount({ who: () => 'noam', file, coverage: cov, addTask: () => { throw new Error('plan-db down'); } });
        expect((await noam('POST /api/assembly-line/suggestions/:name', { params: { name: 'life-boat' }, body: { action: 'add' } })).status).toBe(500);
        expect((await noam('POST /api/assembly-line/suggestions/:name', { params: { name: 'imaginebox' }, body: { action: 'add' } })).status).toBe(404);
        expect((await noam('POST /api/assembly-line/suggestions/:name', { params: { name: 'life-boat' }, body: { action: 'go' } })).status).toBe(400);
        expect(fs.existsSync(file)).toBe(false);
    });
});

// Noam 15.12.2026: "למה הדברים האלה שנופלים מתישהו לא חוזרים אף פעם לבד?" ... "משהו פומבי שקל להבין ... שאני יכול לראות
// אותו עובד בצורה פשוטה ולא מספימה". Assembly Line's reviver writes reviver-status.json; the page shows one calm card.
describe('Assembly Line reviver card', () => {
    const NOW = Date.parse('2026-12-15T22:00:00Z');
    const revFile = data => { const f = tmpFile().replace('assembly-line.json', 'reviver-status.json'); fs.writeFileSync(f, JSON.stringify(data)); return f; };
    const status = {
        at: NOW / 1000 - 300, mode: 'observe',
        watching: [
            { repo: 'endlessblink/watchpost', pr: 7, class: 'red', why: 'red: check', stalled_min: 1300, note: null, waits_on_noam: false },
            { repo: 'endlessblink/desk', pr: 274, class: 'green', why: 'green', stalled_min: 900, note: 'the Desk is merged by its own keeper; reported only', waits_on_noam: false },
            { repo: 'endlessblink/app', pr: 3, class: 'red', why: 'still red after 2 tries', stalled_min: 500, note: 'waits on Noam', waits_on_noam: true },
        ],
        recent: Array.from({ length: 14 }, (_, i) => ({ time: '2026-12-15T23:32:20+0200', repo: 'endlessblink/watchpost', pr: i, class: 'red',
            action: 'session', mode: 'observe', outcome: 'would do this' })),
    };

    it('reads the status: counts, what waits on Noam, the last 10 things it did', () => {
        const r = al.readReviver(revFile(status), NOW);
        expect(r).toMatchObject({ mode: 'observe', running: true, watching: 3, handsOff: 1 });
        expect(r.waiting).toEqual([{ repo: 'app', slug: 'endlessblink/app', pr: 3, class: 'red', why: 'still red after 2 tries', stalledMin: 500 }]);
        expect(r.recent).toHaveLength(10);
        expect(r.recent[0]).toMatchObject({ repo: 'watchpost', action: 'session', mode: 'observe' });
    });

    it('an old file says it is not running; no file shows nothing', () => {
        expect(al.readReviver(revFile({ ...status, at: NOW / 1000 - 2 * 3600 }), NOW).running).toBe(false);
        expect(al.readReviver('/none/reviver-status.json', NOW)).toBeNull();
    });

    it('GET /api/assembly-line/projects carries it beside the switches', async () => {
        const { app, call } = fakeApp();
        al.mountAssemblyLineRoutes(app, { readProjects: () => ({ projects: [] }), repoOf, now: () => NOW, express: { json: () => null },
            who: () => null, file: tmpFile(), coverage: '/none', reviver: revFile(status) });
        const r = await call('GET /api/assembly-line/projects', {});
        expect(r.body.reviver).toMatchObject({ mode: 'observe', running: true, watching: 3 });
    });
});
