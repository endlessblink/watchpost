// The server check (Noam 30.12.2026): what counts as a problem, that it is never silent, and that it only tells.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { judge } = require('../../modules/vps-health/judge.js');
const { runOnce } = require('../../modules/vps-health/run.js');
const { send } = require('../../modules/vps-health/alerts.js');
const { scan, claudeEnv } = require('../../modules/vps-health/weekly.js');
const { problems } = require('../../modules/vps-health/api.js');
const policy = require('../../modules/vps-health/policy.json');
const bots = require('../../vps/bots.json');

const AT = Date.parse('2027-01-02T07:00:00Z') / 1000;
const box = (name, more = {}) => ({ id: name.padEnd(64, '0'), name, state: 'running', health: '', restart: 'unless-stopped', restarts: 0, exit: 0, oom: false, started: '2026-12-30T11:21:00Z', ...more });
const good = (more = {}) => ({ at: AT, unread: {},
    system: { load: [4, 4.6, 4.5], cpus: 8, mem_total_kb: 24e6, mem_available_kb: 19e6 },
    disks: [{ mount: '/', used_pct: 60, inode_pct: 5 }], boot: { at: AT - 3 * 86400, clean: false }, failed: [],
    units: { 'botson.service': 'active', 'watchpost-hub.service': 'active' },
    containers: [...new Set([...policy.expect_containers, 'hermes-gateway', 'hermes-dashboard', 'botty'])].map(n => box(n)),
    cpu: [], backups: policy.backups.map(b => ({ key: b.key, newest: AT - 3600 })), watchdog: { state: 'same' }, ...more });
const keys = (facts, more = {}) => judge(facts, { policy, bots, ...more }).map(f => f.key);
const replace = (name, more) => good().containers.map(c => c.name === name ? box(name, more) : c);

describe('what counts as a problem', () => {
    it('a healthy server has none', () => expect(keys(good())).toEqual([]));

    it.each([
        ['load', { system: { ...good().system, load: [20, 20, 17] } }, 'load:high'],
        ['memory', { system: { ...good().system, mem_available_kb: 2e6 } }, 'memory:low'],
        ['disk', { disks: [{ mount: '/', used_pct: 85, inode_pct: 5 }] }, 'disk:-'],
        ['a failed service', { failed: ['botson-health-daily.service'] }, 'failed:botson-health-daily.service'],
        ['a service that does not run', { units: { 'botson.service': 'inactive' } }, 'service:botson.service'],
        ['a stopped bot', { containers: replace('lifeboat-test', { state: 'exited' }) }, 'bot:lifeboat-test'],
        ['a bot a release took away', { containers: good().containers.filter(c => c.name !== 'lifeboat-test') }, 'bot:lifeboat-test'],
        ['an unhealthy bot', { containers: replace('worlds-greatest-bot', { health: 'unhealthy' }) }, 'bot:worlds-greatest-bot'],
        ['a bot that keeps falling', { containers: replace('botty', { restarts: 9, started: '2027-01-02T06:58:00Z' }) }, 'bot:botty'],
        ['a new bot nobody listed', { containers: [...good().containers, box('new-bot', { state: 'exited' })] }, 'bot:new-bot'],
        ['an old backup', { backups: [{ key: 'life-boat', newest: AT - 31 * 3600 }] }, 'backup:life-boat'],
        ['no backup at all', { backups: [{ key: 'life-boat', newest: null }] }, 'backup:life-boat'],
        ['a changed watchdog', { watchdog: { state: 'changed' } }, 'watchdog:file'],
        ['a server that fell', { boot: { at: AT - 3600, clean: false } }, `boot:${AT - 3600}`],
    ])('%s', (_name, facts, key) => expect(keys(good(facts))).toEqual([key]));

    it('a bot stopped on purpose, a job that ended, and an orderly restart are not', () => {
        expect(keys(good({ containers: [...good().containers, box('claude-and-conquer', { state: 'exited' }), box('job', { state: 'exited', restart: 'no' })] }))).toEqual([]);
        expect(keys(good({ boot: { at: AT - 3600, clean: true } }))).toEqual([]);
    });

    it('a bot somebody switched off is quiet, but never one we must have', () => {
        const off = { state: 'exited', restart: 'no' };
        expect(keys(good({ containers: replace('hermes-gateway', off) }))).toEqual([]);
        expect(keys(good({ containers: replace('lifeboat-test', off) }))).toEqual(['bot:lifeboat-test']);
    });

    it('a service held back by half a CPU, by what happened since the last run', () => {
        const g = (periods, throttled) => [{ group: `docker-${'task'.padEnd(64, '0').replace(/[^0-9a-f]/g, 'a')}.scope`, inode: 1, cpus: 0.5, periods, throttled }];
        const containers = [...good().containers, { ...box('task-service'), id: g()[0].group.slice(7, -6) }];
        expect(keys(good({ cpu: g(900000, 800000), containers }))).toEqual([]);   // first run: nothing to compare with
        expect(keys(good({ cpu: g(906000, 805000), containers }), { lastCpu: g(900000, 800000) })).toEqual(['cpu:task-service']);
        expect(keys(good({ cpu: g(906000, 800100), containers }), { lastCpu: g(900000, 800000) })).toEqual([]);
    });
});

