'use strict';
// Who may write in Noam's name: answer a decision or a factory question, comment as him (Noam 10.12.2026: agents on this
// machine could do it with no key). Being on this machine is no longer enough. A write needs one of:
//   - the factory key named "termfleet" (writeKeys), which TermFleet keeps in its own file;
//   - a paired phone's token (otherWriter);
//   - Noam's Tailscale login, only where WATCHPOST_OWNER_LOGINS is set (the hub), as for the factory switch;
//   - this process calling itself: a plugin that already checked the writer (INTERNAL, new on every start, never sent out).
// An agent's own task updates (status, add, claim, builds, inbox) do not come through here.
const crypto = require('crypto');
const { whoIs } = require('./inbox');

const INTERNAL_HEADER = 'x-watchpost-internal';
const INTERNAL = crypto.randomBytes(32).toString('hex');
const NEEDS_KEY = 'a write in Noam\'s name needs his key, also from this machine: answer it from TermFleet';
const envLogins = () => String(process.env.WATCHPOST_OWNER_LOGINS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// The writer's name, or null when the request may not write in Noam's name.
function noamWriter(req, { dir, writeKeys = ['termfleet'], otherWriter = () => null, ownerLogins = envLogins } = {}) {
    const internal = String(req.get(INTERNAL_HEADER) || '');
    if (/^[0-9a-f]{64}$/.test(internal) && same(internal, INTERNAL)) return 'noam';
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (token) {
        const who = whoIs(dir, token);
        if (who && writeKeys.includes(who.name)) return who.name;
        const other = otherWriter(token);
        if (other) return other;
    }
    const login = String(req.get('tailscale-user-login') || '').toLowerCase();
    return login && ownerLogins().includes(login) ? 'noam' : null;
}

module.exports = { noamWriter, internalHeaders: () => ({ [INTERNAL_HEADER]: INTERNAL }), NEEDS_KEY };
