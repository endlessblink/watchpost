import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const plan = require('../../modules/vps-updates/plan.js');
const { parseRef, localDigest, Registry } = require('../../modules/vps-updates/registry.js');
const { UpdateCheck } = require('../../modules/vps-updates/check.js');

const NOW = new Date('2026-12-15T08:00:00Z');
const policy = { info_only: ['devlikeapro/waha*', 'codeberg.org/forgejo/forgejo*'], stale_local_days: 90 };
const container = (name, ref, more = {}) => ({ name, image_ref: ref, image_id: `sha256:${name}`, repo_digests: [`${ref.split(':')[0]}@sha256:old-${name}`],
    image_created: '2026-06-11T00:00:00Z', image_version: '2026.6.11', image_source: '', compose_dir: `/opt/${name}`, compose_files: `/opt/${name}/docker-compose.yml`,
    compose_service: name, running: true, health: '', ports: [{ container: '8080/tcp', host_ip: '127.0.0.1', host_port: '8888' }], ...more });
const facts = (over = {}) => ({
    at: NOW.toISOString(), host: 'vmi', errors: [],
    containers: [
        container('searxng', 'searxng/searxng:latest'),
        container('waha', 'devlikeapro/waha:latest'),
        container('forgejo', 'codeberg.org/forgejo/forgejo:16.0.5', { image_version: '16.0.5' }),
        container('remote-control-agent', 'remote-control-agent:latest', { repo_digests: [], image_created: '2026-03-12T00:00:00Z' }),
        container('fresh-local', 'income-zen-web', { repo_digests: [], image_created: '2026-12-14T00:00:00Z' }),
    ],
    apt: { upgrades: [
        { name: 'libssl3t64', from: '3.0.13-0ubuntu3.5', to: '3.0.13-0ubuntu3.6', origins: 'Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security', rollback_ok: true },
        { name: 'caddy', from: '2.10.2', to: '2.11.9', origins: 'cloudsmith/any-version', rollback_ok: true },
        { name: 'base-files', from: '13ubuntu10.3', to: '13ubuntu10.5', origins: 'Ubuntu:24.04/noble-updates', rollback_ok: false },
    ], kept_back: ['fwupd'] },
    reboot: { required: true, since: '2026-12-10T04:21:24Z', packages: ['libc6', 'linux-image-6.8.0-155-generic'] },
    versions: { node: '20.20.0', booted: '2026-11-22 13:49:47', unattended_upgrades: true },
    ...over,
});
const lookups = (over = {}) => ({
    'searxng/searxng:latest': { latest: { digest: 'sha256:new', version: '2026.12.12-24d2ed53d', created: '2026-12-12T00:00:00Z' }, notes: null },
    'devlikeapro/waha:latest': { latest: { digest: 'sha256:newwaha', version: 'latest', created: '2026-12-02T00:00:00Z' }, notes: null },
    'codeberg.org/forgejo/forgejo:16.0.5': { tags: ['16.0.4', '16.0.5', '16.0.7', '16.1', '17.0.0-rc1', 'v99.0.0', 'latest'], notes: null },
    _node_schedule: { v20: { end: '2026-04-30' }, v22: { end: '2027-04-30' } },
    ...over,
});
const byKey = items => Object.fromEntries(items.map(i => [i.key, i]));

