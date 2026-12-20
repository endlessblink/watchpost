// Watchpost home (redesign approved by Noam 19.12.2026): the pure logic behind every screen.
// No DOM and no fetch here, so each rule is tested on its own (tests/unit/home-model.test.js).

const DAY = 86400000;
export const WEEK_MS = 7 * DAY;

const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : null; };

/** "היום", "אתמול", "לפני 3 ימים", "לפני שבועיים"... An unknown time gives '' (never a made-up age). */
export function ageText(iso, now = Date.now()) {
  const t = ms(iso);
  if (t === null) return '';
  const days = Math.floor((now - t) / DAY);
  if (days <= 0) return 'היום';
  if (days === 1) return 'אתמול';
  if (days < 7) return `לפני ${days} ימים`;
  const weeks = Math.floor(days / 7);
  if (weeks === 1) return 'לפני שבוע';
  if (weeks === 2) return 'לפני שבועיים';
  if (weeks < 9) return `לפני ${weeks} שבועות`;
  const months = Math.floor(days / 30);
  return months <= 1 ? 'לפני חודש' : `לפני ${months} חודשים`;
}

/** "לפני 5 דק׳" for heartbeats; hours past the first. */
export function sinceText(iso, now = Date.now()) {
  const t = ms(iso);
  if (t === null) return '';
  const min = Math.max(0, Math.round((now - t) / 60000));
  if (min < 1) return 'עכשיו';
  if (min < 60) return `לפני ${min} דק׳`;
  const h = Math.floor(min / 60);
  if (h < 24) return h === 1 ? 'לפני שעה' : `לפני ${h} שעות`;
  return ageText(iso, now);
}

