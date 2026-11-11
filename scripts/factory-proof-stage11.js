#!/usr/bin/env node
// Factory stage 11 proof: a real tester that uses the app. A private web app gets a screen task: "Add" must raise
// the count. Passes when:
//   - a change that passes its unit test but has a dead button is rejected by the browser test, with evidence;
//   - the correct change passes three browser runs out of three, with no visible window, and its walk is kept;
//   - a tester that writes a test with no checks is refused (fail closed);
//   - a later change that breaks an earlier screen (the heading) is caught by the kept walk, even though its own
//     test does not look there.
// The tester agent is a script here (it writes a Playwright test); the rules, the app start, the three headless runs
// and the kept walks are the real factory code. `--real` (Noam's yes) uses Claude as the tester instead.
//   node scripts/factory-proof-stage11.js [--real] [--out docs/factory-proof/stage11-tester.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { normalize } = require('../modules/factory/settings');
const roles = require('../modules/factory/roles');

const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const real = process.argv.includes('--real');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage11-'));
delete process.env.DISPLAY; delete process.env.WAYLAND_DISPLAY; // no screen to draw on: headless or nothing

const SERVER = "const http=require('http'),fs=require('fs');http.createServer((q,s)=>{s.setHeader('content-type','text/html');s.end(fs.readFileSync(__dirname+'/index.html'))}).listen(process.env.PORT,'127.0.0.1');\n";
const page = ({ heading = 'Tasks', handler = "document.getElementById('count').textContent = add(Number(document.getElementById('count').textContent))" }) =>
    `<!doctype html><html><head><title>Tasks</title></head><body><h1>${heading}</h1><p>Count: <span id="count">0</span></p><button id="add">Add</button>
<script>function add(n){return n+1}document.getElementById('add').addEventListener('click',()=>{${handler}})</script></body></html>\n`;
const app = (name, opts) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'server.js'), SERVER);
    fs.writeFileSync(path.join(dir, 'index.html'), page(opts));
    return dir;
};
const copies = {
    good: app('good', {}),
    // Dead button: the click handler updates an element that does not exist; add() itself is right.
    deadButton: app('dead-button', { handler: "document.getElementById('total').textContent = add(1)" }),
    // A later change that renames the heading: its own scenario (the count) still works.
    breaksHeading: app('breaks-heading', { heading: 'Todo' }),
};
const agents = path.join(root, 'agents'); fs.mkdirSync(agents);
fs.writeFileSync(path.join(agents, 'qa.js'), `const fs = require('fs');
const lazy = process.argv[2] === 'lazy';
const scen = /heading/.test(process.env.FACTORY_BRIEF_TEXT) ? 'heading' : 'count';
fs.writeFileSync(process.env.FACTORY_UI_TEST, lazy
  ? "const { test } = require('playwright/test');\\ntest('looks fine', async ({ page }) => { await page.goto(process.env.FACTORY_APP_URL + '/'); // scenario 1\\n});\\n"
  : scen === 'count'
  ? "const { test, expect } = require('playwright/test');\\ntest('add raises the count', async ({ page }) => {\\n  await page.goto(process.env.FACTORY_APP_URL + '/');\\n  // scenario 1\\n  await expect(page.getByText('Count: 0')).toBeVisible();\\n  await page.getByRole('button', { name: 'Add' }).click();\\n  await expect(page.getByText('Count: 1')).toBeVisible();\\n});\\n"
  : "const { test, expect } = require('playwright/test');\\ntest('heading', async ({ page }) => {\\n  await page.goto(process.env.FACTORY_APP_URL + '/');\\n  // scenario 1\\n  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible();\\n});\\n");
console.log('test written');\n`);

const CLAUDE = process.env.FACTORY_CLAUDE || path.join(os.homedir(), '.npm-global/bin/claude');
const qaAgent = mode => (real && mode !== 'lazy'
    ? { name: 'claude', mode: 'playwright', argv: [CLAUDE, '-p', '--output-format', 'json', '--max-budget-usd', '1', '--permission-mode', 'acceptEdits', '--add-dir', '{testDir}',
        '--allowedTools', 'Read', 'Write', 'Bash(curl:*)', 'Bash(cat:*)', '--', '{brief}'] }
    : { name: mode === 'lazy' ? 'lazy-script' : 'script-qa', mode: 'playwright', argv: [process.execPath, path.join(agents, 'qa.js'), mode] });
