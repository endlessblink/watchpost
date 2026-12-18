'use strict';
// Local evidence only. This journal never enters the task outbox or grants central ownership.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const sync = require('./task-sync');
const active = j => ['uncoordinated', 'conflict'].includes(j.status);
const now = () => new Date().toISOString();
const bad = error => ({ code: 2, error: error.message || String(error) });
function git(cwd, ...args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function identity(project) {
    const commonDir = fs.realpathSync(git(project, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    const worktrees = git(project, 'worktree', 'list', '--porcelain');
    const first = /^worktree (.+)$/m.exec(worktrees);
    if (!first) throw Error('Cannot identify the main project checkout');
    return { commonDir, project: fs.realpathSync(first[1]) };
}
function agentOf(op) {
    const agent = sync.agentIdentity(op.agent);
    if (!/^[a-z][a-z0-9_-]*:[A-Za-z0-9._:-]+$/i.test(agent)) throw Error('Use a unique agent identity: <provider>:<session>');
    return agent;
}
function folder(cfg) { return path.join(cfg.home, 'offline'); }
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
function fileFor(cfg, commonDir, agent) {
    return path.join(folder(cfg), hash(commonDir) + '-' + hash(agent) + '.json');
}
function read(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const j = JSON.parse(text);
    if (j.version !== 1 || !j.commonDir || !j.agent || !j.worktree || !Array.isArray(j.events) || !['uncoordinated', 'conflict', 'reconciled'].includes(j.status)) throw Error('Invalid offline journal; preserve it and repair before publishing');
    return j;
}
function save(cfg, j) {
    const file = fileFor(cfg, j.commonDir, j.agent), tmp = file + '.' + crypto.randomUUID() + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(j, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    const dir = fs.openSync(folder(cfg), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}
function lock(cfg, commonDir) {
    fs.mkdirSync(folder(cfg), { recursive: true, mode: 0o700 });
    // flock is attached to the shared open-file description inherited by descriptor 3.
    // The parent retains that description after flock exits; process death releases it.
    const fd = fs.openSync(path.join(folder(cfg), hash(commonDir) + '.lock'), 'a', 0o600);
    const result = spawnSync('flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (result.status !== 0) { fs.closeSync(fd); throw Error(result.error ? 'Cannot acquire the offline journal OS lock' : 'Another offline journal operation is active; retry'); }
    return () => fs.closeSync(fd);
}
function activeForProject(cfg, project) {
    if (!fs.existsSync(folder(cfg))) return [];
    let ident;
    try { ident = identity(project); } catch (e) {
        // Offline admission requires Git. Non-Git legacy queue targets have no offline session.
        if (!fs.existsSync(path.join(project, '.git'))) return [];
        throw e;
    }
    const prefix = hash(ident.commonDir) + '-';
    const entries = fs.readdirSync(folder(cfg)).filter(n => n.startsWith(prefix) && n.endsWith('.json')).map(n => read(path.join(folder(cfg), n))).filter(active);
    return entries.filter(j => j.commonDir === ident.commonDir);
}
function isProvisional(cfg, { project, agent, worktree } = {}) {
    return activeForProject(cfg, project).some(j => (!agent && !worktree) || (agent && j.agent === agent) || (worktree && fs.realpathSync(worktree) === j.worktree));
}
function inspect(cfg, op) {
    const { commonDir } = identity(op.project);
    return read(fileFor(cfg, commonDir, agentOf(op)));
}
function location(op, clean = false) {
    const ident = identity(op.project), worktree = fs.realpathSync(op.worktree || op.project);
    if (identity(worktree).commonDir !== ident.commonDir) throw Error('Worktree belongs to another project');
    if (fs.realpathSync(git(worktree, 'rev-parse', '--show-toplevel')) !== worktree) throw Error('Use the worktree root');
    if (worktree === ident.project || !worktree.startsWith(path.join(ident.project, '.worktrees') + path.sep)) throw Error('Offline work requires a separate worktree inside the project .worktrees directory');
    const branch = git(worktree, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    if (['main', 'master'].includes(branch)) throw Error('Offline work cannot use main or master');
    if (clean && git(worktree, 'status', '--porcelain')) throw Error('Initial offline worktree must be clean; preserve existing changes in a local checkpoint first');
    return { ...ident, worktree, branch, base: git(worktree, 'rev-parse', 'HEAD') };
}
function event(j, kind, note, extra = {}) {
    j.updatedAt = now(); j.events.push({ at: j.updatedAt, kind, note: note || '', ...extra });
}
async function begin(cfg, op, api = sync) {
    try {
        const agent = agentOf(op), loc = location(op);
        const probe = await api.contextOp(cfg, { project: loc.project, agent, id: op.id });
        if (probe.failure?.kind !== 'transport_unavailable' || probe.failure.operation !== 'read' || probe.failure.outcomeUnknown) {
            return { code: probe.code || 2, error: 'Offline preparation requires a verified transport outage from a read probe; refusals and healthy service do not qualify', failure: probe.failure };
        }
        const unlock = lock(cfg, loc.commonDir);
        try {
            const existing = read(fileFor(cfg, loc.commonDir, agent));
            if (existing && active(existing)) {
                if (existing.status === 'conflict') return { code: 3, error: 'Known ownership or scope conflict remains; preserve local work and reconcile when Watchpost returns', json: existing };
                if (existing.worktree !== loc.worktree || (op.id && existing.taskId && op.id !== existing.taskId)) throw Error('This agent already has provisional work elsewhere; inspect its journal');
                return { code: 0, json: existing };
            }
            location(op, true);
            if (activeForProject(cfg, loc.project).some(j => j.worktree === loc.worktree)) throw Error('Another agent has provisional work in this worktree');
            const cached = sync.cachedContext(cfg, loc.project);
            const task = cached?.context?.tasks?.find(t => t.id === op.id || t.aliases?.includes(op.id));
            const receipt = sync.myLeases(cfg, agent).find(l => l.project === cached?.project && (l.id === op.id || l.aliases?.includes(op.id)));
            if (task?.lease?.holder && task.lease.holder !== agent && (!receipt || receipt.savedAt <= task.cached_at)) throw Error('Last known ownership belongs to another agent; offline work cannot bypass it');
            if (task?.blockers?.some(b => ['closed', 'scope_changed'].includes(b))) throw Error('Last known task scope is closed or changed; investigate before preparing work');
            const j = { version: 1, operationId: crypto.randomUUID(), ...loc, agent, taskId: task?.id || op.id || null,
                status: 'uncoordinated', createdAt: now(), updatedAt: now(), failure: probe.failure,
                taskEvidence: task ? { id: task.id, scope_sha256: task.scope_sha256, scope_revision: task.scope_revision, observedAt: task.cached_at } : null,
                priorLease: receipt ? { generation: receipt.generation, expires_at: receipt.expires_at, savedAt: receipt.savedAt } : null,
                previous: existing || null, events: [] };
            event(j, 'begin', op.note || 'Local preparation only; central ownership is unconfirmed'); save(cfg, j);
            return { code: 0, json: j };
        } finally { unlock(); }
    } catch (e) { return bad(e); }
}
function record(cfg, op) {
    try {
        if (!String(op.note || '').trim()) throw Error('A progress note is required');
        const unlock = lock(cfg, identity(op.project).commonDir);
        try {
            const j = inspect(cfg, op); if (!j || !active(j)) throw Error('No provisional work for this agent');
            const loc = location({ ...op, worktree: op.worktree || j.worktree });
            if (j.worktree !== loc.worktree || j.branch !== loc.branch) throw Error('Provisional worktree or branch changed');
            event(j, 'progress', op.note, { head: loc.base }); save(cfg, j); return { code: 0, json: j };
        } finally { unlock(); }
    } catch (e) { return bad(e); }
}
async function recover(cfg, op, api = sync) {
    let unlock;
    try {
        const actor = agentOf(op);
        unlock = lock(cfg, identity(op.project).commonDir);
        const j = inspect(cfg, { ...op, agent: op.fromAgent || actor }); if (!j || !active(j)) throw Error('No provisional work for the recorded agent');
        if (op.fromAgent && !op.worktree) throw Error('Adopting recorded work requires its explicit current worktree');
        const loc = location({ ...op, worktree: op.worktree || j.worktree });
        if (loc.worktree !== j.worktree || loc.branch !== j.branch) throw Error('Provisional worktree or branch changed');
        const id = op.id || j.taskId; if (!id) throw Error('Recovery requires an explicit task ID');
        if (actor !== j.agent) { event(j, 'adoption_attempt', 'Explicit recovery by another agent; original ownership is not inherited', { actor }); save(cfg, j); }
        const context = await api.contextOp(cfg, { project: j.project, agent: actor, id });
        if (context.code !== 0) { event(j, 'recovery_deferred', context.error, { failure: context.failure }); save(cfg, j); return { ...context, json: j }; }
        const task = context.json?.tasks?.find(t => t.id === id || t.aliases?.includes(id));
        let conflict = !task ? 'Fresh task context did not identify this task' : null;
        if (j.taskId && task && task.id !== j.taskId && !task.aliases?.includes(j.taskId)) conflict = 'Recovery task differs from the recorded task';
        if (j.taskEvidence?.scope_sha256 && (task?.scope_sha256 !== j.taskEvidence.scope_sha256 || task?.scope_revision !== j.taskEvidence.scope_revision)) conflict = 'Canonical task scope changed during offline work';
        if (task?.blockers?.some(b => ['held', 'closed', 'scope_changed', 'unfinished_dependencies', 'reserved', 'status_not_ready'].includes(b)) && task?.lease?.holder !== actor) conflict = 'Fresh task context blocks ownership; preserve local work for review';
        if (conflict) { j.status = 'conflict'; event(j, 'conflict', conflict); save(cfg, j); return { code: 3, error: conflict, json: j }; }
        const claim = await api.claimOp(cfg, { kind: 'claim', project: j.project, agent: actor, id, why: 'Reconcile isolated offline preparation' });
        if (claim.code !== 0 || !claim.json?.token || claim.json.holder !== actor || !Number.isSafeInteger(claim.json.generation)) {
            if (claim.code === 3) j.status = 'conflict';
            event(j, 'recovery_deferred', claim.error || 'Ownership response not confirmed', { failure: claim.failure }); save(cfg, j);
            return { ...claim, code: claim.code || 2, json: j };
        }
        // A claim is authoritative, but its task may have changed since the preflight.
        // Preserve its real client receipt even when the subsequent scope proof fails.
        const checked = await api.contextOp(cfg, { project: j.project, agent: actor, id: claim.json.id });
        const current = checked.json?.tasks?.find(t => t.id === claim.json.id || t.aliases?.includes(claim.json.id));
        const expectedScope = j.taskEvidence?.scope_sha256 ? j.taskEvidence : task;
        if (checked.code !== 0 || !current || (expectedScope.scope_sha256 && (current.scope_sha256 !== expectedScope.scope_sha256 || current.scope_revision !== expectedScope.scope_revision))) {
            j.status = 'conflict'; event(j, 'conflict', 'A real claim was received but its current task scope could not be confirmed; receipt retained, do not publish', { failure: checked.failure }); save(cfg, j);
            return { code: 3, error: j.events.at(-1).note, json: j, failure: checked.failure };
        }
        const progress = j.events.filter(e => ['begin', 'progress'].includes(e.kind)).map(e => e.note).join('\n');
        const touched = await api.claimOp(cfg, { kind: 'touch', project: j.project, agent: actor, id: claim.json.id,
            token: claim.json.token, branch: j.branch, worktree: j.worktree, note: progress || 'Offline preparation recovered', next: 'Review local changes and run required checks' });
        if (touched.code !== 0) {
            if (touched.code === 3) j.status = 'conflict';
            event(j, 'recovery_deferred', 'Real claim received but saved progress was not confirmed centrally; do not publish', { failure: touched.failure }); save(cfg, j);
            return { ...touched, json: j };
        }
        j.status = 'reconciled'; j.taskId = claim.json.id; j.recoveredBy = actor;
        j.ownership = { project: claim.project || context.project, id: claim.json.id, displayId: claim.json.aliases?.find(id => !id.includes('.')) || claim.json.id,
            holder: claim.json.holder, generation: claim.json.generation, confirmedAt: now() };
        event(j, 'reconciled', 'Real ownership confirmed; inspect local changes and run required checks before publication', { head: loc.base, actor });
        save(cfg, j); return { code: 0, json: j };
    } catch (e) { return bad(e); } finally { if (unlock) unlock(); }
}
module.exports = { begin, record, inspect, recover, activeForProject, isProvisional };
