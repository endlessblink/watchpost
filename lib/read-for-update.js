'use strict';
// Reading a JSON file in order to change it and save it whole. A missing file starts empty; a file that is there but
// cannot be read stops the change: read as empty, the save that follows would delete everything in it (25.12.2026).
const fs = require('fs');

function readForUpdate(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (!text.trim()) return null;
    try {
        const data = JSON.parse(text);
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch { /* below */ }
    throw new Error(`${file} cannot be read, so nothing was saved; repair it first`);
}

module.exports = { readForUpdate };
