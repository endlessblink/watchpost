'use strict';

(() => {
    const labels = {
        healthy: 'Healthy',
        degraded: 'Degraded',
        overdue: 'Overdue',
        unknown: 'Unknown',
        unavailable: 'Observation unavailable',
    };

    async function loadPaperbot() {
        const card = document.getElementById('paperbot-collection');
        const status = card.querySelector('[data-paperbot="status"]');
        const symptom = card.querySelector('[data-paperbot="symptom"]');
        const times = card.querySelector('[data-paperbot="times"]');
        const incident = card.querySelector('[data-paperbot="incident"]');
        const localTime = value => value ? new Date(value).toLocaleString() : 'not observed';
        try {
            const response = await fetch('/api/health/paperbot-collection', { cache: 'no-store' });
            if (!response.ok) throw new Error('Unavailable');
            const row = await response.json();
            const state = Object.hasOwn(labels, row.state) ? row.state : 'unavailable';
            card.dataset.state = state;
            status.textContent = labels[state];
            symptom.textContent = row.symptom;
            times.textContent = `Last completion: ${localTime(row.completedAt)}` +
                (row.storedCount === null ? '' : ` (${row.storedCount} stored)`) +
                ` · Last non-degraded success: ${localTime(row.lastSuccessAt)}` +
                ` · Observed: ${localTime(row.observedAt)}`;
            incident.textContent = row.incident ? (row.incident.state === 'open'
                ? `Incident open since ${localTime(row.incident.openedAt)}`
                : `Last incident recovered ${localTime(row.incident.recoveredAt)}`) : '';
        } catch {
            card.dataset.state = 'unavailable';
            status.textContent = labels.unavailable;
            symptom.textContent = 'Could not read the PaperBot collection status.';
            times.textContent = '';
            incident.textContent = '';
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        void loadPaperbot();
        setInterval(loadPaperbot, 60_000);
    });
})();
