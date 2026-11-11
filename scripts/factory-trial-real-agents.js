#!/usr/bin/env node
// Factory trial with REAL agents (Noam's yes, 11.11.2026, relayed from session local_b3b89bcb and checked in its
// transcript: "Yes, run the trial (Recommended)" — one small task, private copy, under $5, nothing live).
// One small task goes idea -> plan -> contract -> builder (real Claude, `claude -p`, capped per attempt) ->
// independent checker (automatic hidden + project tests, then real Codex as the AI judge) -> join. No release.
//   node scripts/factory-trial-real-agents.js [--out docs/factory-proof/real-agents-trial.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const here = path.join(__dirname, '..');
const bin = path.join(here, 'bin/watchpost-factory');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-real-'));
const repo = path.join(root, 'fresh-lib');
const home = path.join(root, 'factory-home');
const PER_ATTEMPT_USD = 1.5; // three attempts at most: 4.50 + the judge stays under the $5 task limit
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', ...opts });
const factory = (...args) => { try { return { code: 0, out: sh(process.execPath, [bin, ...args, '--home', home], { timeout: 45 * 60 * 1000 }) }; } catch (e) { return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; } };

fs.mkdirSync(path.join(repo, 'src'), { recursive: true }); fs.mkdirSync(path.join(repo, 'tests'));
fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fresh-lib', version: '0.1.0', private: true, main: 'src/index.js', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(repo, 'src/index.js'), "exports.hello = name => `Hello, ${name}`;\n");
fs.writeFileSync(path.join(repo, 'tests/hello.test.js'), "const test = require('node:test'); const assert = require('node:assert');\nconst { hello } = require('../src');\ntest('hello', () => assert.strictEqual(hello('Noam'), 'Hello, Noam'));\n");
sh('git', ['init', '-q']); sh('git', ['config', 'user.name', 'owner']); sh('git', ['config', 'user.email', 'owner@example.invalid']);
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'A fresh project']);

const t0 = Date.now();
factory('init', repo);
const settingsFile = path.join(repo, '.watchpost/factory.json');
const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
settings.limits = { ...settings.limits, spendPerTaskUsd: 5, minutesPerTask: 20, stallMinutes: 10 };
fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'Add the AI Work Factory']);
const check = factory('check', repo, '--run');
const ideaId = factory('idea', repo, 'Turn titles into web-safe slugs, like "Hello World!" into "hello-world".', '--ledger', 'R-26941 real-agent trial').out.trim().split('\n').pop();
fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify([{ key: 'slug', title: 'Slug helper ("Hello World!" to "hello-world")', touches: ['src/slug.js'],
    done: [{ name: 'slugs are web-safe', run: 'node hidden-checks/slug.check.js' }],
    hidden: [{ path: 'hidden-checks/slug.check.js', content: "const { slug } = require('../src/slug');\nconst cases = [['Hello World!', 'hello-world'], ['  Many   spaces ', 'many-spaces'], ['Already-ok', 'already-ok'], ['Ünïcödé & more', 'unicode-more'], ['', '']];\nlet bad = 0; for (const [i, w] of cases) { const g = slug(i); if (g !== w) { console.error(`slug(${JSON.stringify(i)}) = ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); bad++; } }\nprocess.exit(bad ? 1 : 0);\n" }],
    judge: 'Read src/slug.js. Does it use only plain JavaScript (no third-party package, no network or file access) and handle empty input without throwing?' }]));
const planOut = factory('plan', repo, path.join(root, 'plan.json'), '--idea', ideaId);
const planFile = path.join(repo, 'MASTER_PLAN.md');
fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace('**Touches**: src/slug.js', "**Touches**: src/slug.js\n**What to build**: CommonJS module src/slug.js ending with module.exports = { slug }; slug(text) returns a lowercase, web-safe slug: accents removed, every run of characters other than a-z and 0-9 becomes one '-', no '-' at either end."));
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'plan']);

