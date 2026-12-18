'use strict';
// Native hosts own their processes. Presence is separate from a task lease.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sync = require('./task-sync');
const { writeHeaders } = require('./write-key');

async function heartbeat(cfg, project, agent) {
    if (!cfg.baseUrl) return { ok: false, kind: 'configuration' };
    const left = cfg.deadlineAt ? cfg.deadlineAt - Date.now() : cfg.requestTimeoutMs;
    if (left <= 0) return { ok: false, kind: 'transport_unavailable' };
    try {
        const r = await fetch(`${cfg.baseUrl}/api/sessions/heartbeat`, { method: 'POST',
            headers: { 'content-type': 'application/json', ...writeHeaders() },
            body: JSON.stringify({ sid: agent, agent, cwd: project }),
            signal: AbortSignal.timeout(Math.max(1, Math.min(left, cfg.requestTimeoutMs))) });
        if (!r.ok) { await r.body?.cancel(); return { ok: false, kind: 'refused', status: r.status }; }
        let text = '', size = 0;
        for await (const chunk of r.body) {
            size += chunk.length;
            if (size > 16384) return { ok: false, kind: 'invalid_response' };
            text += Buffer.from(chunk).toString('utf8');
        }
        let ack; try { ack = JSON.parse(text); } catch { return { ok: false, kind: 'invalid_response' }; }
        const ok = ack?.ok === true && ack.sid === agent && Number.isFinite(ack.lastSeenMs) && ack.lastSeenMs > 0;
        return { ok, kind: ok ? 'ok' : 'invalid_response', status: r.status };
    } catch (e) {
        const transport = ['AbortError', 'TimeoutError'].includes(e.name) || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(e.cause?.code || e.code);
        return { ok: false, kind: transport ? 'transport_unavailable' : 'configuration' };
    }
}

function strictReceipts(cfg, agent) {
    const dir = path.join(cfg.home, 'leases', agent.replace(/[^A-Za-z0-9._:-]/g, '_').replace(/:/g, '__'));
    let names; try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter(name => name.endsWith('.json')).map(name => {
        const file = path.join(dir, name);
        if (!fs.lstatSync(file).isFile()) throw Error('Invalid receipt');
        const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!receipt || receipt.agent !== agent || typeof receipt.token !== 'string' || !receipt.token ||
            typeof receipt.id !== 'string' || !receipt.id || typeof receipt.project !== 'string' || !receipt.project ||
            !Number.isInteger(receipt.generation) || receipt.generation < 1) throw Error('Invalid receipt');
        return receipt;
    });
}

function observationFile(cfg, project, agent) {
    return path.join(cfg.home, 'lifecycle', createHash('sha256').update(`${project}\0${agent}`).digest('hex') + '.json');
}
function save(file, result) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify(result), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
    finally { try { fs.unlinkSync(temporary); } catch { /* renamed */ } }
}
function failureState(failure) { return failure?.kind === 'transport_unavailable' ? 'unavailable' : 'refused'; }

async function lifecycle(cfg, phase, project, agent, { interactiveConnect = false } = {}) {
    const result = { version: 1, phase, state: 'refused', presence: 'unconfirmed', remotePresence: 'unconfirmed',
        ownershipVerified: false, lastVerifiedAt: null, error: null };
    if (!['enroll', 'pulse', 'exit'].includes(phase) || !path.isAbsolute(project || '') ||
        !/^[a-z][a-z0-9-]*:[A-Za-z0-9._-]{1,120}$/.test(agent || '')) {
        return { code: 2, json: { ...result, error: 'Explicit absolute project and provider:run identity are required.' } };
    }
    let file, previous;
    try {
        project = fs.realpathSync(project);
        if (!fs.statSync(project).isDirectory()) throw Error('project');
        file = observationFile(cfg, project, agent);
        try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        result.lastVerifiedAt = previous?.lastVerifiedAt || null;
        if (phase === 'exit') {
            // Local lifecycle only. Remote heartbeat expires naturally; leases remain untouched.
            Object.assign(result, { state: previous?.state || 'unavailable', presence: 'ended', error: previous?.error || null });
            save(file, result);
            return { code: 0, json: result };
        }
        // Canonical project context can exceed the native host's startup allowance.
        // Only an explicit interactive connection gets a longer total wait.
        const budgetMs = phase === 'enroll' && interactiveConnect ? 5000 : 800;
        const bounded = { ...cfg, deadlineAt: Date.now() + budgetMs,
            requestTimeoutMs: Math.min(cfg.requestTimeoutMs, budgetMs, 3000), claimTimeoutMs: budgetMs };
        const registered = await heartbeat(bounded, project, agent);
        if (registered.ok) result.presence = result.remotePresence = 'registered';
        if (!registered.ok) result.state = failureState(registered);
        else if (phase === 'enroll') {
            const context = await sync.contextOp(bounded, { project, agent });
            result.state = context.code === 0 ? 'online' : failureState(context.failure);
            if (context.code === 0) result.context = { project: context.project, tasks: context.json.tasks.length,
                candidates: context.json.candidates.length, observedAt: context.json.observed_at || new Date().toISOString() };
        } else {
            // A malformed receipt is not confirmed ownership. Do not renew any from an untrusted set.
            strictReceipts(cfg, agent);
            const renewed = await sync.touchAll({ ...bounded, verifyLeaseAck: true }, agent);
            result.state = renewed.leases.some(l => l.code !== 0 && failureState(l.failure) === 'refused') ? 'refused'
                : renewed.leases.some(l => l.code !== 0) ? 'unavailable' : 'online';
            result.ownershipVerified = renewed.leases.length > 0 && renewed.leases.every(l => l.code === 0);
        }
        if (result.state === 'online') result.lastVerifiedAt = new Date().toISOString();
        else result.error = result.state === 'unavailable' ? 'Watchpost unavailable; coordination is unverified. Offline work requires explicit admission.'
            : 'Watchpost coordination refused or invalid; no task ownership or offline admission granted.';
        save(file, result);
        return { code: result.state === 'online' ? 0 : result.state === 'unavailable' ? 4 : 2, json: result };
    } catch {
        Object.assign(result, { state: 'refused', ownershipVerified: false, error: 'Lifecycle observation could not be checked or saved; coordination is unverified.' });
        if (file) { try { save(file, result); } catch { /* JSON result still reports failed persistence. */ } }
        return { code: 2, json: result };
    }
}

module.exports = { heartbeat, lifecycle };
