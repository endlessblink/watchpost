#!/usr/bin/env node
// Factory stage 12 proof: safe checks of the outside world, against a local fake job site (no real site, no account).
// Passes when:
//   - a parser change that breaks on a saved page is caught in the build (saved-page layer);
//   - the fake site changes its layout: the live canary misses its known jobs, keeps the new page, opens a task with
//     it and tells Noam;
//   - a canary over its daily budget is refused, and a source with account risk never gets a live fetch;
//   - a release that drops one source's records to zero is undone by itself (signals layer in the release watch).
//   node scripts/factory-proof-stage12.js [--out docs/factory-proof/stage12-outside.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { normalize, validate } = require('../modules/factory/settings');
const { fixtureChecks, runCanary } = require('../modules/factory/outside');
const { releaseAndWatch } = require('../modules/factory/release');

const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage12-'));
const repo = path.join(root, 'desk-like');
fs.mkdirSync(repo);
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();

// The fake job site: layout "v1" (what the parser knows) or "v2" (the site redesigned its list).
let layout = 'v1';
const JOBS = [{ title: 'Senior PM', company: 'Acme' }, { title: 'AI Product Lead', company: 'Globex' }];
const html = () => layout === 'v1'
    ? `<ul>${JOBS.map(j => `<li class="job"><a>${j.title}</a><span class="co">${j.company}</span></li>`).join('')}</ul>`
    : `<div>${JOBS.map(j => `<article data-job><h3>${j.title}</h3><p class="employer">${j.company}</p></article>`).join('')}</div>`;
// The site runs in its own process (the factory's checks wait synchronously); it serves the layout named in a file.
const layoutFile = path.join(root, 'layout');
const setLayout = v => { layout = v; fs.writeFileSync(layoutFile, html()); };

const PARSER = `const t = require('fs').readFileSync(process.argv[2], 'utf8');
const jobs = [...t.matchAll(/<li class="job"><a>([^<]*)<\\/a><span class="co">([^<]*)<\\/span>/g)].map(m => ({ title: m[1], company: m[2] }));
console.log(JSON.stringify(jobs));\n`;
const BROKEN_PARSER = PARSER.replace('company: m[2]', 'company: m[1]'); // a "refactor" that swaps a field

