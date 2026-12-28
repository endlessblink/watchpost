'use strict';
// AI Work Factory, stage 3: the dispatcher. Ready tasks (nothing blocking them, a contract written) go to fresh
// builders, each in its own private copy under the project's .worktrees/, at most `limits.builders` at once and
// never two that touch the same files. Watchdogs: time and spend per task, stalls, retry with back-off, a stop
// for Noam after the last failed attempt, and a daily spend ceiling that pauses the factory.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { toArgv } = require('./settings');
const { loadContract, covers } = require('./contract');
const { openPlan } = require('./plan');
const { now } = require('./store');

// Builders keep the current default agent (plan decision). The brief is passed as the prompt.
const DEFAULT_BUILDER = { name: 'claude', argv: ['claude', '-p', '--permission-mode', 'acceptEdits', '{brief}'] };

const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
    return r.stdout.trim();
};
const overlaps = (a, b) => a.some(x => b.some(y => covers(x, y) || covers(y, x)));
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
// The newest edit time of any file the builder changed or added in its copy (0 when none or no copy).
function editedAt(copy) {
    if (!copy || !fs.existsSync(copy)) return 0;
    const r = spawnSync('git', ['status', '--porcelain', '-uall'], { cwd: copy, encoding: 'utf8' });
    let newest = 0;
    for (const line of (r.stdout || '').split('\n').filter(Boolean)) {
        try { newest = Math.max(newest, fs.statSync(path.join(copy, line.slice(3).split(' -> ').pop())).mtimeMs); } catch { /* deleted */ }
    }
    return newest;
}
const mtime = file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

