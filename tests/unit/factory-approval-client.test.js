import { describe, it, expect } from 'vitest';
const { consumeApproval } = require('../../modules/factory/approval-client.js');

// The factory side of Noam's one-time approvals fails closed: anything but the hub's clear yes is a refusal.
describe('factory approval client', () => {
    const ask = { token: 'tok', task: 'TASK-1', action: 'retry', attempt: 2 };
    const reply = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });

    it('no hub address or key is a refusal, not a throw', async () => {
        expect(await consumeApproval(ask, { url: '', key: 'k', fetchImpl: reply(200, { ok: true }) })).toMatchObject({ ok: false });
        expect(await consumeApproval(ask, { url: 'http://hub', key: '', fetchImpl: reply(200, { ok: true }) })).toMatchObject({ ok: false });
    });

    it('sends the token bound to task, action and attempt, and takes only a clear yes', async () => {
        const sent = [];
        const r = await consumeApproval(ask, { url: 'http://hub/', key: 'k', fetchImpl: async (u, o) => { sent.push([u, JSON.parse(o.body), o.headers.Authorization]); return { ok: true, status: 200, json: async () => ({ ok: true }) }; } });
        expect(r).toEqual({ ok: true });
        expect(sent).toEqual([['http://hub/api/factory/approvals/consume', ask, 'Bearer k']]);
        expect(await consumeApproval(ask, { url: 'http://hub', key: 'k', fetchImpl: reply(200, {}) })).toMatchObject({ ok: false });
        expect(await consumeApproval(ask, { url: 'http://hub', key: 'k', fetchImpl: reply(409, { ok: false, reason: 'token already used' }) })).toEqual({ ok: false, reason: 'token already used' });
        expect(await consumeApproval(ask, { url: 'http://hub', key: 'k', fetchImpl: async () => { throw new Error('down'); } })).toMatchObject({ ok: false, reason: /unreachable: down/ });
    });
});
