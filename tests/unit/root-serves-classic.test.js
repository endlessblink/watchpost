// Noam 20.12.2026: "ככה זה נראה במקור וצריך להיראות" — Watchpost opens on the old look (classic.html), the Hebrew home at /home.html.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const server = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');

describe('the address Watchpost opens on', () => {
  it('serves the old look at / before the static fallback would pick index.html', () => {
    const root = server.indexOf("app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'classic.html')))");
    const fallback = server.indexOf('app.use(express.static(__dirname))');
    expect(root).toBeGreaterThan(-1);
    expect(root).toBeLessThan(fallback);
  });
  it('the page served at / has the icon rail with Projects inside it (Noam 21.12.2026, "מבחני ריגרסיה")', () => {
    const page = readFileSync(new URL('../../classic.html', import.meta.url), 'utf8');
    expect(page).toContain('<aside class="rail"');
    expect(page).toMatch(/<button class="tab[^"]*" data-panel="projects"/);
    expect(page).toContain('<iframe data-src="controlroom/index.html" title="Projects">');
  });
  it('keeps the Hebrew home reachable at /home.html', () => {
    expect(server).toContain("app.get('/home.html', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')))");
  });
});
