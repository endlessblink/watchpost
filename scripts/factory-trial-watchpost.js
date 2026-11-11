#!/usr/bin/env node
// Factory stage 6, first trial: one idea goes idea -> plan -> contract -> builder -> independent checker -> join ->
// release -> watch -> report on Watchpost, with no hand in between.
// - Live Watchpost is a private copy (own port and home folder); the real install is not touched.
// - The builder is a real AI: a local model through Ollama (no cloud call, no cost).
// - The plan (one task with its hidden check) was written by the planning agent (Claude, this session) and is kept
//   below as data, exactly as the factory received it.
// - Health window 30 s for the trial (Watchpost's real setting: 10 min).
//   node scripts/factory-trial-watchpost.js [--out docs/factory-proof/stage6-watchpost.json]
'use strict';
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { load } = require('../modules/factory/settings');
const { idea, planTasks } = require('../modules/factory/intake');
const { Factory } = require('../modules/factory/runner');
const { metrics } = require('../modules/factory/metrics');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const homeAt = process.argv.indexOf('--home'); // keep the factory records (for the board)
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-trial-wp-'));
const live = path.join(root, 'watchpost');
const git = (...a) => execFileSync('git', a, { cwd: live, encoding: 'utf8' }).trim();
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const health = () => spawnSync('bash', [path.join(live, 'scripts/factory/watchpost-release.sh'), 'health'], { cwd: live, env: process.env }).status === 0;

const IDEA = 'I want plain durations everywhere: "90 seconds" should read "1 min 30 s", not raw seconds.';
const PLAN = [{
    key: 'duration', title: 'Plain duration helper (seconds to "1 min 30 s")', touches: ['modules/plain-duration.js'],
    done: [{ name: 'durations read plainly', run: 'node hidden-checks/plain-duration.check.js' }],
    hidden: [{ path: 'hidden-checks/plain-duration.check.js', content: `const { plainDuration } = require('../modules/plain-duration');
const cases = [[0, '0 s'], [45, '45 s'], [60, '1 min'], [90, '1 min 30 s'], [3600, '1 h'], [3725, '1 h 2 min 5 s']];
let bad = 0;
for (const [s, want] of cases) { const got = plainDuration(s); if (got !== want) { console.error(\`plainDuration(\${s}) = \${JSON.stringify(got)}, want \${JSON.stringify(want)}\`); bad++; } }
process.exit(bad ? 1 : 0);
` }],
}];
// The brief the builder sees comes from the plan file; this line is what the planner wrote there for the builder.
const BUILDER_NOTE = 'Export plainDuration(seconds) from modules/plain-duration.js (CommonJS, module.exports = { plainDuration }). '
    + 'Whole seconds in, text out: hours "h", minutes "min", seconds "s", largest first, skip zero parts, single spaces; 0 gives "0 s". '
    + 'Examples: 45 -> "45 s", 60 -> "1 min", 90 -> "1 min 30 s", 3600 -> "1 h", 3725 -> "1 h 2 min 5 s".';

