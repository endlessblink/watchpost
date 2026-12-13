'use strict';
// AI Work Factory: what the agents' own work costs and how good it turned out (Noam 11.12.2026, after Warp Learn unit 3
// "Measure and improve"). In shadow mode agents build by themselves, so the factory's own costs table (roles.js) sees
// none of the real work. This reads it passively: no agent is asked to do anything, nothing here spends tokens, and only
// numbers are kept (never the words of a session).
//   sources   the session logs each CLI already writes on this machine:
//               claude  ~/.claude/projects/**/*.jsonl   assistant lines: message.model + message.usage, one count per
//                                                       message id (a streamed message is written several times)
//               codex   ~/.codex/sessions/**/*.jsonl    turn_context model, the last token_count total_token_usage
//               drop    ~/.local/state/watchpost/agent-usage/*.jsonl  any other agent or bot, one JSON line per session
//                       or turn: {agent, model, session, cwd | project, at, input_tokens, output_tokens,
//                       cache_read_tokens?, cache_write_tokens?, commits?: [sha]}  (turns of one session add up)
//   project   the session's folder inside a project's repo (shadow.json projects[].repo, its worktrees included)
//   commits   commits the session made: git's own "[branch abc1234] subject" in a tool result (or the drop line's
//             commits); else a commit of that project (seen_commits) made while only that one session (of 3 hours at
//             most) was active
//   quality   free signals the factory already has, per commit: the shadow replay (passed / would have blocked) and
//             what really happened later (outcome bad = reverted or fixed within 3 days, fine = 7 quiet days)
//   report    per agent + model: sessions, tokens, tokens per commit, replayed, passed share, shipped bugs; per project;
//             the most expensive tasks (a task id in the commit message; a session's tokens split evenly over its tasks)
//   prices    optional, shadow.json "prices": {"<model substring>": {"input":$, "output":$, "cache_read":$,
//             "cache_write":$}} per million tokens, for an API-equivalent estimate. Tokens stay the real measure on a
//             subscription.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { now } = require('./store');

