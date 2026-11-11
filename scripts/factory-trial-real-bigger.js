#!/usr/bin/env node
// Factory bigger real-agent trial (Noam's yes, 11.11.2026: "Bigger real trial first", checked in session
// local_b3b89bcb's transcript). One modest idea split into four tasks: three that touch different files (so up to three
// builders run at once) and one that depends on all three. Private copy, sign-in only, nothing live.
// Real Claude builds; automatic hidden + project tests first; real Codex judges; joins one at a time with the full
// check again on top. Usage limit for the whole trial: $5 (the project's daily usage limit) - over it, the factory
// pauses and the trial stops. Release, health watch, undo and the design step are not part of this trial.
//   node scripts/factory-trial-real-bigger.js [--out docs/factory-proof/real-agents-bigger-trial.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const here = path.join(__dirname, '..');
const bin = path.join(here, 'bin/watchpost-factory');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bigger-'));
const repo = path.join(root, 'textkit');
const home = path.join(root, 'factory-home');
const CLAUDE = '/home/endlessblink/.npm-global/bin/claude';
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', ...opts });
const factory = (...args) => { try { return { code: 0, out: sh(process.execPath, [bin, ...args, '--home', home], { timeout: 90 * 60 * 1000 }) }; } catch (e) { return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; } };

// A fresh small project: a text toolkit with one existing helper and a test.
fs.mkdirSync(path.join(repo, 'src'), { recursive: true }); fs.mkdirSync(path.join(repo, 'tests'));
fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'textkit', version: '0.1.0', private: true, main: 'src/index.js', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(repo, 'src/index.js'), "exports.trimAll = s => String(s).trim();\n");
fs.writeFileSync(path.join(repo, 'tests/index.test.js'), "const test = require('node:test'); const assert = require('node:assert');\nconst { trimAll } = require('../src');\ntest('trimAll', () => assert.strictEqual(trimAll('  a '), 'a'));\n");
sh('git', ['init', '-q']); sh('git', ['config', 'user.name', 'owner']); sh('git', ['config', 'user.email', 'owner@example.invalid']);
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'A fresh project']);

const t0 = Date.now();
factory('init', repo);
const settingsFile = path.join(repo, '.watchpost/factory.json');
const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
settings.limits = { ...settings.limits, builders: 3, spendPerTaskUsd: 2, spendPerDayUsd: 5, minutesPerTask: 20, stallMinutes: 10, attempts: 3 };
fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'Add the AI Work Factory']);
const check = factory('check', repo, '--run');

const IDEA = 'Give the text toolkit a "card" for any title: a web-safe slug, the word count, and the title in Title Case, all in one call.';
const ideaId = factory('idea', repo, IDEA, '--ledger', 'R-26999 bigger real-agent trial').out.trim().split('\n').pop();
const check1 = (mod, fn, cases) => `const { ${fn} } = require('../src/${mod}');\nconst cases = ${JSON.stringify(cases)};\nlet bad = 0; for (const [i, w] of cases) { const g = ${fn}(i); if (JSON.stringify(g) !== JSON.stringify(w)) { console.error(\`${fn}(\${JSON.stringify(i)}) = \${JSON.stringify(g)}, want \${JSON.stringify(w)}\`); bad++; } }\nprocess.exit(bad ? 1 : 0);\n`;
const PLAN = [
    { key: 'slug', title: 'Slug helper ("Hello World!" to "hello-world")', touches: ['src/slug.js'],
        note: "CommonJS module src/slug.js ending with module.exports = { slug }; slug(text): lowercase, accents removed, every run of characters other than a-z and 0-9 becomes one '-', no '-' at either end.",
        hidden: check1('slug', 'slug', [['Hello World!', 'hello-world'], ['  Many   spaces ', 'many-spaces'], ['Ünïcödé & more', 'unicode-more'], ['', '']]) },
    { key: 'words', title: 'Word count helper', touches: ['src/words.js'],
        note: "CommonJS module src/words.js ending with module.exports = { wordCount }; wordCount(text): number of words, a word being a run of letters or digits (Unicode letters count); punctuation and spaces only separate.",
        hidden: check1('words', 'wordCount', [['Hello World!', 2], ['  one  ', 1], ['', 0], ["it's 2 o'clock", 5], ['Ünïcödé & more', 2]]) },
    { key: 'title', title: 'Title Case helper', touches: ['src/title.js'],
        note: "CommonJS module src/title.js ending with module.exports = { titleCase }; titleCase(text): collapse runs of spaces to one, trim, and make the first letter of every word upper case and the rest lower case.",
        hidden: check1('title', 'titleCase', [['hello world', 'Hello World'], ['  mIXED   case ', 'Mixed Case'], ['', ''], ['a', 'A']]) },
    { key: 'card', title: 'Title card: slug, word count and Title Case in one call', touches: ['src/card.js'], after: ['slug', 'words', 'title'],
        note: "CommonJS module src/card.js ending with module.exports = { card }; card(title) returns { slug, words, title } by calling slug() from ./slug, wordCount() from ./words and titleCase() from ./title. Do not reimplement them.",
        hidden: check1('card', 'card', [['hello world', { slug: 'hello-world', words: 2, title: 'Hello World' }], ['', { slug: '', words: 0, title: '' }]]) },
];
fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify(PLAN.map(t => ({ key: t.key, title: t.title, touches: t.touches, after: t.after,
    done: [{ name: 'does what the task says', run: `node hidden-checks/${t.key}.check.js` }],
    hidden: [{ path: `hidden-checks/${t.key}.check.js`, content: t.hidden }],
    judge: `Read ${t.touches[0]}. Does it use only plain JavaScript (no third-party package, no network or file access)${t.key === 'card' ? ', and does it call the existing slug, wordCount and titleCase helpers instead of reimplementing them' : ''}?` }))));
