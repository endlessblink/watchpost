// Docs and skills of a project that is not the active one: the list showed them, opening one said "not found" (25.12.2026).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { liveServer } = require('./live-server');

let s;
beforeAll(async () => {
    s = await liveServer({ active: '# active\n', second: '# second\n' });
    for (const [name, root] of Object.entries(s.roots)) {
        for (const [file, text] of [['docs/guide.md', `# guide of ${name}\n`], ['.claude/skills/build/SKILL.md', `skill of ${name}\n`]]) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), text);
        }
    }
    fs.writeFileSync(path.join(s.roots.second, 'docs/only-here.md'), '# only here\n');
}, 60000);
afterAll(() => s?.stop());

describe('a page about one project reads that project', () => {
    it('opens every doc its list shows', async () => {
        const { body } = await s.get('/api/docs?project=second');
        expect(body.nodes.map(n => n.path).sort()).toEqual(['guide.md', 'only-here.md']);
        for (const n of body.nodes) expect(await s.get(`/api/docs/content?project=second&path=${n.path}`)).toMatchObject({ status: 200, body: { content: `# ${n.title}\n` } });
        expect((await s.get('/api/docs/content?project=second&path=guide.md')).body.content).toBe('# guide of second\n');
        expect((await s.get('/api/docs/analytics?project=second&path=only-here.md')).body.fileMeta).not.toBeNull();
    });
    it('opens its own skill', async () => {
        expect((await s.get('/api/skills/content?project=second&name=build')).body.content).toBe('skill of second\n');
        expect((await s.get('/api/skills/analytics?project=second&name=build')).body.fileMeta.size).toBe('skill of second\n'.length);
    });
    it('still reads the active project when none is named', async () => {
        expect((await s.get('/api/docs/content?path=guide.md')).body.content).toBe('# guide of active\n');
        expect((await s.get('/api/docs/content?path=../MASTER_PLAN.md')).status).toBe(400);
    });
});
