// Noam 21.12.2026: "מבחני ריגרסיה" for what broke: the old look at the main address, the side menu, the projects list on
// the hub. The other tests read the source text; these open a throwaway Watchpost in a real browser and look at it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { findPlaywright, startWatchpost } from './browser-app.js';

const playwright = findPlaywright();
if (!playwright) console.warn('[browser-regression] SKIPPED: Playwright is not installed here (npm install -g playwright)');

// On the hub this project's task tool does not exist (21.12.2026: it emptied the whole list).
const BROKEN = { name: 'imaginebox', root: '/missing/imaginebox', masterPlan: '/missing/imaginebox/MASTER_PLAN.md', planDoor: true, planCategory: 'imagine-box' };
// The side menu, top to bottom, with a text each screen shows once it really loaded.
const MENU = [['line', 'פס ייצור'], ['builds', 'Releases'], ['factory', 'AI Work Factory'], ['projects', 'Projects'], ['kanban', 'Board'], ['flow', 'Flow'],
    ['docs', 'Docs'], ['skills', 'Skills'], ['stats', 'Stats'], ['health', 'Health'], ['vps', 'Server'], ['bots', 'Bots']];
const CDNS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'd3js.org', 'unpkg.com', 'cdn.jsdelivr.net'];

describe.skipIf(!playwright)('Watchpost in a real browser', () => {
    let wp, browser, context, page, pageErrors, outside;
    const screen = (id) => page.frameLocator(`#${id} iframe`);
    const boardShows = (title) => screen('kanban').getByText(title, { exact: true }).first().waitFor();
    const pickerNames = () => page.locator('.project-switcher-item-name').allTextContents();
    const openPicker = async () => {
        await page.click('#active-project-badge');
        await page.locator('.project-switcher-item').first().waitFor();
    };

    beforeAll(async () => {
        wp = await startWatchpost({ extra: [BROKEN] });
        browser = await playwright.chromium.launch();
    }, 60000);
    afterAll(async () => {
        await browser?.close();
        await wp?.stop();
    });

    beforeEach(async () => {
        context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        page = await context.newPage();
        page.setDefaultTimeout(10000);
        pageErrors = [];
        outside = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        // Nothing leaves this machine, and every address that is not this Watchpost is written down.
        await context.route(url => /^https?:$/.test(url.protocol) && url.origin !== wp.base, route => {
            outside.push(new URL(route.request().url()).host);
            return route.abort();
        });
        await fetch(`${wp.base}/api/projects/alpha/activate`, { method: 'POST' }); // every test starts on alpha
        await page.goto(wp.base);
    });
    afterEach(() => context?.close());

    it('opens on the old look: a dark page, the icon menu on the left, the board', async () => {
        await boardShows('Alpha first task');
        expect(await page.locator('html').getAttribute('dir')).not.toBe('rtl');
        expect(await page.locator('.rail').boundingBox()).toMatchObject({ x: 0, y: 0, width: 64, height: 900 });
        expect(await page.locator('.project-bar').boundingBox()).toMatchObject({ x: 64, y: 0, height: 72 });
        const board = await page.locator('#kanban iframe').boundingBox();
        expect(board).toMatchObject({ x: 64, y: 72, width: 1376, height: 828 });
        // The stylesheets arrived and are dark: without them the page is white and the menu is a list of buttons.
        const [r, g, b] = (await page.locator('.rail').evaluate(el => getComputedStyle(el).backgroundColor)).match(/\d+/g).map(Number);
        expect(Math.max(r, g, b)).toBeLessThan(70);
    });

    it('has every icon in the side menu, in order, visible and inside the window', async () => {
        const tabs = page.locator('.rail .tab');
        expect(await tabs.evaluateAll(all => all.map(t => t.dataset.panel))).toEqual(MENU.map(([id]) => id));
        for (const [id] of MENU) {
            const tab = await page.locator(`.tab[data-panel="${id}"]`).boundingBox();
            const icon = await page.locator(`.tab[data-panel="${id}"] svg`).boundingBox();
            expect(tab, id).toMatchObject({ width: 44, height: 44 });
            expect(tab.y + tab.height, id).toBeLessThan(900);
            expect(icon, id).toMatchObject({ width: 20, height: 20 });
        }
    });

    it('opens every screen from its icon, without an error on the page', async () => {
        for (const [id, text] of MENU) {
            pageErrors.length = 0;
            await page.click(`.tab[data-panel="${id}"]`);
            await screen(id).getByText(text).first().waitFor();
            expect(await page.locator('.panel:visible').evaluateAll(all => all.map(p => p.id)), id).toEqual([id]);
            expect(await page.locator('.tab.active').getAttribute('data-panel')).toBe(id);
            // Docs draws with a library from the internet, which this test blocks; its error can come when the next screen is open.
            if (id !== 'docs') expect(pageErrors.filter(e => e !== 'mermaid is not defined'), id).toEqual([]);
        }
        // A screen talks only to the Watchpost it came from. Health asked localhost:6010, so on the hub it was dead.
        expect(outside.filter(host => !CDNS.includes(host))).toEqual([]);
    }, 60000);

    it('lists every project in the picker and on the Projects screen, also when one cannot load', async () => {
        await openPicker();
        expect((await pickerNames()).sort()).toEqual(['alpha', 'beta', 'imaginebox']);
        await page.getByText('Archived', { exact: true }).click();
        expect((await pickerNames()).sort()).toEqual(['alpha', 'beta', 'imaginebox', 'old']);
        await page.click('#project-switcher-manage');
        for (const name of ['alpha', 'beta', 'imaginebox']) await screen('projects').getByText(name, { exact: true }).first().waitFor();
    });

    it('changes project from the picker and from a card, and the board follows', async () => {
        await boardShows('Alpha first task');
        await openPicker();
        await page.fill('#project-switcher-search', 'bet');
        expect(await pickerNames()).toEqual(['beta']);
        await page.keyboard.press('Enter');
        await boardShows('Beta only task');
        expect(await page.textContent('#bar-name')).toBe('beta');
        await page.click('.tab[data-panel="projects"]');
        await screen('projects').getByText('alpha', { exact: true }).first().click();
        await boardShows('Alpha first task');
        expect(await page.textContent('#bar-name')).toBe('alpha');
    });

    // 27.12.2026: the server's "project changed" event reloaded the board's still empty frame, which cancelled the load
    // that had just started, and the board stayed empty. Here the event comes exactly then.
    it('shows the board after a switch from a card, also when the server event comes while it loads', async () => {
        await boardShows('Alpha first task');
        await page.click('.tab[data-panel="projects"]');
        const card = screen('projects').getByText('beta', { exact: true }).first();
        await card.waitFor();
        let sent = false;
        await page.route('**/kanban/index.html*', async route => {
            if (!sent) {
                sent = true;
                await page.evaluate(() => evtSource.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'project-changed', project: { name: 'beta' } }) })));
                await new Promise(r => setTimeout(r, 300));
            }
            await route.continue().catch(() => {}); // a newer load may have replaced this one
        });
        await card.click();
        await boardShows('Beta only task');
        expect(sent).toBe(true);
    });

    it('stays on the picked project when a status answer from before the switch comes late', async () => {
        await boardShows('Alpha first task');
        await page.waitForFunction(() => activeProjectName === 'alpha');
        let release;
        const switched = new Promise(r => { release = r; });
        let asked;
        const waiting = new Promise(r => { asked = r; });
        let held = false;
        await page.route('**/api/status', async route => {
            // only the page's own question: the board in its frame asks too
            if (held || route.request().frame() !== page.mainFrame()) return route.continue();
            held = true;
            const old = await route.fetch();
            asked();
            await switched;
            await route.fulfill({ response: old });
        });
        const late = page.evaluate(() => syncActiveProject());
        await waiting;
        await openPicker();
        await page.fill('#project-switcher-search', 'bet');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => activeProjectName === 'beta');
        release();
        await late;
        expect(await page.textContent('#bar-name')).toBe('beta');
        await boardShows('Beta only task');
    });

    it('fits a phone: the menu at the bottom, every icon reachable, the picker inside the window', async () => {
        await page.setViewportSize({ width: 390, height: 800 });
        const rail = await page.locator('.rail').boundingBox();
        expect(rail).toMatchObject({ x: 0, width: 390 });
        expect(rail.y + rail.height).toBe(800);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
        await page.click('.tab[data-panel="bots"]');
        await screen('bots').getByText('Bots').first().waitFor();
        await openPicker();
        const picker = await page.locator('#project-switcher-popover').boundingBox();
        expect(picker.x).toBeGreaterThanOrEqual(0);
        expect(picker.x + picker.width).toBeLessThanOrEqual(390);
    });

    it('keeps the Hebrew home at /home.html', async () => {
        await page.goto(`${wp.base}/home.html`);
        await page.getByText('מחכה לך').first().waitFor();
        expect(await page.locator('html').getAttribute('dir')).toBe('rtl');
    });

    it('shows the same numbers on Stats as on the board', async () => {
        await page.click('.tab[data-panel="stats"]');
        await screen('stats').locator('#activeWorkList').getByText('Alpha first task').waitFor();
        expect(await screen('stats').locator('#completionRate').textContent()).toBe('33%');
        expect(await screen('stats').locator('#activeCount').textContent()).toBe('2');
        expect(await screen('stats').locator('#completedList .t').allTextContents()).toEqual(['Alpha finished task']);
        expect(await screen('stats').locator('#workNextList .t').allTextContents()).toEqual(['Alpha second task']);
    });

    it('keeps a note, its tick and its removal after a reload', async () => {
        const notes = () => screen('projects').locator('.note-item');
        const saved = (method) => page.waitForResponse(r => r.url().includes('/api/notes') && r.request().method() === method && r.ok());
        await page.click('.tab[data-panel="projects"]');
        await screen('projects').locator('#noteInput').fill('Buy milk');
        await Promise.all([saved('POST'), page.keyboard.press('Enter')]);
        await page.reload();
        await notes().getByText('Buy milk').waitFor();
        await Promise.all([saved('PATCH'), notes().locator('.note-check').click()]);
        await page.reload();
        await notes().locator('.note-text.done').waitFor();
        await notes().hover();
        await Promise.all([saved('DELETE'), notes().locator('.note-delete').click()]);
        await page.reload();
        await screen('projects').getByText('No notes yet').waitFor();
    });

    it('gives the text back when a note cannot be saved', async () => {
        await context.route('**/api/notes', route => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: {} }) : route.continue()));
        await page.click('.tab[data-panel="projects"]');
        await screen('projects').locator('#noteInput').fill('Do not lose me');
        await page.keyboard.press('Enter');
        await screen('projects').getByText('Note not saved, try again').waitFor();
        expect(await screen('projects').locator('#noteInput').inputValue()).toBe('Do not lose me');
        expect(await screen('projects').locator('.note-item').count()).toBe(0);
    });

    it('starts a task from its card, and the plan file says so', async () => {
        const planFile = path.join(wp.dir, 'projects/alpha/MASTER_PLAN.md');
        await screen('kanban').getByText('Alpha second task', { exact: true }).first().click();
        await Promise.all([page.waitForResponse(r => r.url().includes('/api/task/TASK-2/status') && r.ok()), screen('kanban').locator('#modalStartBtn').click()]);
        expect(fs.readFileSync(planFile, 'utf8')).toMatch(/TASK-2 \| Alpha second task \| P2 \| IN PROGRESS/);
    });

    it('frees a task back to planned, never to done', async () => {
        const planFile = path.join(wp.dir, 'projects/alpha/MASTER_PLAN.md');
        await boardShows('Alpha first task');
        const board = await (await page.$('#kanban iframe')).contentFrame();
        await board.evaluate(() => window.freeBead('TASK-1'));
        expect(fs.readFileSync(planFile, 'utf8')).toMatch(/TASK-1 \| Alpha first task \| P1 \| (PLANNED|PENDING|TODO)/);
    });

    it('saves a dropped card once, also after the board was drawn again', async () => {
        await boardShows('Alpha finished task');
        await screen('kanban').getByRole('button', { name: 'Refresh' }).click();
        await page.waitForTimeout(500);
        await boardShows('Alpha finished task');
        const saves = [];
        page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/api/task/TASK-3/status')) saves.push(r.postDataJSON().status); });
        await screen('kanban').getByText('Alpha finished task', { exact: true }).first().dragTo(screen('kanban').locator('#column-review'), { force: true });
        await screen('kanban').locator('#column-review').getByText('Alpha finished task').waitFor();
        await page.waitForTimeout(1000);
        expect(saves).toEqual(['review']);
    });

    it('says a project was not measured instead of giving it a zero', async () => {
        await page.click('.tab[data-panel="health"]');
        await screen('health').locator('#scanBtn').click();
        await screen('health').getByText('Nothing here could be checked').waitFor({ timeout: 30000 });
        expect(await screen('health').locator('#scoreValue').textContent()).toBe('--');
        expect(await screen('health').locator('#scoreGrade').textContent()).toBe('Not measured');
    }, 60000);
});
