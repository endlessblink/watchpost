'use strict';
// AI Work Factory: the one file a project adds (`.watchpost/factory.json`) and the "factory check" that says
// exactly what is missing. Design: docs/ai-work-factory-plan.md ("The per-project settings file").
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SETTINGS = '.watchpost/factory.json';
const CAPS = { builders: 3 };
const DEFAULT_LIMITS = { builders: 3, minutesPerTask: 60, stallMinutes: 15, spendPerTaskUsd: 5, spendPerDayUsd: 25, attempts: 3 };
const COMMAND_FIELDS = ['setup', 'check.quick', 'check.full', 'smoke', 'release', 'rollback', 'watch.command', 'liveSha'];

// A command is a shell line (run with bash in the project folder) or an argv list.
function toArgv(command) {
    if (typeof command === 'string') return ['/bin/bash', '-c', command];
    return command;
}
function commandOk(command) {
    if (typeof command === 'string') return command.trim().length > 0 && !command.includes('\0');
    return Array.isArray(command) && command.length > 0 && command.every(a => typeof a === 'string' && !a.includes('\0'));
}
function field(settings, dotted) {
    return dotted.split('.').reduce((obj, key) => (obj && typeof obj === 'object' ? obj[key] : undefined), settings);
}
// First program a command calls, so the check can say "npm is not installed" instead of failing later.
function firstProgram(command) {
    if (Array.isArray(command)) return command[0];
    const words = command.trim().replace(/^(\w+=\S*\s+)+/, '').split(/\s+/);
    const skip = new Set(['cd', 'exec', 'env', 'nice', 'timeout', 'set', 'if', '!', '(', '{']);
    for (const w of words) if (!skip.has(w) && !/^-/.test(w) && !/^\d+$/.test(w)) return w.replace(/;$/, '');
    return words[0];
}
function programExists(program, dir) {
    if (!program) return false;
    if (program.includes('/')) return fs.existsSync(path.resolve(dir, program));
    const r = spawnSync('/bin/bash', ['-c', 'command -v -- "$1"', '_', program], { cwd: dir, encoding: 'utf8' });
    return r.status === 0;
}

function settingsPath(dir) { return path.join(dir, SETTINGS); }

// Parse and validate. Returns { settings, problems } — problems are plain sentences naming the field.
function load(dir) {
    const file = settingsPath(dir);
    if (!fs.existsSync(file)) return { settings: null, problems: [`No settings file: add ${SETTINGS} (run "watchpost-factory init" to draft one).`] };
    let settings;
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { settings: null, problems: [`${SETTINGS} is not valid JSON: ${e.message}`] }; }
    return { settings: normalize(settings), problems: validate(settings) };
}

function normalize(s) {
    const out = JSON.parse(JSON.stringify(s));
    out.limits = { ...DEFAULT_LIMITS, ...(s.limits || {}) };
    out.protected = Array.isArray(s.protected) ? s.protected : [];
    out.ask_owner_when = Array.isArray(s.ask_owner_when) ? s.ask_owner_when : [];
    out.plan = s.plan || 'MASTER_PLAN.md';
    out.watch = s.watch || null;
    out.knownBroken = Array.isArray(s.knownBroken) ? s.knownBroken : [];
    return out;
}

