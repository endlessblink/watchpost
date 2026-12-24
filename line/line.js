// Assembly Line screen (Noam 14.12.2026 switches, 15.12 reviver, 20.12 its own rail item, 21.12 calm layout and tiles).
// One switch per project with a GitHub repo; the PC runner reads the same list every minute. Writes go through the
// page's own token (an agent's key cannot flip one). Grouping and words live in model.js.
const M = window.lineModel;
const $ = (id) => document.getElementById(id);
function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function apiFetch(url) {
    try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch { return null; }
}
async function post(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
}
const store = (() => { try { localStorage.setItem('line-probe', '1'); localStorage.removeItem('line-probe'); return localStorage; }
    catch { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; } })();
const OPEN_KEY = 'line-open-category';
const WAIT_SHOWN = 5;
// What survives the page's own refresh: opened lists, the open tile, hidden tiles, the search words
const ui = { items: [], suggestions: [], reviver: null, covers: new Map(), waitAll: false, q: '', searching: false,
    showHidden: false, open: store.getItem(OPEN_KEY) || '' };
const dot = (tone) => `<span class="dot ${tone}" aria-hidden="true"></span>`;
const hhmm = (sec) => sec ? new Date(sec * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '';
const ICON = {
    chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
    eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.6A10 10 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.8M6.3 6.9A16.6 16.6 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.7 9.7 0 0 0 4.4-1"/><path d="M9.9 9.9a2.8 2.8 0 0 0 4 4"/></svg>',
};

// The project's picture: the Projects page's cover, else its letter on the same calm gradient
function thumb(p, size = 'sm') {
    const name = p.label || p.project;
    const cover = ui.covers.get(p.root) || ui.covers.get(String(p.project).toLowerCase());
    const bg = cover ? `background:url('${esc(cover)}') center/cover no-repeat, ${M.projectGradient(name)}` : `background:${M.projectGradient(name)}`;
    return `<span class="thumb ${size}" style="${bg}" aria-hidden="true">${cover ? '' : esc(String(name).charAt(0))}</span>`;
}

function renderHead() {
    const on = ui.items.filter(p => p.on).length;
    const r = ui.reviver, st = M.reviverState(r);
    $('linePill').hidden = !st;
    if (st) {
        $('linePill').className = 'line-pill ' + st.tone;
        $('linePillText').textContent = st.text;
        // the fine print lives in the pill's tooltip
        $('linePill').title = `ההחייאה עוקבת אחרי ${r.watching} תקועים` + (r.handsOff ? `, ${r.handsOff} מהם רק מדווחים (הדסק, פורקים, בדיקה בלבד).` : '.');
    }
    $('lineSub').textContent = `${on} פרויקטים בפס` + (r?.at ? ` · בדיקה אחרונה ${hhmm(r.at)}` : '');
}

function renderWait() {
    const r = ui.reviver;
    $('lineWait').hidden = !r;
    if (!r) return;
    const groups = M.groupWaiting(r.waiting);
    const total = (r.waiting || []).length;
    $('lineWaitTitle').innerHTML = `מחכה לך${total ? ` <span class="n">· ${total}</span>` : ''}`;
    const shown = ui.waitAll ? groups : groups.slice(0, WAIT_SHOWN);
    $('lineWaitList').innerHTML = groups.length ? shown.map(g => `
        <div class="line-row wait">
            ${dot('bad')}
            <div class="line-main">
                <bdi class="line-name" dir="ltr">${esc(g.repo)}</bdi>
                <span class="line-meta">${esc(g.reasons)}</span>
            </div>
            <div class="line-chips">${g.prs.map(n => { const u = M.prUrl(g, n);
                return u ? `<a class="chip" href="${esc(u)}" target="_blank" rel="noopener" dir="ltr">#${n}</a>` : `<span class="chip" dir="ltr">#${n}</span>`; }).join('')}</div>
            <span class="line-age">תקוע ${esc(M.age(g.stalledMin))}</span>
        </div>`).join('')
        : `<div class="line-row calm">${dot('ok')}<span class="line-meta">שום דבר תקוע לא מחכה לך</span></div>`;
    const rest = groups.length - WAIT_SHOWN;
    $('lineWaitMore').hidden = rest <= 0;
    $('lineWaitMore').textContent = ui.waitAll ? 'פחות' : `עוד ${rest} פרויקטים`;
}

function switchRow(p) {
    const name = p.label || p.project;
    // the repo only when two shown names would read the same
    const twin = ui.items.filter(x => (x.label || x.project).toLowerCase() === String(name).toLowerCase()).length > 1;
    return `
        <label class="line-switch-row" data-project="${esc(p.project)}">
            ${thumb(p)}
            <span class="line-main">
                <bdi class="line-name">${esc(name)}</bdi>
                ${twin && p.repo ? `<bdi class="line-repo" dir="ltr">${esc(p.repo)}</bdi>` : ''}
            </span>
            <input class="line-switch" type="checkbox" role="switch" ${p.on ? 'checked' : ''} aria-label="${esc(name + ': פס ייצור')}">
        </label>`;
}

function renderProjects() {
    const all = ui.items;
    $('lineProjects').hidden = !all.length;
    const on = all.filter(p => p.on);
    $('lineProjectsTitle').innerHTML = `פרויקטים בפס <span class="n">· ${on.length} מתוך ${all.length}</span>`;
    $('lineSearch').hidden = !ui.searching;
    $('lineSearchBtn').setAttribute('aria-expanded', String(ui.searching));
    const q = ui.q.trim();
    // Searching: one flat list of every match, on and off; the tiles step aside
    $('lineTiles').hidden = !!q;
    $('lineResults').hidden = !q;
    if (q) {
        const hits = all.filter(p => M.matches(p, q)).sort((a, b) => Number(b.on) - Number(a.on));
        $('lineResults').innerHTML = hits.map(switchRow).join('') || '<p class="line-meta">אין פרויקט בשם הזה.</p>';
    }
    const hidden = new Set(M.hiddenCategories(store));
    const groups = M.groupByCategory(all);
    const visible = groups.filter(g => ui.showHidden || !hidden.has(g.name));
    if (ui.open && !groups.some(g => g.name === ui.open)) ui.open = '';
    $('lineTiles').innerHTML = visible.map(g => {
        const isHidden = hidden.has(g.name), open = ui.open === g.name;
        const faces = g.projects.slice(0, 5).map(p => thumb(p, 'xs')).join('');
        const more = g.projects.length > 5 ? `<span class="faces-more">+${g.projects.length - 5}</span>` : '';
        return `
        <div class="tile${open ? ' open' : ''}${isHidden ? ' is-hidden' : ''}" data-cat="${esc(g.name)}" style="--cat:${g.color}">
            <div class="tile-head">
                <button class="tile-open" type="button" aria-expanded="${open}">
                    <span class="tile-text"><span class="tile-name"><span class="cat-dot" aria-hidden="true"></span><bdi dir="ltr">${esc(g.name)}</bdi></span>
                        <span class="tile-n">${g.projects.length === 1 ? 'דלוק אחד' : `${g.projects.length} דלוקים`}</span></span>
                    <span class="faces" dir="ltr">${faces}${more}</span>
                    <span class="chev">${ICON.chevron}</span>
                </button>
                <button class="icon-btn eye" type="button" data-hide aria-label="${isHidden ? 'להחזיר' : 'להסתיר'} ${esc(g.name)}" title="${isHidden ? 'להחזיר למסך' : 'להסתיר מהמסך'}">${isHidden ? ICON.eyeOff : ICON.eye}</button>
            </div>
            ${open ? `<div class="tile-body">${g.projects.map(switchRow).join('')}</div>` : ''}
        </div>`;
    }).join('');
    const nHidden = groups.filter(g => hidden.has(g.name)).length;
    $('lineHiddenBtn').hidden = !nHidden;
    $('lineHiddenBtn').textContent = ui.showHidden ? 'להסתיר שוב את המוסתרים' : `מוסתרים · ${nHidden}`;
}

function renderSuggest() {
    const open = ui.suggestions.filter(s => !s.added);
    $('lineSuggest').hidden = !open.length;
    if (!open.length) return;
    $('lineSuggestTitle').textContent = `${open.length} פרויקטים פעילים לא בפס`;
    $('lineSuggestList').innerHTML = open.map(s => `
        <div class="line-row suggest" data-project="${esc(s.project)}">
            ${dot('warn')}
            <div class="line-main">
                <bdi class="line-name">${esc(s.project)}</bdi>
                <span class="line-meta">${esc((s.gaps || []).map(g => g.text).join(' · '))}</span>
            </div>
            <div class="line-acts">
                <button class="btn outline" type="button" data-act="add">להוסיף</button>
                <button class="btn text" type="button" data-act="later">לא עכשיו</button>
            </div>
        </div>`).join('');
}

function renderRecent() {
    const list = ui.reviver?.recent || [];
    $('lineRecent').hidden = !ui.reviver;
    $('lineRecentTitle').textContent = `מה ההחייאה עשתה לאחרונה · ${list.length}`;
    $('lineRecentList').innerHTML = list.length ? list.map(x => { const r = M.recentRow(x); return `
        <li><span class="t">${esc(r.time)}</span>${dot(r.tone)}<span class="line-meta"><bdi dir="ltr">${esc(r.name)}</bdi> · ${esc(r.text)}</span></li>`; }).join('')
        : '<li><span class="line-meta">עוד לא היה מה להחיות.</span></li>';
}

function renderAll() { renderHead(); renderWait(); renderProjects(); renderSuggest(); renderRecent(); }

// Covers, once a few minutes: the Projects page's own list, matched by folder, else by name
async function loadCovers() {
    const list = await apiFetch('/api/projects/enriched');
    if (!Array.isArray(list)) return;
    ui.covers = new Map();
    for (const p of list) if (p.coverUrl) { ui.covers.set(p.root, p.coverUrl); ui.covers.set(String(p.name).toLowerCase(), p.coverUrl); }
}

async function load() {
    const data = await apiFetch('/api/assembly-line/projects');
    if (!data || !Array.isArray(data.projects)) {
        $('lineLoading').textContent = 'לא הצלחתי לטעון את פס הייצור. Watchpost לא ענה.';
        $('lineLoading').hidden = false;
        return;
    }
    if (data.pcOnly) {   // the server copy: no switches to show, and none that would do nothing
        $('lineLoading').textContent = 'פס הייצור רץ במחשב. המצב והמתגים שלו נמצאים רק ב-Watchpost שבמחשב, לא בעותק הזה שבשרת.';
        $('lineLoading').hidden = false;
        return;
    }
    ui.items = data.projects;
    ui.suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    ui.reviver = data.reviver || null;
    $('lineLoading').hidden = !!(ui.items.length || ui.suggestions.length || ui.reviver);
    $('lineLoading').textContent = 'אין עדיין פרויקטים עם GitHub לפס.';
    renderAll();
}

$('lineWaitMore').addEventListener('click', () => { ui.waitAll = !ui.waitAll; renderWait(); });
function openSearch() {
    ui.searching = true; renderProjects();
    $('lineSearch').focus();
}
$('lineSearchBtn').addEventListener('click', () => {
    if (ui.searching && !ui.q) { ui.searching = false; renderProjects(); } else openSearch();
});
$('lineAddBtn').addEventListener('click', openSearch);
$('lineSearch').addEventListener('input', (e) => { ui.q = e.target.value; renderProjects(); });
$('lineSearch').addEventListener('keydown', (e) => { if (e.key === 'Escape') { ui.q = ''; e.target.value = ''; ui.searching = false; renderProjects(); } });
$('lineHiddenBtn').addEventListener('click', () => { ui.showHidden = !ui.showHidden; renderProjects(); });

$('lineTiles').addEventListener('click', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const cat = tile.dataset.cat;
    if (e.target.closest('[data-hide]')) {
        M.toggleHidden(store, cat);
        if (ui.open === cat) { ui.open = ''; store.setItem(OPEN_KEY, ''); }
        renderProjects();
    } else if (e.target.closest('.tile-open')) {
        // one tile open at a time, remembered
        ui.open = ui.open === cat ? '' : cat;
        store.setItem(OPEN_KEY, ui.open);
        renderProjects();
    }
});

$('lineSuggestList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    const row = btn && btn.closest('.line-row');
    if (!row) return;
    row.classList.add('busy');
    try {
        await post('/api/assembly-line/suggestions/' + encodeURIComponent(row.dataset.project), { action: btn.dataset.act });
        await load();
    } catch {
        row.classList.remove('busy');
        $('lineError').textContent = 'לא נשמר. אפשר לנסות שוב.';
        $('lineError').hidden = false;
    }
});

document.querySelector('.line-page').addEventListener('change', async (e) => {
    const box = e.target.closest('.line-switch');
    const row = box && box.closest('.line-switch-row');
    const p = row && ui.items.find(x => x.project === row.dataset.project);
    if (!p) return;
    const want = box.checked;
    row.classList.add('busy');
    $('lineError').hidden = true;
    try {
        await post('/api/assembly-line/projects/' + encodeURIComponent(p.project), { on: want });
        p.on = want;
    } catch {
        box.checked = !want;
        $('lineError').textContent = 'לא נשמר. אפשר לנסות שוב.';
        $('lineError').hidden = false;
    }
    row.classList.remove('busy');
    renderHead(); renderProjects();
});

loadCovers().then(() => ui.items.length && renderProjects());
load();
// Fresh numbers when its rail item opens, the window comes back, and every minute while open
window.addEventListener('message', (e) => { if (e.data?.type === 'tab-activated') load(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
setInterval(() => { if (!document.hidden && document.activeElement?.id !== 'lineSearch') load(); }, 60000);
setInterval(() => { if (!document.hidden) loadCovers(); }, 5 * 60000);
