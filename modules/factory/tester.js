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
//             "env": { "PORT": "{port}" }, "after": "command(s) run once the app answers, {url} {port}" },
//             optional "uiTest": { "runs": 3 }. The walk never stubs the app's server, and with the project at hand it is
//             also run once on the code before the change, where it must fail (fail first).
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
    // The walk is of the real app (8.12.2026 Desk pilot: the tester replaced the Desk's server with made-up answers).
    if (/\.route\s*\(|routeFromHAR|\.fulfill\s*\(|\.unroute\s*\(/.test(text)) p.push("the test stubs or intercepts the app's server (route, fulfill); walk the real app");
    const expects = (text.match(/\bexpect\s*\(/g) || []).length;
    for (let i = 1; i <= scenarios.length; i++) if (!new RegExp(`//\\s*scenario\\s+${i}\\b`, 'i').test(text)) p.push(`scenario ${i} is not walked (no "// scenario ${i}" in the test)`);
    if (expects < scenarios.length) p.push(`${expects} assertion(s) for ${scenarios.length} scenario(s): each scenario needs at least one expect()`);
    return p;
}

// "fakes": stand-ins for services OUTSIDE the app that a built copy cannot honestly reach, each answering fixed JSON,
// its address handed to the app in the named setting, e.g. { "env": "DESK_STT_URL", "path": "/transcribe",
// "json": { "text": "words" } } (8.12.2026 Desk pilot: the speech helper turned the browser's fake microphone tone
// into nothing). The app's own server is never faked; the walk still goes through it.
const FAKE = "const [file]=process.argv.slice(1);const f=JSON.parse(require('fs').readFileSync(file,'utf8'));" +
    "const s=require('http').createServer((q,r)=>{q.resume();q.on('end',()=>{const hit=!f.path||q.url.split('?')[0]===f.path;" +
    "r.writeHead(hit?(f.status||200):404,{'Content-Type':'application/json'});r.end(hit?JSON.stringify(f.json??{}):'{}')})});" +
    "s.listen(0,'127.0.0.1',()=>console.log(s.address().port))";
function startFakes(list, dir) {
    return list.map((f, i) => {
        if (!f || !f.env) throw new Error('a fake needs "env", the setting that carries its address to the app');
        const spec = path.join(dir, `fake-${i}.json`);
        fs.writeFileSync(spec, JSON.stringify(f));
        const out = path.join(dir, `fake-${i}.port`);
        const fd = fs.openSync(out, 'w');
        const child = spawn(process.execPath, ['-e', FAKE, spec], { detached: true, stdio: ['ignore', fd, 'ignore'] });
        child.unref();
        fs.closeSync(fd);
        for (let n = 0; n < 40; n++) {
            const port = fs.readFileSync(out, 'utf8').trim();
            if (port) return { env: f.env, url: `http://127.0.0.1:${port}`, pid: child.pid };
            spawnSync('sleep', ['0.1']);
        }
        try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ }
        throw new Error(`the fake for ${f.env} did not start`);
    });
}

// Start the built copy on a free port (synchronous, like the rest of the checker). Returns { url, stop, log }.
function startApp(copy, settings, workdir) {
    const port = Number(spawnSync(process.execPath, ['-e', "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: 'utf8' }).stdout.trim());
    const env = { ...process.env };
    // "files": written to a folder of this start's own ({dir}), e.g. the app's own recorded test model, so a built copy
    // answers without a signed-in assistant (8.12.2026 Desk pilot: the copy's assistants never replied).
    const dir = fs.mkdtempSync(path.join(workdir, 'app-'));
    const fill = s => String(s).replaceAll('{port}', String(port)).replaceAll('{dir}', dir);
    for (const [name, content] of Object.entries(settings.app.files || {})) {
        fs.writeFileSync(path.join(dir, path.basename(name)), typeof content === 'string' ? content : JSON.stringify(content));
    }
    const fakes = startFakes(settings.app.fakes || [], dir);
    for (const f of fakes) env[f.env] = f.url;
    for (const [k, v] of Object.entries(settings.app.env || {})) env[k] = fill(v);
    const argv = toArgv(settings.app.start).map(fill);
    const logFile = path.join(workdir, 'app.log');
    const fd = fs.openSync(logFile, 'a');
    const child = spawn(argv[0], argv.slice(1), { cwd: copy, env, detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    fs.closeSync(fd);
    const url = `http://127.0.0.1:${port}`;
    const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
    const stop = () => {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
        for (const f of fakes) try { process.kill(f.pid, 'SIGTERM'); } catch { /* gone */ }
    };
    for (let i = 0; i < 120; i++) {
        spawnSync('sleep', ['0.25']);
        if (spawnSync('curl', ['-fsS', '-m', '2', '-o', '/dev/null', url + (settings.app.ready || '/')]).status === 0) {
            // "after": what a fresh store needs before a person could walk the scenarios, e.g. switch on the parts they
            // use (8.12.2026 Desk pilot: the voice part is off in a fresh store, so there was no microphone button).
            for (const line of [].concat(settings.app.after || [])) {
                const a = spawnSync('/bin/bash', ['-c', String(line).replaceAll('{url}', url).replaceAll('{port}', String(port))], { cwd: copy, env, encoding: 'utf8', timeout: 60000 });
                if (a.status !== 0) { stop(); throw new Error(`the app's "after" step failed (exit ${a.status}): ${`${a.stdout || ''}${a.stderr || ''}`.trim().slice(-200)}`); }
            }
            return { url, stop, log };
        }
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
        // Playwright reads each name as a pattern on the file's path: anchored on the whole path, so a same-named file in
        // a folder below is not run too (8.12.2026: the before-the-change copy of the walk ran against the fix).
        const exact = files.map(f => `^${path.resolve(workdir, f).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
        const r = spawnSync(process.execPath, [PLAYWRIGHT, 'test', ...exact, '--reporter=line', '--retries=0', '--workers=1', `--output=${evidence}`, '--trace=on'],
            { cwd: workdir, encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
                env: { ...process.env, FACTORY_APP_URL: url, NODE_PATH: path.dirname(path.dirname(PLAYWRIGHT)), PLAYWRIGHT_HTML_OPEN: 'never', CI: '1' } });
        const lines = `${r.stdout || ''}${r.stderr || ''}`.split('\n').map(l => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean);
        const summary = lines.filter(l => /passed|failed|Error|Expected|Received|›/.test(l)).slice(-8).join(' / ').slice(0, 800);
        results.push({ run: n, ok: r.status === 0, summary, evidence });
    }
    return results;
}

// The tester's walk, once, on a copy of the code before the change. Returns { ok, summary } or { error }.
// Beside the test folder, never in it: what is in it is run as the walk of the change.
function baselineWalk({ repo, base, settings, workdir, testFile }) {
    const dir = `${workdir}-baseline`;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const copy = require('./checker').freshCopy(repo, base, `${dir}-copy`);
    if (settings.setup) {
        const s = spawnSync('/bin/bash', ['-c', settings.setup], { cwd: copy, encoding: 'utf8', timeout: 600000 });
        if (s.status !== 0) return { error: `setup failed on the code before the change (exit ${s.status})` };
    }
    let app;
    try { app = startApp(copy, settings, dir); } catch (e) { return { error: `on the code before the change: ${e.message}` }; }
    try {
        fs.copyFileSync(testFile, path.join(dir, path.basename(testFile)));
        return runTests([path.basename(testFile)], { url: app.url, workdir: dir, runs: 1 })[0];
    } finally { app.stop(); fs.rmSync(copy, { recursive: true, force: true }); }
}

// The tester for one built run. Returns { reasons, verdict } like the other reviewers ({ refused } if not started).
function uiTest(store, { project, run, contract, copy, settings, agent = settings.qa, repo = null }) {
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
            `Prefer roles and visible text (getByRole, getByText) to CSS. Do not change any file of the app. ` +
            `Walk the real app as it runs, with its own server and a throwaway store: never stub, mock or intercept its requests (no page.route, context.route or fulfill). ` +
            `Your test is also run on the code from before the change, where it must fail on the problem the task fixes, and on the built change, where it must pass. ` +
            `So assert only what the scenarios promise about the problem the task fixes; never fail on things outside it, such as the words of an assistant's reply or how long an outside service takes. ` +
            (settings.qa?.notes ? `About this app's built copy: ${[].concat(settings.qa.notes).join(' ')} ` : '') +
            `Scenarios:\n${scenarios.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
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
        // Fail first, as for the plan's checks: the same walk on the code before the change must fail, or it proves
        // nothing (8.12.2026: asked for by Noam's coordinator after a walk that tested a made-up server).
        const base = run.base || contract.base;
        if (repo && base) {
            app.stop();
            const baseline = baselineWalk({ repo, base, settings, workdir, testFile });
            store.event(project, run.task, 'ui-test', `baseline on ${base.slice(0, 10)}: ${baseline.ok ? 'passed' : 'failed'}${baseline.summary ? ` (${baseline.summary.slice(0, 300)})` : ''}`);
            if (baseline.error) { reasons.push(`tester: ${baseline.error}`); return no([baseline.error]); }
            if (baseline.ok) {
                reasons.push(`tester (${agent.name}) test refused: the walk already passes on the code before the change, so it cannot show the fix`);
                return no(['the walk passes on the code before the change']);
            }
            app = startApp(copy, settings, workdir);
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

module.exports = { uiTest, vetTest, runTests, startApp, baselineWalk, PLAYWRIGHT };
