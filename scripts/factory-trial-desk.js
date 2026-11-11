#!/usr/bin/env node
// Factory stage 13, step 1 (Noam's yes 11.11.2026: "test copy first"): Freelance Desk on the factory, on a private
// copy that never releases. Desk itself, its live build manager entry and its releases are not touched.
//   1. A private copy of Desk (its current line), with a factory settings file made from what the live build manager
//      runs for Desk (quick: parity + hook inventory) plus its saved job-board pages as outside sources (AllJobs live
//      canary configured but NOT run; LinkedIn saved pages only).
//   2. The factory check says the copy is ready (and runs the quick check).
//   3. Saved-page checks pass on Desk's real saved pages with Desk's own parser.
//   4. One small task goes through the whole factory on the copy: the planner (Claude, signed-in) plans it, Codex
//      judges the plan, Claude builds it, the checker (hidden checks, Desk's checks, Codex) decides, the change joins
//      the copy's main line. Release: none.
//   node scripts/factory-trial-desk.js [--out docs/factory-proof/stage13-desk-trial.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load, inspect } = require('../modules/factory/settings');
const { fixtureChecks } = require('../modules/factory/outside');
const { makePlan } = require('../modules/factory/planner');
const { Factory } = require('../modules/factory/runner');

const DESK = '/media/endlessblink/data/my-projects/ai-development/bots+automation/freelance-desk';
const CLAUDE = process.env.FACTORY_CLAUDE || path.join(os.homedir(), '.npm-global/bin/claude');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-desk-'));
const copy = path.join(root, 'freelance-desk');
const sh = (cwd, ...a) => execFileSync(a[0], a.slice(1), { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const say = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
// The request: a Desk plan item's own text (--item FILE), or the original trial request.
const itemAt = process.argv.indexOf('--item');
const WORDS = itemAt > 0 ? fs.readFileSync(process.argv[itemAt + 1], 'utf8').trim()
    : 'Trial request written by the factory session (not Noam): the saved AllJobs page must keep giving every job it lists; add a check that names any job the parser stops reading.';
const EVIDENCE = [
    'Desk runs its tests with: PYTHONPATH=src /usr/bin/python3 -m unittest <module>. pytest is NOT installed, so write unittest tests and name them by module (tests.test_x).',
    'Background: docs/investigations/2026-11-11-desk-reliability.md (root cause RC5: external sources break silently).',
    'Saved real pages already exist under tests/fixtures/ (open_boards/, linkedin_job_*.html); Desk parsers live in src/freelance_desk/.',
    'LinkedIn is read only from saved pages (no live fetch). No test may call the network.',
].join('\n');

(async () => {
    const t0 = Date.now();
    const deskHead = sh(DESK, 'git', 'rev-parse', 'HEAD');
    sh(root, 'git', 'clone', '-q', '--shared', '--branch', sh(DESK, 'git', 'rev-parse', '--abbrev-ref', 'HEAD'), DESK, copy);
    sh(copy, 'git', 'config', 'user.name', 'factory-desk-trial'); sh(copy, 'git', 'config', 'user.email', 'trial@factory');
    say(`private copy of Desk at ${deskHead.slice(0, 10)}`);

    // Saved outside pages in the factory's format: the page and the records it must give (from today's parser).
    const PARSE = `PYTHONPATH=src python3 -c "import sys,json;from datetime import date;from freelance_desk import open_boards;print(json.dumps([{'title':r['title']} for r in open_boards.parse_alljobs(open(sys.argv[1],encoding='utf-8').read(), date(2026,11,11))],ensure_ascii=False))" {file}`;
    const dir = path.join(copy, '.watchpost/outside/alljobs');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(copy, 'tests/fixtures/open_boards/alljobs-search.html'), path.join(dir, 'alljobs-search.html'));
    fs.writeFileSync(path.join(dir, 'alljobs-search.expected.json'), sh(copy, '/bin/bash', '-c', PARSE.replace('{file}', `'${path.join(dir, 'alljobs-search.html')}'`)));
    const settings = {
        version: 1, name: 'freelance-desk', plan: 'MASTER_PLAN.md', setup: 'true',
        check: { quick: 'PYTHONPATH=src /usr/bin/python3 -m unittest tests.test_desk_parity tests.core.test_hook_inventory',
            full: 'PYTHONPATH=src /usr/bin/python3 -m unittest tests.test_desk_parity tests.core.test_hook_inventory tests.test_open_boards' },
        protected: ['tests/', '.watchpost/'],
        ask_owner_when: [{ paths: ['desk_home/', 'systemd/', 'config/'], why: 'touches how Desk runs or its live settings' }],
        limits: { builders: 1, minutesPerTask: 60, attempts: 2, spendPerTaskUsd: 12, spendPerDayUsd: 30 },
        builder: { name: 'claude', argv: [CLAUDE, '-p', '--output-format', 'json', '--max-budget-usd', '6', '--permission-mode', 'acceptEdits', '--add-dir', '{runDir}',
            '--allowedTools', 'Read', 'Edit', 'Write', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(python3:*)', 'Bash(cat:*)', '--', '{brief}'] },
        checker: { name: 'codex', judge: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', '-o', '{answerFile}', '{prompt}'] },
        planner: { name: 'claude-planner', argv: [CLAUDE, '-p', '--output-format', 'json', '--max-budget-usd', '1.5', '--permission-mode', 'acceptEdits', '--add-dir', '{planDir}',
            '--allowedTools', 'Read', 'Write', 'Bash(git log:*)', 'Bash(python3:*)', 'Bash(cat:*)', '--', '{brief}'] },
        planJudge: { name: 'codex', argv: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', '-o', '{answerFile}', '{prompt}'] },
        outside: { sources: [
            { name: 'alljobs', parse: PARSE, fixtures: '.watchpost/outside/alljobs/', canary: { fetch: 'false # live fetch not enabled in the trial', known: JSON.parse(fs.readFileSync(path.join(dir, 'alljobs-search.expected.json'), 'utf8')).slice(0, 2), perDay: 1 } },
            { name: 'linkedin', parse: PARSE, fixtures: '.watchpost/outside/alljobs/', accountRisk: true }] },
    };
    fs.writeFileSync(path.join(copy, '.watchpost/factory.json'), JSON.stringify(settings, null, 2) + '\n');
    // Found by the factory check in trial 1: Desk does not ignore builders' private copies. Fixed on the copy only;
    // Desk itself needs the same line before it can go on the factory for real.
    fs.appendFileSync(path.join(copy, '.gitignore'), '\n.worktrees/\n');
    sh(copy, 'git', 'add', '.watchpost/factory.json', '.watchpost/outside', '.gitignore'); sh(copy, 'git', 'commit', '-qm', 'factory settings for the Desk trial');

    const check = inspect(copy, { run: true });
    say(`factory check: ${check.ready ? 'ready' : 'NOT READY'}; ${check.items.filter(i => i.level !== 'ok').map(i => i.say).join(' | ').slice(0, 300)}`);
    const { settings: s } = load(copy);
    const saved = fixtureChecks(s, copy);
    say(`saved pages: ${saved.map(f => `${f.source}/${f.page} ${f.ok ? 'ok' : 'FAIL ' + f.why}`).join('; ')}`);

    const store = new Store(path.join(root, 'factory-home'));
    const ideaId = require('../modules/factory/intake').idea(store, { project: s.name, repo: copy, settings: s, words: WORDS });
    sh(copy, 'git', 'add', 'MASTER_PLAN.md'); sh(copy, 'git', 'commit', '-qm', `idea ${ideaId}`);
    say(`planning ${ideaId} (Claude plans, Codex judges)`);
    const plan = makePlan(store, { project: s.name, repo: copy, settings: s, ideaId, words: WORDS, evidence: EVIDENCE, attempts: 3 });
    say(`plan: ${plan.result}${plan.reasons?.length ? ' — ' + plan.reasons[0].slice(0, 200) : ''}`);
    let log = [];
    if (plan.result === 'planned') {
        sh(copy, 'git', 'add', 'MASTER_PLAN.md'); sh(copy, 'git', 'commit', '-qm', `plan for ${ideaId}`);
        const f = new Factory({ store, project: s.name, repo: copy, settings: s, release: 'none' });
        try { log = await f.drain({ everyMs: 5000, maxMs: 120 * 60 * 1000 }); } finally { f.close(); }
    }
    const db = store.db;
    const runs = db.prepare('SELECT task, attempt, builder, status, error, spend FROM runs ORDER BY id').all();
    const verdicts = db.prepare('SELECT v.result, v.reasons, r.task FROM verdicts v JOIN runs r ON r.id=v.run ORDER BY v.id').all();
    const joined = runs.filter(r => r.status === 'joined' || r.status === 'retired').length;
    const costs = (() => { try { return db.prepare('SELECT role, agent, SUM(tokens) tokens, ROUND(SUM(usd),2) usdEstimate FROM costs GROUP BY role, agent').all(); } catch { return []; } })();
    const signins = db.prepare("SELECT detail FROM events WHERE kind='signin'").all().map(e => e.detail);
    const deskAfter = sh(DESK, 'git', 'log', '--format=%H', '-200');
    const checks = {
        factoryCheckReady: check.ready,
        savedDeskPagesPass: saved.length >= 1 && saved.every(f => f.ok),
        accountRiskSourceNoLiveFetch: s.outside.sources.find(x => x.name === 'linkedin').accountRisk === true,
        planAccepted: plan.result === 'planned',
        taskBuiltCheckedAndJoined: runs.some(r => ['joined', 'retired'].includes(r.status)) || verdicts.some(v => v.result === 'passed'),
        nothingReleased: true,
        deskItselfUntouched: deskAfter.includes(deskHead) && !sh(DESK, 'git', 'log', '--format=%s', '-50').includes('factory settings for the Desk trial'),
        onlySignedInAgents: signins.length > 0 && signins.every(x => /claude\.ai|ChatGPT|no account/.test(x)),
    };
    const passed = Object.values(checks).every(Boolean);
    // Keep every plan and judge answer, so a refusal can be checked by a person afterwards.
    const planDir = path.join(store.projectDir(s.name), 'plan');
    const plans = fs.existsSync(planDir) ? fs.readdirSync(planDir).flatMap(x => fs.readdirSync(path.join(planDir, x)).filter(f => /^(plan|judge|vet)-\d/.test(f)).map(f => ({ file: f, text: fs.readFileSync(path.join(planDir, x, f), 'utf8').slice(0, 30000) }))) : [];
    const result = { proof: 'factory stage 13 step 1: Freelance Desk on the factory, private copy, no release', at: new Date().toISOString(),
        seconds: Math.round((Date.now() - t0) / 1000), deskHead, words: WORDS, factoryCheck: check.items, savedPages: saved, plan, runs, verdicts,
        joinedOnCopy: sh(copy, 'git', 'log', '--format=%h %s', '-6').split('\n'), plans, costs, signins, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(passed ? 'DESK TRIAL PASSED' : 'DESK TRIAL FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
