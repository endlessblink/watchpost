'use strict';
// One door for every write to Watchpost (11.12.2026: a task's status could be changed with no key, while answers in
// Noam's name already needed his). Mounted once in server.js, before any route. A write passes with one of:
//   a. what may write in Noam's name (factory/noam-writer.js), except a login alone: his key, a paired phone, or
//      Watchpost calling itself;
//   b. any agent or runner key from inbox-keys.json (scripts read theirs with lib/write-key.js);
//   c. a page Watchpost served: its token is new on every start and is put into each HTML page. Through Tailscale,
//      with page logins set, the page must also be opened with one of them.
// Page logins ($WATCHPOST_PAGE_LOGINS) are for c only. They are not $WATCHPOST_OWNER_LOGINS, which answers decisions and
// flips the factory switch by login alone: any program here can send that header, and this machine is logged in as Noam.
// c stops other websites and forgotten scripts. It is not a secret from a program on this machine, which can open a
// page and read the token, as it can read any file of this user.
// Routes with their own, stricter check (OWN_CHECK) are left to it.
// $WATCHPOST_WRITE_GUARD: "warn" (default) logs what it would refuse and lets it through; "enforce" refuses it.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cors = require('cors');
const express = require('express');
const { factoryHome } = require('./factory/store');
const { whoIs } = require('./factory/inbox');
const { noamWriter } = require('./factory/noam-writer');

const PAGE_HEADER = 'x-watchpost-page';
const TOKEN_PATH = '/api/write-guard/page-token';
const HOW = 'send "Authorization: Bearer <key>"; agents on this machine read the key from $WATCHPOST_WRITE_KEY or ~/.config/watchpost/agent-write.key';
const MAX_LOG_BYTES = 5 * 1024 * 1024;

// Express matches paths in any letter case and with a trailing slash, so these are compared the same way.
const OWN_CHECK = [
    /^\/api\/factory\/(inbox|approvals|questions)(\/|$)/, /^\/api\/factory\/mode$/, /^\/api\/plugins\/mobile(\/|$)/,
    /^\/api\/decisions\/[^/]+\/answer$/, /^\/api\/task\/[^/]+\/comment$/,
];
// These pick a project from the request, and used to fall back to the active project for one they did not know.
const PROJECT_ROUTES = /^\/api\/(task|tasks|beads|health|skills|cleanup-worktrees)(\/|$)/;
// These read their own body before the app's parser; parsed here only so the log can name the folder.
const SESSION_ROUTES = /^\/api\/(sessions\/heartbeat|session-assignments)$/;

const cleanPath = req => req.path.toLowerCase().replace(/\/+$/, '') || '/';
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function isWrite(req, p = cleanPath(req)) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    if (req.method === 'OPTIONS') return false;
    return (p === '/api/builds/inbox' && req.query.ack === '1') || p === '/api/bots/index.md';
}

// What runs in each served page: same-origin calls carry the page's token. After a Watchpost restart an open page
// holds an old token; the refused call fetches the new one and is sent once more.
function pageScript(token) {
    return `<script>(()=>{let t=${JSON.stringify(token)};const f=window.fetch.bind(window);
const go=(i,o)=>{const r=new Request(i,o);r.headers.set(${JSON.stringify(PAGE_HEADER)},t);return f(r)};
window.fetch=async(i,o)=>{let u;try{u=new URL(i instanceof Request?i.url:i,location.href)}catch{return f(i,o)}
if(u.origin!==location.origin||!u.pathname.startsWith('/api/'))return f(i,o);
const again=i instanceof Request?i.clone():i;const a=await go(i,o);
if(a.status!==401||!a.headers.get('x-watchpost-stale-page'))return a;
try{t=(await(await f(${JSON.stringify(TOKEN_PATH)},{cache:'no-store'})).json()).token}catch{return a}return go(again,o)}})()</script>`;
}

function withScript(html, token) {
    const script = pageScript(token);
    const at = /<head(\s[^>]*)?>/i.exec(html) || /<!doctype[^>]*>/i.exec(html);
    return at ? html.slice(0, at.index + at[0].length) + script + html.slice(at.index + at[0].length) : script + html;
}

