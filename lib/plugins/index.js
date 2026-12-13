'use strict';
// Watchpost plugins: small, optional add-ons that live in plugins/<name>/plugin.js.
// A plugin is { name, version, mount(router, ctx), mountRoot?(router, ctx), health?(ctx) }. Each one gets its own router at
// /api/plugins/<name>, its own data folder and its own log tag. Plugins are off until turned on in
// ~/.config/watchpost/plugins.json ({ "<name>": { "enabled": true, ...options } }).
// A plugin that fails to load or throws in a request is contained: Watchpost keeps running.
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

function configPath(env = process.env) {
    return env.WATCHPOST_PLUGINS_CONFIG || path.join(os.homedir(), '.config', 'watchpost', 'plugins.json');
}

function readConfig(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function dataDirFor(name, env = process.env) {
    const base = env.WATCHPOST_PLUGINS_DATA || path.join(os.homedir(), '.local', 'share', 'watchpost', 'plugins');
    return path.join(base, name);
}

// Load every plugins/<name>/plugin.js that is turned on, and mount GET /api/plugins.
function loadPlugins(app, { dir = path.resolve(__dirname, '../../plugins'), services = {}, env = process.env, log = console } = {}) {
    const config = readConfig(configPath(env));
    const registry = [];
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => NAME.test(n) && fs.existsSync(path.join(dir, n, 'plugin.js'))).sort(); } catch { names = []; }

    for (const name of names) {
        const options = config[name] || {};
        const entry = { name, version: null, state: options.enabled ? 'loading' : 'off', error: null };
        registry.push(entry);
        if (!options.enabled) continue;
        const tag = `[plugin:${name}]`;
        const plog = { info: (...a) => log.log(tag, ...a), warn: (...a) => log.warn(tag, ...a), error: (...a) => log.error(tag, ...a) };
        try {
            const plugin = require(path.join(dir, name, 'plugin.js'));
            if (!plugin || plugin.name !== name || typeof plugin.mount !== 'function') throw new Error('plugin.js must export { name: "' + name + '", mount(router, ctx) }');
            entry.version = plugin.version || null;
            const dataDir = dataDirFor(name, env);
            fs.mkdirSync(dataDir, { recursive: true });
            const ctx = Object.freeze({ name, options, dataDir, log: plog, ...services });
            const router = express.Router();
            router.use(express.json({ limit: '64kb' }));
            plugin.mount(router, ctx);
            // Errors inside a plugin stay inside it.
            router.use((err, _req, res, _next) => {
                plog.error(err && err.stack || err);
                entry.lastError = String(err && err.message || err).slice(0, 300);
                if (!res.headersSent) res.status(500).json({ error: 'plugin error', plugin: name });
            });
            app.use(`/api/plugins/${name}`, router);
            // Optional routes at fixed top-level paths (an outside app's contract). Core routes registered
            // earlier always win a clash; the plugin's error handler applies here too.
            if (typeof plugin.mountRoot === 'function') {
                const root = express.Router();
                root.use(express.json({ limit: '64kb' }));
                plugin.mountRoot(root, ctx);
                root.use((err, _req, res, next) => {
                    if (!err) return next();
                    plog.error(err && err.stack || err);
                    entry.lastError = String(err && err.message || err).slice(0, 300);
                    if (!res.headersSent) res.status(500).json({ error: 'plugin error', plugin: name });
                });
                app.use(root);
            }
            entry.health = typeof plugin.health === 'function' ? () => plugin.health(ctx) : null;
            entry.state = 'on';
            plog.info(`on (v${entry.version || '?'})`);
        } catch (err) {
            entry.state = 'failed';
            entry.error = String(err && err.message || err).slice(0, 300);
            plog.error('failed to load:', entry.error);
        }
    }

    app.get('/api/plugins', async (_req, res) => {
        const out = [];
        for (const e of registry) {
            let health = null;
            if (e.state === 'on' && e.health) { try { health = await e.health(); } catch (err) { health = { ok: false, error: String(err.message || err) }; } }
            out.push({ name: e.name, version: e.version, state: e.state, error: e.error, lastError: e.lastError || null, health });
        }
        res.set('Cache-Control', 'no-store').json({ plugins: out, config: configPath(env) });
    });
    return registry;
}

module.exports = { loadPlugins, readConfig, configPath, dataDirFor };
