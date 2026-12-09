'use strict';
// The factory's side of Noam's one-time approvals (see approvals.js on the hub). Fails closed: no hub, no key, or no
// answer means refused, never a throw.
async function consumeApproval({ token, task, action, attempt = null }, {
    url = process.env.WATCHPOST_FACTORY_URL, key = process.env.WATCHPOST_FACTORY_KEY, fetchImpl = fetch, timeoutMs = 15000,
} = {}) {
    if (!url || !key) return { ok: false, reason: 'approval service unreachable (no WATCHPOST_FACTORY_URL / key)' };
    if (!token) return { ok: false, reason: 'no approval token' };
    try {
        const r = await fetchImpl(`${String(url).replace(/\/+$/, '')}/api/factory/approvals/consume`, {
            method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ token, task, action, attempt }), signal: AbortSignal.timeout(timeoutMs),
        });
        const d = await r.json().catch(() => ({}));
        return r.ok && d.ok === true ? { ok: true } : { ok: false, reason: d.reason || d.error || `refused (${r.status})` };
    } catch (e) { return { ok: false, reason: `approval service unreachable: ${e.message}` }; }
}
module.exports = { consumeApproval };
