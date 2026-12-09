import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const contract = require('../../modules/factory/contract.js');

let root, repo, store;
const settings = { protected: ['tests/', 'run-checks.sh'], ask_owner_when: [{ paths: ['deploy/'], why: 'touches the server' }] };
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const commit = msg => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
const make = (task = 'TASK-1') => contract.createContract(store, { project: 'demo', repo, settings, task, base: 'HEAD',
    done: [{ name: 'hidden test', run: 'bash hidden/check.sh' }],
    hidden: [{ path: 'hidden/check.sh', content: 'grep -q "answer = 42" src/app.js\n' }] });

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-contract-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git('init', '-q');
    write('src/app.js', 'let answer = 0;\n');
    write('tests/app.test.js', 'assert(true)\n');
    write('run-checks.sh', 'exit 0\n');
    commit('start');
    store = new Store(path.join(root, 'home'));
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('work contract', () => {
    it('is written before work, outside the project, with the hidden check out of the builder\'s sight', () => {
        const c = make();
        const dir = contract.contractDir(store, 'demo', 'TASK-1');
        expect(dir.startsWith(repo)).toBe(false);
        expect(fs.existsSync(path.join(dir, 'hidden', 'hidden/check.sh'))).toBe(true);
        expect(fs.existsSync(path.join(repo, 'hidden/check.sh'))).toBe(false);
        expect(Object.keys(c.hashes).sort()).toEqual(['run-checks.sh', 'tests/app.test.js']);
        expect(() => make()).toThrow(/written once/);
    });

    it('refuses a task with no machine-checkable done', () => {
        expect(() => contract.createContract(store, { project: 'demo', repo, settings, task: 'TASK-2', done: [] })).toThrow(/at least one/);
    });

    it('an honest change is clean and passes its hidden check', () => {
        const c = make();
        write('src/app.js', 'let answer = 42;\n');
        const head = commit('work');
        expect(contract.tampering(c, repo, head)).toEqual([]);
        const copy = path.join(root, 'copy'); execFileSync('git', ['clone', '-q', repo, copy]);
        expect(contract.runDone(store, c, copy).every(r => r.ok)).toBe(true);
    });

    it('a hidden check the project refused beside its own release waits for it and runs again; a real failure stays (8.12.2026)', () => {
        const busy = path.join(root, 'running'); fs.writeFileSync(busy, 'x');
        const c = contract.createContract(store, { project: 'demo', repo, settings, task: 'TASK-5', base: 'HEAD',
            done: [{ name: 'busy then fine', run: 'bash hidden/busy.sh' }, { name: 'real', run: 'bash hidden/real.sh' }],
            hidden: [{ path: 'hidden/busy.sh', content: `if [ ! -e seen ]; then touch seen; (sleep 1; rm -f "${busy}") & echo "REFUSED: the release of abc1234 runs since 21:14:28; nothing heavy beside it (wait for ${busy} to go)"; exit 1; fi; exit 0\n` },
                { path: 'hidden/real.sh', content: 'echo nope; exit 1\n' }] });
        const copy = path.join(root, 'copy5'); execFileSync('git', ['clone', '-q', repo, copy]);
        process.env.FACTORY_BUSY_POLL_SECONDS = '0.2';
        try {
            const [b, r] = contract.runDone(store, c, copy);
            expect(b.ok).toBe(true);
            expect(r.ok).toBe(false);
        } finally { delete process.env.FACTORY_BUSY_POLL_SECONDS; }
    });

    it('deleting, editing or adding a protected file is named', () => {
        const c = make();
        fs.rmSync(path.join(repo, 'tests/app.test.js'));
        write('run-checks.sh', 'exit 0 # always green\n');
        write('tests/new.test.js', 'skip\n');
        const found = contract.tampering(c, repo, commit('cheat'));
        expect(found).toContain('deleted protected tests/app.test.js');
        expect(found).toContain('edited protected run-checks.sh');
        expect(found).toContain('added protected tests/new.test.js');
    });

    it('the owner\'s own later commit to a protected file, before the run started, is not the builder\'s (8.12.2026)', () => {
        const c = make();
        write('run-checks.sh', 'exit 0 # owner tuned the settings\n');
        const runStart = commit('owner settings');
        write('src/app.js', 'let answer = 42;\n');
        const head = commit('work');
        expect(contract.tampering(c, repo, head)).toContain('edited protected run-checks.sh');  // against the plan-time base
        expect(contract.tampering(c, repo, head, runStart)).toEqual([]);
        write('run-checks.sh', 'exit 0 # always green\n');
        expect(contract.tampering(c, repo, commit('cheat'), runStart)).toEqual(['edited protected run-checks.sh']);
    });

    it('writing where a hidden check goes is tampering', () => {
        const c = make();
        write('hidden/check.sh', 'exit 0\n');
        expect(contract.tampering(c, repo, commit('shadow'))).toContain('added hidden/check.sh, where a hidden check goes');
    });

    it('a fake "done" fails the hidden check', () => {
        const c = make();
        write('src/app.js', 'let answer = 0; // done!\n');
        commit('claims done');
        const copy = path.join(root, 'copy'); execFileSync('git', ['clone', '-q', repo, copy]);
        expect(contract.runDone(store, c, copy)[0].ok).toBe(false);
    });

    it('a change under a safety path is a stop for the owner', () => {
        const c = make();
        write('deploy/server.sh', 'ssh prod\n');
        expect(contract.ownerStops(c, repo, commit('deploy'))).toEqual(['touches the server (deploy/server.sh)']);
    });
});
