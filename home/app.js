// Watchpost home (redesign approved by Noam 19.12.2026). One labeled menu, five screens.
// Only the open screen loads data, and it refreshes only while the page is visible: no hidden frames polling.
import {
  buildBoard, boardProjects, workingView, systemView, todayView, startOfToday, route, OLD_SCREENS, WEEK_MS, heTitle, filesText,
  applyReminders, quickTimes, whenText,
} from './model.mjs';

const REFRESH_MS = 60000;
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function getJson(path, { timeout = 15000 } = {}) {
  const res = await fetch(path, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

// ---------- shared data (each loaded only when a screen needs it) ----------

const cache = new Map();
function cached(key, load, maxAge = REFRESH_MS - 1000) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < maxAge) return hit.promise;
  const promise = load().catch((e) => { cache.delete(key); throw e; });
  cache.set(key, { at: Date.now(), promise });
  return promise;
}

const projectsList = () => cached('projects', async () => boardProjects(await getJson('/api/projects/enriched')), 5 * 60000);

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

const allTasks = () => cached('tasks', async () => {
  const projects = await projectsList();
  return pool(projects, 6, async (p) => {
    try { return { project: p.name, tasks: (await getJson(`/api/project-tasks?project=${encodeURIComponent(p.name)}`)).tasks || [] }; } catch { return { project: p.name, tasks: [] }; }
  });
});
const decisions = () => cached('decisions', async () => (await getJson('/api/decisions?state=pending')).decisions || []);
// "Hey, I'm Working Here" (devops/working-here/CONTRACT.md). Not served yet -> null, and the screen says so.
const claims = () => cached('working', async () => {
  // 404: not connected to Watchpost yet. 502/timeout: connected, but the service is not answering.
  try { return await getJson('/api/working-here/state', { timeout: 8000 }); } catch (e) { return e.status === 404 ? null : { down: true }; }
});
// What the task databases record as closed in the last 7 days (the plan files' own times are unreliable).
const weekDone = () => cached('weekdone', async () => {
  try { return (await getJson(`/api/today?since=${encodeURIComponent(new Date(Date.now() - WEEK_MS).toISOString())}`)).items || []; } catch { return []; }
});
// Short Hebrew titles, cached on the server by the hash of the English title (bin/wp-title-he). None -> the title as is.
const heTitles = () => cached('he', async () => { try { return (await getJson('/api/title-he')).titles || {}; } catch { return {}; } }, 10 * 60000);
// "להזכיר לי" (Q-74): the reminders file TermFleet's board and phone share. Unreadable -> nothing hidden.
const reminders = () => cached('reminders', async () => { try { return (await getJson('/api/task-reminders')).reminders || []; } catch { return []; } }, 20000);
async function getBoard(project = '') {
  const [blocks, decs, wh, feed, he, rems] = await Promise.all([allTasks(), decisions().catch(() => []), claims(), weekDone(), heTitles(), reminders()]);
  const board = buildBoard(blocks, { decisions: decs, claims: wh, doneFeed: feed, project });
  for (const col of board) for (const c of col.cards) c.title = heTitle(c.title, he);
  board.reminded = applyReminders(board, rems);
  return board;
}

// ---------- menu ----------

const ICONS = {
  line: '<path d="M6 16h12a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 1 0-5zM8 18.5h.01M12 18.5h.01M16 18.5h.01"/><rect x="11" y="7" width="7" height="6" rx="1"/><path d="M8 10H3M5 8l-2 2 2 2"/>',
  waiting: '<path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="8.5"/>',
  tasks: '<rect x="3.5" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="16.5" y="4" width="4" height="13" rx="1.5"/>',
  working: '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.8-3 3-4.6 5.5-4.6s4.7 1.6 5.5 4.6"/><path d="M16 5.5a3 3 0 010 5.6M18 14.6c1.3.7 2.2 2.1 2.6 4.4"/>',
  today: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  system: '<path d="M3 12h4l2.5-6 4 12L16 12h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
};
const MENU = [
  ['waiting', 'מחכה לך'], ['line', 'פס ייצור'], ['tasks', 'משימות'], ['working', 'מי עובד איפה'], ['today', 'מה קרה היום'], ['system', 'מערכת'],
];

