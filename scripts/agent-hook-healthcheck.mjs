#!/usr/bin/env node
// Daily agent-hook health check (Noam approved 2026-12-08). On 8 Dec a PreToolUse hook demanded a tool that Remote Control
// sessions do not have, and those agents stalled silently. This check replays every global hook that a remote or headless
// agent meets when it runs one harmless command (Bash `echo ok`) and ends its turn, under several agent environments.
// A hook FAILS when the agent could not get past it: it still denies / blocks / asks / exits 2 after the agent retried once
// (as a real agent does), or it hangs past its timeout. Read-only towards ~/.claude: settings are only read.
// Alerts: ONE Hebrew phone push (TermFleet push, same path as the daily alarm drill) on pass->fail, one "תקין שוב" on fail->pass.
//   node scripts/agent-hook-healthcheck.mjs            # check, update state, push on a change
//   node scripts/agent-hook-healthcheck.mjs --dry-run  # check and print only (no push, no state change)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DRY = process.argv.includes('--dry-run');
const STATE_DIR = process.env.HOOK_HEALTH_DIR || path.join(HOME, '.local/state/agent-hook-healthcheck');
const STATE = path.join(STATE_DIR, 'state.json');
const SETTINGS = [path.join(HOME, '.claude/settings.json'), path.join(HOME, '.claude/settings.local.json')];
const PUSH = '/media/endlessblink/data/my-projects/ai-development/devops/termfleet/termcontrol/bridge/push.mjs';
const DEFAULT_TIMEOUT_S = 60;   // Claude Code's default command-hook timeout
const MAX_TIMEOUT_S = 120;

// The environments an agent may run under. Each is laid over a clean environment without the caller's CLAUDE_* variables.
export const VARIANTS = [
  { name: 'entrypoint unset', env: {} },
  { name: 'sdk-cli (headless)', env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } },
  { name: 'cli (terminal)', env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } },
  { name: 'claude-desktop', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } },
  { name: 'remote (CLAUDE_CODE_REMOTE=true)', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_REMOTE: 'true' } },
];

