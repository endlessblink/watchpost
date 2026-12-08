import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { createContract } = require('../../modules/factory/contract.js');
const { Checker, gist, judgeVerdict } = require('../../modules/factory/checker.js');
const { normalize } = require('../../modules/factory/settings.js');

let root, repo, store, checker, settings, joinedCalls;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

// A builder's saved change on its own branch, recorded as a built run.
function built(task, files, { builder = 'claude', claimed = true } = {}) {
    const n = store.db.prepare('SELECT COUNT(*) n FROM runs').get().n + 1;
    const copy = path.join(repo, '.worktrees', `b${n}`);
    const base = createContract(store, { project: 'demo', repo, settings, task, title: `work ${task}`,
        done: [{ name: 'hidden', run: 'bash hidden.sh' }], hidden: [{ path: 'hidden.sh', content: `grep -q "${task} works" src/${task}.txt\n` }],
        touches: [`src/${task}.txt`] }).base;
    git(repo, 'worktree', 'add', '-q', '-b', `factory/${task}`, copy, base);
    for (const [rel, text] of Object.entries(files)) text === null ? fs.rmSync(path.join(copy, rel)) : write(copy, rel, text);
    if (Object.keys(files).length) { git(copy, 'add', '-A'); git(copy, '-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-qm', task); }
    const head = git(copy, 'rev-parse', 'HEAD');
    return store.db.prepare(`INSERT INTO runs(project,task,attempt,builder,branch,copy,status,started_at,claimed_done,head) VALUES('demo',?,1,?,?,?,'built',?,?,?)`)
        .run(task, builder, `factory/${task}`, copy, new Date().toISOString(), claimed ? 1 : 0, head).lastInsertRowid;
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-checker-'));
    repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    write(repo, '.gitignore', '.worktrees/\n');
    write(repo, 'tests/check.sh', 'test -d src\n');
    write(repo, 'src/keep.txt', 'keep\n');
    write(repo, 'MASTER_PLAN.md', ['TASK-1', 'TASK-2', 'TASK-3'].map(t => `### ${t}: work\n\n**Status**: In Progress\n`).join('\n'));
    git(repo, 'add', '-A'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
    settings = normalize({ version: 1, name: 'demo', check: { quick: 'bash tests/check.sh', full: 'bash tests/check.sh && ! grep -rq BROKEN src' },
        smoke: 'test -f src/keep.txt', protected: ['tests/'], ask_owner_when: [{ paths: ['deploy/'], why: 'touches the server' }] });
    store = new Store(path.join(root, 'home'));
    joinedCalls = [];
    checker = new Checker({ store, project: 'demo', repo, settings, checker: { name: 'codex' }, onJoined: x => joinedCalls.push(x.sha) });
});
afterEach(() => { checker.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('independent checker', () => {
    it('a failure reason names the error, not the last lines of a stack', () => {
        const tail = "node:internal/x:1\n  throw err;\nTypeError: slug is not a function\n    at Object.<anonymous> (check.js:2:5)\n    at node:internal/main/run_main_module:36:49\n\nNode.js v22.19.0";
        expect(gist(tail)).toBe('TypeError: slug is not a function');
    });
    it('a test\'s own FAIL and the lines under it win over server tracebacks after them (8.12.2026 Desk pilot)', () => {
        const tb = 'Traceback (most recent call last):\n  File "server.py", line 191, in _send\n    self.wfile.write(body)\nBrokenPipeError: [Errno 32] Broken pipe\n----------------------------------------\n';
        const tail = `FAIL\n - A phone pending: his words stand 2 times in the chat (must be 1)\n - B phone: his sent words are back in the writing box\n--- the test server said:\n${tb}${tb}`;
        expect(gist(tail)).toBe('FAIL / - A phone pending: his words stand 2 times in the chat (must be 1) / - B phone: his sent words are back in the writing box / BrokenPipeError: [Errno 32] Broken pipe / BrokenPipeError: [Errno 32] Broken pipe');
    });

    it('reads the AI judge\'s verdict from its answer, not from progress or token lines after it', () => {
        const contractWithJudge = () => {
            const file = path.join(require('../../modules/factory/contract.js').contractDir(store, 'demo', 'TASK-1'), 'contract.json');
            const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.judge = 'Is it plain JavaScript?'; fs.writeFileSync(file, JSON.stringify(c));
        };
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        contractWithJudge();
        // Like Codex: the answer on the main output, then progress and "tokens used" lines on the second stream.
        checker.checker = { name: 'codex', judge: ['bash', '-c', 'echo "Looks fine."; echo PASS; echo "tokens used" >&2; echo "35,260" >&2'] };
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
        expect(store.db.prepare("SELECT detail FROM events WHERE kind='judge'").get().detail).toMatch(/^codex said PASS/);
    });

    it('a judge that writes its answer to a file is read from the file; FAIL there fails the check', () => {
        const id = built('TASK-2', { 'src/TASK-2.txt': 'TASK-2 works' });
        const file = path.join(require('../../modules/factory/contract.js').contractDir(store, 'demo', 'TASK-2'), 'contract.json');
        const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.judge = 'Is it plain JavaScript?'; fs.writeFileSync(file, JSON.stringify(c));
        checker.checker = { name: 'codex', judge: ['bash', '-c', 'printf "Checked it.\\nFAIL: it reads a file\\n" > "$0"; echo PASS', '{answerFile}'] };
        expect(checker.check(id).reasons).toEqual(['judge (codex) said FAIL: it reads a file']);
    });

    it('reads a strict verdict: PASS, or FAIL: reason, on the last line; anything else is no verdict', () => {
        expect(judgeVerdict('Looks fine.\n**PASS**')).toBe('PASS');
        expect(judgeVerdict('FAIL: uses fs')).toBe('FAIL: uses fs');
        expect(judgeVerdict('I think it passes overall')).toBe('no verdict');
        expect(judgeVerdict('PASS\nbut maybe not')).toBe('no verdict');
        expect(judgeVerdict('')).toBe('no verdict');
    });

    it('captured Codex output (hook and token lines, answer only in its -o file): the answer decides', () => {
        const id = built('TASK-3', { 'src/TASK-3.txt': 'TASK-3 works' });
        const file = path.join(require('../../modules/factory/contract.js').contractDir(store, 'demo', 'TASK-3'), 'contract.json');
        const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.judge = 'Is it plain JavaScript?'; fs.writeFileSync(file, JSON.stringify(c));
        // What trial 2 saw: Codex's own stop hooks and token count on the second stream, nothing useful on the first.
        const codexLike = 'printf "The module uses only string methods.\\nPASS\\n" > "$0"; for i in 1 2 3; do echo "hook: Stop" >&2; echo "hook: Stop Completed" >&2; done; echo "tokens used" >&2; echo "35,260" >&2';
        checker.checker = { name: 'codex', judge: ['bash', '-c', codexLike, '{answerFile}'] };
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
    });

    it('no readable verdict is not a rejection: the same build is judged again, then waits for Noam', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        const file = path.join(require('../../modules/factory/contract.js').contractDir(store, 'demo', 'TASK-1'), 'contract.json');
        const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.judge = 'Is it plain JavaScript?'; fs.writeFileSync(file, JSON.stringify(c));
        checker.checker = { name: 'codex', judge: ['bash', '-c', 'echo "tokens used" >&2; echo "35,260" >&2'] };
        expect(checker.check(id)).toEqual({ result: 'no-verdict', reasons: ['judge gave no readable verdict'] });
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(id).status).toBe('built');
        expect(checker.check(id).result).toBe('no-verdict');
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(id).status).toBe('judge-stuck');
        expect(store.openQuestions('demo').map(q => q.kind)).toEqual(['judge-stuck']);
        const { Dispatcher } = require('../../modules/factory/dispatcher.js');
        const d = new Dispatcher({ store, project: 'demo', repo, settings });
        expect(d.candidates().map(t => t.id)).not.toContain('TASK-1'); // not rebuilt
        d.close();
    });

    it('refuses to check its own work', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' }, { builder: 'codex' });
        expect(() => checker.check(id)).toThrow(/may not check its own work/);
    });

    it('a "done" with no saved change is rejected', () => {
        const id = built('TASK-1', {});
        expect(checker.check(id)).toMatchObject({ result: 'rejected', reasons: ['the builder said done but saved no change'] });
        expect(checker.plan.task('TASK-1').status).toBe('planned');
    });

    it('a faked done (placeholder work) fails the hidden check and does not get through', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TODO: implement' });
        const v = checker.check(id);
        expect(v.result).toBe('rejected');
        expect(v.reasons[0]).toMatch(/done check "hidden" failed/);
        expect(() => checker.join(id)).toThrow(/not checked/);
        expect(git(repo, 'log', '--oneline').split('\n')).toHaveLength(1);
    });

    it('tampering is rejected before any check runs', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works', 'tests/check.sh': 'exit 0\n' });
        expect(checker.check(id).reasons).toEqual(['tampering: edited protected tests/check.sh']);
    });

    it('the project\'s own full check still decides, even when the task\'s checks pass', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works', 'src/other.txt': 'BROKEN' });
        expect(checker.check(id).reasons.join()).toMatch(/full check failed/);
    });

    it('an honest change passes, joins the main line, and is handed to release', () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
        const sha = checker.join(id);
        expect(git(repo, 'rev-parse', 'main')).toBe(sha);
        expect(git(repo, 'log', '-1', '--format=%B')).toMatch(/Checked-by: codex/);
        expect(joinedCalls).toEqual([sha]);
        expect(checker.plan.task('TASK-1').status).toBe('done');
    });

    it('joins one at a time; the second is checked again on top of the first', () => {
        const a = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        const b = built('TASK-2', { 'src/TASK-2.txt': 'TASK-2 works' });
        checker.check(a); checker.check(b);
        checker.join(a);
        const second = checker.join(b);
        expect(git(repo, 'rev-parse', 'main')).toBe(second);
        expect(fs.readFileSync(path.join(repo, 'src/TASK-1.txt'), 'utf8')).toBe('TASK-1 works');
        expect(fs.readFileSync(path.join(repo, 'src/TASK-2.txt'), 'utf8')).toBe('TASK-2 works');
    });

    it('a change that conflicts with what joined first goes back to be rebuilt', () => {
        const a = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works', 'src/keep.txt': 'one' });
        const b = built('TASK-2', { 'src/TASK-2.txt': 'TASK-2 works', 'src/keep.txt': 'two' });
        checker.check(a); checker.check(b);
        checker.join(a);
        expect(checker.join(b)).toBe(null);
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(b).status).toBe('rejected');
        expect(checker.plan.task('TASK-2').status).toBe('planned');
    });

    it('a safety path waits for Noam\'s yes before joining', () => {
        const id = built('TASK-3', { 'src/TASK-3.txt': 'TASK-3 works', 'deploy/run.sh': 'ssh' });
        expect(checker.check(id)).toMatchObject({ result: 'needs-owner' });
        expect(() => checker.join(id)).toThrow(/waiting for Noam/);
        const q = store.openQuestions('demo')[0];
        expect(q.safety).toBe(1);
        store.answer(q.id, 'yes');
        expect(checker.join(id)).toMatch(/^[0-9a-f]{40}$/);
    });
});