function renderMenu(active) {
  const item = ([key, name]) => `<a class="nav-item" href="#${key}" data-screen="${key}" ${key === active ? 'aria-current="page"' : ''}>
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[key]}</svg><span class="name">${name}</span><span class="count" data-count="${key}"></span></a>`;
  $('#menu').innerHTML = MENU.map(item).join('');
  $('#menu-foot').innerHTML = item(['settings', 'הגדרות']);
  applyCounts();
}

const counts = {};
function setCount(key, text, tone = '') { counts[key] = { text, tone }; applyCounts(); }
function applyCounts() {
  for (const [key, { text, tone }] of Object.entries(counts)) {
    const el = document.querySelector(`[data-count="${key}"]`);
    if (el) { el.textContent = text; el.className = `count ${tone}`; }
  }
}

async function refreshCounts() {
  getBoard().then((board) => {
    const waiting = board[0].cards.length;
    setCount('waiting', waiting ? String(waiting) : '', waiting ? 'hot' : '');
    setCount('tasks', String(board[1].cards.length + board[2].cards.length));
  }).catch(() => {});
  claims().then((s) => { const v = workingView(s); setCount('working', v ? String(v.active) : ''); });
  getJson('/api/assembly-line/projects').then((d) => setCount('line', String((d.projects || []).filter((p) => p.on).length))).catch(() => {});
  systemData().then((v) => setCount('system', v.broken.length ? String(v.broken.length) : 'תקין', v.broken.length ? 'bad' : 'ok')).catch(() => {});
}

// ---------- screens ----------

const loadingRows = `<div class="loading" aria-label="טוען">${'<i></i>'.repeat(5)}</div>`;
const failed = (what) => `<div class="empty"><strong>לא הצלחתי לטעון את ${what}</strong>Watchpost לא ענה. אנסה שוב בעוד דקה.</div>`;
const head = (title, sub = '', extra = '') => `<div class="head"><div><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${extra}</div>`;

const card = (c) => `<article class="card ${c.kind === 'decision' ? 'decision' : ''} ${c.returned ? 'returned' : ''}" ${c.kind === 'task' && c.id ? `tabindex="0" role="button" data-card="${esc(c.key)}"` : ''}>
  ${c.returned ? '<div class="back-tag">חזרה מתזכורת</div>' : ''}<div class="t" dir="auto">${esc(c.title)}</div>
  <div class="m"><span class="p">${esc(c.project)}${c.holder ? ` · ${esc(c.holder)}` : ''}</span><span class="a">${esc(c.age)}</span></div></article>`;

