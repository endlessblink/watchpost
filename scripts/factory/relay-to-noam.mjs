#!/usr/bin/env node
// Brings the factory's lines to Noam's phone from his PC (the VPS hub cannot reach TermFleet). Run by a timer every
// 2 minutes. Each line is marked told only after the push went through; a failed push is tried again next run.
//  1. hub: GET /api/factory/inbox/untold (runner key) -> push -> POST /REQ-n/told
//  2. local shadow lines (factory store on this PC, shadow_lines with told_at NULL) -> push -> told_at
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname);
const { lineFor } = require('../../modules/factory/inbox-api.js');
const notify = process.env.WATCHPOST_FACTORY_NOTIFY || `node ${path.join(here, 'notify-push.mjs')}`;
const tell = line => spawnSync('sh', ['-c', notify], { input: line, encoding: 'utf8', timeout: 30000 }).status === 0;
let told = 0, failed = 0;

const url = (process.env.WATCHPOST_FACTORY_URL || '').replace(/\/+$/, ''), key = process.env.WATCHPOST_FACTORY_KEY || '';
if (url && key) {
    const call = async (method, route, body) => {
        const r = await fetch(`${url}/api/factory/inbox${route}`, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(`${method} ${route}: ${r.status}`);
        return r.json();
    };
    try {
        for (const r of (await call('GET', '/untold')).requests || []) {
            if (tell(lineFor(r))) { await call('POST', `/${r.id}/told`, { via: 'termfleet-push' }); told++; } else failed++;
        }
    } catch (e) { console.error(`relay: hub: ${e.message}`); failed++; }
}

const home = process.env.WATCHPOST_FACTORY_HOME || path.join(process.env.HOME || '', '.local/share/watchpost-factory');
const db = path.join(home, 'factory.sqlite');
if (fs.existsSync(db)) {
    const Database = require('better-sqlite3');
    const d = new Database(db);
    try {
        const has = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shadow_lines'").get();
        for (const r of has ? d.prepare('SELECT * FROM shadow_lines WHERE told_at IS NULL ORDER BY id').all() : []) {
            if (tell(r.line)) { d.prepare('UPDATE shadow_lines SET told_at=? WHERE id=?').run(new Date().toISOString(), r.id); told++; } else failed++;
        }
    } finally { d.close(); }
}
console.log(`relay-to-noam: told ${told}, failed ${failed}`);
process.exit(failed && !told ? 1 : 0);
