'use strict';
// The factory reads and writes tasks only in the project's one task list (stage 0: one truth): its plan file, or, where the
// plan file is only a rendering of the list (.watchpost/db.sqlite, list mode), the list itself, through plan-db.
// A private task-engine view in the factory home is rebuilt from it whenever it changes.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createEngine } = require('../task-engine');
const { isDbFirst, dbPath, readOnly } = require('../plan-db-write');

class Plan {
    constructor(planFile, dbFile) {
        this.file = path.resolve(planFile);
        this.engine = createEngine();
        fs.mkdirSync(path.dirname(dbFile), { recursive: true });
        this.engine.initDb(dbFile);
        this.mtime = null;
        // A private copy of a project whose plan file is not kept in git has none: it starts with an empty one.
        if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, STARTER);
    }
    sync() {
        const m = fs.statSync(this.file).mtimeMs;
        if (m !== this.mtime) { this.engine.syncFromMarkdown(this.file); this.mtime = fs.statSync(this.file).mtimeMs; }
        return this;
    }
    ready() { return this.sync().engine.getReady(); }
    task(id) { return this.sync().engine.getTask(id); }
    // The factory is about to work on it. False: someone else holds it.
    take() { return true; }
    // Still working on what it took.
    renew() {}
    // status: planned | in_progress | review | done | paused
    setStatus(id, status) {
        this.engine.writeBackStatus(this.file, id, status);
        this.mtime = null;
        return this.task(id)?.status;
    }
    // Append a task the way Watchpost's task API does (next free number). Returns its id.
    addTask(title, body = '', { prefix = 'TASK', lane = 'AI Work Factory' } = {}) {
        const text = fs.readFileSync(this.file, 'utf8');
        let max = 0;
        for (const m of text.matchAll(new RegExp(`${prefix}-(\\d+)`, 'g'))) max = Math.max(max, Number(m[1]));
        const id = `${prefix}-${max + 1}`;
        fs.appendFileSync(this.file, `\n### ${id}: ${title.slice(0, 80)}\n\n**Priority**: P1\n**Status**: Todo\n**Lane**: ${lane}\n\n${body}\n`);
        this.mtime = null;
        return id;
    }
    // An idea is finished when all its tasks are: it depends on them. Its risk is the strictest kind of its tasks.
    dependOn(id, ids, risk) {
        const text = fs.readFileSync(this.file, 'utf8');
        const re = new RegExp(`(### ${id}: [^\\n]*\\n(?:(?!### )[^\\n]*\\n)*?)\\*\\*Dependencies\\*\\*: none`);
        fs.writeFileSync(this.file, text.replace(re, `$1**Dependencies**: ${ids.join(', ')}\n**Risk**: ${risk}`));
        this.mtime = null;
    }
    // Run something that may rewind the project's files (an undone release); the task list is not released code and stays.
    keeping(fn) {
        const before = fs.readFileSync(this.file, 'utf8');
        try { return fn(); } finally {
            if (fs.readFileSync(this.file, 'utf8') !== before) { fs.writeFileSync(this.file, before); this.mtime = null; }
        }
    }
    // The task's section in the plan file, for the builder's brief.
    section(id) {
        const text = fs.readFileSync(this.file, 'utf8');
        const start = text.search(new RegExp(`^###\\s+(~~)?${id}(~~)?:`, 'm'));
        if (start < 0) return '';
        const rest = text.slice(start + 4);
        const end = rest.search(/^#{1,3}\s/m);
        return text.slice(start, end < 0 ? undefined : start + 4 + end).trim();
    }
    close() { this.engine.closeDb(); }
}

