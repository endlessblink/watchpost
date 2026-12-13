'use strict';
// Change a task's status in a MASTER_PLAN.md, for every shape the board can read (BUG-1718, 13.12.2026).
// The board reads headers at any level and with any separator, and table rows in several layouts. Writing used
// to accept only "### ID: Title" and status cells holding a known word, so a plan that said EXTERNAL, DECIDED or
// "CODE ALREADY DEPLOYED" in its status cell, or a "#### ID — Title" / "### ID Title" header, could not be
// closed from the board, and a summary row and a detail section that disagreed kept the task open.
// This writer updates every place the task's status is kept: its table rows, its header and the Status
// fields of its own section, so the board and the plan agree after one change.

const TASK_ID_SOURCE = '[A-Z][A-Z0-9]*-\\d+[a-z]?';
const HEADER_RE = new RegExp('^(#{2,6})(\\s+)((?:~~|\\*\\*|`)*)(' + TASK_ID_SOURCE + ')((?:~~|\\*\\*|`)*)(\\s*[:\\-–—]\\s*|\\s+)(.+?)\\s*$');
const ROW_ID_RE = new RegExp('^\\|\\s*(?:~~|\\*\\*|`)*(' + TASK_ID_SOURCE + ')(?:~~|\\*\\*|`)*\\s*\\|');

const STATUS_ALIASES = { todo: 'planned', open: 'planned', planned: 'planned', 'in-progress': 'in_progress', in_progress: 'in_progress',
    paused: 'paused', review: 'review', done: 'done' };
const SUFFIX = { planned: '', in_progress: '(🔄 IN PROGRESS)', paused: '(⏸️ PAUSED)', review: '(👀 REVIEW)', done: '(✅ DONE)' };
const HUMAN = { planned: 'Todo', in_progress: 'In Progress', paused: 'Paused', review: 'Review', done: 'Done' };
const TABLE = { planned: 'PENDING', in_progress: 'IN PROGRESS', paused: 'PAUSED', review: 'REVIEW', done: 'DONE' };
// A header's trailing "( ... )" is replaced only when the board itself reads it as a status (task-engine's
// readSuffixStatus); "(Review flow)", "(open questions)" or "(Blocked/waiting on vendor)" are notes and stay.
const isSuffixStatus = tail => require('./task-engine').readSuffixStatus(tail) !== null;
// A free-text cell (a row with no status cell) that is nothing but a status, maybe with a date or a note in
// parentheses: "✅ DONE", "REVIEW", "DONE (2026-05-19)". "Review the onboarding copy", "Review — onboarding copy" or
// "Review (draft) of widgets" are titles.
const STATUS_WORDS = '(?:DONE|COMPLETED?|IN[ _-]?PROGRESS|REVIEW|PAUSED|PLANNED|PENDING|TODO|WIP)';
const STATUS_ONLY_RE = new RegExp(`^(?:✅|🔄|⏸️?|👀|🚧)?\\s*${STATUS_WORDS}(?:\\s*\\([^()]*\\)|\\s+\\d{4}-\\d{2}(?:-\\d{2})?)?$`, 'i');
const LEADING_STATUS_RE = new RegExp(`^(\\s*(?:~~|\\*\\*)*\\s*)(?:✅|🔄|⏸️?|👀|🚧)?\\s*${STATUS_WORDS}\\b`, 'i');
const P_RE = /^P[0-4]$/i;
const clean = s => s.replace(/\*\*|~~|`/g, '').trim();

// Split a table row into its cells (without the outer pipes). A pipe inside `code` stays in its cell
// when the plain split gives more cells than the table's header row has.
function splitRow(line, expected) {
    const plain = line.split(/(?<!\\)\|/).slice(1, -1);
    if (!expected || plain.length <= expected) return plain;
    const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    const cells = [];
    let cur = '', code = false;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '`') code = !code;
        if (ch === '|' && !code && body[i - 1] !== '\\') { cells.push(cur); cur = ''; continue; }
        cur += ch;
    }
    cells.push(cur);
    return cells.length === expected ? cells : plain;
}

