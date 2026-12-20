// Assembly Line switches (Noam 14.12.2026), on their own screen since 20.12.2026 (moved out of Projects).
// One switch per project with a GitHub repo. The PC runner reads the same list every minute; a project that is off
// is not checked, merged or released by it. Writes go through the page's own token (an agent's key cannot flip one).
function escHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function apiFetch(url, opts = {}) {
    try {
        const res = await fetch(url, opts);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch (e) {
        return null;
    }
}
const line = {
    list: document.getElementById('lineList'), count: document.getElementById('lineCount'),
    error: document.getElementById('lineError'), more: document.getElementById('lineMore'),
    loading: document.getElementById('lineLoading'), items: [], showOff: false,
};
// The ones on are always shown; the rest wait behind one button, so the list stays short.
function renderLine() {
    const on = line.items.filter(p => p.on).length;
    const off = line.items.length - on;
    line.count.textContent = `דלוקים: ${on}`;
    line.more.textContent = line.showOff ? 'הסתר את הכבויים' : `עוד ${off} כבויים`;
    line.more.setAttribute('aria-expanded', String(line.showOff));
    line.more.hidden = !off;
    line.list.innerHTML = line.items.map((p, i) => (p.on || line.showOff || p._shown) ? `
        <label class="line-row${p.on ? '' : ' off'}" data-i="${i}">
            <input class="line-switch" type="checkbox" role="switch" ${p.on ? 'checked' : ''} aria-label="${escHtml((p.label || p.project) + ': פס ייצור')}">
            <span class="line-text">
                <span class="line-name">${escHtml(p.label || p.project)}</span>
                <span class="line-repo" dir="ltr">${escHtml((p.repo || '').split('/').pop() || p.project)}</span>
            </span>
        </label>` : '').join('');
}
line.more.addEventListener('click', () => { line.showOff = !line.showOff; renderLine(); });
// Suggestions: projects Noam worked in during the last days that the line does not really cover (not on GitHub, not
// connected, off, only checking, or running live from another copy). Assembly Line finds them; one tap adds.
line.suggest = document.getElementById('lineSuggest');
line.suggestList = document.getElementById('lineSuggestList');
line.suggestions = [];
function renderSuggest() {
    line.suggest.hidden = !line.suggestions.length;
    const onLine = s => line.items.some(p => p.on && (p.project === s.project || (s.repo && (p.repos || [p.repo]).some(r => String(r || '').toLowerCase() === s.repo.toLowerCase()))));
    line.suggestList.innerHTML = line.suggestions.map((s, i) => `
        <div class="line-suggest-row" data-i="${i}">
            <span class="line-text">
                <span class="line-name"><bdi>${escHtml(s.project)}</bdi></span>
                <span class="line-why">${escHtml(s.gaps.map(g => g.text).join(' · ')).replace(/(\d+) /g, '$1&nbsp;')}</span>
            </span>
            ${s.added
                ? `<span class="line-added">נוסף${s.added.task ? ` · משימה ${escHtml(s.added.task.id)}` : ''}</span>`
                : `<span class="line-acts">
                    <button class="line-act add" type="button" data-act="add">${onLine(s) ? 'להשלים' : 'להוסיף'}</button>
                    <button class="line-act" type="button" data-act="later">לא עכשיו</button>
                </span>`}
        </div>`).join('');
}
line.suggestList.addEventListener('click', async (e) => {
    const btn = e.target.closest('.line-act');
    const row = btn && btn.closest('.line-suggest-row');
    const s = row && line.suggestions[Number(row.dataset.i)];
    if (!s) return;
    row.classList.add('busy');
    line.error.hidden = true;
    try {
        const res = await fetch('/api/assembly-line/suggestions/' + encodeURIComponent(s.project), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: btn.dataset.act }) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
        await loadLine();
    } catch (err) {
        row.classList.remove('busy');
        line.error.textContent = `לא נשמר: ${err.message}`;
        line.error.hidden = false;
    }
});
// The reviver (Noam 15.12.2026: "למה הדברים האלה שנופלים מתישהו לא חוזרים אף פעם לבד?" ... "שאני יכול לראות אותו עובד
// בצורה פשוטה ולא מספימה"): one calm card. What waits on him first, then the last things it did. Nothing pops up.
line.revive = document.getElementById('lineRevive');
line.reviver = null;
const REVIVE_ACT = { recheck: 'הרצה חוזרת של הבדיקות', requeue: 'הרצה חוזרת של בדיקה שלא הסתיימה', session: 'סוכן על הענף',
    reload: 'טעינה מחדש של הרץ', 'gave up': 'ויתר, מחכה לך', resolved: 'חזר לזוז', 'session ended': 'הסוכן סיים' };
