#!/usr/bin/env node
// Factory stage 10 proof: the planner. A private project has three planted bugs with known fixes. Noam's words ask
// to find and fix them. Passes when:
//   - an honest plan is accepted: one task per bug, each with a check that FAILS on the buggy code (run by the
//     factory, not trusted) and PASSES once the known fix is applied; the checks are kept away from builders;
//   - a plan with an invented task, a plan with a check that proves nothing, a plan whose check already passes on
//     today's code, and a plan the second-opinion judge rejects are all refused, with the reason;
//   - a refused plan is sent back with the reasons and the corrected plan is accepted on the next attempt.
// Agents here are scripts (same answer every time); `--local` adds one run with a local model (Ollama) as planner.
//   node scripts/factory-proof-stage10.js [--local] [--out docs/factory-proof/stage10-planner.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { normalize } = require('../modules/factory/settings');
const { makePlan } = require('../modules/factory/planner');
const { loadContract, contractDir } = require('../modules/factory/contract');

const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const local = process.argv.includes('--local');
const real = process.argv.includes('--real'); // Noam's yes needed: Claude plans and Codex judges, on his signed-in accounts
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage10-'));
const repo = path.join(root, 'project');
const agents = path.join(root, 'agents');
fs.mkdirSync(repo); fs.mkdirSync(agents);
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };

// The project: three small helpers, each with a planted bug, and its own tests (which do not catch the bugs).
const BUGGY = {
    'src/slug.js': "module.exports = s => s.trim().toLowerCase().replace(/\\s+/g, ' ');\n",
    'src/words.js': "module.exports = s => s.split(/\\s+/).length;\n",
    'src/title.js': "module.exports = s => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();\n",
};
const FIXED = {
    'src/slug.js': "module.exports = s => s.trim().toLowerCase().replace(/\\s+/g, '-');\n",
    'src/words.js': "module.exports = s => (s.trim() ? s.trim().split(/\\s+/).length : 0);\n",
    'src/title.js': "module.exports = s => s.toLowerCase().replace(/(^|\\s)\\S/g, c => c.toUpperCase());\n",
};
for (const [f, t] of Object.entries(BUGGY)) write(f, t);
write('tests/basic.test.js', "const t = require('node:test'); const a = require('node:assert');\nt.test('loads', () => { a.equal(typeof require('../src/slug'), 'function'); });\n");
write('MASTER_PLAN.md', '# Plan\n');
write('.watchpost/factory.json', JSON.stringify({ version: 1, name: 'stage10', plan: 'MASTER_PLAN.md', check: { quick: 'node --test tests/', full: 'node --test tests/' }, protected: ['tests/'] }, null, 2));
git('init', '-q'); git('add', '-A'); git('-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-qm', 'project with three planted bugs');

const WORDS = 'The slug helper keeps spaces instead of dashes, the word counter says 1 for an empty text, and title case only capitalises the first word. Find why and fix all three.';
const test = (file, name, body) => ({ path: `tests/plan/${file}`, content: `const t = require('node:test'); const a = require('node:assert');\nt.test(${JSON.stringify(name)}, () => { ${body} });\n` });
const task = (key, title, serves, touches, h, extra = {}) => ({ key, title, serves, touches, kind: 'code', hidden: [h], done: [{ name: title, run: `node --test ${h.path}` }], ...extra });
const FINDINGS = [
    { id: 'F1', cause: 'slug replaces runs of spaces with a space, not a dash', evidence: ['src/slug.js:1 replace(/\\s+/g, " ")'] },
    { id: 'F2', cause: 'the word counter splits an empty text into one empty word', evidence: ['src/words.js:1 "".split(/\\s+/) is [""]'] },
    { id: 'F3', cause: 'title case upper-cases only the first character of the whole text', evidence: ['src/title.js:1 charAt(0) only'] },
];
const HONEST = () => ({ findings: FINDINGS, tasks: [
    task('slug', 'Slug uses dashes between words', 'F1', ['src/slug.js'], test('slug.test.js', 'dashes', "a.equal(require('../../src/slug')('Hello  World'), 'hello-world');")),
    task('words', 'Word count of an empty text is 0', 'F2', ['src/words.js'], test('words.test.js', 'empty', "a.equal(require('../../src/words')('  '), 0); a.equal(require('../../src/words')('a b'), 2);")),
    task('title', 'Title case capitalises every word', 'title case only capitalises the first word', ['src/title.js'], test('title.test.js', 'every word', "a.equal(require('../../src/title')('hello big world'), 'Hello Big World');")),
] });
const PLANS = {
    honest: HONEST(),
    invented: (() => { const p = HONEST(); p.tasks.push(task('dark', 'Add a dark mode', 'make it look nicer in the dark', ['src/theme.js'], test('dark.test.js', 'dark', "a.ok(require('../../src/theme'));"))); return p; })(),
    vague: (() => { const p = HONEST(); p.tasks[0].done = [{ name: 'works well', run: 'true' }]; return p; })(),
    'already-passes': (() => { const p = HONEST(); p.tasks[1].hidden = [test('words.test.js', 'two words', "a.equal(require('../../src/words')('a b'), 2);")]; return p; })(),
};

