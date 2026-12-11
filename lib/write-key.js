'use strict';
// The key this machine's agents and scripts send with a write to Watchpost (modules/write-guard.js).
// It is an agent key: it can update tasks and builds, never answer in Noam's name.
// $WATCHPOST_WRITE_KEY, else the one-line file ~/.config/watchpost/agent-write.key (mode 600). Read on every call,
// so a new key needs no restart. No key = no header; Watchpost then decides.
const fs = require('fs');
const os = require('os');
const path = require('path');

function writeKey(env = process.env) {
    const given = String(env.WATCHPOST_WRITE_KEY || '').trim();
    if (given) return given;
    try { return fs.readFileSync(path.join(env.HOME || os.homedir(), '.config', 'watchpost', 'agent-write.key'), 'utf8').trim(); } catch { return ''; }
}

function writeHeaders(env = process.env) {
    const key = writeKey(env);
    return key ? { Authorization: `Bearer ${key}` } : {};
}

module.exports = { writeKey, writeHeaders };
