import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const { Inbox, addKey } = require('../../modules/factory/inbox.js');
const { mountInboxRoutes } = require('../../modules/factory/inbox-api.js');
const RELAY = path.resolve('scripts/factory/relay-to-noam.mjs');

let hub, pc, server, base, runnerKey;
beforeEach(async () => {
    hub = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-hub-')); pc = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-pc-'));
    runnerKey = addKey(hub, { name: 'pc', role: 'runner' });
    const app = express(); app.use(express.json()); mountInboxRoutes(app, { home: hub });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); fs.rmSync(hub, { recursive: true, force: true }); fs.rmSync(pc, { recursive: true, force: true }); });
const run = env => new Promise(res => { const c = spawn('node', [RELAY], { env: { ...process.env, ...env } }); let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; }); c.on('close', code => res({ code, out })); });

describe("relay of the factory's lines to Noam", () => {
    it('marks a line told only after the push went through, for hub requests and local shadow lines', async () => {
        const hs = new Store(hub); const ib = new Inbox(hs);
        const r = ib.submit({ agent: 'a', project: 'watchpost', words: 'x' }); ib.claim({ runner: 'pc' }); ib.finish(r.id, 'pc', { status: 'done', result: 'ok' }); hs.close();
        const ps = new Store(pc);
        ps.db.exec("CREATE TABLE shadow_lines (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', line TEXT NOT NULL, at TEXT NOT NULL, told_at TEXT, UNIQUE(kind, project))");
        ps.db.prepare("INSERT INTO shadow_lines(kind,project,line,at) VALUES('daily','','shadow daily line',?)").run(new Date().toISOString()); ps.close();
        const env = { WATCHPOST_FACTORY_URL: base, WATCHPOST_FACTORY_KEY: runnerKey, WATCHPOST_FACTORY_HOME: pc };
        const failed = await run({ ...env, WATCHPOST_FACTORY_NOTIFY: 'cat >/dev/null; exit 1' });
        expect(failed.out).toMatch(/told 0, failed 2/);
        const out = path.join(pc, 'phone.txt');
        const ok = await run({ ...env, WATCHPOST_FACTORY_NOTIFY: `cat >> ${out}; echo >> ${out}` });
        expect(ok.out).toMatch(/told 2, failed 0/);
        expect(fs.readFileSync(out, 'utf8')).toMatch(/✅ watchpost: ok \(REQ-1, from a\)[\s\S]*shadow daily line/);
        expect((await run({ ...env, WATCHPOST_FACTORY_NOTIFY: `cat >> ${out}` })).out).toMatch(/told 0, failed 0/);
    }, 20000);
});