describe('items from the server facts', () => {
    const items = byKey(plan.buildItems(facts(), lookups(), { policy, now: NOW }));

    it('a floating tag whose registry digest moved is one yes/no card with age, risk and rollback', () => {
        const s = items['docker:searxng'];
        expect(s.action).toBe('yes-no');
        expect(s.what).toBe('searxng: 2026.6.11 ← 2026.12.12-24d2ed53d');
        expect(plan.cardText(s)).toContain('בת 6 חודשים');
        expect(s.risk).toContain('הסיכון לא ידוע');
        expect(s.rollback).toContain('searxng/searxng:before-');
        expect(s.apply).toMatchObject({ container: 'searxng', service: 'searxng', compose_dir: '/opt/searxng' });
    });

    it('an image whose digest did not move is not shown', () => {
        const same = byKey(plan.buildItems(facts(), lookups({ 'searxng/searxng:latest': { latest: { digest: 'sha256:old-searxng' } } }), { policy, now: NOW }));
        expect(same['docker:searxng']).toBeUndefined();
    });

    it('services pinned on purpose (WhatsApp, Forgejo) are information only, never applied', () => {
        expect(items['docker:waha'].action).toBe('info');
        expect(items['docker:waha'].apply).toBeUndefined();
        expect(items['docker:forgejo']).toMatchObject({ action: 'info', kind: 'pinned', latest: '16.0.7' });
    });

    it('an image built on the server shows only when it is old', () => {
        expect(items['docker:remote-control-agent']).toMatchObject({ action: 'info', kind: 'built-here' });
        expect(items['docker:fresh-local']).toBeUndefined();
    });

    it('apt: security updates are their own card and marked; rollback coverage is honest', () => {
        expect(items['apt-security']).toMatchObject({ action: 'yes-no', security: true });
        expect(items['apt-security'].apply.packages.map(p => p.name)).toEqual(['libssl3t64']);
        expect(items.apt.rollback).toContain('1 מתוך 2');
        expect(items.apt.risk).toContain('caddy 2.10.2 ← 2.11.9');
        expect(items['apt-held:fwupd'].action).toBe('info');
    });

    it('a pending reboot is a security card that says it has no automatic rollback', () => {
        expect(items.reboot).toMatchObject({ action: 'yes-no', security: true });
        expect(items.reboot.rollback).toContain('אין חזרה אוטומטית');
    });

    it('a Node.js line past its end of life is a security information card', () => {
        expect(items['runtime:nodev20']).toMatchObject({ action: 'info', security: true });
    });

    it('security first, then yes/no, then information', () => {
        const order = plan.buildItems(facts(), lookups(), { policy, now: NOW }).map(i => `${i.security ? 's' : '-'}${i.action}`);
        expect(order).toEqual([...order].sort((a, b) => (a[0] === 's' ? 0 : 2) + (a.endsWith('yes-no') ? 0 : 1) - ((b[0] === 's' ? 0 : 2) + (b.endsWith('yes-no') ? 0 : 1))));
        expect(order[0]).toBe('syes-no');
    });

    it('the monitor door gets only what waits for a yes or no, minus what Noam declined for this version', () => {
        const all = plan.buildItems(facts(), lookups(), { policy, now: NOW });
        const keys = plan.monitorFindings(all).map(f => f.key);
        expect(keys).toEqual(expect.arrayContaining(['reboot', 'apt-security', 'apt', 'docker:searxng']));
        expect(keys).not.toContain('docker:waha');
        const s = all.find(i => i.key === 'docker:searxng');
        const decisions = { 'docker:searxng': { answer: 'no', version: plan.versionOf(s) } };
        expect(plan.monitorFindings(all, decisions).map(f => f.key)).not.toContain('docker:searxng');
        expect(plan.declined({ ...s, latest_digest: 'sha256:newer' }, decisions)).toBe(false);
    });

    it('risk: a major version jump is said, and a breaking note is quoted', () => {
        const notes = [{ tag: 'v2.0.0', body: '## Changes\n- **BREAKING**: config moved to services.yaml' }, { tag: 'v1.10.1', body: '' }];
        const r = plan.riskLine(notes, 'v1.10.1', 'v2.0.0');
        expect(r).toContain('קפיצה של גרסה ראשית (1 ← 2)');
        expect(r).toContain('config moved');
        expect(plan.riskLine([{ tag: 'v1.10.2', body: 'fixes' }, { tag: 'v1.10.1', body: '' }], 'v1.10.1', 'v1.10.2')).toContain('לא כתוב על שינוי שובר');
    });

    it('newer pinned tag keeps the same shape (no rc, no latest)', () => {
        expect(plan.newerPinned('16.0.5', ['16.0.5', '16.0.9', '16.1', '17.0.0-rc1', 'latest'])).toBe('16.0.9');
        expect(plan.newerPinned('16.0.9', ['16.0.5', '16.0.9'])).toBe('');
    });
});

