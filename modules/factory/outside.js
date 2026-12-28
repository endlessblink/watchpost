'use strict';
// AI Work Factory, stage 12: safe checks of the outside world (job sites, accounts). Three layers per source:
//   1. Saved pages  real pages kept in the project, each with the records it must give; the parser runs on them in
//                   every build. No network. Catches our own parsing mistakes (but not a site that changed).
//   2. Canaries     a small live fetch of one page, only from this scheduled step (never builders or testers), under
//                   a hard daily budget per source. The page must still give the hand-checked "known" records. A
//                   source with account risk (LinkedIn) never gets a live canary unless the settings say so. A miss
//                   keeps the new page and opens a task with it, ready for the planner.
//   3. Signals      records found per source in production, compared with the last samples; a drop counts as
//                   unhealthy in the release watch, so a release that quietly breaks a source is undone like a crash.
// Research: saved-page tests stay green when a site changes, so live known-answer checks and production numbers are
// needed on top; live checks must be rare and budgeted (Zyte, Scrapfly practice write-ups; not peer-reviewed).
//   settings "outside": { "sources": [{ "name": "jobs", "parse": "node parse.js {file}", "fixtures": "fixtures/jobs/",
//       "canary": { "fetch": "curl -fsS https://...", "known": [{ "title": "..." }], "perDay": 2 }, "accountRisk": false }],
//     "signals": { "command": "prints {\"jobs\": {\"records\": 12}}", "dropBelow": 0.5, "window": 5 } }
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { now } = require('./store');

