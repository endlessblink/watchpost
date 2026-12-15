'use strict';
// One place for every admin monitor of every project (Noam 15.12.2026: "מעדיף לרכז דברים כאלה מנהליים בוואץ' פוסט...
// כדי שזה לא ילך לי לאיבוד"). Monitors only report: nothing here stops, interrupts or closes any work.
//
// A monitor run (in any project, on any machine or cloud run) sends its WHOLE current set of findings for one
// project in one report. Each finding has a stable key; a key in the report is open (first seen kept, last seen
// moved), a key of that monitor+project missing from a good report is closed. A failed run (ok:false) closes
// nothing and is itself a finding, and a monitor that stops reporting becomes a finding too: never silent.
// Rows are never deleted.
const { Store } = require('../factory/store');

const KEY = /^[A-Za-z0-9_][A-Za-z0-9._:\/-]{0,120}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/;
const text = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

class MonitorError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function ensure(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS monitor_findings (
            id INTEGER PRIMARY KEY, monitor TEXT NOT NULL, project TEXT NOT NULL, key TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT '', what TEXT NOT NULL, do TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '',
            hold_hours REAL NOT NULL DEFAULT 0, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, closed_at TEXT);
        CREATE INDEX IF NOT EXISTS monitor_findings_open ON monitor_findings(monitor, project, key, closed_at);
        CREATE TABLE IF NOT EXISTS monitor_runs (
            id INTEGER PRIMARY KEY, monitor TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL,
            ok INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '', expect_minutes INTEGER NOT NULL,
            open_count INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS monitor_runs_last ON monitor_runs(monitor, project, id);
        CREATE TABLE IF NOT EXISTS monitor_summaries (id INTEGER PRIMARY KEY, at TEXT NOT NULL, body TEXT NOT NULL);
    `);
}

class Monitor {
    constructor(store, { now = () => new Date() } = {}) {
        this.store = store;
        this.db = store.db;
        this.now = now;
        ensure(this.db);
    }

    // body: { monitor, project, expect_minutes, ok, error, findings: [{ key, kind, what, do, link, hold_hours }] }
    report(agent, body = {}) {
        const monitor = text(body.monitor, 61), project = text(body.project, 61).toLowerCase();
        if (!NAME.test(monitor)) throw new MonitorError(400, 'monitor: a short lower-case name, e.g. "waiting-email"');
        if (!NAME.test(project)) throw new MonitorError(400, 'project: the project name, e.g. "desk"');
        const expect = Number(body.expect_minutes);
        if (!Number.isInteger(expect) || expect < 5 || expect > 10080) throw new MonitorError(400, 'expect_minutes: how often this monitor runs, 5..10080');
        const ok = body.ok !== false;
        const list = Array.isArray(body.findings) ? body.findings : [];
        if (list.length > 500) throw new MonitorError(400, 'findings: at most 500 in one report');
        const seen = new Map();
        for (const f of list) {
            const key = text(f && f.key, 121);
            if (!KEY.test(key) || key.startsWith('_')) throw new MonitorError(400, `finding key "${key}": letters, digits and . _ : / - only, not starting with _`);
            const what = text(f.what, 400);
            if (!what) throw new MonitorError(400, `finding ${key}: "what" is needed (one line Noam can read)`);
            const hold = Number(f.hold_hours) || 0;
            seen.set(key, { key, what, kind: text(f.kind, 40), do: text(f.do, 300), link: /^https:\/\//.test(String(f.link || '')) ? text(f.link, 400) : '',
                hold_hours: Math.max(0, Math.min(hold, 168)) });
        }
        const at = this.now().toISOString();
        const failKey = '_run-failed';
        const tx = this.db.transaction(() => {
            const open = this.db.prepare('SELECT * FROM monitor_findings WHERE monitor=? AND project=? AND closed_at IS NULL').all(monitor, project);
            const byKey = new Map(open.map(r => [r.key, r]));
            const keep = new Map(ok ? seen : []);
            // A failed run keeps everything open as it was, and is a finding of its own.
            if (!ok) keep.set(failKey, { key: failKey, kind: 'run-failed', what: `the ${monitor} monitor could not run: ${text(body.error, 300) || 'no reason given'}`,
                do: 'look at the monitor', link: '', hold_hours: 0 });
            for (const f of keep.values()) {
                const cur = byKey.get(f.key);
                if (cur) this.db.prepare('UPDATE monitor_findings SET what=?, kind=?, do=?, link=?, hold_hours=?, last_seen=? WHERE id=?')
                    .run(f.what, f.kind, f.do, f.link, f.hold_hours, at, cur.id);
                else this.db.prepare('INSERT INTO monitor_findings(monitor,project,key,kind,what,do,link,hold_hours,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?)')
                    .run(monitor, project, f.key, f.kind, f.what, f.do, f.link, f.hold_hours, at, at);
            }
            if (ok) for (const r of open) if (!keep.has(r.key)) this.db.prepare('UPDATE monitor_findings SET closed_at=? WHERE id=?').run(at, r.id);
            const count = ok ? keep.size : open.filter(r => r.key !== failKey).length + 1;
            this.db.prepare('INSERT INTO monitor_runs(monitor,project,agent,ok,error,expect_minutes,open_count,at) VALUES(?,?,?,?,?,?,?,?)')
                .run(monitor, project, agent, ok ? 1 : 0, ok ? '' : text(body.error, 500), expect, count, at);
            return count;
        });
        const count = tx();
        return { monitor, project, ok, open: count, at };
    }

    // Every monitor+project pair ever seen, with its last run and whether it has gone quiet.
    monitors() {
        const now = this.now().getTime();
        return this.db.prepare(`SELECT r.* FROM monitor_runs r JOIN (SELECT monitor, project, MAX(id) id FROM monitor_runs GROUP BY monitor, project) m ON m.id = r.id
            ORDER BY r.project, r.monitor`).all().map(r => {
            const lateBy = now - Date.parse(r.at) - Math.max(r.expect_minutes * 2, r.expect_minutes + 30) * 60000;
            return { monitor: r.monitor, project: r.project, agent: r.agent, last_run: r.at, ok: !!r.ok, error: r.error,
                expect_minutes: r.expect_minutes, open: r.open_count, silent: lateBy > 0 };
        });
    }

    open() {
        return this.db.prepare('SELECT * FROM monitor_findings WHERE closed_at IS NULL ORDER BY first_seen').all();
    }

    board() {
        const monitors = this.monitors();
        // A quiet monitor is shown as a finding, so the board and the summary never look fine when a monitor died.
        const silent = monitors.filter(m => m.silent).map(m => ({ monitor: m.monitor, project: m.project, key: '_silent', kind: 'monitor-silent',
            what: `the ${m.monitor} monitor has not reported since ${m.last_run} (it should every ${m.expect_minutes} min)`, do: 'look at the monitor',
            first_seen: m.last_run, last_seen: m.last_run, hold_hours: 0, link: '' }));
        return { at: this.now().toISOString(), monitors, findings: [...silent, ...this.open()] };
    }

    // The one morning summary. "New" and "closed" count from the previous recorded summary (or the last 24h).
    // A finding with hold_hours is left out until it has held that long (thread hygiene: remind the thread first).
    summary({ record = false, link = '' } = {}) {
        const now = this.now();
        const prev = this.db.prepare('SELECT at FROM monitor_summaries ORDER BY id DESC LIMIT 1').get();
        const since = prev ? prev.at : new Date(now.getTime() - 86400000).toISOString();
        const b = this.board();
        const ripe = b.findings.filter(f => now.getTime() - Date.parse(f.first_seen) >= (f.hold_hours || 0) * 3600000);
        const isNew = f => f.first_seen > since;
        const closed = this.db.prepare('SELECT * FROM monitor_findings WHERE closed_at > ? ORDER BY closed_at').all(since);
        const days = f => Math.floor((now.getTime() - Date.parse(f.first_seen)) / 86400000);
        const line = f => `- ${f.project} · ${f.what}${f.do ? ` → ${f.do}` : ''}${days(f) ? ` (${days(f)} ימים)` : ''}${f.link ? ` ${f.link}` : ''}`;
        const fresh = ripe.filter(isNew), still = ripe.filter(f => !isNew(f));
        const out = [`סיכום בוקר של השומרים: ${b.monitors.length} שומרים, ${ripe.length} דברים פתוחים`];
        if (!b.monitors.length) out.push('אף שומר עוד לא דיווח.');
        if (fresh.length) out.push('', `חדש (${fresh.length}):`, ...fresh.map(line));
        if (closed.length) out.push('', `נסגר מאז הסיכום הקודם (${closed.length}):`, ...closed.slice(0, 30).map(f => `- ${f.project} · ${f.what}`));
        if (still.length) out.push('', `עדיין פתוח (${still.length}), הכי ישן קודם:`, ...still.slice(0, 30).map(line));
        if (!ripe.length) out.push('', 'אין שום דבר פתוח.');
        if (link) out.push('', `הכל בעמוד: ${link}`);
        const body = out.join('\n');
        if (record) this.db.prepare('INSERT INTO monitor_summaries(at, body) VALUES(?,?)').run(now.toISOString(), body);
        return { at: now.toISOString(), since, new: fresh.length, open: ripe.length, closed: closed.length, text: body };
    }
}

module.exports = { Monitor, MonitorError };
