'use strict';
// AI Work Factory, stage 2: the work contract. Each task's "done" is written down before work starts, in a form a
// machine can run, and kept outside the builder's copy (the builder never sees the hidden checks). After the
// work, any change to a protected path or to where a hidden check goes is tampering and the task is rejected.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { toArgv, commandOk } = require('./settings');
const { now } = require('./store');

const git = (repo, ...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
    return r.stdout;
};
const TASK_ID = /^[A-Z][A-Z0-9]*-\d+$/;

function covers(prefix, file) {
    const p = prefix.replace(/^\.\//, '');
    return p.endsWith('/') ? file.startsWith(p) : file === p || file.startsWith(p + '/');
}
function contractDir(store, project, task) { return path.join(store.projectDir(project), 'contracts', task); }

// Write the contract. `done` = [{ name, run }] commands that must pass; `hidden` = [{ path, content }] check files
// the builder must not see; `touches` = paths the task is expected to change (used by the dispatcher).
function createContract(store, { project, repo, settings, task, title = '', base, done, hidden = [], touches = [], kind = null, scenarios = [] }) {
    if (!TASK_ID.test(task)) throw new Error(`Not a task id: ${task}`);
    if (!Array.isArray(done) || !done.length || !done.every(d => d && typeof d.name === 'string' && commandOk(d.run))) {
        throw new Error('A contract needs at least one "done" check: { name, run }.');
    }
    for (const h of hidden) {
        if (!h || typeof h.path !== 'string' || path.isAbsolute(h.path) || h.path.split('/').includes('..') || typeof h.content !== 'string') {
            throw new Error('Hidden check files need a path inside the project and content.');
        }
    }
    base = git(repo, 'rev-parse', `${base || 'HEAD'}^{commit}`).trim();
    const dir = contractDir(store, project, task);
    if (fs.existsSync(path.join(dir, 'contract.json'))) throw new Error(`${task} already has a contract; it is written once, before work.`);
    fs.mkdirSync(path.join(dir, 'hidden'), { recursive: true, mode: 0o700 });
    const protectedPaths = [...new Set([...(settings.protected || []), '.watchpost/factory.json'])];
    // Fingerprint of every protected file at the starting point: a rename or an edit both change it.
    const hashes = {};
    const listed = protectedPaths.length ? git(repo, 'ls-tree', '-r', base, '--', ...protectedPaths.map(p => p.replace(/\/$/, ''))) : '';
    for (const line of listed.split('\n').filter(Boolean)) {
        const [meta, file] = line.split('\t');
        hashes[file] = meta.split(' ')[2];
    }
    for (const h of hidden) {
        const target = path.join(dir, 'hidden', h.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, h.content, { mode: 0o600 });
    }
    // Kind and route come from rules on the files it touches; a planner's suggestion can only make it stricter.
    const roles = require('./roles');
    const ruled = roles.kindOf(touches, settings);
    const finalKind = roles.stricter(ruled, kind);
    const contract = { task, title, project, base, written_at: now(), done, hidden: hidden.map(h => h.path), touches, protected: protectedPaths, hashes,
        ask_owner_when: settings.ask_owner_when || [], kind: finalKind, plannerKind: kind || null, route: roles.routeFor(finalKind, settings), scenarios };
    fs.writeFileSync(path.join(dir, 'contract.json'), JSON.stringify(contract, null, 2), { mode: 0o600 });
    store.event(project, task, 'contract', `${done.length} done check(s), ${hidden.length} hidden file(s), ${Object.keys(hashes).length} protected file(s)`);
    return contract;
}

// The only later change a contract allows: a stricter kind and route (never looser), decided by the router.
function tightenContract(store, project, task, kind, settings) {
    const roles = require('./roles');
    const c = loadContract(store, project, task);
    const k = roles.stricter(c.kind || 'code', kind);
    if (k === c.kind) return c;
    const next = { ...c, kind: k, route: roles.routeFor(k, settings), tightened_at: now(), tightened_from: c.kind };
    fs.writeFileSync(path.join(contractDir(store, project, task), 'contract.json'), JSON.stringify(next, null, 2), { mode: 0o600 });
    store.event(project, task, 'rerouted', `${c.kind} -> ${k} (files actually changed)`);
    return next;
}
function loadContract(store, project, task) {
    const file = path.join(contractDir(store, project, task), 'contract.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function changedFiles(repo, base, head) {
    return git(repo, 'diff', '--name-status', '--no-renames', base, head).split('\n').filter(Boolean).map(line => {
        const [code, file] = line.split('\t');
        return { file, how: code === 'D' ? 'deleted' : code === 'A' ? 'added' : 'edited' };
    });
}

// Every way the builder's result breaks the contract's protection. Empty = clean. `base` is where the run started:
// a run starts from the newest private line, which may hold the owner's own later commits to protected files
// (8.12.2026 Desk: his factory-settings commits on the pilot branch read as the builder's edits); those are not the
// builder's, so the diff and the fingerprint are taken from the run's own start.
function tampering(contract, repo, head, base = contract.base) {
    const found = [];
    for (const c of changedFiles(repo, base, head)) {
        if (contract.protected.some(p => covers(p, c.file))) found.push(`${c.how} protected ${c.file}`);
        else if (contract.hidden.includes(c.file)) found.push(`${c.how} ${c.file}, where a hidden check goes`);
    }
    // Second line of defence: protected files whose content differs from the fingerprint (whatever the diff said).
    const fingerprint = commit => {
        const at = {};
        const listed = git(repo, 'ls-tree', '-r', commit, '--', ...contract.protected.map(p => p.replace(/\/$/, ''))).split('\n').filter(Boolean);
        for (const line of listed) { const [meta, file] = line.split('\t'); at[file] = meta.split(' ')[2]; }
        return at;
    };
    const at = fingerprint(head);
    const expected = base === contract.base ? contract.hashes : fingerprint(base);
    for (const [file, hash] of Object.entries(expected)) {
        const msg = at[file] === undefined ? `deleted protected ${file}` : at[file] !== hash ? `edited protected ${file}` : null;
        if (msg && !found.includes(msg)) found.push(msg);
    }
    return found;
}

// Paths that need Noam before the change may go further (safety stops from the settings file).
function ownerStops(contract, repo, head, base = contract.base) {
    const files = changedFiles(repo, base, head).map(c => c.file);
    const stops = [];
    for (const rule of contract.ask_owner_when) {
        const hit = files.filter(f => rule.paths.some(p => covers(p, f)));
        if (hit.length) stops.push(`${rule.why} (${hit.slice(0, 5).join(', ')})`);
    }
    return stops;
}

const BUSY = /REFUSED: the release of \S+ runs since .*\(wait for (\S+) to go\)/;
const busyWaitMs = () => 1000 * Number(process.env.FACTORY_BUSY_WAIT_SECONDS || 3 * 3600);
const busyPollSeconds = () => Number(process.env.FACTORY_BUSY_POLL_SECONDS || 20);
// Put the hidden checks into a fresh copy and run every "done" check there. Used by the checker, never the builder.
function runDone(store, contract, copy, { timeoutSeconds = 900, env = {} } = {}) {
    const hiddenRoot = path.join(contractDir(store, contract.project, contract.task), 'hidden');
    for (const rel of contract.hidden) {
        const target = path.join(copy, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(hiddenRoot, rel), target);
    }
    const results = [];
    for (const check of contract.done) {
        const argv = toArgv(check.run);
        const t0 = Date.now();
        const once = () => spawnSync(argv[0], argv.slice(1), { cwd: copy, encoding: 'utf8', timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env, ...env, FACTORY_TASK: contract.task } });
        let r = once();
        // The project refused to run it beside one of its own releases ("... (wait for FILE to go)"): that is no verdict on the
        // change. Wait for that release to end and run it again (8.12.2026 Desk; same rule as the release-check runner).
        for (const until = Date.now() + busyWaitMs(); r.status !== 0 && Date.now() < until;) {
            const busy = BUSY.exec(`${r.stdout || ''}${r.stderr || ''}`);
            if (!busy) break;
            while (fs.existsSync(busy[1]) && Date.now() < until) spawnSync('sleep', [String(busyPollSeconds())]);
            r = once();
        }
        results.push({ name: check.name, ok: r.status === 0, exit: r.status, seconds: Math.round((Date.now() - t0) / 100) / 10,
            tail: `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-40).join('\n') });
    }
    return results;
}

module.exports = { createContract, loadContract, tightenContract, tampering, ownerStops, runDone, changedFiles, covers, contractDir };
