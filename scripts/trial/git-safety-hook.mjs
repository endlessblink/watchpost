#!/usr/bin/env node
// Claude Code PreToolUse hook for Bash (trial, Noam 12.12.2026). Never blocks anything: when an agent is about to run
// a git command that can throw away unsaved work (reset --hard, checkout -- / checkout ., restore, clean -f, stash,
// switch -f/--discard-changes, rebase, push --force) in or on the Watchpost repo, it first snapshots every working
// folder of the repo (scripts/trial/snapshot.sh), so whatever the command wipes can be brought back. Other agents are
// covered by the 10-minute snapshot timer. Any error here is swallowed: the command always goes ahead.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const RISKY = /(?:^|[;&|(]\s*|\b(?:then|do|else)\s+)(?:sudo\s+|env\s+\S+=\S+\s+)*git\b[^;&|'"]*?\s(reset\s[^;&|]*--hard|checkout\b[^;&|]*?(\s--(\s|$)|\s\.(\s|$)|\s-f\b|--force)|restore\b|clean\s[^;&|]*-[a-zA-Z]*f|stash\b|switch\s[^;&|]*(-f\b|--force|--discard-changes)|rebase\b|push\s[^;&|]*(--force\b|-f\b|\s\+))/;

export function risky(command) { return RISKY.test(command || ''); }

function real(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }
function touchesRepo(command, cwd) {
    const repo = real(REPO);
    const inside = d => { const r = real(d); return r === repo || r.startsWith(repo + path.sep); };
    if (cwd && inside(cwd)) return true;
    // A worktree of the repo elsewhere, or `git -C <path>` / `cd <path>` into it.
    if (cwd) {
        const g = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
        if (g.status === 0 && real(g.stdout.trim()) === real(path.join(repo, '.git'))) return true;
    }
    return command.includes(repo) || command.includes('devops/watchpost') || /~\/\.watchpost\b/.test(command) || command.includes(path.join(process.env.HOME || '/nonexistent', '.watchpost'));
}

function main() {
    let input = '';
    try { input = fs.readFileSync(0, 'utf8'); } catch { return; }
    let j; try { j = JSON.parse(input); } catch { return; }
    if (j.tool_name !== 'Bash') return;
    const command = j.tool_input?.command || '';
    if (!risky(command) || !touchesRepo(command, j.cwd)) return;
    const r = spawnSync('bash', [path.join(HERE, 'snapshot.sh'), 'snap', REPO, 'before: ' + command.slice(0, 120)], { encoding: 'utf8', timeout: 60000 });
    const out = (r.stdout || '').trim();
    const made = out.split('\n').filter(l => l && !l.startsWith('unchanged ')).join('\n');
    const saved = made ? 'yes' : out ? 'already' : 'nothing unsaved';
    spawnSync('bash', ['-c', `. "${path.join(HERE, 'lib.sh')}"; trial_log risky-git command "$1" saved "$2"`, '_', command.slice(0, 200), saved], { timeout: 10000 });
    if (made) process.stderr.write(`Unsaved work in Watchpost was snapshotted first (${made.split('\n').length} folder(s)); bring it back with: bash scripts/trial/snapshot.sh list ${REPO}\n`);
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
    try { main(); } catch { /* never block */ }
    process.exit(0);
}