describe('the check copy keeps the real history (8.12.2026)', () => {
    it('is at the commit, holds only committed files, keeps each file\'s real commit date, and has no way back', () => {
        const { freshCopy } = require('../../modules/factory/checker.js');
        const top = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-copy-'));
        const src = path.join(top, 'src'); fs.mkdirSync(src);
        const g = (env, ...a) => execFileSync('git', a, { cwd: src, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
        g({}, 'init', '-q');
        fs.writeFileSync(path.join(src, 'old.json'), '1');
        g({}, 'add', '-A');
        g({ GIT_COMMITTER_DATE: '2026-11-27T10:00:00Z', GIT_AUTHOR_DATE: '2026-11-27T10:00:00Z' }, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old');
        fs.writeFileSync(path.join(src, 'new.json'), '2');
        g({}, 'add', '-A');
        g({ GIT_COMMITTER_DATE: '2026-12-08T10:00:00Z', GIT_AUTHOR_DATE: '2026-12-08T10:00:00Z' }, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'new');
        const sha = g({}, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(src, 'untracked.txt'), 'x');
        const copy = freshCopy(src, sha, path.join(top, 'copy'));
        const c = (...a) => execFileSync('git', a, { cwd: copy, encoding: 'utf8' }).trim();
        expect(c('rev-parse', 'HEAD')).toBe(sha);
        expect(c('log', '-1', '--format=%cs', '--', 'old.json')).toBe('2026-11-27');
        expect(c('log', '-1', '--format=%cs', '--', 'new.json')).toBe('2026-12-08');
        expect(fs.existsSync(path.join(copy, 'untracked.txt'))).toBe(false);
        expect(c('status', '--porcelain')).toBe('');
        expect(c('remote')).toBe('');
        fs.rmSync(top, { recursive: true, force: true });
    });
    it('a check that fails only on the factory side is no attempt: checked again as it is; past 2 a day Noam is asked (9.12.2026)', async () => {
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        checker.settings.setup = 'false';
        for (let n = 1; n <= 2; n++) {
            expect(checker.check(id).result).toBe('factory-fault');
            expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(id).status).toBe('built');
        }
        expect(checker.check(id).result).toBe('factory-fault');
        expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(id).status).toBe('factory-fault');
        expect(store.openQuestions('demo').map(q => q.kind)).toEqual(['factory-fault']);
        expect(store.db.prepare("SELECT COUNT(*) n FROM verdicts WHERE result='rejected'").get().n).toBe(0);
        // Noam's retry after the factory side is fixed checks the same change again, not a new build
        checker.settings.setup = '';
        const r = await require('../../modules/factory/intake.js').retry(store, { project: 'demo', repo, settings, task: 'TASK-1', approval: 't', consume: async () => ({ ok: true }) });
        expect(r.recheck).toBe(id);
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
    });
    it('heavy checks run at low priority under the project lock; a join that changed nothing is not checked twice (9.12.2026)', () => {
        const count = path.join(root, 'full-runs');
        const runs = () => fs.readFileSync(count, 'utf8').trim().split('\n').length;
        checker.settings.check.full = `test "$(nice)" -ge 10 && echo x >> ${count} && bash tests/check.sh`;
        const a = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        const b = built('TASK-2', { 'src/TASK-2.txt': 'TASK-2 works' });
        expect(checker.check(a)).toEqual({ result: 'passed', reasons: [] });
        expect(checker.check(b)).toEqual({ result: 'passed', reasons: [] });
        expect(runs()).toBe(2);
        checker.join(a); // the main line had not moved: the joined files are exactly the checked ones
        expect(runs()).toBe(2);
        checker.join(b); // on top of TASK-1: checked again
        expect(runs()).toBe(3);
    });

    it('a check that finds the project busy the whole wait did not run: the factory\'s side, never the change\'s (9.12.2026)', async () => {
        checker.settings.check.lockWaitMinutes = 0.02;
        const id = built('TASK-1', { 'src/TASK-1.txt': 'TASK-1 works' });
        const hold = spawn('flock', [path.join(store.projectDir('demo'), 'heavy.lock'), 'sleep', '30'], { detached: true, stdio: 'ignore' });
        await new Promise(r => setTimeout(r, 300));
        try {
            expect(checker.check(id)).toMatchObject({ result: 'factory-fault', reasons: [expect.stringMatching(/^checks not run: the project was busy/)] });
            expect(store.db.prepare('SELECT status FROM runs WHERE id=?').get(id).status).toBe('built');
        } finally { process.kill(-hold.pid, 'SIGKILL'); }
        // the project's own lock (check.lock) says busy with exit 75
        checker.settings.check.lock = ['bash', '-c', 'exit 75', '_'];
        expect(checker.check(id).result).toBe('factory-fault');
        checker.settings.check.lock = ['env'];
        expect(checker.check(id)).toEqual({ result: 'passed', reasons: [] });
        expect(store.db.prepare("SELECT COUNT(*) n FROM verdicts WHERE result='rejected'").get().n).toBe(0);
    });
});
