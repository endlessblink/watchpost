'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const Database = require('better-sqlite3');
const DEFAULT_STATE = path.join(os.homedir(), '.local/share/termfleet/watchpost-build-manager');
const shaPattern = /^[a-f0-9]{40}$/;
const terminalPattern = /^terminal-[a-z0-9-]{10,150}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function git(repo, ...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 30000,
        maxBuffer: 16 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
}
function ancestor(repo, older, newer) {
    try { git(repo, 'merge-base', '--is-ancestor', older, newer); return true; }
    catch (error) { if (error.status === 1) return false; throw error; }
}
function commandValid(command) {
    return command && typeof command.name === 'string' && /^[\w .-]{1,80}$/.test(command.name) &&
        Array.isArray(command.argv) && command.argv.length > 0 && command.argv.every(x => typeof x === 'string' && !x.includes('\0')) &&
        Number.isInteger(command.timeoutSeconds) && command.timeoutSeconds > 0 && command.timeoutSeconds <= 3600;
}

class BuildManager {
    constructor({ stateDir = DEFAULT_STATE, configPath = path.join(stateDir, 'projects.json') } = {}) {
        this.stateDir = path.resolve(stateDir);
        this.configPath = path.resolve(configPath);
        fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
        const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { projects: [] };
        this.projects = new Map();
        for (const project of config.projects) {
            if (!/^[a-z0-9-]{1,60}$/.test(project.id) || project.mode !== 'sandbox' ||
                !path.isAbsolute(project.repo) || !Array.isArray(project.quick) || !project.quick.length ||
                !Array.isArray(project.full) || !project.full.length ||
                ![...project.quick, ...project.full].every(commandValid) || this.projects.has(project.id)) {
                throw new Error('Invalid sandbox project configuration');
            }
            for (const checks of [project.quick, project.full]) {
                if (new Set(checks.map(check => check.name)).size !== checks.length) throw new Error('Check names must be unique within each phase');
            }
            project.repo = fs.realpathSync(project.repo);
            project.policy = digest(JSON.stringify(project));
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
        `);
    }

    submit({ project: id, sha, terminal = '' }) {
        const project = this.projects.get(id);
        if (!project || typeof sha !== 'string' || !shaPattern.test(sha) || typeof terminal !== 'string' || (terminal && !terminalPattern.test(terminal))) {
            throw new Error('A registered project, full commit SHA, and valid terminal are required');
        }
        if (git(project.repo, 'rev-parse', '--verify', `${sha}^{commit}`) !== sha) throw new Error('Unknown commit');
        return this.db.transaction(() => {
            const existing = this.db.prepare('SELECT * FROM jobs WHERE project=? AND sha=? AND policy=? ORDER BY attempt DESC LIMIT 1').get(id, sha, project.policy);
            if (existing) return existing;
            const stream = this.db.prepare('SELECT latest FROM streams WHERE project=?').get(id);
            let stale = false;
            if (stream && stream.latest !== sha) {
                stale = ancestor(project.repo, sha, stream.latest);
                if (!stale && !ancestor(project.repo, stream.latest, sha)) throw new Error('Unrelated history: reconcile with the registered stream first');
            }
            const status = stale ? 'superseded' : 'pending';
            const result = this.db.prepare('INSERT INTO jobs(project,sha,policy,terminal,status,created_at,finished_at) VALUES(?,?,?,?,?,?,?)')
                .run(id, sha, project.policy, terminal, status, new Date().toISOString(), stale ? new Date().toISOString() : null);
            if (!stale) this.db.prepare('INSERT INTO streams VALUES(?,?) ON CONFLICT(project) DO UPDATE SET latest=excluded.latest').run(id, sha);
            return this.job(Number(result.lastInsertRowid));
        }).immediate();
    }

    job(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
    retry(id) {
        return this.db.transaction(() => {
            const job = this.job(id);
            if (!job || !['failed', 'interrupted'].includes(job.status)) throw new Error('Only failed or interrupted jobs can be explicitly retried');
            const project = this.projects.get(job.project);
            const latest = this.db.prepare('SELECT latest FROM streams WHERE project=?').get(job.project)?.latest;
            const attempt = this.db.prepare('SELECT MAX(attempt) AS n FROM jobs WHERE project=? AND sha=? AND policy=?').get(job.project, job.sha, job.policy).n;
            if (latest !== job.sha || project?.policy !== job.policy || job.attempt !== attempt) throw new Error('Only the newest attempt of the current revision and policy can be retried');
            const result = this.db.prepare('INSERT INTO jobs(project,sha,policy,terminal,status,created_at,attempt) VALUES(?,?,?,?,?,?,?)')
                .run(job.project, job.sha, job.policy, job.terminal, 'pending', new Date().toISOString(), attempt + 1);
            return this.job(Number(result.lastInsertRowid));
        }).immediate();
    }
    live(id) {
        try { return JSON.parse(fs.readFileSync(path.join(this.stateDir, id, 'live.json'), 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }
    status() {
        return { mode: 'sandbox', projects: [...this.projects.values()].map(p => ({ id: p.id,
            latest: this.db.prepare('SELECT latest FROM streams WHERE project=?').get(p.id)?.latest || null, live: this.live(p.id) })),
        jobs: this.db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT 100').all().map(job => ({ ...job,
            flaky: JSON.parse(job.flaky), phases: this.db.prepare('SELECT * FROM phases WHERE job=? ORDER BY id').all(job.id),
            notification: this.db.prepare('SELECT status,attempts,error FROM notices WHERE job=?').get(job.id) || null })) };
    }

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

    async command(job, phase, command, attempt, snapshot) {
        const root = path.dirname(snapshot);
        const privateDir = path.join(root, 'private');
        fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
        const log = path.join(root, `${phase}-${digest(command.name).slice(0, 12)}-${attempt}.log`);
        const fd = fs.openSync(log, 'w', 0o600);
        const started = Date.now();
        const result = await new Promise(resolve => {
            // Independent watchdog survives worker death and bounds orphan lock ownership.
            const child = spawn('flock', ['--no-fork', '--nonblock', path.join(this.stateDir, 'phase.lock'),
                'timeout', '--kill-after=2s', `${command.timeoutSeconds}s`, ...command.argv], {
                cwd: snapshot, detached: true, stdio: ['ignore', fd, fd],
                env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: privateDir, TMPDIR: privateDir,
                    XDG_RUNTIME_DIR: privateDir, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1',
                    FD_DATA_DIR: privateDir, FD_WORK_FOLDER: privateDir, FD_DISABLE_NOTIFICATIONS: '1', CI: '1',
                    WATCHPOST_BUILD_SHA: job.sha, WATCHPOST_BUILD_PROJECT: job.project } });
            this.activeChild = child;
            child.once('error', () => resolve('spawn_error'));
            child.once('close', (code, signal) => resolve([124, 137].includes(code) ? 'timeout' : code === 0 ? 'passed' : `exit:${code ?? signal}`));
        });
        this.activeChild = null;
        fs.closeSync(fd);
        this.db.prepare('INSERT INTO phases(job,phase,name,attempt,result,seconds,log) VALUES(?,?,?,?,?,?,?)')
            .run(job.id, phase, command.name, attempt, result, (Date.now() - started) / 1000, log);
        return result;
    }

    selectQuick(project, job) {
        const parent = git(project.repo, 'rev-list', '--parents', '-n', '1', job.sha).split(' ')[1];
        if (!parent) return project.quick;
        const changed = git(project.repo, 'diff', '--no-renames', '--name-only', parent, job.sha).split('\n');
        const map = project.impact || [];
        if (!map.length || changed.some(file => !map.some(rule => file.startsWith(rule.prefix)))) return project.quick;
        const names = new Set(map.filter(rule => changed.some(file => file.startsWith(rule.prefix))).flatMap(rule => rule.checks));
        const selected = project.quick.filter(check => names.has(check.name));
        return selected.length ? selected : project.quick;
    }

    async checks(job, project, phase, snapshot) {
        const checks = phase === 'quick' ? this.selectQuick(project, job) : project.full;
        const failed = [];
        const flaky = JSON.parse(this.job(job.id).flaky);
        for (const check of checks) {
            this.db.prepare('UPDATE jobs SET phase=? WHERE id=?').run(`${phase}: ${check.name}`, job.id);
            let result = await this.command(job, phase, check, 1, snapshot);
            if (result !== 'passed' && check.retryAlone === true && result !== 'spawn_error') {
                result = await this.command(job, phase, check, 2, snapshot);
                if (result === 'passed') flaky.push(`${phase}: ${check.name}`);
            }
            if (result !== 'passed') failed.push(`${check.name} (${result})`);
        }
        this.db.prepare('UPDATE jobs SET flaky=? WHERE id=?').run(JSON.stringify(flaky), job.id);
        if (failed.length) throw new Error(`${phase} checks failed: ${failed.join('; ')}`);
        this.verifySnapshot(snapshot);
    }

    attributionFor(job, phase, project) {
        const parent = git(project.repo, 'rev-list', '--parents', '-n', '1', job.sha).split(' ')[1];
        if (!parent) return 'candidate only; no checked parent';
        const parentJob = this.db.prepare('SELECT * FROM jobs WHERE project=? AND sha=? AND policy=? ORDER BY attempt DESC LIMIT 1').get(job.project, parent, job.policy);
        if (!parentJob) return 'candidate only; parent was not checked';
        const checks = phase === 'quick' ? this.selectQuick(project, job) : project.full;
        const passed = checks.every(check => this.db.prepare('SELECT result FROM phases WHERE job=? AND phase=? AND name=? ORDER BY attempt DESC LIMIT 1')
            .get(parentJob.id, phase, check.name)?.result === 'passed');
        return passed ? `first failing change: ${job.sha}; parent ${parent} passed the same ${phase} checks` :
            `candidate only; parent ${parent} has no passing result for the same checks`;
    }

    finish(id, status, error = '', attribution = 'candidate only') {
        this.db.prepare('UPDATE jobs SET status=?,error=?,attribution=?,finished_at=? WHERE id=?')
            .run(status, error, attribution, new Date().toISOString(), id);
        const job = this.job(id);
        if (job.terminal && ['failed', 'interrupted'].includes(status)) {
            this.db.prepare('INSERT OR IGNORE INTO notices(job,terminal,message) VALUES(?,?,?)').run(id, job.terminal,
                `Watchpost build ${id}: ${job.project} ${job.sha} ${status}. ${error}. Attribution: ${attribution}. View /builds in Watchpost.`);
        }
    }

    async tick() {
        let job = this.db.prepare("SELECT * FROM jobs WHERE status='pending' ORDER BY id LIMIT 1").get();
        if (job) {
            this.db.prepare("UPDATE jobs SET status='checking',phase='snapshot' WHERE id=?").run(job.id);
            try {
                const project = this.projects.get(job.project);
                if (!project || project.policy !== job.policy) throw new Error('Check policy changed; submit again under current policy');
                const snapshot = this.snapshot(job, project);
                await this.checks(job, project, 'quick', snapshot);
                this.db.prepare("UPDATE jobs SET status='queued',phase='waiting for complete checks' WHERE id=?").run(job.id);
                this.db.prepare("UPDATE jobs SET status='superseded',finished_at=? WHERE project=? AND status='queued' AND id<>?")
                    .run(new Date().toISOString(), job.project, job.id);
            } catch (error) { this.finish(job.id, 'failed', error.message,
                error.message.startsWith('quick checks failed:') ? this.attributionFor(job, 'quick', this.projects.get(job.project)) : 'candidate only'); }
            return true;
        }
        job = this.db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY id LIMIT 1").get();
        if (!job) return false;
        this.db.prepare("UPDATE jobs SET status='building' WHERE id=?").run(job.id);
        try {
            const project = this.projects.get(job.project);
            if (!project || project.policy !== job.policy) throw new Error('Check policy changed; submit again under current policy');
            await this.checks(job, project, 'full', job.snapshot);
            this.db.transaction(() => {
                const newer = this.db.prepare("SELECT id FROM jobs WHERE project=? AND id>? AND status IN ('pending','checking','queued','building') LIMIT 1").get(job.project, job.id);
                if (newer) { this.finish(job.id, 'superseded'); return; }
                const receipt = { mode: 'sandbox', sha: job.sha, policy: job.policy, snapshot: job.snapshot, job: job.id, at: new Date().toISOString() };
                const target = path.join(this.stateDir, job.project, 'live.json');
                fs.writeFileSync(`${target}.tmp`, JSON.stringify(receipt, null, 2), { mode: 0o600 });
                const fd = fs.openSync(`${target}.tmp`, 'r');
                try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
                fs.renameSync(`${target}.tmp`, target);
                const directory = fs.openSync(path.dirname(target), 'r');
                try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
                this.finish(job.id, 'passed');
            }).immediate();
        } catch (error) { this.finish(job.id, 'failed', error.message,
            error.message.startsWith('full checks failed:') ? this.attributionFor(job, 'full', this.projects.get(job.project)) : 'candidate only'); }
        return true;
    }

    recover() {
        // Caller must hold worker.lock and first wait until orphaned phases release phase.lock.
        for (const job of this.db.prepare("SELECT * FROM jobs WHERE status IN ('checking','building')").all()) {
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
            this.finish(job.id, reconciled ? 'passed' : 'interrupted', reconciled ? '' : 'Worker stopped during checks or promotion; explicit retry required');
        }
    }

    async notify() {
        const notice = this.db.prepare("SELECT * FROM notices WHERE status='pending' AND attempts<3 ORDER BY id LIMIT 1").get();
        if (!notice) return;
        const result = await new Promise(resolve => {
            let diagnostic = '';
            const child = spawn('termfleet-team', ['send', notice.terminal, '--observe', notice.message], { stdio: ['ignore', 'ignore', 'pipe'] });
            child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(0, 600); });
            const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
            child.once('error', error => { clearTimeout(timeout); resolve(error.message); });
            child.once('close', code => { clearTimeout(timeout); resolve(code === 0 ? '' : diagnostic.trim() || `exit ${code}`); });
        });
        this.db.prepare('UPDATE notices SET status=?,attempts=attempts+1,error=? WHERE id=?')
            .run(result ? (notice.attempts >= 2 ? 'failed' : 'pending') : 'accepted', result, notice.id);
    }

    retryNotice(id) {
        const result = this.db.prepare("UPDATE notices SET status='pending',attempts=0,error='' WHERE job=? AND status='failed'").run(id);
        if (!result.changes) throw new Error('No failed notification for this job');
        return { job: id, notification: 'pending' };
    }

    start() {
        const launch = () => {
            const child = spawn('flock', ['--no-fork', '--nonblock', path.join(this.stateDir, 'worker.lock'), process.execPath,
                path.join(__dirname, '../scripts/build-manager-worker.js'), this.stateDir, this.configPath], { stdio: 'ignore' });
            child.on('error', error => console.error('[Build manager]', error.message));
            child.unref();
        };
        launch();
        this.timer = setInterval(launch, 10000);
        this.timer.unref();
    }
    close() { clearInterval(this.timer); this.db.close(); }
}

module.exports = { BuildManager, DEFAULT_STATE, sleep };