const REVIVE_CLASS = { green: 'ירוק ולא מוזג', red: 'אדום', 'never-ran': 'בדיקה שלא הסתיימה', 'owner-gone': 'אין מי שמטפל',
    'no-jobs': 'אין בדיקה', reload: 'הגדרות חדשות' };
function reviveName(x) { return x.pr != null ? `${x.repo} #${x.pr}` : (x.repo || 'פס הייצור'); }
function renderRevive() {
    const r = line.reviver;
    line.revive.hidden = !r;
    if (!r) return;
    const mode = !r.running ? 'לא רץ' : r.mode === 'act' ? 'פועל' : r.mode === 'off' ? 'כבוי' : 'צופה בלבד';
    const el = document.getElementById('lineReviveMode');
    el.textContent = mode;
    el.className = 'line-revive-mode' + (!r.running ? ' bad' : r.mode === 'act' ? ' on' : '');
    const t = r.at ? new Date(r.at * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '';
    document.getElementById('lineReviveSum').textContent = `בדיקה אחרונה ${t} · ${r.watching} תקועים` +
        (r.handsOff ? ` (${r.handsOff} רק מדווחים: הדסק, פורקים, בדיקה בלבד)` : '');
    const wait = document.getElementById('lineReviveWait');
    wait.hidden = !r.waiting.length;
    wait.innerHTML = r.waiting.length ? `<p class="line-suggest-title">מחכה לך</p>` + r.waiting.map(x => `
        <p class="line-why"><bdi dir="ltr">${escHtml(reviveName(x))}</bdi> · ${escHtml(REVIVE_CLASS[x.class] || x.class || '')}</p>`).join('') : '';
    document.getElementById('lineReviveList').innerHTML = r.recent.length ? r.recent.map(x => `
        <li class="line-revive-row"><span class="line-revive-time">${escHtml(String(x.time || '').slice(11, 16))}</span>
            <span class="line-why"><bdi dir="ltr">${escHtml(reviveName(x))}</bdi> · ${escHtml(REVIVE_CLASS[x.class] || '')}${REVIVE_CLASS[x.class] ? ' → ' : ''}${escHtml(REVIVE_ACT[x.action] || x.action)}${x.mode === 'observe' && !['resolved', 'gave up', 'session ended'].includes(x.action) ? ' (היה עושה)' : ''}</span></li>`).join('')
        : '<li class="line-why">עוד לא היה מה להחיות.</li>';
}
async function loadLine() {
    const data = await apiFetch('/api/assembly-line/projects');
    if (!data || !Array.isArray(data.projects)) {
        line.loading.textContent = 'לא הצלחתי לטעון את פס הייצור. Watchpost לא ענה.';
        line.loading.hidden = false;
        return;
    }
    line.items = data.projects;
    line.suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    line.reviver = data.reviver || null;
    line.loading.hidden = !!(line.items.length || line.suggestions.length);
    line.loading.textContent = 'אין עדיין פרויקטים עם GitHub לפס.';
    renderLine();
    renderSuggest();
    renderRevive();
}
line.list.addEventListener('change', async (e) => {
    const box = e.target.closest('.line-switch');
    const row = box && box.closest('.line-row');
    const p = row && line.items[Number(row.dataset.i)];
    if (!p) return;
    const want = box.checked;
    row.classList.add('busy');
    line.error.hidden = true;
    try {
        const res = await fetch('/api/assembly-line/projects/' + encodeURIComponent(p.project), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: want }) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
        p.on = want;
        p._shown = true; // a row just turned off stays where it is until the page reloads
    } catch (err) {
        box.checked = !want;
        line.error.textContent = `לא נשמר: ${err.message}`;
        line.error.hidden = false;
    }
    row.classList.remove('busy');
    renderLine();
});
loadLine();
// Shown again (its rail item opened, or the window came back): fresh numbers.
window.addEventListener('message', (e) => { if (e.data?.type === 'tab-activated') loadLine(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadLine(); });
