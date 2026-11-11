'use strict';
// AI Work Factory, stage 8: the install kit. One command adds the factory to a project: it looks at what kind of
// project it is, drafts `.watchpost/factory.json` with what it can tell for sure, makes git ignore private copies,
// makes sure there is a plan file, and runs the factory check so the owner sees exactly what is left.
// It never guesses a release: going live by itself is the project owner's decision.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { SETTINGS, inspect } = require('./settings');

const exists = (dir, f) => fs.existsSync(path.join(dir, f));
const readJson = (dir, f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };

function detect(dir) {
    const found = { kind: 'unknown', setup: null, quick: null, full: null, smoke: null, tests: [], notes: [] };
    const tracked = (spawnSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout || '').split('\n');
    found.tests = [...new Set(tracked.map(f => f.match(/^((?:[^/]+\/)*?(?:tests?|__tests__|spec))\//)?.[1]).filter(Boolean))].slice(0, 5).map(d => `${d}/`);
    const pkg = readJson(dir, 'package.json');
    if (pkg) {
        found.kind = 'node';
        const pm = exists(dir, 'pnpm-lock.yaml') ? 'pnpm' : exists(dir, 'yarn.lock') ? 'yarn' : 'npm';
        found.setup = pm === 'npm' ? (exists(dir, 'package-lock.json') ? 'npm ci' : 'npm install') : `${pm} install --frozen-lockfile`;
        const s = pkg.scripts || {};
        const runner = pm === 'npm' ? 'npm run' : pm;
        if (s.test && !/no test specified/.test(s.test)) { found.full = `${runner} test`; found.quick = s['test:unit'] ? `${runner} test:unit` : `${runner} test`; }
        if (s.build) found.smoke = `${runner} build`;
        else if (pkg.main || s.start) found.notes.push('Smoke: say how to start it and prove it answers (for example a script that starts it and calls one page).');
        return found;
    }
    if (exists(dir, 'pyproject.toml') || exists(dir, 'requirements.txt') || exists(dir, 'setup.py')) {
        found.kind = 'python';
        found.setup = exists(dir, 'requirements.txt') ? 'python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt' : 'python3 -m venv .venv && .venv/bin/pip install -q -e .';
        if (found.tests.length || tracked.some(f => /(^|\/)test_[^/]+\.py$/.test(f))) {
            const pytest = tracked.some(f => /conftest\.py$/.test(f)) || /pytest/.test(fs.readFileSync(path.join(dir, exists(dir, 'pyproject.toml') ? 'pyproject.toml' : exists(dir, 'requirements.txt') ? 'requirements.txt' : 'setup.py'), 'utf8'));
            found.full = pytest ? '.venv/bin/python -m pytest -q' : 'python3 -m unittest discover -q';
            found.quick = pytest ? '.venv/bin/python -m pytest -q -x --maxfail=1' : found.full;
        }
        found.notes.push('Smoke: say how to start it and prove it answers.');
        return found;
    }
    if (exists(dir, 'Cargo.toml')) { Object.assign(found, { kind: 'rust', setup: 'cargo fetch', quick: 'cargo check', full: 'cargo test', smoke: 'cargo build' }); return found; }
    if (exists(dir, 'go.mod')) { Object.assign(found, { kind: 'go', setup: 'go mod download', quick: 'go vet ./...', full: 'go test ./...', smoke: 'go build ./...' }); return found; }
    found.notes.push('Unknown project kind: write the setup and test commands by hand.');
    return found;
}

// Returns { wrote: [...], result: <factory check> }. Never overwrites an existing settings file.
function init(dir, { name } = {}) {
    dir = path.resolve(dir);
    const wrote = [];
    if (spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir }).status !== 0) throw new Error('Not a git project.');
    const file = path.join(dir, SETTINGS);
    const found = detect(dir);
    if (!fs.existsSync(file)) {
        const id = (name || path.basename(dir)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
        const settings = { version: 1, name: id, plan: exists(dir, 'MASTER_PLAN.md') ? 'MASTER_PLAN.md' : exists(dir, 'docs/MASTER_PLAN.md') ? 'docs/MASTER_PLAN.md' : 'MASTER_PLAN.md' };
        if (found.setup) settings.setup = found.setup;
        if (found.quick || found.full) settings.check = { ...(found.quick ? { quick: found.quick } : {}), ...(found.full ? { full: found.full } : {}) };
        if (found.smoke) settings.smoke = found.smoke;
        settings.protected = [...found.tests, SETTINGS];
        settings.limits = { builders: 3, minutesPerTask: 60, stallMinutes: 15, spendPerTaskUsd: 5, spendPerDayUsd: 25, attempts: 3 };
        settings.ask_owner_when = [];
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
        wrote.push(SETTINGS);
        const planFile = path.join(dir, settings.plan);
        if (!fs.existsSync(planFile)) {
            fs.writeFileSync(planFile, `# ${id} — MASTER_PLAN\n\nThe one task list of this project. The AI Work Factory reads and writes tasks here.\n\n## Tasks\n`);
            wrote.push(settings.plan);
        }
    }
    // Private copies must never show up as changes; the settings file must be saved with the project.
    const gi = path.join(dir, '.gitignore');
    let text = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    const add = [];
    if (spawnSync('git', ['check-ignore', '-q', '.worktrees/x'], { cwd: dir }).status !== 0) add.push('.worktrees/');
    if (spawnSync('git', ['check-ignore', '-q', SETTINGS], { cwd: dir }).status === 0) {
        text = text.replace(/^\.watchpost\/?$/m, '.watchpost/*');
        add.push(`!${SETTINGS}`);
    }
    if (add.length || text !== (fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '')) {
        fs.writeFileSync(gi, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${add.length ? '# AI Work Factory\n' + add.join('\n') + '\n' : ''}`);
        wrote.push('.gitignore');
    }
    return { kind: found.kind, notes: found.notes, wrote, result: inspect(dir) };
}

module.exports = { init, detect };
