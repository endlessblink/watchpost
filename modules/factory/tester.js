'use strict';
// AI Work Factory, stage 11: a real tester that uses the app. The agent does not decide; it writes. For a screen
// task, after the automatic checks pass, the factory starts the built copy of the app on a free port, and the QA
// agent writes an ordinary Playwright test that walks each scenario the way a person would. Then:
//   rules  the test names every scenario ("// scenario N"), asserts something for each, opens the app, and skips
//          nothing; otherwise it is refused (fail closed);
//   runs   the factory runs that test, plus every test kept from earlier screen tasks, three times headless; all
//          runs must pass (research: an agent should write the test, not be the test; Playwright's own planner,
//          generator and healer agents work the same way);
//   proof  screenshots and a trace of every run are kept; on a pass the test is kept, so the same walk guards every
//          later change (outside the builders' reach, like the hidden checks).
//   settings: "qa": { name, argv, "mode": "playwright" }, "app": { "start": "node server.js", "ready": "/" ,
//             "env": { "PORT": "{port}" } }, optional "uiTest": { "runs": 3 }
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { toArgv } = require('./settings');
const { agentEnv } = require('./agent-env');

const PLAYWRIGHT = process.env.FACTORY_PLAYWRIGHT || path.join(os.homedir(), '.npm-global/lib/node_modules/playwright/cli.js');

