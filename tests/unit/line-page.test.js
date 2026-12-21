// Assembly Line (פס ייצור) is its own item in Watchpost's side menu (Noam 20.12.2026: "צריך גישה לפס הייצור מהאייקונים של
// הצד בווטצ'פוסט בקלות", "זה לא צריך להיות בתוך projects"): its own page, an item in both menus, gone from Projects.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { route, SCREENS } from '../../home/model.mjs';

const ROOT = path.resolve(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ICON = '<path d="M6 16h12a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 1 0-5zM8 18.5h.01M12 18.5h.01M16 18.5h.01"/><rect x="11" y="7" width="7" height="6" rx="1"/><path d="M8 10H3M5 8l-2 2 2 2"/>';

describe('Assembly Line on its own screen', () => {
  it('has its own Hebrew page with everything the section had', () => {
    const html = read('line/index.html');
    expect(html).toMatch(/<html lang="he" dir="rtl">/);
    expect(html).toContain('<title>פס ייצור</title>');
    // calm layout (21.12.2026): waiting, suggestions, switches (off folded, search), history folded
    for (const id of ['linePill', 'lineWait', 'lineWaitList', 'lineSuggest', 'lineSuggestList', 'lineSearch', 'lineSearchBtn', 'lineTiles', 'lineResults', 'lineAddBtn', 'lineHiddenBtn', 'lineRecent', 'lineError']) expect(html).toContain(`id="${id}"`);
    expect(html).toMatch(/<details class="line-sec line-fold" id="lineSuggest" hidden>/);
    expect(html).toMatch(/<details class="line-sec line-fold" id="lineRecent" hidden>/);
    expect(html).toContain('href="../dusk-tokens.css"');
    expect(html).toContain('<script src="model.js"></script>');
    const js = read('line/line.js');
    expect(js).toContain("apiFetch('/api/assembly-line/projects')");
    expect(js).toContain("'/api/assembly-line/projects/' + encodeURIComponent(p.project)");
    expect(js).toContain("'/api/assembly-line/suggestions/' + encodeURIComponent(row.dataset.project)");
    expect(js).toContain('לא נשמר. אפשר לנסות שוב.');
    expect(read('line/line.css')).toContain('.line-switch:checked');
    expect(read('line/line.css')).toContain('.line-tiles{display:grid');
    expect(js).toContain("M.groupByCategory(all)");
    expect(js).toContain("M.toggleHidden(store, cat)");
  });

  it('is no longer a section of Projects', () => {
    expect(read('controlroom/index.html')).not.toMatch(/lineSection|line-switch|assembly-line/);
    expect(read('controlroom/dusk.css')).not.toMatch(/\.line-/);
  });

  it('is an item in the classic icon rail, with the conveyor icon, opening /line/', () => {
    const classic = read('classic.html');
    expect(classic).toMatch(/<button class="tab line" data-panel="line"[^>]*aria-label="פס ייצור"/);
    expect(classic).toContain(ICON);
    expect(classic).toMatch(/<div id="line" class="panel">\s*<iframe data-src="\/line\/"/);
  });

  it('is an item in the home menu, near the top, and #line opens it', () => {
    const app = read('home/app.js');
    expect(app).toContain("['waiting', 'מחכה לך'], ['line', 'פס ייצור']");
    expect(app).toContain(ICON);
    expect(app).toContain('src="/line/?in=home"');
    expect(SCREENS.indexOf('line')).toBe(1);
    expect(route('#line')).toEqual({ screen: 'line' });
  });
});
