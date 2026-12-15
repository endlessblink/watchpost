'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');

// One engine = one SQLite handle. createEngine() makes an independent one per project;
// the module-level exports below are a default engine kept for existing callers.
function createEngine() {
let db = null;
let commentContentColumn = 'content';

// ── Database lifecycle ──────────────────────────────────────────────

function initDb(dbPath) {
  const dir = require('path').dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT DEFAULT 'planned',
      priority TEXT DEFAULT 'P2',
      lane TEXT,
      created_at TEXT,
      updated_at TEXT,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS deps (
      task_id TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      PRIMARY KEY (task_id, depends_on)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      content TEXT,
      created_at TEXT
    );
  `);

  // Older project databases use body (including a NOT NULL constraint).
  const commentColumns = db.prepare('PRAGMA table_info(comments)').all().map(column => column.name);
  commentContentColumn = commentColumns.includes('content') ? 'content' : 'body';

  const columns = db.prepare("PRAGMA table_info(tasks)").all().map(column => column.name);
  if (!columns.includes('lane')) {
    db.exec('ALTER TABLE tasks ADD COLUMN lane TEXT');
  }
  if (!columns.includes('archived_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
  }
  if (!columns.includes('archive_reason')) {
    db.exec('ALTER TABLE tasks ADD COLUMN archive_reason TEXT');
  }
  if (!columns.includes('archive_status')) {
    db.exec('ALTER TABLE tasks ADD COLUMN archive_status TEXT');
    db.exec('UPDATE tasks SET archive_status = status WHERE archived_at IS NOT NULL');
  }
  if (!columns.includes('archive_disposition')) {
    db.exec('ALTER TABLE tasks ADD COLUMN archive_disposition TEXT');
    db.exec("UPDATE tasks SET archive_disposition = 'completed' WHERE archived_at IS NOT NULL");
  }

  return db;
}

function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

// ── MD Parsing ──────────────────────────────────────────────────────

const TASK_ID_SOURCE = '[A-Z][A-Z0-9]*-\\d+[a-z]?';
const TASK_HEADER_RE = new RegExp('^#{2,6}\\s+((?:(?:~~|\\*\\*|`))*)(' + TASK_ID_SOURCE + ')((?:(?:~~|\\*\\*|`))*)(?:\\s*[:\\-–—]\\s*|\\s+)(.+?)(?:\\s*\\(([^)]+)\\))?\\s*$');
const FIELD_RE = /^\s*(?:[-*]\s+)?(?:\*\*([\w \/]+):?\*\*:?|([\w \/]+):)\s*(.*)/;

// Table row: | ID | title | priority | status | deps |
// Handles: bold (**TASK-001**), strikethrough (~~TASK-001~~), combined (~~**TASK-001**~~)
// Cells may be wrapped in ~~ and/or ** for done tasks
const TABLE_ROW_RE = new RegExp('^\\|\\s*(?:(?:~~|\\*\\*|`))*(' + TASK_ID_SOURCE + ')(?:(?:~~|\\*\\*|`))*\\s*\\|');

const STATUS_EMOJI_MAP = {
  '🔄 IN PROGRESS': 'in_progress',
  '🔄 in progress': 'in_progress',
  '⏸️ PAUSED': 'paused',
  '⏸ PAUSED': 'paused',
  '👀 REVIEW': 'review',
  '✅ DONE': 'done',
  '✅ done': 'done',
};

const STATUS_TEXT_MAP = {
  'in progress': 'in_progress',
  'in_progress': 'in_progress',
  'working': 'in_progress',
  'doing': 'in_progress',
  'wip': 'in_progress',
  'planned': 'planned',
  'open': 'planned',
  'todo': 'planned',
  'paused': 'paused',
  'blocked': 'paused',
  'review': 'review',
  'verifying': 'review',
  'done': 'done',
  'complete': 'done',
  'completed': 'done',
  // Words a project's own plan tool writes (15.12.2026). READY is built and waiting for the owner;
  // DROPPED/SUPERSEDED are closed, the same as plan-db's own dropped (plan-db-write TO_BOARD).
  'ready': 'review',
  'dropped': 'done',
  'superseded': 'done',
};

const PRIORITY_TEXT_MAP = {
  'p0': 'P0', 'p1': 'P1', 'p2': 'P2', 'p3': 'P3',
  'high': 'P0', 'medium': 'P1', 'low': 'P2',
  'critical': 'P0',
};

function parseStatus(headerEmoji, statusFieldValue, fallback = 'planned') {
  const normalize = (value) => value.replace(/\*\*|~~|`/g, '').trim().replace(/^(?:✅|🔄|⏸️?|👀|🚧)\s*/u, '').trim().toLowerCase();
  const parse = (value) => {
    const lower = normalize(value);
    if (STATUS_TEXT_MAP[lower]) return STATUS_TEXT_MAP[lower];
    const dated = lower.match(/^(in[ _-]progress|planned|todo|paused|blocked|review)\b(?:\s*\(|\s*[-—:]|$)/);
    if (dated) return STATUS_TEXT_MAP[dated[1].replace(/[_-]/g, ' ')] || 'planned';
    if (/^(done|complete|completed)\b/.test(lower)) {
      // Completion claims with outstanding acceptance must stay visible.
      if (/\b(locally|local only|awaiting|pending|remaining|unverified|not deployed|not verified)\b/.test(lower)) return 'review';
      return 'done';
    }
    return null;
  };
  if (statusFieldValue) {
    const status = parse(statusFieldValue);
    if (status) return status;
  }
  if (headerEmoji) {
    const status = STATUS_EMOJI_MAP[headerEmoji.trim()] || parse(headerEmoji);
    if (status) return status;
  }
  return fallback;
}

function parsePriority(value) {
  if (!value) return 'P2';
  const lower = value.trim().toLowerCase();
  return PRIORITY_TEXT_MAP[lower] || 'P2';
}

function parseDeps(value) {
  if (!value) return [];
  if (/^(?:none|no dependencies|[-—])(?:\s|$)/i.test(value.trim())) return [];
  return [...new Set(value.match(new RegExp('(?:[a-zA-Z0-9_./-]+:)?' + TASK_ID_SOURCE + '\\b', 'g')) || [])];
}

function parseMarkdown(mdContent) {
  const lines = mdContent.split('\n');
  const tasks = [];
  let current = null;
  let fence = null;
  let tableColumns = null;
  const tableState = {};

  const flush = () => {
    if (current) tasks.push(current);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;

    // A pipe inside `code` stays in its cell when the plain split overshoots the header (BUG-1718).
    const splitCells = value => require('./plan-status-write').splitRow(value, tableColumns ? tableColumns.length : 0).map(cell => cell.trim());
    // The same table-column rule as the writer, so both read a row the same way (BUG-1718).
    tableColumns = require('./plan-status-write').trackColumns(line, tableColumns, tableState);

    const headerMatch = line.match(TASK_HEADER_RE);
    if (headerMatch) {
      flush();
      const isStrikethrough = headerMatch[1].includes('~~');
      const id = headerMatch[2];
      let title = headerMatch[4].trim();
      const suffix = title.match(/\s+[-–—]\s+((?:DONE|COMPLETED?|IN[ _]PROGRESS|REVIEW|PAUSED|PLANNED)\b.*)$/i);
      const emojiStatus = headerMatch[5] || suffix?.[1] || null;
      if (suffix) title = title.slice(0, suffix.index).trim();
      const headerStatus = emojiStatus ? parseStatus(emojiStatus.replace(/^P[0-4]\s*[,|]\s*/i, ''), null, null) : null;

      current = {
        id,
        title,
        status: isStrikethrough ? 'done' : headerStatus || 'planned',
        statusExplicit: isStrikethrough || !!headerStatus,
        priority: /^P[0-4]\b/i.test(emojiStatus || '') ? parsePriority(emojiStatus.slice(0, 2)) : 'P2',
        lane: '',
        deps: [],
      };
      continue;
    }

    // ── Table row parsing ────────────────────────────────────────────
    const tableMatch = line.match(TABLE_ROW_RE);
    if (tableMatch) {
      // The personal asks register may be embedded in a plan, but is not its
      // development backlog. Its linked Task column points at real task cards.
      if (tableColumns?.includes('kind') && tableColumns.includes('what')) continue;
      flush();
      current = null; // table rows are standalone, not nested under headers

      const taskId = tableMatch[1];
      const isStrikethrough = line.includes('~~');

      // Split cells by |, trim each, filter empties
      const cells = splitCells(line);
      // cells[0] = ID (possibly wrapped in ~~ or **)
      // Remaining cells vary by format — detect which format we have

      let title = '';
      let priority = 'P2';
      let lane = '';
      let status = isStrikethrough ? 'done' : 'planned';
      let deps = [];

      // Clean markdown formatting from a cell value
      const clean = (s) => s.replace(/\*\*/g, '').replace(/~~/g, '').replace(/`/g, '').trim();

      const titleIndex = tableColumns?.findIndex(name => /^(title|task|description|task \/ issue)$/.test(name));
      const statusIndex = tableColumns?.indexOf('status');
      if (titleIndex >= 0 && statusIndex >= 0 && statusIndex < cells.length) {
        title = clean(cells[titleIndex] || '');
        const priorityIndex = tableColumns.indexOf('priority');
        if (priorityIndex >= 0) priority = parsePriority(clean(cells[priorityIndex] || ''));
        const parsedStatus = parseStatus(null, clean(cells[statusIndex] || ''));
        if (!isStrikethrough || parsedStatus === 'review') status = parsedStatus;
        const depsIndex = tableColumns.findIndex(name => /^(deps|dependencies|depends)$/.test(name));
        if (depsIndex >= 0) deps = parseDeps(clean(cells[depsIndex] || ''));
        const laneIndex = tableColumns.indexOf('lane');
        if (laneIndex >= 0) lane = clean(cells[laneIndex] || '');
      } else if (cells.length >= 6 && /^P[0-4]$/i.test(clean(cells[4]))) {
        // Format A1: ID | Lane | Task | Status | Priority | Deps
        lane = clean(cells[1]);
        title = clean(cells[2]);
        priority = parsePriority(clean(cells[4]));
        const rawStatus = clean(cells[3]);
        const parsedStatus = parseStatus(null, rawStatus);
        if (!isStrikethrough || parsedStatus === 'review') status = parsedStatus;
        const depStr = clean(cells[5]);
        if (depStr && depStr !== '-' && depStr !== '—') deps = parseDeps(depStr);
      } else if (cells.length >= 5 || (cells.length >= 4 && /^P[0-4]$/i.test(clean(cells[2])))) {
        // Format A: ID | Title | Priority | Status | Deps
        title = clean(cells[1]);
        priority = parsePriority(clean(cells[2]));
        const rawStatus = clean(cells[3]);
        const parsedStatus = parseStatus(null, rawStatus);
        if (!isStrikethrough || parsedStatus === 'review') status = parsedStatus;
        const depStr = clean(cells[4] || '');
        if (depStr && depStr !== '-') deps = parseDeps(depStr);
      } else if (cells.length >= 3) {
        // Format B: ID | Priority | Title (with possible emoji status)
        const cell1 = clean(cells[1]);
        const cell2 = clean(cells[2]);

        // Detect if cell1 is a priority (P0/P1/P2/P3) or a title
        if (/^P[0-4]$/i.test(cell1)) {
          priority = parsePriority(cell1);
          title = cell2;
        } else {
          // cell1 is the title, cell2 might be priority or deps
          title = cell1;
          if (/^P[0-4]$/i.test(cell2)) {
            priority = parsePriority(cell2);
          }
        }

        // Check for emoji status in the title or raw cells
        const rawLine = cells.join(' ');
        if (!isStrikethrough) {
          if (/DONE|done/.test(rawLine)) status = 'done';
          else if (/IN.?PROGRESS|WIP|wip/i.test(rawLine)) status = 'in_progress';
          else if (/REVIEW|review/i.test(rawLine)) status = 'review';
          else if (/PAUSED|FROZEN|paused|frozen/i.test(rawLine)) status = 'paused';
          else if (/TODO|PLANNED|todo|planned/i.test(rawLine)) status = 'planned';
        }
      } else if (cells.length >= 2) {
        // Format C: ID | Title (no status/priority)
        title = clean(cells[1]);
        // BUG-1718: free text has no status cell, so a struck-through id is the only explicit mark and wins.
        if (!isStrikethrough) status = parseStatus(null, title, null) || status;
      }

      // Strip leading emoji status markers from title
      title = title.replace(/^[\u2705\u{1F9CA}\u{1F440}\u{1F6A7}\u26A0\uFE0F\u{1F525}\u2B50]\s*/u, '').trim();

      // Skip template/example rows
      if (title && !taskId.includes('XXX')) {
        const statusExplicit = isStrikethrough || (statusIndex >= 0) || status !== 'planned' || /\b(TODO|PLANNED)\b/i.test(cells.slice(1).join(' '));
        tasks.push({ id: taskId, title, status, statusExplicit, priority, lane, deps });
      }
      continue;
    }

    // A new section (h1, h2, h3) that isn't a task header ends current task
    if (current && /^#{1,3}\s/.test(line)) {
      flush();
      current = null;
      continue;
    }

    if (!current) continue;

    for (const part of line.split(/\s*\|\s*(?=\*\*[\w /]+:?\*\*)/)) {
      const fieldMatch = part.match(FIELD_RE);
      if (!fieldMatch) continue;
      const name = (fieldMatch[1] || fieldMatch[2]).trim();
      const value = fieldMatch[3].trim();

      if (name === 'Status') {
        const parsed = parseStatus(null, value, null);
        if (parsed) {
          current.statusExplicit = true;
          if (current.status !== 'done' || parsed === 'review') current.status = parsed;
        }
      } else if (name === 'Priority') {
        current.priority = parsePriority(value);
      } else if (name === 'Lane') {
        current.lane = value;
      } else if (['depends', 'dependencies', 'depends on', 'blocked by'].includes(name.toLowerCase())) {
        current.deps = parseDeps(value);
      }
    }
  }

  flush();
  return tasks;
}

// ── MASTER_PLAN.md sync ─────────────────────────────────────────────

// A task can appear several times in a plan (summary row, detail header, update log); later explicit status wins.
function mergeParsed(parsedTasks) {
  const taskMap = new Map();
  for (const task of parsedTasks) {
    const existing = taskMap.get(task.id);
    taskMap.set(task.id, existing ? {
      ...existing,
      ...task,
      status: task.statusExplicit ? task.status : existing.status,
      deps: task.deps.length > 0 ? task.deps : existing.deps,
      lane: task.lane || existing.lane,
    } : task);
  }
  return taskMap;
}

// The status the board will show for one task of a plan's text (null: the board does not read it).
function readPlanStatus(mdContent, taskId) {
  return mergeParsed(parseMarkdown(mdContent)).get(taskId)?.status ?? null;
}

function syncFromMarkdown(mdPath) {
  const content = fs.readFileSync(mdPath, 'utf8');
  const tasks = Array.from(mergeParsed(parseMarkdown(content)).values());
  const now = new Date().toISOString();

  const upsertTask = db.prepare(`
    INSERT INTO tasks (id, title, status, priority, lane, created_at, updated_at)
    VALUES (@id, @title, @status, @priority, @lane, @now, @now)
    ON CONFLICT(id) DO UPDATE SET
      title = @title,
      status = @status,
      priority = @priority,
      lane = @lane,
      updated_at = @now,
      closed_at = CASE WHEN @status = 'done' THEN COALESCE(tasks.closed_at, @now) ELSE NULL END,
      archived_at = CASE WHEN @status = tasks.archive_status THEN tasks.archived_at ELSE NULL END,
      archive_reason = CASE WHEN @status = tasks.archive_status THEN tasks.archive_reason ELSE NULL END,
      archive_disposition = CASE WHEN @status = tasks.archive_status THEN tasks.archive_disposition ELSE NULL END,
      archive_status = CASE WHEN @status = tasks.archive_status THEN tasks.archive_status ELSE NULL END
  `);

  const deleteDeps = db.prepare('DELETE FROM deps WHERE task_id = ?');
  const insertDep = db.prepare('INSERT OR IGNORE INTO deps (task_id, depends_on) VALUES (?, ?)');

  const syncAll = db.transaction(() => {
    for (const task of tasks) {
      upsertTask.run({ id: task.id, title: task.title, status: task.status, priority: task.priority, lane: task.lane || '', now });
      deleteDeps.run(task.id);
      for (const dep of task.deps) {
        insertDep.run(task.id, dep);
      }
    }
  });

  syncAll();
  // The plan file is the source of truth: a task that is no longer in it is no longer on the board (Noam 2 Nov: 246 old tasks stayed after the plan was cleaned).
  const keep = new Set(tasks.map((t) => t.id));
  const gone = db.prepare('SELECT id FROM tasks').all().map((r) => r.id).filter((id) => !keep.has(id));
  if (gone.length) {
    const dropTask = db.prepare('DELETE FROM tasks WHERE id = ?');
    // A surviving task still owns its prerequisite reference even when that
    // prerequisite is archived; absence is unresolved, not completion.
    const dropDeps = db.prepare('DELETE FROM deps WHERE task_id = ?');
    const dropComments = db.prepare('DELETE FROM comments WHERE task_id = ?');
    db.transaction(() => { for (const id of gone) { dropDeps.run(id); dropComments.run(id); dropTask.run(id); } })();
  }
  return tasks.length;
}

function writeBackStatus(mdPath, taskId, newStatus) {
  // One writer for every plan shape the parser reads (BUG-1718).
  const { setPlanStatus } = require('./plan-status-write');
  const result = setPlanStatus(fs.readFileSync(mdPath, 'utf8'), taskId, newStatus);
  // Write only when the board will then show the new status, never a half-changed plan.
  if (result.changed && result.ok) fs.writeFileSync(mdPath, result.text, 'utf8');
  return result;
}

// ── Query functions ─────────────────────────────────────────────────

function getTasks(filters) {
  let sql = `SELECT tasks.*, (SELECT ${commentContentColumn} FROM comments WHERE task_id = tasks.id
    AND ${commentContentColumn} LIKE '[Task audit %' ORDER BY id DESC LIMIT 1) AS audit_note,
    (SELECT COUNT(*) FROM deps WHERE deps.task_id = tasks.id) AS dep_count,
    (SELECT COUNT(*) FROM deps WHERE deps.depends_on = tasks.id) AS dependent_count FROM tasks`;
  const conditions = [];
  const params = {};

  if (filters?.archivedOnly) conditions.push('archived_at IS NOT NULL');
  else if (!filters?.includeArchived) conditions.push('archived_at IS NULL');

  if (filters) {
    if (filters.status) {
      conditions.push('status = @status');
      params.status = filters.status;
    }
    if (filters.priority) {
      conditions.push('priority = @priority');
      params.priority = filters.priority;
    }
  }

  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY id';

  return db.prepare(sql).all(params);
}

function getTask(id) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!task) return null;
  task.deps = db.prepare('SELECT depends_on FROM deps WHERE task_id = ?').all(id).map(r => r.depends_on);
  task.comments = db.prepare(`SELECT *, ${commentContentColumn} AS content FROM comments WHERE task_id = ? ORDER BY created_at, id`).all(id);
  task.audit_note = [...task.comments].reverse().find(comment => comment.content?.startsWith('[Task audit '))?.content || null;
  return task;
}

function getReady() {
  // Available work is planned; paused/review/already-running work is not ready
  // to claim. A prerequisite resolves only when its existing record is done.
  return db.prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM deps WHERE deps.task_id = t.id) AS dep_count,
      (SELECT COUNT(*) FROM deps WHERE deps.depends_on = t.id) AS dependent_count FROM tasks t
    WHERE t.status = 'planned' AND t.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM deps d
        LEFT JOIN tasks dt ON dt.id = d.depends_on
        WHERE d.task_id = t.id AND (dt.id IS NULL OR dt.status != 'done')
      )
    ORDER BY
      CASE t.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,
      t.id
  `).all();
}

function getBlocked() {
  return db.prepare(`
    SELECT t.*, (SELECT COUNT(*) FROM deps WHERE deps.task_id = t.id) AS dep_count,
      (SELECT COUNT(*) FROM deps WHERE deps.depends_on = t.id) AS dependent_count FROM tasks t
    WHERE t.status != 'done' AND t.archived_at IS NULL
      AND EXISTS (
        SELECT 1 FROM deps d
        LEFT JOIN tasks dt ON dt.id = d.depends_on
        WHERE d.task_id = t.id AND (dt.id IS NULL OR dt.status != 'done')
      )
    ORDER BY t.id
  `).all();
}

function getGraph() {
  const nodes = db.prepare('SELECT id, title, status, priority, lane FROM tasks').all();
  const links = db.prepare('SELECT task_id AS target, depends_on AS source FROM deps').all();
  return { nodes, links };
}

function getStats() {
  const byStatus = db.prepare('SELECT status, COUNT(*) as count FROM tasks WHERE archived_at IS NULL GROUP BY status').all();
  const byPriority = db.prepare('SELECT priority, COUNT(*) as count FROM tasks WHERE archived_at IS NULL GROUP BY priority').all();
  const total = db.prepare('SELECT COUNT(*) as count FROM tasks WHERE archived_at IS NULL').get().count;
  const archived = db.prepare('SELECT COUNT(*) as count FROM tasks WHERE archived_at IS NOT NULL').get().count;
  return { total, byStatus, byPriority, archived };
}

// ── Mutations ───────────────────────────────────────────────────────

function updateStatus(id, status) {
  const now = new Date().toISOString();
  const closedAt = status === 'done' ? now : null;
  return db.prepare(`
    UPDATE tasks SET status = @status, updated_at = @now, closed_at = @closedAt,
      archived_at = CASE WHEN @status = 'done' THEN archived_at ELSE NULL END,
      archive_reason = CASE WHEN @status = 'done' THEN archive_reason ELSE NULL END,
      archive_status = CASE WHEN @status = 'done' THEN archive_status ELSE NULL END,
      archive_disposition = CASE WHEN @status = 'done' THEN archive_disposition ELSE NULL END
    WHERE id = @id
  `).run({ status, now, closedAt, id });
}

function archiveTask(id, reason = '', disposition = 'completed') {
  const task = getTask(id);
  if (!task) throw new Error('Task not found');
  if (!['completed', 'superseded', 'duplicate', 'rejected'].includes(disposition)) throw new Error('Invalid archive disposition');
  if (disposition === 'completed' && task.status !== 'done') throw new Error('Only completed tasks can be archived as completed');
  if (disposition !== 'completed' && !reason.trim()) throw new Error('An archive reason is required');
  const now = new Date().toISOString();
  return db.prepare('UPDATE tasks SET archived_at = COALESCE(archived_at, ?), archive_reason = ?, archive_status = status, archive_disposition = ? WHERE id = ?')
    .run(now, reason, disposition, id);
}

function restoreTask(id) {
  return db.prepare('UPDATE tasks SET archived_at = NULL, archive_reason = NULL, archive_status = NULL, archive_disposition = NULL WHERE id = ?').run(id);
}

function addDep(taskId, dependsOn) {
  if (hasCycle(taskId, dependsOn)) {
    throw new Error(`Adding dependency ${taskId} -> ${dependsOn} would create a cycle`);
  }
  return db.prepare('INSERT OR IGNORE INTO deps (task_id, depends_on) VALUES (?, ?)').run(taskId, dependsOn);
}

function removeDep(taskId, dependsOn) {
  return db.prepare('DELETE FROM deps WHERE task_id = ? AND depends_on = ?').run(taskId, dependsOn);
}

function addComment(taskId, content) {
  const now = new Date().toISOString();
  return db.prepare(`INSERT INTO comments (task_id, ${commentContentColumn}, created_at) VALUES (?, ?, ?)`).run(taskId, content, now);
}

// ── Cycle detection ─────────────────────────────────────────────────

function hasCycle(taskId, newDep) {
  // If adding taskId -> newDep, check if newDep can reach taskId via existing deps
  // (that would mean taskId transitively depends on itself)
  const allDeps = db.prepare('SELECT task_id, depends_on FROM deps').all();
  const adj = new Map();
  for (const { task_id, depends_on } of allDeps) {
    if (!adj.has(task_id)) adj.set(task_id, []);
    adj.get(task_id).push(depends_on);
  }
  // Temporarily add the new edge
  if (!adj.has(taskId)) adj.set(taskId, []);
  adj.get(taskId).push(newDep);

  // DFS from taskId following dependency edges; if we reach taskId again, cycle exists
  const visited = new Set();
  const stack = [taskId];
  visited.add(taskId);

  while (stack.length > 0) {
    const node = stack.pop();
    const neighbors = adj.get(node) || [];
    for (const next of neighbors) {
      if (next === taskId && node !== taskId) return true; // found cycle back to taskId
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }

  return false;
}

function isDbFirst() {
  if (!db) return false;
  try {
    const row = db.prepare("SELECT value FROM plan_meta WHERE key = 'mode'").get();
    return Boolean(row && row.value === 'db_first');
  } catch {
    return false;
  }
}

// ── Exports ─────────────────────────────────────────────────────────

return {
  initDb,
  closeDb,
  isDbFirst,
  syncFromMarkdown,
  readPlanStatus,
  // Every task of a plan's text as the board reads it (plan-db reads markdown-mode plans with it, bin/plan-md).
  parsePlan: (mdContent) => Array.from(mergeParsed(parseMarkdown(mdContent)).values()),
  // The status the board reads from a header's trailing "( ... )" (null: it is a note, not a status).
  readSuffixStatus: (value) => parseStatus(value, null, null),
  writeBackStatus,
  getTasks,
  getTask,
  getReady,
  getBlocked,
  getGraph,
  getStats,
  updateStatus,
  archiveTask,
  restoreTask,
  addDep,
  removeDep,
  addComment,
  hasCycle,
};
}

const defaultEngine = createEngine();
module.exports = { ...defaultEngine, createEngine };