// The header columns of the table a line belongs to, shared with the board's parser. A table's columns hold until a
// blank or non-table line, and a new table whose header does not start with "ID" has none (it does not inherit them).
function trackColumns(line, columns, state) {
    if (!/^\s*\|/.test(line)) { state.prev = null; return null; }
    const names = line.split(/(?<!\\)\|/).slice(1, -1).map(cell => clean(cell).toLowerCase());
    const prev = state.prev;
    state.prev = names;
    if (/^\s*\|[\s:|-]+$/.test(line.trimEnd()) && line.includes('-')) return prev && prev[0] === 'id' ? prev : null;
    if (names[0] === 'id') return names;
    return columns;
}

// Which cell holds the status, mirroring the board's own table layouts (-1: the row has none).
function statusCellIndex(cells, columns) {
    const c = cells.map(clean);
    if (columns && columns.includes('status')) return columns.indexOf('status');
    if (c.length >= 6 && P_RE.test(c[4])) return 3;
    if (c.length >= 5 || (c.length >= 4 && P_RE.test(c[2]))) return 3;
    return -1;
}

// A Status field: at the start of a line ("**Status**:", "- **Status:**", "Status:"), or a bold "**Status**" joined to
// other bold fields with " | " (as the board reads it). A prose "... | Status: later" is not one.
const STATUS_FIELD_RE = /((?:^\s*(?:[-*]\s+)?(?:\*\*Status:?\*\*:?|Status:))|(?:\|\s*\*\*Status:?\*\*:?))(\s*)([^|]*?)(\s*(?=\|\s*\*\*[\w /]+:?\*\*)|\s*$)/;

