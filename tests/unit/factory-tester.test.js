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