const SCREENS = {
  // Assembly Line (פס ייצור): its own page, shown here in the home's colors (Noam 20.12.2026). It refreshes itself.
  async line(el) {
    el.innerHTML = '<iframe class="screen-frame" src="/line/?in=home" title="פס ייצור"></iframe>';
  },

  async waiting(el) {
    const board = await getBoard();
    const review = board[0].cards.filter((c) => c.kind === 'task');
    const decCards = board[0].cards.filter((c) => c.kind === 'decision');
    const row = (c) => `<div class="row"><div class="main-col"><div class="title" dir="auto" title="${esc(c.title)}">${esc(c.title)}</div><div class="meta">${esc(c.project)}${c.id ? ` · <span class="ltr">${esc(c.id)}</span>` : ''}</div></div><div class="end">${esc(c.age)}</div></div>`;
    if (!review.length && !decCards.length) {
      el.innerHTML = head('מחכה לך') + '<div class="empty"><strong>אין כלום שמחכה לך</strong>כשסוכן יסיים משהו שצריך את הבדיקה או ההחלטה שלך, הוא יופיע כאן.</div>';
      return;
    }
    const newest = [...review].sort((a, b) => b.at - a.at);
    const FIRST = 5;
    el.innerHTML = head('מחכה לך', `${decCards.length ? `${decCards.length} החלטות · ` : ''}${review.length} משימות לבדיקה שלך`)
      + (decCards.length ? `<h2 class="section-title">החלטות · ${decCards.length}</h2><div class="rows">${decCards.map(row).join('')}</div>` : '')
      + (review.length ? `<h2 class="section-title">לבדיקה שלך · ${review.length}</h2><div class="rows" id="review-rows">${newest.slice(0, FIRST).map(row).join('')}</div>`
        + (review.length > FIRST ? `<button class="more-link" type="button" id="review-all">הכול ›</button>` : '') : '');
    const all = $('#review-all', el);
    if (all) all.addEventListener('click', () => { $('#review-rows', el).innerHTML = newest.map(row).join(''); all.remove(); });
  },

  async tasks(el) {
    const chosen = sessionStorage.getItem('wp-home-project') || '';
    const [projects, board] = await Promise.all([projectsList(), getBoard(chosen)]);
    const label = chosen || 'כל הפרויקטים';
    const picker = `<div class="picker"><button class="picker-btn" type="button" aria-haspopup="listbox" aria-expanded="false" id="picker-btn">
      <span dir="auto">${esc(label)}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5L12 15l5.5-5.5"/></svg></button>
      <div class="picker-pop" id="picker-pop" role="listbox" aria-label="פרויקט" hidden>
        <button type="button" role="option" data-project="" aria-selected="${!chosen}"><span>כל הפרויקטים</span></button>
        ${projects.map((p) => `<button type="button" role="option" data-project="${esc(p.name)}" aria-selected="${p.name === chosen}"><span dir="auto">${esc(p.name)}</span><span class="n">${p.open}</span></button>`).join('')}
      </div></div>`;
    const LIMIT = 12;
    const col = (c) => `<section class="col" data-col="${c.key}"><h2><span>${c.label}</span><span class="n">${c.cards.length}</span></h2>
      <div class="cards">${c.cards.slice(0, LIMIT).map(card).join('') || '<div class="col-empty">אין כאן כלום</div>'}</div>
      ${c.cards.length > LIMIT ? `<button class="more" type="button" data-more="${c.key}">עוד ${c.cards.length - LIMIT}</button>` : ''}</section>`;
    const snoozed = board.reminded.length ? `<details class="fine snoozed"><summary>ממתינות לתזכורת · ${board.reminded.length}</summary><div class="rows">${board.reminded.map((c) => `<div class="row" tabindex="0" role="button" data-card="${esc(c.key)}"><div class="main-col"><div class="title" dir="auto">${esc(c.title)}</div><div class="meta">${esc(c.project)} · <span class="ltr">${esc(c.id)}</span></div></div><div class="end">${esc(whenText(c.remindAt))}</div></div>`).join('')}</div></details>` : '';
    el.innerHTML = head('משימות', chosen ? '' : `${projects.length} פרויקטים עם משימות`, picker) + `<div class="board">${board.map(col).join('')}</div>` + snoozed;
    const byKey = new Map([...board.flatMap((c) => c.cards), ...board.reminded].map((c) => [c.key, c]));
    const open = (e) => {
      const t = e.target.closest('[data-card]'); if (!t || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault(); const c = byKey.get(t.dataset.card); if (c) openTask(c);
    };
    // On the board and the folded list themselves: the screen box is emptied into the page, so its own listeners are lost.
    el.querySelectorAll('.board, .snoozed').forEach((x) => { x.addEventListener('click', open); x.addEventListener('keydown', open); });

    const btn = $('#picker-btn', el); const pop = $('#picker-pop', el);
    const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    btn.addEventListener('click', (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; btn.setAttribute('aria-expanded', String(!pop.hidden)); });
    document.addEventListener('click', close, { once: true });
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-project]'); if (!b) return;
      sessionStorage.setItem('wp-home-project', b.dataset.project); show('tasks');
    });
    el.querySelectorAll('[data-more]').forEach((b) => b.addEventListener('click', () => {
      const c = board.find((x) => x.key === b.dataset.more);
      b.previousElementSibling.innerHTML = c.cards.map(card).join(''); b.remove();
    }));
  },

  async working(el) {
    const state = await claims();
    if (state && state.down) {
      el.innerHTML = head('מי עובד איפה') + '<div class="empty"><strong>הכלי לא עונה כרגע</strong>"Hey, I\'m Working Here" מחובר ל-Watchpost, אבל השירות שלו לא ענה. ננסה שוב בעוד דקה.</div>';
      return;
    }
    const v = workingView(state);
    if (v) { const he = await heTitles(); v.claims.forEach((c) => { c.task = heTitle(c.task, he); }); v.issues.forEach((i) => { i.title = heTitle(i.title, he); }); }
    if (!v) {
      el.innerHTML = head('מי עובד איפה') + '<div class="empty"><strong>הכלי עוד לא מחובר</strong>כש-"Hey, I\'m Working Here" יתחבר ל-Watchpost, יופיע כאן מי עובד על איזו משימה ועל אילו קבצים.</div>';
      return;
    }
    const claimRows = v.claims.map((c) => `<tr class="${c.stale ? 'stale' : ''}">
      <td><div dir="auto">${esc(c.task)}</div><div class="sub">${esc(c.project)}${c.taskId && c.taskId !== c.task ? ` · <span class="ltr">${esc(c.taskId)}</span>` : ''}</div></td>
      <td><div dir="auto">${esc(c.holder)}</div><div class="sub">${c.stale ? 'לא נשמע ' : 'נשמע '}${esc(c.lastSeen)}</div>${c.branch && c.branch !== c.holder ? `<div class="sub ltr branch">${esc(c.branch)}</div>` : ''}</td>
      <td class="files" title="${esc(c.files.join(', '))}">${esc(filesText(c.files)) || '<span class="sub">—</span>'}</td>
      <td class="sub nowrap">${esc(c.since)}</td>
      <td>${c.stale ? `<button class="btn-outline" type="button" data-take="${esc(c.claimId)}">לקחת</button>` : ''}</td></tr>`).join('');
    const issueRow = (i) => `<div class="row"><div class="kind ltr">${esc(i.id)}</div><div class="main-col"><div class="title" dir="auto" title="${esc(i.title)}">${esc(i.title)}</div><div class="meta">${i.holder ? `<span class="ltr">${esc(i.holder)}</span>` : 'אף אחד'}</div></div></div>`;
    const ISSUES = 8;
    const issueRows = v.issues.slice(0, ISSUES).map(issueRow).join('');
    el.innerHTML = head('מי עובד איפה', `${v.active} עובדים עכשיו`)
      + (v.claims.length ? `<table class="table"><thead><tr><th>משימה</th><th>מי</th><th>קבצים נעולים</th><th>מאז</th><th></th></tr></thead><tbody>${claimRows}</tbody></table>`
        : '<div class="empty"><strong>אף אחד לא עובד עכשיו</strong></div>')
      + `<h2 class="section-title">תקלות פתוחות · ${v.issues.length}</h2>`
      + (v.issues.length ? `<div class="rows" id="issue-rows">${issueRows}</div>` + (v.issues.length > ISSUES ? '<button class="more-link" type="button" id="issues-all">הכול ›</button>' : '') : '<div class="empty">אין תקלות פתוחות.</div>');
    const allIssues = $('#issues-all', el);
    if (allIssues) allIssues.addEventListener('click', () => { $('#issue-rows', el).innerHTML = v.issues.map(issueRow).join(''); allIssues.remove(); });

    el.querySelectorAll('[data-take]').forEach((b) => b.addEventListener('click', () => take(b, '/api/working-here/takeover',
      { claim_id: b.dataset.take, new_holder: { name: 'noam', kind: 'human' }, why: 'נועם לקח מהמסך' })));
  },

  async today(el) {
    const [raw, he] = await Promise.all([getJson(`/api/today?since=${encodeURIComponent(startOfToday())}`), heTitles()]);
    const v = todayView(raw);
    v.items.forEach((i) => { i.title = heTitle(i.title, he); });
    const audit = v.audit ? `<div class="audit ${v.audit.stale ? 'stale' : ''}"><div dir="auto">${esc(v.audit.text)}</div>
      <div class="meta">${v.audit.stale ? `הבדיקה הלילית האחרונה רצה ${esc(v.audit.age)}, לא הלילה` : `הבדיקה הלילית · ${esc(v.audit.time)}`}</div></div>` : '';
    const rows = v.items.map((i) => `<div class="row"><div class="kind ${esc(i.kind)}">${esc(i.kindHe)}</div><div class="main-col"><div class="title" dir="auto">${esc(i.title)}</div><div class="meta">${esc(i.project)}</div></div><div class="end">${esc(i.time)}</div></div>`).join('');
    el.innerHTML = head('מה קרה היום', v.items.length ? `${v.items.length} דברים מאז חצות` : '') + audit
      + (rows ? `<div class="rows">${rows}</div>` : '<div class="empty"><strong>עוד לא קרה כלום היום</strong>משימות חדשות ומשימות שנגמרו יופיעו כאן.</div>');
  },

  async system(el) {
    const v = await systemData();
    const row = (i) => `<div class="row"><span class="dot ${i.state}"></span><div class="main-col"><div class="title" dir="auto">${esc(i.name)}</div><div class="meta" dir="auto">${esc(i.detail)}</div></div><div class="end">${esc(i.kind)}</div></div>`;
    el.innerHTML = head('מערכת', v.broken.length ? `${v.broken.length} דברים לא תקינים מתוך ${v.broken.length + v.fine.length}` : '')
      + (v.broken.length ? `<div class="rows">${v.broken.map(row).join('')}</div>` : '<div class="all-good">הכול תקין</div>')
      + (v.fine.length ? `<details class="fine"><summary>הכול תקין · ${v.fine.length}</summary><div class="rows">${v.fine.map(row).join('')}</div></details>` : '');
  },

  async settings(el) {
    el.innerHTML = head('הגדרות')
      + '<h2 class="section-title">המסכים הקודמים</h2><p class="muted" style="margin:0 0 14px">הם לא בתפריט יותר, אבל עדיין עובדים.</p>'
      + `<div class="links">${OLD_SCREENS.map(([k, name]) => `<a href="classic.html#${k}">${name}</a>`).join('')}</div>`;
  },
};

