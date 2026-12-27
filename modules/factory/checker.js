'use strict';
// AI Work Factory, stage 4: the independent checker (a required gate before release) and the join.
// The checker is never the builder. It works on a fresh copy of the builder's exact saved change, puts the hidden
// checks in, and decides with plain automatic checks: tampering, the contract's done checks, the project's full
// check, the smoke check. An AI's opinion is used only for what a contract marks as not automatable ("judge").
// The join puts checked changes on the main line one at a time and checks the joined result again.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { toArgv } = require('./settings');
const { loadContract, tampering, ownerStops, runDone, changedFiles, tightenContract } = require('./contract');
const { openPlan } = require('./plan');
const { now } = require('./store');

// The checker is a different agent from the builder (plan decision): by default Codex checks Claude's work.
const DEFAULT_CHECKER = { name: 'codex', judge: ['codex', 'exec', '{prompt}'] };

// The lines of a failed command that say what went wrong (an error or a wrong answer), not just its last lines.
// A check's own verdict ("FAIL" and the lines under it) comes first: in the 8.12.2026 Desk pilot the test's
// "FAIL / - his words stand 2 times" was cut off by the test server's tracebacks after it, so the next builder
// was told only "BrokenPipeError". Stack frames, tracebacks and separators are never telling.
const NOISE = /^(at |File "|Traceback|-{3,}|\^+$|Exception occurred|self\.|method\(\))/;
function gist(tail) {
    const lines = tail.split('\n').map(l => l.trim()).filter(l => l && !NOISE.test(l));
    const verdict = lines.map((l, i) => (/^(FAIL|FAILED|not ok)\b/.test(l) ? i : -1)).filter(i => i >= 0).pop();
    if (verdict !== undefined) return lines.slice(verdict, verdict + 9).join(' / ').slice(0, 900);
    const telling = lines.filter(l => /error|Error|want|expected|assert|not found|Cannot|failed|FAIL/.test(l));
    return (telling.length ? telling.slice(0, 4) : lines.slice(-3)).join(' / ').slice(0, 600);
}
// The judge's verdict, strictly: the last non-empty line of its answer must be "PASS" or "FAIL: <reason>"
// (markdown marks around it are ignored). Anything else is no verdict.
function judgeVerdict(answer) {
    const last = String(answer || '').split('\n').map(l => l.replace(/[*_`>#]/g, '').trim()).filter(Boolean).pop() || '';
    if (/^PASS\.?$/i.test(last)) return 'PASS';
    const fail = last.match(/^FAIL\s*[:\-\u2014]\s*(.+)$/i) || last.match(/^FAIL\.?$/i);
    if (fail) return `FAIL: ${fail[1] || 'no reason given'}`;
    return 'no verdict';
}
const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim()}`);
    return r.stdout.trim();
};
function runCommand(command, cwd, env, timeoutSeconds = 1800, { agent = false, allow = [] } = {}) {
    const argv = toArgv(command);
    const t0 = Date.now();
    // An agent (the AI judge) gets a clean environment; project commands keep the machine's.
    const fullEnv = agent ? require('./agent-env').agentEnv(env, { allow }) : { ...process.env, ...env };
    const r = spawnSync(argv[0], argv.slice(1), { cwd, env: fullEnv, encoding: 'utf8', timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
    return { ok: r.status === 0, exit: r.status, seconds: Math.round((Date.now() - t0) / 100) / 10, tail: `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-200).join('\n'),
        stdout: (r.stdout || '').trim() };
}
// Heavy checks (9.12.2026: factory checks and a Desk release ran their full lists at the same time and starved the
// machine): one at a time on the whole machine under the factory's own lock (Noam: one machine lock and one queue), inside the project's own lock when its settings
// name one (check.lock: words put before the command, which must exit 75 when the project is busy), at low CPU and disk
// priority. A lock still held after the wait means the checks did not run: the factory's side (faults.js), never the
// change's. A check that fails while the machine is overloaded runs once more before it counts.
const BUSY = 75;
const have = {};
const installed = p => (have[p] ??= spawnSync('/bin/bash', ['-c', 'command -v -- "$1"', '_', p]).status === 0);
function heavyArgv(command, { lockFile, waitSeconds, projectLock = [] }) {
    const lock = installed('flock') ? ['flock', '-w', String(waitSeconds), '-E', String(BUSY), lockFile] : [];
    const low = [...(installed('nice') ? ['nice', '-n', '10'] : []), ...(installed('ionice') ? ['ionice', '-c3'] : [])];
    return [...lock, ...projectLock, ...low, ...toArgv(command)];
}
// The machine's heavy slots (Noam 09.12: no single global queue; only heavy checks on the same machine wait for each
// other). FACTORY_HEAVY_SLOTS (default 1) lock files; a heavy check takes the first free one, else waits on the first.
// Light steps (plan, judge, small checks) take none.
function heavyLock(home, slots = Number(process.env.FACTORY_HEAVY_SLOTS) || 1) {
    if (slots <= 1 || !installed('flock')) return path.join(home, 'heavy.lock');
    for (let i = 0; i < slots; i++) {
        const f = path.join(home, i ? `heavy.lock.${i}` : 'heavy.lock');
        if (spawnSync('flock', ['-n', f, 'true']).status === 0) return f;
    }
    return path.join(home, 'heavy.lock');
}
const overloaded = () => require('os').loadavg()[0] > require('os').cpus().length;
// A fresh copy of exactly one saved change, outside the builder's folder.
function freshCopy(repo, sha, dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // A local clone at exactly that commit, with its real history: some project checks read git history (8.12.2026: the Desk
    // gate picks cases by the date each recording was last committed; a one-commit copy made every recording look new
    // and the gate refused a change that touched nothing it reads). Only committed files; no remote, so nothing goes back.
    const clone = spawnSync('git', ['clone', '-q', '--no-checkout', repo, dir], { encoding: 'utf8' });
    if (clone.status !== 0) throw new Error(`cannot copy ${sha}: ${clone.stderr}`);
    if (spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: dir }).status !== 0) {
        const fetch = spawnSync('git', ['fetch', '-q', repo, sha], { cwd: dir, encoding: 'utf8' });
        if (fetch.status !== 0) throw new Error(`cannot copy ${sha}: ${fetch.stderr}`);
    }
    const co = spawnSync('git', ['checkout', '-q', '--detach', sha], { cwd: dir, encoding: 'utf8' });
    if (co.status !== 0) throw new Error(`cannot check out ${sha}: ${co.stderr}`);
    spawnSync('git', ['remote', 'remove', 'origin'], { cwd: dir });
    return dir;
}

class Checker {
    constructor({ store, project, repo, settings, checker = settings.checker || DEFAULT_CHECKER, branch = settings.branch, onJoined = null }) {
        // The main line: named in the settings, else the line the project folder is on.
        branch = branch || git(path.resolve(repo), 'rev-parse', '--abbrev-ref', 'HEAD');
        Object.assign(this, { store, project, repo: path.resolve(repo), settings, checker, branch, onJoined });
        this.plan = openPlan(path.join(this.repo, settings.plan), path.join(store.projectDir(project), 'plan-view.sqlite'), project);
    }
    db() { return this.store.db; }
    verdict(run, result, reasons) {
        this.db().prepare('INSERT INTO verdicts(run,checker,result,reasons,at) VALUES(?,?,?,?,?)').run(run.id, this.checker.name, result, JSON.stringify(reasons), now());
    }
    // One heavy command for this project (see heavyArgv). Returns runCommand's result; busy: the locks were not free.
    heavy(command, cwd, run, minutes) {
        const waitSeconds = 60 * (this.settings.check?.lockWaitMinutes || 30);
        const argv = heavyArgv(command, { lockFile: heavyLock(this.store.home), waitSeconds, projectLock: this.settings.check?.lock || [] });
        const go = () => runCommand(argv, cwd, this.env(run), waitSeconds + 60 * minutes);
        let r = go();
        if (r.exit === BUSY) return { ...r, ok: false, busy: true };
        if (!r.ok && overloaded()) {
            this.store.event(this.project, run.task, 'check-again', `a check failed while the machine was overloaded (load ${require('os').loadavg()[0].toFixed(1)}); it runs once more`);
            r = go();
            if (r.exit === BUSY) return { ...r, ok: false, busy: true };
        }
        return r;
    }
    env(run) {
        return { FACTORY_TASK: run.task, FACTORY_SOURCE_REPO: this.repo, FACTORY_PROJECT: this.project };
    }
    // Check one built run. Returns { result: 'passed' | 'rejected' | 'needs-owner', reasons }.
    check(runId) {
        const run = this.db().prepare('SELECT * FROM runs WHERE id=?').get(runId);
        if (!run || run.status !== 'built') throw new Error(`run ${runId} is not waiting for a check`);
        if (this.checker.name === run.builder) throw new Error(`refused: the checker (${this.checker.name}) may not check its own work`);
        let contract = loadContract(this.store, this.project, run.task);
        const reasons = [];
        const reject = () => {
            // Only the factory's own side failed (faults.js): not an attempt. Checked again as it is, or Noam is asked.
            const faults = require('./faults');
            if (faults.isFactorySide(reasons)) {
                const what = reasons.join('; ').slice(0, 2000);
                const again = faults.recordFault(this.store, { project: this.project, task: run.task, run: run.id, what });
                this.db().prepare('UPDATE runs SET status=?, error=? WHERE id=?').run(again ? 'built' : 'factory-fault', again ? '' : what, run.id);
                if (!again) this.plan.setStatus(run.task, 'paused');
                return { result: 'factory-fault', reasons };
            }
            this.db().prepare("UPDATE runs SET status='rejected', error=? WHERE id=?").run(reasons.join('; ').slice(0, 2000), run.id);
            this.verdict(run, 'rejected', reasons);
            this.store.event(this.project, run.task, 'rejected', reasons.join('; '));
            const failures = this.db().prepare("SELECT COUNT(*) n FROM runs WHERE project=? AND task=? AND status NOT IN ('building','built','checked','joined','judge-stuck','factory-fault')").get(this.project, run.task).n;
            if (failures >= this.settings.limits.attempts + this.store.retries(this.project, run.task)) {
                this.store.ask(this.project, run.task, 'attempts', `${run.task} stopped: ${failures} failed attempts; last: ${reasons.join('; ')}. Retry, change the task, or drop it?`, { safety: true });
                this.plan.setStatus(run.task, 'paused');
            } else this.plan.setStatus(run.task, 'planned');
            require('./tidy').tidyAttempts(this.store, { project: this.project, repo: this.repo, task: run.task });
            return { result: 'rejected', reasons };
        };
        const runBase = run.base || contract.base;
        if (!run.head || run.head === runBase) { reasons.push('the builder said done but saved no change'); return reject(); }
        const tamper = tampering(contract, this.repo, run.head, runBase);
        if (tamper.length) { reasons.push(...tamper.map(t => `tampering: ${t}`)); return reject(); }
        // The router runs again on the files actually changed: the kind can only get stricter.
        const roles = require('./roles');
        const changedKind = roles.kindOf(changedFiles(this.repo, runBase, run.head).map(c => c.file), this.settings);
        if (roles.RANK[changedKind] > roles.RANK[contract.kind || 'code']) {
            contract = tightenContract(this.store, this.project, run.task, changedKind, this.settings);
            if (roles.designState(this.store, this.project, run.task, contract) === 'waiting') {
                reasons.push(`it changed screen files, so it is now a screen task and needs a mockup pick before it is built`);
                return reject();
            }
        }

        let copy;
        try { copy = freshCopy(this.repo, run.head, path.join(this.store.projectDir(this.project), 'check', String(run.id))); }
        catch (e) { reasons.push(`the check copy could not be made: ${String(e.message).slice(0, 300)}`); return reject(); }
        if (this.settings.setup) {
            const s = this.heavy(this.settings.setup, copy, run, 10);
            if (s.busy) { fs.rmSync(copy, { recursive: true, force: true }); reasons.push('checks not run: the project was busy the whole wait (its lock was held)'); return reject(); }
            if (!s.ok) { reasons.push(`setup failed: ${s.tail.slice(-300)}`); return reject(); }
        }
        for (const r of runDone(this.store, contract, copy, { env: this.env(run) })) {
            if (!r.ok) reasons.push(`done check "${r.name}" failed (exit ${r.exit}): ${gist(r.tail)}`);
        }
        // The hidden check files are removed again before the project's own checks, so they never ride along.
        for (const rel of contract.hidden) fs.rmSync(path.join(copy, rel), { force: true });
        for (const [name, command] of [['quick check', this.settings.check?.quick], ['full check', this.settings.check?.full], ['smoke check', this.settings.smoke]]) {
            if (!command) continue;
            // A project's full check may be its whole release list (8.12.2026 Desk: about 17 minutes): "check.minutes" sets the limit.
            const r = this.heavy(command, copy, run, this.settings.check?.minutes || 30);
            if (r.busy) { reasons.push(`checks not run: the project was busy the whole wait (its lock was held) at the ${name}`); break; }
            if (!r.ok) reasons.push(`${name} failed (exit ${r.exit}): ${gist(r.tail)}`);
        }
        // Stage 12, layer 1: every saved outside page must still give its expected records.
        for (const f of require('./outside').fixtureChecks(this.settings, copy)) {
            if (!f.ok) reasons.push(`saved page check "${f.source}/${f.page}" failed: ${f.why}`);
        }
        if (contract.judge && !reasons.length) {
            // Only what no automatic check can decide. The judge is the checker agent, never the builder.
            const prompt = `You are the independent checker. Only read: do not run commands that change, record or report anything anywhere. Decide only this: ${contract.judge}\nEnd your answer with one last line that is exactly PASS, or FAIL: <the reason>. Nothing after it.`;
            // The verdict is read from the judge's answer only: a file it writes its final message to ({answerFile}),
            // else its main output. Progress and token lines (Codex prints them on the second stream) never count.
            const answerFile = path.join(this.store.projectDir(this.project), 'check', `judge-${run.id}.txt`);
            fs.rmSync(answerFile, { force: true });
            const argv = (this.checker.judge || []).map(a => a.replace('{prompt}', prompt).replace('{answerFile}', answerFile));
            const signin = argv.length ? require('./signin').signedIn(argv, require('./agent-env').agentEnv({}, { allow: this.settings.agentEnv || [] })) : { ok: true, source: '' };
            if (!signin.ok) {
                fs.rmSync(copy, { recursive: true, force: true });
                this.db().prepare("UPDATE runs SET status='judge-stuck', error=? WHERE id=?").run(`judge not started: ${signin.detail}`, run.id);
                this.store.ask(this.project, run.task, 'signin', `${run.task}: the judge (${this.checker.name}) was not started: ${signin.detail}. Sign the CLI in, then judge again.`, { safety: true });
                return { result: 'no-verdict', reasons: [`judge not started: ${signin.detail}`] };
            }
            this.store.event(this.project, run.task, 'signin', `judge ${this.checker.name}: ${signin.source}`);
            const r = argv.length ? runCommand(argv, copy, this.env(run), 900, { agent: true, allow: this.settings.agentEnv || [] }) : { ok: false, tail: 'no judge agent configured', stdout: '' };
            const answer = (fs.existsSync(answerFile) ? fs.readFileSync(answerFile, 'utf8') : r.stdout || '').trim();
            const said = judgeVerdict(answer);
            // Keep what the judge said at the end (Codex prints its token use there) and any cost it reports.
            this.store.event(this.project, run.task, 'judge', `${this.checker.name} said ${said}${r.ok ? '' : ` (exit ${r.exit})`}. Answer: ${answer.slice(-800)} || Last output: ${r.tail.split('\n').slice(-4).join(' / ').slice(0, 300)}`);
            roles.recordCost(this.store, { project: this.project, task: run.task, run: run.id, role: 'judge', agent: this.checker.name, usd: roles.costFromOutput(r.tail), tokens: roles.tokensFromOutput(r.tail) });
            if (said.startsWith('FAIL')) reasons.push(`judge (${this.checker.name}) said ${said}`);
            else if (said !== 'PASS') {
                // No readable verdict is not a "no": the builder's work stays as built and is judged again; after
                // two unreadable verdicts it waits for Noam instead of using up the builder's attempts.
                fs.rmSync(copy, { recursive: true, force: true });
                const tries = this.db().prepare("SELECT COUNT(*) n FROM events WHERE project=? AND task=? AND kind='judge-no-verdict' AND detail LIKE ?").get(this.project, run.task, `run ${run.id}:%`).n + 1;
                this.store.event(this.project, run.task, 'judge-no-verdict', `run ${run.id}: try ${tries}; ${r.ok ? 'no PASS or FAIL line' : `judge failed to run (exit ${r.exit})`}`);
                if (tries >= 2) {
                    this.db().prepare("UPDATE runs SET status='judge-stuck', error=? WHERE id=?").run('judge gave no readable verdict twice', run.id);
                    this.store.ask(this.project, run.task, 'judge-stuck', `${run.task}: the build passed every automatic check, but the judge (${this.checker.name}) gave no readable verdict twice. Judge again, accept without the judge, or drop it?`);
                }
                return { result: 'no-verdict', reasons: ['judge gave no readable verdict'] };
            }
        }
        // QA and reviewer: only after every automatic check passed (cheap gate first), side by side, yes/no only.
        let reviewed = [];
        if (!reasons.length) {
            const r = roles.runReviewers(this.store, { project: this.project, run, contract, copy, settings: this.settings, repo: this.repo });
            if (r.refused) {
                fs.rmSync(copy, { recursive: true, force: true });
                this.db().prepare("UPDATE runs SET status='judge-stuck', error=? WHERE id=?").run(r.refused, run.id);
                return { result: 'no-verdict', reasons: [r.refused] };
            }
            reasons.push(...r.reasons);
            reviewed = r.verdicts;
        }
        fs.rmSync(copy, { recursive: true, force: true });
        if (reasons.length) return reject();
        if (reviewed.length) this.store.event(this.project, run.task, 'reviewed', reviewed.map(v => `${v.role} ${v.agent}: yes`).join('; '));

        const stops = ownerStops(contract, this.repo, run.head, runBase);
        if (contract.route?.owner && !stops.length) stops.push(`it is a risky change (${contract.kind})`);
        this.db().prepare("UPDATE runs SET status='checked' WHERE id=?").run(run.id);
        this.verdict(run, stops.length ? 'needs-owner' : 'passed', stops);
        this.store.event(this.project, run.task, 'checked', stops.length ? `passed, but needs Noam: ${stops.join('; ')}` : 'passed every check');
        if (stops.length) {
            this.store.ask(this.project, run.task, 'owner-stop', `${run.task} passed its checks but ${stops.join('; ')}. May it go live?`, { safety: true });
            return { result: 'needs-owner', reasons: stops };
        }
        return { result: 'passed', reasons: [] };
    }
    // Join checked changes to the main line one at a time; the joined result is checked again (it must pass on
    // top of everything joined before it). Returns the new main-line commit or null.
    join(runId) {
        require('./review-gate').requireManualReview(this);
        const run = this.db().prepare('SELECT * FROM runs WHERE id=?').get(runId);
        if (!run || run.status !== 'checked') throw new Error(`run ${runId} is not checked`);
        const v = this.db().prepare('SELECT * FROM verdicts WHERE run=? ORDER BY id DESC LIMIT 1').get(run.id);
        if (!v || v.result === 'rejected') throw new Error('no passing verdict');
        if (v.result === 'needs-owner' && !this.db().prepare("SELECT 1 FROM questions WHERE project=? AND task=? AND kind='owner-stop' AND status='answered' AND answer='yes'").get(this.project, run.task)) {
            throw new Error('waiting for Noam');
        }
        const lock = path.join(this.store.projectDir(this.project), 'join.lock');
        let fd;
        try { fd = fs.openSync(lock, 'wx'); } catch { throw new Error('another join is running'); }
        try {
            const tip = git(this.repo, 'rev-parse', this.branch);
            const joinDir = path.join(this.repo, '.worktrees', 'factory-join');
            spawnSync('git', ['worktree', 'remove', '--force', joinDir], { cwd: this.repo });
            git(this.repo, 'worktree', 'add', '-q', '--detach', joinDir, tip);
            try {
                const msg = `${run.task}: ${loadContract(this.store, this.project, run.task).title || 'factory change'}\n\nAgent: ${run.builder}\nChecked-by: ${this.checker.name}\nBuilt: ${run.task}`;
                const m = spawnSync('git', ['-c', 'user.name=Watchpost factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '-m', msg, run.head], { cwd: joinDir, encoding: 'utf8' });
                if (m.status !== 0) {
                    this.db().prepare("UPDATE runs SET status='rejected', error=? WHERE id=?").run('does not join cleanly onto the main line; rebuild on the newest version', run.id);
                    this.store.event(this.project, run.task, 'join-conflict', m.stdout.slice(-500));
                    this.plan.setStatus(run.task, 'planned');
                    return null;
                }
                const joined = git(joinDir, 'rev-parse', 'HEAD');
                // Checked again on top of what joined before, unless joining changed nothing: the joined files are exactly
                // the checked change's (the main line had not moved), so a second full run would check the same thing.
                if (git(joinDir, 'rev-parse', 'HEAD^{tree}') !== git(this.repo, 'rev-parse', `${run.head}^{tree}`)) {
                    const copy = freshCopy(this.repo, joined, path.join(this.store.projectDir(this.project), 'check', `join-${run.id}`));
                    const again = [this.settings.setup, this.settings.check?.full].filter(Boolean).map(c => this.heavy(c, copy, run, this.settings.check?.minutes || 30));
                    fs.rmSync(copy, { recursive: true, force: true });
                    // The project was busy: nothing was checked, the change waits checked and joins on a later step.
                    if (again.some(r => r.busy)) { this.store.event(this.project, run.task, 'join-waits', 'the project was busy; the joined result is checked on a later step'); return null; }
                    if (again.some(r => !r.ok)) {
                        this.db().prepare("UPDATE runs SET status='rejected', error=? WHERE id=?").run('red once joined with newer changes', run.id);
                        this.store.event(this.project, run.task, 'join-red', again.map(r => r.tail).join('\n').slice(-500));
                        this.plan.setStatus(run.task, 'planned');
                        return null;
                    }
                }
                // Advance the main line. Only a fast-forward; the main folder's own unsaved work is left alone.
                const current = git(this.repo, 'rev-parse', '--abbrev-ref', 'HEAD');
                if (current === this.branch) git(this.repo, 'merge', '--ff-only', '-q', joined);
                else git(this.repo, 'update-ref', `refs/heads/${this.branch}`, joined, tip);
                this.db().prepare("UPDATE runs SET status='joined', head=? WHERE id=?").run(joined, run.id);
                this.store.event(this.project, run.task, 'joined', joined);
                this.plan.setStatus(run.task, this.settings.release ? 'review' : 'done', `every check of its contract passed on ${joined}, and it is joined to ${this.branch}`);
                if (!this.settings.release) this.store.event(this.project, run.task, 'finished', joined);
                require('./tidy').tidyAttempts(this.store, { project: this.project, repo: this.repo, task: run.task });
                if (this.onJoined) this.onJoined({ run, sha: joined });
                return joined;
            } finally {
                spawnSync('git', ['worktree', 'remove', '--force', joinDir], { cwd: this.repo });
            }
        } finally {
            fs.closeSync(fd); fs.rmSync(lock, { force: true });
        }
    }
    // Clean up a builder's private copy once its run is decided.
    retire(runId) {
        const run = this.db().prepare('SELECT * FROM runs WHERE id=?').get(runId);
        spawnSync('git', ['worktree', 'remove', '--force', run.copy], { cwd: this.repo });
    }
    close() { this.plan.close(); }
}

module.exports = { Checker, DEFAULT_CHECKER, freshCopy, gist, judgeVerdict, heavyArgv, heavyLock, runCommand, BUSY };