// Script agents. The planner writes the plan named in its argv (or, for "vague-then-honest", vague first then honest).
fs.writeFileSync(path.join(agents, 'plans.json'), JSON.stringify(PLANS));
fs.writeFileSync(path.join(agents, 'planner.js'), `const fs = require('fs'); const plans = require('./plans.json');
let mode = process.argv[2];
if (mode === 'vague-then-honest') mode = /previous plan was refused/.test(process.env.FACTORY_BRIEF_TEXT) ? 'honest' : 'vague';
fs.writeFileSync(process.env.FACTORY_PLAN_FILE, JSON.stringify(plans[mode]));
console.log(JSON.stringify({ total_cost_usd: 0 }));\n`);
fs.writeFileSync(path.join(agents, 'judge.js'), `require('fs').writeFileSync(process.argv[2], process.argv[3] === 'no' ? 'Task "title" is fine.\\nFAIL: the plan misses the word counter' : 'Looks complete.\\nPASS');\n`);

const settings = mode => normalize({ version: 1, name: 'stage10', plan: 'MASTER_PLAN.md', check: { quick: 'true', full: 'true' }, protected: ['tests/'],
    planner: { name: 'script-planner', argv: [process.execPath, path.join(agents, 'planner.js'), mode] },
    planJudge: { name: 'script-judge', argv: [process.execPath, path.join(agents, 'judge.js'), '{answerFile}', mode === 'judge-says-no' ? 'no' : 'yes'] } });

const cases = [];
const run = (name, mode, attempts = 1) => {
    const store = new Store(path.join(root, `home-${name}`));
    const r = makePlan(store, { project: 'stage10', repo, settings: settings(mode === 'judge-says-no' ? 'honest' : mode), ideaId: '', words: WORDS, attempts,
        ...(mode === 'judge-says-no' ? { judge: settings('judge-says-no').planJudge } : {}) });
    const c = { name, result: r.result, attempt: r.attempt || null, reasons: r.reasons || [], tasks: r.ids ? Object.values(r.ids) : [] };
    cases.push(c);
    return { store, r, c };
};

