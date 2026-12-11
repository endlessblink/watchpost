'use strict';
// Noam's approvals as one-time tokens (reliability review 08.12, fix 1). An approval is minted only from a tap Noam
// made on a TermFleet card, proven by TermFleet's signature (HMAC-SHA256 with a secret only TermFleet and the hub
// hold), so no runner or agent can approve in his name. A token is bound to one task + action + attempt, lasts 24 h,
// and is used up by the first consume. Tokens are stored only as SHA-256 hashes.
const crypto = require('crypto');
const { now: storeNow } = require('./store');

const ACTIONS = ['release', 'recheck', 'reopen', 'limit', 'retry', 'reconnect', 'symptom', 'owner', 'mode'];
const TTL_MS = 24 * 3600 * 1000;
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');

class ApprovalError extends Error { constructor(code, message) { super(message); this.code = code; } }

// The exact text TermFleet signs for a tap. Both sides build it the same way.
function tapText({ card, request = '', task, action, attempt = null, at }) {
    return ['watchpost-approval-v1', card, request || '', task, action, attempt === null || attempt === undefined ? '' : String(attempt), at].join('\n');
}
function signTap(secret, tap) { return crypto.createHmac('sha256', secret).update(tapText(tap)).digest('hex'); }

class Approvals {
    constructor(store, { clock = () => Date.now() } = {}) {
        Object.assign(this, { store, db: store.db, clock });
        this.db.exec(`CREATE TABLE IF NOT EXISTS approvals (
            hash TEXT PRIMARY KEY, card TEXT NOT NULL UNIQUE, request TEXT NOT NULL DEFAULT '', task TEXT NOT NULL,
            action TEXT NOT NULL, attempt INTEGER, by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
            used_at TEXT, used_by TEXT)`);
    }
    // From a signed tap: check the signature and freshness, then mint the token (once per card).
    mint(secret, tap) {
        if (!secret) throw new ApprovalError(503, 'approvals are off: no TermFleet tap secret on the hub');
        const { card, task, action, sig } = tap || {};
        const attempt = tap.attempt === undefined ? null : tap.attempt;
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(card || '')) throw new ApprovalError(400, 'card: the TermFleet card id');
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(task || '')) throw new ApprovalError(400, 'task: the task (or request) id');
        if (!ACTIONS.includes(action)) throw new ApprovalError(400, `action: one of ${ACTIONS.join(', ')}`);
        if (attempt !== null && !Number.isInteger(attempt)) throw new ApprovalError(400, 'attempt: a whole number or null');
        const at = Date.parse(tap.at || '');
        if (!Number.isFinite(at) || Math.abs(this.clock() - at) > 15 * 60000) throw new ApprovalError(400, 'at: the tap time, within 15 minutes of now');
        const want = Buffer.from(signTap(secret, { ...tap, attempt })), got = Buffer.from(String(sig || ''));
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new ApprovalError(403, 'signature does not match: not a tap from TermFleet');
        if (this.db.prepare('SELECT 1 FROM approvals WHERE card=?').get(card)) throw new ApprovalError(409, 'this card already gave its approval');
        const token = `wpa_${crypto.randomBytes(24).toString('base64url')}`;
        const created = new Date(this.clock());
        this.db.prepare('INSERT INTO approvals(hash,card,request,task,action,attempt,by,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
            .run(sha(token), card, String(tap.request || ''), task, action, attempt, 'noam (TermFleet tap)', created.toISOString(), new Date(created.getTime() + TTL_MS).toISOString());
        this.store.event(String(tap.project || 'factory'), task, 'approval', `${action}${attempt === null ? '' : ' attempt ' + attempt} from card ${card}`);
        return { token, task, action, attempt, expires_at: new Date(created.getTime() + TTL_MS).toISOString() };
    }
    // Use a token once, for exactly what it was given for. Never throws: { ok } or { ok: false, reason }.
    consume({ token, task, action, attempt = null }, usedBy = '') {
        const row = this.db.prepare('SELECT * FROM approvals WHERE hash=?').get(sha(token || ''));
        if (!row) return { ok: false, reason: 'unknown approval' };
        if (row.used_at) return { ok: false, reason: `already used ${row.used_at}` };
        if (Date.parse(row.expires_at) < this.clock()) return { ok: false, reason: 'expired (24 h)' };
        const a = attempt === undefined ? null : attempt;
        if (row.task !== task || row.action !== action || (row.attempt ?? null) !== a) return { ok: false, reason: `given for ${row.task} ${row.action}${row.attempt === null ? '' : ' attempt ' + row.attempt}` };
        const took = this.db.prepare('UPDATE approvals SET used_at=?, used_by=? WHERE hash=? AND used_at IS NULL').run(new Date(this.clock()).toISOString(), String(usedBy).slice(0, 64), row.hash);
        return took.changes === 1 ? { ok: true, card: row.card, by: row.by } : { ok: false, reason: 'already used' };
    }
}

module.exports = { Approvals, ApprovalError, ACTIONS, tapText, signTap, TTL_MS, storeNow };
