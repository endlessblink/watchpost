import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { Store } = require('../../modules/factory/store.js');
const usage = require('../../modules/factory/agent-usage.js');
const shadow = require('../../modules/factory/shadow.js');
const watch = require('../../modules/factory/watch.js');

// What agents' own work costs and how good it was (Noam 11.12.2026): read from the logs the CLIs already write,
// numbers only, nothing asked of any agent.
let root, store, rootsOf, repo;
const w = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
const SHA = 'abc1234def5678901234567890123456789abcde';

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-usage-'));
    repo = path.join(root, 'repos', 'desk');
    store = new Store(path.join(root, 'home'));
    rootsOf = { claude: [path.join(root, 'claude')], codex: [path.join(root, 'codex')], drop: [path.join(root, 'drop')] };
    watch.ensure(store); shadow.ensure(store);
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const claudeSession = (cwd, extra = []) => [
    { type: 'user', cwd, timestamp: '2026-12-10T10:00:00Z', message: { role: 'user', content: 'secret words' } },
    // A streamed message is written twice with the same id: counted once.
    { type: 'assistant', cwd, timestamp: '2026-12-10T10:01:00Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'assistant', cwd, timestamp: '2026-12-10T10:01:01Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'user', cwd, timestamp: '2026-12-10T10:02:00Z', message: { content: [{ type: 'tool_result', content: `[main ${SHA.slice(0, 7)}] Fix the double send (REQ-7)\n 1 file changed` }] } },
    { type: 'assistant', cwd, timestamp: '2026-12-10T10:03:00Z', message: { id: 'm2', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } },
    ...extra,
];

