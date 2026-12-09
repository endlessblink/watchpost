'use strict';
// The factory's switch per project (Noam 09.12: "a URL you can turn on and off, so the agent knows whether it must work
// with it"): off | shadow | enforce, kept on the hub (modes.js there). The factory reads it before every step:
//   enforce  plan, build, check, join and release as a gate;
//   shadow   never touch the project's work: only the private replay in shadow.js;
//   off      nothing at all.
// No hub, no key, a timeout or an answer that is not one of the three: shadow, never enforce (fails safe).
const MODES = ['off', 'shadow', 'enforce'];
const base = url => String(url).replace(/\/+$/, '');

async function readMode(project, {
    url = process.env.WATCHPOST_FACTORY_URL, key = process.env.WATCHPOST_FACTORY_KEY, fetchImpl = fetch, timeoutMs = 10000,
} = {}) {
    if (!url || !key) return { project, mode: 'shadow', source: 'default (no hub address or key)' };
    try {
        const r = await fetchImpl(`${base(url)}/api/factory/inbox/mode?project=${encodeURIComponent(project)}`, {
            headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs),
        });
        const d = await r.json().catch(() => ({}));
        if (r.ok && MODES.includes(d.mode)) return { project, mode: d.mode, since: d.since || null, by: d.by || '', source: 'hub' };
        return { project, mode: 'shadow', source: `default (hub answered ${r.status})` };
    } catch (e) { return { project, mode: 'shadow', source: `default (hub unreachable: ${e.message})` }; }
}

// Reconnect a project as a gate, only with Noam's one-time token from his reconnect card (action "reconnect",
// task = project, attempt null). The hub consumes the token; the factory never sets enforce by itself.
async function reconnect(project, token, {
    url = process.env.WATCHPOST_FACTORY_URL, key = process.env.WATCHPOST_FACTORY_KEY, fetchImpl = fetch, timeoutMs = 15000,
} = {}) {
    if (!token) return { ok: false, reason: 'no approval token' };
    if (!url || !key) return { ok: false, reason: 'hub unreachable (no WATCHPOST_FACTORY_URL / key)' };
    try {
        const r = await fetchImpl(`${base(url)}/api/factory/inbox/mode`, {
            method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ project, token }), signal: AbortSignal.timeout(timeoutMs),
        });
        const d = await r.json().catch(() => ({}));
        return r.ok && d.mode === 'enforce' ? { ok: true, ...d } : { ok: false, reason: d.error || d.reason || `refused (${r.status})` };
    } catch (e) { return { ok: false, reason: `hub unreachable: ${e.message}` }; }
}

module.exports = { MODES, readMode, reconnect };
