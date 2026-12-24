// 24.12.2026 (Noam's card: only the tool that needs a key gets it): the factory key left every session's environment; the
// command reads it from the private key file when it runs. A key given with --key or in the environment still goes first.
import { execFile } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let home, server, url, seen;
beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-key-'));
    fs.mkdirSync(path.join(home, '.config/watchpost'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/watchpost/factory-keys.env'), 'WATCHPOST_FACTORY_KEY_CODEX=other\nWATCHPOST_FACTORY_KEY_CLAUDE_CODE=from-the-file\n');
    seen = [];
    server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.setHeader('Content-Type', 'application/json'); res.end('{"id":"REQ-1"}'); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });
const send = (env = {}, ...more) => new Promise(done => execFile(process.execPath, [path.resolve('bin/watchpost-factory'), 'send', 'p', 'words', '--url', url, ...more],
    { env: { PATH: process.env.PATH, HOME: home, ...env } }, (err, out, said) => done({ code: err ? err.code : 0, out, said })));

it('reads the key from its file when no session carries it', async () => {
    const r = await send();
    expect(r.said).toBe('');
    expect(seen).toEqual(['Bearer from-the-file']);
});
it('a given key goes first', async () => {
    await send({ WATCHPOST_FACTORY_KEY: 'from-env' });
    await send({}, '--key', 'given');
    expect(seen).toEqual(['Bearer from-env', 'Bearer given']);
});
it('says what is missing when there is no key anywhere', async () => {
    fs.rmSync(path.join(home, '.config'), { recursive: true });
    const r = await send();
    expect(r.code).not.toBe(0);
    expect(r.said).toMatch(/a key is needed/);
    expect(seen).toEqual([]);
});
