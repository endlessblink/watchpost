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
// A header's trailing "( ... )" is a status only when it starts with one of these words or marks.
const SUFFIX_STATUS_RE = /^(?:P[0-4]\s*[,|]\s*)?(?:✅|🔄|⏸️?|👀|🚧)?\s*(?:DONE|COMPLETED?|IN[ _-]?PROGRESS|PAUSED|REVIEW|PLANNED|TODO|BLOCKED|WIP|OPEN)\b/i;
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

// Which cell holds the status, mirroring the board's own table layouts (-1: the row has none).
function statusCellIndex(cells, columns) {
    const c = cells.map(clean);
    if (columns && columns.includes('status')) return columns.indexOf('status');
    if (c.length >= 6 && P_RE.test(c[4])) return 3;
    if (c.length >= 5 || (c.length >= 4 && P_RE.test(c[2]))) return 3;
    return -1;
}

const STATUS_FIELD_RE = /((?:^|\|)\s*(?:[-*]\s+)?(?:\*\*Status:?\*\*:?|Status:))(\s*)([^|]*?)(\s*(?=\|\s*\*\*[\w /]+:?\*\*)|\s*$)/;

function setPlanStatus(text, id, rawStatus) {
    const status = STATUS_ALIASES[String(rawStatus || '').toLowerCase()];
    if (!status) throw new Error(`Unknown status: ${rawStatus}`);
    const isDone = status === 'done';
    const lines = text.split('\n');
    let changed = 0, found = false, fence = null, columns = null, section = null;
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

        if (/^\s*\|/.test(line)) {
            const names = line.split(/(?<!\\)\|/).slice(1, -1).map(cell => clean(cell).toLowerCase());
            if (names[0] === 'id') columns = names;
        } else if (line.trim()) columns = null;

        const heading = line.match(/^(#{1,6})\s/);
        const h = line.match(HEADER_RE);
        // The task's section ends at a heading of the same or a higher level, or at another task's header.
        if (section && heading && (heading[1].length <= section.level || (h && h[4] !== id))) closeSection();

        if (h && h[4] === id) {
            found = true;
            closeSection();
            let title = h[7];
            const tail = title.match(/\s*\(([^()]*)\)\s*$/);
            if (tail && SUFFIX_STATUS_RE.test(tail[1].trim())) title = title.slice(0, tail.index);
            const marks = (h[3] + h[5]).replace(/~~/g, '');
            const idText = `${marks.slice(0, marks.length / 2)}${id}${marks.slice(marks.length / 2)}`;
            const next = `${h[1]}${h[2]}${isDone ? `~~${idText}~~` : idText}${h[6]}${title.trimEnd()}${SUFFIX[status] ? ' ' + SUFFIX[status] : ''}`;
            if (next !== line) { lines[i] = next; changed++; }
            section = { level: h[1].length, statusSeen: false, headerIdx: i };
            continue;
        }

        const row = line.match(ROW_ID_RE);
        if (row && row[1] === id && !(columns && columns.includes('kind') && columns.includes('what'))) {
            found = true;
            const parts = splitRow(line, columns ? columns.length : 0);
            const k = statusCellIndex(parts, columns);
            const next = parts.slice();
            if (k > 0 && k < parts.length) next[k] = ` ${parts[k].includes('**') ? `**${TABLE[status]}**` : TABLE[status]} `;
            if (isDone && k <= 0) next[0] = ` ~~${clean(parts[0])}~~ `; // no status cell: a struck-through id reads as done
            // A struck-through row reads as done whatever its status cell says, so other statuses remove it.
            if (!isDone) for (let j = 0; j < next.length; j++) next[j] = next[j].replace(/~~/g, '');
            const rebuilt = `${line.match(/^\s*/)[0]}|${next.join('|')}|`;
            if (rebuilt !== line) { lines[i] = rebuilt; changed++; }
            continue;
        }

        if (section && STATUS_FIELD_RE.test(line)) {
            section.statusSeen = true;
            const next = line.replace(STATUS_FIELD_RE, (all, label, sp, _old, end) => `${label}${sp || ' '}${HUMAN[status]}${end}`);
            if (next !== line) { lines[i] = next; changed++; }
        }
    }
    closeSection();
    for (const idx of inserts.reverse()) {
        let at = idx + 1;
        while (at < lines.length && (lines[at].trim() === '' || /^\*\*Priority\*\*:/.test(lines[at].trim()))) at++;
        lines.splice(at, 0, `**Status**: ${HUMAN[status]}`);
        changed++;
    }
    return { text: lines.join('\n'), changed, found };
}

module.exports = { setPlanStatus, splitRow, STATUS_ALIASES };
