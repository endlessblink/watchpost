#!/usr/bin/env node
'use strict';
// The trial's answer (Noam 12.12.2026): what the two guards caught or prevented, from the trial log.
//   node scripts/trial/report.js [--since 2026-12-12] [--json]
const fs = require('fs');
const os = require('os');
const path = require('path');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const LOG = process.env.WATCHPOST_TRIAL_LOG || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'watchpost-trial', 'events.jsonl');
let ev = [];
try { ev = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { /* none yet */ }
// The week counts from the last "trial-start" line (written when the trial began), unless --since says otherwise.
const starts = ev.filter(e => e.kind === 'trial-start');
const since = arg('--since', starts.length ? starts[starts.length - 1].at : '');
ev = ev.filter(e => !since || e.at >= since);
const of = k => ev.filter(e => e.kind === k);

const r = {
    since: since || (ev[0] && ev[0].at.slice(0, 10)) || null,
    releases: of('released').length,
    // Regressions: something that would have shipped broken and did not.
    stoppedByTests: of('stopped-tests'),
    stoppedBySymptom: of('stopped-symptom'),
    fixNeededProof: of('stopped-no-symptom'),
    symptomProved: of('symptom-proved').length,
    changedDuringChecks: of('stopped-changed').length,
    untestedStarts: of('untested-start'),
    // Deletions: unsaved work that a wiping command would have destroyed, now kept.
    riskyGitSaved: of('risky-git').filter(e => e.saved === 'yes' || e.saved === 'already'),
    riskyGitNothing: of('risky-git').filter(e => e.saved === 'nothing unsaved').length,
    snapshots: of('snapshot').length,
    restores: of('restored'),
    backupsOk: of('backup').length,
    backupsFailed: of('backup-failed'),
};
r.caught = r.stoppedByTests.length + r.stoppedBySymptom.length + r.riskyGitSaved.length + r.restores.length;

if (process.argv.includes('--json')) { console.log(JSON.stringify(r, null, 2)); process.exit(0); }
const line = (n, t) => `${String(n).padStart(3)}  ${t}`;
console.log(`Trial since ${r.since || '(no events yet)'}; log: ${LOG}`);
console.log(line(r.releases, 'releases that went out after passing'));
console.log(line(r.stoppedByTests.length, 'releases stopped because tests failed (would have shipped broken)'));
console.log(line(r.stoppedBySymptom.length, 'bug fixes stopped because the bug was not proved gone'));
console.log(line(r.fixNeededProof.length, 'bug-fix releases sent back to add a proof test'));
console.log(line(r.symptomProved, 'bug fixes proved: fails before, passes after'));
console.log(line(r.untestedStarts.length, 'Watchpost restarts with code no check had seen (outside the release script)'));
console.log(line(r.riskyGitSaved.length, 'wiping git commands run while unsaved work existed (work kept in a snapshot)'));
console.log(line(r.restores.length, 'times work was brought back from a snapshot'));
console.log(line(r.snapshots, 'snapshots taken'));
console.log(line(r.backupsOk, `nightly task backups OK (${r.backupsFailed.length} failed)`));
for (const e of [...r.stoppedByTests, ...r.stoppedBySymptom, ...r.riskyGitSaved, ...r.untestedStarts].slice(0, 20)) console.log(`     ${e.at.slice(0, 16)} ${e.kind}: ${e.why || e.command || e.head || ''}`);