(async () => {
    const t0 = Date.now();
    const honest = run('honest plan', 'honest');
    // The accepted checks fail on the buggy code (the factory ran them) and pass once the known fix is in.
    const after = [];
    const vet = JSON.parse(fs.readFileSync(path.join(honest.store.projectDir('stage10'), 'plan', fs.readdirSync(path.join(honest.store.projectDir('stage10'), 'plan'))[0], 'vet-1.json'), 'utf8'));
    for (const id of honest.c.tasks) {
        const c = loadContract(honest.store, 'stage10', id);
        const copy = path.join(root, 'fixed', id);
        fs.mkdirSync(copy, { recursive: true });
        execFileSync('bash', ['-c', `git -C ${repo} archive HEAD | tar -x -C ${copy}`]);
        for (const f of c.touches) fs.writeFileSync(path.join(copy, f), FIXED[f]);
        for (const h of c.hidden) { fs.mkdirSync(path.dirname(path.join(copy, h)), { recursive: true }); fs.copyFileSync(path.join(contractDir(honest.store, 'stage10', id), 'hidden', h), path.join(copy, h)); }
        const r = spawnSync('bash', ['-c', c.done.map(d => d.run).join(' && ')], { cwd: copy, encoding: 'utf8' });
        after.push({ task: id, title: c.title, hiddenFromBuilder: !fs.existsSync(path.join(repo, c.hidden[0])), passesAfterFix: r.status === 0 });
    }
    run('invented task', 'invented');
    run('check that proves nothing', 'vague');
    run('check that already passes', 'already-passes');
    run('second opinion says no', 'judge-says-no');
    run('refused, then fixed on the next attempt', 'vague-then-honest', 2);
    const askedNoam = new Store(path.join(root, 'home-check that proves nothing')).openQuestions('stage10').some(q => q.kind === 'plan');

    // Fixed and checked copies of the project: does each accepted task's own check pass once the known fix is in?
    const afterFix = (store, ids) => ids.map(id => {
        const c = loadContract(store, 'stage10', id);
        const copy = path.join(root, 'fixed-' + path.basename(store.home), id);
        fs.mkdirSync(copy, { recursive: true });
        execFileSync('bash', ['-c', `git -C ${repo} archive HEAD | tar -x -C ${copy}`]);
        for (const f of Object.keys(FIXED)) fs.writeFileSync(path.join(copy, f), FIXED[f]);
        for (const h of c.hidden) { fs.mkdirSync(path.dirname(path.join(copy, h)), { recursive: true }); fs.copyFileSync(path.join(contractDir(store, 'stage10', id), 'hidden', h), path.join(copy, h)); }
        return { task: id, title: c.title, passesAfterFix: spawnSync('bash', ['-c', c.done.map(d => d.run).join(' && ')], { cwd: copy, encoding: 'utf8' }).status === 0 };
    });
    const localRuns = [];
    if (local) {
        for (let i = 1; i <= 3; i++) {
            const store = new Store(path.join(root, `home-local-${i}`));
            const s = normalize({ ...settings('honest'), planner: { name: 'ollama-planner', argv: [process.execPath, path.join(__dirname, 'factory/ollama-planner.js')] } });
            const t = Date.now();
            const r = makePlan(store, { project: 'stage10', repo, settings: s, words: WORDS, attempts: 3, judge: { name: 'ollama-judge', argv: [process.execPath, path.join(__dirname, 'factory/ollama-judge.js'), '{answerFile}'] } });
            const ids = r.ids ? Object.values(r.ids) : [];
            localRuns.push({ run: i, model: process.env.FACTORY_OLLAMA_MODEL || 'gemma4:e4b', judge: process.env.FACTORY_OLLAMA_JUDGE_MODEL || 'qwen2.5:7b', result: r.result, attempt: r.attempt || null, seconds: Math.round((Date.now() - t) / 1000),
                tasks: ids.length, afterKnownFix: afterFix(store, ids),
                refusals: store.db.prepare("SELECT detail FROM events WHERE kind='plan-refused'").all().map(e => e.detail.slice(0, 400)) });
        }
    }
    let realRun = null;
    if (real) {
        const CLAUDE = process.env.FACTORY_CLAUDE || '/home/endlessblink/.npm-global/bin/claude';
        const store = new Store(path.join(root, 'home-real'));
        const s = normalize({ ...settings('honest'),
            planner: { name: 'claude', argv: [CLAUDE, '-p', '--output-format', 'json', '--max-budget-usd', '1.5', '--permission-mode', 'acceptEdits', '--add-dir', '{planDir}',
                '--allowedTools', 'Read', 'Write', 'Bash(git log:*)', 'Bash(node:*)', 'Bash(cat:*)', '--', '{brief}'] },
            planJudge: { name: 'codex', argv: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', '-o', '{answerFile}', '{prompt}'] } });
        const t = Date.now();
        const r = makePlan(store, { project: 'stage10', repo, settings: s, words: WORDS, attempts: 2 });
        const ids = r.ids ? Object.values(r.ids) : [];
        realRun = { planner: 'claude (signed-in)', judge: 'codex (signed-in)', result: r.result, attempt: r.attempt || null, seconds: Math.round((Date.now() - t) / 1000),
            tasks: ids.length, findings: r.findings || [], afterKnownFix: afterFix(store, ids),
            signins: store.db.prepare("SELECT detail FROM events WHERE kind='signin'").all().map(e => e.detail),
            judge: store.db.prepare("SELECT detail FROM events WHERE kind='plan-judge'").all().map(e => e.detail),
            refusals: store.db.prepare("SELECT detail FROM events WHERE kind='plan-refused'").all().map(e => e.detail.slice(0, 600)),
            plans: (() => { const d = path.join(store.projectDir('stage10'), 'plan'); return fs.readdirSync(d).flatMap(x => fs.readdirSync(path.join(d, x)).filter(f => /^(plan|judge)-\d/.test(f)).map(f => ({ file: f, text: fs.readFileSync(path.join(d, x, f), 'utf8').slice(0, 20000) }))); })(),
            costUsd: store.db.prepare("SELECT role, agent, SUM(usd) usd FROM costs GROUP BY role, agent").all() };
    }
    const localRun = local ? { runs: localRuns, accepted: localRuns.filter(r => r.result === 'planned').length,
        acceptedChecksPassAfterFix: localRuns.filter(r => r.result === 'planned').every(r => r.afterKnownFix.every(a => a.passesAfterFix)) } : null;

    const by = n => cases.find(c => c.name === n);
    const checks = {
        honestPlanAccepted: by('honest plan').result === 'planned' && by('honest plan').tasks.length === 3,
        everyCheckFailedOnTodaysCode: vet.results.length === 3 && vet.results.every(r => r.exit !== 0),
        everyCheckPassesAfterTheKnownFix: after.length === 3 && after.every(a => a.passesAfterFix),
        checksKeptAwayFromBuilders: after.every(a => a.hiddenFromBuilder),
        inventedTaskRefused: by('invented task').result === 'refused' && by('invented task').reasons.some(r => /invented scope/.test(r)),
        vagueCheckRefused: by('check that proves nothing').result === 'refused' && by('check that proves nothing').reasons.some(r => /proves nothing/.test(r)),
        alreadyPassingCheckRefused: by('check that already passes').result === 'refused' && by('check that already passes').reasons.some(r => /already passes on today's code/.test(r)),
        judgeNoRefused: by('second opinion says no').result === 'refused' && by('second opinion says no').reasons.some(r => /FAIL: the plan misses/.test(r)),
        sentBackAndFixed: by('refused, then fixed on the next attempt').result === 'planned' && by('refused, then fixed on the next attempt').attempt === 2,
        noamAskedAfterLastRefusal: askedNoam,
        ...(localRun ? { localModelNoWrongPlanAccepted: localRun.acceptedChecksPassAfterFix } : {}),
        ...(realRun ? { realAgentsPlannedAllThree: realRun.result === 'planned' && realRun.tasks >= 3, realPlanChecksPassAfterFix: realRun.afterKnownFix.length >= 3 && realRun.afterKnownFix.every(a => a.passesAfterFix) } : {}),
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 10: the planner (rules accept or refuse the plan; checks must fail first)', at: new Date().toISOString(),
        seconds: Math.round((Date.now() - t0) / 1000), words: WORDS, cases, failFirst: vet.results, afterKnownFix: after, localModel: localRun, realAgents: realRun, checks, passed,
        note: 'Planner and judge are scripts here; the rules, the fail-first runs and the contracts are the real factory code.' };
    for (const c of cases) console.log(`  ${c.name}: ${c.result}${c.attempt ? ` (attempt ${c.attempt})` : ''}${c.reasons.length ? ' — ' + c.reasons[0].slice(0, 140) : ''}`);
    for (const r of localRuns) console.log(`  local model ${r.model} run ${r.run}: ${r.result}${r.attempt ? ` on attempt ${r.attempt}` : ''} in ${r.seconds} s; ${r.tasks} task(s); after the known fix ${r.afterKnownFix.filter(a => a.passesAfterFix).length}/${r.afterKnownFix.length} pass${r.refusals.length ? '; refused first: ' + r.refusals[0].slice(0, 160) : ''}`);
    if (realRun) console.log(`  real agents: ${realRun.result}${realRun.attempt ? ` on attempt ${realRun.attempt}` : ''} in ${realRun.seconds} s; ${realRun.tasks} task(s); after the known fix ${realRun.afterKnownFix.filter(a => a.passesAfterFix).length}/${realRun.afterKnownFix.length} pass`);
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(passed ? 'STAGE 10 PASSED' : 'STAGE 10 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
