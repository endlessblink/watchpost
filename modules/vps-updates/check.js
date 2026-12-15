'use strict';
// The weekly VPS update check end to end (TASK-1866). scan(): read-only facts from the server, registry lookups,
// items, one Watchpost task per item, findings into the monitor door (docs/monitoring.md, owned by TASK-1865), and
// the cards. apply(): only for an item Noam said yes to on its card. decline(): his "no", kept for that version.
// Everything outside (ssh, http, the clock, the state folder) is passed in, so tests run with fakes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Registry } = require('./registry');
const plan = require('./plan');

const HERE = path.resolve(__dirname, '../../scripts/vps-updates');
const MONITOR = { monitor: 'vps-updates', project: 'vps', expect_minutes: 10080 };
const SCAN_MAX_AGE_MS = 8 * 86400000; // an answer acts only on what the last weekly scan showed
const NODE_SCHEDULE = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';

function defaults(env = process.env) {
    return {
        host: env.VPS_UPDATES_HOST || 'bina-ci',
        stateDir: env.VPS_UPDATES_STATE || path.join(os.homedir(), '.local/share/watchpost/vps-updates'),
        watchpost: env.WATCHPOST_URL || 'http://localhost:6010',
        door: env.WATCHPOST_FACTORY_URL || '',
        key: env.WATCHPOST_FACTORY_KEY || env.WATCHPOST_FACTORY_KEY_CLAUDE_CODE || '',
        project: env.VPS_UPDATES_PROJECT || 'watchpost',
        projectDir: env.VPS_UPDATES_PROJECT_DIR || '',
    };
}