describe('registry lookups', () => {
    it('parses refs for Docker Hub, ghcr and codeberg', () => {
        expect(parseRef('searxng/searxng:latest')).toEqual({ registry: 'registry-1.docker.io', repo: 'searxng/searxng', tag: 'latest' });
        expect(parseRef('redis')).toEqual({ registry: 'registry-1.docker.io', repo: 'library/redis', tag: 'latest' });
        expect(parseRef('ghcr.io/gethomepage/homepage:latest')).toMatchObject({ registry: 'ghcr.io', repo: 'gethomepage/homepage' });
        expect(parseRef('codeberg.org/forgejo/forgejo:16.0.5')).toMatchObject({ registry: 'codeberg.org', tag: '16.0.5' });
        expect(localDigest(container('s', 'searxng/searxng:latest'))).toBe('sha256:old-s');
    });

    it('answers a Bearer challenge with an anonymous token and reads digest, version and date', async () => {
        const calls = [];
        const res = (status, body, headers = {}) => ({ status, ok: status < 300, headers: { get: k => headers[k.toLowerCase()] }, json: async () => body });
        const fetchImpl = async (url, opts = {}) => {
            calls.push(url);
            if (url.startsWith('https://auth.example/token')) return res(200, { token: 't1' });
            if (!(opts.headers || {}).Authorization) return res(401, {}, { 'www-authenticate': 'Bearer realm="https://auth.example/token",service="reg"' });
            if (url.endsWith('/manifests/latest')) return res(200, { manifests: [{ digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } }, { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } }] }, { 'docker-content-digest': 'sha256:index' });
            if (url.endsWith('/manifests/sha256:amd')) return res(200, { config: { digest: 'sha256:cfg' } });
            if (url.endsWith('/blobs/sha256:cfg')) return res(200, { created: '2026-12-12T00:00:00Z', config: { Labels: { 'org.opencontainers.image.version': '2026.12.12' } } });
            return res(404, {});
        };
        const got = await new Registry({ fetchImpl }).latest('searxng/searxng:latest');
        expect(got).toEqual({ digest: 'sha256:index', version: '2026.12.12', created: '2026-12-12T00:00:00Z' });
        expect(calls.filter(u => u.startsWith('https://auth.example')).length).toBe(1);
    });
});

