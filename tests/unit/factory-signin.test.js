import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Noam, 11.11.2026: "It should never use paid ctedits. Only cli auth."
const require = createRequire(import.meta.url);
const { agentEnv } = require('../../modules/factory/agent-env.js');
const signin = require('../../modules/factory/signin.js');
const { Store } = require('../../modules/factory/store.js');
const { createContract } = require('../../modules/factory/contract.js');
const { Dispatcher } = require('../../modules/factory/dispatcher.js');
const { normalize } = require('../../modules/factory/settings.js');

let root, bin;
// Stand-in CLIs: they answer the sign-in questions the way the real ones do, from a mode file beside them.
function fakeCli(name, answers) {
    const file = path.join(bin, name);
    fs.writeFileSync(path.join(bin, `${name}.mode`), 'ok');
    fs.writeFileSync(file, `#!/bin/bash\nmode=$(cat "$(dirname "$0")/${name}.mode")\n${answers}\n`);
    fs.chmodSync(file, 0o755);
    return file;
}
const mode = (name, m) => fs.writeFileSync(path.join(bin, `${name}.mode`), m);

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-signin-'));
    bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    fakeCli('claude', `if [ "$1 $2" = "auth status" ]; then case $mode in
  ok) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}';;
  key) echo '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}';;
  bedrock) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"bedrock"}';;
  garbage) echo 'not json';;
esac; exit 0; fi
sleep 30`);
    fakeCli('codex', `if [ "$1 $2" = "login status" ]; then case $mode in
  ok) echo 'Logged in using ChatGPT';; key) echo 'Logged in using an API key - sk-****';; out) echo 'Not logged in'; exit 1;;
esac; exit 0; fi`);
    signin.clearCache();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('no paid credits, only CLI sign-in', () => {
    it('a provider key or token in the environment is never passed to an agent, even when a project asks', () => {
        const from = { PATH: '/usr/bin', HOME: '/home/x', ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oa', ANTHROPIC_AUTH_TOKEN: 't',
            ANTHROPIC_BASE_URL: 'https://proxy', CLAUDE_CODE_USE_BEDROCK: '1', AWS_SECRET_ACCESS_KEY: 's', GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'o' };
        const env = agentEnv({ ANTHROPIC_API_KEY: 'again' }, { from, allow: Object.keys(from) });
        expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH', 'WP_AGENT_ID']);
    });

    it('gives each child its own Watchpost identity instead of inheriting a parent claim', () => {
        const options = { from: { WP_AGENT_ID: 'codex:parent' }, allow: ['WP_AGENT_ID'] };
        const first = agentEnv({}, options), second = agentEnv({}, options);
        expect(first.WP_AGENT_ID).toMatch(/^factory:[a-f0-9-]{36}$/);
        expect(second.WP_AGENT_ID).not.toBe(first.WP_AGENT_ID);
        expect(agentEnv({ WP_AGENT_ID: 'codex:explicit-child' }, options).WP_AGENT_ID).toBe('codex:explicit-child');
    });

    it('Claude is allowed only on its claude.ai subscription sign-in', () => {
        const argv = [path.join(bin, 'claude'), '-p', '{brief}'];
        expect(signin.checkSignin(argv, {})).toMatchObject({ ok: true, kind: 'claude', source: 'claude.ai (firstParty, max)' });
        for (const m of ['key', 'bedrock', 'garbage']) {
            mode('claude', m);
            expect(signin.checkSignin(argv, {}).ok, m).toBe(false);
        }
    });

    it('Codex is allowed only when it says it is logged in using ChatGPT', () => {
        const argv = [path.join(bin, 'codex'), 'exec', '{prompt}'];
        expect(signin.checkSignin(argv, {})).toMatchObject({ ok: true, kind: 'codex' });
        mode('codex', 'key'); expect(signin.checkSignin(argv, {}).ok).toBe(false);
        mode('codex', 'out'); expect(signin.checkSignin(argv, {})).toMatchObject({ ok: false, detail: expect.stringMatching(/could not report its sign-in/) });
    });

    it('local models and scripts need no account', () => {
        expect(signin.checkSignin(['/bin/bash', '-c', 'claude -p hi'], {})).toMatchObject({ ok: true, kind: 'none' });
        expect(signin.checkSignin(['node', 'scripts/factory/ollama-builder.js'], {})).toMatchObject({ ok: true, kind: 'none' });
    });

    it('a builder on a key is refused: not started, Noam asked; on sign-in it starts and the source is recorded', () => {
        const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
        const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
        fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
        fs.writeFileSync(path.join(repo, 'MASTER_PLAN.md'), '### TASK-1: work\n\n**Status**: Todo\n');
        git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
        const store = new Store(path.join(root, 'home'));
        const settings = normalize({ version: 1, name: 'demo', protected: ['tests/'] });
        createContract(store, { project: 'demo', repo, settings, task: 'TASK-1', done: [{ name: 'x', run: 'true' }], touches: ['a.txt'] });
        const d = new Dispatcher({ store, project: 'demo', repo, settings, builder: { name: 'claude', argv: [path.join(bin, 'claude'), '-p', '{brief}'] } });
        mode('claude', 'key');
        expect(d.step()).toEqual([]);
        expect(d.runs('TASK-1')).toEqual([]);
        expect(store.openQuestions('demo')).toMatchObject([{ kind: 'signin', safety: 1 }]);
        expect(d.plan.task('TASK-1').status).toBe('paused');
        // Signed in again: Noam answers, the task is planned again, and it starts on the subscription.
        store.answer(store.openQuestions('demo')[0].id, 'yes'); d.plan.setStatus('TASK-1', 'planned');
        mode('claude', 'ok'); signin.clearCache();
        const [id] = d.step();
        expect(store.db.prepare('SELECT signin FROM runs WHERE id=?').get(id).signin).toBe('claude.ai (firstParty, max)');
        for (const r of d.running()) d.kill(r);
        d.close(); store.close();
    });
});
