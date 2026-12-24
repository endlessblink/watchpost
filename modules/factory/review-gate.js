'use strict';

// Rough Cut's pilot stops at evidence. There is deliberately no approval token,
// HTTP approval action, or release override here. The owner merges outside Watchpost.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { watchpostDir } = require('../../lib/paths');

const MANUAL_REVIEW = 'Rough Cut pilot is review-only; the owner must review and merge outside Watchpost.';
const root = path.resolve(watchpostDir(), '../..', 'content-creation');
const destinations = ['rough-cut-mvp', 'rough-cut', 'rough-cut-release'].map(name => path.join(root, name));
const roughCutId = /^(?:rough-?cut)(?:-|$)/i;

function commonDir(repo) {
    const result = spawnSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8', timeout: 2500, maxBuffer: 16384,
    });
    if (result.status === 0) {
        try { return fs.realpathSync(result.stdout.trim()); } catch { return null; }
    }
    return null;
}
function isReviewOnly({ project, repo, settings }) {
    if ([project, settings?.name].some(id => typeof id === 'string' && roughCutId.test(id))) return true;
    if (!repo) return false;
    let real;
    try { real = fs.realpathSync(repo); } catch { return false; }
    if (destinations.some(target => real === target || real.startsWith(target + path.sep))) return true;
    const actual = commonDir(real);
    if (actual && destinations.some(target => fs.existsSync(target) && commonDir(target) === actual)) return true;
    // Also recognize clones and renamed build-manager registrations of the same source.
    const remotes = spawnSync('git', ['-C', real, 'config', '--local', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'], {
        encoding: 'utf8', timeout: 2500, maxBuffer: 16384,
    });
    return remotes.status === 0 && remotes.stdout.split('\n').some(line =>
        /(?:^|[@/])github\.com[:/]endlessblink\/rough-cut(?:\.git)?\/?\s*$/i.test(line));
}
function requireManualReview(identity) {
    if (isReviewOnly(identity)) throw new Error(MANUAL_REVIEW);
}

function prepareReview({ repo, destination, base, candidate }) {
    const fullSha = /^[a-f0-9]{40}$/;
    if (!fullSha.test(base || '') || !fullSha.test(candidate || '') || !/^refs\/heads\/[\w./-]{1,150}$/.test(destination || '')) {
        throw new Error('review needs a destination refs/heads/... and full expected base and candidate commit IDs');
    }
    const git = (...args) => spawnSync('git', ['--no-optional-locks', '-C', repo, ...args], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    });
    const read = (...args) => {
        const r = git(...args);
        if (r.status !== 0) throw new Error('could not read requested Git evidence: ' + args[0]);
        return r.stdout.trim();
    };
    const tip = () => read('rev-parse', '--verify', destination + '^{commit}');
    if (read('rev-parse', '--verify', candidate + '^{commit}') !== candidate ||
        read('rev-parse', '--verify', base + '^{commit}') !== base) throw new Error('candidate and base must identify exact commits');
    const observed = tip();
    const report = { policy: 'manual-outside-watchpost', canAdvanceDestination: false, destination, base, candidate, observed,
        applicationTests: 'not run by this command' };
    if (observed !== base) return { ...report, status: 'destination-drift' };
    const contains = git('merge-base', '--is-ancestor', candidate, observed);
    if (contains.status === 0) return { ...report, status: 'already-contained' };
    if (contains.status !== 1) throw new Error('could not check whether candidate is already present');
    const descended = git('merge-base', '--is-ancestor', base, candidate);
    if (descended.status === 1) return { ...report, status: 'candidate-not-based-on-destination' };
    if (descended.status !== 0) throw new Error('could not check the candidate base');
    if (read('rev-parse', base + '^{tree}') === read('rev-parse', candidate + '^{tree}')) return { ...report, status: 'no-content-change' };
    const whitespace = git('diff', '--no-ext-diff', '--no-textconv', '--check', base, candidate, '--');
    if (whitespace.status === null || whitespace.error) throw new Error('could not run structural diff check');
    const stat = read('diff', '--no-ext-diff', '--no-textconv', '--shortstat', base, candidate, '--');
    const result = { ...report, summary: stat, structuralChecks: { whitespace: whitespace.status === 0 ? 'passed' : 'failed' } };
    const finalTip = tip();
    if (finalTip !== observed) return { ...result, observed: finalTip, status: 'destination-drift' };
    return { ...result, status: whitespace.status === 0 ? 'ready-for-human-review' : 'structural-check-failed' };
}

module.exports = { isReviewOnly, requireManualReview, prepareReview, MANUAL_REVIEW };
