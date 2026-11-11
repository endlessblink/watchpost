#!/usr/bin/env node
// Factory stage 5, LIVE proof (Noam's yes, 11.11.2026: "Prove undo on live"): a deliberately bad release of the
// RUNNING Watchpost (port 6010, the main checkout) is undone by itself.
//   1. A bad change is made on top of the live main line: the running server stops answering "next task id"
//      45 s after it starts. It is a real commit, kept on branch factory/stage5-live-bad and, after the undo, in
//      main's history next to the factory's undo commit.
//   2. The project's own checks (quick, full, smoke — exactly what the build manager would run, from the entry made
//      from the settings file) run on that change in a private copy. They pass: the break only shows on the server
//      that has been running for a while.
//   3. The factory's release step puts it live on the running Watchpost with the REAL settings (health every 30 s
//      for 10 min, two bad answers in a row = undo). Nothing is shortened. The live build manager (Freelance Desk)
//      is not used or touched.
//   4. Checked afterwards: the release record says "undone", main's newest commit is the undo and its code equals
//      the code before, Watchpost answers, a "learn" task was added, Noam was told on the factory board.
//   node scripts/factory-proof-stage5-live.js [--out docs/factory-proof/stage5-undo-live.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync, spawn } = require('child_process');

const here = path.join(__dirname, '..');
const live = fs.realpathSync(path.join(os.homedir(), '.watchpost'));
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? path.resolve(process.argv[outAt + 1]) : null;
const PORT = 6010;
const BRANCH = 'factory/stage5-live-bad';
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const say = m => console.log(`[${stamp().slice(11, 19)}] ${m}`);
const healthy = () => spawnSync('bash', [path.join(here, 'scripts/factory/watchpost-release.sh'), 'health'], { encoding: 'utf8' }).status === 0;
const nextIdAnswers = async () => { try { return (await fetch(`http://127.0.0.1:${PORT}/api/next-id`, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; } };
const unit = name => {
    const r = spawnSync('systemctl', ['--user', 'show', name, '-p', 'ActiveState,MainPID,NRestarts'], { encoding: 'utf8' });
    return Object.fromEntries(r.stdout.trim().split('\n').map(l => l.split('=')));
};
const stop = msg => { console.error(`STOPPED before anything went live: ${msg}`); process.exit(3); };

(async () => {
    const t0 = Date.now();
    // 0. Preconditions: the running Watchpost answers, nothing else is releasing, main is where we expect it.
    const base = git(live, 'rev-parse', 'HEAD');
    if (git(live, 'rev-parse', '--abbrev-ref', 'HEAD') !== 'main') stop('the live folder is not on main');
    if (!healthy()) stop('the running Watchpost does not answer before the test');
    if (git(live, 'status', '--porcelain', '--', 'server.js')) stop('server.js has unsaved changes in the live folder');
    const relLog = path.join(git(live, 'rev-parse', '--absolute-git-dir'), 'factory-releases');
    const before = { base, serverJsClean: true, healthy: true, releaseLogExisted: fs.existsSync(relLog),
        watchpost: unit('watchpost.service'), buildWorker: unit('watchpost-build-worker.service') };
    say(`live main is ${base.slice(0, 10)}; Watchpost answers`);

    // 1. The bad change, made without touching any checkout: blob + tree + commit on top of live main.
    const src = git(live, 'show', `${base}:server.js`);
    const anchor = "app.get('/api/next-id', (req, res) => {\n";
    if (!src.includes(anchor)) stop('could not find the next-id route to break');
    const broken = src.replace(anchor, `${anchor}    // Deliberately bad change for the factory stage 5 live proof: the running server stops answering 45 s after start.\n    if (require.main === module && process.uptime() > 45) return res.status(500).json({ error: 'deliberate break: factory stage 5 live proof' });\n`) + '\n';
    const tmpIndex = path.join(os.tmpdir(), `stage5-live-index-${process.pid}`);
    const gi = (...a) => execFileSync('git', a, { cwd: live, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: tmpIndex } }).trim();
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: live, input: broken, encoding: 'utf8' }).trim();
    gi('read-tree', base);
    gi('update-index', '--cacheinfo', `100644,${blob},server.js`);
    const tree = gi('write-tree');
    fs.rmSync(tmpIndex, { force: true });
    const sha = execFileSync('git', ['-c', 'user.name=Watchpost factory proof', '-c', 'user.email=factory@localhost', 'commit-tree', tree, '-p', base,
        '-m', 'Factory stage 5 live proof: deliberately bad change (next task id stops answering 45 s after start)\n\nNoam\'s yes 11.11.2026 ("Prove undo on live"). The factory must undo this by itself.'],
    { cwd: live, encoding: 'utf8' }).trim();
    git(live, 'branch', '-f', BRANCH, sha);
    say(`bad change ${sha.slice(0, 10)} saved on ${BRANCH}`);

    // 2. The project's own checks on the bad change, in a private copy (exactly the build manager's commands).
    const { load } = require('../modules/factory/settings');
    const { buildManagerEntry } = require('../modules/factory/release');
    const { settings } = load(live);
    const entry = buildManagerEntry(settings, live);
    const copy = path.join(live, '.worktrees', 'stage5-live-check');
    if (fs.existsSync(copy)) git(live, 'worktree', 'remove', '--force', copy);
    git(live, 'worktree', 'add', '-q', '--detach', copy, sha);
    const checks = [];
    for (const c of [...entry.quick, ...entry.full]) {
        const s = Date.now();
        const r = spawnSync(c.argv[0], c.argv.slice(1), { cwd: copy, env: { ...process.env, ...c.env }, encoding: 'utf8', timeout: c.timeoutSeconds * 1000, maxBuffer: 64 << 20 });
        const tail = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').filter(l => /Test Files|Tests |smoke|FAIL/.test(l)).slice(-4).join(' | ');
        checks.push({ name: c.name, passed: r.status === 0, exit: r.status, seconds: Math.round((Date.now() - s) / 1000), summary: tail.slice(0, 400) });
        say(`check "${c.name}" on the bad change: ${r.status === 0 ? 'passed' : `FAILED (exit ${r.status})`} ${tail.slice(0, 160)}`);
    }
    git(live, 'worktree', 'remove', '--force', copy);
    if (!checks.every(c => c.passed)) stop('the project checks already catch the bad change, so it would never reach release (that is a different proof)');

    // 3. Release it on the RUNNING Watchpost with the real settings; poll what a user would see meanwhile.
    if (git(live, 'rev-parse', 'HEAD') !== base) stop('main moved while the checks ran; run again');
    say('putting the bad change live on the running Watchpost (real watch: every 30 s for up to 10 min)');
    const timeline = [];
    let releasing = true;
    const poller = (async () => {
        while (releasing) {
            timeline.push({ at: stamp(), sec: Math.round((Date.now() - t0) / 1000), watchpost: healthy(), nextId: await nextIdAnswers(), head: git(live, 'rev-parse', 'HEAD') });
            await sleep(5000);
        }
    })();
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^WATCHPOST_LIVE_|^WATCHPOST_FACTORY_HOME$/.test(k)) delete env[k];
    const tRel = Date.now();
    const rel = await new Promise(res => {
        const p = spawn(process.execPath, [path.join(here, 'bin/watchpost-factory'), 'release', live, sha], { cwd: live, env });
        let text = '';
        p.stdout.on('data', d => { text += d; process.stdout.write(d); });
        p.stderr.on('data', d => { text += d; process.stderr.write(d); });
        p.on('close', code => res({ exit: code, out: text.trim() }));
    });
    const releaseSeconds = Math.round((Date.now() - tRel) / 1000);
    releasing = false; await poller;
    await sleep(15000); // still fine a while later

    // 4. What is true now.
    const { Store } = require('../modules/factory/store');
    const store = new Store();
    const record = store.db.prepare('SELECT sha, result, detail, at FROM releases WHERE project=? AND sha=? ORDER BY id DESC LIMIT 1').get(settings.name, sha);
    const question = store.openQuestions(settings.name).map(q => q.question).find(q => q.includes(sha.slice(0, 8)));
    store.close();
    const head = git(live, 'rev-parse', 'HEAD');
    const plan = fs.readFileSync(path.join(live, settings.plan), 'utf8');
    const learn = plan.match(new RegExp(`### ([A-Z]+-\\d+): Add a check that catches what broke release ${sha.slice(0, 8)}`))?.[1] || null;
    // Other agents may save to main during the watch (they did in the first live run), so the undo is found by name
    // after the bad change, and "back to before" means the broken line is gone and server.js equals the version
    // before the bad change plus only what others saved on top.
    const undo = git(live, 'log', '--format=%H %s', `${sha}..HEAD`).split('\n').find(l => l.includes('Revert "Factory stage 5 live proof')) || '';
    const savedOnTop = git(live, 'log', '--format=%h %s', `${sha}..HEAD`).split('\n').filter(l => l && !l.includes('Revert "Factory stage 5 live proof'));
    const othersTouchedServer = git(live, 'log', '--format=%H', `${sha}..HEAD`, '--', 'server.js').split('\n').filter(h => h && !undo.startsWith(h)).length > 0;
    const after = { head, undoCommit: undo.split(' ')[0] || null, savedOnTopByOthers: savedOnTop,
        sameCodeAsBefore: !git(live, 'show', 'HEAD:server.js').includes('deliberate break: factory stage 5 live proof')
            && (othersTouchedServer || git(live, 'rev-parse', 'HEAD:server.js') === git(live, 'rev-parse', `${base}:server.js`)),
        healthy: healthy(), nextIdAnswers: await nextIdAnswers(), releaseLog: fs.existsSync(relLog) ? fs.readFileSync(relLog, 'utf8').trim().split('\n').slice(-2) : [],
        watchpost: unit('watchpost.service'), buildWorker: unit('watchpost-build-worker.service') };
    const broke = timeline.filter(t => !t.nextId);
    const result = {
        proof: 'factory stage 5 LIVE: a deliberately bad release of the running Watchpost is undone by itself',
        at: stamp(), seconds: Math.round((Date.now() - t0) / 1000),
        note: 'The running Watchpost on port 6010 (the main checkout), real settings (health every 30 s for 10 min, undo after 2 bad answers). Released by the factory\'s own release step, not through the live build manager, which was not touched.',
        badChange: { sha, branch: BRANCH, what: 'next task id answers 500 once the server has run 45 s' },
        before, checksOnBadChange: checks,
        release: { exit: rel.exit, seconds: releaseSeconds, said: rel.out.split('\n').slice(-3).join(' | '), record },
        brokenForUsers: broke.length ? { from: broke[0].at, to: broke[broke.length - 1].at, polls: broke.length } : null,
        timeline, after, learnTask: learn, toldNoam: question || null,
        checks: {
            badChangePassedTheProjectChecks: checks.every(c => c.passed),
            badChangeWasLive: timeline.some(t => t.head === sha),
            usersSawTheBreak: broke.some(t => t.head === sha),
            factoryRecordedUndone: record?.result === 'undone',
            undoneByTheHealthWatch: /^unhealthy \d+x after \d+ health checks/.test(record?.detail || ''),
            mainHasTheFactoryUndo: !!after.undoCommit,
            liveCodeBackToBefore: after.sameCodeAsBefore,
            watchpostAnswersAfter: after.healthy && after.nextIdAnswers,
            learnTaskAdded: !!learn,
            noamToldOnTheBoard: !!question,
            buildWorkerUntouched: after.buildWorker.MainPID === before.buildWorker.MainPID && after.buildWorker.ActiveState === 'active',
        },
    };
    result.passed = Object.values(result.checks).every(Boolean);
    for (const [k, v] of Object.entries(result.checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    console.log(result.passed ? 'STAGE 5 LIVE PASSED' : 'STAGE 5 LIVE FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    process.exit(result.passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
