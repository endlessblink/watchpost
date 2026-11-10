import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import buildManagerApi from '../../modules/build-manager-api.js';

const { mountBuildManagerRoutes } = buildManagerApi;

describe('build manager HTTP boundary', () => {
    let server;
    let base;
    let manager;

    beforeEach(async () => {
        manager = {
            status: vi.fn(() => ({ mode: 'sandbox', projects: [], jobs: [] })),
            submit: vi.fn(input => ({ id: 7, status: 'queued', ...input })),
            inbox: vi.fn((terminal, options) => { if (terminal !== 'terminal-1234567890') throw new Error('A valid terminal is required'); return [{ id: 1, message: 'm', ack: options.ack }]; })
        };
        const app = express();
        app.use(express.json());
        mountBuildManagerRoutes(app, manager);
        await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    const input = { project: 'desk-sandbox', sha: 'a'.repeat(40), terminal: 'terminal-123' };

    function submit(body = input, headers = {}) {
        return fetch(`${base}/api/builds`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body)
        });
    }

    it('returns the persisted manager status without caching', async () => {
        const res = await fetch(`${base}/api/builds`);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ mode: 'sandbox', projects: [], jobs: [] });
    });

    it('accepts exact submission data and returns the job', async () => {
        const res = await submit(input, { Origin: base, 'Sec-Fetch-Site': 'same-origin' });
        expect(res.status).toBe(202);
        expect(manager.submit).toHaveBeenCalledExactlyOnceWith(input);
        expect(await res.json()).toMatchObject({ id: 7, sha: input.sha });
    });

    it('accepts local CLI requests without browser origin headers', async () => {
        expect((await submit()).status).toBe(202);
    });

    it.each([
        { Origin: 'https://attacker.invalid' },
        { Origin: 'null' },
        { Origin: 'not-a-url' },
        { Origin: 'file://127.0.0.1' },
        { 'Sec-Fetch-Site': 'cross-site' }
    ])('rejects unsafe browser provenance %j before submitting', async headers => {
        expect((await submit(input, headers)).status).toBe(400);
        expect(manager.submit).not.toHaveBeenCalled();
    });

    it('rejects same-site requests with a different origin host', async () => {
        expect((await submit(input, { Origin: 'http://localhost:6010', 'Sec-Fetch-Site': 'same-site' })).status).toBe(400);
        expect(manager.submit).not.toHaveBeenCalled();
    });

    it('rejects a matching origin and Host on an unrecognized DNS name', async () => {
        expect((await submit(input, { Host: 'attacker.invalid', Origin: 'http://attacker.invalid' })).status).toBe(400);
        expect(manager.submit).not.toHaveBeenCalled();
    });

    it('rejects missing JSON content type before submitting', async () => {
        const res = await fetch(`${base}/api/builds`, { method: 'POST', body: JSON.stringify(input) });
        expect(res.status).toBe(400);
        expect(manager.submit).not.toHaveBeenCalled();
    });

    it.each([null, [], 'text', { ...input, command: 'echo unexpected' }, { ...input, path: '/tmp/untrusted' }])(
        'rejects nonobject or unrecognized submission fields %j', async body => {
            expect((await submit(body)).status).toBe(400);
            expect(manager.submit).not.toHaveBeenCalled();
        }
    );

    it('returns manager validation failures as bad requests', async () => {
        manager.submit.mockImplementation(() => { throw new Error('Unknown project'); });
        const res = await submit();
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Unknown project' });
    });

    it('lets a terminal read and acknowledge its own messages, and refuses a bad terminal name', async () => {
        const read = await fetch(`${base}/api/builds/inbox?terminal=terminal-1234567890`);
        expect(await read.json()).toEqual({ messages: [{ id: 1, message: 'm', ack: false }] });
        const acked = await (await fetch(`${base}/api/builds/inbox?terminal=terminal-1234567890&ack=1`)).json();
        expect(acked.messages[0].ack).toBe(true);
        expect((await fetch(`${base}/api/builds/inbox?terminal=x`)).status).toBe(400);
    });

    it('serves the sandbox status page from its fixed location', async () => {
        const res = await fetch(`${base}/builds`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        const page = await res.text();
        for (const column of ['Stuck', 'Being built', 'Testing', 'Live today']) expect(page).toContain(`'${column}'`);
        expect(page).toContain('/api/builds/view');
        expect(page).toContain('textContent');
        expect(page).not.toContain('innerHTML');
    });

    it('starts a failed change again from the page and says so when the manager refuses', async () => {
        manager.retry = vi.fn(id => { if (id !== 7) throw new Error('Only the newest attempt of the current revision and policy can be retried'); return { id: 8, status: 'pending' }; });
        const ok = await fetch(`${base}/api/builds/7/retry`, { method: 'POST' });
        expect(ok.status).toBe(202);
        expect(await ok.json()).toEqual({ id: 8, status: 'pending' });
        const refused = await fetch(`${base}/api/builds/6/retry`, { method: 'POST' });
        expect(refused.status).toBe(409);
        expect((await refused.json()).error).toMatch(/newest attempt/);
        expect((await fetch(`${base}/api/builds/x1/retry`, { method: 'POST' })).status).toBe(400);
        expect(manager.retry).toHaveBeenCalledTimes(2);
    });

    it('serves the plain-words view the page reads, with practice copies left out', async () => {
        manager.status.mockReturnValue({ mode: 'sandbox', projects: [{ id: 'desk-sandbox', mode: 'sandbox', live: null }, { id: 'shop-watch', mode: 'sandbox', live: null }], jobs: [] });
        const res = await fetch(`${base}/api/builds/view`);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const body = await res.json();
        expect(body.practiceHidden).toBe(1);
        expect(body.projects).toHaveLength(1);
        expect(body.projects[0]).toMatchObject({ title: 'Shop', headline: { tone: 'idle', text: 'Nothing has been saved here yet.' }, attention: [], moving: [], rest: [] });
    });
});
