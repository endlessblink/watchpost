import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const vpsApi = require('../../vps/api.js');
const { getDiscoverySnapshot, computeStatus, sshRun } = vpsApi.helpers;

// A stand-in `ssh` on PATH, so nothing here ever reaches a real server.
let dir;
const oldPath = process.env.PATH;
const fakeSsh = script => fs.writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-fake-ssh-'));
    process.env.PATH = `${dir}:${oldPath}`;
});
afterEach(() => {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
});

const REFUSED = 'echo "ssh: connect to host x port 22: Connection refused" >&2; exit 255';

async function post(route, params) {
    const routes = {};
    vpsApi({ get() {}, post: (p, h) => { routes[p] = h; } });
    let body;
    const res = { status() { return res; }, json(o) { body = o; } };
    await routes[route]({ params }, res);
    return body;
}

describe('the VPS tab when ssh does not get through', () => {
    it('says ssh failed instead of showing every service as down', async () => {
        fakeSsh(REFUSED);
        const snapshot = await getDiscoverySnapshot({ force: true });
        expect(snapshot.sshOk).toBe(false);
        expect(snapshot.sshError).toBe('ssh_failed');
        const bot = { id: 'x', dockerContainer: 'x' };
        expect(computeStatus(bot, snapshot.discovery, { ok: true }, snapshot.sshOk).status).toBe('unknown');
    });

    it('survives an ssh that exits before reading the script', async () => {
        fakeSsh('exec 0<&-; echo gone >&2; exit 255');
        // Larger than a pipe buffer, so the write always meets the closed end.
        await expect(sshRun('bash -s', 'x'.repeat(1024 * 1024))).rejects.toThrow('SSH failed: gone');
    });

    it('a command that ran and failed still gives its own exit code', async () => {
        fakeSsh('echo out; exit 3');
        expect(await sshRun('something')).toMatchObject({ code: 3, stdout: 'out\n' });
    });
});

describe('POST /api/vps/restart', () => {
    const restart = () => post('/api/vps/restart/:service', { service: 'some-container' });

    it('is not ok when ssh is down', async () => {
        fakeSsh(REFUSED);
        expect(await restart()).toMatchObject({ ok: false, error: expect.stringContaining('Connection refused') });
    });

    it('is not ok when the restart itself failed', async () => {
        fakeSsh('echo "No such container: some-container" >&2; exit 1');
        expect(await restart()).toMatchObject({ ok: false, code: 1, error: 'No such container: some-container' });
    });

    it('is ok when it worked', async () => {
        fakeSsh('echo some-container');
        expect(await restart()).toMatchObject({ ok: true, output: 'some-container\n' });
    });
});