function createWriteGuard({ port, listProjects = () => [], home, logFile, env = process.env } = {}) {
    const mode = env.WATCHPOST_WRITE_GUARD === 'enforce' ? 'enforce' : 'warn';
    const keyDir = factoryHome(home);
    const log = logFile || path.join(env.HOME || os.homedir(), '.local', 'state', 'watchpost', 'keyless-writes.log');
    const pageLogins = () => `${env.WATCHPOST_PAGE_LOGINS || ''},${env.WATCHPOST_OWNER_LOGINS || ''}`.toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
    const token = crypto.randomBytes(32).toString('hex');
    const writers = []; // token -> name; the phone plugin adds its paired phones
    const parseJson = express.json();

    // The names Watchpost is opened by: this machine on its own port, and its Tailscale names.
    const local = host => ['localhost', '127.0.0.1', '[::1]'].some(h => host === `${h}:${port}`);
    const ownHost = host => local(host) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net(:\d+)?$/.test(host);
    function ownOrigin(req, origin) {
        let u; try { u = new URL(origin); } catch { return false; }
        const host = u.host.toLowerCase();
        if (u.protocol === 'http:' && local(host)) return true;
        return ownHost(host) && host === String(req.headers.host || '').toLowerCase(); // another Tailscale machine is another site
    }
    // Serve names the person, except for a tagged device: the forwarded address and the name opened show those.
    const viaServe = req => !!(req.get('tailscale-user-login') || req.get('x-forwarded-for')) || /\.ts\.net(:\d+)?$/i.test(String(req.headers.host || ''));

    // { ok } or { ok: false, why }
    function check(req) {
        if (noamWriter(req, { dir: keyDir, ownerLogins: () => [], otherWriter: key => writers.map(w => w(key)).find(Boolean) || null })) return { ok: true, by: 'noam' };
        const key = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
        if (key && ['agent', 'runner'].includes(whoIs(keyDir, key)?.role)) return { ok: true, by: 'agent' };
        const page = String(req.get(PAGE_HEADER) || '');
        if (!page) return { ok: false, why: key ? 'unknown key' : 'no key' };
        const origin = req.get('origin');
        if (!ownHost(String(req.headers.host || '').toLowerCase()) || (origin && !ownOrigin(req, origin))) return { ok: false, why: 'page of another site' };
        if (!/^[0-9a-f]{64}$/.test(page) || !same(page, token)) return { ok: false, why: 'old page', stale: true };
        const logins = pageLogins();
        if (viaServe(req) && logins.length && !logins.includes(String(req.get('tailscale-user-login') || '').toLowerCase())) return { ok: false, why: 'page opened without the owner login' };
        return { ok: true, by: 'page' };
    }

    // The project or folder a write names and Watchpost does not know, else null.
    function unknownProject(req) {
        const projects = listProjects();
        for (const named of [req.query.project, req.body?.project]) {
            if (named !== undefined && named !== '' && !projects.some(p => p.name === named)) return String(named);
        }
        if (req.query.project || req.body?.project) return null; // a known name decides; the folder is not used
        const cwd = req.query.cwd || req.body?.cwd;
        if (!cwd) return null;
        const dir = path.resolve(String(cwd));
        return projects.some(p => p.root && (dir === p.root || dir.startsWith(p.root + path.sep))) ? null : String(cwd);
    }

    function record(req, why) {
        const cwd = req.query.cwd || req.body?.cwd || null;
        const line = { at: new Date().toISOString(), method: req.method, path: req.path.slice(0, 300), why, mode, ip: req.socket.remoteAddress || null,
            via: req.get('x-forwarded-for') || null, agent: String(req.get('user-agent') || '').slice(0, 200), origin: req.get('origin') || null,
            cwd: cwd && String(cwd).slice(0, 300) };
        try {
            fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
            if (fs.existsSync(log) && fs.statSync(log).size > MAX_LOG_BYTES) fs.renameSync(log, `${log}.1`);
            fs.appendFileSync(log, JSON.stringify(line) + '\n', { mode: 0o600 });
        } catch (e) { console.error('[write guard] log:', e.message); }
    }

    function guard(req, res, next) {
        const p = cleanPath(req);
        if (!isWrite(req, p) || OWN_CHECK.some(re => re.test(p))) return next();
        const picksProject = PROJECT_ROUTES.test(p);
        const decide = err => {
            if (err) return next(err);
            const who = check(req);
            if (!who.ok) {
                record(req, who.why);
                if (mode === 'enforce') {
                    if (who.stale) res.set('X-Watchpost-Stale-Page', '1');
                    return res.status(401).json({ error: 'write key required', how: HOW });
                }
            }
            const unknown = picksProject ? unknownProject(req) : null;
            if (unknown) {
                record(req, 'unknown project or folder');
                if (mode === 'enforce') return res.status(409).json({ error: `Watchpost does not know the project or folder "${unknown.slice(0, 200)}"; nothing was written`, code: 'UNKNOWN_PROJECT' });
            }
            return next();
        };
        return picksProject || SESSION_ROUTES.test(p) ? parseJson(req, res, decide) : decide();
    }

    // Every way an HTML page leaves Watchpost: res.sendFile here, and express.static through pages().
    function injectPages(_req, res, next) {
        const sendFile = res.sendFile;
        res.sendFile = function (file, options, done) {
            if (typeof file !== 'string' || !file.toLowerCase().endsWith('.html') || options) return sendFile.call(this, file, options, done);
            let html; try { html = fs.readFileSync(file, 'utf8'); } catch { return sendFile.call(this, file, options, done); }
            return this.set('Cache-Control', 'no-store').type('html').send(withScript(html, token));
        };
        next();
    }
    const pages = root => (req, res, next) => {
        if (!['GET', 'HEAD'].includes(req.method)) return next();
        let p; try { p = decodeURIComponent(req.path); } catch { return next(); }
        if (p.endsWith('/')) p += 'index.html';
        if (!p.toLowerCase().endsWith('.html') || p.includes('\0') || p.split(/[\\/]/).some(part => part.startsWith('.'))) return next();
        const file = path.join(root, p);
        try { if (!fs.statSync(file).isFile()) return next(); } catch { return next(); }
        return res.sendFile(file);
    };

    function mount(app) {
        app.use((req, res, next) => cors({ origin: (origin, done) => done(null, !!origin && ownOrigin(req, origin)) })(req, res, next));
        app.use(guard);
        app.use(injectPages);
        app.get(TOKEN_PATH, (_req, res) => res.set('Cache-Control', 'no-store').json({ token }));
        console.log(`[write guard] ${mode}${mode === 'warn' ? `: keyless writes are let through and noted in ${log}` : ''}`);
    }

    // Who is writing, whatever the mode: 'noam', 'agent', 'page', or null. For routes that let only Noam write
    // (Assembly Line's switches): a page Watchpost served counts as his, an agent's key does not.
    const who = req => { const r = check(req); return r.ok ? r.by : null; };

    return { mode, mount, pages, who, addWriter: fn => writers.push(fn) };
}

module.exports = { createWriteGuard, withScript, isWrite, PAGE_HEADER };