(async () => {
    setLayout('v1');
    const port = Number(spawnSync(process.execPath, ['-e', "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: 'utf8' }).stdout.trim());
    const site = require('child_process').spawn(process.execPath, ['-e', `require('http').createServer((q,s)=>s.end(require('fs').readFileSync(${JSON.stringify(layoutFile)},'utf8'))).listen(${port},'127.0.0.1')`], { stdio: 'ignore' });
    for (let i = 0; i < 40 && spawnSync('curl', ['-fsS', '-o', '/dev/null', `http://127.0.0.1:${port}/`]).status !== 0; i++) await new Promise(r => setTimeout(r, 100));
    const url = `http://127.0.0.1:${port}/jobs`;
    const t0 = Date.now();
    write('parse.js', PARSER);
    write('fixtures/jobs/2026-11-01.html', html());
    write('fixtures/jobs/2026-11-01.expected.json', JSON.stringify(JOBS));
    write('MASTER_PLAN.md', '# Plan\n');
    write('app.txt', 'jobs 2\n');
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-qm', 'desk-like project');
    const LIVE = path.join(root, 'live.txt');
    fs.writeFileSync(LIVE, 'jobs 2\n');
    const raw = { version: 1, name: 'stage12', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' },
        release: `bash -c 'cp ${LIVE} ${LIVE}.prev; git show "$0":app.txt > ${LIVE}'`, rollback: `bash -c 'mv ${LIVE}.prev ${LIVE}'`,
        watch: { command: 'true', minutes: 0.1, everySeconds: 1 },
        outside: { sources: [
            { name: 'jobs', parse: 'node parse.js {file}', fixtures: 'fixtures/jobs/', canary: { fetch: `curl -fsS ${url}`, known: [JOBS[0]], perDay: 2 } },
            { name: 'linkedin', parse: 'node parse.js {file}', fixtures: 'fixtures/jobs/', accountRisk: true, canary: { fetch: 'false', known: [JOBS[0]] } }],
            signals: { command: `node -e "const n=Number(require('fs').readFileSync('${LIVE}','utf8').split(' ')[1]);console.log(JSON.stringify({jobs:{records:n}}))"`, dropBelow: 0.5, window: 5 } } };
    const problems = validate(raw);
    const settings = normalize(raw);
    const store = new Store(path.join(root, 'home'));

    // 1. Saved pages: the honest parser passes; the broken parser is caught (this is what the checker runs per build).
    const copyOf = (parser) => { const c = path.join(root, 'copy-' + Math.random().toString(36).slice(2)); execFileSync('bash', ['-c', `git -C ${repo} archive HEAD | tar -x -C ${fs.mkdirSync(c, { recursive: true }) || c}`]); fs.writeFileSync(path.join(c, 'parse.js'), parser); return c; };
    const savedGood = fixtureChecks(settings, copyOf(PARSER));
    const savedBroken = fixtureChecks(settings, copyOf(BROKEN_PARSER));

    // 2. Canaries: normal site ok; then the site changes layout and the canary catches it; then the budget is spent.
    const c1 = runCanary(store, { project: 'stage12', repo, settings, source: 'jobs' });
    setLayout('v2');
    const c2 = runCanary(store, { project: 'stage12', repo, settings, source: 'jobs' });
    const c3 = runCanary(store, { project: 'stage12', repo, settings, source: 'jobs' });
    const c4 = runCanary(store, { project: 'stage12', repo, settings, source: 'linkedin' });
    const plan = fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8');
    const savedNewPage = c2.page && fs.existsSync(c2.page) && /data-job/.test(fs.readFileSync(c2.page, 'utf8'));
    const told = store.openQuestions('stage12').some(q => q.kind === 'source-changed');

    // 3. Signals: three normal samples, then a release that drops "jobs" to zero (it passes the plain health check).
    for (let i = 0; i < 3; i++) require('../modules/factory/outside').signalsHealthy(store, { project: 'stage12', repo, settings });
    fs.writeFileSync(path.join(repo, 'app.txt'), 'jobs 0\n');
    git('add', '-A'); git('-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-qm', 'a change that quietly loses every job');
    const rel = await releaseAndWatch({ store, project: 'stage12', repo, settings, sha: git('rev-parse', 'HEAD') });
    const liveAfter = fs.readFileSync(LIVE, 'utf8');

    const checks = {
        settingsValid: problems.length === 0,
        savedPagesPassWithHonestParser: savedGood.length === 2 && savedGood.every(f => f.ok),
        brokenParserCaughtOnSavedPage: savedBroken.some(f => !f.ok && /expected records not found/.test(f.why)),
        canaryOkOnNormalSite: c1.result === 'ok',
        siteChangeCaughtByCanary: c2.result === 'changed' && !!c2.task,
        newPageKeptAndTaskOpened: savedNewPage && plan.includes(`### ${c2.task}: Source jobs changed`) && plan.includes(c2.page),
        noamTold: told,
        overBudgetCanaryRefused: c3.result === 'refused' && /daily budget/.test(c3.detail),
        accountRiskSourceNeverFetched: c4.result === 'refused' && /account risk/.test(c4.detail),
        sourceDropUndoneByItself: rel.result === 'undone' && /source drop: jobs: 0 records/.test(rel.detail) && liveAfter === 'jobs 2\n',
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 12: safe checks of the outside world (saved pages, budgeted canaries, source signals in the release watch)',
        at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), note: 'Local fake job site; no real site or account was contacted.',
        savedPages: { honest: savedGood, broken: savedBroken }, canaries: [c1, c2, c3, c4].map(({ page, ...c }) => c), release: rel, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(`  canaries: ${[c1, c2, c3, c4].map(c => c.result).join(', ')}; release: ${rel.result} — ${rel.detail.slice(0, 160)}`);
    console.log(passed ? 'STAGE 12 PASSED' : 'STAGE 12 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    store.close(); site.kill();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