// Rules on the test the agent wrote. Returns reasons (empty = acceptable).
function vetTest(text, scenarios) {
    const p = [];
    if (!text || !text.trim()) return ['the tester wrote no test'];
    if (!/page\.goto\(/.test(text)) p.push('the test never opens the app (page.goto)');
    if (/\b(test|it|describe)\.(skip|only|fixme)\b/.test(text)) p.push('the test skips or narrows itself (.skip, .only or .fixme)');
    const expects = (text.match(/\bexpect\s*\(/g) || []).length;
    for (let i = 1; i <= scenarios.length; i++) if (!new RegExp(`//\\s*scenario\\s+${i}\\b`, 'i').test(text)) p.push(`scenario ${i} is not walked (no "// scenario ${i}" in the test)`);
    if (expects < scenarios.length) p.push(`${expects} assertion(s) for ${scenarios.length} scenario(s): each scenario needs at least one expect()`);
    return p;
}

// Start the built copy on a free port (synchronous, like the rest of the checker). Returns { url, stop, log }.
function startApp(copy, settings, workdir) {
    const port = Number(spawnSync(process.execPath, ['-e', "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: 'utf8' }).stdout.trim());
    const env = { ...process.env };
    for (const [k, v] of Object.entries(settings.app.env || {})) env[k] = String(v).replace('{port}', port);
    const argv = toArgv(settings.app.start).map(a => a.replace('{port}', port));
    const logFile = path.join(workdir, 'app.log');
    const fd = fs.openSync(logFile, 'a');
    const child = spawn(argv[0], argv.slice(1), { cwd: copy, env, detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    fs.closeSync(fd);
    const url = `http://127.0.0.1:${port}`;
    const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
    const stop = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } };
    for (let i = 0; i < 120; i++) {
        spawnSync('sleep', ['0.25']);
        if (spawnSync('curl', ['-fsS', '-m', '2', '-o', '/dev/null', url + (settings.app.ready || '/')]).status === 0) return { url, stop, log };
        try { process.kill(child.pid, 0); } catch { break; }
    }
    stop();
    throw new Error(`the app did not start: ${log().trim().split('\n').slice(-3).join(' / ').slice(0, 300)}`);
}

// Run the test files `runs` times against `url`. Returns [{ run, ok, summary, evidence }].
function runTests(files, { url, workdir, runs }) {
    const results = [];
    for (let n = 1; n <= runs; n++) {
        const evidence = path.join(workdir, `run-${n}`);
        const r = spawnSync(process.execPath, [PLAYWRIGHT, 'test', ...files, '--reporter=line', '--retries=0', '--workers=1', `--output=${evidence}`, '--trace=on'],
            { cwd: workdir, encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
                env: { ...process.env, FACTORY_APP_URL: url, NODE_PATH: path.dirname(path.dirname(PLAYWRIGHT)), PLAYWRIGHT_HTML_OPEN: 'never', CI: '1' } });
        const lines = `${r.stdout || ''}${r.stderr || ''}`.split('\n').map(l => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean);
        const summary = lines.filter(l => /passed|failed|Error|Expected|Received|›/.test(l)).slice(-8).join(' / ').slice(0, 800);
        results.push({ run: n, ok: r.status === 0, summary, evidence });
    }
    return results;
}

// The tester for one built run. Returns { reasons, verdict } like the other reviewers ({ refused } if not started).
function uiTest(store, { project, run, contract, copy, settings, agent = settings.qa }) {
    const scenarios = (contract.scenarios || []).map(s => (typeof s === 'string' ? s : s.text));
    const workdir = path.join(store.projectDir(project), 'ui-test', String(run.id));
    const keptDir = path.join(store.projectDir(project), 'ui-tests');
    fs.rmSync(workdir, { recursive: true, force: true });
    fs.mkdirSync(workdir, { recursive: true }); fs.mkdirSync(keptDir, { recursive: true });
    const testFile = path.join(workdir, `${run.task}.spec.js`);
    const reasons = [];
    const no = findings => ({ reasons, verdict: { role: 'qa', agent: agent.name, pass: false, findings } });
    if (!scenarios.length) { reasons.push('tester: the task names no scenario to walk'); return no(['no scenarios']); }
    const si = require('./signin').signedIn(agent.argv, agentEnv({}, { allow: settings.agentEnv || [] }));
    if (!si.ok) return { reasons: [], refused: `qa not started: ${si.detail}` };
    let app;
    try { app = startApp(copy, settings, workdir); } catch (e) { reasons.push(`tester: ${e.message}`); return no([e.message]); }
    try {
        // The paths and address are written out, not only given as variables: Codex's own shell does not pass the
        // FACTORY_* values on (8.12.2026 Desk pilot: the tester saw FACTORY_UI_TEST empty and wrote no test).
        const prompt = `You are the tester for task ${run.task} ("${contract.title}"). The built app is running at ${app.url} (also in FACTORY_APP_URL); its code is in ${copy}. ` +
            `Write ONE Playwright test file to exactly this path: ${testFile} (also in FACTORY_UI_TEST). It walks each scenario below the way a person would, in a browser, and checks what a person would see. ` +
            `Use: const { test, expect } = require('playwright/test'); open the app with page.goto(process.env.FACTORY_APP_URL + '/...'). Put a comment "// scenario N" before the steps of scenario N, and at least one expect() for each. ` +
            `Prefer roles and visible text (getByRole, getByText) to CSS. Do not change any file of the app. Scenarios:\n${scenarios.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
        const argv = toArgv(agent.argv).map(a => a.replace('{brief}', prompt).replace('{task}', run.task).replace('{testDir}', workdir));
        const r = spawnSync(argv[0], argv.slice(1), { cwd: copy, encoding: 'utf8', timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
            env: agentEnv({ FACTORY_APP_URL: app.url, FACTORY_COPY: copy, FACTORY_UI_TEST: testFile, FACTORY_TASK: run.task, FACTORY_ROLE: 'qa', FACTORY_BRIEF_TEXT: prompt }, { allow: settings.agentEnv || [] }) });
        fs.writeFileSync(path.join(workdir, 'qa.log'), `${r.stdout || ''}${r.stderr || ''}`);  // what the tester said, for "wrote no test"
        store.event(project, run.task, 'signin', `qa ${agent.name}: ${si.source}`);
        require('./roles').recordCost(store, { project, task: run.task, run: run.id, role: 'qa', agent: agent.name, usd: require('./roles').costFromOutput(r.stdout), tokens: require('./roles').tokensFromOutput(r.stdout) });
        const text = fs.existsSync(testFile) ? fs.readFileSync(testFile, 'utf8') : '';
        const rules = vetTest(text, scenarios);
        if (rules.length) {
            reasons.push(`tester (${agent.name}) test refused: ${rules.join('; ')}`);
            store.event(project, run.task, 'ui-test', `refused: ${rules.join('; ')}`);
            return no(rules);
        }
        // This task's walk plus every walk kept from earlier screen tasks (they guard what already worked).
        const kept = fs.readdirSync(keptDir).filter(f => f.endsWith('.spec.js') && f !== `${run.task}.spec.js`);
        for (const f of kept) fs.copyFileSync(path.join(keptDir, f), path.join(workdir, `kept-${f}`));
        const files = [path.basename(testFile), ...kept.map(f => `kept-${f}`)];
        const runs = runTests(files, { url: app.url, workdir, runs: settings.uiTest?.runs || 3 });
        const failed = runs.filter(x => !x.ok);
        const evidence = runs.map(x => x.evidence);
        store.event(project, run.task, 'ui-test', `${runs.length - failed.length}/${runs.length} runs passed (${files.length} test file(s)); evidence ${workdir}`);
        if (failed.length) {
            reasons.push(`tester (${agent.name}): ${failed.length} of ${runs.length} browser runs failed: ${failed[0].summary}`);
            return { reasons, verdict: { role: 'qa', agent: agent.name, pass: false, findings: failed.map(f => f.summary), evidence } };
        }
        fs.copyFileSync(testFile, path.join(keptDir, `${run.task}.spec.js`));
        return { reasons, verdict: { role: 'qa', agent: agent.name, pass: true, findings: [], evidence } };
    } finally { app.stop(); }
}

module.exports = { uiTest, vetTest, runTests, startApp, PLAYWRIGHT };
