'use strict';
// Paired phones. A one-time pairing code (made on the computer with `bin/watchpost-pair`) is traded for a
// long device token. Only hashes are stored. Too many wrong codes lock pairing for 10 minutes.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readForUpdate } = require('../../lib/read-for-update');

const CODE_TTL_MS = 10 * 60000;
const LOCK_AFTER = 5;
const LOCK_MS = 10 * 60000;
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex');

class Devices {
    constructor(dataDir, { now = () => Date.now() } = {}) {
        this.file = path.join(dataDir, 'devices.json');
        this.now = now;
    }
    read() {
        try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); return { devices: d.devices || [], codes: d.codes || [], fails: d.fails || [] }; }
        catch { return { devices: [], codes: [], fails: [] }; }
    }
    // To change the list: a file that cannot be read stops the change instead of dropping every paired phone.
    readToChange() { readForUpdate(this.file); return this.read(); }
    write(d) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }
    newCode() {
        const d = this.readToChange();
        const code = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
        d.codes = d.codes.filter(c => c.expiresAt > this.now());
        d.codes.push({ hash: hash(code), expiresAt: this.now() + CODE_TTL_MS });
        this.write(d);
        return { code, expiresAt: new Date(this.now() + CODE_TTL_MS).toISOString() };
    }
    pair(code, name) {
        const d = this.readToChange();
        const now = this.now();
        d.fails = d.fails.filter(t => now - t < LOCK_MS);
        if (d.fails.length >= LOCK_AFTER) { this.write(d); return { error: 'locked', status: 429 }; }
        const i = d.codes.findIndex(c => c.hash === hash(String(code || '').trim()) && c.expiresAt > now);
        if (i < 0) { d.fails.push(now); this.write(d); return { error: 'wrong or expired code', status: 401 }; }
        d.codes.splice(i, 1);
        const token = crypto.randomBytes(32).toString('base64url');
        const device = { id: crypto.randomBytes(6).toString('hex'), name: String(name || 'phone').slice(0, 60), tokenHash: hash(token),
            createdAt: new Date(now).toISOString(), lastSeenAt: null };
        d.devices.push(device);
        d.fails = [];
        this.write(d);
        return { token, device: Devices.public(device) };
    }
    check(token) {
        if (!token) return null;
        const d = this.read();
        const h = hash(token);
        const device = d.devices.find(x => crypto.timingSafeEqual(Buffer.from(x.tokenHash), Buffer.from(h)));
        if (!device) return null;
        const now = this.now();
        if (!device.lastSeenAt || now - Date.parse(device.lastSeenAt) > 60000) { device.lastSeenAt = new Date(now).toISOString(); this.write(d); }
        return Devices.public(device);
    }
    list() { return this.read().devices.map(Devices.public); }
    revoke(id) {
        const d = this.readToChange();
        const before = d.devices.length;
        d.devices = d.devices.filter(x => x.id !== id);
        this.write(d);
        return d.devices.length < before;
    }
    static public(x) { return { id: x.id, name: x.name, createdAt: x.createdAt, lastSeenAt: x.lastSeenAt }; }
}

module.exports = { Devices, hash, CODE_TTL_MS, LOCK_AFTER };