const planOut = factory('plan', repo, path.join(root, 'plan.json'), '--idea', ideaId);
const ids = JSON.parse(planOut.out.trim().split('\n').pop() || '{}');
const planFile = path.join(repo, 'MASTER_PLAN.md');
let text = fs.readFileSync(planFile, 'utf8');
for (const t of PLAN) text = text.replace(`**Touches**: ${t.touches[0]}\n`, `**Touches**: ${t.touches[0]}\n**What to build**: ${t.note}\n`);
fs.writeFileSync(planFile, text);
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', `plan: ${ideaId}`]);

const builder = { name: 'claude', argv: [CLAUDE, '-p', '--output-format', 'json', '--max-budget-usd', '1.5', '--permission-mode', 'acceptEdits', '--add-dir', '{runDir}',
    '--allowedTools', 'Read', 'Edit', 'Write', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(node:*)', 'Bash(cat:*)', '--', '{brief}'] };
const checker = { name: 'codex', judge: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', '-o', '{answerFile}', '{prompt}'] };
fs.writeFileSync(path.join(root, 'builder.json'), JSON.stringify(builder));
fs.writeFileSync(path.join(root, 'checker.json'), JSON.stringify(checker));
const run = factory('run', repo, '--release', 'none', '--builder', path.join(root, 'builder.json'), '--checker', path.join(root, 'checker.json'));
const totalSeconds = Math.round((Date.now() - t0) / 1000);

const Database = require('better-sqlite3');
const db = new Database(path.join(home, 'factory.sqlite'), { readonly: true });
const runs = db.prepare('SELECT id, task, attempt, builder, status, error, started_at, ended_at, seconds, spend, signin FROM runs ORDER BY id').all();
const verdicts = db.prepare('SELECT run, checker, result, reasons FROM verdicts ORDER BY id').all().map(v => ({ ...v, reasons: JSON.parse(v.reasons) }));
let costs = []; try { costs = db.prepare('SELECT task, run, role, agent, usd FROM costs ORDER BY id').all(); } catch { /* none */ }
const questions = db.prepare('SELECT task, kind, question, status, safety FROM questions ORDER BY id').all();
const events = db.prepare("SELECT task, kind, detail, at FROM events WHERE kind IN ('signin','signin-refused','judge','judge-no-verdict','joined','join-conflict','join-red','rejected','stalled','over-time','over-spend') ORDER BY id").all();
db.close();
const { Store } = require('../modules/factory/store');
const store = new Store(home);
const board = require('../modules/factory/board').boardData(store);
store.close();
const overlap = (a, b) => Date.parse(a.started_at) < Date.parse(b.ended_at || a.ended_at) && Date.parse(b.started_at) < Date.parse(a.ended_at || b.ended_at);
const firstWave = runs.filter(r => r.attempt === 1 && r.task !== ids.card);
const parallel = firstWave.length >= 2 && firstWave.some((a, i) => firstWave.slice(i + 1).some(b => overlap(a, b)));
const cardRun = runs.find(r => r.task === ids.card);
const depsDoneFirst = !!cardRun && [ids.slug, ids.words, ids.title].every(id => runs.some(r => r.task === id && r.status === 'joined' && Date.parse(r.ended_at) <= Date.parse(cardRun.started_at)));
const plan = fs.readFileSync(planFile, 'utf8');
const usageTotal = runs.reduce((s, r) => s + (r.spend || 0), 0) + costs.filter(c => c.role !== 'builder').reduce((s, c) => s + c.usd, 0);
const perTask = Object.fromEntries(PLAN.map(t => { const rs = runs.filter(r => r.task === ids[t.key]); return [t.key, {
    id: ids[t.key], attempts: rs.length, final: rs.length ? rs[rs.length - 1].status : 'not started', seconds: Math.round(rs.reduce((s, r) => s + (r.seconds || 0), 0)),
    builderUsage: Math.round(rs.reduce((s, r) => s + (r.spend || 0), 0) * 10000) / 10000, signin: [...new Set(rs.map(r => r.signin))],
    verdicts: verdicts.filter(v => rs.some(r => r.id === v.run)).map(v => `${v.checker}: ${v.result}${v.reasons.length ? ' — ' + v.reasons.join('; ') : ''}`) }]; }));
const checks = {
    settingsReady: check.code === 0,
    everyAgentOnSignIn: runs.length > 0 && runs.every(r => /claude\.ai/.test(r.signin)) && events.filter(e => e.kind === 'signin' && /^judge/.test(e.detail)).every(e => /ChatGPT/.test(e.detail)) && !events.some(e => e.kind === 'signin-refused'),
    buildersRanAtOnce: parallel,
    dependentWaitedForItsTasks: depsDoneFirst,
    allTasksJoined: Object.values(perTask).every(t => t.final === 'joined'),
    ideaClosed: new RegExp(`~~${ideaId}~~`).test(plan),
    noCollision: !events.some(e => e.kind === 'join-conflict'),
    usageUnderFiveDollars: usageTotal < 5,
};
const passed = Object.values(checks).every(Boolean);
const result = { trial: 'bigger real-agent trial: one idea, four tasks, up to three builders at once (Noam yes 11.11, checked in session local_b3b89bcb)', at: new Date().toISOString(),
    checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), totalSeconds, idea: { id: ideaId, words: IDEA }, tasks: ids, perTask,
    usage: { totalEstimateUsd: Math.round(usageTotal * 10000) / 10000, byRole: board.numbers.costByRole, note: 'Claude usage is its own estimate on the signed-in plan, not money charged; Codex reports tokens only' },
    codexTokens: events.filter(e => e.kind === 'judge').map(e => (e.detail.match(/tokens used \/ ([\d,]+)/) || [])[1]).filter(Boolean),
    runs, verdicts, questions, events, boardNumbers: board.numbers,
    standIns: ['release, health watch and undo: not exercised (no release step on this private copy)', 'design step, QA and reviewer: not exercised (the tasks are code tasks, so the rule router sent none of them there)', 'planner: the plan was written by the planning Claude session as data'],
    checkOutput: check.out.split('\n').slice(-6), runOutput: run.out.split('\n').slice(-30), checks, passed };
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const r of runs) console.log(`  run ${r.id} ${r.task} #${r.attempt}: ${r.status} ${Math.round(r.seconds || 0)}s ~$${(r.spend || 0).toFixed(3)} [${r.signin}] ${r.error ? '— ' + r.error.slice(0, 140) : ''}`);
for (const q of questions) console.log(`  question ${q.task} ${q.kind}: ${q.question.slice(0, 160)}`);
console.log(`total ${totalSeconds}s, usage estimate ~$${usageTotal.toFixed(3)}`);
console.log(passed ? 'BIGGER REAL-AGENT TRIAL PASSED' : 'BIGGER REAL-AGENT TRIAL DID NOT PASS');
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
fs.rmSync(root, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
