import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { checkLease } = require('../../modules/factory/lease.js');
const ledger = require('../../modules/factory/ledger.js');
const backup = require('../../modules/factory/backup.js');
const { Store } = require('../../modules/factory/store.js');
const { releaseAndWatch } = require('../../modules/factory/release.js');
const SCRIPT = path.resolve('scripts/release-watchpost.sh');
const CLI = path.resolve('bin/watchpost-factory');

// Reliability stage 1 (Noam 09.12.2026): one release ledger, a lease check right before the irreversible step,
// one retry owner, nightly backups with a restore drill.
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage1-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const hub = req => async (url, init) => {
    hub.calls.push({ url, auth: init.headers.Authorization });
    const r = req(url);
    if (r instanceof Error) throw r;
    return { ok: r.status < 300, status: r.status, json: async () => r.json };
};
hub.calls = [];
const opts = answer => ({ url: 'https://hub.test/w', key: 'k', fetchImpl: hub(() => answer) });

describe('lease check', () => {
    it('valid only while the request is still being worked on under exactly this lease', async () => {
        expect(await checkLease('REQ-5', 2, opts({ status: 200, json: { id: 'REQ-5', status: 'working', lease: 2 } }))).toMatchObject({ ok: true });
        expect(hub.calls.at(-1)).toEqual({ url: 'https://hub.test/w/api/factory/inbox/REQ-5', auth: 'Bearer k' });
        expect(await checkLease('REQ-5', 2, opts({ status: 200, json: { status: 'working', lease: 3 } }))).toMatchObject({ ok: false, why: expect.stringContaining('stale') });
        expect(await checkLease('REQ-5', 2, opts({ status: 200, json: { status: 'cancelled', lease: 2 } }))).toMatchObject({ ok: false, why: expect.stringContaining('cancelled') });
        expect(await checkLease('REQ-5', 2, opts(new Error('ECONNREFUSED')))).toMatchObject({ ok: false, why: expect.stringContaining('did not answer') });
        expect(await checkLease('REQ-5', 2, opts({ status: 404, json: {} }))).toMatchObject({ ok: false });
        expect(await checkLease('REQ-5', '', opts({ status: 200, json: {} }))).toMatchObject({ ok: false, why: 'no lease for REQ-5' });
        expect(await checkLease('TASK-1', 1, opts({ status: 200, json: {} }))).toMatchObject({ ok: false });
        expect(await checkLease('REQ-5', 1, {})).toMatchObject({ ok: false });
    });

    it('the factory release refuses with a stale lease, before running anything', async () => {
        const store = new Store(path.join(root, 'home'));
        const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'PLAN.md'), '# plan\n');
        execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'add', '-A'], { cwd: repo });
        execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'start'], { cwd: repo });
        const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
        const ran = path.join(root, 'ran');
        const settings = { plan: 'PLAN.md', release: `touch ${ran} #`, rollback: 'true', watch: { command: 'true', minutes: 0.0001, everySeconds: 0.001 } };
        try {
            const r = await releaseAndWatch({ store, project: 'demo', repo, settings, sha, request: 'REQ-9', lease: '1',
                leaseCheck: async () => ({ ok: false, why: 'REQ-9 moved on to lease 2; lease 1 is stale' }) });
            expect(r).toEqual({ result: 'refused', detail: 'lease check: REQ-9 moved on to lease 2; lease 1 is stale' });
            expect(fs.existsSync(ran)).toBe(false);
            const ok = await releaseAndWatch({ store, project: 'demo', repo, settings, sha, request: 'REQ-9', lease: '2', leaseCheck: async () => ({ ok: true }) });
            expect(ok.result).toBe('live');
            expect(ledger.known(store, 'demo', sha)).toMatchObject({ how: 'factory release', who: 'factory', req: 'REQ-9', lease: 2 });
        } finally { store.close(); }
    });
});

