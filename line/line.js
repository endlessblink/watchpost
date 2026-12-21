// Assembly Line screen (Noam 14.12.2026 switches, 15.12 reviver, 20.12 its own rail item, 21.12 calm layout).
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
const WAIT_SHOWN = 5, SUGGEST_SHOWN = 3;
// What survives the page's own refresh: which lists are opened up, and the search words
const ui = { items: [], suggestions: [], reviver: null, waitAll: false, suggestAll: false, q: '' };
const dot = (tone) => `<span class="dot ${tone}" aria-hidden="true"></span>`;
const hhmm = (sec) => sec ? new Date(sec * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '';

function renderHead() {
    const on = ui.items.filter(p => p.on).length;
    const st = M.reviverState(ui.reviver);
    $('linePill').hidden = !st;
    if (st) { $('linePill').className = 'line-pill ' + st.tone; $('linePillText').textContent = st.text; }
    $('lineSub').textContent = `${on} פרויקטים בפס` + (ui.reviver?.at ? ` · בדיקה אחרונה ${hhmm(ui.reviver.at)}` : '');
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
    $('lineWaitFine').textContent = `ההחייאה עוקבת אחרי ${r.watching} תקועים` + (r.handsOff ? `, ${r.handsOff} מהם רק מדווחים (הדסק, פורקים, בדיקה בלבד).` : '.');
}

function renderSuggest() {
    const open = ui.suggestions.filter(s => !s.added);
    $('lineSuggest').hidden = !open.length;
    if (!open.length) return;
    $('lineSuggestTitle').innerHTML = `עבדת עליהם לאחרונה והם לא בפס <span class="n">· ${open.length}</span>`;
    const shown = ui.suggestAll ? open : open.slice(0, SUGGEST_SHOWN);
    $('lineSuggestList').innerHTML = shown.map(s => `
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
    const rest = open.length - SUGGEST_SHOWN;
    $('lineSuggestMore').hidden = rest <= 0;
    $('lineSuggestMore').textContent = ui.suggestAll ? 'פחות' : `עוד ${rest}`;
}

function switchRow(p) {
    const name = p.label || p.project;
    const repo = (p.repo || '').split('/').pop();
    return `
        <label class="line-switch-row${p._busy ? ' busy' : ''}" data-project="${esc(p.project)}">
            <span class="line-main">
                <bdi class="line-name">${esc(name)}</bdi>
                ${repo && repo.toLowerCase() !== String(name).toLowerCase() ? `<bdi class="line-repo" dir="ltr">${esc(repo)}</bdi>` : ''}
            </span>
            <input class="line-switch" type="checkbox" role="switch" ${p.on ? 'checked' : ''} aria-label="${esc(name + ': פס ייצור')}">
        </label>`;
}

function renderProjects() {
    const all = ui.items;
    $('lineProjects').hidden = !all.length;
    const on = all.filter(p => p.on), off = all.filter(p => !p.on);
    $('lineProjectsTitle').innerHTML = `פרויקטים בפס <span class="n">· ${on.length} מתוך ${all.length}</span>`;
    $('lineSearch').hidden = all.length <= 10;
    const onShown = on.filter(p => M.matches(p, ui.q)), offShown = off.filter(p => M.matches(p, ui.q));
    $('lineOn').innerHTML = onShown.map(switchRow).join('') || (ui.q ? '<p class="line-meta">אין פרויקט דלוק בשם הזה.</p>' : '');
    $('lineOff').innerHTML = offShown.map(switchRow).join('');
    $('lineOffFold').hidden = !offShown.length;
    $('lineOffTitle').textContent = `כבויים · ${offShown.length}`;
    if (ui.q && offShown.length) $('lineOffFold').open = true;
}

function renderRecent() {
    const list = ui.reviver?.recent || [];
    $('lineRecent').hidden = !ui.reviver;
    $('lineRecentTitle').textContent = `מה ההחייאה עשתה לאחרונה · ${list.length}`;
    $('lineRecentList').innerHTML = list.length ? list.map(x => { const r = M.recentRow(x); return `
        <li><span class="t">${esc(r.time)}</span>${dot(r.tone)}<span class="line-meta"><bdi dir="ltr">${esc(r.name)}</bdi> · ${esc(r.text)}</span></li>`; }).join('')
        : '<li><span class="line-meta">עוד לא היה מה להחיות.</span></li>';
}

function renderAll() { renderHead(); renderWait(); renderSuggest(); renderProjects(); renderRecent(); }

async function load() {
    const data = await apiFetch('/api/assembly-line/projects');
    if (!data || !Array.isArray(data.projects)) {
        $('lineLoading').textContent = 'לא הצלחתי לטעון את פס הייצור. Watchpost לא ענה.';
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
$('lineSuggestMore').addEventListener('click', () => { ui.suggestAll = !ui.suggestAll; renderSuggest(); });
$('lineSearch').addEventListener('input', (e) => { ui.q = e.target.value; renderProjects(); });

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

load();
// Fresh numbers when its rail item opens, the window comes back, and every minute while open
window.addEventListener('message', (e) => { if (e.data?.type === 'tab-activated') load(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
setInterval(() => { if (!document.hidden && document.activeElement?.id !== 'lineSearch') load(); }, 60000);
