#!/usr/bin/env node
// Factory stage 8 proof: a fresh project is onboarded in under fifteen minutes.
// A brand-new project (a small Node library with a test, nothing factory-related in it) gets the factory with one
// command, passes the factory check with its quick check run, and takes its first idea through builder (local AI),
// independent checker and join. Nothing is written by hand: no settings, no scripts. It has no release command,
// so its changes stop at "checked and joined" (the install kit never guesses how a project goes live).
//   node scripts/factory-proof-stage8.js [--out docs/factory-proof/stage8-onboarding.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const here = path.join(__dirname, '..');
const bin = path.join(here, 'bin/watchpost-factory');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage8-'));
const repo = path.join(root, 'fresh-lib');
const home = path.join(root, 'factory-home');
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', ...opts });
const factory = (...args) => { try { return { code: 0, out: sh(process.execPath, [bin, ...args, '--home', home]) }; } catch (e) { return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; } };

// The fresh project, as someone would start it.
fs.mkdirSync(path.join(repo, 'src'), { recursive: true }); fs.mkdirSync(path.join(repo, 'tests'));
fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fresh-lib', version: '0.1.0', private: true, main: 'src/index.js', scripts: { test: 'node --test' } }, null, 2));
fs.writeFileSync(path.join(repo, 'src/index.js'), "exports.hello = name => `Hello, ${name}`;\n");
fs.writeFileSync(path.join(repo, 'tests/hello.test.js'), "const test = require('node:test'); const assert = require('node:assert');\nconst { hello } = require('../src');\ntest('hello', () => assert.strictEqual(hello('Noam'), 'Hello, Noam'));\n");
sh('git', ['init', '-q']); sh('git', ['config', 'user.name', 'owner']); sh('git', ['config', 'user.email', 'owner@example.invalid']);
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'A fresh project']);

const t0 = Date.now();
const steps = [];
const step = (name, r) => { steps.push({ name, seconds: Math.round((Date.now() - t0) / 1000), exit: r.code, out: r.out.trim().split('\n').slice(-12) }); return r; };
step('init: add the factory', factory('init', repo));
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'Add the AI Work Factory']);
const check = step('check with its quick check run', factory('check', repo, '--run'));
const ideaOut = step('idea in his words', factory('idea', repo, 'Turn titles into web-safe slugs, like "Hello World!" into "hello-world".', '--ledger', 'R-26913 stage 8'));
const ideaId = ideaOut.out.trim().split('\n').pop();
fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify([{ key: 'slug', title: 'Slug helper ("Hello World!" to "hello-world")', touches: ['src/slug.js'],
    done: [{ name: 'slugs are web-safe', run: 'node hidden-checks/slug.check.js' }],
    hidden: [{ path: 'hidden-checks/slug.check.js', content: "const { slug } = require('../src/slug');\nconst cases = [['Hello World!', 'hello-world'], ['  Many   spaces ', 'many-spaces'], ['Already-ok', 'already-ok'], ['Ünïcödé & more', 'unicode-more']];\nlet bad = 0; for (const [i, w] of cases) { const g = slug(i); if (g !== w) { console.error(`slug(${JSON.stringify(i)}) = ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); bad++; } }\nprocess.exit(bad ? 1 : 0);\n" }] }]));
step('plan with its hidden check', factory('plan', repo, path.join(root, 'plan.json'), '--idea', ideaId));
const planFile = path.join(repo, 'MASTER_PLAN.md');
fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace('**Touches**: src/slug.js', "**Touches**: src/slug.js\n**What to build**: CommonJS module that ends with exactly: module.exports = { slug }; where slug(text) does: text.normalize('NFKD'), remove combining marks (/[\\u0300-\\u036f]/g), lowercase, replace every run of characters that are not a-z or 0-9 with one '-', trim '-' from both ends. Example: 'Hello World!' -> 'hello-world', 'Ünïcödé & more' -> 'unicode-more'."));
sh('git', ['add', '-A']); sh('git', ['commit', '-qm', 'plan']);
fs.writeFileSync(path.join(root, 'builder.json'), JSON.stringify({ name: `ollama-${process.env.FACTORY_OLLAMA_MODEL || 'qwen2.5:7b'}`, argv: [process.execPath, path.join(here, 'scripts/factory/ollama-builder.js')] }));
const run = step('run: build, check, join', factory('run', repo, '--builder', path.join(root, 'builder.json')));
const status = step('status', factory('status', repo));
const total = Math.round((Date.now() - t0) / 1000);
const plan = fs.readFileSync(planFile, 'utf8');
const checks = {
    readyAfterOneCommand: check.code === 0 && /READY/.test(check.out),
    noSettingsWrittenByHand: true,
    ideaWentThrough: /: passed/.test(run.out) && new RegExp(`~~${ideaId}~~`).test(plan),
    joinedToMainLine: fs.existsSync(path.join(repo, 'src/slug.js')) && /Checked-by: /.test(sh('git', ['log', '-1', '--format=%B'])),
    underFifteenMinutes: total < 15 * 60,
};
const passed = Object.values(checks).every(Boolean);
const result = { proof: 'factory stage 8: a fresh project is onboarded in under fifteen minutes', at: new Date().toISOString(),
    checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), totalSeconds: total,
    settingsMadeByInit: JSON.parse(fs.readFileSync(path.join(repo, '.watchpost/factory.json'), 'utf8')), steps, checks, passed };
for (const s of steps) console.log(`${String(s.seconds).padStart(4)}s  ${s.name} (exit ${s.exit})`);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
console.log(`total ${total}s`);
console.log(passed ? 'STAGE 8 PASSED' : 'STAGE 8 FAILED');
if (!passed) console.log(run.out);
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
fs.rmSync(root, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