function validate(s) {
    const p = [];
    if (!s || typeof s !== 'object' || Array.isArray(s)) return ['The settings file must be one JSON object.'];
    if (s.version !== 1) p.push('"version" must be 1.');
    if (typeof s.name !== 'string' || !/^[a-z0-9-]{1,60}$/.test(s.name)) p.push('"name" must be a short id: lowercase letters, digits and dashes.');
    for (const f of COMMAND_FIELDS) {
        const v = field(s, f);
        if (v !== undefined && v !== null && v !== '' && !commandOk(v)) p.push(`"${f}" must be a shell line or a list of words.`);
    }
    if (s.check !== undefined && (typeof s.check !== 'object' || Array.isArray(s.check))) p.push('"check" must be an object with "quick" and "full".');
    // check.lock: the project's own lock, as words put before each heavy check command; it must exit 75 while busy.
    if (s.check && s.check.lock !== undefined && !(Array.isArray(s.check.lock) && s.check.lock.length && s.check.lock.every(w => typeof w === 'string' && w && !w.includes('\0')))) p.push('"check.lock" must be a list of words put before each heavy check command (the project\'s own lock; it exits 75 while busy).');
    if (s.check && s.check.lockWaitMinutes !== undefined && !(s.check.lockWaitMinutes > 0 && s.check.lockWaitMinutes <= 120)) p.push('"check.lockWaitMinutes" must be more than 0 and at most 120.');
    if (s.watch !== undefined && s.watch !== null) {
        if (typeof s.watch !== 'object') p.push('"watch" must be an object: { command, minutes, everySeconds }.');
        else {
            if (s.watch.minutes !== undefined && !(s.watch.minutes > 0 && s.watch.minutes <= 40)) p.push('"watch.minutes" must be more than 0 and at most 40 (release and watch must fit the build manager\'s one-hour step).');
            if (s.watch.everySeconds !== undefined && !(s.watch.everySeconds >= 1 && s.watch.everySeconds <= 3600)) p.push('"watch.everySeconds" must be between 1 and 3600.');
        }
    }
    if (s.plan !== undefined && (typeof s.plan !== 'string' || path.isAbsolute(s.plan) || s.plan.split('/').includes('..'))) p.push('"plan" must be a path inside the project.');
    if (s.protected !== undefined && (!Array.isArray(s.protected) || !s.protected.every(x => typeof x === 'string' && x && !path.isAbsolute(x) && !x.split('/').includes('..')))) {
        p.push('"protected" must be a list of paths inside the project.');
    }
    if (s.limits !== undefined) {
        const l = s.limits;
        if (typeof l !== 'object' || Array.isArray(l)) p.push('"limits" must be an object.');
        else {
            if (l.builders !== undefined && !(Number.isInteger(l.builders) && l.builders >= 1 && l.builders <= CAPS.builders)) p.push(`"limits.builders" must be 1 to ${CAPS.builders} (Noam's cap).`);
            for (const k of ['minutesPerTask', 'stallMinutes', 'spendPerTaskUsd', 'spendPerDayUsd', 'attempts']) {
                if (l[k] !== undefined && !(typeof l[k] === 'number' && l[k] > 0)) p.push(`"limits.${k}" must be a positive number.`);
            }
        }
    }
    if (s.ask_owner_when !== undefined && (!Array.isArray(s.ask_owner_when) || !s.ask_owner_when.every(r => r && typeof r === 'object' && Array.isArray(r.paths) && typeof r.why === 'string'))) {
        p.push('"ask_owner_when" must be a list of { paths: [...], why: "..." }.');
    }
    if (s.knownBroken !== undefined && (!Array.isArray(s.knownBroken) || !s.knownBroken.every(k => k && typeof k.test === 'string' && typeof k.why === 'string'))) {
        p.push('"knownBroken" must be a list of { test, why }.');
    }
    if (s.agentEnv !== undefined && (!Array.isArray(s.agentEnv) || !s.agentEnv.every(x => typeof x === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(x)))) p.push('"agentEnv" must be a list of environment variable names.');
    for (const k of ['screenPaths', 'riskyPaths']) {
        if (s[k] !== undefined && (!Array.isArray(s[k]) || !s[k].every(x => typeof x === 'string' && x))) p.push(`"${k}" must be a list of paths.`);
    }
    for (const k of ['designer', 'qa', 'review', 'builder', 'planner', 'planJudge']) {
        const a = s[k];
        if (a !== undefined && !(a && typeof a.name === 'string' && a.name && commandOk(a.argv))) p.push(`"${k}" must be { name, argv }.`);
    }
    if (s.outside !== undefined) {
        const o = s.outside;
        if (!o || typeof o !== 'object' || (o.sources !== undefined && !Array.isArray(o.sources))) p.push('"outside" must be { sources: [...], signals: {...} }.');
        else for (const src of o.sources || []) {
            if (!src || typeof src.name !== 'string' || !src.name || typeof src.parse !== 'string' || !src.parse.includes('{file}')) p.push('each outside source needs a name and a "parse" command with {file}.');
            if (src?.canary && (typeof src.canary.fetch !== 'string' || !Array.isArray(src.canary.known) || !src.canary.known.length)) p.push(`outside source "${src?.name}": a canary needs "fetch" and at least one "known" record.`);
            if (src?.canary?.perDay !== undefined && !(Number.isInteger(src.canary.perDay) && src.canary.perDay >= 1 && src.canary.perDay <= 24)) p.push(`outside source "${src.name}": "canary.perDay" must be 1 to 24.`);
        }
    }
    if (s.planner && s.planJudge && s.planner.name === s.planJudge.name) p.push('"planJudge" must be a different agent from "planner".');
    if (s.qa && s.builder && s.qa.name === s.builder.name) p.push('"qa" must be a different agent from "builder".');
    if (s.review && s.builder && s.review.name === s.builder.name) p.push('"review" must be a different agent from "builder".');
    return p;
}

