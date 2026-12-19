'use strict';
// Short Hebrew titles for the Watchpost home (Noam 19.12.2026). One cache file, keyed by the hash of the English
// title (home/model.mjs titleHash), so a changed title simply gets a new entry. Filled by bin/wp-title-he.

const fs = require('fs');
const os = require('os');
const path = require('path');

function cacheFile(env = process.env) {
    return env.WATCHPOST_TITLE_HE || path.join(os.homedir(), '.watchpost', 'data', 'title-he.json');
}

/** { hash: hebrew } from the cache file; {} when it is missing or broken. */
function readTitles(file = cacheFile()) {
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        const t = j && typeof j.titles === 'object' ? j.titles : {};
        const out = {};
        for (const [k, v] of Object.entries(t)) {
            const he = typeof v === 'string' ? v : v && v.he;
            if (/^[0-9a-f]{8}$/.test(k) && typeof he === 'string' && he.trim()) out[k] = he.trim();
        }
        return out;
    } catch { return {}; }
}

function mountTitleHe(app, { env = process.env } = {}) {
    app.get('/api/title-he', (_req, res) => {
        const titles = readTitles(cacheFile(env));
        res.set('Cache-Control', 'no-store').json({ titles, count: Object.keys(titles).length });
    });
}

module.exports = { mountTitleHe, readTitles, cacheFile };
