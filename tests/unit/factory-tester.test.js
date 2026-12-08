// Stage 11: the rules on the browser test a tester writes (the factory runs it; the agent never decides).
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { vetTest } = require('../../modules/factory/tester.js');

const good = "const { test, expect } = require('playwright/test');\ntest('x', async ({ page }) => { await page.goto(process.env.FACTORY_APP_URL);\n// scenario 1\nawait expect(page.getByText('A')).toBeVisible();\n// scenario 2\nawait expect(page.getByText('B')).toBeVisible(); });\n";
describe('browser test rules', () => {
    it('accepts a test that opens the app and checks every scenario', () => {
        expect(vetTest(good, ['a', 'b'])).toEqual([]);
    });
    it('refuses a missing test, a test that never opens the app, skips, missing scenarios and missing checks', () => {
        expect(vetTest('', ['a'])[0]).toMatch(/no test/);
        expect(vetTest(good.replace('page.goto', 'page.open'), ['a', 'b'])[0]).toMatch(/never opens the app/);
        expect(vetTest(good.replace("test('x'", "test.skip('x'"), ['a', 'b'])[0]).toMatch(/skips/);
        expect(vetTest(good, ['a', 'b', 'c'])).toEqual(expect.arrayContaining([expect.stringMatching(/scenario 3 is not walked/), expect.stringMatching(/2 assertion\(s\) for 3/)]));
    });
});

// 8.12.2026 Desk pilot: Codex's shell does not pass FACTORY_* values on, so the tester saw no FACTORY_UI_TEST and
// wrote no test. The brief itself names the file and the app address; this agent reads only its brief.
describe('tester brief', () => {
    it('names the test file and the app address in the words, so an agent without the variables can write the test', async () => {
        const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
        const { uiTest } = require('../../modules/factory/tester.js');
        const { Store } = require('../../modules/factory/store.js');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-tester-'));
        const copy = path.join(root, 'copy'); fs.mkdirSync(copy);
        fs.writeFileSync(path.join(copy, 'server.js'), "require('http').createServer((q,s)=>s.end('<h1>Hello page</h1>')).listen(+process.argv[2],'127.0.0.1')");
        const agentScript = path.join(root, 'agent.sh');
        fs.writeFileSync(agentScript, [
            'unset FACTORY_UI_TEST FACTORY_APP_URL',
            'f=$(printf %s "$1" | sed -n "s/.*exactly this path: \\([^ ]*\\) (also.*/\\1/p" | head -1)',
            'u=$(printf %s "$1" | sed -n "s/.*running at \\([^ ]*\\) (also.*/\\1/p" | head -1)',
            '[ -n "$f" ] && [ -n "$u" ] || { echo "no path or address in the brief"; exit 1; }',
            'printf "%s\\n" "const { test, expect } = require(\'playwright/test\');" "test(\'walk\', async ({ page }) => { await page.goto(\'$u\' + \'/\');" "// scenario 1" "await expect(page.getByText(\'Hello page\')).toBeVisible(); });" > "$f"',
        ].join('\n'));
        const store = new Store(path.join(root, 'home'));
        try {
            const settings = { app: { start: ['node', 'server.js', '{port}'], ready: '/' }, uiTest: { runs: 1 }, agentEnv: [] };
            const r = uiTest(store, { project: 'p', run: { id: 1, task: 'TASK-1' }, contract: { title: 't', scenarios: ['Open the page and see Hello page'] }, copy, settings,
                agent: { name: 'script', argv: ['/bin/bash', agentScript, '{brief}'] } });
            expect(r.reasons).toEqual([]);
            expect(r.verdict.pass).toBe(true);
        } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
    }, 120000);
});
