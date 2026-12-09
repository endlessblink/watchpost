'use strict';
// AI Work Factory, stage 5: release for any project. The existing build manager (one change at a time, culprit
// search, release when green) is opened to every project through an entry made from its settings file. Its release
// step is the factory's: put the exact change live, watch health for a set time, and undo by itself when it turns
// unhealthy — then reopen the tasks that change finished and add a task for the check that would have caught it.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { toArgv } = require('./settings');
const { Plan } = require('./plan');
const { now } = require('./store');

const FACTORY_BIN = path.join(__dirname, '../../bin/watchpost-factory');

// One build-manager entry from a project's settings. A project without "release" gets a trial entry (checked,
// never released). Each check runs the project's setup first, on the build manager's private copy.
function buildManagerEntry(settings, repo, { node = process.execPath, factoryHome = null } = {}) {
    require('./review-gate').requireManualReview({ repo, settings });
    repo = fs.realpathSync(repo);
    const withSetup = command => {
        const line = Array.isArray(command) ? command.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ') : command;
        return ['/bin/bash', '-c', settings.setup ? `( ${settings.setup} ) && ( ${line} )` : line];
    };
    // Checks run with the same Node as the factory (the build manager's private PATH may find an older one).
    const env = { FACTORY_SOURCE_REPO: repo, PATH: `${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin` };
    const entry = {
        id: settings.name, mode: settings.release ? 'release' : 'sandbox', repo,
        quick: [{ name: 'Quick check', argv: withSetup(settings.check.quick), timeoutSeconds: 300, env }],
        full: [{ name: 'Full check', argv: withSetup(settings.check.full), timeoutSeconds: 3600, env, retryAlone: true }],
    };
    if (settings.smoke) entry.full.push({ name: 'Smoke check', argv: withSetup(settings.smoke), timeoutSeconds: 600, env });
    if (settings.branch) entry.branch = settings.branch;
    if (settings.release) {
        const argv = [node, FACTORY_BIN, 'release', repo];
        if (factoryHome) argv.push('--home', factoryHome);
        // Exit 75 = "busy, try later" (another release of this project is running).
        entry.deploy = [{ name: 'Release then watch health and undo if unhealthy', argv, timeoutSeconds: 3600, laterExit: [75] }];
    }
    return entry;
}