// Rough count of test files, so a project whose "full check" tests nothing is not called ready.
function countTests(dir) {
    const r = spawnSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return 0;
    return r.stdout.split('\n').filter(f => /(^|\/)(tests?|__tests__|spec)\/.+\.(js|ts|mjs|cjs|py|go|rs|rb|sh)$|\.(test|spec)\.(js|ts|mjs|cjs|tsx|jsx)$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/.test(f)).length;
}

// The factory check. Every item: { level: 'ok' | 'missing' | 'warn', say }.
// ready = no 'missing'. Warnings are said plainly but do not block.
function inspect(dir, { run = false } = {}) {
    const items = [];
    const ok = say => items.push({ level: 'ok', say });
    const missing = say => items.push({ level: 'missing', say });
    const warn = say => items.push({ level: 'warn', say });
    dir = path.resolve(dir);

    if (!fs.existsSync(dir)) return { dir, ready: false, items: [{ level: 'missing', say: `Folder not found: ${dir}` }] };
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
    if (top.status !== 0) missing('Not a git project: the factory needs saved history to test and undo exact changes.');
    else ok('Git project.');

    const { settings, problems } = load(dir);
    if (!settings) { for (const p of problems) missing(p); return { dir, ready: false, items }; }
    for (const p of problems) missing(p);
    if (!problems.length) ok(`${SETTINGS} is valid.`);

    const planFile = path.join(dir, settings.plan);
    if (fs.existsSync(planFile)) ok(`Plan file found: ${settings.plan}.`);
    else missing(`Plan file not found: ${settings.plan}. The plan file is the one task list.`);

    let setupRan = false;
    const need = (f, why) => {
        const v = field(settings, f);
        if (v === undefined || v === null || v === '') { missing(`No "${f}": ${why}`); return null; }
        if (!commandOk(v)) return null;
        const prog = firstProgram(v);
        if (!programExists(prog, dir)) {
            // A program inside the project (e.g. .venv/bin/python) is made by the setup step on every fresh copy.
            const madeBySetup = f !== 'setup' && settings.setup && prog && !path.isAbsolute(prog) && prog.includes('/') && !prog.startsWith('..');
            if (madeBySetup && !run) { warn(`"${f}" calls "${prog}", which the setup step makes (not run here; use --run to try it).`); return v; }
            if (!madeBySetup) { missing(`"${f}" calls "${prog}", which is not installed or not found.`); return null; }
            if (!setupRan) {
                setupRan = true;
                const s = toArgv(settings.setup);
                const r = spawnSync(s[0], s.slice(1), { cwd: dir, encoding: 'utf8', timeout: 10 * 60 * 1000 });
                if (r.status !== 0) missing(`The setup step failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' / ')}`);
            }
            if (!programExists(prog, dir)) { missing(`"${f}" calls "${prog}", which the setup step did not make.`); return null; }
        }
        ok(`"${f}" set (${prog}).`);
        return v;
    };
    need('setup', 'how to prepare a fresh copy of the project.');
    const quick = need('check.quick', 'a fast test command (under two minutes) is required.');
    const full = need('check.full', 'a full test command for one exact change is required. Without it nothing can be called checked.');
    // Something that goes live must prove it starts; a library that never goes live by itself may skip it.
    if (settings.release || (settings.smoke !== undefined && settings.smoke !== null && settings.smoke !== '')) need('smoke', 'how to start the thing and prove it responds.');
    else warn('No "smoke": nothing proves the thing starts. Required before it can go live by itself.');

    const tests = countTests(dir);
    if (tests === 0) missing('No test files found in the project. Its checks would prove nothing.');
    else if (tests < 5) warn(`Only ${tests} test file(s): the factory is only as reliable as these checks.`);
    else ok(`${tests} test files.`);

    if (settings.release) {
        need('release', 'how to put one exact change live.');
        need('rollback', 'how to undo the last release. A release that cannot be undone needs Noam every time.');
        if (!settings.watch || !settings.watch.command) missing('No "watch.command": after a release the factory must be able to tell it is still healthy.');
        else need('watch.command', 'how to tell, after release, that it is still healthy.');
    } else {
        warn('No "release": changes stop at "checked and ready" and never go live by themselves.');
    }

    const testLike = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.test\.|_test\./;
    if (!settings.protected.length) missing('No "protected" paths: builders could edit the checks that judge them.');
    else if (!settings.protected.some(p => testLike.test(p) || p.startsWith('tests') || p.startsWith('test'))) warn('"protected" does not cover the test folder: builders could edit the checks that judge them.');
    else ok(`Protected from builders: ${settings.protected.join(', ')}.`);
    if (!settings.protected.includes(SETTINGS)) warn(`"protected" should include ${SETTINGS} itself.`);

    const inside = require('./agent-env').insideAgentSession();
    if (inside.length) warn(`This check runs inside an agent session (${inside.join(', ')}). The factory starts its agents with a clean environment so they are not mistaken for this session; start the factory from a plain terminal or service when you can.`);
    const l = settings.limits;
    ok(`Limits: ${l.builders} builder(s), ${l.minutesPerTask} min and $${l.spendPerTaskUsd} per task, $${l.spendPerDayUsd} per day, stop after ${l.attempts} failed attempts.`);
    for (const k of settings.knownBroken) warn(`Known broken test, left out of the checks: ${k.test} (${k.why}).`);

    if (top.status === 0) {
        const ign = spawnSync('git', ['check-ignore', '-q', '.worktrees/x'], { cwd: dir });
        if (ign.status !== 0) missing('".worktrees/" is not ignored by git: builders\' private copies would show up as changes. Add it to .gitignore.');
        else ok('Private copies (.worktrees/) are ignored by git.');
    }

    if (run && quick) {
        const t0 = Date.now();
        const r = spawnSync(toArgv(quick)[0], toArgv(quick).slice(1), { cwd: dir, encoding: 'utf8', timeout: 5 * 60 * 1000 });
        const sec = Math.round((Date.now() - t0) / 1000);
        if (r.status === 0) (sec > 120 ? warn : ok)(`Quick check ran green in ${sec}s${sec > 120 ? ' (over two minutes)' : ''}.`);
        else missing(`Quick check is red right now (exit ${r.status}, ${sec}s). Nothing can pass until it is green.`);
    }
    void full;
    return { dir, name: settings.name, ready: !items.some(i => i.level === 'missing'), items };
}

function format(result) {
    const mark = { ok: 'ok     ', missing: 'MISSING', warn: 'warn   ' };
    const lines = [`Factory check: ${result.dir}`, ...result.items.map(i => `  ${mark[i.level]} ${i.say}`)];
    lines.push(result.ready ? 'READY: the factory can run on this project.' : 'NOT READY: fix the MISSING lines above.');
    return lines.join('\n');
}

module.exports = { SETTINGS, DEFAULT_LIMITS, load, validate, normalize, inspect, format, toArgv, commandOk, settingsPath, firstProgram };
