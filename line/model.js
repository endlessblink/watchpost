// Assembly Line screen, the parts with no page in them (21.12.2026): grouping what waits on Noam per project, ages,
// Hebrew words for the reviver. A plain script in the page (window.lineModel), a module in the tests.
(function (root) {
    const REVIVE_ACT = { recheck: 'הרצה חוזרת של הבדיקות', requeue: 'הרצה חוזרת של בדיקה שלא הסתיימה', session: 'סוכן על הענף',
        reload: 'טעינה מחדש של הרץ', 'gave up': 'ויתר, מחכה לך', resolved: 'חזר לזוז', 'session ended': 'הסוכן סיים' };
    const REVIVE_CLASS = { green: 'ירוק ולא מוזג', red: 'אדום', 'never-ran': 'בדיקה שלא הסתיימה', 'owner-gone': 'אין מי שמטפל',
        'no-jobs': 'אין בדיקה', reload: 'הגדרות חדשות' };

    // "תקוע 3 שעות": minutes to the calmest unit
    function age(min) {
        const m = Math.max(0, Math.round(Number(min) || 0));
        if (m < 60) return `${m} דק׳`;
        if (m < 60 * 24) { const h = Math.round(m / 60); return h === 1 ? 'שעה' : `${h} שעות`; }
        const d = Math.round(m / 1440); return d === 1 ? 'יום' : `${d} ימים`;
    }

    // One row per project, not per pull request: its PRs sorted, reasons with counts, the longest stall. Most PRs first.
    function groupWaiting(waiting) {
        const by = new Map();
        for (const x of Array.isArray(waiting) ? waiting : []) {
            const key = x.slug || x.repo || '';
            if (!by.has(key)) by.set(key, { repo: x.repo || key, slug: x.slug || null, prs: [], reasons: new Map(), stalledMin: 0 });
            const g = by.get(key);
            if (x.pr != null) g.prs.push(Number(x.pr));
            const why = REVIVE_CLASS[x.class] || x.class || '';
            if (why) g.reasons.set(why, (g.reasons.get(why) || 0) + 1);
            g.stalledMin = Math.max(g.stalledMin, Number(x.stalledMin) || 0);
        }
        return [...by.values()].map(g => ({
            repo: g.repo, slug: g.slug, count: Math.max(g.prs.length, 1),
            prs: [...new Set(g.prs)].sort((a, b) => a - b),
            reasons: [...g.reasons.entries()].map(([why, n]) => n > 1 ? `${n} ${why}` : why).join(', '),
            stalledMin: g.stalledMin,
        })).sort((a, b) => b.count - a.count || b.stalledMin - a.stalledMin || a.repo.localeCompare(b.repo));
    }

    function prUrl(g, pr) { return g.slug ? `https://github.com/${g.slug}/pull/${pr}` : null; }

    // The pill: green running, amber watching only, red not running, grey off
    function reviverState(r) {
        if (!r) return null;
        if (!r.running) return { tone: 'bad', text: 'ההחייאה לא רצה' };
        if (r.mode === 'off') return { tone: 'off', text: 'כבויה' };
        if (r.mode === 'act') return { tone: 'ok', text: 'ההחייאה פועלת' };
        return { tone: 'warn', text: 'צופה בלבד' };
    }

    // A recent action: its dot and words
    function recentRow(x) {
        const failed = /^failed/i.test(String(x.outcome || ''));
        const tone = failed ? 'bad' : x.action === 'gave up' ? 'warn' : (x.action === 'resolved' || x.action === 'session ended') ? 'ok' : 'idle';
        const name = x.pr != null ? `${x.repo} #${x.pr}` : (x.repo || 'פס הייצור');
        const would = x.mode === 'observe' && !['resolved', 'gave up', 'session ended'].includes(x.action);
        return { tone, name, text: (REVIVE_ACT[x.action] || x.action || '') + (failed ? ' · לא הצליח' : '') + (would ? ' (היה עושה)' : ''),
            time: String(x.time || '').slice(11, 16) };
    }

    // The search: a project's name, label or repo holds the words
    function matches(p, q) {
        const s = String(q || '').trim().toLowerCase();
        if (!s) return true;
        return [p.project, p.label, p.repo, ...(p.repos || [])].some(v => String(v || '').toLowerCase().includes(s));
    }

    const api = { REVIVE_ACT, REVIVE_CLASS, age, groupWaiting, prUrl, reviverState, recentRow, matches };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.lineModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
