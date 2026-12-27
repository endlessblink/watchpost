// A throwaway Watchpost for the browser tests: a copy of this repo with its own home folder, three small projects and
// a free port. Nothing here reads or writes the real Watchpost (its projects.json, .env, databases, keys).
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);

// Playwright is not a dependency of Watchpost: it is found where it is installed for the machine.
export function findPlaywright() {
    const places = [() => 'playwright', () => process.env.WATCHPOST_PLAYWRIGHT,
        () => path.join(os.homedir(), '.npm-global/lib/node_modules/playwright'),
        () => path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright')];
    for (const place of places) {
        try { return require(place()); } catch { /* try the next place */ }
    }
    return null;
}

const plan = (rows) => `# Plan\n\n| ID | Title | Priority | Status |\n|----|-------|----------|--------|\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}\n`;

export const PROJECTS = {
    alpha: plan([['TASK-1', 'Alpha first task', 'P1', 'IN PROGRESS'], ['TASK-2', 'Alpha second task', 'P2', 'PLANNED'], ['TASK-3', 'Alpha finished task', 'P2', 'DONE']]),
    beta: plan([['TASK-1', 'Beta only task', 'P1', 'PLANNED']]),
    old: plan([['TASK-1', 'Old task', 'P2', 'DONE']]),
};

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

// `extra`: more registry entries, for example a project whose task tool is not on this machine (the hub's case).
export async function startWatchpost({ extra = [] } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-browser-'));
    const home = path.join(dir, 'home');
    const app = path.join(home, '.watchpost'); // where Watchpost is installed: controlroom/api.js reads it from there
    fs.mkdirSync(home, { recursive: true });
    const skip = new Set(['node_modules', '.git', '.env', 'local', 'data', 'logs', '.worktrees', '.watchpost', 'projects.json']);
    fs.cpSync(REPO, app, { recursive: true, filter: src => {
        const rel = path.relative(REPO, src);
        return !skip.has(rel) && !/^docs\/.*\.(png|jpe?g|gif|webp|mp4)$/i.test(rel.split(path.sep).join('/'));
    } });
    fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(app, 'node_modules'));

    const projects = Object.entries(PROJECTS).map(([name, text]) => {
        const root = path.join(dir, 'projects', name);
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'MASTER_PLAN.md'), text);
        return { name, root, masterPlan: path.join(root, 'MASTER_PLAN.md'), modules: [], addedAt: '2026-12-01', ...(name === 'old' ? { archived: true } : {}) };
    });
    fs.writeFileSync(path.join(app, 'projects.json'), JSON.stringify({ projects: [...projects, ...extra] }, null, 2));
    fs.mkdirSync(path.join(app, 'local'));
    fs.writeFileSync(path.join(app, 'local/config.json'), JSON.stringify({ projectAutoScan: false }));

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let log = '';
    // A clean environment: a WATCHPOST_* or MASTER_PLAN_PATH setting of the machine must not lead back to the real one.
    const server = spawn(process.execPath, ['server.js'], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, HOME: home, PORT: String(port), NODE_ENV: 'test',
        MASTER_PLAN_PATH: projects[0].masterPlan, WATCHPOST_FACTORY_INBOX_WATCH: '0', WATCHPOST_FACTORY_HOME: path.join(home, 'factory'),
    } });
    for (const s of [server.stdout, server.stderr]) s.on('data', d => { log = (log + d).slice(-20000); });
    const exited = new Promise(resolve => server.once('exit', resolve));
    const stop = async () => {
        if (server.exitCode === null && server.signalCode === null) {
            server.kill('SIGTERM');
            const late = setTimeout(() => server.kill('SIGKILL'), 3000);
            await exited;
            clearTimeout(late);
        }
        fs.rmSync(dir, { recursive: true, force: true });
    };
    for (let i = 0; ; i++) {
        try { if ((await fetch(base + '/api/status', { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* not up yet */ }
        if (i > 100 || server.exitCode !== null) { await stop(); throw new Error('Watchpost did not start:\n' + log); }
        await new Promise(r => setTimeout(r, 200));
    }
    return { base, dir, app, home, stop, log: () => log };
}