describe('agent usage from the CLIs\' own logs', () => {
    it('counts a Claude session once per message, finds its project and the commit it made, keeps no words', () => {
        w(path.join(root, 'claude', '-repos-desk', 's1.jsonl'), claudeSession(path.join(repo, '.worktrees', 'fix')));
        const out = usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') });
        expect(out).toMatchObject({ files: 1, sessions: 1 });
        const s = store.db.prepare('SELECT * FROM agent_sessions').get();
        expect(s).toMatchObject({ agent: 'claude', model: 'claude-opus-5-5', project: 'desk', input: 10, cache_write: 100, cache_read: 1000, output: 50, turns: 1 });
        expect(JSON.stringify(store.db.prepare('SELECT * FROM agent_sessions').all())).not.toContain('secret');
        expect(store.db.prepare('SELECT sha FROM agent_commits').all()).toEqual([{ sha: SHA.slice(0, 7) }]);
    });

    it('reads Codex: the last running total, cached input apart, model from the turn', () => {
        w(path.join(root, 'codex', '2026', '12', '10', 'rollout-x.jsonl'), [
            { timestamp: '2026-12-10T09:00:00Z', type: 'session_meta', payload: { id: 'cx-1', cwd: repo } },
            { timestamp: '2026-12-10T09:00:01Z', type: 'turn_context', payload: { cwd: repo, model: 'gpt-5.5-codex' } },
            { timestamp: '2026-12-10T09:01:00Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 40 } } } },
            { timestamp: '2026-12-10T09:02:00Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 70 } } } },
        ]);
        usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') });
        expect(store.db.prepare('SELECT * FROM agent_sessions').get()).toMatchObject({ agent: 'codex', session: 'cx-1', model: 'gpt-5.5-codex', project: 'desk', input: 300, cache_read: 600, output: 70 });
    });

    it('takes any other agent\'s own lines (agent-agnostic), turns of one session adding up', () => {
        w(path.join(root, 'drop', 'bot.jsonl'), [
            { agent: 'termfleet-bot', model: 'glm-5', session: 'b1', project: 'desk', at: '2026-12-10T08:00:00Z', input_tokens: 5, output_tokens: 2 },
            { agent: 'termfleet-bot', model: 'glm-5', session: 'b1', project: 'desk', at: '2026-12-10T08:05:00Z', input_tokens: 5, output_tokens: 3, commits: ['1111111'] },
        ]);
        usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') });
        expect(store.db.prepare('SELECT * FROM agent_sessions').get()).toMatchObject({ source: 'drop:termfleet-bot', model: 'glm-5', project: 'desk', input: 10, output: 5, turns: 2 });
    });

    it('reads a changed file again and skips an unchanged or old one', () => {
        const f = path.join(root, 'claude', 'p', 's1.jsonl');
        w(f, claudeSession(repo));
        const opts = { projects: { desk: { repo } }, rootsOf, nowMs: Date.now() };
        expect(usage.collect(store, opts).files).toBe(1);
        expect(usage.collect(store, opts).files).toBe(0);
        fs.appendFileSync(f, JSON.stringify({ type: 'assistant', cwd: repo, timestamp: '2026-12-10T11:00:00Z', message: { id: 'm3', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n');
        expect(usage.collect(store, opts).files).toBe(1);
        expect(store.db.prepare('SELECT turns FROM agent_sessions').get().turns).toBe(2);
        expect(usage.collect(store, { ...opts, nowMs: Date.now() + 90 * 86400000 }).files).toBe(0);
    });

    it('reports per agent and model with the free quality signals, the costliest tasks and what no log accounts for', () => {
        w(path.join(root, 'claude', 'p', 's1.jsonl'), claudeSession(repo));
        const ins = store.db.prepare('INSERT INTO seen_commits(project,sha,branch,author,message,committed_at,registered,at) VALUES(?,?,?,?,?,?,?,?)');
        ins.run('desk', SHA, 'main', 'a', 'Fix the double send (REQ-7)', '2026-12-10T10:02:00Z', 1, '2026-12-10T10:03:00Z');
        ins.run('desk', 'f'.repeat(40), 'main', 'a', 'from the phone', '2026-12-10T15:00:00Z', 0, '2026-12-10T15:01:00Z');
        store.db.prepare("INSERT INTO shadow_tasks(project,sha,task,words,status,outcome,at) VALUES('desk',?,'REQ-7','Fix','passed','bad','2026-12-10T10:05:00Z')").run(SHA);
        usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') });
        const r = usage.report(store, { nowMs: Date.parse('2026-12-11T00:00:00Z'), prices: { opus: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } } });
        expect(r.by_agent).toHaveLength(1);
        expect(r.by_agent[0]).toMatchObject({ agent: 'claude', model: 'claude-opus-5-5', sessions: 1, tokens: 1160, commits: 1, tokens_per_commit: 1160,
            replayed: 1, passed: 1, passed_share: 1, bad: 1, shipped_bug_share: 1 });
        expect(r.by_agent[0].usd).toBeCloseTo((10 * 5 + 50 * 25 + 1000 * 0.5 + 100 * 6.25) / 1e6, 4);
        expect(r.by_project[0]).toMatchObject({ project: 'desk', commits: 1 });
        expect(r.top_tasks[0]).toMatchObject({ project: 'desk', task: 'REQ-7', tokens: 1160, agents: ['claude'] });
        expect(r.coverage).toEqual({ commits_seen: 2, commits_with_a_session: 1 });
    });

    it('links a commit no log names to the one session of that project active then, never when two were', () => {
        const at = (id, t0, t1) => [
            { type: 'user', cwd: repo, timestamp: t0, message: { content: 'x' } },
            { type: 'assistant', cwd: repo, timestamp: t1, message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
        ];
        w(path.join(root, 'claude', 'p', 'a.jsonl'), at('a', '2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z'));
        w(path.join(root, 'claude', 'p', 'b.jsonl'), at('b', '2026-12-10T12:00:00Z', '2026-12-10T13:00:00Z'));
        w(path.join(root, 'claude', 'p', 'c.jsonl'), at('c', '2026-12-10T12:30:00Z', '2026-12-10T13:30:00Z'));
        const ins = store.db.prepare("INSERT INTO seen_commits(project,sha,branch,message,committed_at,registered,at) VALUES('desk',?,'main','m',?,0,'2026-12-10T14:00:00Z')");
        ins.run('1'.repeat(40), '2026-12-10T10:30:00Z');
        ins.run('2'.repeat(40), '2026-12-10T12:45:00Z');
        // A session left open for days ties nothing by time.
        w(path.join(root, 'claude', 'p', 'd.jsonl'), at('d', '2026-12-08T00:00:00Z', '2026-12-10T23:00:00Z').map(r => ({ ...r, cwd: path.join(repo, 'x') })));
        ins.run('3'.repeat(40), '2026-12-09T10:00:00Z');
        expect(usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') }).linked_by_time).toBe(1);
        expect(store.db.prepare('SELECT session, sha, how FROM agent_commits').all()).toEqual([{ session: 'p/a', sha: '1'.repeat(40), how: 'time' }]);
    });

    it('a session outside every project counts under "other"', () => {
        w(path.join(root, 'claude', 'p', 's.jsonl'), claudeSession('/somewhere/else'));
        usage.collect(store, { projects: { desk: { repo } }, rootsOf, nowMs: Date.parse('2026-12-11T00:00:00Z') });
        expect(usage.report(store, { nowMs: Date.parse('2026-12-11T00:00:00Z'), prices: null }).by_project[0]).toMatchObject({ project: 'other', usd: null });
    });
});
