'use strict';
// One release desk for every project (design and sources: docs/build-manager.md).
// Order comes from Git ancestry. Two lanes: a quick lane that answers every saved change within minutes, and a
// full lane that tests the newest quick-passed change and puts it live. A passing full run always goes live
// (bors: "the batch that is running, and the one that is waiting"); a failing run names the change that broke it,
// by the recorded results of earlier changes or by bisecting the changes in between.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const Database = require('better-sqlite3');
const { isReviewOnly, MANUAL_REVIEW } = require('./factory/review-gate');
const DEFAULT_STATE = path.join(os.homedir(), '.local/share/termfleet/watchpost-build-manager');
const shaPattern = /^[a-f0-9]{40}$/;
const terminalPattern = /^terminal-[a-z0-9-]{10,150}$/;
// The agent's name and a short everyday name for the change, as the submitting agent gives them (shown on the page).
const label = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f<>]/.test(value);
const ACTIVE = "('pending','checking','queued','building','deploying')";
const LOCK_BUSY = 75;
const KEEP_SNAPSHOTS = 3;
const FAILURE_PATTERNS = [
    /^FAILED again: (\S+)/gm,                       // Desk retry runner
    /^(?:FAIL|ERROR): \S+ \(([\w.]+)\)/gm,          // Python unittest
    /^FAILED (?!again:)(\S+)/gm,                    // pytest summary (never the Desk's "FAILED again:" line)
    /^\s*(?:×|✗|FAIL) +(\S.{0,120})$/gm,            // vitest / jest
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const short = sha => String(sha).slice(0, 8);
const now = () => new Date().toISOString();
const prefixes = value => value === undefined || (Array.isArray(value) && value.every(x => typeof x === 'string' && x));
class Interrupted extends Error {}
class Busy extends Interrupted {}
class PolicyChanged extends Error {}
// Single retry owner (reliability stage 1, Noam 09.12.2026): only the factory retries. A "busy, try later" is not
// queued again here; the change waits with its reason until it is submitted again (or the factory takes it).
const BUSY_REQUEUES = 0;
const FIXER_AGENT = 'Release fixer';
const FIXER_HOURS = 3;
const FIXER_START_MS = 240000;
// Where an agent runs, so a message reaches it (Noam 12.11, R-27354: "send it to an agent to solve (the one that is
// working on that task in the platform that they are working on it from)"). A TermFleet pane gets a push; a Claude
// app session or a Codex run reads its inbox by name, and the build watcher forwards each failure to it.
const WHERE = { termfleet: terminalPattern, 'claude-app': /^local_[\w-]{8,80}$/, codex: /^[\w.:-]{1,120}$/ };
const OWNER_GRACE_MS = 20 * 60000;     // a told, reachable owner fixes its own change before a fixer is started
const UNTOLD_ALERT_MS = 5 * 60000;     // a failure nobody was told about raises one alert after this long
const ALIVE_MS = 2 * 3600e3;           // an agent heard from within this long counts as reachable

// Plan items a saved change says it finished, on an explicit line: "Built: 13.5" or "Built: 13.5, 13.6".
// A "Plan 13.2" citation alone never counts: a change can cite an item that is only half done.
function builtItems(body) {
    const items = [];
    for (const [, list] of String(body || '').matchAll(/^Built:\s*(.+)$/gmi)) {
        for (const item of list.split(/[,\s]+/)) if (/^\d+\.\d+$/.test(item) && !items.includes(item)) items.push(item);
    }
    return items;
}
// A project's own tool, run quietly; never throws.
function runQuiet(argv, cwd, timeout = 120000) {
    return new Promise(resolve => {
        execFile(argv[0], argv.slice(1), { cwd, timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
            resolve({ ok: !error, output: `${stdout || ''}${stderr || ''}${error && !stderr ? error.message : ''}` }));
    });
}

function git(repo, ...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 30000,
        maxBuffer: 16 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
}
function ancestor(repo, older, newer) {
    try { git(repo, 'merge-base', '--is-ancestor', older, newer); return true; }
    catch (error) { if (error.status === 1) return false; throw error; }
}
function commandValid(command) {
    if (!(command && typeof command.name === 'string' && /^[\w .-]{1,80}$/.test(command.name) &&
        Array.isArray(command.argv) && command.argv.length > 0 && command.argv.every(x => typeof x === 'string' && !x.includes('\0')) &&
        Number.isInteger(command.timeoutSeconds) && command.timeoutSeconds > 0 && command.timeoutSeconds <= 3600)) return false;
    // Project-specific settings belong to the project's entry, not to the manager. "$PRIVATE" is the job's private folder.
    if (command.env !== undefined && !(command.env && typeof command.env === 'object' && !Array.isArray(command.env) &&
        Object.entries(command.env).every(([key, value]) => /^[A-Z_][A-Z0-9_]{0,60}$/.test(key) && typeof value === 'string' && !value.includes('\0')))) return false;
    // Exit codes by which the project's own script says "busy, try again later" (its lock is held, a reply is running).
    if (command.laterExit !== undefined && !(Array.isArray(command.laterExit) && command.laterExit.length > 0 &&
        command.laterExit.every(code => Number.isInteger(code) && code > 0 && code < 256))) return false;
    if (command.failurePattern !== undefined) {
        if (typeof command.failurePattern !== 'string' || command.failurePattern.length > 200) return false;
        try { new RegExp(command.failurePattern, 'gm'); } catch { return false; }
    }
    return true;
}

class BuildManager {
    constructor({ stateDir = DEFAULT_STATE, configPath = path.join(stateDir, 'projects.json'), notifier = ['termfleet-team', 'send'] } = {}) {
        this.stateDir = path.resolve(stateDir);
        this.configPath = path.resolve(configPath);
        this.notifier = notifier;
        this.active = new Set();
        this.running = { quick: false, full: false };
        this.exclusive = null;
        fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
        const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { projects: [] };
        this.projects = new Map();
        for (const project of config.projects) {
            const deploy = project.deploy || [];
            const release = project.mode === 'release';
            if (!/^[a-z0-9-]{1,60}$/.test(project.id) || !['sandbox', 'release'].includes(project.mode) ||
                !path.isAbsolute(project.repo) || !Array.isArray(project.quick) || !project.quick.length ||
                !Array.isArray(project.full) || !project.full.length || !Array.isArray(deploy) ||
                ![...project.quick, ...project.full, ...deploy].every(commandValid) || this.projects.has(project.id) ||
                // A sandbox can never touch a real app; a release project must say how it goes live.
                (release ? !deploy.length : deploy.length > 0) ||
                (!release && [...project.quick, ...project.full].some(check => check.host)) ||
                !prefixes(project.restartWhen) || !prefixes(project.restartUnless) || ![undefined, true, false].includes(project.watch) ||
                ![undefined, true, false].includes(project.releaseOnlyWithApproval) ||
                (project.branch !== undefined && !/^[\w./-]{1,100}$/.test(project.branch)) ||
                // Checks on the released version, after it went live (Desk plan 16.6); a sandbox never touches the machine.
                (project.after !== undefined && !(Array.isArray(project.after) && project.after.every(commandValid) && (release || !project.after.some(check => check.host))))) {
                throw new Error('Invalid project configuration');
            }
            for (const checks of [project.quick, project.full, deploy, project.after || []]) {
                if (new Set(checks.map(check => check.name)).size !== checks.length) throw new Error('Check names must be unique within each phase');
            }
            if (!fs.existsSync(project.repo)) continue;
            project.repo = fs.realpathSync(project.repo);
            if (isReviewOnly({ project: project.id, repo: project.repo })) continue;
            // After-live checks never decide whether a change goes live, so changing them re-checks nothing.
            const { after, ...decides } = project;
            project.policy = digest(JSON.stringify(decides));
            this.projects.set(project.id, project);
        }
        this.db = new Database(path.join(this.stateDir, 'queue.sqlite'));
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('busy_timeout = 5000');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS streams (project TEXT PRIMARY KEY, latest TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS jobs (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, sha TEXT NOT NULL, policy TEXT NOT NULL,
                terminal TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, phase TEXT NOT NULL DEFAULT '',
                error TEXT NOT NULL DEFAULT '', attribution TEXT NOT NULL DEFAULT 'candidate only',
                flaky TEXT NOT NULL DEFAULT '[]', snapshot TEXT, created_at TEXT NOT NULL,
                finished_at TEXT, attempt INTEGER NOT NULL DEFAULT 1, UNIQUE(project,sha,policy,attempt));
            CREATE TABLE IF NOT EXISTS phases (
                id INTEGER PRIMARY KEY, job INTEGER NOT NULL, phase TEXT NOT NULL, name TEXT NOT NULL,
                attempt INTEGER NOT NULL, result TEXT NOT NULL, seconds REAL NOT NULL, log TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS notices (
                id INTEGER PRIMARY KEY, job INTEGER NOT NULL UNIQUE, terminal TEXT NOT NULL,
                message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '');
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY, job INTEGER NOT NULL, terminal TEXT NOT NULL, kind TEXT NOT NULL,
                message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '', read_at TEXT, created_at TEXT NOT NULL, UNIQUE(job,terminal,kind));
            CREATE TABLE IF NOT EXISTS working (
                project TEXT NOT NULL, agent TEXT NOT NULL, title TEXT NOT NULL, plan TEXT NOT NULL DEFAULT '',
                started_at TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY(project,agent));
            CREATE TABLE IF NOT EXISTS plan_marks (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, item TEXT NOT NULL, sha TEXT NOT NULL, job INTEGER NOT NULL,
                result TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS fixers (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, job INTEGER NOT NULL, culprit TEXT NOT NULL,
                status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, ended_at TEXT);
            CREATE TABLE IF NOT EXISTS agents (
                name TEXT PRIMARY KEY, kind TEXT NOT NULL, address TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', seen_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY, job INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(job,kind));
            CREATE TABLE IF NOT EXISTS release_approvals (
                id INTEGER PRIMARY KEY, project TEXT NOT NULL, sha TEXT NOT NULL, owner_approved TEXT NOT NULL,
                at TEXT NOT NULL, used_at TEXT, job INTEGER);
        `);
        // Server, worker and CLI open the same file at once: add columns under one write lock.
        this.db.transaction(() => {
            const add = (table, columns) => {
                const have = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
                for (const [name, ddl] of columns) if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
            };
            add('jobs', [['kind', "TEXT NOT NULL DEFAULT 'change'"], ['base', 'TEXT'], ['target', 'INTEGER'], ['spec', 'TEXT'],
                ['subject', "TEXT NOT NULL DEFAULT ''"], ['deployed', 'INTEGER NOT NULL DEFAULT 0'],
                ['agent', "TEXT NOT NULL DEFAULT ''"], ['title', "TEXT NOT NULL DEFAULT ''"]]);
            add('phases', [['detail', "TEXT NOT NULL DEFAULT '[]'"]]);
            add('events', [['detail', "TEXT NOT NULL DEFAULT ''"]]);
            add('fixers', [['panes', "TEXT NOT NULL DEFAULT '[]'"]]);
            this.db.exec(`INSERT OR IGNORE INTO outbox(job,terminal,kind,message,status,attempts,error,created_at)
                SELECT job,terminal,'result',message,status,attempts,error,'' FROM notices`);
        }).immediate();
    }

    // ---- submitting -------------------------------------------------------------------------------------------

    submit({ project: id, sha, terminal = '', agent = '', title = '' }) {
        const project = this.projects.get(id);
        if (!project || typeof sha !== 'string' || !shaPattern.test(sha) || typeof terminal !== 'string' || (terminal && !terminalPattern.test(terminal))) {
            throw new Error('A registered project, full commit SHA, and valid terminal are required');
        }
        if (!label(agent, 80) || !label(title, 60)) throw new Error('Agent name (up to 80 characters) and title (up to 60) must be plain text');
        agent = agent.trim(); title = title.trim();
        if (git(project.repo, 'rev-parse', '--verify', `${sha}^{commit}`) !== sha) throw new Error('Unknown commit');
        // Only the released line releases: a commit on an agent's private branch can never go live.
        const tip = git(project.repo, 'rev-parse', '--verify', `${project.branch || 'HEAD'}^{commit}`);
        if (sha !== tip && !ancestor(project.repo, sha, tip)) throw new Error('This change is not on the released line of the project');
        const subject = git(project.repo, 'log', '-1', '--format=%s', sha).slice(0, 120);
        // What an agent said it was working on ends when its change is saved: from here the change itself is shown.
        const author = agent || (git(project.repo, 'log', '-1', '--format=%B', sha).match(/^Agent:\s*(\S.*)$/mi) || [])[1] || '';
        if (author) this.db.prepare('DELETE FROM working WHERE project=? AND agent=?').run(id, author.trim());
        if (agent && terminal) this.register(agent, { kind: 'termfleet', address: terminal }, id);
        return this.db.transaction(() => {
            const existing = this.latestChange(id, sha, project.policy);
            if (existing) {
                // The watcher may have seen the change before its agent named it: the name is added, never replaced.
                this.db.prepare("UPDATE jobs SET agent=CASE WHEN agent='' THEN ? ELSE agent END, title=CASE WHEN title='' THEN ? ELSE title END, terminal=CASE WHEN terminal='' THEN ? ELSE terminal END WHERE id=?")
                    .run(agent, title, terminal, existing.id);
                return this.job(existing.id);
            }
            const stream = this.db.prepare('SELECT latest FROM streams WHERE project=?').get(id);
            let stale = false, rewritten = false;
            if (stream && stream.latest !== sha) {
                stale = ancestor(project.repo, sha, stream.latest);
                if (!stale && !ancestor(project.repo, stream.latest, sha)) {
                    // An amended or rebased line would otherwise refuse every later change, silently and forever.
                    if (sha !== tip) throw new Error('Unrelated history: reconcile with the registered stream first');
                    rewritten = true;
                }
            }
            const status = stale ? 'superseded' : 'pending';
            const result = this.db.prepare('INSERT INTO jobs(project,sha,policy,terminal,status,created_at,finished_at,base,subject,agent,title) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
                .run(id, sha, project.policy, terminal, status, now(), stale ? now() : null, rewritten ? null : stream?.latest || null, subject, agent, title);
            const jobId = Number(result.lastInsertRowid);
            if (rewritten) {
                this.db.prepare("UPDATE jobs SET status='superseded',error='The saved history was rewritten',finished_at=? WHERE project=? AND status IN ('pending','queued') AND id<>?")
                    .run(now(), id, jobId);
            }
            if (!stale) this.db.prepare('INSERT INTO streams VALUES(?,?) ON CONFLICT(project) DO UPDATE SET latest=excluded.latest').run(id, sha);
            return this.job(jobId);
        }).immediate();
    }

    // Watch-only start for a project: the manager notices the newest saved change itself, so nothing in the
    // project has to call it. No terminal is known this way; a hook that submits adds that later.
    watch() {
        const submitted = [];
        for (const project of this.projects.values()) {
            if (project.watch !== true) continue;
            try {
                const tip = git(project.repo, 'rev-parse', '--verify', `${project.branch || 'HEAD'}^{commit}`);
                // Not yet checked under the current settings is enough: after a settings change the newest change is
                // the same as before, and requiring a new one left the release with nothing to check (11.11, 09:17).
                if (!this.latestChange(project.id, tip, project.policy)) submitted.push(this.submit({ project: project.id, sha: tip }));
            } catch (error) { this.watchError = `${project.id}: ${error.message}`; }
        }
        return submitted;
    }

    // Noam's approval for one exact version to go live, used once (9.12.2026: every release goes through an approved
    // task; a project with releaseOnlyWithApproval never goes live on passing checks alone).
    approveRelease({ project, sha, ownerApproved }) {
        if (!this.projects.has(project) || !shaPattern.test(sha || '') || !/^\S{6,200}$/.test(ownerApproved || '')) {
            throw new Error("A registered project, full commit SHA and Noam's approval id are required");
        }
        this.db.prepare('INSERT INTO release_approvals(project,sha,owner_approved,at) VALUES(?,?,?,?)').run(project, sha, ownerApproved, now());
    }
    takeApproval(job) {
        const row = this.db.prepare('SELECT id FROM release_approvals WHERE project=? AND sha=? AND used_at IS NULL ORDER BY id LIMIT 1').get(job.project, job.sha);
        if (!row) return false;
        this.db.prepare('UPDATE release_approvals SET used_at=?, job=? WHERE id=?').run(now(), job.id, row.id);
        return true;
    }

    job(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
    latestChange(project, sha, policy) {
        return this.db.prepare("SELECT * FROM jobs WHERE project=? AND sha=? AND policy=? AND kind='change' ORDER BY attempt DESC LIMIT 1").get(project, sha, policy);
    }
    nextAttempt(project, sha, policy) {
        return (this.db.prepare('SELECT MAX(attempt) AS n FROM jobs WHERE project=? AND sha=? AND policy=?').get(project, sha, policy).n || 0) + 1;
    }
    latestSha(project) { return this.db.prepare('SELECT latest FROM streams WHERE project=?').get(project)?.latest || null; }

    retry(id) {
        return this.db.transaction(() => {
            const job = this.job(id);
            if (!job || job.kind !== 'change' || !['failed', 'interrupted'].includes(job.status)) throw new Error('Only failed or interrupted jobs can be explicitly retried');
            const project = this.projects.get(job.project);
            if (this.latestSha(job.project) !== job.sha || project?.policy !== job.policy || this.latestChange(job.project, job.sha, job.policy).id !== job.id) {
                throw new Error('Only the newest attempt of the current revision and policy can be retried');
            }
            return this.requeue(job);
        }).immediate();
    }
    requeue(job) {
        const result = this.db.prepare('INSERT INTO jobs(project,sha,policy,terminal,status,created_at,attempt,base,subject,agent,title) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(job.project, job.sha, job.policy, job.terminal, 'pending', now(), this.nextAttempt(job.project, job.sha, job.policy), job.base, job.subject, job.agent || '', job.title || '');
        return this.job(Number(result.lastInsertRowid));
    }

    live(id) {
        try { return JSON.parse(fs.readFileSync(path.join(this.stateDir, id, 'live.json'), 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }
    // Work in progress, before anything is saved (Noam 10.11: "it was empty on the moving" ... "I want it to always be
    // visible"). One line per agent and project; a new title replaces the old one; quiet for two hours means it is gone.
    working({ project: id, agent = '', title = '', plan = '', done = false, where }) {
        if (!this.projects.has(id)) throw new Error('A registered project is required');
        if (!label(agent, 80) || !agent.trim()) throw new Error('The agent name is required (plain text, up to 80 characters)');
        agent = agent.trim();
        if (where !== undefined && !(where && typeof where === 'object' && WHERE[where.kind] && typeof where.address === 'string' && WHERE[where.kind].test(where.address))) {
            throw new Error('where must be {kind: termfleet|claude-app|codex, address: the pane, session or run id}');
        }
        if (where) this.register(agent, where, id);
        if (done === true) { this.db.prepare('DELETE FROM working WHERE project=? AND agent=?').run(id, agent); return { project: id, agent, working: false }; }
        if (!label(title, 60) || !title.trim()) throw new Error('A short title is required (plain text, up to 60 characters)');
        if (typeof plan !== 'string' || (plan && !/^\d{1,4}(\.\d{1,5}){0,3}$/.test(plan))) throw new Error('The plan item must look like 8.131');
        title = title.trim();
        this.db.prepare(`INSERT INTO working(project,agent,title,plan,started_at,seen_at) VALUES(?,?,?,?,?,?)
            ON CONFLICT(project,agent) DO UPDATE SET started_at=CASE WHEN title=excluded.title THEN started_at ELSE excluded.started_at END,
                title=excluded.title, plan=excluded.plan, seen_at=excluded.seen_at`).run(id, agent, title, plan, now(), now());
        return this.db.prepare('SELECT * FROM working WHERE project=? AND agent=?').get(id, agent);
    }
    // The newest place per agent name; a later registration from another platform replaces it.
    register(agent, where, project = '') {
        this.db.prepare(`INSERT INTO agents(name,kind,address,project,seen_at) VALUES(?,?,?,?,?)
            ON CONFLICT(name) DO UPDATE SET kind=excluded.kind,address=excluded.address,project=excluded.project,seen_at=excluded.seen_at`)
            .run(agent.trim(), where.kind, where.address, project, now());
    }
    whereIs(agent) { return agent ? this.db.prepare('SELECT * FROM agents WHERE name=?').get(agent) || null : null; }
    nowWorking() {
        this.db.prepare('DELETE FROM working WHERE seen_at < ?').run(new Date(Date.now() - 2 * 3600 * 1000).toISOString());
        return this.db.prepare('SELECT * FROM working ORDER BY started_at').all();
    }

    status() {
        return { working: this.nowWorking().map(row => { const where = this.whereIs(row.agent); return where ? { ...row, where: { kind: where.kind, address: where.address } } : row; }), mode: [...this.projects.values()].some(p => p.mode === 'release') ? 'release' : 'sandbox',
            projects: [...this.projects.values()].map(p => ({ id: p.id, mode: p.mode, latest: this.latestSha(p.id), live: this.live(p.id) })),
            jobs: this.db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT 100').all().map(job => {
                const notifications = this.db.prepare('SELECT terminal,kind,message,status,attempts,error,read_at,created_at FROM outbox WHERE job=? ORDER BY id').all(job.id);
                return { ...job, flaky: JSON.parse(job.flaky),
                    phases: this.db.prepare('SELECT * FROM phases WHERE job=? ORDER BY id').all(job.id).map(p => ({ ...p, detail: JSON.parse(p.detail) })),
                    notification: notifications[0] || null, notifications };
            }) };
    }

    // ---- exact copies -----------------------------------------------------------------------------------------

    snapshot(job, project, root = path.join(this.stateDir, job.project, 'runs', String(job.id))) {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const tree = git(project.repo, 'ls-tree', '-rz', job.sha).split('\0').filter(Boolean);
        if (tree.some(line => /^(120000|160000) /.test(line) || /\t(?:.*\/)?(?:\.env(?:\..*)?|credentials\.json|token\.json|id_rsa|id_ed25519)$/.test(line))) {
            throw new Error('Snapshot contains links, submodules, or credential files; owner review required');
        }
        const archive = path.join(root, 'source.tar');
        execFileSync('git', ['-C', project.repo, 'archive', '--format=tar', `--output=${archive}`, job.sha], { timeout: 30000 });
        const snapshot = path.join(root, 'source');
        fs.mkdirSync(snapshot, { mode: 0o700 });
        execFileSync('tar', ['-xf', archive, '-C', snapshot, '--no-same-owner', '--no-same-permissions'], { timeout: 30000 });
        fs.unlinkSync(archive);
        const files = tree.map(line => line.slice(line.indexOf('\t') + 1));
        for (const line of tree) {
            const file = line.slice(line.indexOf('\t') + 1);
            const bytes = fs.readFileSync(path.join(snapshot, file));
            const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
            if (blob !== line.split('\t')[0].split(' ')[2]) throw new Error('Git archive changed tracked bytes; refusing snapshot');
        }
        // The copy is its own small repository of exactly the saved files: project checks that ask Git what is
        // tracked get the right answer, never an error and never the files of a folder the copy happens to sit in.
        const own = (...args) => execFileSync('git', ['-C', snapshot, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Watchpost build', '-c', 'user.email=build@example.invalid', ...args],
            { timeout: 60000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
        own('init', '-q'); own('add', '-f', '--all'); own('commit', '-q', '--allow-empty', '-m', `Copy of ${job.sha}`);
        fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ files, hash: this.fingerprint(snapshot, files) }));
        this.db.prepare('UPDATE jobs SET snapshot=? WHERE id=?').run(snapshot, job.id);
        return snapshot;
    }

    fingerprint(snapshot, files) {
        const hash = crypto.createHash('sha256');
        for (const file of files) {
            const target = path.join(snapshot, file);
            const stat = fs.lstatSync(target);
            if (!stat.isFile()) throw new Error('Tracked file replaced during checks');
            hash.update(JSON.stringify([file, stat.mode & 0o111]));
            hash.update(fs.readFileSync(target));
        }
        return hash.digest('hex');
    }

    verifySnapshot(snapshot) {
        const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(snapshot), 'manifest.json'), 'utf8'));
        if (this.fingerprint(snapshot, manifest.files) !== manifest.hash) throw new Error('Checked source changed during checks; refusing promotion');
    }

    // Every job used to keep a whole copy of the project for ever. Logs and results stay; old copies go.
    prune(projectId) {
        const keep = new Set(this.db.prepare(`SELECT id FROM jobs WHERE project=? AND status IN ${ACTIVE}`).all(projectId).map(row => row.id));
        for (const row of this.db.prepare(`SELECT id FROM jobs WHERE project=? AND status NOT IN ${ACTIVE} ORDER BY id DESC LIMIT ?`).all(projectId, KEEP_SNAPSHOTS)) keep.add(row.id);
        const live = this.live(projectId);
        if (live) keep.add(live.job);
        const runs = path.join(this.stateDir, projectId, 'runs');
        if (!fs.existsSync(runs)) return;
        for (const name of fs.readdirSync(runs)) {
            if (/^\d+$/.test(name) && !keep.has(Number(name))) fs.rmSync(path.join(runs, name, 'source'), { recursive: true, force: true });
        }
    }

    // ---- running one command ----------------------------------------------------------------------------------

    // A retry "alone" holds both lanes: nothing else of the manager's runs beside it.
    async gate(lane) { while (this.exclusive && this.exclusive !== lane) await sleep(100); }
    async alone(lane) {
        await this.gate(lane);
        this.exclusive = lane;
        const other = lane === 'quick' ? 'full' : 'quick';
        while (this.running[other]) await sleep(100);
    }

    failures(log, pattern) {
        let text = '';
        try {
            const size = fs.statSync(log).size, length = Math.min(size, 512 * 1024);
            const buffer = Buffer.alloc(length), fd = fs.openSync(log, 'r');
            try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
            text = buffer.toString('utf8');
        } catch { return []; }
        const names = new Set();
        for (const regex of pattern ? [new RegExp(pattern, 'gm')] : FAILURE_PATTERNS) {
            regex.lastIndex = 0;
            for (const match of text.matchAll(regex)) names.add(String(match[1] ?? match[0]).trim().slice(0, 160));
        }
        return [...names].slice(0, 20);
    }

    async command(job, phase, command, attempt, snapshot, lane, host = false) {
        const project = this.projects.get(job.project);
        if (project && (phase === 'deploy' || host) && isReviewOnly({ project: project.id, repo: project.repo })) {
            throw new Error(MANUAL_REVIEW);
        }
        const root = path.dirname(snapshot);
        const privateDir = path.join(root, 'private');
        fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
        const log = path.join(root, `${phase}-${digest(command.name).slice(0, 12)}-${attempt}.log`);
        await this.gate(lane);
        this.running[lane] = true;
        const fd = fs.openSync(log, 'w', 0o600);
        const started = Date.now();
        const identity = { WATCHPOST_BUILD_SHA: job.sha, WATCHPOST_BUILD_PROJECT: job.project,
            WATCHPOST_BUILD_REPO: this.projects.get(job.project)?.repo || '', WATCHPOST_BUILD_JOB: String(job.id) };
        const own = Object.fromEntries(Object.entries(command.env || {}).map(([key, value]) => [key, value.replaceAll('$PRIVATE', privateDir)]));
        const result = await new Promise(resolve => {
            // Independent watchdog survives worker death and bounds orphan lock ownership.
            const child = spawn('flock', ['--no-fork', '--nonblock', '-E', String(LOCK_BUSY), path.join(this.stateDir, `phase-${lane}.lock`),
                'timeout', '--kill-after=2s', `${command.timeoutSeconds}s`, ...command.argv], {
                cwd: snapshot, detached: true, stdio: ['ignore', fd, fd],
                env: host ? { ...process.env, ...own, ...identity } : { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: privateDir, TMPDIR: privateDir,
                    XDG_RUNTIME_DIR: privateDir, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', CI: '1', ...own, ...identity } });
            this.active.add(child);
            child.once('error', () => { this.active.delete(child); resolve('spawn_error'); });
            child.once('close', (code, signal) => { this.active.delete(child);
                resolve(command.laterExit?.includes(code) ? 'busy' : code === LOCK_BUSY ? 'lock_busy' : [124, 137].includes(code) ? 'timeout' : code === 0 ? 'passed' : `exit:${code ?? signal}`); });
        });
        this.running[lane] = false;
        fs.closeSync(fd);
        const detail = ['passed', 'lock_busy', 'busy'].includes(result) ? [] : this.failures(log, command.failurePattern);
        this.db.prepare('INSERT INTO phases(job,phase,name,attempt,result,seconds,log,detail) VALUES(?,?,?,?,?,?,?,?)')
            .run(job.id, phase, command.name, attempt, result, (Date.now() - started) / 1000, log, JSON.stringify(detail));
        return { result, detail };
    }
    killActive() { for (const child of this.active) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } } }

    selectQuick(project, job) {
        // Everything saved since the last state this manager saw, not only the last commit.
        let from = job.base && job.base !== job.sha && ancestor(project.repo, job.base, job.sha) ? job.base : null;
        if (!from) from = git(project.repo, 'rev-list', '--parents', '-n', '1', job.sha).split(' ')[1];
        if (!from) return project.quick;
        const changed = git(project.repo, 'diff', '--no-renames', '--name-only', from, job.sha).split('\n');
        const map = project.impact || [];
        if (!map.length || changed.some(file => !map.some(rule => file.startsWith(rule.prefix)))) return project.quick;
        const names = new Set(map.filter(rule => changed.some(file => file.startsWith(rule.prefix))).flatMap(rule => rule.checks));
        const selected = project.quick.filter(check => names.has(check.name));
        return selected.length ? selected : project.quick;
    }

    // Runs every check (never stops at the first red one) and returns all that failed, with the failing test names.
    async checks(job, project, phase, list, snapshot, lane) {
        const failed = [];
        const flaky = JSON.parse(this.job(job.id).flaky);
        for (const check of list) {
            this.db.prepare('UPDATE jobs SET phase=? WHERE id=?').run(`${phase}: ${check.name}`, job.id);
            const host = project.mode === 'release' && check.host === true;
            let outcome = await this.command(job, phase, check, 1, snapshot, lane, host);
            if (outcome.result === 'busy') throw new Busy(`${check.name}: the project was busy; trying again later`);
            if (outcome.result !== 'passed' && outcome.result !== 'lock_busy' && check.retryAlone === true && outcome.result !== 'spawn_error') {
                await this.alone(lane);
                try { outcome = await this.command(job, phase, check, 2, snapshot, lane, host); } finally { this.exclusive = null; }
                if (outcome.result === 'passed') flaky.push(`${phase}: ${check.name}`);
            }
            if (outcome.result === 'lock_busy') throw new Interrupted('Another build worker still holds this lane');
            if (outcome.result !== 'passed') failed.push({ name: check.name, ...outcome });
        }
        this.db.prepare('UPDATE jobs SET flaky=? WHERE id=?').run(JSON.stringify(flaky), job.id);
        if (!failed.length) this.verifySnapshot(snapshot);
        return failed;
    }

    // ---- naming the change that broke it ----------------------------------------------------------------------

    // tests: the failing tests of the run being blamed. An earlier run of the same check that failed only on other
    // tests passed these (12.11: run 254 was blamed on 751a1f01, whose one failing test was a different one, already
    // fixed). Without test names on either side, a failed check still counts as failed.
    verdict(job, sha, phase, names, tests = []) {
        const results = names.map(name => {
            const row = this.db.prepare(`SELECT p.result, p.detail FROM phases p JOIN jobs j ON j.id=p.job
                WHERE j.project=? AND j.sha=? AND j.policy=? AND p.phase=? AND p.name=? ORDER BY p.id DESC LIMIT 1`).get(job.project, sha, job.policy, phase, name);
            if (!row || row.result === 'passed' || !tests.length) return row?.result;
            let detail = [];
            try { detail = JSON.parse(row.detail); } catch { /* no names */ }
            return detail.length && !detail.some(test => tests.includes(test)) ? 'passed' : row.result;
        });
        if (results.every(result => result === 'passed')) return 'pass';
        return results.some(result => result && result !== 'passed') ? 'fail' : 'unknown';
    }

    // Walk back from the failed change to the last change that passed the same checks. The breaking change is the
    // oldest one after it that is known to fail; changes in between with no result are suspects until bisected.
    blame(job, project, phase, names) {
        const chain = [];
        let good = null;
        const tests = this.failingTests(job.id, phase);
        for (const sha of git(project.repo, 'rev-list', '--first-parent', '-n', '200', job.sha).split('\n')) {
            const verdict = sha === job.sha ? 'fail' : this.verdict(job, sha, phase, names, tests);
            if (verdict === 'pass') { good = sha; break; }
            chain.push({ sha, verdict });
        }
        if (!good) return { text: 'candidate only; no earlier passing result for the same checks' };
        chain.reverse();
        const suspects = chain.slice(0, chain.findIndex(entry => entry.verdict === 'fail') + 1).map(entry => entry.sha);
        if (suspects.length > 1) return { good, suspects, text: `one of ${suspects.length} changes after ${good}; narrowing down` };
        const culprit = suspects[0];
        return { good, culprit, text: culprit === job.sha ? `first failing change: ${culprit}; parent ${good} passed the same ${phase} checks`
            : `broken earlier by ${culprit}; not caused by this change` };
    }

    // Who saved a change: the name it was submitted with, else the "Agent:" line of its own message.
    ownerName(job) {
        if (job.agent) return job.agent;
        const repo = this.projects.get(job.project)?.repo;
        if (!repo) return '';
        try {
            const name = ((git(repo, 'log', '-1', '--format=%B', job.sha).match(/^Agent:\s*(\S.*)$/mi) || [])[1] || '').trim();
            return label(name, 80) ? name : '';
        } catch { return ''; }
    }
    // A message goes to the change's terminal, or else to the agent the change names (its inbox, by name).
    // Changes seen from git have no terminal, and every Desk builder runs where there is none (12.11: jobs 221-235
    // were told nothing because of that).
    address(job) {
        if (job.terminal) return job.terminal;
        const name = this.ownerName(job);
        return name ? `agent:${name}` : '';
    }
    // The pane a message is pushed to, or '' when it waits in the inbox for its agent (or the watcher) to read.
    pushTo(address) {
        if (terminalPattern.test(address)) return address;
        const where = address.startsWith('agent:') ? this.whereIs(address.slice(6)) : null;
        return where?.kind === 'termfleet' && terminalPattern.test(where.address) ? where.address : '';
    }
    failingTests(jobId, phase) {
        return [...new Set(this.db.prepare(`SELECT detail FROM phases WHERE job=? AND phase=? AND result<>'passed'`).all(jobId, phase)
            .flatMap(row => { try { return JSON.parse(row.detail); } catch { return []; } }))];
    }

    // One run, several changes broke it (12.11, run 254: Hebrew register by Lane 8, live port by Lane 16, planner by
    // Lane 13): each failing test is traced on its own, from results already recorded, to the first change where it
    // went red. Returns null when there is nothing to split (one test, or every test leads to the same answer).
    splitBlame(job, project, phase, names) {
        const tests = this.failingTests(job.id, phase);
        if (tests.length < 2) return null;
        const history = git(project.repo, 'rev-list', '--first-parent', '-n', '200', job.sha).split('\n');
        const recorded = new Map();
        const rows = sha => {
            if (!recorded.has(sha)) recorded.set(sha, names.map(name => this.db.prepare(`SELECT p.result, p.detail FROM phases p JOIN jobs j ON j.id=p.job
                WHERE j.project=? AND j.sha=? AND j.policy=? AND p.phase=? AND p.name=? ORDER BY p.id DESC LIMIT 1`).get(job.project, sha, job.policy, phase, name)));
            return recorded.get(sha);
        };
        // A test passed in a run that passed, or that failed naming other tests; a run without names tells nothing.
        const state = (sha, test) => {
            let unknown = false;
            for (const row of rows(sha)) {
                if (!row) { unknown = true; continue; }
                if (row.result === 'passed') continue;
                let detail = [];
                try { detail = JSON.parse(row.detail); } catch { /* no names */ }
                if (!detail.length) { unknown = true; continue; }
                if (detail.includes(test)) return 'fail';
            }
            return unknown ? 'unknown' : 'pass';
        };
        const groups = new Map();
        for (const test of tests) {
            const chain = [];
            let good = null;
            for (const sha of history) {
                const verdict = sha === job.sha ? 'fail' : state(sha, test);
                if (verdict === 'pass') { good = sha; break; }
                chain.push({ sha, verdict });
            }
            let key, group;
            if (!good) { key = 'none'; group = { culprit: null, suspects: null }; }
            else {
                chain.reverse();
                const suspects = chain.slice(0, chain.findIndex(entry => entry.verdict === 'fail') + 1).map(entry => entry.sha);
                group = suspects.length === 1 ? { culprit: suspects[0], suspects: null } : { culprit: null, suspects, good };
                key = group.culprit || `search ${suspects.join(' ')}`;
            }
            if (!groups.has(key)) groups.set(key, { ...group, tests: [] });
            groups.get(key).tests.push(test);
        }
        return groups.size > 1 ? [...groups.values()] : null;
    }
    splitText(groups) {
        return `several changes broke it: ${groups.map(g => g.culprit ? `${g.culprit} (${g.tests.length} tests)` : g.suspects ? `${g.tests.length} tests narrowing down` : `${g.tests.length} tests with no earlier pass`).join('; ')}`;
    }
    // Each owner hears about its own tests only; one event per group, carrying that owner and those tests.
    announceSplit(job, project, groups, error, first) {
        const changeOf = sha => this.latestChange(job.project, sha, job.policy) || { project: job.project, sha, agent: '', terminal: '', policy: job.policy };
        const subject = sha => changeOf(sha).subject || git(project.repo, 'log', '-1', '--format=%s', sha).slice(0, 120);
        const mine = groups.find(g => g.culprit === job.sha);
        const others = groups.filter(g => g.culprit && g.culprit !== job.sha);
        const searching = groups.filter(g => !g.culprit).reduce((n, g) => n + g.tests.length, 0);
        if (first) {
            const head = mine ? `Build manager: your change ${short(job.sha)} "${subject(job.sha)}" broke ${job.project}: ${mine.tests.slice(0, 12).join(', ')} fail because of it. It did not go live. Fix them and save again.`
                : `Build manager: ${job.project} is blocked, and not by your change ${short(job.sha)} "${subject(job.sha)}".`;
            this.tell(job, 'result', `${head}${others.length ? ` Other failing tests were broken by earlier changes, whose agents are told: ${others.map(g => `${short(g.culprit)} (${this.ownerName(changeOf(g.culprit)) || 'no agent named'})`).join(', ')}.` : ''}${searching ? ` ${searching} more failing tests: working out which change broke them.` : ''} Details: /builds in Watchpost.`);
        }
        for (const g of groups.filter(g => g.culprit)) {
            const owner = this.ownerName(changeOf(g.culprit));
            this.event(job.id, `blame:${short(g.culprit)}`, `Build manager: in ${job.project} run ${job.id}, ${g.tests.length} failing tests went red at ${short(g.culprit)} "${subject(g.culprit)}"${owner ? ` (${owner})` : ''}: ${g.tests.slice(0, 12).join(', ')}.`,
                { culprit: g.culprit, tests: g.tests });
            if (g.culprit === job.sha) continue;
            const culpritJob = this.latestChange(job.project, g.culprit, job.policy);
            const address = culpritJob ? this.address(culpritJob) : owner ? `agent:${owner}` : '';
            const kind = `culprit:${short(g.culprit)}`;
            if (!address || (culpritJob && this.db.prepare('SELECT 1 FROM outbox WHERE job=?').get(culpritJob.id)) ||
                this.db.prepare('SELECT 1 FROM outbox WHERE terminal=? AND kind=?').get(address, kind)) continue;
            this.post(job.id, address, kind, `Build manager: your change ${short(g.culprit)} "${subject(g.culprit)}" broke ${job.project}: ${g.tests.slice(0, 12).join(', ')} fail since it, and it is blocking every later release. Fix them and save again. Details: /builds in Watchpost.`);
        }
    }
    // Several groups: the first still being narrowed down gets a search run; records already settle the rest.
    actOnSplit(job, groups) {
        const searching = groups.find(g => g.suspects && g.suspects.length > 1);
        if (searching) return this.scheduleBisect(job, { suspects: searching.suspects });
        if (groups.every(g => g.culprit)) return this.handOff(this.job(job.id), { culprit: groups[0].culprit });
    }

    post(jobId, address, kind, message) {
        if (!address) return;
        this.db.prepare('INSERT OR IGNORE INTO outbox(job,terminal,kind,message,status,created_at) VALUES(?,?,?,?,?,?)')
            .run(jobId, address, kind, message.slice(0, 1500), this.pushTo(address) ? 'pending' : 'inbox', now());
    }
    // Every problem is also an event the build watcher waits on (GET /api/builds/events), told or not.
    event(jobId, kind, message, detail = null) {
        this.db.prepare('INSERT OR IGNORE INTO events(job,kind,message,created_at,detail) VALUES(?,?,?,?,?)').run(jobId, kind, message.slice(0, 1500), now(), detail ? JSON.stringify(detail) : '');
    }
    tell(job, kind, message) {
        this.post(job.id, this.address(job), kind, message);
        if (kind !== 'fixed') this.event(job.id, kind, message);
    }

    announce(job, project, blame, error, kind = 'result') {
        const name = sha => { const found = this.latestChange(job.project, sha, job.policy);
            return `${short(sha)} "${found?.subject || git(project.repo, 'log', '-1', '--format=%s', sha).slice(0, 120)}"`; };
        if (blame.culprit === job.sha) {
            this.tell(job, kind, `Build manager: your change ${name(job.sha)} broke ${job.project}. ${error}. It did not go live. Fix it and save again. Details: /builds in Watchpost.`);
        } else if (blame.culprit) {
            const owner = this.latestChange(job.project, blame.culprit, job.policy);
            const from = owner ? owner.terminal || this.ownerName(owner) : '';
            this.tell(job, kind, `Build manager: ${job.project} is blocked, and not by your change ${name(job.sha)}. It broke at ${name(blame.culprit)}${from ? ` from ${from}` : ''}. ${error}. Details: /builds in Watchpost.`);
            // One message to whoever broke it, however many later changes it blocks.
            if (owner && this.address(owner) && !this.db.prepare('SELECT 1 FROM outbox WHERE job=?').get(owner.id)) this.tell(owner, 'culprit', `Build manager: your change ${name(blame.culprit)} broke ${job.project} and is blocking every later release. ${error}. Fix it and save again. Details: /builds in Watchpost.`);
        } else if (blame.suspects) {
            this.tell(job, kind, `Build manager: ${job.project} failed at ${name(job.sha)}. ${error}. One of ${blame.suspects.length} recent changes broke it; working out which. Details: /builds in Watchpost.`);
        } else {
            this.tell(job, kind, `Build manager: ${job.project} failed at ${name(job.sha)}. ${error}. No earlier passing run to compare with. Details: /builds in Watchpost.`);
        }
    }

    fail(job, project, phase, failed) {
        const error = `${phase} checks failed: ${failed.map(f => `${f.name} (${f.result}${f.detail.length ? `: ${f.detail.slice(0, 8).join(', ')}${f.detail.length > 8 ? ` +${f.detail.length - 8} more` : ''}` : ''})`).join('; ')}`;
        const names = failed.map(f => f.name);
        this.db.prepare('UPDATE jobs SET spec=? WHERE id=?').run(JSON.stringify({ phase, names }), job.id);
        const groups = this.splitBlame(job, project, phase, names);
        if (groups) {
            this.finish(job.id, 'failed', error, this.splitText(groups));
            this.announceSplit(this.job(job.id), project, groups, error, true);
            this.actOnSplit(job, groups);
            this.sweepFixed(job.project);
            return;
        }
        const blame = this.blame(job, project, phase, names);
        this.finish(job.id, 'failed', error, blame.text);
        this.announce(this.job(job.id), project, blame, error);
        if (blame.suspects) this.scheduleBisect(job, blame);
        else this.handOff(this.job(job.id), blame);
        // A failed run can still show that older failures are gone (their tests pass in it).
        this.sweepFixed(job.project);
    }

    // ---- a failed release goes to an agent that fixes it ------------------------------------------------------
    // Noam 11.11: "Every Desk release had been stopping since last night on two checks I hadn't updated for the new
    // sorting card. I want to make this impossible - that the failed tests will be sent to a relevant agent to fix".
    // The "your change broke it" message only reaches an agent with a TermFleet terminal, and changes seen by the
    // watcher have none (all 97 Desk jobs up to 11.11), so nobody was told. Once a failure is pinned to a change (or
    // there is no earlier pass to compare with), one fixer agent is started in the project with the failing tests
    // and that change's own message. The agents who saved changes keep working; nobody waits for a person.
    // Settings: view.json, projects.<id>.fixer.start (argv with {repo}, {title}, {task}); outside the check settings
    // on purpose, so turning it on never resets the record of which checks passed before.
    fixerSetting(id) {
        let setting;
        try { setting = JSON.parse(fs.readFileSync(path.join(this.stateDir, 'view.json'), 'utf8')).projects?.[id]?.fixer; } catch { return null; }
        const argv = value => Array.isArray(value) && value.length > 0 && value.every(x => typeof x === 'string' && !x.includes('\0'));
        // start, then fallback (another provider) when the first is refused, e.g. by TermFleet's usage limits.
        // close ({pane}): ends a terminal a start opened but that will not do the task.
        return argv(setting?.start) ? { starts: [setting.start, setting.fallback].filter(argv), close: argv(setting.close) ? setting.close : null } : null;
    }
    handOff(job, blame) {
        if (!job || job.kind !== 'change' || blame.suspects || !this.fixerSetting(job.project)) return null;
        const culprit = blame.culprit || job.sha;
        // 12.11 (job 223): the owner fixed its own change in 4 minutes while a fixer terminal sat waiting for Noam.
        // An owner that was told and is reachable gets OWNER_GRACE_MS first ('held'); the fixer starts only after it.
        const owner = this.latestChange(job.project, culprit, job.policy) || job;
        const hold = this.ownerReachable(owner);
        return this.db.transaction(() => {
            // One fixer at a time per project; one that has said nothing for three hours no longer holds the place.
            const since = new Date(Date.now() - FIXER_HOURS * 3600e3).toISOString();
            // 'waiting': its terminal is open and waits for Noam's approval, so NEVER open a second fixer regardless of age (S2.108).
            if (this.db.prepare("SELECT 1 FROM fixers WHERE project=? AND (status='waiting' OR (status IN ('held','queued','started') AND created_at>?))").get(job.project, since)) return null;
            // Two fixers for the same change and it still fails: that needs a person, not a third agent.
            if (this.db.prepare('SELECT COUNT(*) AS n FROM fixers WHERE project=? AND culprit=?').get(job.project, culprit).n >= 2) return null;
            this.endFixers(job.project, 'stale');
            const id = Number(this.db.prepare('INSERT INTO fixers(project,job,culprit,status,created_at) VALUES(?,?,?,?,?)').run(job.project, job.id, culprit, hold ? 'held' : 'queued', now()).lastInsertRowid);
            if (!hold) this.showFixer(job.project);
            return id;
        }).immediate();
    }
    // Shown in "Being built" on the Releases board until its change is saved or the release passes.
    showFixer(project) {
        this.db.prepare('INSERT INTO working(project,agent,title,plan,started_at,seen_at) VALUES(?,?,?,?,?,?) ON CONFLICT(project,agent) DO UPDATE SET title=excluded.title,seen_at=excluded.seen_at')
            .run(project, FIXER_AGENT, 'Fixing the stopped release', '', now(), now());
    }
    // Told and reachable: the change came from a terminal, or its agent said where it runs and was heard from lately.
    ownerReachable(job) {
        if (job.terminal) return true;
        const where = this.whereIs(this.ownerName(job));
        return Boolean(where && Date.now() - Date.parse(where.seen_at) < ALIVE_MS);
    }
    fixerTask(fixer, project) {
        const job = this.job(fixer.job);
        const message = git(project.repo, 'log', '-1', '--format=%B', fixer.culprit).trim().slice(0, 4000);
        const known = fixer.culprit !== job.sha || /^first failing change/.test(job.attribution);
        return [
            `You are the release fixer for ${job.project} (Watchpost build manager). Releases of this project are stopped: the complete checks of change ${short(job.sha)} failed, so nothing saved since goes live.`,
            '',
            `Failing checks: ${job.error}`,
            '',
            known ? `The change that broke them is ${short(fixer.culprit)} (its parent passed the same checks). Its own message, with what Noam approved and why:`
                : `There is no earlier pass of these checks to compare with, so the breaking change is not known. The newest change (${short(fixer.culprit)}) says:`,
            '-----', message, '-----',
            '',
            'Do this:',
            `1. Work in ${project.repo}. Read the build-manager skill first and follow it.`,
            '2. Run the failing tests yourself, headless (never a visible browser). If they pass on the newest saved version, a later change already fixed them: say so and stop.',
            '3. Find why they fail. When a change Noam approved made a check outdated, update the check to the approved behaviour. When the code is wrong, fix the code. Never undo approved behaviour and never weaken a check to make it pass.',
            `4. Save one change with the lines "Agent: ${FIXER_AGENT}", "Title: <3-5 everyday words>", and a "Root cause:" line. Do not run the release script; the build manager tests and releases it.`,
            '5. Do not message Noam and do not stop other agents; they keep working. When your change is saved, close this terminal (termfleet-team close self).',
        ].join('\n');
    }
    // Run from the notify lane, so starting an agent never holds up the checks.
    async launchFixer() {
        // An owner given its time and still no fix: the fixer starts now.
        for (const held of this.db.prepare("SELECT * FROM fixers WHERE status='held' AND created_at<?").all(new Date(Date.now() - OWNER_GRACE_MS).toISOString())) {
            this.db.prepare("UPDATE fixers SET status='queued' WHERE id=? AND status='held'").run(held.id);
            this.showFixer(held.project);
        }
        const fixer = this.db.prepare("SELECT * FROM fixers WHERE status='queued' ORDER BY id LIMIT 1").get();
        if (!fixer) return false;
        const project = this.projects.get(fixer.project);
        const setting = this.fixerSetting(fixer.project);
        if (!project || !setting) { this.db.prepare("UPDATE fixers SET status='skipped',ended_at=? WHERE id=?").run(now(), fixer.id); return true; }
        const dir = path.join(this.stateDir, fixer.project, 'fixers');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const task = path.join(dir, `${fixer.id}.md`);
        fs.writeFileSync(task, this.fixerTask(fixer, project), { mode: 0o600 });
        const title = `Release fix ${short(fixer.culprit)}`;
        let result, output = '';
        const panes = new Set();
        for (const start of setting.starts) {
            result = await runQuiet(start.map(arg => arg.replace('{repo}', project.repo).replace('{title}', title).replace('{task}', task)), project.repo, FIXER_START_MS);
            output = `${output}\n${result.output.trim()}`.trim();
            for (const match of result.output.matchAll(/"childPaneId":"([^"]+)"/g)) panes.add(match[1]);
            if (result.ok) break;
        }
        // A terminal that only waits for Noam's approval keeps its place; any other refused start leaves nothing open.
        const waiting = !result.ok && panes.size > 0 && /waiting for Noam/i.test(output);
        let open = [...panes];
        if (!result.ok && !waiting) { await this.closePanes(setting, open); open = []; }
        else if (waiting) { const keep = open.pop(); await this.closePanes(setting, open); open = [keep]; }
        this.db.prepare('UPDATE fixers SET status=?,output=?,panes=? WHERE id=?')
            .run(result.ok ? 'started' : waiting ? 'waiting' : 'failed', output.slice(-1000), JSON.stringify(open), fixer.id);
        if (!result.ok && !waiting) {
            this.db.prepare('DELETE FROM working WHERE project=? AND agent=?').run(fixer.project, FIXER_AGENT);
            // S2.108: a failed fixer whose terminal never began must have its unstarted terminal closed immediately.
            if (open.length) this.closePanes(setting, open).catch(() => {});
        }
        if (waiting) {
            this.db.prepare('UPDATE working SET title=? WHERE project=? AND agent=?').run('Waiting for your approval to start', fixer.project, FIXER_AGENT);
            // Never a terminal silently waiting for approval: the watcher hears of it at once.
            this.event(fixer.job, 'fixer-waiting', `Build manager: the release fixer for ${fixer.project} (change ${short(fixer.culprit)}) opened a terminal that waits for Noam's approval before it starts. Details: /builds in Watchpost.`);
        }
        return true;
    }
    async closePanes(setting, panes) {
        if (!setting?.close) return;
        for (const pane of panes) await runQuiet(setting.close.map(arg => arg.replace('{pane}', pane)), this.stateDir, 30000);
    }
    // Ends open fixers; terminals of waiting or failed unstarted fixers are closed so stale terminals never accumulate (S2.108).
    endFixers(projectId, status) {
        const toClose = this.db.prepare("SELECT panes FROM fixers WHERE project=? AND status IN ('waiting','failed') AND panes IS NOT NULL AND panes != '[]'").all(projectId)
            .flatMap(row => { try { return JSON.parse(row.panes); } catch { return []; } });
        const ended = this.db.prepare("UPDATE fixers SET status=?,ended_at=?,panes='[]' WHERE project=? AND status IN ('held','queued','started','waiting')").run(status, now(), projectId).changes;
        this.db.prepare("UPDATE fixers SET panes='[]' WHERE project=? AND status='failed' AND panes IS NOT NULL AND panes != '[]'").run(projectId);
        if (toClose.length) this.closePanes(this.fixerSetting(projectId), toClose).catch(() => {});
        return ended;
    }
    // The release is moving again: the fixer's work is done, whoever fixed it.
    resolveFixers(projectId) {
        const ended = this.endFixers(projectId, 'resolved');
        if (ended) this.db.prepare('DELETE FROM working WHERE project=? AND agent=?').run(projectId, FIXER_AGENT);
        return ended;
    }
    fixers(id) { return this.db.prepare('SELECT * FROM fixers WHERE project=? ORDER BY id DESC LIMIT 20').all(id); }

    scheduleBisect(target, blame) {
        // One search at a time per failed run: judging it again never queues a second one beside a waiting one.
        if (this.db.prepare(`SELECT 1 FROM jobs WHERE kind='bisect' AND target=? AND status IN ${ACTIVE}`).get(target.id)) return;
        const unknown = blame.suspects.slice(0, -1);
        const sha = unknown[Math.floor((unknown.length - 1) / 2)];
        const spec = this.job(target.id).spec;
        this.db.prepare("INSERT INTO jobs(project,sha,policy,status,created_at,attempt,kind,target,spec,subject) VALUES(?,?,?,'queued',?,?,'bisect',?,?,?)")
            .run(target.project, sha, target.policy, now(), this.nextAttempt(target.project, sha, target.policy), target.id, spec, `Finding what broke build ${target.id}`);
    }

    // After a bisect step: either the breaking change is known now, or the next middle change is tested.
    reblame(targetId) {
        const target = this.job(targetId);
        const project = this.projects.get(target?.project);
        if (!target || target.status !== 'failed' || !target.spec || project?.policy !== target.policy) return;
        const { phase, names } = JSON.parse(target.spec);
        const groups = this.splitBlame(target, project, phase, names);
        if (groups) {
            this.db.prepare('UPDATE jobs SET attribution=? WHERE id=?').run(this.splitText(groups), targetId);
            this.announceSplit(this.job(targetId), project, groups, target.error, false);
            return this.actOnSplit(target, groups);
        }
        const blame = this.blame(target, project, phase, names);
        this.db.prepare('UPDATE jobs SET attribution=? WHERE id=?').run(blame.text, targetId);
        if (blame.suspects) this.scheduleBisect(target, blame);
        else if (blame.culprit) { this.announce(target, project, blame, target.error, 'found'); this.handOff(this.job(targetId), blame); }
    }

    // A failed change whose failing checks have since passed on a newer change that contains it is fixed: it leaves
    // "Stuck" by itself, the hunt for who broke it stops, and its agent is told once (Noam 10.11: "I want passing
    // tests that failed be cleared automatically without another agent needing to do that").
    sweepFixed(projectId) {
        const project = this.projects.get(projectId);
        if (!project) return [];
        const cleared = [];
        for (const job of this.db.prepare("SELECT * FROM jobs WHERE project=? AND kind='change' AND status='failed' AND spec IS NOT NULL ORDER BY id").all(projectId)) {
            let spec;
            try { spec = JSON.parse(job.spec); } catch { continue; }
            if (!spec?.phase || !Array.isArray(spec.names) || !spec.names.length) continue;
            // Per check: the tests it failed on in its last attempt. A newer run clears a check when it passed it, or
            // when it failed it only on other tests (one check runs a whole suite: Noam 11.11 "if anything is cleared
            // it must be updated in watchpost! always"). A run that names no failing tests clears nothing.
            const lastTests = (id, name) => {
                const row = this.db.prepare('SELECT result,detail FROM phases WHERE job=? AND phase=? AND name=? ORDER BY attempt DESC, id DESC LIMIT 1').get(id, spec.phase, name);
                if (!row) return null;
                let tests = [];
                try { tests = JSON.parse(row.detail || '[]'); } catch { tests = []; }
                return { passed: row.result === 'passed', tests };
            };
            const broken = new Map(spec.names.map(name => [name, lastTests(job.id, name)?.tests || []]));
            const clears = id => spec.names.every(name => {
                const later = lastTests(id, name);
                if (!later) return false;
                if (later.passed) return true;
                const mine = broken.get(name);
                return mine.length > 0 && later.tests.length > 0 && !later.tests.some(test => mine.includes(test));
            });
            const passers = this.db.prepare("SELECT id, sha FROM jobs WHERE project=? AND sha<>? AND kind='change' AND id>? ORDER BY id").all(projectId, job.sha, job.id)
                .filter(candidate => clears(candidate.id));
            const fixer = passers.find(passer => { try { return ancestor(project.repo, job.sha, passer.sha); } catch { return false; } });
            if (!fixer) continue;
            this.db.transaction(() => {
                this.db.prepare("UPDATE jobs SET status='fixed',attribution=?,finished_at=COALESCE(finished_at,?) WHERE id=? AND status='failed'")
                    .run(`fixed later: ${fixer.sha} passed the same ${spec.phase} checks`, now(), job.id);
                this.db.prepare("UPDATE jobs SET status='superseded',finished_at=? WHERE kind='bisect' AND target=? AND status IN ('queued','pending')").run(now(), job.id);
            }).immediate();
            this.tell(job, 'fixed', `Build manager: the checks that failed for your change ${short(job.sha)} in ${job.project} pass now, in the newer change ${short(fixer.sha)}. Nothing to do; it is no longer stuck. Details: /builds in Watchpost.`);
            cleared.push(job.id);
        }
        return cleared;
    }

    finish(id, status, error = '', attribution = 'candidate only') {
        this.db.prepare('UPDATE jobs SET status=?,error=?,attribution=?,finished_at=? WHERE id=?').run(status, error, attribution, now(), id);
    }
    // A build that could not be judged at all (bad copy, changed policy, stopped worker) still tells its terminal.
    problem(job, status, error) {
        this.finish(job.id, status, error);
        return this.notifyProblem(job, status, error);
    }
    // "Busy, try later" from the project's own script: it fails fast with the reason (BUSY_REQUEUES = 0: only the
    // factory retries). Nobody is blamed, and a newer change already on its way needs no word.
    busy(job, project, error) {
        this.finish(job.id, 'interrupted', error);
        if (job.kind === 'bisect') return this.reblame(job.target);
        const newer = this.db.prepare(`SELECT id FROM jobs WHERE project=? AND kind='change' AND id>? AND status IN ${ACTIVE} LIMIT 1`).get(job.project, job.id);
        if (newer) return;
        if (project?.policy === job.policy && job.attempt <= BUSY_REQUEUES) this.requeue(job); // never, with 0
        else this.tell(job, 'result', `Build manager: ${job.project} ${short(job.sha)} is waiting: the project was busy (${error}). The build manager does not try again by itself (only the factory retries); retry it on /builds when the project is free. Nothing is wrong with the change. Details: /builds in Watchpost.`);
    }
    notifyProblem(job, status, error) {
        if (job.kind === 'change') this.tell(job, 'result', `Build manager: ${job.project} ${short(job.sha)} was not checked (${status}). ${error}. Details: /builds in Watchpost.`);
    }
    requirePolicy(project, job) {
        if (!project || project.policy !== job.policy) throw new PolicyChanged('Check policy changed; submit again under current policy');
    }
    // A job made under older check settings. A watched project's newest change is submitted again under the new
    // settings by itself, so the old job is replaced, not failed (a failed one looked stuck on the board).
    stop(job, project, error) {
        if (error instanceof Busy) return this.busy(this.job(job.id), project, error.message);
        if (error instanceof PolicyChanged && project?.watch === true) return this.finish(job.id, 'superseded', 'The check settings changed; the newest change is checked again under the new ones');
        return this.problem(job, error instanceof Interrupted ? 'interrupted' : 'failed', error.message);
    }

    // ---- the two lanes ----------------------------------------------------------------------------------------

    async quickStep() {
        const job = this.db.prepare("SELECT * FROM jobs WHERE status='pending' ORDER BY id LIMIT 1").get();
        if (!job) return false;
        this.db.prepare("UPDATE jobs SET status='checking',phase='snapshot' WHERE id=?").run(job.id);
        const project = this.projects.get(job.project);
        try {
            this.requirePolicy(project, job);
            const snapshot = this.snapshot(job, project);
            const failed = await this.checks(job, project, 'quick', this.selectQuick(project, job), snapshot, 'quick');
            if (failed.length) { this.fail(job, project, 'quick', failed); return true; }
            this.db.transaction(() => {
                this.db.prepare("UPDATE jobs SET status='queued',phase='waiting for complete checks' WHERE id=?").run(job.id);
                this.db.prepare("UPDATE jobs SET status='superseded',finished_at=? WHERE project=? AND status='queued' AND kind='change' AND id<>?").run(now(), job.project, job.id);
            }).immediate();
            this.sweepFixed(job.project);
        } catch (error) {
            this.stop(job, project, error);
        }
        return true;
    }

    // Which job the full lane runs next. While the release is green, real changes first: finding an old culprit
    // never delays a release. While it is red (the last complete run of a change failed), changes and culprit
    // searches take turns; otherwise steady saving starved every search for hours and nobody was told "your change
    // broke it" (10.11: release red ~3 h, bisects 60, 63, 72, 79, 81, 82 never ran).
    nextFull() {
        const change = this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND kind='change' ORDER BY id LIMIT 1").get();
        const bisect = this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND kind='bisect' ORDER BY id LIMIT 1").get();
        if (!change || !bisect) return change || bisect;
        const ranFull = "EXISTS (SELECT 1 FROM phases p WHERE p.job=jobs.id AND p.phase='full')";
        const lastChange = this.db.prepare(`SELECT status FROM jobs WHERE project=? AND kind='change' AND finished_at IS NOT NULL AND ${ranFull} ORDER BY finished_at DESC, id DESC LIMIT 1`).get(bisect.project);
        const red = lastChange && ['failed', 'fixed'].includes(lastChange.status);
        const lastRun = this.db.prepare(`SELECT kind FROM jobs WHERE project=? AND finished_at IS NOT NULL AND (kind='bisect' OR ${ranFull}) ORDER BY finished_at DESC, id DESC LIMIT 1`).get(bisect.project);
        return red && lastRun?.kind !== 'bisect' ? bisect : change;
    }

    async fullStep() {
        const job = this.nextFull();
        if (!job) return false;
        this.db.prepare("UPDATE jobs SET status='building' WHERE id=?").run(job.id);
        const project = this.projects.get(job.project);
        try {
            this.requirePolicy(project, job);
            if (job.kind === 'bisect') {
                const { phase, names } = JSON.parse(job.spec);
                const snapshot = this.snapshot(job, project);
                const failed = await this.checks(job, project, phase, project[phase].filter(check => names.includes(check.name)), snapshot, 'full');
                this.finish(job.id, failed.length ? 'failed' : 'passed', failed.map(f => `${f.name} (${f.result})`).join('; '), `helper run for build ${job.target}`);
                this.reblame(job.target);
            } else {
                const failed = await this.checks(job, project, 'full', project.full, job.snapshot, 'full');
                if (failed.length) this.fail(job, project, 'full', failed);
                else { this.sweepFixed(job.project); await this.promote(job, project); }
            }
        } catch (error) {
            this.stop(job, project, error);
        }
        this.prune(job.project);
        return true;
    }

    needsDeploy(project, live, job) {
        const from = live?.deployedSha;
        if (!project.restartWhen || !from || !ancestor(project.repo, from, job.sha)) return true;
        return git(project.repo, 'diff', '--no-renames', '--name-only', from, job.sha).split('\n').some(file =>
            project.restartWhen.some(prefix => file.startsWith(prefix)) && !(project.restartUnless || []).some(prefix => file.startsWith(prefix)));
    }

    // A version that passed the complete checks goes live even when newer changes are already waiting:
    // otherwise steady saving would mean nothing ever goes live.
    async promote(job, project) {
        if (isReviewOnly({ project: project.id, repo: project.repo })) {
            return this.finish(job.id, 'failed', MANUAL_REVIEW);
        }
        const latest = this.latestSha(job.project);
        if (job.sha !== latest && !ancestor(project.repo, job.sha, latest)) return this.finish(job.id, 'superseded', 'The saved history was rewritten');
        const live = this.live(job.project);
        if (live && live.sha !== job.sha && ancestor(project.repo, job.sha, live.sha)) return this.finish(job.id, 'superseded', 'A newer version is already live');
        if (project.releaseOnlyWithApproval === true && !this.takeApproval(job)) {
            return this.finish(job.id, 'failed', 'Checks passed, not released: this project goes live only through an approved task (watchpost-factory)', 'all checks passed; no approval to release');
        }
        let deployed = false;
        if (project.deploy?.length && this.needsDeploy(project, live, job)) {
            this.db.prepare("UPDATE jobs SET status='deploying',phase='going live' WHERE id=?").run(job.id);
            for (const step of project.deploy) {
                const outcome = await this.command(job, 'deploy', step, 1, job.snapshot, 'full', true);
                if (outcome.result === 'lock_busy') throw new Interrupted('Another build worker still holds this lane');
                // The project's own script refused for now and restarted nothing, so trying again is safe.
                if (outcome.result === 'busy') throw new Busy(`${step.name}: the project was busy; it is not live yet, trying again later`);
                if (outcome.result !== 'passed') {
                    const error = `going live failed: ${step.name} (${outcome.result}${outcome.detail.length ? `: ${outcome.detail.slice(0, 8).join(', ')}` : ''})`;
                    this.finish(job.id, 'failed', error, 'all checks passed; the release step itself failed');
                    this.tell(job, 'result', `Build manager: ${job.project} ${short(job.sha)} passed every check but did not go live. ${error}. Details: /builds in Watchpost.`);
                    return;
                }
            }
            deployed = true;
        }
        this.db.transaction(() => {
            const receipt = { mode: project.mode, sha: job.sha, policy: job.policy, snapshot: job.snapshot, job: job.id, at: now(),
                deployed, deployedSha: deployed || !project.deploy?.length ? job.sha : live?.deployedSha || null };
            const target = path.join(this.stateDir, job.project, 'live.json');
            fs.writeFileSync(`${target}.tmp`, JSON.stringify(receipt, null, 2), { mode: 0o600 });
            const fd = fs.openSync(`${target}.tmp`, 'r');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            fs.renameSync(`${target}.tmp`, target);
            const directory = fs.openSync(path.dirname(target), 'r');
            try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
            this.db.prepare('UPDATE jobs SET deployed=? WHERE id=?').run(deployed ? 1 : 0, job.id);
            this.finish(job.id, 'passed');
        }).immediate();
        this.resolveFixers(job.project);
        try { await this.markBuilt(job, project, live?.sha); } catch (error) { console.error('[Build manager] plan marks:', error.message); }
        try { await this.afterLive(job, project); } catch (error) { console.error('[Build manager] after-live checks:', error.message); }
    }

    // Checks on the version that just went live (setting "after" in the project's entry; Desk plan 16.6). They never
    // block or undo a release: the release stays live, and a failure goes to the owner and the watcher like any other.
    async afterLive(job, project) {
        if (!project.after?.length) return [];
        const failed = [];
        for (const check of project.after) {
            const outcome = await this.command(job, 'after', check, 1, job.snapshot, 'full', check.host === true);
            if (!['passed', 'busy', 'lock_busy'].includes(outcome.result)) failed.push({ name: check.name, result: outcome.result, detail: outcome.detail });
        }
        if (failed.length) this.announceAfter(job, project, failed);
        return failed;
    }

    // Who broke an after-live check, per failing test, from the after-live results of earlier live versions (build
    // watcher 12.11, job 457: the same tests had failed on every live version since job 310 because the check ran
    // without a link the Desk needs, yet the newest change's agent was told). Never defaults to the newest change.
    afterBlame(job, project, check) {
        const rows = this.db.prepare(`SELECT p.result, p.detail, j.sha FROM phases p JOIN jobs j ON j.id=p.job
            WHERE j.project=? AND j.id<? AND p.phase='after' AND p.name=? ORDER BY p.id DESC`).all(job.project, job.id, check.name);
        const seen = new Set();
        const earlier = rows.filter(row => !seen.has(row.sha) && seen.add(row.sha));
        const state = (row, test) => {
            if (['busy', 'lock_busy'].includes(row.result)) return 'unknown';
            if (row.result === 'passed') return 'pass';
            let detail = [];
            try { detail = JSON.parse(row.detail); } catch { /* no names */ }
            return !test || !detail.length || detail.includes(test) ? 'fail' : 'pass';
        };
        const groups = new Map();
        for (const test of check.detail.length ? check.detail : [null]) {
            let firstRed = job.sha, good = null, compared = false;
            for (const row of earlier) {
                const verdict = state(row, test);
                if (verdict === 'unknown') continue;
                compared = true;
                if (verdict === 'pass') { good = row.sha; break; }
                firstRed = row.sha;
            }
            let group;
            if (!compared) group = { key: 'unknown', owner: 'unknown', why: 'no earlier live version ran this check' };
            else if (!good) group = { key: 'environment', owner: 'environment', why: 'it fails on every earlier live version too' };
            else {
                const suspects = git(project.repo, 'rev-list', '--first-parent', `${good}..${firstRed}`).split('\n').filter(Boolean);
                group = suspects.length === 1 ? { key: firstRed, culprit: firstRed }
                    : { key: 'unknown', owner: 'unknown', why: `it went red in one of ${suspects.length} changes released together` };
            }
            if (!groups.has(group.key)) groups.set(group.key, { ...group, tests: [] });
            if (test) groups.get(group.key).tests.push(test);
        }
        return [...groups.values()];
    }

    announceAfter(job, project, failed) {
        const groups = new Map();
        for (const check of failed) {
            for (const g of this.afterBlame(job, project, check)) {
                if (!groups.has(g.key)) groups.set(g.key, { ...g, tests: [], checks: [] });
                groups.get(g.key).tests.push(...g.tests);
                groups.get(g.key).checks.push(`${check.name} (${check.result})`);
            }
        }
        const live = `The release stays live; nothing was undone.`;
        const list = g => `${g.checks.join('; ')}${g.tests.length ? `: ${g.tests.slice(0, 8).join(', ')}${g.tests.length > 8 ? ` +${g.tests.length - 8} more` : ''}` : ''}`;
        for (const g of groups.values()) {
            if (g.culprit === job.sha) {
                this.tell(job, 'after', `Build manager: your change ${short(job.sha)} "${job.subject}" is live in ${job.project}, but an after-live check failed because of it: ${list(g)}. ${live} Fix it and save again. Details: /builds in Watchpost.`);
            } else if (g.culprit) {
                const culpritJob = this.latestChange(job.project, g.culprit, job.policy);
                const owner = culpritJob ? this.ownerName(culpritJob) : '';
                const subject = culpritJob?.subject || git(project.repo, 'log', '-1', '--format=%s', g.culprit).slice(0, 120);
                this.event(job.id, `after:${short(g.culprit)}`, `Build manager: ${job.project} ${short(job.sha)} is live; an after-live check is red since ${short(g.culprit)} "${subject}"${owner ? ` (${owner})` : ''}, not because of this change: ${list(g)}. ${live}`,
                    { culprit: g.culprit, tests: g.tests });
                const address = culpritJob ? this.address(culpritJob) : owner ? `agent:${owner}` : '';
                const kind = `after-culprit:${short(g.culprit)}`;
                const told = (culpritJob && this.db.prepare("SELECT 1 FROM outbox WHERE job=? AND kind='after'").get(culpritJob.id)) ||
                    this.db.prepare('SELECT 1 FROM outbox WHERE terminal=? AND kind=?').get(address, kind);
                if (address && !told) {
                    this.post(job.id, address, kind, `Build manager: your change ${short(g.culprit)} "${subject}" broke an after-live check in ${job.project}: ${list(g)}. It is red on every live version since. ${live} Fix it and save again. Details: /builds in Watchpost.`);
                }
            } else {
                // Nobody's change: the build watcher sees the event; no agent is told.
                this.event(job.id, `after:${g.key}`, `Build manager: ${job.project} ${short(job.sha)} is live; an after-live check is red, and not because of this change (${g.why}): ${list(g)}. ${live} Owner: ${g.owner}.`,
                    { owner: g.owner, tests: g.tests });
            }
        }
    }

    // The plan follows the releases by itself (Desk promise P-0145, Noam 10.11: "prefer you tell the watchpost agent
    // to build that"): when a version goes live, every item its changes mark "Built: X.Y" moves to built through the
    // project's own door, with the commit and the release time as the reason. Settings: view.json, planBuilt.
    planSetting(id) {
        let setting;
        try { setting = JSON.parse(fs.readFileSync(path.join(this.stateDir, 'view.json'), 'utf8')).projects?.[id]?.planBuilt; } catch { return null; }
        const argv = value => Array.isArray(value) && value.length > 0 && value.every(x => typeof x === 'string' && !x.includes('\0'));
        if (!setting || !argv(setting.built) || (setting.refresh !== undefined && !argv(setting.refresh))) return null;
        return setting;
    }
    async markBuilt(job, project, previousSha) {
        const setting = this.planSetting(job.project);
        if (!setting) return [];
        const range = previousSha && previousSha !== job.sha && ancestor(project.repo, previousSha, job.sha) ? [`${previousSha}..${job.sha}`] : ['-1', job.sha];
        const wanted = [];
        // Oldest change first, so each item's reason names the first change that finished it.
        for (const entry of git(project.repo, 'log', '--reverse', '--format=%H%x00%B%x1e', ...range).split('\x1e')) {
            const [sha, body] = entry.trim().split('\0');
            if (sha) for (const item of builtItems(body)) if (!wanted.some(w => w.item === item)) wanted.push({ item, sha });
        }
        const moved = [];
        for (const { item, sha } of wanted) {
            if (this.db.prepare("SELECT 1 FROM plan_marks WHERE project=? AND item=? AND result='moved'").get(job.project, item)) continue;
            const why = `Live since ${now()}: change ${short(sha)} says "Built: ${item}" and went live in release check run ${job.id} (Watchpost build manager)`;
            const result = await runQuiet(setting.built.map(arg => arg.replace('{item}', item).replace('{why}', why)), project.repo);
            this.db.prepare('INSERT INTO plan_marks(project,item,sha,job,result,detail,at) VALUES(?,?,?,?,?,?,?)')
                .run(job.project, item, sha, job.id, result.ok ? 'moved' : 'failed', result.output.trim().slice(-500), now());
            if (result.ok) moved.push(item);
        }
        if (moved.length && setting.refresh) await runQuiet(setting.refresh, project.repo);
        return moved;
    }
    planMarks(id) { return this.db.prepare('SELECT * FROM plan_marks WHERE project=? ORDER BY id DESC LIMIT 50').all(id); }

    // Serial stepping (tests, --drain). The worker runs both lanes side by side.
    async tick() { return (await this.quickStep()) || (await this.fullStep()); }

    recover() {
        // Caller must hold worker.lock and first wait until orphaned phases release the lane locks.
        for (const job of this.db.prepare("SELECT * FROM jobs WHERE status IN ('checking','building','deploying')").all()) {
            const receipt = this.live(job.project);
            const project = this.projects.get(job.project);
            let reconciled = false;
            if (receipt?.job === job.id && receipt.sha === job.sha && receipt.policy === job.policy && project?.policy === job.policy) {
                try {
                    this.verifySnapshot(job.snapshot);
                    reconciled = project.full.every(check => this.db.prepare("SELECT result FROM phases WHERE job=? AND phase='full' AND name=? ORDER BY attempt DESC LIMIT 1")
                        .get(job.id, check.name)?.result === 'passed');
                } catch { /* Preserve uncertain evidence; never replay a promotion. */ }
            }
            if (reconciled) { this.finish(job.id, 'passed'); continue; }
            if (job.status === 'deploying') {
                // Going live is the one step that is never repeated without a person asking.
                this.problem(job, 'interrupted', 'Stopped while going live; check the app, then retry this build');
                continue;
            }
            // Checks run on a private copy, so running them again is safe. Waiting for a person here left the
            // newest change stuck after every restart of the machine.
            this.finish(job.id, 'interrupted', 'Worker stopped during checks; started again automatically');
            if (job.kind === 'bisect') { this.reblame(job.target); continue; }
            const newer = this.db.prepare(`SELECT id FROM jobs WHERE project=? AND kind='change' AND id>? AND status IN ${ACTIVE} LIMIT 1`).get(job.project, job.id);
            if (!newer && project?.policy === job.policy && job.attempt < 3) this.requeue(job);
            else if (!newer) this.tell(job, 'result', `Build manager: ${job.project} ${short(job.sha)} was interrupted three times and is not being tried again. Details: /builds in Watchpost.`);
        }
        // Failures fixed while no worker ran (or before this rule existed) are cleared too.
        for (const id of this.projects.keys()) this.sweepFixed(id);
    }

    // ---- telling the terminal ---------------------------------------------------------------------------------

    // Push is best effort (TermFleet may refuse a background sender). The message stays in the inbox either way,
    // where the terminal's own hook, or a person, reads it.
    async notify() {
        this.alertUntold();
        if (await this.launchFixer()) return;
        const notice = this.db.prepare("SELECT * FROM outbox WHERE status='pending' AND attempts<3 AND read_at IS NULL ORDER BY id LIMIT 1").get();
        if (!notice) return;
        const target = this.pushTo(notice.terminal);
        if (!target) { this.db.prepare("UPDATE outbox SET status='inbox' WHERE id=?").run(notice.id); return; }
        const result = await new Promise(resolve => {
            let diagnostic = '';
            const child = spawn(this.notifier[0], [...this.notifier.slice(1), target, '--observe', notice.message], { stdio: ['ignore', 'ignore', 'pipe'] });
            child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(0, 600); });
            const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
            child.once('error', error => { clearTimeout(timeout); resolve(error.message); });
            child.once('close', code => { clearTimeout(timeout); resolve(code === 0 ? '' : diagnostic.trim() || `exit ${code}`); });
        });
        this.db.prepare('UPDATE outbox SET status=?,attempts=attempts+1,error=? WHERE id=?')
            .run(result ? (notice.attempts >= 2 ? 'failed' : 'pending') : 'accepted', result, notice.id);
    }

    inbox(terminal, { ack = false } = {}) {
        if (typeof terminal !== 'string' || !terminalPattern.test(terminal)) throw new Error('A valid terminal is required');
        return this.db.transaction(() => {
            const messages = this.db.prepare('SELECT id,job,kind,message,created_at FROM outbox WHERE terminal=? AND read_at IS NULL ORDER BY id').all(terminal);
            if (ack && messages.length) this.db.prepare('UPDATE outbox SET read_at=? WHERE terminal=? AND read_at IS NULL AND id<=?').run(now(), terminal, messages.at(-1).id);
            return messages;
        }).immediate();
    }

    // An agent without a terminal (a Claude app session, a Codex run) reads its messages by its own name.
    agentInbox(agent, { ack = false } = {}) {
        if (!label(agent, 80) || !String(agent).trim()) throw new Error('A plain agent name (up to 80 characters) is required');
        const address = `agent:${agent.trim()}`;
        return this.db.transaction(() => {
            this.db.prepare('UPDATE agents SET seen_at=? WHERE name=?').run(now(), agent.trim());
            const messages = this.db.prepare('SELECT id,job,kind,message,created_at FROM outbox WHERE terminal=? AND read_at IS NULL ORDER BY id').all(address);
            if (ack && messages.length) this.db.prepare('UPDATE outbox SET read_at=? WHERE terminal=? AND read_at IS NULL AND id<=?').run(now(), address, messages.at(-1).id);
            return messages;
        }).immediate();
    }

    // What the build watcher waits on: every failed, blocked, stopped or untold run, with its owner, where that owner
    // runs, who was told, the failing tests and the full logs.
    // The owner of a failure is the agent of the change that broke it, not of the newest change it happened to stop
    // (12.11, run 254: blocked by an earlier change, yet the newest change's agent was named). While the manager is
    // still narrowing it down, nobody is named yet.
    culpritOf(job) { return (/^broken earlier by ([0-9a-f]{40})/.exec(job.attribution || '') || [])[1] || null; }
    failureOwner(job) {
        if (/^one of \d+ changes/.test(job.attribution || '')) return 'unknown, searching';
        if (/^several changes broke it/.test(job.attribution || '')) return 'several (one blame event each)';
        const culprit = this.culpritOf(job);
        if (!culprit) return this.ownerName(job);
        return this.ownerName(this.latestChange(job.project, culprit, job.policy) || { project: job.project, sha: culprit, agent: '' });
    }
    events({ after = 0, limit = 50 } = {}) {
        return this.db.prepare('SELECT * FROM events WHERE id>? ORDER BY id LIMIT ?').all(after, limit).map(row => {
            const job = this.job(row.job) || {};
            let detail = null;
            try { detail = row.detail ? JSON.parse(row.detail) : null; } catch { /* plain event */ }
            const blamed = detail?.culprit ? this.latestChange(job.project, detail.culprit, job.policy) || { project: job.project, sha: detail.culprit, agent: '' } : null;
            const owner = detail?.owner || (blamed ? this.ownerName(blamed) : job.id ? this.failureOwner(job) : '');
            const where = this.whereIs(owner);
            // A Claude app session has no push: the build watcher forwards the event to it.
            const via = to => this.whereIs(to)?.kind === 'claude-app' ? 'watcher' : null;
            const failed = this.db.prepare("SELECT name,log,detail FROM phases WHERE job=? AND result<>'passed' ORDER BY id").all(row.job);
            return { id: row.id, at: row.created_at, kind: row.kind, message: row.message, job: row.job, project: job.project, sha: job.sha,
                subject: job.subject, status: job.status, error: job.error, attribution: job.attribution, terminal: job.terminal || '', owner,
                changeOwner: job.id ? this.ownerName(job) : '', culprit: detail?.culprit || (job.id ? this.culpritOf(job) : null),
                where: where ? { kind: where.kind, address: where.address } : null,
                told: this.db.prepare('SELECT terminal,status FROM outbox WHERE job=? ORDER BY id').all(row.job)
                    .map(n => { const to = n.terminal.startsWith('agent:') ? n.terminal.slice(6) : n.terminal;
                        return { to, status: n.status === 'inbox' && via(to) ? 'watcher' : n.status }; }),
                tests: detail?.tests || [...new Set(failed.flatMap(p => { try { return JSON.parse(p.detail); } catch { return []; } }))].slice(0, 30),
                logs: failed.map(p => p.log).filter(Boolean) };
        });
    }
    lastEvent() { return this.db.prepare('SELECT MAX(id) AS id FROM events').get().id || 0; }

    // A failure that told nobody (no terminal, no agent named) for UNTOLD_ALERT_MS: one alert event and one log line.
    alertUntold() {
        const old = new Date(Date.now() - UNTOLD_ALERT_MS).toISOString();
        const day = new Date(Date.now() - 24 * 3600e3).toISOString();
        const untold = this.db.prepare(`SELECT * FROM jobs j WHERE kind='change' AND status='failed' AND finished_at<? AND finished_at>?
            AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.job=j.id) AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job=j.id AND e.kind='nobody-told')`).all(old, day);
        for (const job of untold) {
            const minutes = Math.round((Date.now() - Date.parse(job.finished_at)) / 60000);
            // Judged before anyone could be told (older manager code): its owner is told now, late.
            if (this.address(job)) {
                this.tell(job, 'result', `Build manager: your change ${short(job.sha)} "${job.subject}" in ${job.project} failed ${minutes} min ago (told late). ${job.error}. Who broke it: ${job.attribution}. Details: /builds in Watchpost.`);
                continue;
            }
            const message = `Build manager: ${job.project} ${short(job.sha)} "${job.subject}" failed ${minutes} min ago and nobody was told: the change names no agent and came from no terminal. Details: /builds in Watchpost.`;
            this.event(job.id, 'nobody-told', message);
            console.error(`[Build manager] ${message}`);
        }
        return untold.length;
    }

    retryNotice(id) {
        const result = this.db.prepare("UPDATE outbox SET status='pending',attempts=0,error='' WHERE job=? AND status='failed'").run(id);
        if (!result.changes) throw new Error('No failed notification for this job');
        return { job: id, notification: 'pending' };
    }

    // Under systemd the worker gets a unit of its own: a restart of the dashboard (a page change, a new setting)
    // must never kill a release test that is running. On 10.11 three such restarts interrupted three Desk runs.
    workerCommand(env = process.env) {
        const worker = ['flock', '--no-fork', '--nonblock', path.join(this.stateDir, 'worker.lock'), process.execPath,
            path.join(__dirname, '../scripts/build-manager-worker.js'), this.stateDir, this.configPath];
        if (!env.INVOCATION_ID || env.WATCHPOST_BUILD_WORKER_INLINE === '1') return worker;
        return ['systemd-run', '--user', '--quiet', '--collect', '--unit=watchpost-build-worker', '--description=Watchpost build worker',
            `--setenv=PATH=${env.PATH || '/usr/local/bin:/usr/bin:/bin'}`, `--working-directory=${path.join(__dirname, '..')}`, ...worker];
    }
    start() {
        const launch = () => {
            const [command, ...args] = this.workerCommand();
            const child = spawn(command, args, { stdio: 'ignore' });
            child.on('error', error => console.error('[Build manager]', error.message));
            child.unref();
        };
        launch();
        this.timer = setInterval(launch, 10000);
        this.timer.unref();
    }
    close() { clearInterval(this.timer); this.db.close(); }
}

module.exports = { BuildManager, DEFAULT_STATE, sleep, builtItems };