const sh = (line, cwd, timeoutSeconds = 120) => {
    const r = spawnSync('/bin/bash', ['-c', line], { cwd, encoding: 'utf8', timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
    return { ok: r.status === 0, exit: r.status, out: r.stdout || '', err: (r.stderr || '').trim().slice(-300) };
};
const q = s => `'${String(s).replace(/'/g, "'\\''")}'`;
const parse = (source, file, cwd) => {
    const r = sh(source.parse.replace('{file}', q(file)), cwd);
    if (!r.ok) return { ok: false, records: [], error: `parser failed (exit ${r.exit}): ${r.err}` };
    try { const records = JSON.parse(r.out); return Array.isArray(records) ? { ok: true, records } : { ok: false, records: [], error: 'parser did not print a list' }; }
    catch { return { ok: false, records: [], error: 'parser did not print JSON' }; }
};
// Every known record must match one parsed record on every field it names.
const missing = (known, records) => known.filter(k => !records.some(r => Object.entries(k).every(([f, v]) => String(r?.[f] ?? '').trim() === String(v).trim())));

// Layer 1. For every saved page "<name>.html" with "<name>.expected.json" next to it. Returns [{ source, page, ok, why }].
function fixtureChecks(settings, copy) {
    const out = [];
    for (const s of settings.outside?.sources || []) {
        const dir = path.join(copy, s.fixtures || '');
        if (!s.fixtures || !fs.existsSync(dir)) { out.push({ source: s.name, page: '-', ok: false, why: `no saved pages at ${s.fixtures || '(not set)'}` }); continue; }
        for (const page of fs.readdirSync(dir).filter(f => /\.(html?|json|xml|txt)$/.test(f) && !/\.expected\.json$/.test(f))) {
            const expectedFile = path.join(dir, page.replace(/\.[^.]+$/, '.expected.json'));
            if (!fs.existsSync(expectedFile)) { out.push({ source: s.name, page, ok: false, why: 'saved page has no .expected.json' }); continue; }
            const p = parse(s, path.join(dir, page), copy);
            const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8'));
            const miss = p.ok ? missing(expected, p.records) : expected;
            out.push({ source: s.name, page, ok: p.ok && !miss.length && p.records.length === expected.length,
                why: !p.ok ? p.error : miss.length ? `${miss.length} of ${expected.length} expected records not found (first: ${JSON.stringify(miss[0]).slice(0, 120)})` : p.records.length !== expected.length ? `${p.records.length} records, expected ${expected.length}` : '' });
        }
    }
    return out;
}

function table(store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS outside (id INTEGER PRIMARY KEY, project TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
        result TEXT NOT NULL, records INTEGER, detail TEXT, at TEXT NOT NULL)`);
}
const today = () => new Date().toISOString().slice(0, 10);

// Layer 2. Returns { result: 'ok' | 'changed' | 'refused' | 'failed', detail, task? }.
function runCanary(store, { project, repo, settings, source: name }) {
    table(store);
    const s = (settings.outside?.sources || []).find(x => x.name === name);
    const record = (result, detail, records = null) => {
        store.db.prepare('INSERT INTO outside(project,source,kind,result,records,detail,at) VALUES(?,?,?,?,?,?,?)').run(project, name, 'canary', result, records, detail.slice(0, 1000), now());
        store.event(project, '', `canary:${result}`, `${name}: ${detail}`.slice(0, 1000));
        return { result, detail };
    };
    if (!s) return { result: 'refused', detail: `no source "${name}" in the settings` };
    if (!s.canary?.fetch) return record('refused', 'no live canary set for this source (saved pages only)');
    if (s.accountRisk && !s.canary.allowWithAccountRisk) return record('refused', 'account risk: saved pages only, no live fetch (Noam\'s rule for sources like LinkedIn)');
    const used = store.db.prepare("SELECT COUNT(*) n FROM outside WHERE project=? AND source=? AND kind='canary' AND result!='refused' AND at LIKE ?").get(project, name, `${today()}%`).n;
    const budget = s.canary.perDay || 1;
    if (used >= budget) return record('refused', `daily budget used (${used} of ${budget} live fetches today)`);
    const dir = path.join(store.projectDir(project), 'canary', name);
    fs.mkdirSync(dir, { recursive: true });
    const f = sh(s.canary.fetch, repo, 60);
    if (!f.ok || !f.out.trim()) return record('failed', `fetch failed (exit ${f.exit}): ${f.err}`);
    const pageFile = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.html`);
    fs.writeFileSync(pageFile, f.out);
    const p = parse(s, pageFile, repo);
    const miss = p.ok ? missing(s.canary.known || [], p.records) : (s.canary.known || []);
    if (p.ok && !miss.length && p.records.length) return { ...record('ok', `${p.records.length} records, all ${s.canary.known?.length || 0} known ones found`, p.records.length), page: pageFile };
    // The site changed (or the parser cannot read it): keep the page and open a task with it.
    const why = !p.ok ? p.error : !p.records.length ? 'no records at all' : `${miss.length} known record(s) missing, e.g. ${JSON.stringify(miss[0]).slice(0, 120)}`;
    const { openPlan } = require('./plan');
    const plan = openPlan(path.join(repo, settings.plan), path.join(store.projectDir(project), 'plan-view.sqlite'), project);
    let task;
    try {
        task = plan.addTask(`Source ${name} changed: the parser no longer reads its live page`.slice(0, 80),
            `**Dependencies**: none\n**Found by**: live canary ${new Date().toISOString()}\n**What**: ${why}\n**New page**: ${pageFile}\n**Passes when**: the new page, saved under ${s.fixtures} with its expected records, gives every known record, and the old saved pages still pass.`);
    } finally { plan.close(); }
    store.ask(project, task, 'source-changed', `${project}: source "${name}" changed (${why}). Task ${task} has the new page; the planner can take it.`);
    return { ...record('changed', `${why}; task ${task}`, p.records.length), task, page: pageFile };
}

// Layer 3. Returns { ok, detail }. Records a sample per source; unhealthy when a source falls below dropBelow x its
// recent average (at least 3 earlier samples), or to zero when it had records before.
function signalsHealthy(store, { project, repo, settings, record = true }) {
    const sig = settings.outside?.signals;
    if (!sig?.command) return { ok: true, detail: 'no signals set' };
    table(store);
    const r = sh(sig.command, repo, 120);
    let now_ = null;
    try { now_ = JSON.parse(r.out); } catch { /* below */ }
    if (!r.ok || !now_ || typeof now_ !== 'object') return { ok: false, detail: `signals command failed (exit ${r.exit}): ${r.err || r.out.slice(0, 200)}` };
    const bad = [];
    const window = sig.window || 5, dropBelow = sig.dropBelow || 0.5;
    for (const [source, v] of Object.entries(now_)) {
        const n = Number(v?.records);
        const past = store.db.prepare("SELECT records FROM outside WHERE project=? AND source=? AND kind='signal' ORDER BY id DESC LIMIT ?").all(project, source, window).map(x => x.records);
        const avg = past.length ? past.reduce((a, b) => a + b, 0) / past.length : null;
        const low = past.length >= 3 && avg > 0 && (n === 0 || n < avg * dropBelow);
        if (low) bad.push(`${source}: ${n} records, usually about ${Math.round(avg)}`);
        // A low sample is not recorded as normal, so it cannot pull the average down.
        if (record && !low) store.db.prepare('INSERT INTO outside(project,source,kind,result,records,detail,at) VALUES(?,?,?,?,?,?,?)').run(project, source, 'signal', 'ok', n, '', now());
    }
    return { ok: !bad.length, detail: bad.length ? `source drop: ${bad.join('; ')}` : `${Object.keys(now_).length} source(s) normal` };
}

module.exports = { fixtureChecks, runCanary, signalsHealthy, missing };
