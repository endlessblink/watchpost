'use strict';

const fs = require('node:fs');
const path = require('node:path');
const REPORT = path.resolve(__dirname, '../../brainiac/data/paperbot-collection-health.json');
const SCHEMA = 'paperbot-collection-health-1';
const AGE = 30 * 60_000;
const labels = Object.freeze({
    healthy: 'RSS collection completed without a reported degradation.',
    degraded: 'RSS collection is degraded or its latest attempt failed.',
    overdue: 'No RSS collection completion within 75 minutes.',
    unknown: 'Fresh VPS journal available; no RSS collection completion is known.',
    unavailable: 'No fresh VPS collector observation.'
});

function recentTime(value, now, age = Infinity) {
    if (typeof value !== 'string' || value.length > 45 || !value.endsWith('Z')) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms <= now && now - ms <= age ? new Date(ms).toISOString() : null;
}

function readReport(file = REPORT, now = Date.now()) {
    let row = {};
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        const st = fs.fstatSync(fd);
        const buffer = Buffer.alloc(16 * 1024 + 1);
        if (st.isFile() && st.size < buffer.length) {
            const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
            if (bytes < buffer.length) row = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
        }
    } catch {
        // Unknown source is distinct from an outage.
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    if (!row || typeof row !== 'object' || row.schema !== SCHEMA) row = {};

    const completedAt = recentTime(row.last_completed_at, now);
    const lastSuccessAt = recentTime(row.last_success_at, now);
    const observedAt = recentTime(row.capture_at, now);
    const current = recentTime(row.generated_at, now, AGE) && recentTime(row.capture_at, now, AGE);
    const state = current && Object.hasOwn(labels, row.state) ? row.state : 'unavailable';
    const record = row.incident;
    const incident = record && typeof record.id === 'string' && /^[0-9a-f-]{36}$/u.test(record.id) &&
        ['open', 'recovered'].includes(record.state) && recentTime(record.opened_at, now) ? {
            id: record.id,
            state: record.state,
            openedAt: recentTime(record.opened_at, now),
            recoveredAt: recentTime(record.recovered_at, now)
        } : null;
    return {
        state, symptom: state === 'degraded' &&
            row.symptom === 'Latest logged RSS collection attempt failed.' ? row.symptom : labels[state],
        observedAt, completedAt, lastSuccessAt, incident, expectedMinutes: 30, overdueMinutes: 75,
        storedCount: completedAt && Number.isInteger(row.stored_count) && row.stored_count >= 0 &&
            row.stored_count <= 999999999 ? row.stored_count : null
    };
}

function mountPaperbotHealth(app, options = {}) {
    app.get('/api/health/paperbot-collection', (_req, res) =>
        res.set('Cache-Control', 'no-store').json(readReport(options.file, options.now?.())));
}
module.exports = { mountPaperbotHealth, readReport };