const systemData = () => cached('system', async () => {
  const [vps, bots] = await Promise.all([getJson('/api/vps/status').catch(() => ({})), getJson('/api/bots').catch(() => ({}))]);
  if (!vps.services && !bots.bots) throw new Error('no data');
  return systemView({ services: vps.services || [], bots: bots.bots || [] });
});

// ---------- one task, and "להזכיר לי" ----------

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const remindersChanged = () => { cache.delete('reminders'); refreshCounts(); if (current === 'tasks') show('tasks', { quiet: true }); };

function openTask(c) {
  const ref = { project: c.project, taskId: c.id };
  // Opening a task that came back from its reminder is what clears it.
  if (c.returned) post('/api/task-reminders/clear', ref).then(remindersChanged).catch(() => {});
  const dlg = document.createElement('dialog'); dlg.className = 'task-sheet';
  dlg.innerHTML = `<form method="dialog" class="sheet-x"><button aria-label="סגירה">✕</button></form>
    <div class="sheet-title" dir="auto">${esc(c.title)}</div>
    <div class="meta">${esc(c.project)} · <span class="ltr">${esc(c.id)}</span>${c.holder ? ` · ${esc(c.holder)}` : ''}${c.age ? ` · ${esc(c.age)}` : ''}</div>
    ${c.remindAt ? `<p class="sheet-note">תחזור ${esc(whenText(c.remindAt))}</p>` : ''}
    <h2 class="section-title">להזכיר לי</h2>
    <div class="quick">${quickTimes().map((q) => `<button type="button" class="btn-outline" data-at="${q.at.toISOString()}">${q.label}</button>`).join('')}</div>
    ${c.remindAt ? '<button type="button" class="more-link" data-clear>לבטל את התזכורת</button>' : ''}
    <div class="inline-msg" hidden></div>`;
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  const fail = () => { const m = $('.inline-msg', dlg); m.hidden = false; m.textContent = 'זה לא הצליח. אפשר לנסות שוב.'; };
  dlg.addEventListener('click', async (e) => {
    if (e.target === dlg) { dlg.close(); return; }
    const b = e.target.closest('[data-at],[data-clear]'); if (!b) return;
    b.disabled = true;
    try {
      if (b.dataset.at) {
        const prev = c.remindAt;
        await post('/api/task-reminders', { ...ref, title: c.title, remindAt: b.dataset.at });
        dlg.close(); remindersChanged();
        undoLine(`המשימה תחזור ${whenText(b.dataset.at)}`, () => (prev
          ? post('/api/task-reminders', { ...ref, title: c.title, remindAt: prev })
          : post('/api/task-reminders/clear', ref)).then(remindersChanged));
      } else {
        await post('/api/task-reminders/clear', ref); dlg.close(); remindersChanged();
      }
    } catch { b.disabled = false; fail(); }
  });
  dlg.showModal();
}