const STARTER = '# MASTER_PLAN\n\n## Tasks\n';
const LIST = { planned: 'open', in_progress: 'in_progress', review: 'in_progress', paused: 'blocked', done: 'done' };
const VIEW = { open: 'Todo', in_progress: 'In Progress', blocked: 'Paused', done: 'Done', dropped: 'Done' };
const PRIORITY = { critical: 'P0', high: 'P1', normal: 'P2', low: 'P3' };
const RENEW_MS = 5 * 60 * 1000;
// A line of a task's own text must not read as a task or as one of the fields written here.
const asText = text => String(text || '').split('\n').map(l => (/^\s*(#|\|)|^\s*(?:[-*]\s+)?\**(Status|Priority|Lane|Dependencies)\b\**\s*:/i.test(l) ? `> ${l}` : l)).join('\n');

// List mode. The view is a private plan file in the factory home, written from the list; nothing ever writes the project's
// own MASTER_PLAN.md. What the list has no word for ("review") and the factory's claims stay beside the view.
class ListPlan extends Plan {
    constructor(root, dbFile, name) {
        const view = `${dbFile}.md`;
        fs.mkdirSync(path.dirname(dbFile), { recursive: true });
        if (!fs.existsSync(view)) fs.writeFileSync(view, STARTER);
        super(view, dbFile);
        Object.assign(this, { root, by: `factory:${String(name).replace(/[^A-Za-z0-9._-]/g, '-')}-line`, sideFile: `${dbFile}.side.json`, stamp: null });
    }
    side() { try { return { review: {}, holds: {}, ...JSON.parse(fs.readFileSync(this.sideFile, 'utf8')) }; } catch { return { review: {}, holds: {} }; } }
    keep(change) {
        const side = this.side(); change(side);
        fs.writeFileSync(`${this.sideFile}.tmp`, JSON.stringify(side), { mode: 0o600 }); fs.renameSync(`${this.sideFile}.tmp`, this.sideFile);
        this.stamp = null;
    }
    run(...args) {
        const r = spawnSync('python3', [process.env.PLAN_DB_PATH || path.join(__dirname, '..', '..', 'bin', 'plan-db'), '--cwd', this.root, ...args], { encoding: 'utf8', timeout: 60000 });
        this.stamp = null;
        let json = {};
        try { json = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* a refusal in words */ }
        return { code: r.status, json, why: (r.stderr || r.error?.message || r.stdout || '').trim().slice(-400) };
    }
    must(r) { if (r.code !== 0) throw new Error(`the task list refused: ${r.why}`); return r.json; }
    sync() {
        const stamp = [dbPath(this.root), `${dbPath(this.root)}-wal`, this.sideFile].map(f => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }).join('|');
        if (stamp !== this.stamp) {
            fs.writeFileSync(this.file, this.render()); this.engine.syncFromMarkdown(this.file); this.stamp = stamp;
        }
        return this;
    }
    render() {
        const { review } = this.side();
        return STARTER + readOnly(this.root, db => {
            const has = db.prepare("select 1 from sqlite_master where name = 'task_details'").get();
            const deps = {};
            for (const d of db.prepare('select task_id, depends_on from deps order by rowid').all()) (deps[d.task_id] ||= []).push(d.depends_on);
            return db.prepare(`select t.id, t.title, t.status, t.priority, t.lane, t.archived_at, ${has ? "coalesce(d.details, '')" : "''"} details, ${has ? "coalesce(d.done_when, '')" : "''"} done_when
                from tasks t ${has ? 'left join task_details d on d.task_id = t.id' : ''}`).all().filter(t => !t.archived_at || ['done', 'dropped'].includes(t.status)).map(t =>
                `\n### ${t.id}: ${t.title.replace(/\s+/g, ' ')}\n\n**Priority**: ${PRIORITY[t.priority] || t.priority}\n`
                + `**Status**: ${t.status === 'in_progress' && review[t.id] ? 'Review' : VIEW[t.status] || 'Todo'}\n**Lane**: ${t.lane || 'general'}\n`
                + `**Dependencies**: ${(deps[t.id] || []).join(', ') || 'none'}\n${t.done_when ? `**Done when**: ${t.done_when.replace(/\s+/g, ' ')}\n` : ''}\n${asText(t.details)}\n`).join('');
        });
    }
    take(id) {
        if (this.side().holds[id]) return true;
        const r = this.run('claim', id, `--by=${this.by}`, '--why=the factory builds it');
        if (r.code !== 0) return false;
        this.keep(s => { s.holds[id] = { token: r.json.token, at: Date.now() }; });
        return true;
    }
    renew() {
        for (const [id, h] of Object.entries(this.side().holds)) {
            if (Date.now() - h.at < RENEW_MS) continue;
            const ok = this.run('touch', id, `--by=${this.by}`, `--token=${h.token}`).code === 0;
            this.keep(s => { if (ok) s.holds[id].at = Date.now(); else delete s.holds[id]; });
        }
    }
    setStatus(id, status, evidence = '') {
        const to = LIST[status];
        if (!to) throw new Error(`unknown status ${status}`);
        if (to === 'in_progress') {
            if (!this.take(id)) throw new Error(`the task list refused: ${id} is held by someone else`);
        } else {
            const held = this.side().holds[id];
            this.must(this.run('status', id, to, `--by=${this.by}`, `--why=factory: ${status}`, ...(held ? [`--token=${held.token}`] : []), ...(evidence ? [`--evidence=${evidence}`] : [])));
        }
        this.keep(s => { if (status === 'review') s.review[id] = true; else delete s.review[id]; if (to !== 'in_progress') delete s.holds[id]; });
        return this.task(id)?.status;
    }
    // The list gives the id. What the task waits for goes to the list as such, the rest is its text.
    addTask(title, body = '', { lane = 'AI Work Factory' } = {}) {
        const waits = (/^\*\*Dependencies\*\*: (.*)$/m.exec(body) || [])[1] || 'none';
        const details = body.replace(/^\*\*Dependencies\*\*: .*\n?/m, '').trim();
        return this.must(this.run('add', `--lane=${lane}`, '--priority=high', `--by=${this.by}`, '--why=the factory planned it',
            `--details=${details}`, ...(waits === 'none' ? [] : [`--depends-on=${waits}`]), '--', title.slice(0, 80))).id;
    }
    dependOn(id, ids) { this.must(this.run('depend', id, `--on=${ids.join(',')}`, `--by=${this.by}`)); }
    section(id) { this.sync(); return super.section(id); }
    keeping(fn) { return fn(); }
}

// The project's own list, whichever kind it is. planFile: where its settings say the plan file is.
function openPlan(planFile, dbFile, name = 'project') {
    let root = path.dirname(path.resolve(planFile));
    if (path.basename(root) === 'docs' && isDbFirst(path.dirname(root))) root = path.dirname(root); // docs/MASTER_PLAN.md
    return isDbFirst(root) ? new ListPlan(root, dbFile, name) : new Plan(planFile, dbFile);
}

module.exports = { Plan, ListPlan, openPlan };