describe('a run on the board', () => {
    let home, clock, sent;
    const env = { WATCHPOST_ALERT_ALIVE_URL: 'https://x.test/alive', WATCHPOST_ALERT_PROBLEMS_URL: 'https://x.test/p' };
    const fetchImpl = async (url, o) => { sent.push([url.replace('https://x.test/', ''), o.body]); return { ok: true }; };
    const run = facts => runOnce(typeof facts === 'string' ? facts : JSON.stringify(facts), { home, env, fetchImpl, policy, bots, now: () => new Date(clock) });
    const down = () => good({ containers: replace('lifeboat-test', { state: 'exited' }) });
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-health-')); clock = AT * 1000; sent = []; });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    it('is quiet while a bot is down for a release, tells once it stays down, and says when it is back', async () => {
        await run(down());
        expect(sent).toEqual([['alive', ''], ['p', '']]);
        expect(problems({ home, now: () => new Date(clock) }).problems).toEqual([]);
        clock += 21 * 60000; sent = [];
        await run(down());
        expect(sent[1][0]).toBe('p/fail');
        expect(sent[1][1]).toContain('lifeboat-test');
        expect(problems({ home, now: () => new Date(clock) }).problems.map(p => p.key)).toEqual(['vps-health/bot:lifeboat-test']);
        clock += 600000; sent = [];
        await run(good());
        expect(sent[1]).toEqual(['p', '']);
    });

    it('a part that could not be read is a problem, and what was open about it stays open', async () => {
        await run(down());
        const r = await run({ ...good(), containers: null, unread: { containers: 'docker did not answer' } });
        expect(r.open.map(f => f.key).sort()).toEqual(['bot:lifeboat-test', 'unread:containers']);
    });

    it('no facts at all: nothing closes, and it says so', async () => {
        await run(down());
        const r = await run('');
        expect(r.ok).toBe(false);
        expect(r.open.map(f => f.key).sort()).toEqual(['_run-failed', 'bot:lifeboat-test']);
        expect(sent.at(-1)[0]).toBe('p/fail');
    });

    it('a second problem beside an old one is told too, and a failed alert is tried again without showing its address', async () => {
        const f = (key, first_seen = '2027-01-02T06:00:00Z') => ({ key, what: key, hold_hours: 0, first_seen });
        const now = new Date(clock);
        const a = await send([f('a')], [], { env, fetchImpl, now });
        sent = [];
        await send([f('a')], a.told, { env, fetchImpl, now });
        expect(sent.map(s => s[0])).toEqual(['alive', 'p/fail']);
        sent = [];
        await send([f('a'), f('b')], a.told, { env, fetchImpl, now });
        expect(sent.map(s => s[0])).toEqual(['alive', 'p', 'p/fail']);
        expect(sent[2][1]).toBe('- b\n- a');
        const bad = await send([f('b')], a.told, { env, now, fetchImpl: async () => { throw new Error('https://x.test/p refused'); } });
        expect(bad.told).toEqual(a.told);
        expect(bad.errors.join()).not.toContain('x.test');
    });

    it('a check that stopped shows on the screen; a machine without the check shows nothing', async () => {
        expect(problems({ home })).toEqual({ checked: null, problems: [] });
        await run(good());
        clock += 3600000;
        expect(problems({ home, now: () => new Date(clock) }).problems.map(p => p.key)).toEqual(['vps-health/_silent']);
    });
});

describe('the weekly Claude scan', () => {
    let home;
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-weekly-')); });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    it('writes only what Claude found, and nothing when it found nothing', () => {
        const ask = () => 'Here: {"findings":[{"key":"Open Port 9000","what":"פורט 9000 פתוח","do":"לסגור"}]}';
        expect(scan('{}', { home, ask })).toMatchObject({ ok: true, open: 1 });
        expect(problems({ home }).problems.map(p => p.key)).toEqual(['vps-weekly/scan:open-port-9000']);
        let asked = '';
        expect(scan('{}', { home, ask: p => { asked = p; return '{"findings":[]}'; } })).toMatchObject({ ok: true, open: 0 });
        expect(asked).toContain('open-port-9000');
    });

    it('a scan that could not run is a finding', () => {
        for (const ask of [() => 'no idea', () => { throw new Error('exit 1'); }]) expect(scan('{}', { home, ask })).toMatchObject({ ok: false, open: 1 });
    });

    it('never hands Claude an API key', () => {
        expect(claudeEnv({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'k', WATCHPOST_ALERT_ALIVE_URL: 'u' })).toEqual({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 't' });
    });
});

describe('collect.py', () => {
    const py = code => {
        const r = spawnSync('python3', ['-c', `import sys; sys.dont_write_bytecode = True; sys.path.insert(0, "modules/vps-health")\nimport collect, json, os, tempfile, hashlib\n${code}`], { encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '../..') });
        expect(r.stderr).toBe('');
        return JSON.parse(r.stdout);
    };
    it('compares the watchdog and never gives out a value', () => {
        expect(py(`
d = tempfile.mkdtemp(); f, e = d + '/w', d + '/e'
open(f, 'w').write('x'); sha = hashlib.sha256(b'x').hexdigest()
w = {'file': f, 'expected_in': e, 'field': 'LB_WATCHDOG_SHA256'}; out = []
for text in ('SECRET=1\\nLB_WATCHDOG_SHA256="%s"\\n' % sha, 'LB_WATCHDOG_SHA256=' + '0' * 64, 'SECRET=1\\n'):
    open(e, 'w').write(text); out.append(collect.watchdog(w))
print(json.dumps(out))`)).toEqual([{ state: 'same' }, { state: 'changed' }, { state: 'no-expected' }]);
    });
    it('tells a fall from an orderly restart', () => {
        expect(py(`
out = []
for text in ('reboot   system boot\\nshutdown system down\\n', 'reboot   system boot\\nreboot   system boot\\n', 'reboot   system boot\\n\\nwtmp begins\\n'):
    collect.run = lambda a, text=text: text; out.append(collect.boot()['clean'])
print(json.dumps(out))`)).toEqual([true, false, null]);
    });
});