(async () => {
    const t0 = Date.now();
    execFileSync('git', ['clone', '-q', '--no-hardlinks', here, live]);
    git('config', 'user.name', 'factory-trial'); git('config', 'user.email', 'trial@factory');
    fs.symlinkSync(path.join(here, 'node_modules'), path.join(live, 'node_modules'));
    fs.appendFileSync(path.join(live, '.git/info/exclude'), 'node_modules\n');
    const sf = path.join(live, '.watchpost/factory.json');
    const s0 = JSON.parse(fs.readFileSync(sf, 'utf8'));
    s0.watch = { ...s0.watch, minutes: 0.5, everySeconds: 3 };
    fs.writeFileSync(sf, JSON.stringify(s0, null, 2) + '\n');
    git('commit', '-qam', 'trial: 30 s health window');

    const port = await freePort();
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const restart = path.join(root, 'restart.sh');
    fs.writeFileSync(restart, `PIDF=${root}/server.pid
[ -f "$PIDF" ] && kill -- -"$(cat "$PIDF")" 2>/dev/null; sleep 0.5
setsid env -C ${live} HOME=${home} PORT=${port} INVOCATION_ID= MASTER_PLAN_PATH=${live}/MASTER_PLAN.md ${process.execPath} server.js >> ${root}/server.log 2>&1 < /dev/null &
echo $! > "$PIDF"\n`);
    Object.assign(process.env, { WATCHPOST_LIVE_DIR: live, WATCHPOST_LIVE_PORT: String(port), WATCHPOST_LIVE_RESTART: `bash ${restart}` });
    spawnSync('bash', [restart]);
    for (let i = 0; i < 60 && !health(); i++) await new Promise(r => setTimeout(r, 500));
    fs.writeFileSync(path.join(live, '.git/factory-releases'), `${git('rev-parse', 'HEAD~1')} ${git('rev-parse', 'HEAD')} ${new Date().toISOString()} released\n`);
    const liveBefore = git('rev-parse', 'HEAD');

    const { settings } = load(live);
    const store = new Store(homeAt > 0 ? path.resolve(process.argv[homeAt + 1]) : path.join(root, 'factory-home'));
    // 1. Intake, 2. plan, 3. contracts: written to the project's own plan file before any builder starts.
    const ideaId = idea(store, { project: 'watchpost', repo: live, settings, words: IDEA, ledger: 'R-26913 trial' });
    const ids = planTasks(store, { project: 'watchpost', repo: live, settings, ideaId, tasks: PLAN });
    const planFile = path.join(live, 'MASTER_PLAN.md');
    fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace(`**Touches**: modules/plain-duration.js`, `**Touches**: modules/plain-duration.js\n**What to build**: ${BUILDER_NOTE}`));
    git('commit', '-qam', `plan: ${ideaId} with ${Object.values(ids).join(', ')}`);
    // the running version already contains the plan commit (plans are not code); record that
    fs.appendFileSync(path.join(live, '.git/factory-releases'), `${liveBefore} ${git('rev-parse', 'HEAD')} ${new Date().toISOString()} released\n`);

    // 4-9. Builder (local AI), independent checker, join, release, watch.
    const factory = new Factory({ store, project: 'watchpost', repo: live, settings,
        builder: { name: 'ollama-qwen2.5', argv: [process.execPath, path.join(live, 'scripts/factory/ollama-builder.js')] },
        checker: { name: 'watchpost-checker' }, release: 'direct', backoffSeconds: 5 });
    let log = [];
    try { log = await factory.drain({ everyMs: 1000, maxMs: 20 * 60 * 1000 }); } finally { factory.close(); }

    const runs = store.db.prepare('SELECT task, attempt, builder, status, error, seconds FROM runs WHERE project=? ORDER BY id').all('watchpost');
    const verdicts = store.db.prepare('SELECT v.result, v.checker, v.reasons, r.task, r.attempt FROM verdicts v JOIN runs r ON r.id=v.run ORDER BY v.id').all();
    const releases = store.db.prepare('SELECT sha, result, detail FROM releases WHERE project=? ORDER BY id').all('watchpost');
    const events = store.db.prepare('SELECT task, kind, detail FROM events WHERE project=? ORDER BY id').all('watchpost');
    const plan = fs.readFileSync(planFile, 'utf8');
    const builtFile = fs.existsSync(path.join(live, 'modules/plain-duration.js')) ? fs.readFileSync(path.join(live, 'modules/plain-duration.js'), 'utf8') : null;
    const m = metrics(store, { project: 'watchpost' });
    const task = ids.duration;
    const checks = {
        ideaKeptInHisWords: plan.includes(`**Noam's words**: "${IDEA}"`),
        taskHadContractBeforeWork: events.findIndex(e => e.kind === 'contract' && e.task === task) < events.findIndex(e => e.kind === 'started' && e.task === task),
        builtByLocalAi: runs.some(r => r.task === task && r.builder === 'ollama-qwen2.5'),
        checkedByAnotherAgent: verdicts.some(v => v.task === task && v.result === 'passed' && v.checker !== 'ollama-qwen2.5'),
        joinedToMainLine: !!builtFile && git('log', '-1', '--format=%B').includes(`Built: ${task}`),
        releasedAndHealthy: releases.length > 0 && releases[releases.length - 1].result === 'live' && health(),
        liveRunsTheNewCode: (() => { try { return require(path.join(live, 'modules/plain-duration.js')).plainDuration(90) === '1 min 30 s'; } catch { return false; } })(),
        planShowsDone: new RegExp(`~~${task}~~`).test(plan) && new RegExp(`~~${ideaId}~~`).test(plan),
        noQuestionsToNoam: store.openQuestions('watchpost').length === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { trial: 'factory stage 6, first project: idea to live on Watchpost (private live copy), no hand in between', at: new Date().toISOString(),
        checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), seconds: Math.round((Date.now() - t0) / 1000),
        idea: { id: ideaId, words: IDEA }, plan: PLAN.map(({ hidden, ...t }) => ({ ...t, id: ids[t.key], hiddenChecks: hidden.map(h => h.path) })),
        runs, verdicts: verdicts.map(v => ({ ...v, reasons: JSON.parse(v.reasons) })), releases, builtFile, numbers: m, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    for (const r of runs) console.log(`  run ${r.task} #${r.attempt} ${r.builder}: ${r.status} ${r.error || ''}`);
    for (const v of verdicts) console.log(`  check ${v.task} #${v.attempt}: ${v.result} ${v.reasons}`);
    for (const r of releases) console.log(`  release ${r.sha.slice(0, 8)}: ${r.result} ${r.detail.slice(0, 120)}`);
    console.log(passed ? 'STAGE 6 WATCHPOST TRIAL PASSED' : 'STAGE 6 WATCHPOST TRIAL FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    store.close();
    try { process.kill(-Number(fs.readFileSync(path.join(root, 'server.pid'), 'utf8')), 'SIGTERM'); } catch { /* gone */ }
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