const DAYS = 30;
// A session open for days would sweep up every commit made meanwhile: only a short one (3 hours) is tied by time.
const MAX_HOURS_BY_TIME = 3;
const MAX_FILE = 100 * 1024 * 1024;
const COMMIT = /\[([^\]\s"\\]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] /g;
const TASK_ID = /\b(?:REQ-\d+|[A-Z][A-Z0-9]*-\d+)\b/g;

function ensure(store) {
    store.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_sessions (source TEXT NOT NULL, session TEXT NOT NULL, file TEXT NOT NULL DEFAULT '',
            agent TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '',
            started_at TEXT, ended_at TEXT, input INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
            cache_read INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0,
            at TEXT NOT NULL, PRIMARY KEY(source, session));
        CREATE TABLE IF NOT EXISTS agent_commits (source TEXT NOT NULL, session TEXT NOT NULL, sha TEXT NOT NULL,
            how TEXT NOT NULL DEFAULT 'log', PRIMARY KEY(source, session, sha));
    `);
}

function roots({ home = os.homedir() } = {}) {
    return {
        claude: [path.join(home, '.claude', 'projects')],
        codex: [path.join(home, '.codex', 'sessions')],
        drop: [path.join(home, '.local', 'state', 'watchpost', 'agent-usage')],
    };
}

function walk(dir, out = [], depth = 0) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && depth < 6) walk(p, out, depth + 1);
        else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
    return out;
}

function lines(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
}
const parse = l => { try { return JSON.parse(l); } catch { return null; } };
const num = x => (Number.isFinite(Number(x)) ? Number(x) : 0);
const stamp = (s, t) => {
    if (!t) return;
    const iso = new Date(t).toISOString?.();
    if (!iso || iso === 'Invalid Date') return;
    if (!s.started_at || iso < s.started_at) s.started_at = iso;
    if (!s.ended_at || iso > s.ended_at) s.ended_at = iso;
};
const commitsIn = (raw, set) => { for (const m of raw.matchAll(COMMIT)) set.add(m[2]); };
const blank = (agent, session, file) => ({ agent, session, file, model: '', cwd: '', started_at: null, ended_at: null,
    input: 0, cache_write: 0, cache_read: 0, output: 0, turns: 0, commits: new Set(), byModel: {} });

// Claude Code: one file per session (a subagent has its own file under the session's folder).
function readClaude(file, root) {
    const s = blank('claude', path.relative(root, file).replace(/\.jsonl$/, ''), file);
    const messages = new Map();
    for (const raw of lines(file)) {
        const o = parse(raw);
        if (!o) continue;
        if (!s.cwd && o.cwd) s.cwd = o.cwd;
        try { stamp(s, o.timestamp); } catch { /* bad time */ }
        if (o.type === 'assistant' && o.message?.usage && o.message.model && o.message.model !== '<synthetic>') {
            messages.set(o.message.id || o.requestId || `${messages.size}`, { model: o.message.model, u: o.message.usage });
        } else if (o.type === 'user' && raw.includes('tool_result')) commitsIn(raw, s.commits);
    }
    for (const { model, u } of messages.values()) {
        const t = { input: num(u.input_tokens), cache_write: num(u.cache_creation_input_tokens), cache_read: num(u.cache_read_input_tokens), output: num(u.output_tokens) };
        for (const k of Object.keys(t)) s[k] += t[k];
        s.byModel[model] = (s.byModel[model] || 0) + t.output + 1;
        s.turns++;
    }
    return [s];
}

// Codex: one rollout file per session; the token count is a running total, so the last one counts.
function readCodex(file, root) {
    const s = blank('codex', path.relative(root, file).replace(/\.jsonl$/, ''), file);
    let total = null;
    for (const raw of lines(file)) {
        const o = parse(raw);
        if (!o) continue;
        try { stamp(s, o.timestamp); } catch { /* bad time */ }
        const p = o.payload || {};
        if (o.type === 'session_meta') { if (p.cwd) s.cwd = p.cwd; if (p.id) s.session = p.id; }
        else if (o.type === 'turn_context') { if (p.cwd && !s.cwd) s.cwd = p.cwd; if (p.model) { s.byModel[p.model] = (s.byModel[p.model] || 0) + 1; s.turns++; } }
        else if (o.type === 'event_msg' && p.type === 'token_count') total = p.info?.total_token_usage || p.total_token_usage || total;
        else if (o.type === 'response_item' && /output/.test(p.type || '')) commitsIn(raw, s.commits);
        else if (o.type === 'event_msg' && p.type === 'exec_command_end') commitsIn(raw, s.commits);
    }
    if (total) {
        const cached = num(total.cached_input_tokens);
        s.input = Math.max(0, num(total.input_tokens) - cached);
        s.cache_read = cached;
        s.output = num(total.output_tokens);
    }
    return [s];
}

// Any other agent or bot: its own lines; the turns of one session add up.
function readDrop(file) {
    const by = new Map();
    for (const raw of lines(file)) {
        const o = parse(raw);
        if (!o || !o.agent) continue;
        const key = `${o.agent}\u0000${o.session || path.basename(file)}`;
        if (!by.has(key)) by.set(key, blank(String(o.agent).slice(0, 60), String(o.session || path.basename(file)).slice(0, 200), file));
        const s = by.get(key);
        if (o.cwd && !s.cwd) s.cwd = o.cwd;
        if (o.project && !s.project) s.project = String(o.project);
        try { stamp(s, o.at || o.timestamp); } catch { /* bad time */ }
        s.input += num(o.input_tokens); s.output += num(o.output_tokens);
        s.cache_read += num(o.cache_read_tokens); s.cache_write += num(o.cache_write_tokens);
        if (o.model) s.byModel[o.model] = (s.byModel[o.model] || 0) + num(o.output_tokens) + 1;
        s.turns++;
        for (const c of Array.isArray(o.commits) ? o.commits : []) if (/^[0-9a-f]{7,40}$/.test(c)) s.commits.add(c);
    }
    return [...by.values()].map(s => ({ ...s, source: `drop:${s.agent}` }));
}

function projectOf(cwd, projects) {
    if (!cwd) return '';
    const c = path.resolve(cwd);
    let best = '', len = 0;
    for (const [name, p] of Object.entries(projects)) {
        if (!p?.repo) continue;
        const r = path.resolve(String(p.repo).replace(/^~(?=\/)/, os.homedir()));
        if ((c === r || c.startsWith(r + path.sep)) && r.length > len) { best = name; len = r.length; }
    }
    return best;
}

function save(store, source, s, projects) {
    const model = Object.entries(s.byModel).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const project = s.project && projects[s.project] ? s.project : projectOf(s.cwd, projects) || s.project || '';
    store.db.prepare(`INSERT OR REPLACE INTO agent_sessions(source,session,file,agent,model,cwd,project,started_at,ended_at,input,cache_write,cache_read,output,turns,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(source, s.session, s.file, s.agent, model, s.cwd || '', project, s.started_at, s.ended_at,
        s.input, s.cache_write, s.cache_read, s.output, s.turns, now());
    store.db.prepare("DELETE FROM agent_commits WHERE source=? AND session=? AND how='log'").run(source, s.session);
    for (const sha of s.commits) store.db.prepare("INSERT OR IGNORE INTO agent_commits(source,session,sha,how) VALUES(?,?,?,'log')").run(source, s.session, sha);
}

// A commit of a project nobody's log names: the one session of that project that was active then made it.
function linkByTime(store, { since }) {
    store.db.prepare("DELETE FROM agent_commits WHERE how='time'").run();
    const rows = store.db.prepare(`SELECT project, sha, committed_at FROM seen_commits c WHERE committed_at>=? AND NOT EXISTS
        (SELECT 1 FROM agent_commits a WHERE c.sha LIKE a.sha || '%')`).all(since);
    let linked = 0;
    for (const c of rows) {
        const t = new Date(c.committed_at).toISOString();
        const active = store.db.prepare(`SELECT source, session FROM agent_sessions WHERE project=? AND started_at<=? AND
            datetime(ended_at, '+2 minutes')>=datetime(?) AND (julianday(ended_at)-julianday(started_at))*24<=?`).all(c.project, t, t, MAX_HOURS_BY_TIME);
        if (active.length !== 1) continue;
        store.db.prepare("INSERT OR IGNORE INTO agent_commits(source,session,sha,how) VALUES(?,?,?,'time')").run(active[0].source, active[0].session, c.sha);
        linked++;
    }
    return linked;
}

// One pass: every log changed since the last look and touched in the last `days`.
function collect(store, { projects, rootsOf = roots(), days = DAYS, nowMs = Date.now() } = {}) {
    ensure(store);
    require('./watch').ensure(store);
    if (!projects) projects = require('./shadow').config(store).projects || {};
    const since = nowMs - days * 86400000;
    const out = { files: 0, sessions: 0, skipped: 0, errors: [] };
    const readers = { claude: readClaude, codex: readCodex, drop: readDrop };
    for (const [kind, dirs] of Object.entries(rootsOf)) {
        for (const root of dirs) {
            for (const file of walk(root)) {
                let st;
                try { st = fs.statSync(file); } catch { continue; }
                if (st.mtimeMs < since) continue;
                const seen = store.db.prepare('SELECT size, mtime_ms FROM agent_files WHERE path=?').get(file);
                if (seen && seen.size === st.size && seen.mtime_ms === st.mtimeMs) continue;
                if (st.size > MAX_FILE) { out.skipped++; continue; }
                try {
                    const sessions = readers[kind](file, root);
                    store.db.transaction(() => {
                        for (const s of sessions) if (s.turns || s.input || s.output) { save(store, s.source || kind, s, projects); out.sessions++; }
                        store.db.prepare('INSERT OR REPLACE INTO agent_files(path,size,mtime_ms,at) VALUES(?,?,?,?)').run(file, st.size, st.mtimeMs, now());
                    })();
                    out.files++;
                } catch (e) { out.errors.push(`${path.basename(file)}: ${e.message}`.slice(0, 200)); }
            }
        }
    }
    out.linked_by_time = linkByTime(store, { since: new Date(since).toISOString() });
    return out;
}

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
function usdOf(s, prices) {
    if (!prices) return null;
    const key = Object.keys(prices).filter(k => s.model.includes(k)).sort((a, b) => b.length - a.length)[0];
    if (!key) return null;
    const p = prices[key];
    return (s.input * num(p.input) + s.output * num(p.output) + s.cache_read * num(p.cache_read) + s.cache_write * num(p.cache_write ?? p.input)) / 1e6;
}

// The numbers for the board: per agent + model, per project, and the most expensive tasks.
function report(store, { project = null, days = DAYS, nowMs = Date.now(), prices } = {}) {
    ensure(store);
    require('./watch').ensure(store);
    require('./shadow').ensure(store);
    if (prices === undefined) { try { prices = require('./shadow').config(store).prices || null; } catch { prices = null; } }
    const since = new Date(nowMs - days * 86400000).toISOString();
    const sessions = store.db.prepare(`SELECT * FROM agent_sessions WHERE ended_at>=? ${project ? 'AND project=?' : ''}`).all(...[since, ...(project ? [project] : [])]);
    const commitsOf = store.db.prepare('SELECT sha FROM agent_commits WHERE source=? AND session=?');
    const full = store.db.prepare("SELECT c.sha, c.message, s.status, s.outcome FROM seen_commits c LEFT JOIN shadow_tasks s ON s.project=c.project AND s.sha=c.sha WHERE c.sha LIKE ? || '%' LIMIT 1");
    const replayOnly = store.db.prepare("SELECT sha, words message, status, outcome FROM shadow_tasks WHERE sha LIKE ? || '%' LIMIT 1");
    const groups = new Map(), perProject = new Map(), tasks = new Map();
    const add = (map, key, base) => { if (!map.has(key)) map.set(key, { ...base, sessions: 0, tokens: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: prices ? 0 : null, commits: new Set(), replayed: 0, passed: 0, would_block: 0, bad: 0, fine: 0 }); return map.get(key); };
    const seenSha = new Map();
    for (const s of sessions) {
        const total = s.input + s.output + s.cache_read + s.cache_write;
        const usd = usdOf(s, prices);
        const shas = commitsOf.all(s.source, s.session).map(r => {
            if (!seenSha.has(r.sha)) seenSha.set(r.sha, full.get(r.sha) || replayOnly.get(r.sha) || { sha: r.sha, message: '', status: null, outcome: null });
            return seenSha.get(r.sha);
        });
        for (const g of [add(groups, `${s.agent}\u0000${s.model}`, { agent: s.agent, model: s.model || 'unknown' }), add(perProject, s.project || 'other', { project: s.project || 'other' })]) {
            g.sessions++; g.tokens += total; g.input += s.input; g.output += s.output; g.cache_read += s.cache_read; g.cache_write += s.cache_write;
            if (prices && usd !== null) g.usd += usd;
            for (const c of shas) g.commits.add(c);
        }
        const ids = [...new Set(shas.flatMap(c => (c.message || '').match(TASK_ID) || []))];
        for (const id of ids) {
            const t = tasks.get(`${s.project}/${id}`) || { project: s.project || 'other', task: id, tokens: 0, usd: prices ? 0 : null, agents: new Set() };
            t.tokens += total / ids.length; if (prices && usd !== null) t.usd += usd / ids.length; t.agents.add(s.agent);
            tasks.set(`${s.project}/${id}`, t);
        }
    }
    const finish = g => {
        const cs = [...g.commits];
        for (const c of cs) {
            if (c.status === 'passed' || c.status === 'failed') { g.replayed++; if (c.status === 'passed') g.passed++; else g.would_block++; }
            if (c.outcome === 'bad') g.bad++; else if (c.outcome === 'fine') g.fine++;
        }
        const { commits, ...rest } = g;
        return { ...rest, commits: cs.length, usd: g.usd === null ? null : round(g.usd, 4),
            tokens_per_commit: cs.length ? Math.round(g.tokens / cs.length) : null,
            passed_share: g.replayed ? round(g.passed / g.replayed) : null,
            shipped_bug_share: g.bad + g.fine ? round(g.bad / (g.bad + g.fine)) : null };
    };
    const projCommits = store.db.prepare(`SELECT COUNT(*) n FROM seen_commits WHERE committed_at>=? ${project ? 'AND project=?' : ''}`).get(...[since, ...(project ? [project] : [])]).n;
    const linked = new Set([...seenSha.values()].filter(c => c.message !== '' || c.status).map(c => c.sha)).size;
    return {
        days, since, project: project || 'all',
        by_agent: [...groups.values()].map(finish).sort((a, b) => b.tokens - a.tokens),
        by_project: [...perProject.values()].map(finish).sort((a, b) => b.tokens - a.tokens),
        top_tasks: [...tasks.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 10)
            .map(t => ({ ...t, tokens: Math.round(t.tokens), usd: t.usd === null ? null : round(t.usd, 4), agents: [...t.agents] })),
        // Commits the factory saw that no log on this machine accounts for (work from the phone, the cloud, other machines).
        coverage: { commits_seen: projCommits, commits_with_a_session: linked },
    };
}

module.exports = { ensure, roots, collect, report, readClaude, readCodex, readDrop, projectOf };