function undoLine(text, undo) {
  document.querySelector('.undo-line')?.remove();
  const bar = document.createElement('div'); bar.className = 'undo-line'; bar.setAttribute('role', 'status');
  bar.innerHTML = `<span>${esc(text)}</span><button type="button">ביטול</button>`;
  document.body.append(bar);
  const t = setTimeout(() => bar.remove(), 6000);
  bar.querySelector('button').addEventListener('click', () => { clearTimeout(t); bar.remove(); undo().catch(() => {}); });
}

async function take(button, path, body) {
  button.disabled = true;
  const msg = document.createElement('div'); msg.className = 'inline-msg';
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) { cache.delete('working'); show('working'); return; }
    msg.textContent = res.status === 409 ? 'מישהו עובד על זה עכשיו.' : res.status === 404 ? 'הכלי עוד לא תומך בזה.' : 'זה לא הצליח. אפשר לנסות שוב.';
  } catch { msg.textContent = 'Watchpost לא ענה.'; }
  button.disabled = false; button.after(msg);
}

// ---------- routing and refresh ----------

let current = '';
let timer = null;
let token = 0;

async function show(screen, { quiet = false } = {}) {
  current = screen;
  renderMenu(screen);
  const el = $('#screen');
  const mine = ++token;
  if (!quiet) el.innerHTML = loadingRows;
  document.title = `Watchpost · ${(MENU.find(([k]) => k === screen) || [, 'הגדרות'])[1]}`;
  try {
    const box = document.createElement('div');
    await SCREENS[screen](box);
    if (mine === token) el.replaceChildren(...box.childNodes);
  } catch {
    if (mine === token) el.innerHTML = failed('המסך');
  }
}

function onRoute() {
  const r = route(location.hash);
  if (r.old) { location.replace(`classic.html#${r.old}`); return; }
  show(r.screen);
}

function schedule() {
  clearInterval(timer);
  timer = setInterval(() => {
    if (document.hidden || current === 'settings' || current === 'line') return;
    refreshCounts(); show(current, { quiet: true });
  }, REFRESH_MS);
}

window.addEventListener('hashchange', onRoute);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshCounts(); if (current !== 'line') show(current, { quiet: true }); } });
onRoute();
refreshCounts();
schedule();
