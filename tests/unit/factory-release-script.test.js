// The Watchpost release script's undo, with other work saved on top of the bad release (found in the live stage 5
// proof, 11.11.2026: another agent saved to main 30 s after the bad release and the undo refused, leaving it live).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const script = path.resolve(__dirname, '../../scripts/factory/watchpost-release.sh');
let root, server, port;
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const save = (file, text, msg) => { fs.writeFileSync(path.join(root, file), text); git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
const rel = async (...args) => {
    const env = { ...process.env, WATCHPOST_LIVE_DIR: root, WATCHPOST_LIVE_PORT: String(port), WATCHPOST_LIVE_RESTART: 'true', WATCHPOST_RELEASE_STATE: path.join(root, '.release-state'), FACTORY_HOME: path.join(root, '.git', 'factory-home') };
    try { const r = await run('bash', [script, ...args], { env }); return { exit: 0, out: r.stdout + r.stderr }; }
    catch (e) { return { exit: e.code, out: `${e.stdout}${e.stderr}` }; }
};

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-release-script-'));
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t');
    save('server.js', 'line 1\nline 2\n', 'base');
    server = http.createServer((req, res) => res.end(req.url === '/api/status' ? '{"running":true}' : '{}'));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
});
afterEach(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('watchpost-release.sh rollback', () => {
    it('undoes only the released change when unrelated work was saved on top of it', async () => {
        const base = git('rev-parse', 'HEAD');
        const bad = save('server.js', 'line 1\nBROKEN\n', 'bad change');
        expect((await rel('release', bad)).exit).toBe(0);
        const other = save('other.js', 'someone else\n', 'other agent saves on top');
        const r = await rel('rollback');
        expect(r.exit, r.out).toBe(0);
        expect(r.out).toMatch(/undoing only the released change/);
        expect(fs.readFileSync(path.join(root, 'server.js'), 'utf8')).toBe('line 1\nline 2\n');
        expect(fs.readFileSync(path.join(root, 'other.js'), 'utf8')).toBe('someone else\n');
        expect(git('rev-parse', 'HEAD^')).toBe(other);
        expect(git('log', '-1', '--format=%s')).toMatch(/^Revert "bad change"/);
        const log = fs.readFileSync(path.join(root, '.git/factory-releases'), 'utf8');
        expect(log).toMatch(new RegExp(`^${base} ${bad} .* undone$`, 'm'));
        expect(log).toMatch(new RegExp(`^${bad} ${git('rev-parse', 'HEAD')} .* undo$`, 'm'));
    });

    it('changes nothing and asks a person when the undo clashes with the newer work', async () => {
        const bad = save('server.js', 'line 1\nBROKEN\n', 'bad change');
        await rel('release', bad);
        const other = save('server.js', 'line 1\nBROKEN and edited\n', 'other agent edits the same line');
        const r = await rel('rollback');
        expect(r.exit).toBe(5);
        expect(r.out).toMatch(/clashes with newer changes.*a person must decide/);
        expect(git('rev-parse', 'HEAD')).toBe(other);
        expect(git('status', '--porcelain')).toBe('');
        expect(fs.readFileSync(path.join(root, '.git/factory-releases'), 'utf8')).toMatch(/ released$/m);
    });

    it('still undoes a release with nothing on top', async () => {
        const bad = save('server.js', 'line 1\nBROKEN\n', 'bad change');
        await rel('release', bad);
        const r = await rel('rollback');
        expect(r.exit, r.out).toBe(0);
        expect(r.out).not.toMatch(/newer changes/);
        expect(fs.readFileSync(path.join(root, 'server.js'), 'utf8')).toBe('line 1\nline 2\n');
    });
});