export function clockText(iso) {
  const t = ms(iso);
  if (t === null) return '';
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------- board ----------

export const COLUMNS = [
  { key: 'waiting', label: 'מחכה לך' },
  { key: 'working', label: 'בעבודה' },
  { key: 'open', label: 'פתוחות' },
  { key: 'done', label: 'נגמרו השבוע' },
];

const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** Which column a task status goes to: "review" waits for Noam's check, so it is his. */
export function columnOf(status) {
  switch (String(status || '')) {
    case 'review': return 'waiting';
    case 'in-progress': return 'working';
    case 'done': return 'done';
    default: return 'open'; // todo, paused, anything new
  }
}

/** Holder of a task from the "Hey, I'm Working Here" claims; null when nobody claimed it (the card then says nothing). */
export function holderMap(state) {
  const map = new Map();
  for (const c of (state && state.claims) || []) {
    if (!c || !c.task_id || !c.holder) continue;
    const name = holderLabel(c.holder);
    if (c.project) map.set(`${c.project}:${c.task_id}`, name);
    if (!map.has(c.task_id)) map.set(c.task_id, name);
  }
  return map;
}

/**
 * Projects whose plan file is re-read stamp every task with the same "updated" time (the time of the read), so that
 * time says nothing about the task. A time shared, to the second, by 3+ tasks and 30%+ of a project's tasks is dropped.
 */
export function trustedTimes(tasks) {
  const list = tasks || [];
  const seen = new Map();
  for (const t of list) { const k = String(t.updated_at || '').slice(0, 19); if (k) seen.set(k, (seen.get(k) || 0) + 1); }
  const bulk = new Set([...seen].filter(([, n]) => n >= 3 && n >= 0.3 * list.length).map(([k]) => k));
  return (t) => (t.updated_at && !bulk.has(String(t.updated_at).slice(0, 19)) ? t.updated_at : null);
}

/**
 * One board across projects.
 * perProject: [{ project, tasks: [{id,title,status,priority,updated_at}] }] from /api/project-tasks.
 * decisions: pending decisions from /api/decisions (they wait for Noam too).
 * doneFeed: "task_done" items of the last week from /api/today (closing times the task databases record).
 */
export function buildBoard(perProject, { decisions = [], claims = null, project = '', doneFeed = [], now = Date.now() } = {}) {
  const holders = holderMap(claims);
  const cols = { waiting: [], working: [], open: [], done: [] };
  const weekAgo = now - WEEK_MS;
  const doneSeen = new Set();
  for (const block of perProject || []) {
    if (project && block.project !== project) continue;
    const timeOf = trustedTimes(block.tasks);
    for (const t of block.tasks || []) {
      const col = columnOf(t.status);
      const time = timeOf(t);
      if (col === 'done') { const at = ms(time); if (at === null || at < weekAgo) continue; doneSeen.add(`${block.project}:${t.id}`); }
      cols[col].push({
        key: `${block.project}:${t.id}`, id: t.id, title: String(t.title || t.id || ''), project: block.project,
        holder: holders.get(`${block.project}:${t.id}`) || holders.get(t.id) || null,
        age: ageText(time, now), at: ms(time) || 0, prio: PRIO[t.priority] ?? 9, kind: 'task',
      });
    }
  }
  for (const i of doneFeed || []) {
    const key = `${i.project}:${i.task_id}`;
    const at = ms(i.at);
    if (i.kind !== 'task_done' || at === null || at < weekAgo || doneSeen.has(key)) continue;
    if (project && i.project !== project) continue;
    doneSeen.add(key);
    cols.done.push({ key, id: i.task_id || '', title: String(i.title || ''), project: i.project || '', holder: null,
      age: ageText(i.at, now), at, prio: 9, kind: 'task' });
  }
  for (const d of decisions || []) {
    if (project && d.project !== project) continue;
    cols.waiting.push({ key: `decision:${d.id}`, id: d.task_id || '', title: String(d.title || ''), project: d.project || '',
      holder: null, age: ageText(d.created_at, now), at: ms(d.created_at) || 0, prio: -1, kind: 'decision' });
  }
  const byPrioThenNew = (a, b) => (a.prio - b.prio) || (b.at - a.at);
  cols.waiting.sort(byPrioThenNew); cols.working.sort(byPrioThenNew); cols.open.sort(byPrioThenNew);
  cols.done.sort((a, b) => b.at - a.at);
  return COLUMNS.map((c) => ({ ...c, cards: cols[c.key] }));
}

/** Projects worth a place on the board: not archived, with at least one task. Most open work first. */
export function boardProjects(enriched) {
  return (Array.isArray(enriched) ? enriched : [])
    .filter((p) => p && !p.archived && p.taskStats && p.taskStats.total > 0 && !p.planDoor)
    .map((p) => ({ name: p.name, open: (p.taskStats.total || 0) - (p.taskStats.done || 0) }))
    .sort((a, b) => (b.open - a.open) || a.name.localeCompare(b.name));
}

// ---------- who works where ----------

/** "termcontrol/bridge/server.mjs" -> "server.mjs"; a folder keeps its slash: "termcontrol/app/" -> "app/". */
export function shortPath(p) {
  const s = String(p || '');
  const folder = s.endsWith('/');
  const parts = s.replace(/\/+$/, '').split('/').filter(Boolean);
  const last = parts[parts.length - 1] || s;
  return folder ? `${last}/` : last;
}

/** The "Hey, I'm Working Here" state (devops/working-here/CONTRACT.md) as rows; null when the tool is not connected. */
export function workingView(state, now = Date.now()) {
  if (!state || !Array.isArray(state.claims)) return null;
  const claims = state.claims.map((c) => ({
    claimId: c.claim_id, task: c.title_he || c.task_id || '', taskId: c.task_id || '', project: c.project || '',
    holder: holderLabel(c.holder), branch: (c.holder && c.holder.name) || '', lastSeen: sinceText(c.last_seen_at, now),
    files: (c.paths || []).map(shortPath), since: sinceText(c.claimed_at, now),
    stale: c.state === 'stale',
  }));
  claims.sort((a, b) => Number(b.stale) - Number(a.stale));
  // Unheld first, then newest (a higher TF number is newer). Taking an issue is not in the contract yet: no button.
  const num = (id) => Number((String(id).match(/\d+/) || [0])[0]);
  const issues = (state.issues || []).map((i) => ({ id: i.tf_id || '', title: i.title_he || '', holder: i.holder || null }))
    .sort((a, b) => Number(!!a.holder) - Number(!!b.holder) || num(b.id) - num(a.id));
  return { claims, issues, active: claims.filter((c) => !c.stale).length };
}

const KIND_LABEL = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', gemini: 'Gemini' };

/** Who holds a claim, as a person reads it: "Claude", "Codex", "בוט Desk", "נועם". The branch-like name is shown apart. */
export function holderLabel(holder) {
  if (!holder) return '';
  const name = String(holder.name || '');
  if (KIND_LABEL[holder.kind]) return KIND_LABEL[holder.kind];
  if (holder.kind === 'bot') return `בוט ${name.replace(/^bot[/:-]?/i, '') || ''}`.trim();
  if (holder.kind === 'human') return name.toLowerCase() === 'noam' ? 'נועם' : name;
  return name;
}

/** "3 קבצים: a, b" — the count and at most two short names. */
export function filesText(files) {
  if (!files || !files.length) return '';
  const names = files.slice(0, 2).join(', ');
  return files.length === 1 ? names : `${files.length} קבצים: ${names}${files.length > 2 ? '…' : ''}`;
}

// ---------- Hebrew titles ----------

/** FNV-1a of the English title: the cache key, so a changed title gets a new translation. */
export function titleHash(title) {
  let h = 0x811c9dc5;
  const s = String(title || '').trim();
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

const HAS_HEBREW = /[֐-׿]/;

/** The cached short Hebrew title when there is one; Hebrew titles and unknown ones stay as they are. */
export function heTitle(title, map) {
  const s = String(title || '');
  if (!s || HAS_HEBREW.test(s) || !map) return s;
  return map[titleHash(s)] || s;
}

// ---------- system ----------

const KIND_OF_CATEGORY = { bots: 'בוט', apps: 'אפליקציה', infrastructure: 'תשתית', containers: 'שרת' };
const DETAIL_HE = [
  [/^running but not responding$/i, 'פועל אבל לא עונה'],
  [/^running$/i, 'פועל'], [/^active$/i, 'פעיל'], [/^exited$/i, 'נעצר'], [/^stopped$/i, 'נעצר'],
  [/^files present$/i, 'הקבצים במקום'],
];

/** Short Hebrew for the service words Watchpost reports; anything it does not know stays as it is. */
export function detailHe(detail) {
  const s = String(detail || '').trim();
  for (const [re, he] of DETAIL_HE) if (re.test(s)) return he;
  return s
    .replace(/\brunning\b/gi, 'פועל').replace(/\bexited\b/gi, 'נעצר').replace(/\bactive\b/gi, 'פעיל')
    .replace(/\bMain\b/g, 'ראשי').replace(/\bGateway\b/g, 'שער').replace(/\bDashboard\b/g, 'לוח').replace(/\bBot\b/g, 'בוט')
    .split(' / ').filter((p) => !/:\s*\?$/.test(p.trim())).join(' / ').replace(/^\?$/, '');
}

const RANK = { red: 0, amber: 1, green: 2 };

/**
 * Health + Server + Bots in one list: what is broken first (red, then amber), then everything fine.
 * A bot listed twice by the API, or already listed as a service, is shown once; retired and paused bots are left out.
 */
export function systemView({ services = [], bots = [] } = {}) {
  const seen = new Set();
  const items = [];
  // A bot that is retired or paused on purpose is not broken, also where the server still lists its service.
  const resting = new Set();
  for (const b of bots || []) {
    if (b && (b.lifecycle === 'retired' || b.lifecycle === 'paused')) [b.id, ...(b.aliases || [])].forEach((k) => resting.add(k));
  }
  for (const s of services || []) {
    if (!s || seen.has(s.id) || resting.has(s.id)) continue;
    seen.add(s.id);
    items.push({ id: s.id, name: s.name || s.id, kind: KIND_OF_CATEGORY[s.category] || 'שירות', state: RANK[s.status] !== undefined ? s.status : 'amber', detail: detailHe(s.detail) });
  }
  for (const b of bots || []) {
    if (!b || seen.has(b.id)) continue;
    if (b.lifecycle === 'retired' || b.lifecycle === 'paused') continue;
    const aliasSeen = (b.aliases || []).some((a) => seen.has(a));
    seen.add(b.id);
    if (aliasSeen) continue;
    items.push({ id: b.id, name: b.name || b.id, kind: 'בוט', state: RANK[b.status] !== undefined ? b.status : 'amber', detail: detailHe(b.statusDetail) });
  }
  const broken = items.filter((i) => i.state !== 'green').sort((a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name));
  const fine = items.filter((i) => i.state === 'green').sort((a, b) => a.name.localeCompare(b.name));
  return { broken, fine, summary: broken.length ? `${broken.length} לא תקינים` : 'תקין' };
}

// ---------- today ----------

const KIND_HE = { task_new: 'חדש', task_done: 'נגמר', failure: 'תקלה', waiting: 'מחכה לך', note: 'הערה' };

export function todayView(today, now = Date.now()) {
  const items = ((today && today.items) || []).map((i) => ({
    key: i.id, title: String(i.title || ''), project: i.project || '', kind: i.kind, kindHe: KIND_HE[i.kind] || '', time: clockText(i.at),
  }));
  const a = today && today.audit;
  let audit = null;
  if (a && a.summary) {
    const t = ms(a.at);
    const fresh = t !== null && now - t < 1.5 * DAY;
    audit = { text: a.summary, time: clockText(a.at), stale: !fresh, age: ageText(a.at, now) };
  }
  return { audit, items };
}

/** Midnight today, local time, as ISO: the start of "what happened today". */
export function startOfToday(now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

// ---------- screens and the old addresses ----------

export const SCREENS = ['waiting', 'line', 'tasks', 'working', 'today', 'system', 'settings'];

/** The old tabs: hidden from the menu, still reachable at classic.html#<key> and from Settings. */
export const OLD_SCREENS = [
  ['kanban', 'לוח המשימות הישן'], ['flow', 'זרימה'], ['projects', 'פרויקטים'], ['builds', 'שחרורים'],
  ['factory', 'מפעל'], ['docs', 'מסמכים'], ['skills', 'כישורים'], ['stats', 'סטטיסטיקה'],
  ['health', 'בריאות'], ['vps', 'שרת'], ['bots', 'בוטים'],
];

/** "#kanban" (an old address) -> that old screen; "#tasks" -> a new screen; anything else -> the first screen. */
export function route(hash) {
  const h = String(hash || '').replace(/^#\/?/, '');
  if (OLD_SCREENS.some(([k]) => k === h)) return { old: h };
  return { screen: SCREENS.includes(h) ? h : 'waiting' };
}

// ---------- "להזכיר לי" (Q-74, Noam approved 19.12.2026) ----------
// Same key as TermFleet's shared reminders file: "<project folder, lower case>#<TASK-ID, dots -> dashes>".

export function reminderKey(project, taskId) {
  const p = String(project || '').trim().toLowerCase().split('/').filter(Boolean).pop() || '';
  return `${p}#${String(taskId || '').trim().toUpperCase().replace(/\./g, '-')}`;
}

/** Hides tasks whose reminder is still ahead, marks the ones that came back, and lists the hidden ones (soonest first). */
export function applyReminders(board, reminders, now = Date.now()) {
  const byKey = new Map((reminders || []).map((r) => [reminderKey(r.project, r.taskId), r]));
  const waiting = [];
  for (const col of board) {
    if (col.key === 'done') continue;
    col.cards = col.cards.filter((c) => {
      if (c.kind !== 'task' || !c.id) return true;
      const r = byKey.get(reminderKey(c.project, c.id));
      if (!r) return true;
      const at = Date.parse(r.remindAt);
      if (at > now) { waiting.push({ ...c, remindAt: r.remindAt, at }); return false; }
      c.returned = true;
      return true;
    });
  }
  waiting.sort((a, b) => a.at - b.at);
  return waiting;
}

const at = (d, h) => { const x = new Date(d); x.setHours(h, 0, 0, 0); return x; };
const plusDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

/** The quick times: tonight 20:00 (only when it is more than 30 minutes away), tomorrow 09:00, in 3 days 09:00, next Sunday 09:00. */
export function quickTimes(now = new Date()) {
  const out = [];
  const tonight = at(now, 20);
  if (tonight - now > 30 * 60000) out.push({ key: 'tonight', label: 'הערב ב-20:00', at: tonight });
  out.push({ key: 'tomorrow', label: 'מחר ב-09:00', at: at(plusDays(now, 1), 9) });
  out.push({ key: 'in3', label: 'בעוד 3 ימים', at: at(plusDays(now, 3), 9) });
  const toSunday = ((7 - now.getDay()) % 7) || 7;
  out.push({ key: 'sunday', label: 'ביום ראשון הבא', at: at(plusDays(now, toSunday), 9) });
  return out;
}

const DAYS_HE = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
/** "היום 20:00" / "מחר 09:00" / "יום ראשון 09:00" / "22.12 09:00" */
export function whenText(iso, now = new Date()) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(now)) / 86400000);
  if (diff === 0) return `היום ${hm}`;
  if (diff === 1) return `מחר ${hm}`;
  if (diff > 1 && diff < 7) return `יום ${DAYS_HE[d.getDay()]} ${hm}`;
  return `${d.getDate()}.${d.getMonth() + 1} ${hm}`;
}