function setPlanStatus(text, id, rawStatus) {
    const key = String(rawStatus || '').toLowerCase();
    const status = Object.hasOwn(STATUS_ALIASES, key) ? STATUS_ALIASES[key] : null;
    if (!status) throw new Error(`Unknown status: ${rawStatus}`);
    const isDone = status === 'done';
    // Lines keep their own ending: a file written with \r\n stays that way.
    const raw = text.split('\n');
    const cr = raw.map(l => l.endsWith('\r'));
    const lines = raw.map((l, i) => (cr[i] ? l.slice(0, -1) : l));
    let changed = 0, found = false, fence = null, columns = null, section = null;
    const tables = {};
    const inserts = [];

    const closeSection = () => {
        if (section && !section.statusSeen) inserts.push(section.headerIdx);
        section = null;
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

        columns = trackColumns(line, columns, tables);

        const heading = line.match(/^(#{1,6})\s/);
        const h = line.match(HEADER_RE);
        // The task's section ends at a heading of the same or a higher level, or at another task's header.
        // Like the board's parser, any other h1-h3 heading ends it too (a "## T-1" task's "### Phase" parts are not its own).
        if (section && heading && (heading[1].length <= section.level || (h && h[4] !== id) || (!h && heading[1].length <= 3))) closeSection();

        if (h && h[4] === id) {
            found = true;
            closeSection();
            let title = h[7];
            const tail = title.match(/\s*\(([^()]*)\)\s*$/);
            // The board reads a header's last "( ... )" as its status/priority slot. A note there ("(P1, M)") stays the
            // last one, so the title and priority keep reading the same; the Status field below carries the status.
            const note = tail && !isSuffixStatus(tail[1].trim());
            if (tail && !note) title = title.slice(0, tail.index);
            const marks = (h[3] + h[5]).replace(/~~/g, '');
            const idText = `${marks.slice(0, marks.length / 2)}${id}${marks.slice(marks.length / 2)}`;
            const suffix = !note && SUFFIX[status] ? ' ' + SUFFIX[status] : '';
            const next = `${h[1]}${h[2]}${isDone ? `~~${idText}~~` : idText}${h[6]}${title.trimEnd()}${suffix}`;
            if (next !== line) { lines[i] = next; changed++; }
            section = { level: h[1].length, statusSeen: false, headerIdx: i };
            continue;
        }

        const row = line.match(ROW_ID_RE);
        if (row && section) closeSection(); // like the parser: a task's table row ends the section above it
        if (row && row[1] === id && !(columns && columns.includes('kind') && columns.includes('what'))) {
            found = true;
            // Text before the first pipe and after the last one is kept as it is (a missing closing pipe, a comment).
            const pipes = [...line.matchAll(/(?<!\\)\|/g)].map(m => m.index);
            const before = line.slice(0, pipes[0]), after = line.slice(pipes[pipes.length - 1] + 1);
            const parts = splitRow(line.slice(pipes[0], pipes[pipes.length - 1] + 1), columns ? columns.length : 0);
            const k = statusCellIndex(parts, columns);
            const next = parts.slice();
            if (k > 0 && k < parts.length) next[k] = ` ${parts[k].includes('**') ? `**${TABLE[status]}**` : TABLE[status]} `;
            if (k <= 0) {
                // No status cell: a struck-through id reads as done, so closing needs nothing else (the id keeps its bold).
                if (isDone) next[0] = parts[0].replace(/~~/g, '').replace(id, `~~${id}~~`);
                // Other statuses: only a cell that is nothing but a status ("✅ DONE", "REVIEW (2026-05-19)") changes.
                // Words of a title never do; when only they could carry the status, the check below refuses honestly.
                // The cell the board takes as the title never changes either ("| T-1 | Review |" is a title).
                else for (let j = 1, titleAt = parts.length >= 3 && P_RE.test(clean(parts[1])) ? 2 : 1; j < next.length; j++) {
                    if (j === titleAt || !STATUS_ONLY_RE.test(clean(next[j]))) continue;
                    const m = next[j].match(LEADING_STATUS_RE);
                    next[j] = `${m[1]}${TABLE[status]}${next[j].slice(m[0].length)}`;
                    break;
                }
            }
            // A struck-through row reads as done whatever its status cell says, so other statuses remove it.
            if (!isDone) for (let j = 0; j < next.length; j++) next[j] = next[j].replace(/~~/g, '');
            const rebuilt = `${before}|${next.join('|')}|${after}`;
            if (rebuilt !== line) { lines[i] = rebuilt; changed++; }
            continue;
        }

        // A table row inside the section (e.g. a "| Item | **Status** |" header) is not a Status field.
        if (section && !/^\s*\|/.test(line) && STATUS_FIELD_RE.test(line)) {
            section.statusSeen = true;
            const next = line.replace(STATUS_FIELD_RE, (all, label, sp, _old, end) => `${label}${sp || ' '}${HUMAN[status]}${end}`);
            if (next !== line) { lines[i] = next; changed++; }
        }
    }
    closeSection();
    for (const idx of inserts.reverse()) {
        let at = idx + 1;
        while (at < lines.length && (lines[at].trim() === '' || /^\*\*Priority\*\*:/.test(lines[at].trim()))) at++;
        if (at === lines.length && lines.slice(idx + 1).every(l => l.trim() === '')) at = idx + 1; // end of file: right under the header
        lines.splice(at, 0, `**Status**: ${HUMAN[status]}`);
        cr.splice(at, 0, cr[idx]);
        changed++;
    }
    const out = lines.map((l, i) => (cr[i] ? l + '\r' : l)).join('\n');
    // Success means the board, reading the new text its own way, shows the new status. Otherwise the caller must
    // not write it and must not say it worked (the plan words this task in a way we cannot change safely).
    const ok = found && require('./task-engine').readPlanStatus(out, id) === status;
    return { text: out, changed, found, ok };
}

module.exports = { setPlanStatus, splitRow, trackColumns, STATUS_ALIASES };
