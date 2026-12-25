'use strict';
// Set one field (Priority, Complexity) of one task in a MASTER_PLAN.md. The old code looked for a header that starts with
// the id, so changing TASK-1 could change TASK-12 (25.12.2026). Here the id must match whole, in every header the
// board reads ("### ID: Title", "#### ID — Title", "### ~~ID~~ Title"), and a field the task does not have yet is added.
const ID = '[A-Z][A-Z0-9]*-\\d+[a-z]?';
const HEADER_RE = new RegExp(`^(#{2,6})\\s+(?:~~|\\*\\*|\`)*(${ID})(?:~~|\\*\\*|\`)*(?:\\s*[:\\-–—]\\s*|\\s+)\\S`);

// { found, text }
function setPlanField(text, id, field, value) {
    const own = new RegExp(`^(\\s*(?:[-*]\\s+)?\\*\\*${field}:?\\*\\*:?\\s*)(.*?)(\\s*\\|\\s*\\*\\*.*)?$`);
    const out = [];
    let found = false, fence = null, section = null;
    const close = () => {
        if (section && !section.done) out.splice(section.at + 1, 0, `**${field}**: ${value}${section.cr}`);
        section = null;
    };
    for (const raw of text.split('\n')) {
        const cr = raw.endsWith('\r') ? '\r' : '';
        let line = cr ? raw.slice(0, -1) : raw;
        const marker = /^\s*(`{3,}|~{3,})/.exec(line);
        if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        } else if (!fence) {
            const heading = /^(#{1,6})\s/.exec(line);
            const task = HEADER_RE.exec(line);
            if (section && heading && (task || heading[1].length <= Math.max(3, section.level))) close();
            if (task && task[2] === id) {
                found = true;
                section = { at: out.length, level: task[1].length, cr, done: false };
            } else if (section && !section.done) {
                const m = own.exec(line);
                if (m) { line = `${m[1].trimEnd()} ${value}${m[3] || ''}`; section.done = true; }
            }
        }
        out.push(line + cr);
    }
    close();
    return { found, text: out.join('\n') };
}

module.exports = { setPlanField };