const builder = { name: 'claude', argv: ['/home/endlessblink/.npm-global/bin/claude', '-p', '--output-format', 'json', '--max-budget-usd', String(PER_ATTEMPT_USD), '--permission-mode', 'acceptEdits', '--add-dir', '{runDir}',
    '--allowedTools', 'Read', 'Edit', 'Write', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(node:*)', 'Bash(cat:*)', '--', '{brief}'] };
const checker = { name: 'codex', judge: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', '-o', '{answerFile}', '{prompt}'] };
fs.writeFileSync(path.join(root, 'builder.json'), JSON.stringify(builder));
fs.writeFileSync(path.join(root, 'checker.json'), JSON.stringify(checker));
const run = factory('run', repo, '--release', 'none', '--builder', path.join(root, 'builder.json'), '--checker', path.join(root, 'checker.json'));
const totalSeconds = Math.round((Date.now() - t0) / 1000);

// Read the record the factory kept.
const Database = require('better-sqlite3');
const db = new Database(path.join(home, 'factory.sqlite'), { readonly: true });
const runs = db.prepare('SELECT id, task, attempt, builder, status, error, seconds, spend, signin FROM runs ORDER BY id').all();
const verdicts = db.prepare('SELECT run, checker, result, reasons FROM verdicts ORDER BY id').all();
let costs = []; try { costs = db.prepare('SELECT task, run, role, agent, usd FROM costs ORDER BY id').all(); } catch { /* none */ }
const questions = db.prepare('SELECT task, kind, question, status FROM questions').all();
const judgeSaid = db.prepare("SELECT detail FROM events WHERE kind='judge' ORDER BY id").all().map(e => e.detail);
const signins = db.prepare("SELECT detail FROM events WHERE kind IN ('signin','signin-refused') ORDER BY id").all().map(e => e.detail);
db.close();
const runLogs = runs.map(r => { const f = path.join(home, 'fresh-lib', 'runs', String(r.id), 'builder.log'); return { run: r.id, tail: fs.existsSync(f) ? fs.readFileSync(f, 'utf8').slice(-1500) : '' }; });
const plan = fs.readFileSync(planFile, 'utf8');
const builderSpend = runs.reduce((s, r) => s + (r.spend || 0), 0);
const checks = {
    settingsReady: check.code === 0,
    builtByRealClaude: runs.some(r => r.builder === 'claude' && ['joined', 'checked', 'built', 'rejected'].includes(r.status)),
    judgedByRealCodex: verdicts.some(v => v.checker === 'codex'),
    joined: runs.some(r => r.status === 'joined') && new RegExp(`~~${ideaId}~~`).test(plan),
    underFiveDollars: builderSpend < 5,
    atMostThreeAttempts: runs.length <= 3,
};
const passed = Object.values(checks).every(Boolean);
const result = { trial: 'one small task with real agents on a private copy (Noam yes 11.11, relayed by local_b3b89bcb, checked in its transcript)', at: new Date().toISOString(),
    checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), totalSeconds,
    roles: { planner: 'this Claude session (plan written as data)', builder: `claude -p (Claude Code ${execFileSync('/home/endlessblink/.npm-global/bin/claude', ['--version'], { encoding: 'utf8' }).trim()}), $${PER_ATTEMPT_USD} cap per attempt`,
        checker: 'automatic: hidden test + project tests (code, no AI)', judge: `codex exec, read-only (${execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()})` },
    runs, verdicts: verdicts.map(v => ({ ...v, reasons: JSON.parse(v.reasons) })), costs, builderSpendUsd: Math.round(builderSpend * 10000) / 10000,
    judgeSaid, signins, usageNote: 'dollar figures are the CLI usage estimate on the signed-in account, not money charged',
    codexCost: costs.some(c => c.role === 'judge') ? `measured: $${costs.filter(c => c.role === 'judge').reduce((s, c) => s + c.usd, 0)}`
        : judgeSaid.some(t => /tokens used/i.test(t)) ? `not measurable in dollars: the Codex CLI prints only tokens (${(judgeSaid.join(' ').match(/tokens used[^/]*/i) || [''])[0].trim()}); dollars are on the OpenAI usage page`
        : judgeSaid.length ? 'not measurable: the Codex CLI printed no cost or token count' : 'Codex did not run (nothing reached the judge)', questions, checkOutput: check.out.split('\n').slice(-8), planOutput: planOut.out.trim(),
    runOutput: run.out.split('\n').slice(-20), runLogs, checks, passed };
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const r of runs) console.log(`  run ${r.id} ${r.task} #${r.attempt} ${r.builder}: ${r.status} ${Math.round(r.seconds || 0)}s $${(r.spend || 0).toFixed(4)} ${r.error ? '— ' + r.error.slice(0, 160) : ''}`);
for (const v of verdicts) console.log(`  verdict run ${v.run} by ${v.checker}: ${v.result} ${v.reasons}`);
console.log(`total ${totalSeconds}s, builder spend $${builderSpend.toFixed(4)}`);
console.log(passed ? 'REAL-AGENT TRIAL PASSED' : 'REAL-AGENT TRIAL DID NOT PASS');
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
fs.rmSync(root, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
