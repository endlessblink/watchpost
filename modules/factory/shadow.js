'use strict';
// AI Work Factory, shadow mode (Noam 09.12.2026: "if I take it down I won't find these problems; maybe dummy runs of all
// the tasks"). Agents build and release by themselves; the factory gates nothing. Here it quietly replays each real
// change on a private copy and learns:
//   source     every new commit on a project's line (its words: the commit message; a task id in it names the task)
//   copy       a private clone under the factory home (git clone --shared: nothing is written into the real repo, no
//              branch, worktree, ref, push or release); throwaway port and store through its env ({port}, {store})
//   checks     the project's checks on the change, under the machine's heavy lock at low priority; a check that also
//              fails before the change is the factory's own fault (a broken check), not the change's
//   schedule   one replay at a time, only when the machine is quiet, no release of the project is running and the
//              factory has no real work; at most limits.usdPerDay (5) of estimated usage a day
//   ledger     each replay against what really happened later (a revert or a fix of it = it shipped a bug):
//              caught, false_blocks, missed, extra_minutes, extra_usd per project per month
//   streak     clean replays in a row per project; any factory fault resets it to 0
//   metrics    the 7 reliability numbers (review 08.12); a daily snapshot each, so "all met for 14 days" can be read
//   lines      one line a day (faults, agreement) and one a week (progress), told through the hub's notify command
//   agents     what the agents' own work cost and how it turned out, per agent + model (agent-usage.js)
//   reconnect  at 20 clean in a row and 14 days all met: ONE question to Noam with the value numbers; his one-time token
//              (action "reconnect") switches that project to enforce on the hub (mode.js)
// Projects: shadow.json in the factory home: { "projects": { "<name>": { repo, line?, checks: [cmd], env?, link?,
//   releaseLock?, backfill?, checkMinutes? } } }.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { now } = require('./store');
const { toArgv } = require('./settings');

const STREAK_TO_ASK = 20;
const DAYS_ALL_MET = 14;
const AGREEMENT_MIN = 0.8;
const USD_PER_DAY = 5;
const METRICS = ['continues_without_token', 'stop_delivery_ack_5min', 'unreleased_live_versions', 'attempts_burned_by_faults',
    'end_to_end_unsteered', 'failure_drills', 'code_drift'];
// The 6 failure drills (review 08.12), each a test of the factory's own suite (name pattern for vitest -t).
const DRILLS = {
    'restart mid-run': 'lost when the factory restarted',
    'PC off / runner lost': 'replay cut off when the machine went off',
    'broken tester': 'fails before the change too is a broken check',
    'wrong base': 'contains what is live',
    'busy machine / lock held': 'finds the project busy the whole wait',
    'hub unreachable': 'hub unreachable means shadow',
};

function ensure(store) {
    store.db.exec(`
        CREATE TABLE IF NOT EXISTS shadow_tasks (id INTEGER PRIMARY KEY, project TEXT NOT NULL, sha TEXT NOT NULL, base TEXT,
            task TEXT NOT NULL DEFAULT '', words TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
            reasons TEXT NOT NULL DEFAULT '', minutes REAL, usd REAL NOT NULL DEFAULT 0, at TEXT NOT NULL, finished_at TEXT,
            outcome TEXT, outcome_why TEXT NOT NULL DEFAULT '', outcome_at TEXT, UNIQUE(project, sha));
        CREATE TABLE IF NOT EXISTS shadow_cursor (project TEXT PRIMARY KEY, sha TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS shadow_daily (project TEXT NOT NULL, day TEXT NOT NULL, metrics TEXT NOT NULL,
            all_met INTEGER NOT NULL, PRIMARY KEY(project, day));
        CREATE TABLE IF NOT EXISTS shadow_lines (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, project TEXT NOT NULL DEFAULT '',
            line TEXT NOT NULL, at TEXT NOT NULL, told_at TEXT, UNIQUE(kind, project));
        CREATE TABLE IF NOT EXISTS drills (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL, code TEXT NOT NULL DEFAULT '');
    `);
    // The highest machine load seen while a replay's checks ran (load-guard.js), per replay.
    if (!store.db.prepare("SELECT 1 FROM pragma_table_info('shadow_tasks') WHERE name='peak_load'").get()) store.db.exec('ALTER TABLE shadow_tasks ADD COLUMN peak_load REAL');
}
const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
    return r.stdout.trim();
};
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

function config(store) {
    const f = path.join(store.home, 'shadow.json');
    if (!fs.existsSync(f)) return { projects: {} };
    const c = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { projects: c.projects || {}, usdPerDay: c.usdPerDay || USD_PER_DAY };
}

// New commits on the project's line since the last look become shadow tasks (oldest first). The first look starts at
// the tip, minus `backfill` commits.
function scan(store, project, p) {
    ensure(store);
    const repo = path.resolve(p.repo);
    if (!fs.existsSync(path.join(repo, '.git')) && !fs.existsSync(repo)) return { added: 0, why: 'missing folder' };
    const line = p.line || git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    const tip = git(repo, 'rev-parse', line);
    const cur = store.db.prepare('SELECT sha FROM shadow_cursor WHERE project=?').get(project)?.sha;
    let from = cur;
    if (!from) {
        const back = Math.max(0, Number(p.backfill) || 0);
        from = back ? spawnSync('git', ['rev-parse', `${tip}~${back}`], { cwd: repo, encoding: 'utf8' }).stdout.trim() || null : tip;
    }
    const shas = from ? git(repo, 'rev-list', '--first-parent', '--reverse', `${from}..${tip}`).split('\n').filter(Boolean) : [];
    let added = 0;
    for (const sha of shas) {
        const msg = git(repo, 'log', '-1', '--format=%B', sha);
        const parent = spawnSync('git', ['rev-parse', `${sha}^`], { cwd: repo, encoding: 'utf8' }).stdout.trim() || null;
        const task = (msg.match(/\b([A-Z]{1,8}-\d{1,6})\b/) || [])[1] || '';
        const r = store.db.prepare('INSERT OR IGNORE INTO shadow_tasks(project,sha,base,task,words,at) VALUES(?,?,?,?,?,?)')
            .run(project, sha, parent, task, msg.slice(0, 2000), now());
        added += r.changes;
    }
    store.db.prepare('INSERT INTO shadow_cursor(project,sha) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET sha=excluded.sha').run(project, tip);
    return { added };
}

function freePort() {
    // A port no one listens on now (bound, read, closed): good enough for a throwaway service in the copy.
    const r = spawnSync(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: 'utf8' });
    return Number(r.stdout.trim()) || 0;
}

// The private copy of one commit: a clone that borrows the real repo's objects read-only and writes nothing back.
function copyAt(repo, sha, dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(path.dirname(dir), 'clone', '-q', '--shared', '--no-checkout', repo, dir);
    git(dir, 'checkout', '-q', '--detach', sha);
    spawnSync('git', ['remote', 'remove', 'origin'], { cwd: dir });
    return dir;
}

// Light checks on the machine: is a release of this project running (its release lock held), is the machine busy.
// Never start above 60% of the cores; while checks run, load-guard.js pauses them above the core count.
function quiet(p, { loadLimit = 0.6 * os.cpus().length } = {}) {
    if (os.loadavg()[0] > loadLimit) return { ok: false, why: `machine busy (load ${os.loadavg()[0].toFixed(1)})` };
    if (p.releaseLock) {
        const lock = p.releaseLock.replace(/^~(?=\/)/, os.homedir());
        if (fs.existsSync(lock) && spawnSync('flock', ['-n', lock, 'true']).status !== 0) return { ok: false, why: 'a release of the project is running' };
    }
    return { ok: true };
}

