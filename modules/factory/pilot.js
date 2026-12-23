'use strict';

// Fixed, local, read-only projection. The report path never comes from a request.
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { watchpostDir } = require('../../lib/paths');

const DEFAULT_PILOT_FILE = path.resolve(watchpostDir(), '../brainiac/reports/factory-pilot-latest.json');
const MAX_BYTES = 64 * 1024;
const MAX_AGE_MS = 36 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const PROJECTS = new Set(['flowstate', 'rough-cut']);
const STATUSES = new Set(['ok', 'failure', 'unknown']);
const unknown = reason => ({ status: 'unknown', reason, report: null });

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const string = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max
    && x.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(x);
const id = x => string(x, 100) && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(x);
const date = (x, utc = false) => {
    if (typeof x !== 'string') return false;
    const p = x.match(/^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
    if (!p || (utc && !['Z', '+00:00'].includes(p[7])) || !Number.isFinite(Date.parse(x))) return false;
    // Date.parse may silently normalize dates such as February 30.
    const calendar = new Date(`${p[1]}-${p[2]}-${p[3]}T00:00:00Z`);
    return Number.isFinite(calendar.valueOf()) && calendar.toISOString().slice(0, 10) === x.slice(0, 10);
};
const dateOrNull = x => x === null || date(x);
const bounded = (x, max) => Array.isArray(x) && x.length <= max;

function validatedProjection(raw) {
    if (!record(raw) || raw.schema !== 'factory-pilot-1' || !date(raw.generated_at, true)) return null;
    const inv = raw.inventory;
    if (!record(inv) || !STATUSES.has(inv.status) || !dateOrNull(inv.observed_at)
        || !(inv.projects_seen === null || (Number.isSafeInteger(inv.projects_seen) && inv.projects_seen >= 0))) return null;
    const projects = [];
    const projectIds = new Set();
    if (!bounded(raw.projects, PROJECTS.size) || raw.projects.length !== PROJECTS.size) return null;
    for (const p of raw.projects) {
        if (!record(p) || !PROJECTS.has(p.id) || projectIds.has(p.id) || !string(p.label, 120)
            || !STATUSES.has(p.status) || !bounded(p.checks, 12)) return null;
        projectIds.add(p.id);
        const checks = [];
        const checkIds = new Set();
        for (const c of p.checks) {
            if (!record(c) || !id(c.id) || checkIds.has(c.id) || !string(c.label, 120) || !STATUSES.has(c.status)
                || !string(c.evidence, 500) || !dateOrNull(c.observed_at)) return null;
            checkIds.add(c.id);
            checks.push({ id: c.id, label: c.label, status: c.status, evidence: c.evidence, observed_at: c.observed_at });
        }
        projects.push({ id: p.id, label: p.label, status: p.status, checks });
    }
    if (!bounded(raw.findings, 30)) return null;
    const findings = [];
    const findingIds = new Set();
    for (const f of raw.findings) {
        if (!record(f) || !id(f.id) || findingIds.has(f.id) || !string(f.project, 120)
            || !['new', 'persistent'].includes(f.change) || !string(f.evidence, 500)) return null;
        findingIds.add(f.id);
        findings.push({ id: f.id, project: f.project, change: f.change, evidence: f.evidence });
    }
    const repair = raw.repair;
    if (!record(repair) || repair.mode !== 'approval-required' || repair.max_jobs !== 3 || repair.executor !== 'unselected') return null;
    return {
        schema: raw.schema, generated_at: raw.generated_at,
        inventory: { status: inv.status, projects_seen: inv.projects_seen, observed_at: inv.observed_at },
        projects, findings, repair: { mode: 'approval-required', max_jobs: 3, executor: 'unselected' },
    };
}

function readPilot(file = DEFAULT_PILOT_FILE, { now = Date.now() } = {}) {
    let fd;
    let text;
    try {
        // Nonblocking open prevents a mistaken FIFO from tying up the local HTTP server.
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        const stats = fs.fstatSync(fd);
        if (!stats.isFile() || stats.size > MAX_BYTES) return unknown('invalid');
        const bytes = Buffer.alloc(MAX_BYTES + 1);
        let length = 0;
        while (length < bytes.length) {
            const n = fs.readSync(fd, bytes, length, bytes.length - length, null);
            if (n === 0) break;
            length += n;
        }
        if (length > MAX_BYTES) return unknown('invalid');
        text = bytes.subarray(0, length);
    } catch (e) {
        return unknown(e.code === 'ENOENT' ? 'missing' : e.code === 'ELOOP' ? 'invalid' : 'unreadable');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    try {
        const report = validatedProjection(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(text)));
        if (!report) return unknown('invalid');
        const age = now - Date.parse(report.generated_at);
        if (age < -FUTURE_TOLERANCE_MS) return unknown('invalid');
        if (age > MAX_AGE_MS) return unknown('stale');
        return { status: 'available', report };
    } catch {
        return unknown('invalid');
    }
}

module.exports = { readPilot };
