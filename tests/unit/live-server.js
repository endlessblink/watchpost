// The real server.js on a free port, on a copy of the code with its own registry and home: nothing of this machine's
// Watchpost is read or written. Used by the tests of routes that live in server.js itself.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const SKIP = new Set(['.git', 'node_modules', '.env', 'local', '.worktrees', 'projects.json', 'agent-logs', 'docs']); // docs is large: linked, not copied
const freePort = () => new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// plans: { name: MASTER_PLAN.md text }; the first one is the active project.
async function liveServer(plans) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wp-live-')));
    const app = path.join(tmp, 'install', 'watchpost');
    fs.cpSync(REPO, app, { recursive: true, filter: src => !SKIP.has(path.relative(REPO, src)) });
    fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(app, 'node_modules'));
    fs.symlinkSync(path.join(REPO, 'docs'), path.join(app, 'docs'));
    fs.mkdirSync(path.join(app, 'local'));
    fs.writeFileSync(path.join(app, 'local', 'config.json'), JSON.stringify({ projectAutoScan: false }));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    const roots = {};
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [name, text] of Object.entries(plans)) {
        roots[name] = path.join(tmp, 'projects', name);
        fs.mkdirSync(roots[name], { recursive: true });
        fs.writeFileSync(path.join(roots[name], 'MASTER_PLAN.md'), text);
    }
    const registry = path.join(app, 'projects.json');
    fs.writeFileSync(registry, JSON.stringify({ projects: Object.entries(roots)
        .map(([name, root]) => ({ name, root, masterPlan: path.join(root, 'MASTER_PLAN.md') })) }));
    const port = await freePort();
    const child = spawn(process.execPath, ['server.js'], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, HOME: home, PORT: String(port), MASTER_PLAN_PATH: path.join(Object.values(roots)[0], 'MASTER_PLAN.md'),
        PLAN_DB_PATH: path.join(app, 'bin', 'plan-db'), PLAN_MD_PATH: path.join(app, 'bin', 'plan-md') } });
    let log = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { log += d; });
    const url = `http://127.0.0.1:${port}`;
    const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(r => child.once('close', r)); child.kill('SIGKILL'); await gone; }
        fs.rmSync(tmp, { recursive: true, force: true });
    };
    for (let i = 0; ; i++) {
        try { if ((await fetch(`${url}/api/status`)).ok) break; } catch { /* not up yet */ }
        if (i > 200 || child.exitCode !== null) { await stop(); throw new Error(`the server did not start:\n${log.slice(-2000)}`); }
        await new Promise(r => setTimeout(r, 100));
    }
    const call = async (method, route, body) => {
        const res = await fetch(url + route, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
    };
    return { tmp, app, home, url, roots, registry, git, stop, log: () => log,
        get: route => call('GET', route), post: (route, body = {}) => call('POST', route, body),
        plan: name => fs.readFileSync(path.join(roots[name], 'MASTER_PLAN.md'), 'utf8') };
}

module.exports = { liveServer };
