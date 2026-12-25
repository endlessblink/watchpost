// projects.json: a half-written file read as "no projects", and the next save deleted them all (found 25.12.2026).
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

let s;
beforeAll(async () => { s = await liveServer({ one: '# one\n', two: '# two\n' }); }, 60000);
afterAll(() => s?.stop());
const names = () => JSON.parse(fs.readFileSync(s.registry, 'utf8')).projects.map(p => p.name);

describe('the projects registry', () => {
    it('is never saved over when it cannot be read', async () => {
        const good = fs.readFileSync(s.registry, 'utf8');
        const half = good.slice(0, good.length / 2);
        fs.writeFileSync(s.registry, half);
        try {
            const r = await s.post('/api/projects', { name: 'three', root: s.home });
            expect(r.status).toBe(500);
            expect(r.body.error).toMatch(/nothing was saved/);
            expect(fs.readFileSync(s.registry, 'utf8')).toBe(half);
        } finally { fs.writeFileSync(s.registry, good); }
    });
    it('keeps each project once when a new order names one twice', async () => {
        expect((await s.post('/api/projects/reorder', { order: ['two', 'two'] })).status).toBe(200);
        expect(names()).toEqual(['two', 'one']);
    });
    it('saves through a link, and leaves no temporary file', async () => {
        const real = `${s.home}/registry.json`;
        fs.renameSync(s.registry, real); fs.symlinkSync(real, s.registry);
        expect((await s.post('/api/projects', { name: 'three', root: s.home })).status).toBe(201);
        expect(fs.lstatSync(s.registry).isSymbolicLink()).toBe(true);
        expect(names()).toEqual(['two', 'one', 'three']);
        expect([...fs.readdirSync(s.app), ...fs.readdirSync(s.home)].filter(f => f.endsWith('.tmp'))).toEqual([]);
    });
});
