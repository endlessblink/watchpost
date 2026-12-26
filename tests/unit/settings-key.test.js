import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const apiPath = require.resolve('../../controlroom/api.js');
const oldHome = process.env.HOME;
let home, file, get, put;

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-settings-'));
    file = path.join(home, '.watchpost', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme: 'dusk', coverApi: { provider: 'kie', apiKey: 'not-a-real-key' } }));
    process.env.HOME = home;
    delete require.cache[apiPath];
    const routes = {};
    const none = () => {};
    require(apiPath)({ get: (r, ...h) => { routes[`GET ${r}`] = h.at(-1); }, put: (r, ...h) => { routes[`PUT ${r}`] = h.at(-1); }, post: none, patch: none, delete: none });
    const call = (route, body) => { let out; routes[route]({ body, query: {} }, { json: o => { out = o; }, status() { return this; } }); return out; };
    get = () => call('GET /api/settings');
    put = body => call('PUT /api/settings', body);
});
afterEach(() => {
    process.env.HOME = oldHome;
    delete require.cache[apiPath];
    fs.rmSync(home, { recursive: true, force: true });
});
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('/api/settings and the saved API key', () => {
    it('says a key is saved, never what it is', () => {
        expect(get()).toEqual({ theme: 'dusk', coverApi: { provider: 'kie', apiKeySet: true } });
    });

    it('settings that were read and sent back keep the key', () => {
        const answer = put({ ...get(), theme: 'light' });
        expect(saved()).toEqual({ theme: 'light', coverApi: { provider: 'kie', apiKey: 'not-a-real-key' } });
        expect(JSON.stringify(answer)).not.toContain('not-a-real-key');
    });

    it('a new key replaces it and null removes it', () => {
        put({ coverApi: { provider: 'kie', apiKey: 'another' } });
        expect(saved().coverApi.apiKey).toBe('another');
        put({ coverApi: { provider: 'kie', apiKey: null } });
        expect(saved().coverApi.apiKey).toBeNull();
        expect(get().coverApi).toEqual({ provider: 'kie', apiKey: null });
    });
});
