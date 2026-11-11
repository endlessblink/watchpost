#!/usr/bin/env node
// Factory trial on any project: idea -> plan -> contracts -> builder -> independent checker -> join -> release ->
// watch -> numbers, on a private clone of the project. Uses only the project's own settings file and the trial
// description below; no factory code is specific to the project.
//   node scripts/factory-trial.js TRIAL.json [--out RESULT.json]
// TRIAL.json: { "project": "/abs/path", "idea": "his words", "ledger": "R-…", "plan": [tasks as for 'plan'],
//   "notes": { "<task key>": "what to build, for the builder" }, "builder": "ollama" | { name, argv },
//   "release": "direct" | "none", "env": { … extra environment for the release, watch and rollback commands … },
//   "settingsOverride": { … e.g. a shorter watch window for the trial … } }
// "$CLONE" in env values stands for the private clone's folder.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load, inspect } = require('../modules/factory/settings');
const { idea, planTasks } = require('../modules/factory/intake');
const { Factory } = require('../modules/factory/runner');
const { metrics } = require('../modules/factory/metrics');

const trialFile = path.resolve(process.argv[2]);
const outAt = process.argv.indexOf('--out');
const homeAt = process.argv.indexOf('--home'); // keep the factory records (for the board)
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const trial = JSON.parse(fs.readFileSync(trialFile, 'utf8'));
const here = path.join(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-trial-'));
const repo = path.join(root, path.basename(trial.project));

(async () => {
    const t0 = Date.now();
    const factoryAt = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim();
    execFileSync('git', ['clone', '-q', '--no-hardlinks', trial.project, repo]);
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
    git('config', 'user.name', 'factory-trial'); git('config', 'user.email', 'trial@factory');
    for (const [k, v] of Object.entries(trial.env || {})) process.env[k] = String(v).replaceAll('$CLONE', repo);
    // Onboarding (stage 8): a project without a settings file gets one from the install command, plus what only
    // its owner can say (trial.settingsPatch: e.g. how to start it, how it goes live). Timed.
    let onboarding = null;
    if (!fs.existsSync(path.join(repo, '.watchpost/factory.json'))) {
        const t = Date.now();
        const r = require('../modules/factory/init').init(repo, { name: trial.name });
        const file = path.join(repo, '.watchpost/factory.json');
        for (const [dest, src] of Object.entries(trial.addFiles || {})) {
            fs.mkdirSync(path.dirname(path.join(repo, dest)), { recursive: true });
            fs.copyFileSync(path.join(here, src), path.join(repo, dest)); // src: relative to the factory checkout
            git('add', '--', dest);
        }
        const merged = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...(trial.settingsPatch || {}) };
        fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n');
        git('add', '-A', '--', '.watchpost/factory.json', '.gitignore', ...(r.wrote.includes(merged.plan) ? [merged.plan] : []));
        git('commit', '-qm', 'Add the AI Work Factory settings file');
        onboarding = { seconds: Math.round((Date.now() - t) / 1000), detected: r.kind, firstCheck: r.result.items.filter(i => i.level !== 'ok').map(i => i.say), patchedFields: Object.keys(trial.settingsPatch || {}) };
    }
    const before = inspect(repo, { run: true });
    const { settings: base, problems } = load(repo);
    if (!base || problems.length) throw new Error(`settings file not usable: ${problems.join(' ')}`);
    const settings = { ...base, ...(trial.settingsOverride || {}) };
    const store = new Store(homeAt > 0 ? path.resolve(process.argv[homeAt + 1]) : path.join(root, 'factory-home'));
    const ideaId = idea(store, { project: settings.name, repo, settings, words: trial.idea, ledger: trial.ledger || '' });
    const ids = planTasks(store, { project: settings.name, repo, settings, ideaId, tasks: trial.plan });
    const planFile = path.join(repo, settings.plan);
    let text = fs.readFileSync(planFile, 'utf8');
    for (const [key, note] of Object.entries(trial.notes || {})) {
        text = text.replace(new RegExp(`(### ${ids[key]}: [^\\n]*\\n(?:(?!### )[^\\n]*\\n)*?\\*\\*Touches\\*\\*: [^\\n]*\\n)`), `$1**What to build**: ${note}\n`);
    }
    fs.writeFileSync(planFile, text);
    git('add', '--', settings.plan); git('commit', '-qm', `plan: ${ideaId} (${Object.values(ids).join(', ')})`);
    const builder = trial.builder === 'ollama' ? { name: `ollama-${process.env.FACTORY_OLLAMA_MODEL || 'qwen2.5:7b'}`, argv: [process.execPath, path.join(here, 'scripts/factory/ollama-builder.js')] } : trial.builder;
    const factory = new Factory({ store, project: settings.name, repo, settings, builder, checker: { name: 'factory-checker' }, release: trial.release || 'direct', backoffSeconds: 5 });
    try { await factory.drain({ everyMs: 1000, maxMs: 30 * 60 * 1000 }); } finally { factory.close(); }

    const runs = store.db.prepare('SELECT task, attempt, builder, status, error, seconds FROM runs WHERE project=? ORDER BY id').all(settings.name);
    const verdicts = store.db.prepare('SELECT r.task, r.attempt, v.checker, v.result, v.reasons FROM verdicts v JOIN runs r ON r.id=v.run WHERE r.project=? ORDER BY v.id').all(settings.name);
    const releases = store.db.prepare('SELECT sha, result, detail FROM releases WHERE project=? ORDER BY id').all(settings.name);
    const finalPlan = fs.readFileSync(planFile, 'utf8');
    const factoryNow = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim();
    const checks = {
        settingsFileWasEnough: before.ready,
        everyTaskDone: Object.values(ids).every(id => new RegExp(`~~${id}~~`).test(finalPlan)),
        ideaClosed: new RegExp(`~~${ideaId}~~`).test(finalPlan),
        releasedAndHealthy: (trial.release || 'direct') === 'none' || (releases.length > 0 && releases[releases.length - 1].result === 'live'),
        noFactoryCodeChanged: factoryNow === factoryAt && execFileSync('git', ['status', '--porcelain', '--', 'modules', 'bin', 'scripts/factory'], { cwd: here, encoding: 'utf8' }).trim() === '',
        noQuestionsToNoam: store.openQuestions(settings.name).length === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { trial: path.basename(trialFile), project: trial.project, onboarding, checkAfterOnboarding: before.items.filter(i => i.level !== 'ok').map(i => i.say), kind: before.items.find(i => /set \(/.test(i.say))?.say || '', at: new Date().toISOString(),
        factoryCommit: factoryAt.slice(0, 10), seconds: Math.round((Date.now() - t0) / 1000), idea: { id: ideaId, words: trial.idea },
        tasks: ids, runs, verdicts: verdicts.map(v => ({ ...v, reasons: JSON.parse(v.reasons) })), releases, numbers: metrics(store, { project: settings.name }), checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    for (const r of runs) console.log(`  run ${r.task} #${r.attempt} ${r.builder}: ${r.status} ${r.error || ''}`);
    for (const v of verdicts) console.log(`  check ${v.task} #${v.attempt}: ${v.result} ${v.reasons}`);
    for (const r of releases) console.log(`  release ${r.sha.slice(0, 8)}: ${r.result} ${r.detail.slice(0, 120)}`);
    console.log(passed ? 'TRIAL PASSED' : 'TRIAL FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    store.close();
    if (trial.cleanup) execFileSync('bash', ['-c', trial.cleanup.replaceAll('$CLONE', repo)], { stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