describe('release-watchpost.sh and the ledger', () => {
    // The agent path, with every outside step pointed at stand-ins (the real checks, restart and hub are not used).
    const env = extra => ({ ...process.env, FACTORY_HOME: path.join(root, 'home'), WATCHPOST_RELEASE_STATE: path.join(root, 'state'),
        FACTORY_MODE_READER: 'echo {"mode":"shadow"}', WATCHPOST_RELEASE_CHECK: 'true', WATCHPOST_RELEASE_RESTART: `touch ${path.join(root, 'restarted')}`,
        WATCHPOST_RELEASE_HEALTH: 'true', CLAUDECODE: '', FACTORY_WHO: 'test agent',
        // A fixed code tree: without it the script hashed the real working folder before and after its checks, and a
        // parallel test changing files there made it stop with "code changed" instead (12.12.2026, TASK-1843).
        WATCHPOST_TRIAL_TREE: 'echo same', ...extra });
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const rows = () => { const s = new Store(path.join(root, 'home')); try { ledger.ensure(s); return s.db.prepare('SELECT sha, how, who, req, lease FROM release_ledger').all(); } finally { s.close(); } };

    it('a hand release (no request) goes in the ledger as hand', () => {
        const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: env({}) });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(rows()).toEqual([{ sha: head(), how: 'release-watchpost.sh (hand)', who: 'test agent', req: '', lease: null }]);
        expect(fs.readFileSync(path.join(root, 'state', 'released'), 'utf8')).toContain(head());
    });

    it('a release for a request whose lease is no longer valid stops before the restart', () => {
        const stub = path.join(root, 'cli.sh');
        fs.writeFileSync(stub, `#!/bin/bash\nif [ "$1" = lease-ok ]; then echo "$2 moved on"; exit 1; fi\nexec node ${CLI} "$@"\n`);
        fs.chmodSync(stub, 0o755);
        const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: env({ FACTORY_CLI: stub, FACTORY_REQUEST: 'REQ-3', FACTORY_LEASE: '1' }) });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("REQ-3's lease 1 is no longer valid");
        expect(fs.existsSync(path.join(root, 'restarted'))).toBe(false);
        expect(rows()).toEqual([]);
    });

    it('releasing what is already live answers "already live" and runs nothing', () => {
        const stub = path.join(root, 'cli.sh');
        fs.writeFileSync(stub, `#!/bin/bash\nif [ "$1 $2" = "ledger live" ]; then echo ${head()}; exit 0; fi\nexec node ${CLI} "$@"\n`);
        fs.chmodSync(stub, 0o755);
        const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: env({ FACTORY_CLI: stub, WATCHPOST_RELEASE_CHECK: `touch ${path.join(root, 'checked')}` }) });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('already live');
        expect(fs.existsSync(path.join(root, 'checked'))).toBe(false);
        expect(fs.existsSync(path.join(root, 'restarted'))).toBe(false);
    });

    it('the CLI records a release and refuses a short commit id', () => {
        const home = ['--home', path.join(root, 'home')];
        const sha = 'a'.repeat(40);
        expect(JSON.parse(execFileSync('node', [CLI, 'ledger', 'record', 'demo', sha, '--how', 'by hand', ...home], { encoding: 'utf8' }))).toEqual({ recorded: true });
        expect(spawnSync('node', [CLI, 'ledger', 'record', 'demo', 'abc123', '--how', 'x', ...home]).status).not.toBe(0);
    });
});

describe('backup and restore drill', () => {
    it('makes a checked online copy of every factory database, keeps 14 days, and the drill restores it', async () => {
        const home = path.join(root, 'home');
        const s = new Store(home);
        s.event('demo', '', 'something', 'kept');
        require('../../modules/factory/shadow.js').ensure(s);
        s.close();
        fs.mkdirSync(path.join(home, 'desk'));
        fs.copyFileSync(path.join(home, 'factory.sqlite'), path.join(home, 'desk', 'plan-view.sqlite'));
        for (let d = 1; d <= 15; d++) fs.mkdirSync(path.join(home, 'backups', `2026-11-${String(d).padStart(2, '0')}`), { recursive: true });
        const r = await backup.backup({ home, day: '2026-12-09' });
        expect(r).toMatchObject({ ok: true, day: '2026-12-09', files: [expect.objectContaining({ db: 'desk/plan-view.sqlite', ok: true }), expect.objectContaining({ db: 'factory.sqlite', ok: true, check: 'ok' })] });
        const kept = fs.readdirSync(path.join(home, 'backups')).sort();
        expect(kept).toHaveLength(14);
        expect(kept.at(-1)).toBe('2026-12-09');
        expect(kept[0]).toBe('2026-11-03');
        const drill = await backup.restoreDrill({ home });
        expect(drill).toMatchObject({ ok: true, day: '2026-12-09' });
        expect(drill.files.find(f => f.db === 'factory.sqlite')).toMatchObject({ ok: true, missing: [] });
        const st = new Store(home);
        try { expect(st.db.prepare("SELECT kind FROM events WHERE kind IN ('backup','restore-drill') ORDER BY id").all().map(e => e.kind)).toEqual(['backup', 'restore-drill']); } finally { st.close(); }
    });

    it('the commands run as the timers start them (no --home: the factory home from the environment)', () => {
        const home = path.join(root, 'home');
        const st = new Store(home); require('../../modules/factory/shadow.js').ensure(st); st.close();
        const env = { ...process.env, WATCHPOST_FACTORY_HOME: home };
        const b = spawnSync('node', [CLI, 'backup', '--keep', '14'], { encoding: 'utf8', env });
        expect(b.status, b.stderr).toBe(0);
        expect(JSON.parse(b.stdout)).toMatchObject({ ok: true });
        const d = spawnSync('node', [CLI, 'restore-drill'], { encoding: 'utf8', env });
        expect(d.status, d.stderr).toBe(0);
        expect(JSON.parse(d.stdout)).toMatchObject({ ok: true });
    });

    it('a damaged copy is not kept and the backup says so', async () => {
        const home = path.join(root, 'home');
        new Store(home).close();
        fs.writeFileSync(path.join(home, 'broken.sqlite'), 'not a database');
        const r = await backup.backup({ home, day: '2026-12-09' });
        expect(r.ok).toBe(false);
        expect(r.files.find(f => f.db === 'broken.sqlite')).toMatchObject({ ok: false, check: expect.stringContaining('could not copy') });
        expect(r.files.find(f => f.db === 'factory.sqlite')).toMatchObject({ ok: true });
        expect(fs.readdirSync(path.join(home, 'backups', '2026-12-09')).filter(f => !f.endsWith('.sqlite') || f !== 'factory.sqlite')).toEqual([]);
        expect(await backup.restoreDrill({ home: path.join(root, 'empty') })).toMatchObject({ ok: false, why: 'no backup to restore' });
    });
});
