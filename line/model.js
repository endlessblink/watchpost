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

    // Categories: the same ones, from the same folder names, as the Projects page (controlroom/index.html)
    const CATEGORY_FOLDER_MAP = { 'bots+automation': 'Bots & Automation', 'content-creation': 'Content Creation',
        productivity: 'Productivity', freelance: 'Freelance', 'game-dev': 'Game Dev', devops: 'DevOps',
        'cc-linux-enhancments': 'Linux Tools', misc: 'Misc' };
    const CATEGORY_COLORS = { 'Bots & Automation': '#D58E8E', 'Content Creation': '#B59AD9', Productivity: '#7CC3B3',
        Freelance: '#D9B26F', 'Game Dev': '#8FBCC8', DevOps: '#8DA2CB', 'Linux Tools': '#8DBF9A', Misc: '#868DA2',
        Uncategorized: '#6B7186' };
    const CATEGORY_ORDER = Object.keys(CATEGORY_COLORS);
    function categoryOf(root) {
        const s = String(root || ''), at = s.indexOf('ai-development/');
        if (at === -1) return 'Uncategorized';
        return CATEGORY_FOLDER_MAP[s.slice(at + 'ai-development/'.length).split('/')[0]] || 'Uncategorized';
    }
    // The Projects page's placeholder cover: a calm two-hue gradient from the name, with its first letter
    function projectGradient(name) {
        let hash = 0;
        const n = String(name || '');
        for (let i = 0; i < n.length; i++) hash = n.charCodeAt(i) + ((hash << 5) - hash);
        const h1 = Math.abs(hash % 360), h2 = (h1 + 40) % 360;
        return `linear-gradient(135deg, hsl(${h1}, 26%, 30%), hsl(${h2}, 22%, 21%))`;
    }

    // The ON projects in category tiles, in the Projects page's order; only categories that have one
    function groupByCategory(items) {
        const by = new Map();
        for (const p of items || []) {
            if (!p.on) continue;
            const c = categoryOf(p.root);
            if (!by.has(c)) by.set(c, []);
            by.get(c).push(p);
        }
        return [...by.entries()]
            .sort((a, b) => CATEGORY_ORDER.indexOf(a[0]) - CATEGORY_ORDER.indexOf(b[0]))
            .map(([name, projects]) => ({ name, color: CATEGORY_COLORS[name] || CATEGORY_COLORS.Uncategorized,
                projects: projects.sort((a, b) => String(a.label || a.project).localeCompare(String(b.label || b.project))) }));
    }

    // Categories hidden from this screen, kept in the browser (localStorage-like store)
    const HIDDEN_KEY = 'line-hidden-categories';
    function hiddenCategories(store) {
        try { const v = JSON.parse(store.getItem(HIDDEN_KEY) || '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []; }
        catch { return []; }
    }
    function toggleHidden(store, name) {
        const set = new Set(hiddenCategories(store));
        set.has(name) ? set.delete(name) : set.add(name);
        store.setItem(HIDDEN_KEY, JSON.stringify([...set]));
        return [...set];
    }

    const api = { REVIVE_ACT, REVIVE_CLASS, age, groupWaiting, prUrl, reviverState, recentRow, matches,
        categoryOf, projectGradient, groupByCategory, hiddenCategories, toggleHidden, CATEGORY_COLORS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.lineModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