// Replay one shadow task. Returns the row as finished, or { busy } when the heavy lock was not free (it stays queued).
// Each check runs under load-guard.js: paused above `loadLimit` (default: the core count), and it gives way (back in the
// queue, not a fault) to anyone waiting on the machine's heavy lock or holding the project's release lock.
function replay(store, project, p, row, { checkerMod = require('./checker'), minutes = p.checkMinutes || 30, waitSeconds = 60,
    loadLimit = Number(p.loadLimit) || os.cpus().length, maxPauseSeconds = 1800, guardEvery = 5, cards } = {}) {
    ensure(store);
    const repo = path.resolve(p.repo);
    const dir = path.join(store.home, 'shadow', project, String(row.id));
    const peakFile = path.join(store.home, 'shadow', project, `${row.id}.peak`);
    let peak = null;
    const readPeak = () => { try { peak = Math.max(peak ?? 0, Number(fs.readFileSync(peakFile, 'utf8')) || 0); } catch { /* none yet */ } fs.rmSync(peakFile, { force: true }); };
    const t0 = Date.now();
    const finish = (status, reasons) => {
        readPeak();
        const m = round((Date.now() - t0) / 60000, 1);
        store.db.prepare('UPDATE shadow_tasks SET status=?, reasons=?, minutes=?, finished_at=?, peak_load=? WHERE id=?').run(status, reasons.join('\n').slice(0, 4000), m, now(), peak, row.id);
        if (status === 'fault') store.event(project, row.task, 'shadow-fault', `${row.sha.slice(0, 10)}: ${reasons.join('; ').slice(0, 1000)}`);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(path.join(store.home, 'shadow', project, `${row.id}.changed`), { force: true });
        return store.db.prepare('SELECT * FROM shadow_tasks WHERE id=?').get(row.id);
    };
    store.db.prepare("UPDATE shadow_tasks SET status='running' WHERE id=?").run(row.id);
    const checks = p.checks || [];
    const flaky = [];
    if (!checks.length) return finish('fault', ['the project has no shadow checks (shadow.json checks)']);
    let env;
    // The change's files, for a check list that leaves out the slow checks it does not touch (12.12.2026: a Desk
    // replay ran 119 checks in 69 minutes); the version before runs only the checks that failed on the change.
    const changedFile = path.join(store.home, 'shadow', project, `${row.id}.changed`);
    let extra = {};
    const run = (cwd, command, more = extra) => {
        const lockFile = checkerMod.heavyLock(store.home);
        const yieldTo = [lockFile, ...(p.releaseLock ? [p.releaseLock.replace(/^~(?=\/)/, os.homedir())] : [])];
        fs.mkdirSync(path.dirname(peakFile), { recursive: true });
        const guarded = [process.execPath, path.join(__dirname, 'load-guard.js'), '--limit', String(loadLimit), '--every', String(guardEvery),
            '--max-pause', String(maxPauseSeconds), '--peak', peakFile, ...yieldTo.flatMap(f => ['--yield-lock', f]), '--', ...toArgv(command)];
        const r = refusedAsBusy(checkerMod.runCommand(checkerMod.heavyArgv(guarded, { lockFile, waitSeconds }), cwd, { ...env, ...more }, waitSeconds + 60 * minutes + maxPauseSeconds + 120), checkerMod.BUSY);
        readPeak();
        return r;
    };
    try {
        copyAt(repo, row.sha, dir);
        for (const l of p.link || []) {
            const from = path.join(repo, l);
            if (fs.existsSync(from) && !fs.existsSync(path.join(dir, l))) fs.symlinkSync(from, path.join(dir, l));
        }
        const storeDir = path.join(dir, '.shadow-store');
        fs.mkdirSync(storeDir, { recursive: true });
        const port = String(freePort());
        env = { FACTORY_SHADOW: '1', FACTORY_PROJECT: project, ...shadowEnv(p, port, storeDir) };
        if (row.base) {
            const files = git(repo, 'diff', '--name-only', row.base, row.sha);
            if (files !== null) { fs.writeFileSync(changedFile, files ? `${files}\n` : ''); extra = { FACTORY_CHANGED: changedFile }; }
        }
    } catch (e) { return finish('fault', [`factory: could not make the private copy: ${e.message}`]); }
    for (const command of checks) {
        const r = run(dir, command);
        if (r.exit === checkerMod.BUSY) { store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE id=?").run(row.id); fs.rmSync(dir, { recursive: true, force: true }); return { busy: true }; }
        if (r.ok) continue;
        if (r.exit === null || r.exit === 126 || r.exit === 127) return finish('fault', [`factory: check did not run (${r.exit === null ? 'timed out' : `exit ${r.exit}`}): ${String(command).slice(0, 200)}`, r.tail.slice(-1500)]);
        const failed = [...new Set([...`${r.stdout || ''}\n${r.tail || ''}`.matchAll(/check '([^']+)' failed/g)].map(m => m[1]))];
        const only = failed.length ? { ...extra, FACTORY_ONLY: failed.join(',') } : extra;
        // A failure counts only when it happens twice (12.12.2026: factory-stage1 failed once under the shadow's load and
        // passed 9/9 alone): the checks that failed run once more on the change; passing then is a flaky check, noted, no block.
        const again = run(dir, command, only);
        if (again.exit === checkerMod.BUSY) { store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE id=?").run(row.id); fs.rmSync(dir, { recursive: true, force: true }); return { busy: true }; }
        if (again.ok) {
            const why = firstFailing(r.tail);
            flaky.push(`flaky: failed once and passed when run again (${failed.join(', ') || String(command).slice(0, 120)}): ${why}`);
            store.event(project, row.task, 'shadow-flaky', `${row.sha.slice(0, 10)}: ${why}`.slice(0, 1000));
            continue;
        }
        // Fails on the change: does it fail before it too? Then the check is broken (the factory's side), not the change.
        if (row.base) {
            try {
                copyAt(repo, row.base, dir);
                for (const l of p.link || []) { const from = path.join(repo, l); if (fs.existsSync(from) && !fs.existsSync(path.join(dir, l))) fs.symlinkSync(from, path.join(dir, l)); }
                fs.mkdirSync(path.join(dir, '.shadow-store'), { recursive: true });
                let b = run(dir, command, only);
                if (b.exit === checkerMod.BUSY) { store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE id=?").run(row.id); fs.rmSync(dir, { recursive: true, force: true }); return { busy: true }; }
                // A broken check holds the project and teaches a lesson only when the version before fails it twice.
                if (!b.ok) b = run(dir, command, only);
                if (b.exit === checkerMod.BUSY) { store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE id=?").run(row.id); fs.rmSync(dir, { recursive: true, force: true }); return { busy: true }; }
                if (!b.ok) {
                    // Stop and ask once (12.12.2026: 51 Desk replays in a row failed this way, an hour each): the project is
                    // held, one card per broken check, and a daily look at the line's tip lets it go by itself.
                    hold(store, project, { command, sha: row.base, tail: b.tail });
                    return finish('fault', [`factory: broken check, it fails before the change too: ${String(command).slice(0, 200)}`, `${project} is held until it passes on ${p.line || 'the line'} again`, b.tail.slice(-1000)]);
                }
            } catch (e) { return finish('fault', [`factory: could not copy the version before: ${e.message}`]); }
        }
        return finish('failed', [`would have blocked: ${String(command).slice(0, 200)}`, r.tail.slice(-1500)]);
    }
    // A release gate that wants live model runs is judged here with no model (p.touched): the cases this change newly
    // touches against the version before it. Cases that already waited before the change are the line's debt, not its.
    if (p.touched) {
        const t = touchedDiff(store, project, p, row, { repo, dir, run, link: () => { for (const l of p.link || []) { const from = path.join(repo, l); if (fs.existsSync(from) && !fs.existsSync(path.join(dir, l))) fs.symlinkSync(from, path.join(dir, l)); } } });
        if (t.busy) { store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE id=?").run(row.id); fs.rmSync(dir, { recursive: true, force: true }); return { busy: true }; }
        if (t.fault) return finish('fault', t.fault);
        if (t.added.length) {
            const q = quota(store, project, p, row, t);
            return finish(q.short ? 'quota' : 'failed', [`would wait for a live run: ${t.added.length} case(s) this change touches (${t.added.join(' ')}), ${t.turns} turns; ${q.said}`]);
        }
        return finish('passed', [`every shadow check passed (saved answers, no model); no case newly touched${t.before.length ? ` (${t.before.length} already waited before it)` : ''}`, ...flaky]);
    }
    return finish('passed', ['every shadow check passed', ...flaky]);
}

// Which cases a build touches, from p.touched.command's output ("... only these need a live run: A1 B2" or "... no live
// run is needed"). null when the output says neither.
function parseTouched(out) {
    const m = /need a live run:\s*([^\n]*)/.exec(out || '');
    if (m) return m[1].trim().split(/\s+/).filter(Boolean);
    return /no live run is needed/.test(out || '') ? [] : null;
}

// The touched cases of the change and of the version before it (the same command on both copies; no model, no ledger).
function touchedDiff(store, project, p, row, { repo, dir, run, link }) {
    const command = p.touched.command;
    const casesDir = p.touched.cases || 'tests/cases';
    const r = run(dir, command);
    if (r.exit === require('./checker').BUSY) return { busy: true };
    const after = parseTouched(r.stdout || r.tail);
    if (!r.ok || after === null) return { fault: [`factory: could not read the touched cases: ${String(command).slice(0, 200)}`, (r.tail || '').slice(-1000)] };
    // Turns a live run of each case would take (its turns times its runs), read from the change's own case files.
    // A case file is named by its id and words (the Desk: A1-asked-which-day.json); its "id" field is what counts.
    const turnsOf = {};
    try {
        for (const f of fs.readdirSync(path.join(dir, casesDir)).filter(f => f.endsWith('.json'))) {
            try { const c = JSON.parse(fs.readFileSync(path.join(dir, casesDir, f), 'utf8')); if (c.id) turnsOf[c.id] = (c.turns || []).length * (c.runs || 1); } catch { /* not a case */ }
        }
    } catch { /* no cases folder: 0 turns each */ }
    let before = [];
    if (row.base && after.length) {
        try {
            copyAt(repo, row.base, dir); link();
            fs.mkdirSync(path.join(dir, '.shadow-store'), { recursive: true });
        } catch (e) { return { fault: [`factory: could not copy the version before: ${e.message}`] }; }
        const b = run(dir, command);
        if (b.exit === require('./checker').BUSY) return { busy: true };
        before = parseTouched(b.stdout || b.tail);
        if (!b.ok || before === null) return { fault: [`factory: could not read the touched cases before the change: ${String(command).slice(0, 200)}`, (b.tail || '').slice(-1000)] };
    }
    const lessons = require('./lessons');
    if (before.length) {
        lessons.note(store, project, 'gate-debt', 'gate-debt', `${project}'s release gate: ${before.length} cases already need a live model run on the line before any new change (seen at ${String(row.base).slice(0, 10)}): a real release stops on the gate until they get a live pass inside the daily cap. A change to what the model is given (prompt, picture core, tool words) adds to this; refresh the recorded digests only through a live pass.`);
        card(store, project, 'gate-debt', {
            title: `${project}: שער השחרור חסום עוד לפני השינויים`,
            text: `${before.length} מקרים ב-${project} כבר מחכים להרצה חיה מול המודל לפני כל שינוי חדש (נמצא ב-${String(row.base).slice(0, 10)}). כל שחרור אמיתי ייעצר בשער עד שיעברו הרצה חיה בתוך התקרה היומית. ההרצות בצל ממשיכות בלי מודל.`,
            options: [{ value: `route:${project}`, label: 'העבר לסוכן של הפרויקט' }, { value: 'ack', label: 'הבנתי' }],
        });
    } else if (row.base) {
        lessons.expire(store, project, 'gate-debt', `no case waited before ${String(row.base).slice(0, 10)}`);
        resolveCard(store, project, 'gate-debt', 'resolved: no case waits on the line any more');
    }
    const added = after.filter(id => !before.includes(id)).sort();
    return { after, before, added, turns: added.reduce((s, id) => s + (turnsOf[id] || 0), 0) };
}

// The project's real day count of live turns (p.touched.budget and .ledger, read only, in the real repo: a private copy
// has a ledger of its own that always says nothing was used). Short = this change's live run does not fit today: one
// card a day asking Noam to raise the cap. The factory never writes his budget file.
function quota(store, project, p, row, t, { localDay = localDate() } = {}) {
    const repo = path.resolve(p.repo);
    const read = f => { try { return JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8')); } catch { return null; } };
    const budget = p.touched.budget ? read(p.touched.budget) : null;
    if (!budget || !Number.isFinite(budget.turns_per_day)) return { short: false, said: 'no daily cap is set' };
    const once = (budget.one_day || {})[localDay];
    const cap = budget.turns_per_day + (once && (!once.cases || t.added.every(id => id.startsWith(once.cases))) ? Number(once.extra) || 0 : 0);
    const ledger = p.touched.ledger ? read(p.touched.ledger) : null;
    const used = ledger && Number.isInteger(ledger[localDay]) ? ledger[localDay] : 0;
    const left = Math.max(0, cap - used);
    const said = `${used} of ${cap} live turns used today (${localDay}), ${left} left`;
    if (t.turns <= left) return { short: false, said };
    const sig = `quota:${localDay}`;
    const subject = String(row.words || '').split('\n')[0].slice(0, 120);
    require('./lessons').note(store, project, sig, 'quota', `${project} ran out of live model turns on ${localDay}: a change needed ${t.turns} (${t.added.length} cases), ${said}. Prefer changes that leave what the model is given unchanged, or batch them into one live pass.`);
    card(store, project, sig, {
        title: `${project}: צריך עוד הרצות מול המודל היום`,
        text: `השינוי ${row.sha.slice(0, 10)} ("${subject}") צריך הרצה חיה של ${t.added.length} מקרים, ${t.turns} תורות. היום נוצלו ${used} מתוך ${cap}, נשארו ${left}. להעלות את התקרה של היום ל-${used + t.turns}? המפעל לא משנה את התקרה בעצמו: סוכן ${project} רושם אותה רק אחרי כן שלך.`,
        options: [{ value: 'raise', label: `כן, ${used + t.turns} להיום` }, { value: 'no', label: 'לא היום' }],
    });
    return { short: true, said: `${said}: it does not fit` };
}
const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// ONE card per (project, signature): a question row here (store.ask, the fallback) and, when TermFleet's key is on this
// machine, its decision card on the phone (the same /api/factory/decisions the inbox runner uses). Asked again only after
// the earlier one was answered or resolved. Returns the question id and whether it is new.
function card(store, project, signature, { title, text, options }, { cards = defaultCards() } = {}) {
    const open = store.db.prepare("SELECT id FROM questions WHERE project=? AND task=? AND kind='shadow' AND status='open'").get(project, signature);
    if (open) return { id: open.id, fresh: false };
    const id = store.ask(project, signature, 'shadow', `${title}\n\n${text}`);
    const body = { id: `shadow-${project}-${signature}-${id}`.replace(/[^\w.:-]/g, '-'), title: title.slice(0, 80), text: text.slice(0, 1200), options, recommended: 0 };
    store.event(project, '', 'shadow-card', JSON.stringify(body));
    if (cards) Promise.resolve().then(() => cards.post(body)).then(() => store.event(project, '', 'shadow-card-posted', body.id), e => store.event(project, '', 'shadow-card-failed', `${body.id}: ${e.message}`));
    return { id, fresh: true, card: body };
}
function resolveCard(store, project, signature, why) {
    for (const q of store.db.prepare("SELECT id FROM questions WHERE project=? AND task=? AND kind='shadow' AND status='open'").all(project, signature)) store.answer(q.id, why);
}
// TermFleet's decision cards on this machine (the key file the inbox runner reads); none when it is not here.
function defaultCards() {
    if (process.env.VITEST) return null;  // a test never reaches the phone
    const keyFile = path.join(os.homedir(), '.config/termfleet/factory-key');
    if (!fs.existsSync(keyFile)) return null;
    const { TermFleetCards } = require('./inbox-runner');
    return new TermFleetCards({ key: fs.readFileSync(keyFile, 'utf8').trim() });
}

// A broken check holds the project's replays (they stay queued) until a daily look at the line's tip passes it.
function ensureHolds(store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS shadow_holds (id INTEGER PRIMARY KEY, project TEXT NOT NULL, signature TEXT NOT NULL,
        command TEXT NOT NULL, since_sha TEXT, first_line TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, probed_at TEXT, released_at TEXT,
        released_why TEXT NOT NULL DEFAULT '')`);
    // confirmed_at: the hold failed again on a clean copy of the line's tip; only then a lesson and a card (13.12.2026).
    // Holds from before this column had their card already: they count as confirmed.
    if (!store.db.prepare('PRAGMA table_info(shadow_holds)').all().some(c => c.name === 'confirmed_at')) {
        store.db.exec('ALTER TABLE shadow_holds ADD COLUMN confirmed_at TEXT');
        store.db.exec('UPDATE shadow_holds SET confirmed_at=at');
    }
}
// A project's own runner may turn checks away while its release holds the machine (15.12.2026: "REFUSED: a release
// waits for the machine (ship)" on 97 Desk checks, and the probe counted it as the hold failing again). A run with any
// refused check proved nothing: it is busy, never a failure; the replay goes back in the queue and a probe runs again
// at the next quiet pass.
const REFUSED_LINE = /^\s*REFUSED\b/m;
function refusedAsBusy(r, busy) {
    if (r.ok || r.exit === busy || !REFUSED_LINE.test(`${r.stdout || ''}\n${r.tail || ''}`)) return r;
    return { ...r, exit: busy, refused: true };
}
const checkSignature = command => `broken-check:${require('crypto').createHash('sha1').update(String(command)).digest('hex').slice(0, 10)}`;
// The line that says why: the last line naming a failure, else the last line.
const firstFailing = tail => {
    const lines = String(tail || '').split('\n').map(l => l.trim()).filter(Boolean);
    return (lines.filter(l => /fail|error|refus|wait/i.test(l)).pop() || lines.pop() || '').slice(0, 300);
};
// A hold is only recorded here: no lesson and no card yet. The next quiet pass runs the check on a clean copy of the
// line's tip (probeHold); only a failure there too confirms it (13.12.2026: two holds came from the factory's own leaks,
// a shared data folder and FACTORY_CHANGED reaching a test, and their cards reached Noam's phone).
function hold(store, project, { command, sha, tail }) {
    ensureHolds(store);
    const signature = checkSignature(command);
    const why = firstFailing(tail);
    if (!store.db.prepare('SELECT 1 FROM shadow_holds WHERE project=? AND signature=? AND released_at IS NULL').get(project, signature)) {
        store.db.prepare('INSERT INTO shadow_holds(project,signature,command,since_sha,first_line,at) VALUES(?,?,?,?,?,?)').run(project, signature, command, sha || null, why, now());
        store.event(project, '', 'shadow-hold', `${signature}: ${why} (to be confirmed on the line's tip)`);
    }
    return signature;
}
function confirmHold(store, project, h, { tip, why, log, cards }) {
    store.db.prepare('UPDATE shadow_holds SET confirmed_at=? WHERE id=?').run(now(), h.id);
    require('./lessons').note(store, project, h.signature, 'broken-check', `${project}'s check fails on the line itself, before any change (seen at ${String(h.since_sha || '').slice(0, 10)}, again alone on the tip ${tip.slice(0, 10)}): ${String(h.command).slice(0, 160)} -> ${why}. A change cannot be judged by it until the line passes it again; fix the line first or say why it is expected.`);
    card(store, project, h.signature, {
        title: `${project}: בדיקה שבורה, ההרצות בצל מושהות`,
        text: `הבדיקה של ${project} נכשלת על הקו הראשי עצמו (${tip.slice(0, 10)}), גם בהרצה נקייה לבד, כך שכל הרצה נכשלת בלי קשר לשינוי עצמו. השהיתי את ההרצות של ${project} עד שהבדיקה תעבור שוב; אבדוק את זה לבד פעם ביום.\n\nמה נכשל: ${why}\nהיומן: ${log}`,
        options: [{ value: `route:${project}`, label: 'העבר לסוכן של הפרויקט' }, { value: 'ack', label: 'הבנתי, להשאיר מושהה' }],
    }, cards === undefined ? {} : { cards });
}
function openHold(store, project) {
    ensureHolds(store);
    return store.db.prepare('SELECT * FROM shadow_holds WHERE project=? AND released_at IS NULL ORDER BY id LIMIT 1').get(project);
}
// Once a day: the held check on the line's tip, alone. Passes = the hold, its lesson and its card go.
// The project's env for a shadow run. A check list run like the release (scripts/factory-release-checks.sh) gets no
// shared {store} or {port}: the release sets neither, each test makes its own (12.12.2026: DESK_DATA={store} gave every
// Desk check one data folder, test_voice counted another test's file, "2 != 1", and the Desk was held on its tip).
function shadowEnv(p, port, storeDir) {
    const releaseList = (p.checks || []).some(c => /factory-release-checks\.sh/.test(String(c)));
    return Object.fromEntries(Object.entries(p.env || {})
        .filter(([, v]) => !(releaseList && /\{(store|port)\}/.test(String(v))))
        .map(([k, v]) => [k, String(v).replace(/\{port\}/g, port).replace(/\{store\}/g, storeDir)]));
}

// A hold not confirmed yet is probed at the first quiet pass, and twice when it fails (a check failing once is flaky).
// Every probe keeps its output under shadow/<project>/probe-logs (13.12.2026: the Desk's night probe failed and its
// folder, the only record of why, was gone).
function probeHold(store, project, p, h, { checkerMod = require('./checker'), day = new Date().toISOString().slice(0, 10), minutes = p.checkMinutes || 30, waitSeconds = 60, cards } = {}) {
    if (h.confirmed_at && h.probed_at && h.probed_at.slice(0, 10) >= day) return { held: true, probed: false };
    const repo = path.resolve(p.repo);
    const tip = git(repo, 'rev-parse', p.line || git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'));
    // The held command is no longer one of the project's checks (16.12.2026: the Desk's swap to --playback left its settings
    // on 15.12, yet the daily probe kept running the old command, so the hold could never lift): it holds nothing any more.
    // The project's current checks judge the next change; one that fails on the line too makes its own hold.
    if (!(p.checks || []).map(String).includes(String(h.command))) {
        releaseHold(store, project, repo, h, tip, `is no longer in the settings (seen on ${tip.slice(0, 10)})`);
        return { held: false, probed: false, tip, gone: true };
    }
    const dir = path.join(store.home, 'shadow', project, 'probe');
    try {
        copyAt(repo, tip, dir);
        for (const l of p.link || []) { const from = path.join(repo, l); if (fs.existsSync(from) && !fs.existsSync(path.join(dir, l))) fs.symlinkSync(from, path.join(dir, l)); }
        const storeDir = path.join(dir, '.shadow-store');
        fs.mkdirSync(storeDir, { recursive: true });
        const port = String(freePort());
        const env = { FACTORY_SHADOW: '1', FACTORY_PROJECT: project, ...shadowEnv(p, port, storeDir) };
        const lockFile = checkerMod.heavyLock(store.home);
        const once = () => refusedAsBusy(checkerMod.runCommand(checkerMod.heavyArgv([process.execPath, path.join(__dirname, 'load-guard.js'), '--limit', String(os.cpus().length), '--', ...toArgv(h.command)], { lockFile, waitSeconds }), dir, env, waitSeconds + 60 * minutes + 1920), checkerMod.BUSY);
        let r = once();
        if (r.exit === checkerMod.BUSY) return { held: true, probed: false, busy: true };
        if (!r.ok && !h.confirmed_at) { const again = once(); if (again.exit === checkerMod.BUSY) return { held: true, probed: false, busy: true }; r = again.ok ? again : r; }
        store.db.prepare('UPDATE shadow_holds SET probed_at=? WHERE id=?').run(`${day}T${now().slice(11)}`, h.id);
        const logs = path.join(store.home, 'shadow', project, 'probe-logs');
        fs.mkdirSync(logs, { recursive: true });
        const log = path.join(logs, `${now().replace(/[:.]/g, '-')}-${tip.slice(0, 10)}-${r.ok ? 'pass' : 'fail'}.log`);
        fs.writeFileSync(log, `${h.command}\non ${tip}\nexit ${r.exit}, ${r.seconds}s\n\n${r.tail || ''}\n`);
        if (!r.ok) {
            const why = firstFailing(r.tail);
            store.event(project, '', 'shadow-hold-probe', `${h.signature}: still fails on ${tip.slice(0, 10)}: ${why} (${log})`.slice(0, 1000));
            if (!h.confirmed_at) confirmHold(store, project, h, { tip, why, log, cards });
            return { held: true, probed: true, tip, why, log };
        }
        releaseHold(store, project, repo, h, tip, `passes on ${tip.slice(0, 10)}`);
        return { held: false, probed: true, tip };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function releaseHold(store, project, repo, h, tip, why) {
    store.db.prepare('UPDATE shadow_holds SET released_at=?, released_why=? WHERE id=?').run(now(), why, h.id);
    // What landed while the check was broken cannot be judged by it (its version before fails too): not replayed.
    const skip = store.db.prepare("UPDATE shadow_tasks SET status='skipped', reasons=?, finished_at=? WHERE id=?");
    for (const r of store.db.prepare("SELECT id, sha FROM shadow_tasks WHERE project=? AND status='queued'").all(project)) {
        if (spawnSync('git', ['merge-base', '--is-ancestor', r.sha, tip], { cwd: repo }).status === 0) skip.run(`landed while ${h.signature} was broken on the line; not judged`, now(), r.id);
    }
    require('./lessons').expire(store, project, h.signature, `the check ${why}`);
    resolveCard(store, project, h.signature, `resolved: the check ${why}`);
    store.event(project, '', 'shadow-hold-released', `${h.signature}: ${why}`);
}

// What really happened to each replayed change, from the project's later history: a revert of it, a commit naming it,
// or a fix that touches the same files within 3 days = it shipped a bug; 7 quiet days = it was fine.
function reconcile(store, project, p, { nowMs = Date.now() } = {}) {
    ensure(store);
    const repo = path.resolve(p.repo);
    const line = p.line || git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    const rows = store.db.prepare("SELECT * FROM shadow_tasks WHERE project=? AND status IN ('passed','failed') AND outcome IS NULL").all(project);
    for (const row of rows) {
        const subject = row.words.split('\n')[0];
        const files = new Set(git(repo, 'show', '--name-only', '--format=', row.sha).split('\n').filter(Boolean));
        const when = Number(git(repo, 'log', '-1', '--format=%ct', row.sha)) * 1000;
        const later = git(repo, 'log', '--first-parent', '--format=%H%x1f%ct%x1f%B%x1e', `${row.sha}..${line}`).split('\x1e').map(s => s.trim()).filter(Boolean);
        let bad = null;
        for (const entry of later) {
            const [sha, ct, body] = entry.split('\x1f');
            if (body.includes(row.sha.slice(0, 7)) || body.includes(`Revert "${subject}"`)) { bad = `${sha.slice(0, 10)} reverts or names it`; break; }
            if (/\bfix(es|ed)?\b/i.test(body.split('\n')[0]) && Number(ct) * 1000 - when < 3 * 86400000) {
                const touched = git(repo, 'show', '--name-only', '--format=', sha).split('\n').filter(f => files.has(f));
                if (touched.length) { bad = `${sha.slice(0, 10)} fixes ${touched.slice(0, 3).join(', ')} within 3 days`; break; }
            }
        }
        if (bad) {
            store.db.prepare("UPDATE shadow_tasks SET outcome='bad', outcome_why=?, outcome_at=? WHERE id=?").run(bad, now(), row.id);
            // Passed every shadow check and still shipped a bug: the checks do not cover what it touched.
            if (row.status === 'passed') require('./lessons').note(store, project, `missed:${row.sha.slice(0, 10)}`, 'missed', `"${subject.slice(0, 100)}" (${row.sha.slice(0, 10)}) passed every check and still shipped a bug (${bad}): when touching ${[...files].slice(0, 4).join(', ')}, add a check that would have caught it.`);
        }
        else if (nowMs - when > 7 * 86400000) store.db.prepare("UPDATE shadow_tasks SET outcome='fine', outcome_why='no revert or fix in 7 days', outcome_at=? WHERE id=?").run(now(), row.id);
    }
}

// The value comparison per project per month (YYYY-MM): does the factory beat agents building alone?
function value(store, project, month = new Date().toISOString().slice(0, 7)) {
    ensure(store);
    const rows = store.db.prepare("SELECT * FROM shadow_tasks WHERE project=? AND substr(at,1,7)=? AND status IN ('passed','failed','fault')").all(project, month);
    const n = (s, o) => rows.filter(r => r.status === s && r.outcome === o).length;
    const done = rows.filter(r => r.status !== 'fault');
    const resolved = done.filter(r => r.outcome);
    const agree = n('passed', 'fine') + n('failed', 'bad');
    return {
        project, month, tasks: rows.length, faults: rows.length - done.length,
        caught: n('failed', 'bad'), false_blocks: n('failed', 'fine'), missed: n('passed', 'bad'),
        extra_minutes: done.length ? round(done.reduce((s, r) => s + (r.minutes || 0), 0) / done.length, 1) : null,
        extra_usd: done.length ? round(done.reduce((s, r) => s + (r.usd || 0), 0) / done.length) : null,
        agreement: resolved.length ? round(agree / resolved.length) : null, waiting_for_outcome: done.length - resolved.length,
    };
}

// Clean replays in a row, newest back to the last factory fault (a shadow fault, or any fault event of the factory there).
function streak(store, project) {
    ensure(store);
    const lastFault = store.db.prepare(`SELECT MAX(at) at FROM (SELECT finished_at at FROM shadow_tasks WHERE project=? AND status='fault'
        UNION ALL SELECT at FROM events WHERE project=? AND kind IN ('factory-fault','factory-wait-timeout'))`).get(project, project).at || '';
    return store.db.prepare("SELECT COUNT(*) n FROM shadow_tasks WHERE project=? AND status IN ('passed','failed') AND finished_at>?").get(project, lastFault).n;
}

// The 7 reliability numbers (field names as the review names them). Each: { value, target, met }.
function metrics(store, project, { watchpostRepo = path.join(__dirname, '..', '..'), vpsSha = process.env.FACTORY_VPS_SHA || null } = {}) {
    ensure(store);
    const db = store.db;
    // 1. A continue (retry, recheck, reopen) with no approval event of Noam's for that task since the one before.
    const ev = db.prepare("SELECT id, task, kind FROM events WHERE project=? AND kind IN ('retry','recheck','reopen','approval') ORDER BY id").all(project);
    let unapproved = 0; const fresh = new Map();
    for (const e of ev) {
        if (e.kind === 'approval') { fresh.set(e.task, true); continue; }
        if (!fresh.get(e.task)) unapproved++;
        fresh.set(e.task, false);
    }
    // 2. Delivery acks are the hub's (not recorded here yet): unknown, so not met.
    const stops = db.prepare("SELECT COUNT(*) n FROM questions WHERE project=? AND safety=1").get(project).n;
    // 3. Shadow: every real change on the line was released by hand; recorded, not counted.
    const unreleased = db.prepare("SELECT COUNT(*) n FROM shadow_tasks WHERE project=?").get(project).n;
    // 4. Builder attempts that ended on the factory's own side but were counted as attempts.
    const isFactorySide = require('./faults').isFactorySide;
    const burned = db.prepare("SELECT error FROM runs WHERE project=? AND status IN ('failed','rejected','stalled','over-time')").all(project).filter(r => r.error && isFactorySide([r.error])).length;
    // 5. Shadow tasks decided end to end with no hand-steering, with the agreement rate.
    const decided = db.prepare("SELECT COUNT(*) n FROM shadow_tasks WHERE project=? AND status IN ('passed','failed')").get(project).n;
    const v = value(store, project);
    const all = db.prepare("SELECT status, outcome FROM shadow_tasks WHERE project=? AND status IN ('passed','failed') AND outcome IS NOT NULL").all(project);
    const agreement = all.length ? round(all.filter(r => (r.status === 'passed') === (r.outcome === 'fine')).length / all.length) : null;
    // 6. The latest result of each drill, after the newest factory code change.
    const codeAt = spawnSync('git', ['log', '-1', '--format=%cI', '--', 'modules/factory', 'bin/watchpost-factory'], { cwd: watchpostRepo, encoding: 'utf8' }).stdout.trim();
    const drills = Object.keys(DRILLS).map(name => db.prepare('SELECT ok, at FROM drills WHERE name=? ORDER BY id DESC LIMIT 1').get(name))
        .filter(d => d && d.ok && (!codeAt || d.at >= new Date(codeAt).toISOString())).length;
    // 7. Factory code here against git (and the VPS when its version is given).
    const dirty = spawnSync('git', ['status', '--porcelain', '--', 'modules/factory', 'bin/watchpost-factory'], { cwd: watchpostRepo, encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
    const counts = spawnSync('git', ['rev-list', '--left-right', '--count', 'HEAD...origin/main'], { cwd: watchpostRepo, encoding: 'utf8' }).stdout.trim().split(/\s+/).map(Number);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: watchpostRepo, encoding: 'utf8' }).stdout.trim();
    const drift = { uncommitted_files: dirty, commits_apart: (counts[0] || 0) + (counts[1] || 0), vps: vpsSha ? (vpsSha === head ? 'same' : 'different') : 'unknown' };
    return {
        continues_without_token: { value: unapproved, target: 0, met: unapproved === 0 },
        stop_delivery_ack_5min: { value: null, stops, target: 1, met: false, note: 'delivery acks live on the hub and are not reported to the factory yet' },
        unreleased_live_versions: { value: unreleased, target: 0, met: null, note: 'shadow mode: agents release by hand; recorded, not counted' },
        attempts_burned_by_faults: { value: burned, target: 0, met: burned === 0 },
        end_to_end_unsteered: { value: decided, agreement, target: 10, met: decided >= 10 && (agreement === null ? false : agreement >= AGREEMENT_MIN), month: v },
        failure_drills: { value: drills, target: Object.keys(DRILLS).length, met: drills === Object.keys(DRILLS).length },
        code_drift: { value: drift, target: 0, met: dirty === 0 && drift.commits_apart === 0 && drift.vps !== 'different' },
    };
}
const allMet = m => METRICS.every(k => m[k].met !== false);

function snapshot(store, project, { day = new Date().toISOString().slice(0, 10), ...opts } = {}) {
    const m = metrics(store, project, opts);
    store.db.prepare('INSERT INTO shadow_daily(project,day,metrics,all_met) VALUES(?,?,?,?) ON CONFLICT(project,day) DO UPDATE SET metrics=excluded.metrics, all_met=excluded.all_met')
        .run(project, day, JSON.stringify(m), allMet(m) ? 1 : 0);
    return m;
}
function daysAllMet(store, project, { today = new Date().toISOString().slice(0, 10) } = {}) {
    ensure(store);
    let n = 0;
    for (let d = new Date(`${today}T00:00:00Z`); ; d = new Date(d - 86400000)) {
        const r = store.db.prepare('SELECT all_met FROM shadow_daily WHERE project=? AND day=?').get(project, d.toISOString().slice(0, 10));
        if (!r || !r.all_met) return n;
        n++;
    }
}

// Everything the board and the health data need for one project (the field the VPS thread shows).
function report(store, project, opts = {}) {
    ensure(store);
    const s = streak(store, project);
    const days = daysAllMet(store, project, opts);
    const waits = store.db.prepare("SELECT detail FROM events WHERE project=? AND kind='waited'").all(project).map(e => { try { return JSON.parse(e.detail).minutes; } catch { return 0; } });
    const v = value(store, project, opts.month);
    return {
        project, streak: s, streak_target: STREAK_TO_ASK, days_all_met: days, days_target: DAYS_ALL_MET,
        eligible: s >= STREAK_TO_ASK && days >= DAYS_ALL_MET,
        metrics: metrics(store, project, opts), value: v, low_value: lowValue(v),
        queue: { waits: waits.length, avg_wait_minutes: waits.length ? round(waits.reduce((a, b) => a + b, 0) / waits.length, 1) : null,
            max_wait_minutes: waits.length ? Math.max(...waits) : null,
            wait_timeouts: store.db.prepare("SELECT COUNT(*) n FROM events WHERE project=? AND kind='factory-wait-timeout'").get(project).n },
        queued: store.db.prepare("SELECT COUNT(*) n FROM shadow_tasks WHERE project=? AND status='queued'").get(project).n,
        hold: openHold(store, project) || null,
        lessons: require('./lessons').active(store, project).map(l => ({ kind: l.kind, text: l.text, since: l.first_at })),
        ...require('./watch').report(store, project),
        ledger: require('./ledger').report(store, project),
        agents: (() => { try { return require('./agent-usage').report(store, { project }); } catch (e) { return { error: e.message }; } })(),
    };
}
function lowValue(v) {
    if (!v.tasks) return 'no shadow tasks yet: nothing shows the factory is worth it';
    if (v.caught === 0) return `in ${v.month} the shadow caught nothing that agents shipped (caught 0${v.missed ? `, missed ${v.missed}` : ''}${v.false_blocks ? `, ${v.false_blocks} false blocks` : ''}): the factory adds time without a proven gain`;
    if (v.false_blocks > v.caught) return `it would have blocked more good changes (${v.false_blocks}) than it caught bugs (${v.caught})`;
    return null;
}

// Tell Noam one line through the hub's notify command (the same one the hub uses: the line on stdin, exit 0 = told).
// Without a notify command the line waits in shadow_lines for the hub to pick up; it is never dropped.
function tell(store, kind, project, line, { notify = process.env.WATCHPOST_FACTORY_NOTIFY || '' } = {}) {
    ensure(store);
    store.db.prepare('INSERT OR IGNORE INTO shadow_lines(kind,project,line,at) VALUES(?,?,?,?)').run(kind, project, line, now());
    // Told once; a line not told yet (no notify command then, or it failed) is tried again on the next pass.
    const row = store.db.prepare('SELECT line, told_at FROM shadow_lines WHERE kind=? AND project=?').get(kind, project);
    if (row.told_at || !notify) return false;
    line = row.line;
    const sent = spawnSync('sh', ['-c', notify], { input: line, encoding: 'utf8', timeout: 30000 });
    if (sent.status === 0) store.db.prepare('UPDATE shadow_lines SET told_at=? WHERE kind=? AND project=?').run(now(), kind, project);
    return sent.status === 0;
}

function dailyLine(store, projects, { day = new Date().toISOString().slice(0, 10), ...opts } = {}) {
    const parts = projects.map(p => {
        const since = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString();
        // The day before, whole: the line goes out on the first pass of each day.
        const rows = store.db.prepare("SELECT status FROM shadow_tasks WHERE project=? AND finished_at>=? AND finished_at<?").all(p, since, `${day}T00:00:00Z`);
        const all = store.db.prepare("SELECT status, outcome FROM shadow_tasks WHERE project=? AND status IN ('passed','failed') AND outcome IS NOT NULL").all(p);
        const ag = all.length ? `${Math.round(100 * all.filter(r => (r.status === 'passed') === (r.outcome === 'fine')).length / all.length)}%` : 'n/a';
        return `${p} ${rows.filter(r => r.status === 'fault').length} faults, agreement ${ag}`;
    });
    const yesterday = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    return tell(store, `daily:${day}`, '', `Factory shadow ${yesterday}: ${parts.join('; ')}.`, opts);
}
function weeklyLine(store, projects, { week = isoWeek(new Date()), ...opts } = {}) {
    const parts = projects.map(p => `${p} ${streak(store, p)}/${STREAK_TO_ASK} clean, ${daysAllMet(store, p)}/${DAYS_ALL_MET} days all met`);
    return tell(store, `weekly:${week}`, '', `Factory shadow, week ${week}: ${parts.join('; ')}.`, opts);
}
function isoWeek(d) {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
    const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

// At the threshold: ONE question per project with the numbers, plainly saying when the value is low.
function reconnectCard(store, project, opts = {}) {
    const r = report(store, project, opts);
    if (!r.eligible) return null;
    if (store.db.prepare("SELECT 1 FROM questions WHERE project=? AND kind='reconnect'").get(project)) return null;
    const v = r.value;
    const q = `${project} has earned a reconnect: ${r.streak} shadow tasks in a row with no factory fault and all 7 reliability numbers met for ${r.days_all_met} days. `
        + `This month: caught ${v.caught}, false blocks ${v.false_blocks}, missed ${v.missed}, extra ${v.extra_minutes ?? 0} min and $${v.extra_usd ?? 0} per task, agreement ${v.agreement === null ? 'n/a' : `${Math.round(v.agreement * 100)}%`}. `
        + (r.low_value ? `Low value: ${r.low_value}. Declining is reasonable. ` : '')
        + `Reconnect ${project} so the factory gates its work again (approve), or keep it in shadow (decline)?`;
    return store.ask(project, '', 'reconnect', q, { safety: true });
}
async function answerReconnect(store, project, { token, decline = false, modeImpl = require('./mode') } = {}) {
    const open = store.db.prepare("SELECT id FROM questions WHERE project=? AND kind='reconnect' AND status='open'").get(project);
    if (decline) {
        if (open) store.answer(open.id, 'declined: stays in shadow');
        store.event(project, '', 'reconnect-declined', '');
        return { ok: true, mode: 'shadow' };
    }
    const r = await modeImpl.reconnect(project, token);
    if (!r.ok) return r;
    if (open) store.answer(open.id, 'approved: enforce');
    store.event(project, '', 'reconnected', JSON.stringify({ by: r.by || 'noam' }));
    return r;
}

// One pass, run by the timer: look for new changes, replay at most one, learn outcomes, snapshots, lines, cards.
// held: the caller holds shadow.lock for the whole pass (the CLI runs itself under flock), so one replay at a time.
async function tick(store, { modeImpl = require('./mode'), checkerMod, day = new Date().toISOString().slice(0, 10), notify, held = false, drills = false, loadLimit, cards } = {}) {
    ensure(store);
    const cfg = config(store);
    const names = Object.keys(cfg.projects);
    const out = { scanned: {}, replayed: null, skipped: [] };
    const modes = {};
    for (const name of names) modes[name] = (await modeImpl.readMode(name)).mode;
    const shadowed = names.filter(n => modes[n] === 'shadow');
    for (const name of shadowed) {
        const p = cfg.projects[name];
        if (!fs.existsSync(path.resolve(p.repo))) { out.skipped.push(`${name}: missing folder`); continue; }
        try { out.scanned[name] = scan(store, name, p).added; reconcile(store, name, p); } catch (e) { out.skipped.push(`${name}: ${e.message}`); }
    }
    // Shadow always yields: to any real factory work on this machine, and one replay at a time.
    // Real work = active runs of a project on enforce (a run left over in a shadow or off project moves no further).
    let real = 0;
    for (const { project: p } of store.db.prepare("SELECT DISTINCT project FROM runs WHERE status IN ('building','built','checked')").all()) {
        if ((modes[p] || (await modeImpl.readMode(p)).mode) === 'enforce') real++;
    }
    const spent = store.db.prepare("SELECT COALESCE(SUM(usd),0) s FROM shadow_tasks WHERE substr(finished_at,1,10)=?").get(day).s;
    const lock = path.join(store.home, 'shadow.lock');
    fs.closeSync(fs.openSync(lock, 'a'));
    if (real) out.skipped.push('the factory has real work');
    else if (spent >= cfg.usdPerDay) out.skipped.push(`daily shadow usage reached ($${spent.toFixed(2)} of $${cfg.usdPerDay})`);
    else if (!held && spawnSync('flock', ['-n', lock, 'true']).status !== 0) out.skipped.push('another shadow replay is running');
    else {
        // A replay cut off (the machine went off, the timer was killed) holds no lock any more: it goes back in the queue.
        store.db.prepare("UPDATE shadow_tasks SET status='queued' WHERE status='running'").run();
        // The change that waited longest goes first, whatever its project (12.12.2026: Watchpost's own commits kept
        // coming, so the Desk, listed after it, waited hours with 34 changes queued).
        const oldest = name => store.db.prepare("SELECT MIN(id) m FROM shadow_tasks WHERE project=? AND status='queued'").get(name).m ?? Infinity;
        for (const name of [...shadowed].sort((a, b) => oldest(a) - oldest(b))) {
            const p = cfg.projects[name];
            const row = store.db.prepare("SELECT * FROM shadow_tasks WHERE project=? AND status='queued' ORDER BY id LIMIT 1").get(name);
            if (!row) continue;
            const q = quiet(p, loadLimit === undefined ? {} : { loadLimit });
            if (!q.ok) { out.skipped.push(`${name}: ${q.why}`); continue; }
            // A held project replays nothing; once a day its broken check runs alone on the line's tip (that is this pass's one run).
            const h = openHold(store, name);
            if (h) {
                const pr = probeHold(store, name, p, h, { ...(checkerMod ? { checkerMod } : {}), day, ...(cards === undefined ? {} : { cards }) });
                if (pr.held) { out.skipped.push(`${name}: held, its check fails on the line itself (${h.signature}${pr.probed ? `, still failing on ${pr.tip.slice(0, 10)}` : ''}${pr.busy ? ', the look at the tip was turned away (busy); again at the next quiet pass' : ''})`); if (pr.probed) { out.probed = { project: name, held: true, why: pr.why, log: pr.log }; break; } continue; }
                out.probed = { project: name, held: false, tip: pr.tip };
                break;
            }
            out.replayed = replay(store, name, p, row, { ...(checkerMod ? { checkerMod } : {}), ...(loadLimit === undefined ? {} : { loadLimit }), ...(cards === undefined ? {} : { cards }) });
            break;
        }
    }
    // What was learned, where agents read it: lessons/<project>.md. A quota day that is over and a missed bug older than
    // 14 days are no longer told.
    const lessons = require('./lessons');
    const today = localDate();
    const twoWeeks = new Date(Date.now() - 14 * 86400000).toISOString();
    for (const name of shadowed) {
        lessons.expireWhere(store, name, 'quota', sig => sig === `quota:${today}`, 'the day is over');
        for (const r of store.db.prepare("SELECT signature FROM lessons WHERE project=? AND kind='missed' AND active=1 AND first_at<?").all(name, twoWeeks)) lessons.expire(store, name, r.signature, 'older than 14 days');
        lessons.render(store, name);
    }
    // The 6 drills again after every factory code change (once per change), when nothing else ran this pass.
    if (drills && !out.replayed && !real) {
        const codeAt = spawnSync('git', ['log', '-1', '--format=%cI', '--', 'modules/factory', 'bin/watchpost-factory'], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8' }).stdout.trim();
        const last = store.db.prepare('SELECT MAX(at) at FROM drills').get().at;
        if (codeAt && (!last || last < new Date(codeAt).toISOString())) out.drills = runDrills(store);
    }
    for (const name of shadowed) { snapshot(store, name, { day }); reconnectCard(store, name, { today: day }); }
    if (shadowed.length) {
        dailyLine(store, shadowed, { day, notify });
        if (new Date(`${day}T12:00:00Z`).getUTCDay() === 0) weeklyLine(store, shadowed, { week: isoWeek(new Date(`${day}T12:00:00Z`)), notify });
    }
    return out;
}

// Work nobody registered, from anywhere (watch.js): every branch, and what is live. Every project not on 'off'.
// Runs apart from the replay (its own lock in the CLI), so a long replay never holds it up.
async function watchPass(store, { modeImpl = require('./mode'), notify, post, usage = !process.env.VITEST } = {}) {
    ensure(store);
    const cfg = config(store);
    const followed = {};
    for (const [name, p] of Object.entries(cfg.projects)) if ((await modeImpl.readMode(name)).mode !== 'off') followed[name] = p;
    const say = (st, kind, project, line) => tell(st, kind, project, line, notify === undefined ? {} : { notify });
    const out = await require('./watch').pass(store, followed, { tell: say, post });
    // What the agents' own work cost (agent-usage.js): their CLIs' logs on this machine, numbers only. After the
    // commits are seen, so a commit can be tied to the session that made it. Never fails the pass.
    if (usage) { try { out.agents = require('./agent-usage').collect(store, { projects: cfg.projects }); } catch (e) { out.agents = { error: e.message }; } }
    return out;
}

// The 6 failure drills: each is a test in the factory's own suite; the result of each is kept for failure_drills.
function runDrills(store, { cwd = path.join(__dirname, '..', '..') } = {}) {
    ensure(store);
    const code = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim();
    const results = {};
    for (const [name, pattern] of Object.entries(DRILLS)) {
        const { heavyArgv, heavyLock } = require('./checker');
        const argv = heavyArgv(['npx', 'vitest', 'run', 'tests/unit/factory-', '-t', pattern], { lockFile: heavyLock(store.home), waitSeconds: 1800 });
        const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 45 * 60 * 1000 });
        const ran = /Tests\s+\d+ passed/.test(`${r.stdout}${r.stderr}`) && !/\d+ failed/.test(`${r.stdout}${r.stderr}`);
        results[name] = r.status === 0 && ran;
        store.db.prepare('INSERT INTO drills(name,ok,at,code) VALUES(?,?,?,?)').run(name, results[name] ? 1 : 0, now(), code);
    }
    return results;
}

module.exports = { STREAK_TO_ASK, DAYS_ALL_MET, METRICS, DRILLS, ensure, config, scan, replay, reconcile, value, streak, metrics, snapshot,
    daysAllMet, report, lowValue, tell, watchPass, dailyLine, weeklyLine, reconnectCard, answerReconnect, tick, runDrills, copyAt, quiet,
    parseTouched, touchedDiff, quota, card, hold, openHold, probeHold, checkSignature, localDate, shadowEnv };