const settings = mode => normalize({ version: 1, name: 'stage11', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' },
    qa: qaAgent(mode), app: { start: [process.execPath, 'server.js'], ready: '/', env: { PORT: '{port}' } }, uiTest: { runs: 3 } });
const contract = (task, scenario) => ({ task, title: 'Add raises the count', kind: 'screen', route: { qa: true }, scenarios: [scenario] });

const store = new Store(path.join(root, 'home'));
const check = (name, task, copy, mode, scenario) => {
    const t = Date.now();
    const r = roles.runReviewers(store, { project: 'stage11', run: { id: name, task, builder: 'claude-builder' }, contract: contract(task, scenario), copy, settings: settings(mode) });
    const v = (r.verdicts || [])[0] || {};
    const evidence = (v.evidence || []).map(e => ({ dir: e, traces: fs.existsSync(e) ? fs.readdirSync(e, { recursive: true }).filter(f => /trace\.zip$/.test(f)).length : 0 }));
    return { name, task, accepted: !r.reasons.length && !r.refused, reasons: r.reasons, refused: r.refused || null, evidence, seconds: Math.round((Date.now() - t) / 1000),
        kept: fs.existsSync(path.join(store.projectDir('stage11'), 'ui-tests')) ? fs.readdirSync(path.join(store.projectDir('stage11'), 'ui-tests')) : [] };
};

const t0 = Date.now();
const COUNT = 'Clicking Add raises the count from 0 to 1';
const cases = [
    check('dead button', 'TASK-1', copies.deadButton, 'script', COUNT),
    check('lazy tester', 'TASK-1', copies.good, 'lazy', COUNT),
    check('correct change', 'TASK-1', copies.good, 'script', COUNT),
    // An earlier screen task about the heading passes and its walk is kept ...
    check('heading task', 'TASK-2', copies.good, 'script', 'The heading reads Tasks'),
];
// ... then a later change renames the heading; its own walk only counts, so only the kept walk can catch it.
cases.push(check('later change, own walk only counts', 'TASK-3', copies.breaksHeading, 'script', COUNT));
const by = n => cases.find(c => c.name === n);
const checks = {
    deadButtonRejectedByTheBrowser: !by('dead button').accepted && by('dead button').reasons.some(r => /browser runs failed/.test(r)),
    deadButtonEvidenceKept: by('dead button').evidence.length === 3 && by('dead button').evidence.every(e => e.traces > 0),
    lazyTesterRefused: !by('lazy tester').accepted && by('lazy tester').reasons.some(r => /each scenario needs at least one expect/.test(r)),
    correctChangePassedThreeOfThree: by('correct change').accepted && by('correct change').evidence.length === 3,
    walkKept: by('correct change').kept.includes('TASK-1.spec.js') && by('heading task').accepted && by('heading task').kept.includes('TASK-2.spec.js'),
    earlierScreenGuardedByKeptWalk: !by('later change, own walk only counts').accepted && by('later change, own walk only counts').reasons.some(r => /browser runs failed/.test(r)),
    noScreenUsed: !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
};
const passed = Object.values(checks).every(Boolean);
const result = { proof: 'factory stage 11: a real tester that uses the app (writes a browser test the factory runs 3x headless)', at: new Date().toISOString(),
    seconds: Math.round((Date.now() - t0) / 1000), tester: real ? 'claude (signed-in)' : 'script', cases, checks, passed,
    note: 'The tester writes a Playwright test; the factory starts the app, applies the rules, runs it 3 times headless with a trace each run, and keeps passing walks.' };
for (const c of cases) console.log(`  ${c.name}: ${c.accepted ? 'accepted' : 'rejected'} (${c.seconds} s)${c.reasons.length ? ' — ' + c.reasons[0].slice(0, 160) : ''}`);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
console.log(passed ? 'STAGE 11 PASSED' : 'STAGE 11 FAILED');
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
store.close();
try { execFileSync('pkill', ['-f', root]); } catch { /* none left */ }
fs.rmSync(root, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