function run(command, cwd, env, timeoutSeconds = 1800) {
    const argv = toArgv(command);
    const r = spawnSync(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
    return { ok: r.status === 0, exit: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Tasks the released change finished: "Built: TASK-1" lines in the saved messages since the last release.
function tasksIn(repo, from, to) {
    const range = from && from !== to ? [`${from}..${to}`] : ['-1', to];
    const r = spawnSync('git', ['log', '--format=%B', ...range], { cwd: repo, encoding: 'utf8' });
    return [...new Set((r.stdout || '').split('\n').map(l => l.match(/^Built:\s*([A-Z][A-Z0-9]*-\d+)\s*$/)?.[1]).filter(Boolean))];
}

// Put `sha` live, watch, undo if unhealthy. Returns { result: 'live' | 'undone' | 'failed' | 'busy', detail }.
async function releaseAndWatch({ store, project, repo, settings, sha, unhealthyAfter = 2, request = process.env.FACTORY_REQUEST || '',
    lease = process.env.FACTORY_LEASE || '', leaseCheck = require('./lease').checkLease }) {
    const { isReviewOnly, MANUAL_REVIEW } = require('./review-gate');
    if (isReviewOnly({ project, repo, settings })) return { result: 'blocked', detail: MANUAL_REVIEW };
    repo = path.resolve(repo);
    const lock = path.join(store.projectDir(project), 'release.lock');
    let fd;
    try { fd = fs.openSync(lock, 'wx'); } catch { return { result: 'busy', detail: 'another release of this project is running' }; }
    const record = (result, detail) => {
        store.db.prepare('INSERT INTO releases(project,task,sha,result,detail,at) VALUES(?,?,?,?,?,?)').run(project, '', sha, result, detail.slice(0, 2000), now());
        store.event(project, '', `release:${result}`, `${sha.slice(0, 10)} ${detail}`);
        return { result, detail };
    };
    const plan = new Plan(path.join(repo, settings.plan), path.join(store.projectDir(project), 'plan-view.sqlite'));
    try {
        const env = { FACTORY_SHA: sha, WATCHPOST_BUILD_SHA: sha, FACTORY_PROJECT: project, FACTORY_SOURCE_REPO: repo };
        const previous = store.db.prepare("SELECT sha FROM releases WHERE project=? AND result='live' ORDER BY id DESC LIMIT 1").get(project)?.sha || null;
        const tasks = tasksIn(repo, previous, sha);
        // Right before the irreversible step: a release made for a request needs its lease still valid on the hub
        // (reliability stage 1). It refuses at once, with the reason; nothing to undo, and no retry here.
        if (request) {
            const ok = await leaseCheck(request, lease);
            if (!ok.ok) return record('refused', `lease check: ${ok.why}`);
        }
        const rel = run(typeof settings.release === 'string' ? `${settings.release} ${sha}` : [...settings.release, sha], repo, env);
        // 75 = the project's own release said "busy, try later" and changed nothing: nothing to undo.
        if (rel.exit === 75) return { result: 'busy', detail: rel.out.slice(-300) };
        if (!rel.ok) {
            const back = run(settings.rollback, repo, env);
            // A stop always leaves a question for the hub (9.12.2026): a failed release is never only a log line.
            store.ask(project, '', `release-failed:${sha.slice(0, 8)}`, `${project}: release ${sha.slice(0, 8)} failed (exit ${rel.exit}) and ${back.ok ? 'was undone' : 'THE UNDO FAILED, look now'}. Nothing from it is live. Last words: ${rel.out.slice(-200)}`, { safety: true });
            return record('failed', `release step failed (exit ${rel.exit}): ${rel.out.slice(-300)}; undo ${back.ok ? 'ran' : 'FAILED: ' + back.out.slice(-200)}`);
        }
        const watch = settings.watch || {};
        const until = Date.now() + (watch.minutes || 10) * 60 * 1000;
        const every = (watch.everySeconds || 30) * 1000;
        let bad = 0, polls = 0, last = '';
        while (Date.now() < until) {
            await sleep(every);
            let h = run(watch.command, repo, env, 120);
            // Stage 12, layer 3: a release that quietly breaks an outside source is as unhealthy as a crash.
            if (h.ok && settings.outside?.signals) {
                const sg = require('./outside').signalsHealthy(store, { project, repo, settings });
                if (!sg.ok) h = { ok: false, out: sg.detail };
            }
            polls++;
            last = h.out.slice(-300);
            bad = h.ok ? 0 : bad + 1;
            if (bad >= unhealthyAfter) {
                // The plan file is the task list, not released code: an undo must never rewind it.
                const planBefore = fs.readFileSync(plan.file, 'utf8');
                const back = run(settings.rollback, repo, env);
                if (fs.readFileSync(plan.file, 'utf8') !== planBefore) { fs.writeFileSync(plan.file, planBefore); plan.mtime = null; }
                for (const t of tasks) { try { plan.setStatus(t, 'planned'); } catch { /* not in this plan */ } store.event(project, t, 'undone', sha); }
                // Learn: a failure that reached release becomes a new permanent check.
                const learn = plan.addTask(`Add a check that catches what broke release ${sha.slice(0, 8)}`,
                    `**Dependencies**: none\n**Passes when**: a check in tests/ fails on ${sha} and passes after the fix. Health said: ${last.replace(/\n/g, ' ').slice(0, 200)}`);
                // One notice per release: an unread notice about an earlier undo must not hide this one.
                store.ask(project, '', `undone:${sha.slice(0, 8)}`,`${project}: release ${sha.slice(0, 8)} became unhealthy and was undone by itself${back.ok ? '' : ' — BUT THE UNDO FAILED, look now'}. Reopened: ${tasks.join(', ') || 'no task named'}. New task ${learn}.`, { safety: !back.ok });
                return record(back.ok ? 'undone' : 'failed', `unhealthy ${bad}x after ${polls} health checks (${last}); undo ${back.ok ? 'ok' : 'FAILED: ' + back.out.slice(-200)}; reopened ${tasks.join(', ') || '-'}; learn task ${learn}`);
            }
        }
        for (const t of tasks) { try { plan.setStatus(t, 'done'); } catch { /* not in this plan */ } store.event(project, t, 'live', sha); }
        try { require('./ledger').record(store, { project, sha, who: 'factory', how: 'factory release', req: request, lease: lease ? Number(lease) : null }); } catch { /* the ledger never blocks a release that is live */ }
        return record('live', `healthy for ${watch.minutes || 10} min (${polls} checks); done: ${tasks.join(', ') || '-'}`);
    } finally {
        plan.close();
        fs.closeSync(fd); fs.rmSync(lock, { force: true });
    }
}

module.exports = { buildManagerEntry, releaseAndWatch, tasksIn };
