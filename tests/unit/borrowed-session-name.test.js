// BUG-1725: lean-ctx fills the shells it starts with the session names of the agent that was last active on this PC
// (~/.local/state/lean-ctx/agent_runtime_env.json). In a Codex session, wp-task then took a task under the name of a
// Claude session running beside it. A name the shell tool itself did not start with is not this session's name.
import { describe, test, expect } from 'vitest';
const { spawnSync } = require('child_process');
const path = require('path');

const WP_TASK = path.join(__dirname, '../../bin/wp-task');
const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^(CLAUDE|CODEX|AI_AGENT|WP_AGENT_ID|LEAN_CTX)/.test(k)));

// A stand-in for the lean-ctx server: a process called lean-ctx that starts wp-task with extra variables.
function whoami({ server = {}, added = {}, args = [], name = 'lean-ctx' }) {
    const script = `const r = require('child_process').spawnSync('bash', ['-c', '"$@"; exit $?', 'bash', process.execPath, ...${JSON.stringify([WP_TASK, 'whoami', ...args])}],
        { env: { ...process.env, ...${JSON.stringify(added)} }, encoding: 'utf8' });
        process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);`;
    const r = spawnSync(process.execPath, ['-e', script], { argv0: name, env: { ...clean, ...server }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

(process.platform === 'linux' ? describe : describe.skip)('a session name borrowed from another agent (BUG-1725)', () => {
    test('a name lean-ctx added is not used, and the refusal says what to do', () => {
        const r = whoami({ added: { CLAUDE_CODE_SESSION_ID: 'other-claude-session' } });
        expect(r.out).toBe('');
        expect(r.code).toBe(2);
        expect(r.err).toMatch(/another agent's session/);
        expect(r.err).toMatch(/--agent/);
    });
    test('a borrowed Codex name is not used either', () => {
        expect(whoami({ added: { CODEX_THREAD_ID: 'other-codex-thread' } }).code).toBe(2);
    });
    test("the session's own name survives next to a borrowed one", () => {
        const r = whoami({ server: { CODEX_THREAD_ID: 'my-thread' }, added: { CLAUDE_CODE_SESSION_ID: 'other-claude-session' } });
        expect(r).toMatchObject({ code: 0, out: 'codex:my-thread' });
    });
    test('a Claude session keeps its own name through lean-ctx', () => {
        expect(whoami({ server: { CLAUDE_CODE_SESSION_ID: 'my-claude-session' } })).toMatchObject({ code: 0, out: 'claude:my-claude-session' });
    });
    test('without lean-ctx nothing changes', () => {
        expect(whoami({ name: 'node', added: { CLAUDE_CODE_SESSION_ID: 'my-claude-session' } })).toMatchObject({ code: 0, out: 'claude:my-claude-session' });
    });
    test('a name given on the command line always wins', () => {
        const r = whoami({ added: { CLAUDE_CODE_SESSION_ID: 'other-claude-session' }, args: ['--agent', 'codex:ab12cd34'] });
        expect(r).toMatchObject({ code: 0, out: 'codex:ab12cd34' });
    });
});
