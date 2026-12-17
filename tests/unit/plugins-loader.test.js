import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { loadPlugins } = require('../../lib/plugins/index.js');
const quiet = { log() {}, warn() {}, error() {} };

let root, dir, env, server, base;
const plugin = (name, body) => { fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'plugin.js'), body); };
async function start(config) {
    fs.writeFileSync(env.WATCHPOST_PLUGINS_CONFIG, JSON.stringify(config));
    const app = express();
    const registry = loadPlugins(app, { dir, env, log: quiet, services: { hello: () => 'hi' } });
    app.get('/still-alive', (_q, r) => r.json({ ok: true }));
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    return registry;
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-plugins-'));
    dir = path.join(root, 'plugins');
    env = { WATCHPOST_PLUGINS_CONFIG: path.join(root, 'plugins.json'), WATCHPOST_PLUGINS_DATA: path.join(root, 'data') };
    plugin('good', `module.exports = { name: 'good', version: '1.2.3', mount(router, ctx) {
        router.get('/ping', (_q, r) => r.json({ pong: ctx.hello(), dataDir: ctx.dataDir, opt: ctx.options.x || null }));
        router.get('/boom', () => { throw new Error('kaboom'); });
    }, health: () => ({ ok: true }) };`);
    plugin('broken', `throw new Error('cannot load');`);
    fs.mkdirSync(path.join(dir, 'not-a-plugin'));
});
afterEach(() => { server?.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe('plugin loader', () => {
    it('keeps every plugin off until it is turned on', async () => {
        await start({});
        expect((await fetch(`${base}/api/plugins/good/ping`)).status).toBe(404);
        const list = await (await fetch(`${base}/api/plugins`)).json();
        expect(list.plugins.map(p => [p.name, p.state])).toEqual([['broken', 'off'], ['good', 'off']]);
    });

    it('mounts a turned-on plugin with its services, options and own data folder', async () => {
        await start({ good: { enabled: true, x: 7 } });
        const body = await (await fetch(`${base}/api/plugins/good/ping`)).json();
        expect(body.pong).toBe('hi');
        expect(body.opt).toBe(7);
        expect(fs.existsSync(body.dataDir)).toBe(true);
        const list = await (await fetch(`${base}/api/plugins`)).json();
        expect(list.plugins.find(p => p.name === 'good')).toMatchObject({ state: 'on', version: '1.2.3', health: { ok: true } });
    });

    it('a plugin that fails to load is marked failed and Watchpost keeps running', async () => {
        await start({ broken: { enabled: true }, good: { enabled: true } });
        const list = await (await fetch(`${base}/api/plugins`)).json();
        expect(list.plugins.find(p => p.name === 'broken')).toMatchObject({ state: 'failed', error: 'cannot load' });
        expect((await fetch(`${base}/still-alive`)).status).toBe(200);
        expect((await fetch(`${base}/api/plugins/good/ping`)).status).toBe(200);
    });

    it('an error inside a plugin route stays inside the plugin', async () => {
        await start({ good: { enabled: true } });
        const r = await fetch(`${base}/api/plugins/good/boom`);
        expect(r.status).toBe(500);
        expect(await r.json()).toEqual({ error: 'plugin error', plugin: 'good' });
        expect((await fetch(`${base}/still-alive`)).status).toBe(200);
        const list = await (await fetch(`${base}/api/plugins`)).json();
        expect(list.plugins.find(p => p.name === 'good').lastError).toBe('kaboom');
    });
});
