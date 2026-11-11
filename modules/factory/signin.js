'use strict';
// AI Work Factory: agents run only on Noam's signed-in CLI accounts, never on paid API credits (Noam, 11.11.2026:
// "It should never use paid ctedits. Only cli auth."). Before a Claude or Codex agent starts, the factory asks that CLI
// for its own sign-in status, with the same clean environment the agent will get, and refuses to start it unless the
// CLI says it is signed in to the subscription. If the status cannot be read, it is not allowed.
//   Claude: `claude auth status --json` -> loggedIn true, authMethod "claude.ai", apiProvider "firstParty"
//   Codex:  `codex login status`        -> "Logged in using ChatGPT"
// Local models (Ollama) and plain scripts use no account and need no check.
const path = require('path');
const { spawnSync } = require('child_process');
const { toArgv } = require('./settings');

function agentKind(argv) {
    const a = toArgv(argv);
    const words = (a[0] === '/bin/bash' && a[1] === '-c') ? [] : a.slice(0, 2).map(x => path.basename(String(x)));
    if (words.some(w => /^claude(\.exe)?$/.test(w))) return 'claude';
    if (words.some(w => /^codex$/.test(w))) return 'codex';
    return 'none';
}
function program(argv, kind) {
    const a = toArgv(argv);
    return a.find(x => path.basename(String(x)).replace(/\.exe$/, '') === kind) || kind;
}

// Returns { ok, kind, source, detail }.
function checkSignin(argv, env) {
    const kind = agentKind(argv);
    if (kind === 'none') return { ok: true, kind, source: 'no account (local model or script)', detail: '' };
    const prog = program(argv, kind);
    const args = kind === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
    const r = spawnSync(prog, args, { env, encoding: 'utf8', timeout: 30000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (r.error || r.status !== 0) return { ok: false, kind, source: 'unknown', detail: `${kind} could not report its sign-in (${r.error ? r.error.code : `exit ${r.status}`})` };
    if (kind === 'claude') {
        let s = null;
        try { s = JSON.parse(r.stdout); } catch { /* not readable */ }
        if (!s) return { ok: false, kind, source: 'unknown', detail: 'claude auth status gave no readable answer' };
        const source = `${s.authMethod || '?'} (${s.apiProvider || '?'}${s.subscriptionType ? `, ${s.subscriptionType}` : ''})`;
        const ok = s.loggedIn === true && s.authMethod === 'claude.ai' && s.apiProvider === 'firstParty';
        return { ok, kind, source, detail: ok ? '' : `Claude is not on its claude.ai sign-in (says ${source}); it would use paid credits or another provider` };
    }
    const first = out.split('\n')[0].replace(/\S+@\S+/g, '<account>').trim();
    const ok = /^Logged in using ChatGPT\b/i.test(first);
    return { ok, kind, source: first || 'unknown', detail: ok ? '' : `Codex is not on its ChatGPT sign-in (says "${first || 'nothing'}"); it would use paid credits` };
}

// Cached for a few minutes per program, so a busy factory does not ask on every step.
const cache = new Map();
function signedIn(argv, env, { maxAgeMs = 5 * 60 * 1000 } = {}) {
    const key = `${agentKind(argv)}|${program(argv, agentKind(argv))}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.result;
    const result = checkSignin(argv, env);
    cache.set(key, { at: Date.now(), result });
    return result;
}
function clearCache() { cache.clear(); }

module.exports = { agentKind, checkSignin, signedIn, clearCache };