function sshRunner(host) {
    return (remoteArgs, stdinFile, timeoutMs = 600000) => {
        const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=20', host, ...remoteArgs],
            { input: stdinFile ? fs.readFileSync(stdinFile) : undefined, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
        return { code: r.status == null ? 255 : r.status, out: r.stdout || '', err: (r.stderr || String(r.error || '')).trim() };
    };
}

class UpdateCheck {
    constructor(opts = {}) {
        this.o = { ...defaults(), ...opts };
        this.ssh = opts.ssh || sshRunner(this.o.host);
        this.fetch = opts.fetchImpl || globalThis.fetch;
        this.registry = opts.registry || new Registry({ fetchImpl: this.fetch });
        this.now = opts.now || (() => new Date());
        this.policy = opts.policy || JSON.parse(fs.readFileSync(path.join(HERE, 'policy.json'), 'utf8'));
        this.notes = [];
    }

    // ---------- state on the PC ----------
    statePath() { return path.join(this.o.stateDir, 'state.json'); }
    load() {
        try { return JSON.parse(fs.readFileSync(this.statePath(), 'utf8')); } catch { return { decisions: {}, tasks: {}, last: null, history: [] }; }
    }
    save(s) {
        fs.mkdirSync(this.o.stateDir, { recursive: true, mode: 0o700 });
        const tmp = this.statePath() + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
        fs.renameSync(tmp, this.statePath());
    }

    // ---------- facts ----------
    collect() {
        const r = this.ssh(['python3', '-'], path.join(HERE, 'collect.py'), 600000);
        if (r.code !== 0) throw new Error(`could not read the server (${r.code}): ${r.err.slice(0, 200)}`);
        return JSON.parse(r.out);
    }

    async lookups(facts) {
        const out = {};
        const refs = [...new Set((facts.containers || []).filter(c => (c.repo_digests || []).length).map(c => c.image_ref))];
        await Promise.all(refs.map(async ref => {
            const c = facts.containers.find(x => x.image_ref === ref);
            const tag = ref.includes(':') && !ref.split('/').pop().includes('@') ? ref.split(':').pop() : 'latest';
            const floating = /^(latest|stable|main|master|release|lts|edge|nightly|[a-z-]*latest)$/i.test(tag);
            try {
                const l = {};
                if (floating) l.latest = await this.registry.latest(ref);
                else l.tags = await this.registry.tags(ref);
                l.notes = await this.registry.releaseNotes(c.image_source).catch(() => null);
                out[ref] = l;
            } catch (e) {
                // A ref no registry knows (built here, or its tag was moved) is information, not an error.
                out[ref] = /answered (401|403|404)/.test(e.message) ? { local: true } : { error: e.message };
            }
        }));
        try {
            const r = await this.fetch(NODE_SCHEDULE, { signal: AbortSignal.timeout(15000) });
            if (r.ok) out._node_schedule = await r.json();
        } catch { /* the runtime card is skipped, said in the scan notes */ this.notes.push('Node.js schedule could not be read'); }
        return out;
    }

    // ---------- Watchpost: tasks and the monitor door ----------
    async http(url, body) {
        const r = await this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(body._auth ? { Authorization: `Bearer ${body._auth}` } : {}) },
            body: JSON.stringify({ ...body, _auth: undefined }), signal: AbortSignal.timeout(20000) });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: r.status, json, text };
    }

    async addTask(item) {
        const title = `VPS update: ${item.what}`.replace(/\s+/g, ' ').slice(0, 80);
        const description = `Noam 15.12.2026: "כדאי אולי שיהיה איזשהו תהליך שבודק עדכונים ואותם מציעים לעדכן או לא". `
            + `Context: weekly VPS update check (TASK-1866). Item ${item.key}. ${plan.cardText(item).replace(/\n/g, ' · ')}. `
            + `Nothing changes without Noam's yes on its card; then: node bin/vps-updates apply ${item.key} --yes <his message id>.`;
        const r = await this.http(`${this.o.watchpost}/api/task/add`, { project: this.o.project, title, lane: 'VPS updates', priority: item.security ? 'High' : 'Medium', description });
        if (r.status !== 200 || !r.json || !r.json.task) throw new Error(`task not added (${r.status}): ${r.text.slice(0, 160)}`);
        return r.json.task.id;
    }

    async setTask(id, status, why) {
        const q = this.o.projectDir ? `?cwd=${encodeURIComponent(this.o.projectDir)}` : '';
        const r = await this.http(`${this.o.watchpost}/api/task/${encodeURIComponent(id)}/status${q}`, { project: this.o.project, status, why });
        if (r.status !== 200) this.notes.push(`task ${id} → ${status} failed (${r.status}): ${r.text.slice(0, 120)}`);
    }

    async report(items, decisions, ok = true, error = '') {
        if (!this.o.door || !this.o.key) { this.notes.push('monitor door not set (WATCHPOST_FACTORY_URL / _KEY), findings not reported'); return null; }
        const r = await this.http(`${this.o.door}/api/factory/inbox/monitor/report`,
            { ...MONITOR, ok, error, findings: ok ? plan.monitorFindings(items, decisions) : [], _auth: this.o.key }).catch(e => ({ status: 0, text: e.message }));
        if (r.status !== 200) this.notes.push(`monitor door answered ${r.status}${r.status === 404 ? ' (the hub does not have the monitor door yet)' : ''}: ${String(r.text).slice(0, 120)}`);
        return r.status;
    }

    // ---------- the weekly scan ----------
    async scan() {
        const s = this.load();
        let facts;
        try {
            facts = this.collect();
        } catch (e) {
            await this.report([], s.decisions, false, e.message);
            throw e;
        }
        const lookups = await this.lookups(facts);
        const items = plan.buildItems(facts, lookups, { policy: this.policy, now: this.now() });
        const shown = [];
        for (const item of items) {
            const isDeclined = plan.declined(item, s.decisions);
            const wantsTask = item.action === 'yes-no' || item.security;
            const version = plan.versionOf(item);
            const t = s.tasks[item.key];
            if (wantsTask && !isDeclined && (!t || t.version !== version || t.closed)) {
                try {
                    if (t && !t.closed) await this.setTask(t.id, 'done', `a newer version replaced it: ${item.what}`);
                    s.tasks[item.key] = { id: await this.addTask(item), version, at: this.now().toISOString() };
                } catch (e) { this.notes.push(`${item.key}: ${e.message}`); }
            }
            if (!isDeclined) shown.push({ ...item, task: s.tasks[item.key] && s.tasks[item.key].id, card: plan.cardText(item) });
        }
        // A task whose item is gone (updated some other way, or no longer offered) is closed with a note.
        for (const [key, t] of Object.entries(s.tasks)) {
            if (!t.closed && !items.some(i => i.key === key)) {
                await this.setTask(t.id, 'done', 'the server no longer has this update waiting');
                t.closed = this.now().toISOString();
            }
        }
        s.last = { at: this.now().toISOString(), facts_at: facts.at, items, errors: facts.errors };
        s.history = [...(s.history || []), { at: s.last.at, items: items.length, yes_no: items.filter(i => i.action === 'yes-no').length }].slice(-60);
        const door = await this.report(items, s.decisions);
        this.save(s);
        return { at: s.last.at, host: facts.host, unattended_upgrades: !!(facts.versions || {}).unattended_upgrades, errors: facts.errors,
            door, notes: this.notes, items: shown };
    }

    item(key) {
        const s = this.load();
        if (!s.last || this.now().getTime() - Date.parse(s.last.at) > SCAN_MAX_AGE_MS) throw new Error('no scan from the last 8 days; run scan first');
        const item = s.last.items.find(i => i.key === key);
        if (!item) throw new Error(`no item ${key} in the last scan`);
        return { s, item };
    }

    // ---------- Noam's answers ----------
    async decline(key, from) {
        const { s, item } = this.item(key);
        s.decisions[key] = { answer: 'no', version: plan.versionOf(item), at: this.now().toISOString(), from };
        const t = s.tasks[key];
        if (t && !t.closed) { await this.setTask(t.id, 'paused', `Noam said no (${from}); asked again only when a newer version appears`); }
        this.save(s);
        await this.report(s.last.items, s.decisions);
        return { key, answer: 'no', notes: this.notes };
    }

    async apply(key, from) {
        if (!from) throw new Error('apply needs --yes <the message id of Noam\'s yes on this card>');
        const { s, item } = this.item(key);
        if (item.action !== 'yes-no') throw new Error(`${key} is information only; it is never applied from here`);
        const t = s.tasks[key];
        if (t && !t.closed) await this.setTask(t.id, 'in-progress', `Noam said yes (${from}); backing up and updating`);
        let result;
        if (item.kind === 'reboot') result = await this.reboot();
        else {
            const mode = item.kind === 'docker' ? 'docker' : 'apt';
            const unit = `vps-update-${Date.now()}`;
            const payload = Buffer.from(JSON.stringify(item.apply)).toString('base64');
            const r = this.ssh(['systemd-run', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, 'python3', '-', mode, payload],
                path.join(HERE, 'apply.py'), 3 * 3600000);
            try { result = JSON.parse(r.out.trim().split('\n').pop()); } catch { result = { ok: false, stage: 'unknown', why: `no result from the server (${r.code}): ${r.err.slice(0, 200)}. Look with: journalctl -u ${unit}` }; }
        }
        s.decisions[key] = { answer: 'yes', version: plan.versionOf(item), at: this.now().toISOString(), from, result: { ok: result.ok, stage: result.stage, why: result.why } };
        if (t && !t.closed) {
            if (result.ok) { await this.setTask(t.id, 'done', `updated after Noam's yes (${from}): ${result.why}`); t.closed = this.now().toISOString(); }
            else await this.setTask(t.id, 'review', `update did not hold (${result.stage}): ${result.why}`);
        }
        if (result.ok) s.last.items = s.last.items.filter(i => i.key !== key);
        this.save(s);
        await this.report(s.last.items, s.decisions);
        return { key, ...result, notes: this.notes };
    }

    // A reboot has no rollback; the check is that everything that ran before runs again.
    async reboot({ waitMs = 600000, settleMs = 120000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
        const snap = this.ssh(['python3', '-', 'snapshot'], path.join(HERE, 'apply.py'), 120000);
        let before;
        try { before = JSON.parse(snap.out); } catch { return { ok: false, stage: 'snapshot', why: 'could not record what runs now; did not reboot' }; }
        const go = this.ssh(['systemd-run', '--quiet', '--on-active=5', 'systemctl', 'reboot'], null, 60000);
        if (go.code !== 0) return { ok: false, stage: 'reboot', why: `reboot was not started: ${go.err.slice(0, 160)}` };
        await sleep(60000);
        const end = Date.now() + waitMs;
        let up = false;
        while (Date.now() < end && !up) { up = this.ssh(['true'], null, 30000).code === 0; if (!up) await sleep(15000); }
        if (!up) return { ok: false, stage: 'not-back', why: 'the server did not answer within 10 minutes of the reboot' };
        await sleep(settleMs);
        const after = JSON.parse(this.ssh(['python3', '-', 'snapshot'], path.join(HERE, 'apply.py'), 120000).out || '{"services":[],"containers":[]}');
        const gone = { services: before.services.filter(x => !after.services.includes(x)), containers: before.containers.filter(x => !after.containers.includes(x)) };
        const ok = !gone.services.length && !gone.containers.length;
        return { ok, stage: ok ? 'updated' : 'not-all-back', why: ok ? 'everything that ran before the reboot runs again' : `did not come back: ${JSON.stringify(gone)}`, gone };
    }
}

module.exports = { UpdateCheck, MONITOR, defaults };