describe('the weekly scan and Noam\'s answers', () => {
    let dir, posts, tasks, factsNow, sshCalls;
    const fetchImpl = async (url, opts = {}) => {
        const body = opts.body ? JSON.parse(opts.body) : null;
        posts.push({ url, body, auth: (opts.headers || {}).Authorization });
        const json = o => ({ status: 200, ok: true, text: async () => JSON.stringify(o), json: async () => o });
        if (url.endsWith('schedule.json')) return json(lookups()._node_schedule);
        if (url.endsWith('/api/task/add')) { const id = `TASK-${9000 + tasks.length}`; tasks.push({ id, ...body }); return json({ success: true, task: { id } }); }
        return json({ ok: true });
    };
    const make = (over = {}) => new UpdateCheck({ stateDir: dir, watchpost: 'http://wp', door: 'https://door', key: 'k', project: 'watchpost', policy, now: () => NOW, fetchImpl,
        registry: { latest: async ref => lookups()[ref].latest, tags: async ref => lookups()[ref].tags, releaseNotes: async () => null },
        ssh: (args, file) => { sshCalls.push({ args, file }); return { code: 0, out: JSON.stringify(factsNow), err: '' }; }, ...over });
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-updates-')); posts = []; tasks = []; factsNow = facts(); sshCalls = []; });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('scan reads the server only through the read-only collector', async () => {
        await make().scan();
        expect(sshCalls).toHaveLength(1);
        expect(sshCalls[0].args).toEqual(['python3', '-']);
        expect(path.basename(sshCalls[0].file)).toBe('collect.py');
    });

    it('one Watchpost task per item, and a second scan opens no duplicates', async () => {
        const first = await make().scan();
        const n = tasks.length;
        expect(n).toBeGreaterThanOrEqual(5); // reboot, apt-security, apt, searxng, node
        expect(tasks.every(t => t.title.length <= 80 && t.project === 'watchpost' && t.lane === 'VPS updates')).toBe(true);
        expect(first.items.find(i => i.key === 'docker:searxng').card).toContain('searxng');
        await make().scan();
        expect(tasks.length).toBe(n);
    });

    it('reports to the monitor door with its key, once a week expected', async () => {
        await make().scan();
        const rep = posts.find(p => p.url === 'https://door/api/factory/inbox/monitor/report');
        expect(rep.auth).toBe('Bearer k');
        expect(rep.body).toMatchObject({ monitor: 'vps-updates', project: 'vps', expect_minutes: 10080, ok: true });
        expect(rep.body._auth).toBeUndefined();
    });

    it('a server that cannot be read is reported as a failed run, never silent', async () => {
        await expect(make({ ssh: () => ({ code: 255, out: '', err: 'Connection refused' }) }).scan()).rejects.toThrow(/could not read the server/);
        const rep = posts.find(p => p.url.endsWith('/monitor/report'));
        expect(rep.body).toMatchObject({ ok: false });
        expect(rep.body.error).toContain('Connection refused');
    });

    it('a "no" holds for that version and comes back when a newer one appears', async () => {
        await make().scan();
        await make().decline('docker:searxng', 'cmsg_no');
        expect(posts.some(p => /\/api\/task\/TASK-\d+\/status/.test(p.url) && p.body.status === 'paused')).toBe(true);
        const again = await make().scan();
        expect(again.items.map(i => i.key)).not.toContain('docker:searxng');
        const newer = make({ registry: { latest: async ref => (ref.startsWith('searxng') ? { digest: 'sha256:newer', version: '2027.1.1' } : lookups()[ref].latest), tags: async ref => lookups()[ref].tags, releaseNotes: async () => null } });
        const third = await newer.scan();
        expect(third.items.map(i => i.key)).toContain('docker:searxng');
    });

    it('apply needs Noam\'s yes and never applies information-only items', async () => {
        await make().scan();
        await expect(make().apply('docker:searxng', '')).rejects.toThrow(/--yes/);
        await expect(make().apply('docker:waha', 'cmsg_yes')).rejects.toThrow(/information only/);
        expect(sshCalls.filter(c => c.args[0] === 'systemd-run')).toHaveLength(0);
    });

    it('apply runs the update inside a systemd unit and closes the task when it holds', async () => {
        await make().scan();
        const result = { ok: true, stage: 'updated', why: 'answers as before' };
        const c = make({ ssh: (args, file) => { sshCalls.push({ args, file }); return { code: 0, out: JSON.stringify(result) + '\n', err: '' }; } });
        const out = await c.apply('docker:searxng', 'cmsg_yes');
        expect(out.ok).toBe(true);
        const call = sshCalls.at(-1);
        expect(call.args.slice(0, 4)).toEqual(['systemd-run', '--quiet', '--wait', '--pipe']);
        expect(call.args).toContain('docker');
        expect(path.basename(call.file)).toBe('apply.py');
        expect(posts.some(p => p.body && p.body.status === 'done' && /cmsg_yes/.test(p.body.why))).toBe(true);
    });

    it('a rolled-back update leaves the task for review with the reason', async () => {
        await make().scan();
        const c = make({ ssh: () => ({ code: 0, out: JSON.stringify({ ok: false, stage: 'rolled-back', why: 'port 8888 answered 200 before and 0 now' }), err: '' }) });
        const out = await c.apply('docker:searxng', 'cmsg_yes');
        expect(out).toMatchObject({ ok: false, stage: 'rolled-back' });
        expect(posts.some(p => p.body && p.body.status === 'review' && /rolled-back/.test(p.body.why))).toBe(true);
    });
});

describe('apply.py health judgement', () => {
    const judge = (before, now) => {
        const code = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('a', sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.answers_as_before(json.loads(sys.argv[2]), json.loads(sys.argv[3]))))`;
        const r = spawnSync('python3', ['-c', code, path.resolve('scripts/vps-updates/apply.py'), JSON.stringify(before), JSON.stringify(now)], { encoding: 'utf8' });
        return JSON.parse(r.stdout)[0];
    };
    const before = { running: true, health: 'healthy', http: { 8888: 200 } };
    it('passes only when the service answers as before', () => {
        expect(judge(before, { running: true, health: 'healthy', http: { 8888: 302 } })).toBe(true);
        expect(judge(before, { running: false, health: 'healthy', http: { 8888: 200 } })).toBe(false);
        expect(judge(before, { running: true, health: 'unhealthy', http: { 8888: 200 } })).toBe(false);
        expect(judge(before, { running: true, health: 'healthy', http: { 8888: 0 } })).toBe(false);
        expect(judge(before, { running: true, health: 'healthy', http: { 8888: 502 } })).toBe(false);
    });
});
