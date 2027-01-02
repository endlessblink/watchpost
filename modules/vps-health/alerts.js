'use strict';
// Alerts that reach Noam's phone, also when this whole server is down. Off until /etc/watchpost/alerts.env has the two
// addresses. They belong to a service outside the server (Healthchecks.io or anything that speaks like it):
//   WATCHPOST_ALERT_ALIVE_URL     asked on every run. When it stops, the service itself tells Noam the server is down.
//   WATCHPOST_ALERT_PROBLEMS_URL  <url>/fail with the open problems, <url> when there are none.
// The service speaks only when its state changes, so a new problem beside an old one is sent as "fine" and then "fail".
const ripe = (findings, now) => findings.filter(f => now.getTime() - Date.parse(f.first_seen) >= (f.hold_hours || 0) * 3600000);

async function send(findings, told, { env = process.env, fetchImpl = globalThis.fetch, now = new Date() } = {}) {
    const alive = env.WATCHPOST_ALERT_ALIVE_URL, problems = env.WATCHPOST_ALERT_PROBLEMS_URL;
    const post = async (url, body = '') => {
        // The address is a key: an error never prints it.
        const r = await fetchImpl(url, { method: 'POST', body, signal: AbortSignal.timeout(15000) }).catch(() => { throw new Error('the alert service did not answer'); });
        if (!r.ok) throw new Error(`the alert service answered ${r.status}`);
    };
    const errors = [];
    if (alive) await post(alive).catch(e => errors.push(`alive: ${e.message}`));
    if (!problems) return { told, errors };
    const now_open = ripe(findings, now), keys = now_open.map(f => `${f.key}|${f.first_seen}`);
    const fresh = now_open.filter((f, i) => !told.includes(keys[i]));
    try {
        if (!now_open.length) await post(problems);
        else {
            const old = now_open.filter(f => !fresh.includes(f));
            const body = [...fresh, ...old].slice(0, 15).map(f => `- ${f.what}`).join('\n');
            if (fresh.length && old.length) await post(problems);
            await post(`${problems}/fail`, body);
        }
        return { told: keys, errors };
    } catch (e) {
        errors.push(`problems: ${e.message}`);
        return { told, errors };   // not told: the next run tries again
    }
}

module.exports = { send, ripe };
