import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import mountBotsRoutes from '../../bots/api.js';

// The registry is private and is not in this repository: a clean checkout has none, the owner's PC does.
const hasRegistry = fs.existsSync(path.join(__dirname, '../../.bot-registry/tools/list_registry.py'));
const registryPath = '/api/bots/registry';

async function ask() {
    const routes = new Map();
    mountBotsRoutes({ get: (route, handler) => routes.set(route, handler) });
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
    expect([...routes.keys()].indexOf(registryPath)).toBeLessThan([...routes.keys()].indexOf('/api/bots/:id'));
    await routes.get(registryPath)({}, res);
    return { res, body: res.json.mock.calls[0][0] };
}

describe('bot registration API', () => {
    afterEach(() => vi.useRealTimers());

    it.runIf(hasRegistry)('serves the authoritative display projection without waiting for runtime discovery', async () => {
        vi.useFakeTimers();
        const { res, body } = await ask();
        expect(res.status).not.toHaveBeenCalled();
        expect(body.entries.length).toBeGreaterThan(0);
        for (const entry of body.entries) {
            expect(Object.keys(entry).sort()).toEqual(['approved', 'gate', 'name', 'status', 'username']);
            expect(entry.approved).toBe(['active', 'verified'].includes(entry.status) && entry.gate === 'passed');
        }
    });

    it.runIf(!hasRegistry)('without a registry it says so, and claims no bot is approved', async () => {
        const { res, body } = await ask();
        expect(res.status).toHaveBeenCalledWith(503);
        expect(body).toEqual({ error: 'Bot registry unavailable; approval status could not be determined.' });
    });
});