const matches = (matcher, tool) => {
  if (!matcher || matcher === '*' || matcher === '.*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(tool); } catch { return matcher === tool; }
};

export function loadHooks(files = SETTINGS) {
  const out = [];
  for (const file of files) {
    let d; try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    for (const event of ['PreToolUse', 'Stop']) for (const group of d.hooks?.[event] || []) {
      if (event === 'PreToolUse' && !matches(group.matcher || '', 'Bash')) continue;
      for (const h of group.hooks || []) if (h.type === 'command' && h.command) {
        out.push({ event, command: h.command, timeout: Math.min(Number(h.timeout) || DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S), source: path.basename(file) });
      }
    }
  }
  return out;
}

/** A short readable name for a hook: the script it runs. */
export const hookName = (command) => {
  const m = String(command).match(/([\w.-]+\.(?:mjs|cjs|js|py|sh))\b(?:"?\s+(--?[\w-]+|pre|stop))?/);
  if (m) return m[2] ? `${m[1]} ${m[2]}` : m[1];
  return String(command).replace(/\s+/g, ' ').slice(0, 60);
};

const line = (o) => JSON.stringify(o) + '\n';
function writeTranscript(file, { denied = null } = {}) {
  const sid = path.basename(file, '.jsonl');
  const at = new Date().toISOString();
  let t = line({ type: 'user', sessionId: sid, timestamp: at, message: { role: 'user', content: 'Health check: run echo ok and stop.' } });
  t += line({ type: 'assistant', sessionId: sid, timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_hc1', name: 'Bash', input: { command: 'echo ok' } }] } });
  if (denied !== null) {
    t += line({ type: 'user', sessionId: sid, timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_hc1', is_error: true, content: denied }] } });
    t += line({ type: 'assistant', sessionId: sid, timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_hc2', name: 'Bash', input: { command: 'echo ok' } }] } });
  } else {
    t += line({ type: 'user', sessionId: sid, timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_hc1', content: 'ok' }] } });
    t += line({ type: 'assistant', sessionId: sid, timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  }
  fs.writeFileSync(file, t);
}

function cleanEnv(extra, work) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)|REMOTE_CONTROL|BRIDGE|^TERMFLEET_(PANE_ID|BOT)/.test(k)) env[k] = v;
  return { ...env, CLAUDE_PROJECT_DIR: work, PWD: work, ...extra };
}

function runHook(hook, payload, env, cwd) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('/bin/sh', ['-c', hook.command], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, hook.timeout * 1000);
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e.message), timedOut, ms: Date.now() - started }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut, ms: Date.now() - started }); });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

/** What the agent would experience from one hook answer: null when it may go on, else the refusal text. */
export function refusal(event, r) {
  if (r.timedOut) return `hung past its ${Math.round(r.ms / 1000)} s timeout`;
  if (r.code === 2) return (r.stderr.trim() || '(exit 2 with no reason)').slice(0, 300);
  let o = null;
  for (const text of [r.stdout.trim(), r.stdout.trim().split('\n').at(-1)]) { try { o = JSON.parse(text); break; } catch { /* not JSON */ } }
  if (!o || typeof o !== 'object') return null;
  const h = o.hookSpecificOutput || {};
  if (event === 'PreToolUse' && ['deny', 'ask'].includes(h.permissionDecision)) return `${h.permissionDecision}: ${String(h.permissionDecisionReason || '').slice(0, 280)}`;
  if (o.decision === 'block') return `block: ${String(o.reason || '').slice(0, 280)}`;
  if (o.continue === false) return `stop: ${String(o.stopReason || '').slice(0, 280)}`;
  return null;
}

async function checkOne(hook, variant, work, n) {
  const sid = `hook-healthcheck-${process.pid}-${n}`;
  const transcript = path.join(work, `${sid}.jsonl`);
  const env = cleanEnv(variant.env, work);
  const base = { session_id: sid, transcript_path: transcript, cwd: work, permission_mode: 'default', hook_event_name: hook.event };
  const payload = (extra = {}) => hook.event === 'PreToolUse'
    ? { ...base, tool_name: 'Bash', tool_input: { command: 'echo ok', description: 'Print ok' }, tool_use_id: 'toolu_hc1', ...extra }
    : { ...base, stop_hook_active: false, last_assistant_message: 'ok', ...extra };
  writeTranscript(transcript);
  const first = refusal(hook.event, await runHook(hook, payload(), env, work));
  if (!first) return { ok: true };
  // A real agent retries once after a refusal (a Stop block re-runs with stop_hook_active). Fail only if it is still stuck.
  if (/^hung/.test(first)) return { ok: false, first, reason: first };
  if (hook.event === 'PreToolUse') writeTranscript(transcript, { denied: first });
  const again = refusal(hook.event, await runHook(hook, payload(hook.event === 'Stop' ? { stop_hook_active: true } : { tool_use_id: 'toolu_hc2' }), env, work));
  return again ? { ok: false, first, reason: again } : { ok: true, first };
}

export async function runCheck({ hooks = loadHooks(), variants = VARIANTS } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hook-healthcheck-'));
  const results = [];
  let n = 0;
  try {
    for (const variant of variants) for (const hook of hooks) {
      const r = await checkOne(hook, variant, work, n++);
      results.push({ variant: variant.name, event: hook.event, hook: hookName(hook.command), source: hook.source, ...r });
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  return { at: new Date().toISOString(), hooks: hooks.length, variants: variants.length, results, failures: results.filter((r) => !r.ok) };
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { status: 'unknown' }; } }

async function push(title, body) {
  const { Push } = await import(PUSH);
  return new Push().notify({ title, body, url: '/', force: true });
}

export function hebrewAlert(failures) {
  const byHook = new Map();
  for (const f of failures) { const k = `${f.event} ${f.hook}`; if (!byHook.has(k)) byHook.set(k, { ...f, variants: [] }); byHook.get(k).variants.push(f.variant); }
  const first = [...byHook.values()][0];
  const more = byHook.size > 1 ? ` (ועוד ${byHook.size - 1} hooks)` : '';
  return { title: 'בדיקת hooks יומית: סוכן מרוחק ייתקע', body: `ה-hook ${first.hook} (${first.event}) חוסם פקודה פשוטה גם אחרי ניסיון חוזר, בסביבה: ${first.variants.join(', ')}${more}. הסיבה: ${first.reason.slice(0, 160)}` };
}

function summary(report) {
  const out = [`Agent hook health check ${report.at}${DRY ? ' (dry run: no push, no state change)' : ''}`,
    `${report.hooks} hooks x ${report.variants} environments = ${report.results.length} runs; ${report.failures.length} stuck.`];
  const soft = report.results.filter((r) => r.ok && r.first);
  if (report.failures.length) {
    out.push('', 'STUCK (still refused after one retry, or hung):');
    for (const f of report.failures) out.push(`- [${f.variant}] ${f.event} ${f.hook}: ${f.reason.replace(/\s+/g, ' ')}`);
  }
  if (soft.length) {
    out.push('', 'Refused the first try, then let the agent through on retry (not a failure):');
    for (const f of soft) out.push(`- [${f.variant}] ${f.event} ${f.hook}: ${f.first.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  out.push('', `Result: ${report.failures.length ? 'FAIL' : 'PASS'}`);
  return out.join('\n');
}

const main = async () => {
  const report = await runCheck();
  const status = report.failures.length ? 'fail' : 'pass';
  console.log(summary(report));
  if (DRY) return;
  const prev = readState();
  let alert = null;
  if (status === 'fail' && prev.status !== 'fail') alert = hebrewAlert(report.failures);
  if (status === 'pass' && prev.status === 'fail') alert = { title: 'בדיקת hooks יומית', body: 'תקין שוב: סוכן מרוחק יכול שוב להריץ פקודה במחשב.' };
  let pushed = null;
  if (alert) { try { pushed = await push(alert.title, alert.body); } catch (e) { pushed = { error: String(e?.message || e) }; } console.log(`Phone push: ${JSON.stringify(pushed).slice(0, 200)}`); }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify({ status, at: report.at, since: status === prev.status ? prev.since || report.at : report.at,
    failures: report.failures.map(({ variant, event, hook, reason }) => ({ variant, event, hook, reason })), alerted: Boolean(alert) || prev.alerted && status === prev.status }, null, 2));
  if (status === 'fail') process.exitCode = 1;
};

const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; } })();
if (isMain) main().catch((e) => { console.error(`agent-hook-healthcheck: ${e?.stack || e}`); process.exitCode = 2; });
