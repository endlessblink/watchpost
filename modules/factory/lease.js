'use strict';
// Is lease N of request REQ-n still valid? (reliability stage 1, Noam 09.12.2026). Asked right before a release's
// irreversible step: a runner whose request was taken back (it went quiet, the watchdog gave the work to another
// runner, Noam cancelled it) holds an old lease and must not release. Valid = the hub says the request is still
// "working" and its lease is exactly N. Anything else, the hub not answering included, refuses (fails closed).
const base = url => String(url).replace(/\/+$/, '');

async function checkLease(req, lease, { url = process.env.WATCHPOST_FACTORY_URL, key = process.env.WATCHPOST_FACTORY_KEY, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    if (!/^REQ-\d+$/.test(String(req || ''))) return { ok: false, why: `not a request id: ${req}` };
    const n = Number(lease);
    if (!Number.isInteger(n) || n < 1) return { ok: false, why: `no lease for ${req}` };
    if (!url || !key) return { ok: false, why: 'the hub cannot be asked (no address or key)' };
    try {
        const r = await fetchImpl(`${base(url)}/api/factory/inbox/${req}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return { ok: false, why: `the hub answered ${r.status}${d.error ? `: ${d.error}` : ''}` };
        if (d.status !== 'working') return { ok: false, why: `${req} is ${d.status || 'unknown'}, no longer being worked on` };
        if (Number(d.lease) !== n) return { ok: false, why: `${req} moved on to lease ${d.lease}; lease ${n} is stale` };
        return { ok: true, why: `${req} lease ${n} is valid` };
    } catch (e) { return { ok: false, why: `the hub did not answer: ${e.message}` }; }
}

module.exports = { checkLease };
