#!/usr/bin/env node
'use strict';
// A shadow replay's check never loads the machine (coordinator 09.12.2026, after a test timed out at load 22):
//   node load-guard.js --limit L [--peak FILE] [--yield-lock FILE]... [--every S] [--max-pause S] -- COMMAND...
// runs COMMAND in its own process group and, every S seconds (default 5):
//   - pauses it (SIGSTOP) while the 1-minute load is above L, and resumes it (SIGCONT) once the load is below 0.7 L;
//   - gives way to real work: when someone waits on a --yield-lock (another heavy check or a release waiting for the
//     machine's lock) or holds one that is not ours (a release lock), it stops the check and exits 75 (busy: the
//     replay goes back in the queue, it is not a fault);
//     A pause longer than --max-pause seconds in all (default 1800) also gives way: the replay waits for a quieter time;
//   - keeps the highest load it saw in --peak (for the ledger).
// Otherwise it exits with COMMAND's exit code.
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const BUSY = 75;
function parse(argv) {
    const o = { limit: os.cpus().length, every: 5, maxPause: 1800, yieldLocks: [], peak: '', cmd: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') { o.cmd = argv.slice(i + 1); break; }
        if (a === '--limit') o.limit = Number(argv[++i]);
        else if (a === '--every') o.every = Number(argv[++i]);
        else if (a === '--peak') o.peak = argv[++i];
        else if (a === '--max-pause') o.maxPause = Number(argv[++i]);
        else if (a === '--yield-lock') o.yieldLocks.push(argv[++i]);
    }
    return o;
}

// /proc/locks: "N: FLOCK ADVISORY WRITE PID MAJ:MIN:INODE 0 EOF"; a waiter's line has "->" after the number.
function lockState(file, ours, read = () => fs.readFileSync('/proc/locks', 'utf8')) {
    let ino;
    try { ino = fs.statSync(file).ino; } catch { return { waiting: false, heldByOther: false }; }
    let text = '';
    try { text = read(); } catch { return { waiting: false, heldByOther: false }; }
    let waiting = false, heldByOther = false;
    for (const line of text.split('\n')) {
        const m = line.match(/^\d+:\s+(->\s+)?\S+\s+\S+\s+\S+\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/);
        if (!m || Number(m[3]) !== ino) continue;
        if (m[1]) waiting = true;
        else if (!ours.has(Number(m[2]))) heldByOther = true;
    }
    return { waiting, heldByOther };
}
// Our own process and its ancestors (the flock that holds the heavy lock for us is one of them).
function ancestors(pid = process.pid) {
    const out = new Set([pid]);
    let p = pid;
    for (let i = 0; i < 20 && p > 1; i++) {
        try { p = Number(fs.readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]); } catch { break; }
        out.add(p);
    }
    return out;
}

function main(argv = process.argv.slice(2)) {
    const o = parse(argv);
    if (!o.cmd.length) { console.error('usage: load-guard.js --limit L [--peak FILE] [--yield-lock FILE]... -- COMMAND...'); process.exit(2); }
    const ours = ancestors();
    const child = spawn(o.cmd[0], o.cmd.slice(1), { stdio: 'inherit', detached: true });
    ours.add(child.pid);
    let peak = os.loadavg()[0], paused = false, yielded = false, pausedSeconds = 0;
    const signal = s => { try { process.kill(-child.pid, s); } catch { /* gone */ } };
    // Stops the group for good. Stopped first, then told to end, then woken: the end already waits for every process in it, so none
    // takes one more step (15.12.2026: "sleep" ended first, and its shell went on to the next command).
    const end = s => { signal('SIGSTOP'); signal(s); signal('SIGCONT'); };
    const save = () => { if (o.peak) try { fs.writeFileSync(o.peak, String(Math.round(peak * 10) / 10)); } catch { /* best effort */ } };
    const timer = setInterval(() => {
        const load = os.loadavg()[0];
        peak = Math.max(peak, load);
        save();
        if (paused) pausedSeconds += o.every;
        const why = pausedSeconds > o.maxPause ? `the machine stayed busy for ${Math.round(pausedSeconds / 60)} minutes`
            : o.yieldLocks.map(f => [f, lockState(f, ours)]).filter(([, s]) => s.waiting || s.heldByOther).map(([f]) => `other work on ${f}`)[0];
        if (why) {
            yielded = true;
            clearInterval(timer);
            console.error(`load-guard: giving way (${why})`);
            end('SIGTERM');
            setTimeout(() => signal('SIGKILL'), 10000).unref();
            return;
        }
        if (!paused && load > o.limit) { paused = true; signal('SIGSTOP'); console.error(`load-guard: paused (load ${load.toFixed(1)} > ${o.limit})`); }
        else if (paused && load < 0.7 * o.limit) { paused = false; signal('SIGCONT'); console.error(`load-guard: resumed (load ${load.toFixed(1)})`); }
    }, o.every * 1000);
    process.on('SIGTERM', () => end('SIGTERM'));
    process.on('SIGINT', () => end('SIGINT'));
    child.on('exit', (code, sig) => {
        clearInterval(timer);
        save();
        process.exit(yielded ? BUSY : code ?? (sig ? 128 + (os.constants.signals[sig] || 0) : 1));
    });
}

if (require.main === module) main();
module.exports = { parse, lockState, ancestors, BUSY };