class Dispatcher {
    constructor({ store, project, repo, settings, builder = settings.builder || DEFAULT_BUILDER, clock = Date.now, backoffSeconds = 120, killGraceMs = 3000, maxWaitMinutes = null }) {
        Object.assign(this, { store, project, repo: path.resolve(repo), settings, builder, clock, backoffSeconds, killGraceMs, maxWaitMinutes });
        this.limits = settings.limits;
        this.plan = openPlan(path.join(this.repo, settings.plan), path.join(store.projectDir(project), 'plan-view.sqlite'), project);
        this.children = new Map();
    }
    db() { return this.store.db; }
    running() { return this.db().prepare("SELECT * FROM runs WHERE project=? AND status='building' ORDER BY id").all(this.project); }
    runs(task) { return this.db().prepare('SELECT * FROM runs WHERE project=? AND task=? ORDER BY id').all(this.project, task); }
    spentToday() {
        const midnight = new Date(this.clock()); midnight.setHours(0, 0, 0, 0);
        return this.db().prepare('SELECT COALESCE(SUM(spend),0) s FROM runs WHERE project=? AND started_at>=?').get(this.project, midnight.toISOString()).s;
    }
    stopped(task) {
        return !!this.db().prepare("SELECT 1 FROM questions WHERE project=? AND task=? AND safety=1 AND status='open'").get(this.project, task);
    }
    // Tasks a builder may take now, in plan order.
    candidates({ ignoreBackoff = false } = {}) {
        const busy = new Set(this.running().map(r => r.task));
        return this.plan.ready().filter(t => {
            if (busy.has(t.id) || this.stopped(t.id) || !loadContract(this.store, this.project, t.id)) return false;
            // Design gate: a screen task waits for Noam's mockup pick.
            if (require('./roles').designState(this.store, this.project, t.id, loadContract(this.store, this.project, t.id)) === 'waiting') return false;
            const runs = this.runs(t.id);
            if (runs.some(r => ['built', 'checked', 'joined', 'judge-stuck'].includes(r.status))) return false;
            // A fault of the factory itself is not an attempt (faults.js); the task tries again without waiting.
            const tried = runs.filter(r => r.status !== 'factory-fault');
            if (tried.length >= this.limits.attempts + this.store.retries(this.project, t.id)) return false;
            const last = runs[runs.length - 1];
            // Noam's own retry after the last attempt ended starts it now: the doubling back-off had grown to 4 h by attempt 9.
            const retried = last && last.ended_at && this.db().prepare("SELECT 1 FROM events WHERE project=? AND task=? AND kind='retry' AND at>? LIMIT 1").get(this.project, t.id, last.ended_at);
            if (last && last.ended_at && !ignoreBackoff && !retried && last.status !== 'factory-fault') {
                const wait = this.backoffSeconds * 2 ** (tried.length - 1) * 1000;
                if (Date.parse(last.ended_at) + wait > this.clock()) return false;
            }
            return true;
        });
    }
    pick() {
        // Never on a missing folder or a repo someone else owns (guard.js).
        if (require('./guard').blocked(this.store, { project: this.project, repo: this.repo })) return [];
        // The factory failed on its own side too often today: no new build here until Noam answers (faults.js).
        if (require('./faults').paused(this.store, this.project)) return [];
        // Held until the project's line contains what is live again (liveBase); looked at again at most once a minute.
        const held = this.db().prepare("SELECT id FROM questions WHERE project=? AND kind='live-base' AND status='open'").get(this.project);
        if (held) {
            if (this.clock() - (this.liveLookedAt || 0) < 60 * 1000) return [];
            this.liveLookedAt = this.clock();
            if (!this.liveBase(git(this.repo, 'rev-parse', 'HEAD')).ok) return [];
            this.store.answer(held.id, 'resolved: the project line contains what is live again');
        }
        const today = this.spentToday();
        // Over the daily cap, only a task Noam allowed to go over it (once, by a set amount) may start (9.12.2026 Desk).
        const over = today >= this.limits.spendPerDayUsd
            ? this.candidates().map(t => t.id).filter(id => today < this.limits.spendPerDayUsd + (this.store.taskLimit(this.project, id, 'spendOverDayUsd') || 0))
            : null;
        if (over && over.length) {
            const id = over[0];
            if (this.running().length) return [];
            this.store.event(this.project, id, 'limit', JSON.stringify({ key: 'spendOverDayUsd', value: 0, used: true, today: Number(today.toFixed(2)) }));
            return [id];
        }
        if (over) {
            this.store.ask(this.project, '', 'daily-ceiling', `Daily usage limit reached for ${this.project} (about $${this.spentToday().toFixed(2)} of $${this.limits.spendPerDayUsd} by the CLIs' own estimate). The factory is paused until tomorrow or until you raise the limit.`, { safety: true });
            return [];
        }
        const running = this.running();
        let room = this.limits.builders - running.length;
        const taken = running.map(r => loadContract(this.store, this.project, r.task)?.touches || []);
        // A task that does not say what it touches cannot be proven independent: it runs alone.
        if (taken.some(t => !t.length)) return [];
        const chosen = [];
        for (const t of this.candidates()) {
            if (room <= 0) break;
            const touches = loadContract(this.store, this.project, t.id).touches || [];
            if (!touches.length) { if (!running.length && !chosen.length) chosen.push(t.id); break; }
            if (taken.some(other => overlaps(touches, other))) continue;
            chosen.push(t.id); taken.push(touches); room--;
        }
        return chosen;
    }
    brief(task, contract, runDir = null) {
        return [
            `You are a builder in the Watchpost AI Work Factory, working on ${this.project}, task ${task}.`,
            `Work only on this task, in this folder (a private copy on its own branch). Save (git commit) your work when done.`,
            '', this.plan.section(task) || `${task}: ${contract.title}`, '',
            `When you are done, the factory runs these checks on a fresh copy (you cannot see or change them): ${contract.done.map(d => d.name).join(', ')}.`,
            `Never edit these paths, or the task is rejected: ${contract.protected.join(', ')}.`,
            `Expected to change: ${contract.touches.join(', ') || '(not stated)'}.`,
            `Record progress in the JSON file named by FACTORY_PROGRESS${runDir ? ` (${path.join(runDir, 'progress.json')})` : ''}: {"note": "...", "spentUsd": <cost so far>, "done": true when finished}.`,
            `Update that progress note at least every 5 minutes while you work: a builder with no progress note, no saved file and no commit for ${this.stallMinutes(task)} minutes is stopped as stalled.`,
            'Stop and say so instead of: spending money, anything public, messaging people, deleting data, touching secrets.',
            ...require('./lessons').forPrompt(this.store, this.project),
            ...this.lessons(task),
        ].join('\n');
    }
    // A retry learns from the attempts before it: why each was stopped or rejected (failure messages only; the
    // hidden checks themselves stay hidden).
    lessons(task) {
        const earlier = this.runs(task).filter(r => r.error && r.status !== 'factory-fault');
        if (!earlier.length) return [];
        // Noam's note with a retry (e.g. what the last check really said) is part of the lesson.
        const notes = this.db().prepare("SELECT detail FROM events WHERE project=? AND task=? AND kind='retry' AND detail<>'' ORDER BY id").all(this.project, task).map(e => `- note with the retry: ${e.detail.slice(0, 1200)}`);
        // The browser walk that rejected the newest attempt, word for word: it is the factory's own test, not a hidden
        // check, and the next builder must make exactly it pass (8.12.2026 Desk: "reload while the reply is pending").
        const last = earlier[earlier.length - 1];
        const walkFile = path.join(this.store.projectDir(this.project), 'ui-test', String(last.id), `${task}.spec.js`);
        const walk = /^tester\b/.test(last.error) && fs.existsSync(walkFile) ? fs.readFileSync(walkFile, 'utf8').slice(0, 8000) : '';
        return ['', `This is attempt ${earlier.length + 1}. Earlier attempts were not accepted:`,
            ...earlier.map(r => `- attempt ${r.attempt}: ${r.error.slice(0, 600)}`), ...notes,
            ...(walk ? ['', `The browser walk that rejected attempt ${last.attempt} (the factory runs it again on your change, in a real browser against the real app; it must pass every case):`, '```js', walk, '```'] : []),
            'Fix exactly these problems.'];
    }
    // Build only on top of what is live (9.12.2026 Desk: a line that did not contain the live release would have taken live
    // fixes away when it went out). settings.liveSha prints the live commit; a start line without it starts nothing.
    liveBase(startFrom) {
        if (!this.settings.liveSha) return { ok: true };
        const argv = toArgv(this.settings.liveSha);
        const r = spawnSync(argv[0], argv.slice(1), { cwd: this.repo, encoding: 'utf8', timeout: 30 * 1000 });
        const sha = (r.stdout || '').trim().split('\n').pop().trim();
        if (r.status !== 0 || !/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, why: `it cannot tell what is live (liveSha exit ${r.status}: ${(r.stderr || sha || '').trim().slice(-200)})` };
        const known = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: this.repo }).status === 0;
        if (known && spawnSync('git', ['merge-base', '--is-ancestor', sha, startFrom], { cwd: this.repo }).status === 0) return { ok: true, sha };
        return { ok: false, why: `the live version ${sha.slice(0, 10)} is not in the line a build would start from (${startFrom.slice(0, 10)})` };
    }
    start(task) {
        const contract = loadContract(this.store, this.project, task);
        // Only on the signed-in CLI account, never paid credits: ask the agent's CLI first, with the agent's own
        // clean environment. Not signed in, or cannot tell: the agent is not started and Noam is asked.
        const signin = require('./signin').signedIn(this.builder.argv, require('./agent-env').agentEnv({}, { allow: this.settings.agentEnv || [] }));
        if (!signin.ok) {
            this.store.ask(this.project, task, 'signin', `${task} was not started: ${signin.detail}. Sign the CLI in to your account, then retry.`, { safety: true });
            this.store.event(this.project, task, 'signin-refused', `${this.builder.name}: ${signin.detail}`);
            this.plan.setStatus(task, 'paused');
            return null;
        }
        const attempt = this.runs(task).length + 1;
        const branch = `factory/${task.toLowerCase()}-a${attempt}`;
        const copy = path.join(this.repo, '.worktrees', `factory-${task.toLowerCase()}-a${attempt}`);
        if (spawnSync('git', ['check-ignore', '-q', '.worktrees/x'], { cwd: this.repo }).status !== 0) throw new Error('.worktrees/ is not ignored by git');
        // Start from the newest main line, so a task sees everything joined before it (its finished dependencies
        // above all). Found in the bigger real-agent trial: a dependent task started from the plan-time version and
        // its first attempt could not find what its dependencies had built.
        const tip = git(this.repo, 'rev-parse', 'HEAD');
        // Only a tip that is behind the contract (an ancestor of its base) starts from the contract's base. A project line the
        // owner moved elsewhere (9.12.2026 Desk: the copy moved onto the live release's line) starts from where it is now.
        const behind = tip !== contract.base && spawnSync('git', ['merge-base', '--is-ancestor', tip, contract.base], { cwd: this.repo }).status === 0;
        const startFrom = behind ? contract.base : tip;
        const live = this.liveBase(startFrom);
        if (!live.ok) {
            this.store.ask(this.project, '', 'live-base', `No build starts in ${this.project}: ${live.why}. Builds start again by themselves once the project's line contains what is live.`, { safety: true });
            this.store.event(this.project, task, 'live-base-refused', live.why);
            return null;
        }
        if (!this.plan.take(task)) { this.store.event(this.project, task, 'held-elsewhere', 'someone else took it since; the factory does not build it'); return null; }
        git(this.repo, 'worktree', 'add', '-q', '-b', branch, copy, startFrom);
        const id = this.db().prepare(`INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at) VALUES(?,?,?,?,?,?,'building',?)`)
            .run(this.project, task, attempt, this.builder.name, branch, copy, new Date(this.clock()).toISOString()).lastInsertRowid;
        const runDir = path.join(this.store.projectDir(this.project), 'runs', String(id));
        fs.mkdirSync(runDir, { recursive: true });
        const brief = this.brief(task, contract, runDir);
        fs.writeFileSync(path.join(runDir, 'brief.md'), brief);
        fs.writeFileSync(path.join(runDir, 'progress.json'), '{}');
        // A clean environment: the agents never inherit the session that started the factory (agent-env.js).
        const env = require('./agent-env').agentEnv({ FACTORY_TASK: task, FACTORY_ATTEMPT: String(attempt), FACTORY_COPY: copy, FACTORY_PROJECT: this.project,
            FACTORY_BRIEF: path.join(runDir, 'brief.md'), FACTORY_PROGRESS: path.join(runDir, 'progress.json'), FACTORY_SOURCE_REPO: this.repo,
            FACTORY_TOUCHES: (contract.touches || []).join('\n') }, { allow: this.settings.agentEnv || [] });
        if (this.settings.setup) {
            const s = toArgv(this.settings.setup);
            const r = spawnSync(s[0], s.slice(1), { cwd: copy, env, encoding: 'utf8', timeout: 10 * 60 * 1000 });
            if (r.status !== 0) { this.finish(id, 'factory-fault', `setup failed (exit ${r.status}): ${(r.stderr || '').trim().slice(-300)}`); return id; }
        }
        const argv = toArgv(this.builder.argv).map(a => a.replace('{brief}', brief).replace('{task}', task).replace('{copy}', copy).replace('{runDir}', runDir));
        const log = fs.openSync(path.join(runDir, 'builder.log'), 'a');
        const child = spawn(argv[0], argv.slice(1), { cwd: copy, env, detached: true, stdio: ['ignore', log, log] });
        fs.closeSync(log);
        const entry = { child, exit: undefined };
        child.on('exit', (code, signal) => { entry.exit = code === null ? `signal ${signal}` : code; });
        child.on('error', e => { entry.exit = `could not start: ${e.message}`; });
        this.children.set(Number(id), entry);
        this.db().prepare('UPDATE runs SET pid=?, signin=?, base=? WHERE id=?').run(child.pid || null, signin.source, startFrom, id);
        this.store.event(this.project, task, 'signin', `builder ${this.builder.name}: ${signin.source}`);
        this.plan.setStatus(task, 'in_progress');
        this.store.event(this.project, task, 'started', `run ${id}, attempt ${attempt}, builder ${this.builder.name}, copy ${path.relative(this.repo, copy)}`);
        return Number(id);
    }
    runDir(run) { return path.join(this.store.projectDir(this.project), 'runs', String(run.id)); }
    kill(run) {
        if (!run.pid) return;
        try { process.kill(-run.pid, 'SIGTERM'); } catch { return; }
        const deadline = Date.now() + this.killGraceMs;
        while (Date.now() < deadline) { try { process.kill(-run.pid, 0); } catch { return; } spawnSync('sleep', ['0.1']); }
        try { process.kill(-run.pid, 'SIGKILL'); } catch { /* gone */ }
    }
    finish(id, status, error = '') {
        const run = this.db().prepare('SELECT * FROM runs WHERE id=?').get(id);
        const seconds = (this.clock() - Date.parse(run.started_at)) / 1000;
        let head = null;
        try { head = git(run.copy, 'rev-parse', 'HEAD'); } catch { /* copy gone */ }
        this.db().prepare('UPDATE runs SET status=?, error=?, ended_at=?, seconds=?, head=? WHERE id=?')
            .run(status, error, new Date(this.clock()).toISOString(), seconds, head, id);
        if (status !== 'factory-fault') this.store.event(this.project, run.task, status, error); // faults.js logs its own
        // Real cost: what the builder itself reported (claude -p --output-format json prints total_cost_usd).
        const roles = require('./roles');
        let reported = 0, tokens = 0;
        try { const log = fs.readFileSync(path.join(this.runDir(run), 'builder.log'), 'utf8'); reported = roles.costFromOutput(log); tokens = roles.tokensFromOutput(log); } catch { /* no log */ }
        const spend = Math.max(run.spend || 0, reported);
        if (spend !== run.spend) this.db().prepare('UPDATE runs SET spend=? WHERE id=?').run(spend, id);
        roles.recordCost(this.store, { project: this.project, task: run.task, run: id, role: 'builder', agent: run.builder, usd: spend, tokens });
        if (status === 'built') {
            this.db().prepare('UPDATE runs SET claimed_done=1 WHERE id=?').run(id);
            this.plan.setStatus(run.task, 'review');
            return;
        }
        if (status === 'factory-fault') {
            const again = require('./faults').recordFault(this.store, { project: this.project, task: run.task, run: id, what: error, now: this.clock() });
            this.plan.setStatus(run.task, again ? 'planned' : 'paused');
            require('./tidy').tidyAttempts(this.store, { project: this.project, repo: this.repo, task: run.task });
            return;
        }
        const failures = this.runs(run.task).filter(r => !['building', 'built', 'checked', 'joined', 'judge-stuck', 'factory-fault'].includes(r.status)).length;
        const safety = status === 'over-time' || status === 'over-spend';
        if (safety || failures >= this.limits.attempts + this.store.retries(this.project, run.task)) {
            const why = safety ? error : `${failures} failed attempts; last: ${error}`;
            this.store.ask(this.project, run.task, safety ? status : 'attempts', `${run.task} stopped: ${why}. Retry, change the task, or drop it?`, { safety: true });
            this.plan.setStatus(run.task, 'paused');
        } else {
            this.plan.setStatus(run.task, 'planned');
        }
        require('./tidy').tidyAttempts(this.store, { project: this.project, repo: this.repo, task: run.task });
    }
    stop(run, status, why) {
        this.kill(run);
        this.finish(run.id, status, why);
    }
    stallMinutes(task) { return this.store.taskLimit(this.project, task, 'stallMinutes') || this.limits.stallMinutes; }
    // One watchdog pass over every running builder.
    tick() {
        const t = this.clock();
        this.plan.renew();
        for (const run of this.running()) {
            const dir = this.runDir(run);
            const progress = readJson(path.join(dir, 'progress.json'));
            const spend = Number(progress.spentUsd) || 0;
            if (spend !== run.spend) this.db().prepare('UPDATE runs SET spend=? WHERE id=?').run(spend, run.id);
            const entry = this.children.get(run.id);
            let alive = entry ? entry.exit === undefined : false;
            if (!entry && run.pid) { try { process.kill(run.pid, 0); alive = true; } catch { alive = false; } }
            if (!alive) {
                // A builder the factory lost track of (it restarted while the builder ran) is the factory's fault.
                if (!entry) { this.finish(run.id, 'factory-fault', 'builder lost: the factory restarted while it ran'); continue; }
                const exit = entry.exit;
                if (exit === 0 && progress.done) this.finish(run.id, 'built');
                else this.finish(run.id, 'failed', exit === 0 ? 'builder ended without saying done' : `builder ended: exit ${exit}`);
                continue;
            }
            const elapsed = (t - Date.parse(run.started_at)) / 1000;
            // Spend first: a run over both limits is stopped for the one that costs money, so Noam decides on the spend
            // (14.12: on a busy PC the first look came after the time limit and named a spending run "over-time").
            if (spend > this.limits.spendPerTaskUsd) { this.stop(run, 'over-spend', `over its usage limit ($${spend.toFixed(2)} of $${this.limits.spendPerTaskUsd}, the CLI's own estimate; on sign-in no money is charged per use)`); continue; }
            if (elapsed > this.limits.minutesPerTask * 60) { this.stop(run, 'over-time', `over its time limit (${this.limits.minutesPerTask} min)`); continue; }
            let lastCommit = 0;
            try { lastCommit = Number(git(run.copy, 'log', '-1', '--format=%ct')) * 1000; } catch { /* no commits */ }
            // A file the builder edited in its copy is progress too (8.12.2026 Desk attempt 5: a builder whose log stays empty
            // until it ends was stopped as stalled while it may have been editing).
            const last = Math.max(Date.parse(run.started_at), mtime(path.join(dir, 'progress.json')), mtime(path.join(dir, 'builder.log')), lastCommit, editedAt(run.copy));
            const stall = this.stallMinutes(run.task);
            if (t - last > stall * 60 * 1000) {
                this.stop(run, 'stalled', `no progress for ${Math.round((t - last) / 1000)}s (limit ${stall} min)`);
            }
        }
    }
    // One step: watchdogs, then start what may start. Returns the ids of runs started.
    step() {
        this.tick();
        const chosen = this.pick();
        this.queueWait(chosen);
        return chosen.map(task => this.start(task)).filter(id => id !== null);
    }
    // How long each ready task waits for the factory (Noam 09.12: many projects must not hold each other up). Recorded per
    // task ('waited' event, minutes) when it starts. As a gate (maxWaitMinutes set), a task that waited longer goes back
    // to its agent to build alone: a "factory wait timeout", counted against the factory, never the agent.
    queueWait(chosen) {
        const db = this.db();
        db.exec('CREATE TABLE IF NOT EXISTS queue (project TEXT NOT NULL, task TEXT NOT NULL, since TEXT NOT NULL, PRIMARY KEY(project, task))');
        const t = this.clock();
        const ready = new Set(this.candidates({ ignoreBackoff: true }).map(c => c.id));
        for (const id of ready) db.prepare('INSERT OR IGNORE INTO queue(project,task,since) VALUES(?,?,?)').run(this.project, id, new Date(t).toISOString());
        for (const q of db.prepare('SELECT * FROM queue WHERE project=?').all(this.project)) {
            const minutes = Math.round((t - Date.parse(q.since)) / 6000) / 10;
            if (chosen.includes(q.task)) {
                this.store.event(this.project, q.task, 'waited', JSON.stringify({ minutes }));
                db.prepare('DELETE FROM queue WHERE project=? AND task=?').run(this.project, q.task);
            } else if (!ready.has(q.task)) {
                db.prepare('DELETE FROM queue WHERE project=? AND task=?').run(this.project, q.task);
            } else if (this.maxWaitMinutes && minutes > this.maxWaitMinutes) {
                db.prepare('DELETE FROM queue WHERE project=? AND task=?').run(this.project, q.task);
                this.plan.setStatus(q.task, 'paused');
                this.store.event(this.project, q.task, 'factory-wait-timeout', JSON.stringify({ minutes, limit: this.maxWaitMinutes }));
                this.store.ask(this.project, q.task, 'handed-back', `${q.task} waited ${Math.round(minutes)} minutes for the factory (limit ${this.maxWaitMinutes}); it goes back to its agent to build alone. Counted against the factory.`);
            }
        }
    }
    async drain({ everyMs = 1000, maxMs = 30 * 60 * 1000 } = {}) {
        const until = Date.now() + maxMs;
        for (;;) {
            this.step();
            if (!this.running().length && !this.pick().length) return;
            if (Date.now() > until) throw new Error('drain timed out');
            await new Promise(r => setTimeout(r, everyMs));
        }
    }
    close() { this.plan.close(); }
}

module.exports = { Dispatcher, DEFAULT_BUILDER, overlaps };
