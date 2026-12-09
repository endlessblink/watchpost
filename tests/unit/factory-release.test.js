import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { buildManagerEntry, releaseAndWatch } = require('../../modules/factory/release.js');
const { BuildManager } = require('../../modules/build-manager.js');
const { normalize } = require('../../modules/factory/settings.js');

let root, repo, store;
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const commit = msg => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
// "Live" is a file outside the project: release copies app.txt there, health reads it, rollback restores the old one.
const settings = () => normalize({ version: 1, name: 'demo', setup: 'true', check: { quick: 'true', full: 'true' }, smoke: 'true',
    release: `bash -c 'cp "$LIVE" "$LIVE.prev" 2>/dev/null; git show "$0":app.txt > "$LIVE"'`,
    rollback: `bash -c 'mv "$LIVE.prev" "$LIVE"'`,
    watch: { command: 'grep -q healthy "$LIVE"', minutes: 0.05, everySeconds: 1 } });

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-release-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    process.env.LIVE = path.join(root, 'live.txt');
    git('init', '-q');
    write('MASTER_PLAN.md', '### TASK-1: good work\n\n**Status**: Review\n\n### TASK-2: bad work\n\n**Status**: Review\n');
    write('app.txt', 'healthy v1\n');
    commit('v1');
    store = new Store(path.join(root, 'home'));
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('build manager entry from the settings file', () => {
    it('is accepted by the build manager as a release project', () => {
        const entry = buildManagerEntry(settings(), repo);
        expect(entry).toMatchObject({ id: 'demo', mode: 'release' });
        expect(entry.deploy[0].argv.slice(-2)).toEqual(['release', fs.realpathSync(repo)]);
        const stateDir = path.join(root, 'bm');
        fs.mkdirSync(stateDir);
        fs.writeFileSync(path.join(stateDir, 'projects.json'), JSON.stringify({ projects: [entry] }));
        const bm = new BuildManager({ stateDir, notifier: ['false'] });
        expect(bm.projects.get('demo').mode).toBe('release');
        bm.close();
    });

    it('a project without release becomes a trial entry that can never release', () => {
        const { release, rollback, watch, ...rest } = settings();
        const entry = buildManagerEntry(normalize(rest), repo);
        expect(entry.mode).toBe('sandbox');
        expect(entry.deploy).toBeUndefined();
    });
});

describe('release, watch, undo', () => {
    it('a healthy release stays live and finishes its tasks', async () => {
        write('app.txt', 'healthy v2\n');
        const sha = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'v2\n\nBuilt: TASK-1'], { cwd: repo }) && git('rev-parse', 'HEAD');
        const r = await releaseAndWatch({ store, project: 'demo', repo, settings: settings(), sha });
        expect(r.result).toBe('live');
        expect(fs.readFileSync(process.env.LIVE, 'utf8')).toBe('healthy v2\n');
        expect(fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8')).toMatch(/~~TASK-1~~: good work \(✅ DONE\)/);
    });

    it('an unhealthy release is undone by itself, its task reopened, and a lesson task added', async () => {
        fs.writeFileSync(process.env.LIVE, 'healthy v1\n');
        write('app.txt', 'broken v2\n');
        git('add', '-A'); execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v2\n\nBuilt: TASK-2'], { cwd: repo });
        const sha = git('rev-parse', 'HEAD');
        const r = await releaseAndWatch({ store, project: 'demo', repo, settings: settings(), sha });
        expect(r.result).toBe('undone');
        expect(fs.readFileSync(process.env.LIVE, 'utf8')).toBe('healthy v1\n');
        const plan = fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8');
        expect(plan).toMatch(/### TASK-2: bad work\n/);
        expect(plan).toMatch(/### TASK-3: Add a check that catches what broke release/);
        expect(store.openQuestions('demo')[0].question).toMatch(/undone by itself/);
        expect(store.db.prepare('SELECT result FROM releases').get().result).toBe('undone');
    });

    it('a second undone release is told on the board even while the first notice is still unread', async () => {
        // Found in the live stage 5 proof (11.11.2026): the second undo was swallowed by the first open notice.
        const undoneOnce = async n => {
            fs.writeFileSync(process.env.LIVE, 'healthy v1\n');
            write('app.txt', `broken v${n}\n`);
            git('add', '-A'); execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `v${n}`], { cwd: repo });
            const sha = git('rev-parse', 'HEAD');
            expect((await releaseAndWatch({ store, project: 'demo', repo, settings: settings(), sha })).result).toBe('undone');
            return sha;
        };
        const a = await undoneOnce(2), b = await undoneOnce(3);
        const told = store.openQuestions('demo').map(q => q.question);
        expect(told).toHaveLength(2);
        expect(told.some(q => q.includes(a.slice(0, 8)))).toBe(true);
        expect(told.some(q => q.includes(b.slice(0, 8)))).toBe(true);
    });

    it('a second release of the same project at once is told "busy"', async () => {
        fs.writeFileSync(path.join(store.projectDir('demo'), 'release.lock'), '');
        const r = await releaseAndWatch({ store, project: 'demo', repo, settings: settings(), sha: git('rev-parse', 'HEAD') });
        expect(r.result).toBe('busy');
    });

    it('a failing release step runs the undo and reports', async () => {
        const s = { ...settings(), release: "bash -c 'exit 9'" };
        const r = await releaseAndWatch({ store, project: 'demo', repo, settings: s, sha: git('rev-parse', 'HEAD') });
        expect(r.result).toBe('failed');
        expect(r.detail).toMatch(/release step failed \(exit 9\)/);
        // a stop always leaves a question for the hub (9.12.2026)
        expect(store.openQuestions('demo').map(q => [q.kind.split(':')[0], q.safety])).toEqual([['release-failed', 1]]);
    });
});
